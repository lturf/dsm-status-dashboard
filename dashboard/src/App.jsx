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
    return <p className="links-meta">Link scan failed: {linkScan.scanError}</p>;
  }

  const { broken, pagesScanned, checkedAt } = linkScan;
  const missing = linkScan.missingOnServer || [];
  const scannedText =
    `${pagesScanned} page${pagesScanned === 1 ? "" : "s"} scanned ${new Date(checkedAt).toLocaleDateString()}` +
    (linkScan.truncated ? " (page limit reached, not all pages checked)" : "");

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
  const isUp = site.status === "up";

  return (
    <div className={`status-card ${isUp ? "up" : "down"}`}>
      <a href={site.url} target="_blank" rel="noopener noreferrer" className="card-link">
        <div className="card-header">
          <h2 className="site-name">{site.name}</h2>
          <span className={`status-label ${isUp ? "online" : "offline"}`}>
            <span className={`status-dot ${isUp ? "online" : "offline"}`}></span>
            {isUp ? "Online" : "Down"}
          </span>
        </div>

        <p className="site-meta">Platform: {site.platform}</p>
        <p className="site-meta">
          Response time: {site.responseTime ? `${site.responseTime}ms` : "N/A"}
        </p>
        {site.error && <p className="error-text">Error: {site.error}</p>}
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
            : "All sites are online"}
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
            if (a.status === "down" && b.status !== "down") return -1;
            if (a.status !== "down" && b.status === "down") return 1;
            return 0;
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
