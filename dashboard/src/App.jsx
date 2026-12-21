import { useState, useEffect } from "react";
import "./App.css";

function shortPath(url) {
  try {
    const u = new URL(url);
    return decodeURI(u.pathname + u.search) || "/";
  } catch {
    return url;
  }
}

function LinkList({ links }) {
  return (
    <ul>
      {links.map((link) => (
        <li key={link.url}>
          <a href={link.url} target="_blank" rel="noopener noreferrer" className="broken-url">
            {shortPath(link.url)}
          </a>
          <span className="broken-reason">
            {link.type === "file" ? "File · " : ""}
            {link.error}
          </span>
          {link.foundOn.length > 0 && (
            <span className="found-on">
              Found on{" "}
              {link.foundOn.map((page, i) => (
                <span key={page}>
                  {i > 0 && ", "}
                  <a href={page} target="_blank" rel="noopener noreferrer">
                    {shortPath(page)}
                  </a>
                </span>
              ))}
            </span>
          )}
        </li>
      ))}
    </ul>
  );
}

function BrokenLinks({ linkScan }) {
  if (!linkScan) return null;

  if (linkScan.scanError) {
    const blocked = linkScan.scanError.startsWith("Scan blocked");
    return (
      <p className={`links-meta ${blocked ? "links-blocked" : ""}`}>
        {blocked ? `Link scan couldn't run: ${linkScan.scanError.replace("Scan blocked", "blocked")}` : `Link scan failed: ${linkScan.scanError}`}
      </p>
    );
  }

  const { broken, pagesScanned, checkedAt } = linkScan;
  const missing = linkScan.missingOnServer || [];
  const scannedText =
    `${pagesScanned} page${pagesScanned === 1 ? "" : "s"} scanned ${new Date(checkedAt).toLocaleDateString()}` +
    (linkScan.truncated ? " (page limit reached, not all pages checked)" : "") +
    (linkScan.blockedPages ? ` (${linkScan.blockedPages} page${linkScan.blockedPages > 1 ? "s" : ""} blocked the scanner)` : "");

  if (broken.length === 0 && missing.length === 0) {
    return <p className="links-meta links-ok">No broken links · {scannedText}</p>;
  }

  return (
    <>
      {broken.length > 0 && (
        <details className="broken-links">
          <summary>
            <span className="broken-count">
              {broken.length} broken link{broken.length > 1 ? "s" : ""}
            </span>
            <span className="links-meta-inline">{scannedText}</span>
          </summary>
          <LinkList links={broken} />
        </details>
      )}
      {missing.length > 0 && (
        <details className="broken-links missing-on-server">
          <summary>
            <span className="broken-count">
              {missing.length} file{missing.length > 1 ? "s" : ""} missing on server
            </span>
            {broken.length === 0 && <span className="links-meta-inline">{scannedText}</span>}
          </summary>
          <p className="missing-note">
            {missing.length > 1 ? "These still load" : "This still loads"} for visitors from Cloudflare&apos;s
            cache, but {missing.length > 1 ? "have" : "has"} been deleted from the website&apos;s server and will
            break when the cached copy expires.
          </p>
          <LinkList links={missing} />
        </details>
      )}
    </>
  );
}

function StatusCard({ site, linkScan }) {
  const state = site.status === "up" ? "up" : site.status === "blocked" ? "blocked" : "down";
  const label = { up: "Online", blocked: "Can't check", down: "Down" }[state];
  const dot = { up: "online", blocked: "blocked", down: "offline" }[state];

  return (
    <div className={`status-card ${state}`}>
      <a href={site.url} target="_blank" rel="noopener noreferrer" className="card-link">
        <div className="card-header">
          <h2 className="site-name">{site.name}</h2>
          <span className={`status-label ${dot}`}>
            <span className={`status-dot ${dot}`}></span>
            {label}
          </span>
        </div>

        <p className="site-meta">Platform: {site.platform}</p>
        <p className="site-meta">
          Response time: {site.responseTime ? `${site.responseTime}ms` : "N/A"}
        </p>
        {state === "blocked" ? (
          <p className="blocked-text">
            {site.error}. The site is probably fine for visitors, but the monitor can&apos;t check it.
          </p>
        ) : (
          site.error && <p className="error-text">Error: {site.error}</p>
        )}
        <p className="time-checked">Last checked: {new Date(site.checkedAt).toLocaleString()}</p>
      </a>

      <BrokenLinks linkScan={linkScan} />
    </div>
  );
}

export default function App() {
  const [sites, setSites] = useState([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState(null);
  const [linkScans, setLinkScans] = useState({});

  useEffect(() => {
    fetch(import.meta.env.BASE_URL + "status.json")
      .then((res) => res.json())
      .then((data) => {
        setSites(data);
        setLoading(false);
      })
      .catch((err) => {
        setError(err.message);
        setLoading(false);
      });

    // Daily broken-link scan results. Optional: the dashboard works without them.
    fetch(import.meta.env.BASE_URL + "links.json")
      .then((res) => (res.ok ? res.json() : null))
      .then((data) => {
        if (!data?.sites) return;
        setLinkScans(Object.fromEntries(data.sites.map((s) => [s.url, s])));
      })
      .catch(() => {});
  }, []);

  const downCount = sites.filter((s) => s.status === "down").length;
  const blockedCount = sites.filter((s) => s.status === "blocked").length;
  const brokenLinkCount = Object.values(linkScans).reduce(
    (sum, scan) => sum + (scan.broken?.length || 0),
    0,
  );
  const missingFileCount = Object.values(linkScans).reduce(
    (sum, scan) => sum + (scan.missingOnServer?.length || 0),
    0,
  );
  const sitesWithBrokenLinks = Object.values(linkScans).filter((scan) => scan.broken?.length).length;

  return (
    <div className={"container"}>
      <h1>Website Status Dashboard</h1>

      {!loading && !error && (
        <p className={`summary-text ${downCount > 0 ? "summary-down" : "summary-up"}`}>
          {downCount > 0
            ? `${downCount} site${downCount > 1 ? "s are" : " is"} down`
            : blockedCount > 0
              ? "No sites are down"
              : "All sites are online"}
          {blockedCount > 0 && (
            <span className="summary-blocked">
              {" "}
              · {blockedCount} site{blockedCount > 1 ? "s" : ""} can&apos;t be checked (monitor blocked)
            </span>
          )}
          {brokenLinkCount > 0 && (
            <span className="summary-links">
              {" "}
              · {brokenLinkCount} broken link{brokenLinkCount > 1 ? "s" : ""} across{" "}
              {sitesWithBrokenLinks} site{sitesWithBrokenLinks > 1 ? "s" : ""}
            </span>
          )}
          {missingFileCount > 0 && (
            <span className="summary-missing">
              {" "}
              · {missingFileCount} file{missingFileCount > 1 ? "s" : ""} missing on server
            </span>
          )}
        </p>
      )}

      {loading && <p>Loading...</p>}
      {error && <p className="error-message">Failed to load status: {error}</p>}

      <div className={"status-grid"}>
        {[...sites]
          .sort((a, b) => {
            const rank = { down: 0, blocked: 1 };
            return (rank[a.status] ?? 2) - (rank[b.status] ?? 2);
          })
          .map((site) => (
            <StatusCard key={site.url} site={site} linkScan={linkScans[site.url]} />
          ))}
      </div>

      <div className="request-site-wrapper">
        <a
          href="https://designsquadmedia.atlassian.net/jira/core/form/5cad7fdf-dafe-4cc4-ac17-e2553552fed2?atlOrigin=eyJpIjoiMTNmNDllOTYwZjk5NDM5Mzg2ODFmYWRjOGRhYzc2NTgiLCJwIjoiaiJ9"
          target="_blank"
          rel="noopener noreferrer"
          className="request-site-button"
        >
          Request A Site To Monitor
        </a>
      </div>

      <footer>
        <p className={"footer-link"}>
          Check{" "}
          <a href="https://www.downdetector.com/" target="_blank" rel="noopener noreferrer">
            DownDetector
          </a>{" "}
          for reported outages.
        </p>
      </footer>
    </div>
  );
}
