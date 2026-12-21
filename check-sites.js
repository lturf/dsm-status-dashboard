import fs from "fs";

const SITES_FILE = process.env.SITES_FILE || "sites.json";
const STATUS_FILE = process.env.STATUS_FILE || "status.json";
// Remembers when the last "monitor blocked" Slack heads-up went out.
const STATE_FILE = process.env.MONITOR_STATE_FILE || "monitor-state.json";

// Responses that mean a firewall or bot protection refused the monitor's
// request. The site is usually fine for visitors, so these are reported as
// "blocked" instead of "down".
const BLOCKED_STATUSES = new Set([401, 403, 429]);
const BLOCKED_ALERT_INTERVAL_MS = 24 * 60 * 60 * 1000;

const sites = JSON.parse(fs.readFileSync(SITES_FILE, "utf-8"));

let previousResults = [];

try {
  previousResults = JSON.parse(fs.readFileSync(STATUS_FILE, "utf-8"));
} catch {
  previousResults = [];
}

let monitorState = {};

try {
  monitorState = JSON.parse(fs.readFileSync(STATE_FILE, "utf-8"));
} catch {
  monitorState = {};
}

// Best guess at which firewall/CDN answered, from the response headers.
function detectFirewall(headers) {
  const server = (headers.get("server") || "").toLowerCase();
  if (headers.get("cf-ray") || server.includes("cloudflare")) return "Cloudflare";
  if (headers.get("x-sucuri-id") || server.includes("sucuri")) return "Sucuri";
  if (server.includes("imunify")) return "Imunify360";
  if (headers.get("x-iinfo") || (headers.get("x-cdn") || "").toLowerCase().includes("imperva")) return "Imperva";
  if (server.includes("akamai")) return "Akamai";
  if (server.includes("bunny")) return "BunnyCDN";
  return headers.get("server") || null;
}

async function checkSite(site) {
  const start = Date.now();

  try {
    const res = await fetch(site.url, { signal: AbortSignal.timeout(10000) });
    const responseTime = Date.now() - start;

    const html = await res.text();
    const lowerHtml = html.toLowerCase();

    const issuePhrases = [
      "site has been suspended",
      "account suspended",
      "this site is currently unavailable",
      "site suspended",
      "website suspended",
      "domain suspended",
      "page not found",
    ];

    const matchedPhrase = issuePhrases.find((phrase) => lowerHtml.includes(phrase));

    if (site.ignoreStatusCodes?.includes(res.status)) {
      return {
        name: site.name,
        url: site.url,
        platform: site.platform,
        status: "up",
        statusCode: res.status,
        responseTime,
        error: null,
        checkedAt: new Date().toISOString(),
      };
    }

    const challenged = (res.headers.get("cf-mitigated") || "").toLowerCase() === "challenge";
    if (BLOCKED_STATUSES.has(res.status) || challenged) {
      const firewall = detectFirewall(res.headers);
      return {
        name: site.name,
        url: site.url,
        platform: site.platform,
        status: "blocked",
        statusCode: res.status,
        responseTime,
        error: `Monitor blocked (HTTP ${res.status}${challenged ? ", bot challenge" : ""}${firewall ? ` by ${firewall}` : ""})`,
        blockedBy: firewall,
        server: res.headers.get("server"),
        checkedAt: new Date().toISOString(),
      };
    }

    if (!res.ok) {
      return {
        name: site.name,
        url: site.url,
        platform: site.platform,
        status: "down",
        statusCode: res.status,
        responseTime,
        error: `HTTP ${res.status}`,
        checkedAt: new Date().toISOString(),
      };
    }

    if (matchedPhrase) {
      return {
        name: site.name,
        url: site.url,
        platform: site.platform,
        status: "down",
        statusCode: res.status,
        responseTime,
        error: `Problem phrase detected: "${matchedPhrase}"`,
        checkedAt: new Date().toISOString(),
      };
    }

    return {
      name: site.name,
      url: site.url,
      platform: site.platform,
      status: "up",
      statusCode: res.status,
      responseTime,
      error: null,
      checkedAt: new Date().toISOString(),
    };
  } catch (err) {
    return {
      name: site.name,
      url: site.url,
      platform: site.platform,
      status: "down",
      statusCode: null,
      responseTime: null,
      error: err.message,
      checkedAt: new Date().toISOString(),
    };
  }
}

async function sendSlackAlert(downSites) {
  const webhookUrl = process.env.SLACK_WEBHOOK_URL;
  if (!webhookUrl) return;

  const lines = downSites.map((s) => `• *${s.name}* (${s.platform}) — ${s.error}`);

  const message = {
    text: `🚨 *Website Monitor Alert*\n\nThe following sites are down:\n${lines.join("\n")}`,
  };

  await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(message),
  });
}

async function sendSlackRecoveryAlert(recoveredSites) {
  const webhookUrl = process.env.SLACK_WEBHOOK_URL;
  if (!webhookUrl) return;

  const lines = recoveredSites.map(
    (s) => `• *${s.name}* (${s.platform}) — back online (${s.responseTime}ms)`,
  );

  const message = {
    text: `✅ *Website Monitor Recovery*\n\nThe following sites are back online:\n${lines.join("\n")}`,
  };

  await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(message),
  });
}

async function sendSlackBlockedAlert(blockedSites) {
  const webhookUrl = process.env.SLACK_WEBHOOK_URL;
  if (!webhookUrl) return false;

  const byFirewall = {};
  for (const s of blockedSites) {
    const key = s.blockedBy ? `HTTP ${s.statusCode} from ${s.blockedBy}` : `HTTP ${s.statusCode}`;
    (byFirewall[key] ||= []).push(s);
  }
  const groups = Object.entries(byFirewall).map(
    ([reason, list]) => `*${reason}:* ${list.map((s) => s.name).join(", ")}`,
  );

  const message = {
    text:
      `⚠️ *Website Monitor: checks blocked*\n\n` +
      `${blockedSites.length} site${blockedSites.length > 1 ? "s" : ""} refused the uptime check. ` +
      `They're probably fine for visitors: this usually means a firewall or bot protection is blocking ` +
      `the monitor's requests, so these sites can't be monitored until it's allowed through.\n\n` +
      `${groups.join("\n")}\n\n` +
      `You won't get another heads-up about blocked checks for 24 hours. ` +
      `Dashboard: https://lturf.github.io/dsm-status-dashboard/`,
  };

  const res = await fetch(webhookUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(message),
  });
  return res.ok;
}

async function checkInBatches(sites, batchSize = 5) {
  const results = [];

  for (let i = 0; i < sites.length; i += batchSize) {
    const batch = sites.slice(i, i + batchSize);
    const batchResults = await Promise.all(batch.map(checkSite));
    results.push(...batchResults);
  }

  return results;
}

async function main() {
  console.log(`Checking ${sites.length} sites...`);

  const results = await checkInBatches(sites, 5);

  results.forEach((r) => {
    console.log(
      `${r.status === "up" ? "✅" : r.status === "blocked" ? "🚫" : "❌"} ${r.name} — ${r.status} ` +
        `${r.responseTime ? `(${r.responseTime}ms)` : ""}${r.status === "blocked" ? ` ${r.error}` : ""}`,
    );
  });

  fs.writeFileSync(STATUS_FILE, JSON.stringify(results, null, 2));
  console.log("status.json updated");

  const newlyDownSites = results.filter((site) => {
    const previous = previousResults.find((oldSite) => oldSite.url === site.url);

    return site.status === "down" && previous?.status !== "down";
  });

  const recoveredSites = results.filter((site) => {
    const previous = previousResults.find((oldSite) => oldSite.url === site.url);

    return site.status === "up" && previous?.status === "down";
  });

  if (newlyDownSites.length > 0) {
    await sendSlackAlert(newlyDownSites);
    console.log("Slack outage alert sent");
  }

  if (recoveredSites.length > 0) {
    await sendSlackRecoveryAlert(recoveredSites);
    console.log("Slack recovery alert sent");
  }

  // Blocked checks: one heads-up at most every 24 hours, however often the block flips on and off.
  const newlyBlockedSites = results.filter((site) => {
    const previous = previousResults.find((oldSite) => oldSite.url === site.url);

    return site.status === "blocked" && previous?.status !== "blocked";
  });

  const lastBlockedAlert = Date.parse(monitorState.lastBlockedAlertAt || 0) || 0;
  let blockedAlertSent = false;

  if (newlyBlockedSites.length > 0 && Date.now() - lastBlockedAlert >= BLOCKED_ALERT_INTERVAL_MS) {
    const allBlocked = results.filter((site) => site.status === "blocked");
    blockedAlertSent = await sendSlackBlockedAlert(allBlocked);
    if (blockedAlertSent) {
      monitorState.lastBlockedAlertAt = new Date().toISOString();
      fs.writeFileSync(STATE_FILE, JSON.stringify(monitorState, null, 2) + "\n");
      console.log("Slack blocked-check heads-up sent");
    }
  } else if (newlyBlockedSites.length > 0) {
    console.log(`${newlyBlockedSites.length} newly blocked site(s); heads-up already sent in the last 24 hours`);
  }

  if (newlyDownSites.length === 0 && recoveredSites.length === 0 && newlyBlockedSites.length === 0) {
    console.log("No status changes detected");
  }
}

main();
