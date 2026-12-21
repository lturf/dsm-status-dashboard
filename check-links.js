// Daily broken-link scan (CTF-413).
//
// Crawls each site in sites.json (internal pages only, capped per site),
// checks every internal link, image and file it finds, writes links.json,
// and sends a Slack alert when NEW broken links appear.
//
// Optional per-site settings in sites.json:
//   "linkScanMaxPages": 1000           override the page cap (default 500) for one site
//   "ignoreLinkPatterns": ["/old-promo"] skip URLs containing any of these strings
//   "skipLinkScan": true               leave this site out of the link scan
//
// Files behind Cloudflare: when an image or file is answered from Cloudflare's
// cache, it is checked again with a one-off query parameter so the request
// reaches the site's own server. A file that is gone from the server (404/410)
// but still served from the cache is reported separately as "missing on server",
// so it can be fixed before the cached copy expires and visitors see it break.

import fs from "fs";

const SITES_FILE = process.env.SITES_FILE || "sites.json";
const OUTPUT_FILE = process.env.LINKS_FILE || "links.json";

const MAX_PAGES_PER_SITE = Number(process.env.LINK_SCAN_MAX_PAGES || 500);
const MAX_SITE_DURATION_MS = Number(process.env.LINK_SCAN_MAX_SITE_MS || 8 * 60 * 1000);
const REQUEST_TIMEOUT_MS = 15000;
const CONCURRENCY_PER_SITE = 4;
const SITES_IN_PARALLEL = 3;
const MAX_FOUND_ON = 5;
const USER_AGENT = "Mozilla/5.0 (compatible; DSM-LinkChecker/1.0; +https://lturf.github.io/dsm-status-dashboard/)";

// URLs that are either not real content or that commonly reject bots.
const DEFAULT_IGNORE_PATTERNS = [
  "/wp-admin",
  "/wp-login.php",
  "/wp-json",
  "/xmlrpc.php",
  "/cdn-cgi/",
  "/cart",
  "/checkout",
  "/account",
  "/customer_authentication", // Shopify customer login redirect
  "/my-account",
  "add-to-cart=",
  "/feed",
  "?replytocom=",
  "/comments/feed",
];

// Status codes that usually mean "bot protection / login required", not a broken link.
// 406 is what Shopify (and some firewalls) return when they refuse automated requests.
const NOT_BROKEN_STATUSES = new Set([401, 403, 406, 429]);

// cf-cache-status values that mean the response came from Cloudflare's cache.
const CACHED_STATUSES = new Set(["HIT", "STALE", "UPDATING", "REVALIDATED"]);
const CACHE_BUST_PARAM = "dsm-check";
const MISSING_ON_SERVER_STATUSES = new Set([404, 410]);

const PAGE_EXTENSIONS = /\.(html?|php|aspx?)$/i;
const FILE_EXTENSIONS =
  /\.(jpe?g|png|gif|webp|svg|avif|ico|bmp|tiff?|pdf|docx?|xlsx?|pptx?|zip|mp4|mov|webm|mp3|wav|csv|txt)$/i;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function normalizeHost(host) {
  return host.toLowerCase().replace(/^www\./, "");
}

function decodeEntities(str) {
  return str
    .replace(/&amp;/g, "&")
    .replace(/&#0*38;/g, "&")
    .replace(/&#x0*26;/gi, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#0*39;/g, "'");
}

// Pull every link/image/file reference out of an HTML page.
export function extractRefs(html) {
  const refs = [];
  const withoutComments = html.replace(/<!--[\s\S]*?-->/g, "");
  const withoutScripts = withoutComments.replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (tag) =>
    // keep the opening tag so <script src> is still seen, drop inline JS
    tag.slice(0, tag.indexOf(">") + 1),
  );

  const attr = (tag, name) => {
    const m = tag.match(new RegExp(`\\s${name}\\s*=\\s*(?:"([^"]*)"|'([^']*)'|([^\\s>]+))`, "i"));
    return m ? (m[1] ?? m[2] ?? m[3]) : null;
  };

  const tagRe = /<(a|img|source|link|iframe|video|audio|embed)\b[^>]*>/gi;
  let match;
  while ((match = tagRe.exec(withoutScripts))) {
    const tag = match[0];
    const name = match[1].toLowerCase();

    if (name === "a") {
      const href = attr(tag, "href");
      if (href) refs.push({ url: href, kind: "link" });
    } else if (name === "link") {
      const rel = (attr(tag, "rel") || "").toLowerCase();
      const href = attr(tag, "href");
      // Only icons are worth checking; stylesheets/preconnects are build assets.
      if (href && /icon/.test(rel)) refs.push({ url: href, kind: "file" });
    } else {
      const src = attr(tag, "src");
      if (src) refs.push({ url: src, kind: "file" });
      const srcset = attr(tag, "srcset");
      if (srcset) {
        // srcset="a.jpg 300w, b.jpg 600w" — check the first and largest candidate only.
        const candidates = srcset
          .split(",")
          .map((s) => s.trim().split(/\s+/)[0])
          .filter(Boolean);
        if (candidates.length) refs.push({ url: candidates[candidates.length - 1], kind: "file" });
      }
    }
  }

  return refs.map((r) => ({ ...r, url: decodeEntities(r.url.trim()) }));
}

function resolveUrl(raw, base) {
  if (!raw || /^(mailto:|tel:|sms:|javascript:|data:|#)/i.test(raw)) return null;
  try {
    const u = new URL(raw, base);
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    u.hash = "";
    return u.toString();
  } catch {
    return null;
  }
}

function isInternal(url, siteHost) {
  try {
    return normalizeHost(new URL(url).host) === siteHost;
  } catch {
    return false;
  }
}

function looksLikePage(url) {
  const path = new URL(url).pathname;
  if (FILE_EXTENSIONS.test(path)) return false;
  const last = path.split("/").pop();
  return !last.includes(".") || PAGE_EXTENSIONS.test(last);
}

async function request(url, method) {
  return fetch(url, {
    method,
    redirect: "follow",
    headers: { "User-Agent": USER_AGENT, Accept: "*/*" },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
}

// Returns { status, error, finalUrl, contentType, html? }
async function fetchUrl(url, { wantBody }) {
  try {
    let res = wantBody ? await request(url, "GET") : await request(url, "HEAD");

    // Many servers mishandle HEAD; confirm any failure with a GET.
    if (!wantBody && !res.ok) {
      res = await request(url, "GET");
    }

    const contentType = res.headers.get("content-type") || "";
    let html;
    if (wantBody && res.ok && contentType.includes("text/html")) {
      html = await res.text();
    } else {
      await res.body?.cancel().catch(() => {});
    }

    const cacheStatus = (res.headers.get("cf-cache-status") || "").toUpperCase() || null;
    const challenged = (res.headers.get("cf-mitigated") || "").toLowerCase() === "challenge";
    return { status: res.status, error: null, finalUrl: res.url || url, contentType, html, cacheStatus, challenged };
  } catch (err) {
    const error = err.name === "TimeoutError" ? "Timeout" : err.cause?.code || err.message;
    return { status: null, error, finalUrl: url, contentType: "" };
  }
}

// The site (or its firewall) refused the scanner, rather than the page being missing.
const BLOCKED_STATUSES = new Set([403, 429]);
function isBlockedResponse(result) {
  return !result.error && (BLOCKED_STATUSES.has(result.status) || result.challenged);
}

function isBroken(result, site) {
  if (result.error) return true;
  if (site.ignoreStatusCodes?.includes(result.status)) return false;
  if (NOT_BROKEN_STATUSES.has(result.status)) return false;
  return result.status >= 400;
}

async function scanSite(site) {
  const started = Date.now();
  const startUrl = new URL(site.url).toString();
  const siteHost = normalizeHost(new URL(startUrl).host);
  const ignore = [...DEFAULT_IGNORE_PATTERNS, ...(site.ignoreLinkPatterns || [])];
  const maxPages = site.linkScanMaxPages || MAX_PAGES_PER_SITE;

  const shouldIgnore = (url) => ignore.some((p) => url.toLowerCase().includes(p.toLowerCase()));

  // url -> { kind, foundOn:Set, result? }
  const seen = new Map();
  const pageQueue = [startUrl];
  const queuedPages = new Set([startUrl]);
  let pagesScanned = 0;
  let truncated = false;

  const record = (url, kind, foundOn) => {
    let entry = seen.get(url);
    if (!entry) {
      entry = { kind, foundOn: new Set() };
      seen.set(url, entry);
    }
    if (foundOn && entry.foundOn.size < MAX_FOUND_ON) entry.foundOn.add(foundOn);
    return entry;
  };

  record(startUrl, "link", null);

  // Phase 1: crawl internal pages, collecting every internal reference.
  // Workers keep waiting while other workers are mid-fetch, since those
  // fetches can add new pages to the queue.
  let inFlight = 0;
  async function crawlWorker() {
    while (true) {
      if (pageQueue.length === 0) {
        if (inFlight === 0) return;
        await sleep(50);
        continue;
      }
      if (pagesScanned >= maxPages || Date.now() - started > MAX_SITE_DURATION_MS) {
        truncated = true;
        return;
      }
      const pageUrl = pageQueue.shift();
      pagesScanned++;
      inFlight++;

      try {
        const result = await fetchUrl(pageUrl, { wantBody: true });
        seen.get(pageUrl).result = result;

        // Don't parse pages that redirected off-site.
        if (!result.html || !isInternal(result.finalUrl, siteHost)) continue;

        // A redirect to a page we've already queued would just be parsed twice.
        const finalUrl = resolveUrl(result.finalUrl, pageUrl) || pageUrl;
        if (finalUrl !== pageUrl) {
          if (queuedPages.has(finalUrl)) continue;
          queuedPages.add(finalUrl);
        }

        for (const ref of extractRefs(result.html)) {
          const url = resolveUrl(ref.url, finalUrl);
          if (!url || !isInternal(url, siteHost) || shouldIgnore(url)) continue;

          const isPage = ref.kind === "link" && looksLikePage(url);
          record(url, isPage ? "link" : "file", finalUrl);

          if (isPage && !queuedPages.has(url)) {
            queuedPages.add(url);
            pageQueue.push(url);
          }
        }
      } finally {
        inFlight--;
      }
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY_PER_SITE }, crawlWorker));
  if (pageQueue.length) truncated = true;

  // If the site refuses the scanner at the homepage, nothing was really
  // scanned: report that instead of a misleading "no broken links".
  const home = seen.get(startUrl).result;
  if (isBlockedResponse(home)) {
    throw new Error(`Scan blocked by the site (HTTP ${home.status}${home.challenged ? ", bot challenge" : ""})`);
  }

  // If the homepage itself is unreachable, that's an outage (the 10-minute
  // status check already alerts on it), not a broken link.
  if (isBroken(home, site)) {
    throw new Error(`Homepage unreachable (${home.error || `HTTP ${home.status}`})`);
  }

  // Phase 2: check every reference we haven't fetched yet (files + pages beyond the cap).
  const unchecked = [...seen.entries()].filter(([, e]) => !e.result);
  let idx = 0;
  async function checkWorker() {
    while (idx < unchecked.length) {
      const [url, entry] = unchecked[idx++];
      entry.result = await fetchUrl(url, { wantBody: false });
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY_PER_SITE }, checkWorker));

  // Phase 3: retry anything that looks broken once, to filter out blips.
  const suspects = [...seen.entries()].filter(([, e]) => isBroken(e.result, site));
  for (const [url, entry] of suspects) {
    await sleep(500);
    const retry = await fetchUrl(url, { wantBody: false });
    if (!isBroken(retry, site)) entry.result = retry;
  }

  // Phase 4: files answered from Cloudflare's cache are re-checked on the
  // site's own server, to catch files that were deleted but are still cached.
  const cachedFiles = [...seen.entries()].filter(
    ([, e]) => e.kind === "file" && !isBroken(e.result, site) && CACHED_STATUSES.has(e.result.cacheStatus),
  );
  const bustStamp = Date.now();
  let fileIdx = 0;
  async function originWorker() {
    while (fileIdx < cachedFiles.length) {
      const [url, entry] = cachedFiles[fileIdx++];
      const bust = new URL(url);
      bust.searchParams.set(CACHE_BUST_PARAM, String(bustStamp));
      let origin = await fetchUrl(bust.toString(), { wantBody: false });
      // Only trust the answer if it really bypassed the cache.
      if (CACHED_STATUSES.has(origin.cacheStatus)) continue;
      if (MISSING_ON_SERVER_STATUSES.has(origin.status)) {
        await sleep(500);
        origin = await fetchUrl(bust.toString(), { wantBody: false });
        if (MISSING_ON_SERVER_STATUSES.has(origin.status)) entry.originStatus = origin.status;
      }
    }
  }
  await Promise.all(Array.from({ length: CONCURRENCY_PER_SITE }, originWorker));

  const missingOnServer = [...seen.entries()]
    .filter(([, e]) => e.originStatus)
    .map(([url, e]) => ({
      url,
      type: "file",
      originStatus: e.originStatus,
      error: `HTTP ${e.originStatus} on server (still served from Cloudflare's cache)`,
      foundOn: [...e.foundOn],
    }))
    .sort((a, b) => a.url.localeCompare(b.url));

  const broken = [...seen.entries()]
    .filter(([, e]) => isBroken(e.result, site))
    .map(([url, e]) => ({
      url,
      type: e.kind === "file" ? "file" : "page",
      status: e.result.status,
      error: e.result.error || `HTTP ${e.result.status}`,
      foundOn: [...e.foundOn],
    }))
    .sort((a, b) => a.url.localeCompare(b.url));

  // Pages the crawler was refused partway through (e.g. rate limiting kicked in).
  const blockedPages = [...seen.values()].filter(
    (e) => e.kind === "link" && e.result && isBlockedResponse(e.result),
  ).length;

  return {
    name: site.name,
    url: site.url,
    platform: site.platform,
    pagesScanned,
    blockedPages,
    linksChecked: seen.size,
    truncated,
    broken,
    missingOnServer,
    cachedFilesChecked: cachedFiles.length,
    durationMs: Date.now() - started,
    checkedAt: new Date().toISOString(),
  };
}

async function sendSlackAlert(newBySite) {
  const webhookUrl = process.env.SLACK_WEBHOOK_URL;
  if (!webhookUrl || newBySite.length === 0) return false;

  const MAX_PER_SITE = 5;
  const listLines = (items) => {
    const lines = items
      .slice(0, MAX_PER_SITE)
      .map((l) => `   ◦ ${l.url} — ${l.error}${l.foundOn[0] ? ` (on ${l.foundOn[0]})` : ""}`);
    if (items.length > MAX_PER_SITE) lines.push(`   ◦ …and ${items.length - MAX_PER_SITE} more`);
    return lines.join("\n");
  };
  const plural = (n, word) => `${n} ${word}${n > 1 ? "s" : ""}`;

  const blocks = newBySite.map(({ site, links, missing }) => {
    const parts = [];
    if (links.length) {
      parts.push(`• *${site.name}* (${site.platform}) — ${plural(links.length, "new broken link")}\n${listLines(links)}`);
    }
    if (missing.length) {
      parts.push(
        `• *${site.name}* (${site.platform}) — ${plural(missing.length, "file")} missing on the server ` +
          `(still loading from Cloudflare's cache, will break when the cached copy expires)\n${listLines(missing)}`,
      );
    }
    return parts.join("\n\n");
  });

  const message = {
    text:
      `🔗 *Broken Link Scan*\n\nNew issues found:\n${blocks.join("\n\n")}\n\n` +
      `Full list: https://lturf.github.io/dsm-status-dashboard/`,
  };

  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(message),
  });
  return res.ok;
}

async function main() {
  const sites = JSON.parse(fs.readFileSync(SITES_FILE, "utf-8")).filter((s) => !s.skipLinkScan);

  let previous = { sites: [] };
  try {
    previous = JSON.parse(fs.readFileSync(OUTPUT_FILE, "utf-8"));
  } catch {
    // first run
  }

  console.log(`Scanning ${sites.length} sites for broken links (max ${MAX_PAGES_PER_SITE} pages each)...`);

  const results = [];
  for (let i = 0; i < sites.length; i += SITES_IN_PARALLEL) {
    const batch = sites.slice(i, i + SITES_IN_PARALLEL);
    const batchResults = await Promise.all(
      batch.map((site) =>
        scanSite(site).catch((err) => ({
          name: site.name,
          url: site.url,
          platform: site.platform,
          pagesScanned: 0,
          linksChecked: 0,
          truncated: false,
          broken: [],
          missingOnServer: [],
          scanError: err.message,
          checkedAt: new Date().toISOString(),
        })),
      ),
    );
    for (const r of batchResults) {
      console.log(
        `${r.scanError ? "⏭️ " : r.broken.length || r.missingOnServer.length ? "⚠️ " : "✅"} ${r.name} — ` +
          `${r.pagesScanned} pages, ${r.linksChecked} links, ${r.broken.length} broken` +
          `${r.missingOnServer.length ? `, ${r.missingOnServer.length} missing on server (cached)` : ""}` +
          `${r.truncated ? " (page cap reached)" : ""}${r.scanError ? ` [scan error: ${r.scanError}]` : ""}`,
      );
    }
    results.push(...batchResults);
  }

  fs.writeFileSync(
    OUTPUT_FILE,
    JSON.stringify({ checkedAt: new Date().toISOString(), sites: results }, null, 2),
  );
  console.log(`${OUTPUT_FILE} updated`);

  // Only alert on issues that weren't already reported in the previous scan.
  const newBySite = results
    .map((r) => {
      const prev = previous.sites?.find((p) => p.url === r.url);
      const prevBroken = new Set((prev?.broken || []).map((b) => b.url));
      const prevMissing = new Set((prev?.missingOnServer || []).map((b) => b.url));
      return {
        site: r,
        links: r.broken.filter((b) => !prevBroken.has(b.url)),
        missing: r.missingOnServer.filter((b) => !prevMissing.has(b.url)),
      };
    })
    .filter((x) => x.links.length > 0 || x.missing.length > 0);

  if (newBySite.length) {
    const sent = await sendSlackAlert(newBySite);
    console.log(sent ? "Slack broken-link alert sent" : "New issues found (Slack not configured)");
  } else {
    console.log("No new broken links");
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
