# DSM Website Status Dashboard

This project monitors company websites and alerts the team if a site appears to be down or having issues.

The dashboard checks websites automatically on a schedule and displays their current status in a live dashboard hosted on GitHub Pages.

If a website fails a check, a Slack notification is sent automatically.



## What This Dashboard Monitors

The dashboard can monitor websites built on:

* WordPress
* Shopify
* MorrisCRM
* or any public website URL

Each site is checked regularly to confirm that:

* the website is reachable
* the homepage loads successfully
* the site does not return server errors
* the site responds within a reasonable amount of time
* the site is not displaying common suspension or invalid-page messages



## Dashboard URL

```text
https://lturf.github.io/dsm-status-dashboard/
```



## How It Works

1. cron-job.org triggers the site checks in GitHub Actions every 10 minutes (see **Scheduling** below).
2. The monitoring script checks each configured website.
3. Results are displayed on the live dashboard.
4. If a site goes down, a Slack alert is sent automatically.
5. If a site comes back online, a recovery alert is sent automatically.
6. Once a day, a separate broken-link scan crawls every site and reports broken links on the dashboard and in Slack.
7. If a site's firewall refuses the monitor (HTTP 401/403/429 or a bot challenge), the site is shown as **"Can't check"** instead of down. See **Blocked Checks** below.



## Slack Alerts

Website outage alerts are currently sent to the Slack testing channel.

Example outage alert:

```text
🚨 Website Issue Detected

• Example Website (Shopify) — Timeout
```

Example recovery alert:

```text
✅ Website Recovery Detected

• Example Website (Shopify) — back online
```



## Blocked Checks

Sometimes a site's firewall or bot protection refuses the monitor's requests even though the site works fine for visitors. GitHub Actions runs on shared servers whose addresses are often flagged as bots. Without special handling, these look exactly like outages.

When the uptime check gets **HTTP 401, 403 or 429**, or a Cloudflare bot challenge, the site is marked **blocked** instead of down:

* The dashboard card turns gray with a dashed border and says **"Can't check"**. The summary line counts these separately from down sites.
* The card shows which firewall answered when it can be told from the response headers (Cloudflare, Sucuri, Imunify360, Imperva, Akamai or the server name). That helps whoever manages the hosting allow the monitor through.
* No per-site down or recovery alerts are sent. Instead, Slack gets **one heads-up listing all blocked sites, at most once every 24 hours**, however often the block switches on and off. The time of the last heads-up is stored in `monitor-state.json`.
* If a blocked site then really goes down (timeouts, 5xx errors), the normal outage alert is still sent.

The daily link scan handles this too: if a site refuses the scanner at the homepage, its card says the link scan couldn't run, instead of reporting "no broken links". If pages are refused partway through a crawl, the card shows how many.

The real fix for a blocked site is to have its hosting let the monitor through, ideally by allowing requests that carry a secret header. Allowing all of GitHub's IP addresses isn't safe, because anyone running code on GitHub shares them.



## Broken Link Scan

A daily GitHub Actions workflow (`.github/workflows/check-links.yml`, triggered by cron-job.org at 5:17 AM Eastern) runs `check-links.js`, which:

* crawls each site in `sites.json`, following internal links (up to 500 pages per site; if a site has more, its dashboard card says the page limit was reached)
* checks every internal page link, image and file (PDFs, downloads, etc.) it finds
* treats 404s, other 4xx errors, 5xx errors and timeouts as broken (401/403/406/429 are ignored, since they usually mean bot protection or a login page)
* re-checks anything broken once before reporting it, to filter out blips
* checks images and files on the website's own server when Cloudflare answered from its cache (see below)
* skips admin, cart, checkout, account, login and feed URLs (including Shopify's `/customer_authentication` login links)
* writes results to `links.json`, which the dashboard shows on each site card
* sends a Slack alert only for links that are **newly** broken since the previous scan

### Files missing on the server (Cloudflare cache)

Sites behind Cloudflare can keep serving a cached copy of an image or file for weeks after it has been deleted from the website's server. Visitors see it working until the cached copy expires, and then it suddenly breaks.

When an image or file comes back from Cloudflare's cache (`cf-cache-status: HIT`), the scan checks it again with a one-off `?dsm-check=` parameter so the request reaches the website's own server. If the server answers 404 or 410, the file is listed separately on the dashboard as **"missing on server"**, and Slack gets a one-time alert. Pages are not checked this way, because for pages the cached copy is what visitors actually see.

If a site's Cloudflare settings ignore query strings, the extra check can't get past the cache, and the scan skips it for that file.

External links are not checked. If a site's homepage is down, the link scan skips it (the uptime check already alerts on that).

The scan can be run on demand from the repo's **Actions** tab → **Check Broken Links** → **Run workflow**. Results appear on the dashboard after the next status check deploys (within about 10 minutes).

Optional per-site settings in `sites.json`:

```json
{
  "name": "Example Website",
  "url": "https://example.com",
  "platform": "WordPress",
  "linkScanMaxPages": 1000,
  "ignoreLinkPatterns": ["/old-promo", "/members-only"],
  "skipLinkScan": false
}
```



## Scheduling

GitHub's built-in workflow scheduler proved unreliable for this repo: the 10-minute check often ran only 1-4 times a day. The workflows no longer use GitHub's `schedule:` trigger. Instead, two free [cron-job.org](https://cron-job.org) jobs start them through GitHub's "run workflow" API:

| cron-job.org job | Workflow | Schedule |
|---|---|---|
| DSM – Check Sites | `check-sites.yml` | every 10 minutes |
| DSM – Check Broken Links | `check-links.yml` | daily at 5:17 AM (America/Detroit) |

Each job sends a `POST` to `https://api.github.com/repos/lturf/dsm-status-dashboard/actions/workflows/<workflow file>/dispatches` with the body `{"ref":"main"}` and these headers:

* `Authorization: Bearer <token>`: a fine-grained GitHub token limited to this repo, with **Actions: Read and write** only
* `Accept: application/vnd.github+json`
* `X-GitHub-Api-Version: 2022-11-28`

**When the token expires**, both jobs fail with HTTP 401 and cron-job.org sends a failure email. Generate a new token with the same settings and paste it into both jobs. cron-job.org also disables a job after repeated failures, so re-enable the jobs if they've stopped.

Both workflows can still be run by hand from the **Actions** tab → choose the workflow → **Run workflow**.



## Dashboard Features

The dashboard currently includes:

* live website status monitoring
* response time tracking
* automatic sorting of failed sites to the top
* clickable website cards
* hover animations and interactive UI effects
* responsive glass-style dashboard design
* Jira request button for adding new monitored sites
* daily broken-link report on each website card



## Adding or Removing Websites

Website monitoring requests can now be submitted directly through the Jira request form linked on the dashboard.

Websites can also still be managed manually in:

```text
sites.json
```

Each website entry includes:

* site name
* website URL
* platform type

Example:

```json
{
  "name": "Example Website",
  "url": "https://example.com",
  "platform": "Shopify"
}
```

After updating the file and pushing changes to GitHub, the dashboard will automatically update during the next scheduled check.



## Important Notes

* Website status updates may take a short time to appear due to GitHub Pages caching.
* `status.json` and `links.json` files are generated automatically and generally should not be edited manually.



## Future Improvements

Potential future improvements include:

* historical uptime tracking
* uptime percentage calculations
* response-time warning states
* SSL expiration monitoring
* advanced dashboard filtering/search
* incident history tracking
* admin dashboard for adding/removing websites



## Maintainer

Design Squad Media
