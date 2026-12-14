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

1. GitHub Actions runs automatic site checks every 10 minutes.
2. The monitoring script checks each configured website.
3. Results are displayed on the live dashboard.
4. If a site goes down, a Slack alert is sent automatically.
5. If a site comes back online, a recovery alert is sent automatically.
6. Once a day, a separate broken-link scan crawls every site and reports broken links on the dashboard and in Slack.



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



## Broken Link Scan

A daily GitHub Actions workflow (`.github/workflows/check-links.yml`, runs at about 5:17 AM Eastern) runs `check-links.js`, which:

* crawls each site in `sites.json`, following internal links (up to 200 pages per site)
* checks every internal page link, image and file (PDFs, downloads, etc.) it finds
* treats 404s, other 4xx errors, 5xx errors and timeouts as broken (401/403/429 are ignored, since they usually mean bot protection or a login page)
* re-checks anything broken once before reporting it, to filter out blips
* skips admin, cart, checkout, account and feed URLs
* writes results to `links.json`, which the dashboard shows on each site card
* sends a Slack alert only for links that are **newly** broken since the previous scan

External links are not checked. If a site's homepage is down, the link scan skips it (the uptime check already alerts on that).

The scan can be run on demand from the repo's **Actions** tab → **Check Broken Links** → **Run workflow**. Results appear on the dashboard after the next status check deploys (within about 10 minutes).

Optional per-site settings in `sites.json`:

```json
{
  "name": "Example Website",
  "url": "https://example.com",
  "platform": "WordPress",
  "linkScanMaxPages": 400,
  "ignoreLinkPatterns": ["/old-promo", "/members-only"],
  "skipLinkScan": false
}
```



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

* GitHub Actions scheduled workflows may occasionally run a few minutes late.
* Website status updates may take a short time to appear due to GitHub Pages caching.
* `status.json` and `links.json` files are generated automatically and generally should not be edited manually.
* GitHub Actions scheduling is used as a lightweight monitoring solution and may not always run at exact 10-minute intervals.



## Future Improvements

Potential future improvements include:

* historical uptime tracking
* uptime percentage calculations
* response-time warning states
* SSL expiration monitoring
* advanced dashboard filtering/search
* incident history tracking
* admin dashboard for adding/removing websites
* Cloudflare Worker-based scheduling for more reliable check frequency



## Maintainer

Design Squad Media
