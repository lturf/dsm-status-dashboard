// Daily broken-link scan (CTF-413).
//
// Crawls each site in sites.json (internal pages only, capped per site),
// checks every internal link, image and file it finds, writes links.json,
// and sends a Slack alert when NEW broken links appear.
//
// Optional per-site settings in sites.json:
//   "linkScanMaxPages": 200            override the page cap for one site
//   "ignoreLinkPatterns": ["/old-promo"] skip URLs containing any of these strings
//   "skipLinkScan": true               leave this site out of the link scan

import fs from "fs";

const SITES_FILE = process.env.SITES_FILE || "sites.json";
const OUTPUT_FILE = process.env.LINKS_FILE || "links.json";

const MAX_PAGES_PER_SITE = Number(process.env.LINK_SCAN_MAX_PAGES || 200);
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

    return { status: res.status, error: null, finalUrl: res.url || url, contentType, html };
  } catch (err) {
    const error = err.name === "TimeoutError" ? "Timeout" : err.cause?.code || err.message;
    return { status: null, error, finalUrl: url, contentType: "" };
  }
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

  // If the homepage itself is unreachable, that's an outage (the 10-minute
  // status check already alerts on it), not a broken link.
  const home = seen.get(startUrl).result;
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

  return {
    name: site.name,
    url: site.url,
    platform: site.platform,
    pagesScanned,
    linksChecked: seen.size,
    truncated,
    broken,
    durationMs: Date.now() - started,
    checkedAt: new Date().toISOString(),
  };
}

async function sendSlackAlert(newBySite) {
  const webhookUrl = process.env.SLACK_WEBHOOK_URL;
  if (!webhookUrl || newBySite.length === 0) return false;

  const MAX_PER_SITE = 5;
  const blocks = newBySite.map(({ site, links }) => {
    const lines = links
      .slice(0, MAX_PER_SITE)
      .map((l) => `   ◦ ${l.url} — ${l.error}${l.foundOn[0] ? ` (on ${l.foundOn[0]})` : ""}`);
    if (links.length > MAX_PER_SITE) lines.push(`   ◦ …and ${links.length - MAX_PER_SITE} more`);
    return `• *${site.name}* (${site.platform}) — ${links.length} new broken link${links.length > 1 ? "s" : ""}\n${lines.join("\n")}`;
  });

  const message = {
    text:
      `🔗 *Broken Link Scan*\n\nNew broken links found:\n${blocks.join("\n\n")}\n\n` +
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
          scanError: err.message,
          checkedAt: new Date().toISOString(),
        })),
      ),
    );
    for (const r of batchResults) {
      console.log(
        `${r.scanError ? "⏭️ " : r.broken.length ? "⚠️ " : "✅"} ${r.name} — ${r.pagesScanned} pages, ${r.linksChecked} links, ` +
          `${r.broken.length} broken${r.truncated ? " (page cap reached)" : ""}${r.scanError ? ` [scan error: ${r.scanError}]` : ""}`,
      );
    }
    results.push(...batchResults);
  }

  fs.writeFileSync(
    OUTPUT_FILE,
    JSON.stringify({ checkedAt: new Date().toISOString(), sites: results }, null, 2),
  );
  console.log(`${OUTPUT_FILE} updated`);

  // Only alert on links that weren't already broken in the previous scan.
  const newBySite = results
    .map((r) => {
      const prev = previous.sites?.find((p) => p.url === r.url);
      const prevBroken = new Set((prev?.broken || []).map((b) => b.url));
      return { site: r, links: r.broken.filter((b) => !prevBroken.has(b.url)) };
    })
    .filter((x) => x.links.length > 0);

  if (newBySite.length) {
    const sent = await sendSlackAlert(newBySite);
    console.log(sent ? "Slack broken-link alert sent" : "New broken links found (Slack not configured)");
  } else {
    console.log("No new broken links");
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main();
}
