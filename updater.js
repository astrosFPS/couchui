// ===================== Update checking =====================
// Pure helpers only — no network calls happen here.
//
// The fetch itself is performed by the main *window's* renderer, not this
// module and not the main process. Main-process fetch uses Node's network
// stack rather than Chromium's, and on some setups (proxy/DNS differences)
// it fails with a bare "fetch failed" even when the app reaches the network
// perfectly well elsewhere. The renderer is the path that demonstrably
// works — the weather and Spotify lookups already go through it.
//
// Nothing about the machine is transmitted: the check is a plain GET of a
// public releases endpoint, and the automatic check is off by default.

function releasesApiUrl(repo) {
  return `https://api.github.com/repos/${repo}/releases/latest`;
}

// Numeric, component-wise comparison. A plain string !== would call 1.10.0
// older than 1.9.0, and a lexicographic sort has the same problem.
// Returns >0 if a is newer, <0 if b is newer, 0 if equal.
function compareVersions(a, b) {
  const clean = (v) => String(v || '').trim().replace(/^v/i, '').split('-')[0];
  const pa = clean(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = clean(b).split('.').map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

// Turns a GitHub release payload into the shape the Settings pane shows.
// A pre-release is ignored so a draft can't be offered as an update.
function parseRelease(release, currentVersion) {
  if (!release || release.prerelease || release.draft) return null;

  const latestVersion = String(release.tag_name || '').replace(/^v/i, '');
  if (!latestVersion) return null;

  // Prefer a .zip asset (what releases are published as here); fall back to
  // the release page so there's always somewhere to send the user.
  const asset = (release.assets || []).find((a) => /\.zip$/i.test(a.name || ''));

  return {
    latestVersion,
    updateAvailable: compareVersions(latestVersion, currentVersion) > 0,
    downloadUrl: asset?.browser_download_url || release.html_url || null,
    releaseUrl: release.html_url || null,
    releaseName: release.name || null,
    publishedAt: release.published_at || null,
  };
}

module.exports = { releasesApiUrl, compareVersions, parseRelease };
