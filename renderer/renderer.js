// ---------- Clock ----------
// Timezone and 12/24h come from Settings → Location. Intl applies the IANA
// database's DST rules itself, so a zone like Pacific/Auckland shifts on its
// own at the right dates with nothing to update here.
let clockSettings = { timeZone: 'system', clockFormat: 'auto', showSeconds: false };
let clockTimer = null;

function updateClock() {
  const now = new Date();
  const opts = {};
  if (clockSettings.timeZone && clockSettings.timeZone !== 'system') {
    opts.timeZone = clockSettings.timeZone;
  }
  const timeOpts = { ...opts, hour: '2-digit', minute: '2-digit' };
  if (clockSettings.showSeconds) timeOpts.second = '2-digit';
  if (clockSettings.clockFormat === '12') timeOpts.hour12 = true;
  if (clockSettings.clockFormat === '24') timeOpts.hour12 = false;

  try {
    document.getElementById('clock-time').textContent =
      now.toLocaleTimeString([], timeOpts);
    document.getElementById('clock-date').textContent =
      now.toLocaleDateString([], { ...opts, weekday: 'long', day: 'numeric', month: 'short' });
  } catch (err) {
    // An invalid saved timezone shouldn't leave a blank clock.
    reportError('clock', `Invalid timezone "${clockSettings.timeZone}": ${err.message}`);
    clockSettings.timeZone = 'system';
  }
}

function restartClock() {
  clearInterval(clockTimer);
  // Tick every second only when seconds are actually displayed.
  clockTimer = setInterval(updateClock, clockSettings.showSeconds ? 1000 : 15000);
  updateClock();
}
restartClock();

// ---------- Weather (Open-Meteo, no API key required) ----------
// Basic WMO weather_code -> icon/label mapping. Nothing fancy, just the essentials.
function describeWeatherCode(code) {
  if (code === 0) return { icon: '☀️', label: 'Clear' };
  if ([1, 2].includes(code)) return { icon: '🌤️', label: 'Partly cloudy' };
  if (code === 3) return { icon: '☁️', label: 'Cloudy' };
  if ([45, 48].includes(code)) return { icon: '🌫️', label: 'Fog' };
  if ([51, 53, 55, 56, 57].includes(code)) return { icon: '🌦️', label: 'Drizzle' };
  if ([61, 63, 65, 66, 67, 80, 81, 82].includes(code)) return { icon: '🌧️', label: 'Rain' };
  if ([71, 73, 75, 77, 85, 86].includes(code)) return { icon: '❄️', label: 'Snow' };
  if ([95, 96, 99].includes(code)) return { icon: '⛈️', label: 'Thunderstorm' };
  return { icon: '', label: '' };
}

let weatherSettings = {
  style: 'detailed', units: 'celsius',
  showIcon: true, showCondition: true, showLocation: true,
  showFeelsLike: false, showHumidity: false, showWind: false,
};

// Open-Meteo is free and unauthenticated, so it rate-limits by IP. A
// minimum gap between requests means no caller — now or later — can turn a
// burst of UI events into a burst of API calls.
const WEATHER_MIN_INTERVAL_MS = 10000;
let lastWeatherFetch = 0;
let weatherInFlight = false;

// force: a deliberate change (units, location) should show immediately
// rather than waiting out the interval. It still can't overlap a request
// already in flight, so it can't be used to stampede either.
async function loadWeather(config, { force = false } = {}) {
  const now = Date.now();
  if (weatherInFlight) return;
  if (!force && now - lastWeatherFetch < WEATHER_MIN_INTERVAL_MS) return;
  weatherInFlight = true;
  lastWeatherFetch = now;
  try {
    await loadWeatherNow(config);
  } finally {
    weatherInFlight = false;
  }
}

async function loadWeatherNow(config) {
  const { latitude, longitude, locationName } = config.weather || {};
  const weatherEl = document.querySelector('.weather');
  if (latitude == null || longitude == null) return;

  // 'minimal' is temperature only — no point asking for fields we won't show.
  const wantsExtras = weatherSettings.style !== 'minimal'
    && (weatherSettings.showFeelsLike || weatherSettings.showHumidity || weatherSettings.showWind);
  const fields = ['temperature_2m', 'weather_code']
    .concat(wantsExtras ? ['apparent_temperature', 'relative_humidity_2m', 'wind_speed_10m'] : []);

  try {
    const url = `https://api.open-meteo.com/v1/forecast?latitude=${latitude}&longitude=${longitude}`
      + `&current=${fields.join(',')}&temperature_unit=${weatherSettings.units}`;
    const res = await fetch(url);
    const data = await res.json();

    // Open-Meteo answers errors with a JSON body that has no `current`,
    // most often when rate-limited. Reading through it produced a
    // TypeError that said nothing useful about the real cause.
    const cur = data.current;
    if (!cur || cur.temperature_2m == null) {
      const reason = data.reason || `unexpected response (HTTP ${res.status})`;
      throw new Error(`Weather unavailable: ${reason}`);
    }
    const temp = Math.round(cur.temperature_2m);
    const condition = describeWeatherCode(cur.weather_code);

    weatherEl.dataset.style = weatherSettings.style;
    document.getElementById('weather-temp').textContent = `${temp}°`;

    // Condition line — icon and label toggle independently.
    const conditionParts = [];
    if (weatherSettings.showIcon && condition.icon) conditionParts.push(condition.icon);
    if (weatherSettings.showCondition && condition.label) conditionParts.push(condition.label);
    document.getElementById('weather-condition').textContent = conditionParts.join(' ');

    // Detail line — place plus any enabled extras, hidden entirely in
    // 'minimal' style so the temperature stands alone.
    const detailParts = [];
    if (weatherSettings.style !== 'minimal') {
      if (weatherSettings.showLocation && locationName) detailParts.push(locationName);
      if (weatherSettings.showFeelsLike && cur.apparent_temperature != null) {
        detailParts.push(`Feels ${Math.round(cur.apparent_temperature)}°`);
      }
      if (weatherSettings.showHumidity && cur.relative_humidity_2m != null) {
        detailParts.push(`${Math.round(cur.relative_humidity_2m)}%`);
      }
      if (weatherSettings.showWind && cur.wind_speed_10m != null) {
        detailParts.push(`${Math.round(cur.wind_speed_10m)} km/h`);
      }
    }
    document.getElementById('weather-place').textContent = detailParts.join(' · ');
  } catch (err) {
    reportError('weather', err.message);
    document.getElementById('weather-place').textContent = 'Weather unavailable';
  }
}

// ---------- App state ----------
let appConfig = null;
let view = 'home';           // 'home' | 'waydroid' | 'spotify' | 'submenu'
let spotifyView = 'home';    // 'home' | 'search' — sub-state within the 'spotify' view
let submenuStack = [];       // stack of submenu tile objects — supports nested submenus
let tileEls = [];
// Bumped on every screen change. A loader that was awaiting data compares it
// afterwards, so it can't draw over a screen the user has since moved to.
let screenId = 0;
let grid = [];                // rows of indices into tileEls, for 2D nav
let focusRow = 0;
let focusCol = 0;
// The Spotify home's left icon rail: a vertical column of indices into
// tileEls, navigated as its own zone. Empty everywhere else.
let railCol = [];
let railPos = 0;
let inRail = false;
// The now-playing bar's buttons, reachable with Down from the bottom row.
// A separate zone like the rail: the bar is global, outside any view.
const npButtons = ['np-volume', 'np-shuffle', 'np-prev', 'np-toggle', 'np-next']
  .map((id) => document.getElementById(id));
const NP_DEFAULT_FOCUS = 3; // play/pause
let inNowPlaying = false;
let npFocus = NP_DEFAULT_FOCUS;

let skin = 'classic';        // 'classic' | 'streaming' — chrome only
let homeLayout = 'grid';     // 'grid' | 'list' | 'carousel'
let skinCategory = 0;        // which header category is selected
let volumeOpen = false;      // volume popup owns input while true
let powerMenuOpen = false;
let powerFocusIndex = 0;
let confirmAction = null;     // action awaiting a second press
let confirmTimeout = null;

const tilesContainer = document.getElementById('tiles');
const viewHeading = document.getElementById('view-heading');
const viewTitle = document.getElementById('view-title');
const powerBtn = document.getElementById('power-btn');
const powerMenu = document.getElementById('power-menu');
const powerMenuItems = Array.from(document.querySelectorAll('.power-menu-item'));

// Shared by every place a tile gets built (home grid, submenus) — one
// place that knows what each tile type does when activated.
function dispatchTile(tile, el) {
  if (tile.type === 'waydroid-hub') openWaydroidHub(tile);
  else if (tile.type === 'spotify-hub') openSpotifyHome();
  else if (tile.type === 'submenu') openSubmenu(tile);
  else if (tile.type === 'apps-hub') openAppsHub();
  else launchTile(tile.id, el);
}

function tileToItem(tile) {
  return {
    id: tile.id,
    label: tile.label,
    subtitle: tile.subtitle || '',
    color: tile.color,
    icon: tile.icon || (tile.type === 'submenu' ? 'folder' : undefined),
    iconImage: tile.imageUrl || null,
    onActivate: (el) => dispatchTile(tile, el),
  };
}

// Waydroid/Spotify's own "Back" tile, and the B button from inside them,
// return here — home if they were opened from the true home screen, or
// back into the submenu that opened them, so a hub inside a submenu
// doesn't dump you all the way out of it.
function goHome() {
  if (submenuStack.length) renderSubmenu();
  else renderHome();
}

// ---------- Submenus (grouping tiles, e.g. "Media", "Gaming") ----------
function openSubmenu(tile) {
  view = 'submenu';
  submenuStack.push(tile);
  renderSubmenu();
}

function backFromSubmenu() {
  submenuStack.pop();
  if (submenuStack.length) renderSubmenu();
  else renderHome();
}

function renderSubmenu() {
  screenId++;
  view = 'submenu';
  const tile = submenuStack[submenuStack.length - 1];
  viewHeading.hidden = false;
  viewTitle.textContent = `${tile.label} — B to go back`;

  const parent = submenuStack[submenuStack.length - 2];
  const items = [
    {
      id: '__back__',
      label: '← Back',
      subtitle: parent ? parent.label : 'Home',
      color: '#5A5D66',
      onActivate: () => backFromSubmenu(),
    },
    ...(tile.tiles || []).map(tileToItem),
  ];
  renderTileGrid(items);
}

// ---------- Home view ----------
const skinNav = document.getElementById('skin-nav');

// The streaming skin's header is built from your existing top-level
// submenus — a submenu is already "a named group of tiles", which is
// exactly what a category is. Tiles that aren't in a submenu go under an
// "All" category first, so nothing becomes unreachable just by switching
// skin. No new config, and no separate notion of a category to keep in
// step with the tiles.
function skinCategories() {
  const submenus = appConfig.tiles.filter((t) => t.type === 'submenu');
  const loose = appConfig.tiles.filter((t) => t.type !== 'submenu');

  if (!submenus.length) return [{ label: 'All', tiles: appConfig.tiles }];

  const categories = submenus.map((t) => ({ label: t.label, tiles: t.tiles || [] }));
  if (loose.length) categories.unshift({ label: 'All', tiles: loose });
  return categories;
}

function renderHome() {
  screenId++;
  view = 'home';
  submenuStack = [];
  viewHeading.hidden = true;

  document.body.classList.toggle('skin-streaming', skin === 'streaming');

  if (skin !== 'streaming') {
    skinNav.classList.remove('visible');
    renderTileGrid(appConfig.tiles.map(tileToItem));
    return;
  }

  const categories = skinCategories();
  skinCategory = Math.min(skinCategory, categories.length - 1);

  skinNav.classList.add('visible');
  skinNav.innerHTML = '';
  const navEls = categories.map((cat, i) => {
    const el = document.createElement('div');
    el.className = 'skin-nav-item' + (i === skinCategory ? ' selected' : '');
    el.textContent = cat.label;
    el.addEventListener('click', () => { skinCategory = i; renderHome(); });
    skinNav.appendChild(el);
    return el;
  });

  renderTileGrid((categories[skinCategory].tiles || []).map(tileToItem));

  // The nav becomes row 0 of the same focus grid, so Up from the tiles
  // lands on it and Left/Right walks the categories — one navigation model
  // rather than a separate mode for the header.
  //
  // The nav entries are appended only after buildGrid() has measured the
  // tiles: it groups tileEls in array order, so adding them earlier would
  // put the header at the bottom of the grid instead of the top.
  requestAnimationFrame(() => {
    buildGrid();

    const navStart = tileEls.length;
    navEls.forEach((el, i) => {
      tileEls.push({
        id: `nav-${i}`, el,
        onActivate: () => { skinCategory = i; renderHome(); },
      });
    });
    grid.unshift(navEls.map((_, i) => navStart + i));

    // Start on the content, not the header — the header is where you go
    // to change category, not where you begin.
    focusRow = grid.length > 1 ? 1 : 0;
    focusCol = 0;
    applyFocus();
  });
}

// ---------- Waydroid sub-grid ----------
async function openWaydroidHub(tile) {
  const screen = ++screenId;
  view = 'waydroid';
  viewHeading.hidden = false;
  viewTitle.textContent = 'Android Apps — B to go back';
  tilesContainer.innerHTML = '<div class="tile-subtitle" style="padding:12px;">Loading Android apps…</div>';

  if (tile.prelaunch) {
    // Fire and forget — starts the waydroid session if it isn't already running.
    window.launcher.launchTile(tile.id).catch(() => {});
  }

  const result = await window.launcher.listWaydroidApps();
  if (screen !== screenId) return;
  if (!result.ok) {
    reportError('waydroid-list', result.error);
    tilesContainer.innerHTML = '<div class="tile-subtitle" style="padding:12px;">Couldn\'t load Android apps — see error.log for details.</div>';
    return;
  }
  const items = [
    {
      id: '__back__',
      label: '← Back',
      subtitle: 'Home',
      color: '#5A5D66',
      onActivate: () => goHome(),
    },
    {
      id: '__install_apk__',
      label: '＋ Install APK',
      subtitle: 'Browse for a file',
      color: '#7ED17E',
      onActivate: () => openApkBrowser(tile),
    },
    // No apps yet is a normal state on a fresh Waydroid, not an error —
    // the Install tile above is exactly what you need at that point, so
    // the grid still renders rather than being replaced by a message.
    ...result.apps.map((app) => ({
      id: app.packageName,
      label: app.name,
      subtitle: 'Android app',
      color: '#2D9CDB',
      onActivate: (el) => launchWaydroidApp(app.packageName, el),
    })),
  ];
  renderTileGrid(items);
}

// ---------- Apps library ----------
// Everything installed on the machine, discovered from desktop entries, so
// an app added from the App Centre appears here without touching
// config.json. Laid out as rows, the same renderer the Spotify home uses.
// `keep` is the tile to focus once drawn: { id, row }, where row is the
// heading it was under.
async function openAppsHub(keep = null) {
  const screen = ++screenId;
  view = 'apps';
  viewHeading.hidden = false;
  viewTitle.textContent = 'Apps — X to favourite · B to go back';
  tilesContainer.innerHTML = '<div class="tile-subtitle" style="padding:12px;">Looking for installed apps…</div>';

  const result = await window.launcher.appsList();
  if (screen !== screenId) return;
  if (!result.ok) {
    reportError('apps-list', result.error);
    tilesContainer.innerHTML = '<div class="tile-subtitle" style="padding:12px;">Couldn\'t read installed apps — see error.log.</div>';
    return;
  }

  const toTile = (app) => ({
    id: `app:${app.id}`,
    label: app.name,
    subtitle: app.comment || '',
    iconImage: app.icon ? `file://${app.icon}` : null,
    color: app.isGame ? '#6C5CE7' : '#2D9CDB',
    appId: app.id,
    onActivate: (el) => launchInstalledApp(app.id, el),
  });

  const sections = [{
    items: [{
      id: '__back__',
      label: '← Back',
      subtitle: 'Home',
      color: '#5A5D66',
      onActivate: () => goHome(),
    }],
  }];

  // Favourites and Recent are omitted entirely when empty rather than
  // shown as empty rows — a row with nothing in it is just an obstacle to
  // navigate past.
  if (result.favourites.length) {
    sections.push({ title: 'Favourites', items: result.favourites.map(toTile) });
  }
  if (result.recents.length) {
    sections.push({ title: 'Recent', items: result.recents.map(toTile) });
  }
  if (result.applications.length) {
    sections.push({ title: 'Applications', items: result.applications.map(toTile) });
  }
  if (result.games.length) {
    sections.push({ title: 'Games', items: result.games.map(toTile) });
  }

  if (sections.length === 1) {
    tilesContainer.innerHTML = '<div class="tile-subtitle" style="padding:12px;">No applications found.</div>';
    return;
  }

  renderTileRows(sections);
  if (keep) focusAppTile(keep);
}

function appRowTitle(el) {
  return el.closest('.tile-row').querySelector('.tile-row-title')?.textContent;
}

// The same app can appear in several rows. Stay in the row it was in, or take
// its first appearance if it has left that row.
function focusAppTile({ id, row }) {
  const matches = grid.flatMap((cells, r) => cells.map((index, c) => ({ r, c, tile: tileEls[index] })))
    .filter((m) => m.tile.appId === id);
  const target = matches.find((m) => appRowTitle(m.tile.el) === row) || matches[0];
  if (!target) return;
  focusRow = target.r;
  focusCol = target.c;
  applyFocus();
}

async function launchInstalledApp(id, el) {
  el.classList.add('launching');
  const result = await window.launcher.appsLaunch(id);
  setTimeout(() => el.classList.remove('launching'), 800);
  if (!result.ok) reportError('apps-launch', result.error);
}

async function toggleAppFavourite(id, el) {
  const keep = { id, row: appRowTitle(el) };
  const result = await window.launcher.appsToggleFavourite(id);
  if (!result.ok) {
    reportError('apps-favourite', result.error);
    return;
  }
  openAppsHub(keep); // re-render so the Favourites row reflects the change
}

// ---------- APK browser (Waydroid → Install APK) ----------
// A tile-grid file browser rather than the native file dialog, which is
// mouse-only and would mean reaching for a keyboard mid-couch. Starts in
// Downloads (where APKs generally land) and shows only .apk files by
// default, with a toggle for everything else.
let apkBrowserStack = [];      // directories visited, for B to walk back out
let apkShowAllFiles = false;
let apkBrowserTile = null;     // the Waydroid tile, to return to afterwards

async function openApkBrowser(tile) {
  apkBrowserTile = tile;
  apkShowAllFiles = false;
  const paths = await window.launcher.getCommonPaths();
  apkBrowserStack = [];
  showApkDirectory(paths.downloads);
}

async function showApkDirectory(dirPath, { push = true } = {}) {
  const screen = ++screenId;
  view = 'apk-browser';
  viewHeading.hidden = false;

  const result = await window.launcher.listDirectory({ dirPath, showAll: apkShowAllFiles });
  if (screen !== screenId) return;
  if (!result.ok) {
    reportError('list-directory', `${dirPath}: ${result.error}`);
    // A missing or unreadable folder shouldn't strand you — fall back to
    // home rather than leaving an empty grid with no way out.
    const paths = await window.launcher.getCommonPaths();
    if (dirPath !== paths.home) return showApkDirectory(paths.home, { push });
    tilesContainer.innerHTML = '<div class="tile-subtitle" style="padding:12px;">Couldn\'t read that folder — see error.log.</div>';
    return;
  }

  if (push) apkBrowserStack.push(result.path);
  viewTitle.textContent = `Install APK — ${result.path} — B to go back`;

  const items = [
    {
      id: '__back__',
      label: '← Back',
      subtitle: apkBrowserStack.length > 1 ? 'Previous folder' : 'Android Apps',
      color: '#5A5D66',
      onActivate: () => goBack(),
    },
    {
      id: '__toggle_filter__',
      label: apkShowAllFiles ? 'Showing all files' : 'Showing APKs only',
      subtitle: apkShowAllFiles ? 'Select to show APKs only' : 'Select to show all files',
      color: '#E8A33D',
      onActivate: () => {
        apkShowAllFiles = !apkShowAllFiles;
        // Re-render the same folder without adding another stack entry.
        apkBrowserStack.pop();
        showApkDirectory(result.path);
      },
    },
  ];

  if (result.parent) {
    items.push({
      id: '__parent__',
      label: '↑ Up one level',
      subtitle: result.parent,
      color: '#5A5D66',
      onActivate: () => showApkDirectory(result.parent),
    });
  }

  result.folders.forEach((f) => {
    items.push({
      id: `dir:${f.path}`,
      label: f.name,
      subtitle: 'Folder',
      icon: 'folder',
      color: '#2D9CDB',
      onActivate: () => showApkDirectory(f.path),
    });
  });

  result.files.forEach((f) => {
    items.push({
      id: `file:${f.path}`,
      label: f.name,
      subtitle: f.isApk ? 'APK — select to install' : 'Not an APK',
      color: f.isApk ? '#7ED17E' : '#5A5D66',
      onActivate: (el) => {
        if (!f.isApk) {
          // Visible in "all files" mode, but Waydroid can only install APKs.
          reportError('install-apk', `${f.name} is not an APK`);
          return;
        }
        installApk(f.path, el);
      },
    });
  });

  renderTileGrid(items);
}

async function installApk(apkPath, el) {
  el.classList.add('launching');
  viewTitle.textContent = 'Installing… this can take a while — B to go back';

  const screen = screenId;
  const result = await window.launcher.installApk(apkPath);
  el.classList.remove('launching');

  if (!result.ok) {
    reportError('install-apk', result.error);
    if (screen === screenId) viewTitle.textContent = 'Install failed — see error.log — B to go back';
    return;
  }
  if (screen !== screenId) return;
  // Back to the app list, which re-queries Waydroid — so the new app
  // appearing there is the confirmation, rather than trusting an exit code.
  openWaydroidHub(apkBrowserTile);
}

async function launchWaydroidApp(packageName, el) {
  el.classList.add('launching');
  await window.launcher.launchWaydroidApp(packageName);
  setTimeout(() => el.classList.remove('launching'), 800);
}

// ---------- Spotify home (rows: search, jump back in, playlists, mood) ----------
async function openSpotifyHome() {
  const screen = ++screenId;
  view = 'spotify';
  spotifyView = 'home';
  viewHeading.hidden = false;
  viewTitle.textContent = 'Spotify — B to go back';

  const authResult = await window.launcher.spotify.isAuthed();
  if (screen !== screenId) return;
  if (!authResult.authed) {
    renderTileGrid([
      {
        id: '__back__',
        label: '← Back',
        subtitle: 'Home',
        color: '#5A5D66',
        onActivate: () => goHome(),
      },
      {
        id: '__spotify_login__',
        label: 'Log in to Spotify',
        subtitle: 'Opens a login window',
        color: '#1DB954',
        onActivate: async (el) => {
          el.classList.add('launching');
          const result = await window.launcher.spotify.login();
          el.classList.remove('launching');
          if (result.ok) openSpotifyHome();
          else reportError('spotify-login', result.error);
        },
      },
    ]);
    return;
  }

  tilesContainer.classList.remove('rows-mode');
  tilesContainer.innerHTML = '<div class="tile-subtitle" style="padding:12px;">Loading Spotify…</div>';
  const result = await window.launcher.spotify.getHome();
  if (screen !== screenId) return;
  if (!result.ok) {
    reportError('spotify-home', result.error);
    tilesContainer.innerHTML = '<div class="tile-subtitle" style="padding:12px;">Couldn\'t load Spotify — see error.log for details.</div>';
    return;
  }

  // Mockup order: Made for You, Heavy Rotation, Your Playlists — then
  // the history rows. Back and Search live on the rail now.
  const sections = [];

  // Spotify's own mixes, available only because the user follows them —
  // the algorithmic endpoints themselves were withdrawn. Omitted entirely
  // when nothing matches, rather than shown as an empty row.
  if (result.madeForYou.length) {
    sections.push({
      title: 'Made for You',
      items: result.madeForYou.map((pl) => spotifyPlayableTile({
        id: pl.id, name: pl.name, image: pl.image, uri: pl.uri,
      })),
    });
  }

  if (result.topTracks.length) {
    sections.push({
      title: 'Heavy Rotation — X to queue',
      items: result.topTracks.map((t) => spotifyPlayableTile(t)),
    });
  }

  if (result.playlists.length) {
    const pinnedIds = new Set(result.pinnedPlaylistIds || []);
    // Pinned playlists first, in whatever order they were pinned.
    const sortedPlaylists = [...result.playlists].sort(
      (a, b) => Number(pinnedIds.has(b.id)) - Number(pinnedIds.has(a.id))
    );
    sections.push({
      title: 'Your Playlists — X to pin/unpin',
      library: true,
      items: sortedPlaylists.map((pl) => spotifyPlayableTile({
        id: pl.id,
        name: pl.name,
        subtitle: pinnedIds.has(pl.id) ? '📌 Pinned' : '',
        image: pl.image,
        uri: pl.uri,
        playlistId: pl.id,
      })),
    });
  }

  if (result.recentlyPlayed.length) {
    sections.push({
      title: 'Jump back in',
      items: result.recentlyPlayed.map((item) => spotifyPlayableTile(item)),
    });
  }

  // What's actually coming up next, so the queue is visible rather than
  // something you add to blindly.
  const queueResult = await window.launcher.spotify.getQueue();
  if (screen !== screenId) return;
  if (queueResult.ok && queueResult.queue.length) {
    sections.push({
      title: 'Up Next',
      items: queueResult.queue.map((item) => spotifyPlayableTile(item)),
    });
  }

  if (result.recentTracks.length) {
    sections.push({
      title: 'Recently Played Songs — X to queue',
      items: result.recentTracks.map((item) => spotifyPlayableTile(item)),
    });
  }

  if (result.topArtists.length) {
    sections.push({
      title: 'Your Top Artists',
      items: result.topArtists.map((a) => spotifyPlayableTile(a)),
    });
  }

  renderTileRows(sections, heroFor(result), spotifyRail(sections));
}

// Home, Search, Library, Settings. Library jumps focus to Your Playlists.
function spotifyRail(sections) {
  return [
    { icon: '⌂', label: 'Home', onActivate: () => goHome() },
    { icon: '🔍', label: 'Search', onActivate: () => openKeyboard('', runSpotifySearch) },
    {
      icon: '☰',
      label: 'Library',
      onActivate: () => {
        // Grid rows are the hero row (when present) followed by one row
        // per section, in order.
        const offset = grid.length - sections.length;
        const libraryRow = sections.findIndex((sec) => sec.library);
        if (libraryRow === -1) return;
        inRail = false;
        focusRow = offset + libraryRow;
        focusCol = 0;
        applyFocus();
      },
    },
    { icon: '⚙', label: 'Settings', onActivate: () => window.launcher.powerAction('settings') },
  ];
}

// The hero is the single most-played thing this month — the piece that
// makes the screen feel like a TV app rather than a list of lists. Falls
// back through top track then recently played, so it's only absent when
// there's genuinely no listening history.
function heroFor(result) {
  const artist = (result.topArtists || [])[0];
  const track = (result.topTracks || [])[0];
  const recent = (result.recentlyPlayed || [])[0];
  const pick = artist || track || recent;
  if (!pick || !pick.image) return null;

  return {
    image: pick.image,
    eyebrow: artist ? 'Your top artist' : track ? 'Your top track' : 'Recently played',
    title: pick.name,
    subtitle: pick.subtitle || '',
    actions: [
      { label: '▶ Play', onActivate: (el) => playHero(pick.uri, false, el) },
      { label: '🔀 Shuffle', onActivate: (el) => playHero(pick.uri, true, el) },
    ],
  };
}

// The two hero buttons differ only in shuffle, so each sets it explicitly
// before playing — the saved preference follows, as it does from the
// now-playing bar.
async function playHero(uri, shuffle, el) {
  const result = await window.launcher.spotify.setShuffle(shuffle);
  if (!result.ok) {
    reportError('spotify-shuffle', result.error);
    return;
  }
  await playSpotifyItem(uri, el);
}

function spotifyPlayableTile(item) {
  return {
    id: item.id,
    label: item.name,
    subtitle: item.subtitle || '',
    image: item.image,
    color: '#1DB954',
    playlistId: item.playlistId || null,
    // Only individual tracks can be queued — queueing a whole playlist
    // isn't a thing the API supports.
    trackUri: item.uri && item.uri.startsWith('spotify:track:') ? item.uri : null,
    onActivate: (el) => playSpotifyItem(item.uri, el),
  };
}

async function playSpotifyItem(uri, el) {
  el.classList.add('launching');
  const result = await window.launcher.spotify.play(uri);
  el.classList.remove('launching');
  if (!result.ok) reportError('spotify-play', result.error);
  else refreshNowPlaying();
}

// ---------- Spotify search results ----------
async function runSpotifySearch(query) {
  const screen = ++screenId;
  spotifyView = 'search';
  viewTitle.textContent = `Spotify search: "${query}" — B to go back`;
  tilesContainer.classList.remove('rows-mode');
  tilesContainer.innerHTML = '<div class="tile-subtitle" style="padding:12px;">Searching…</div>';

  const result = await window.launcher.spotify.search(query);
  if (screen !== screenId) return;
  if (!result.ok) {
    reportError('spotify-search', result.error);
    tilesContainer.innerHTML = '<div class="tile-subtitle" style="padding:12px;">Search failed — see error.log for details.</div>';
    return;
  }

  const sections = [
    {
      items: [
        {
          id: '__back__',
          label: '← Back',
          subtitle: 'Spotify home',
          color: '#5A5D66',
          onActivate: () => openSpotifyHome(),
        },
        {
          id: '__search_again__',
          label: '🔍 Search again',
          subtitle: query,
          color: '#1DB954',
          onActivate: () => openKeyboard(query, runSpotifySearch),
        },
      ],
    },
  ];

  if (result.tracks.length) {
    sections.push({ title: 'Tracks', items: result.tracks.map((t) => spotifyPlayableTile(t)) });
  }
  if (result.albums.length) {
    sections.push({ title: 'Albums', items: result.albums.map((a) => spotifyPlayableTile(a)) });
  }
  if (result.playlists.length) {
    sections.push({ title: 'Playlists', items: result.playlists.map((p) => spotifyPlayableTile(p)) });
  }

  if (sections.length === 1) {
    reportError('spotify-search', `No results for "${query}"`);
  }

  renderTileRows(sections);
}

// ---------- Tile icons (inline SVG, currentColor so they pick up each
// tile's own --accent and stay legible in both light and dark theme) ----------
const ICONS = {
  browser: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <circle cx="12" cy="12" r="9"/>
    <ellipse cx="12" cy="12" rx="4" ry="9"/>
    <path d="M3 9h18M3 15h18"/>
  </svg>`,
  spotify: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
    <circle cx="12" cy="12" r="10"/>
    <path d="M6 8c4.5-1.5 10-1 13 1.2"/>
    <path d="M6.5 11.5c4-1.3 8.5-1 11.5 1"/>
    <path d="M7 15c3-1 7-1 10 1"/>
  </svg>`,
  controller: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M6 9h12a4 4 0 0 1 4 4.5l-.6 3a2.4 2.4 0 0 1-4.3 1.1L15 15H9l-2.1 2.6A2.4 2.4 0 0 1 2.6 16.5L2 13.5A4 4 0 0 1 6 9Z"/>
    <path d="M7 12v3M5.5 13.5h3"/>
    <circle cx="15.5" cy="11.5" r=".8" fill="currentColor" stroke="none"/>
    <circle cx="17.5" cy="13.5" r=".8" fill="currentColor" stroke="none"/>
  </svg>`,
  movie: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M3 9.5 4 5h16l1 4.5"/>
    <path d="M3 9.5h18V19a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9.5Z"/>
    <path d="m5.5 5 2 4.5M10 5l2 4.5M14.5 5l2 4.5"/>
  </svg>`,
  folder: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
    <path d="M3 6.5A1.5 1.5 0 0 1 4.5 5h4l2 2.5h9A1.5 1.5 0 0 1 21 9v8.5A1.5 1.5 0 0 1 19.5 19h-15A1.5 1.5 0 0 1 3 17.5Z"/>
  </svg>`,
};

function tileInnerHTML(item) {
  // A custom image (config.json `image`) replaces the built-in SVG icon.
  // onerror hides it rather than leaving a broken-image glyph, so a file
  // that's moved or deleted degrades to a plain tile instead of looking
  // like a rendering fault.
  const icon = item.iconImage
    ? `<div class="tile-icon tile-icon--image"><img src="${escapeHtml(item.iconImage)}" alt="" onerror="this.parentNode.style.display='none'" /></div>`
    : (item.icon && ICONS[item.icon] ? `<div class="tile-icon">${ICONS[item.icon]}</div>` : '');
  if (item.image) {
    // Text lives in its own solid-colored panel below the artwork, not
    // overlaid on top of it — an image's own colors can't be relied on to
    // contrast against text in both light and dark theme, but var(--surface)
    // and var(--text) always do, since they're the same pair used
    // everywhere else in the app.
    return `
      <div class="tile-art" style="background-image: url('${escapeHtml(item.image)}')"></div>
      <div class="tile-text">
        <div class="tile-label">${escapeHtml(item.label)}</div>
        <div class="tile-subtitle">${escapeHtml(item.subtitle || '')}</div>
      </div>
    `;
  }
  return `
      ${icon}
      <div class="tile-label">${escapeHtml(item.label)}</div>
      <div class="tile-subtitle">${escapeHtml(item.subtitle || '')}</div>
    `;
}

// ---------- Generic tile grid rendering + 2D navigation ----------
function renderTileGrid(items) {
  tilesContainer.classList.remove('rows-mode', 'layout-list', 'layout-carousel');
  // Only the home grid follows the layout preference. Sub-views (the
  // Waydroid app list, the APK browser, Spotify's not-logged-in state)
  // stay a plain grid — they're lists of many similar things, where a
  // carousel would be slow to traverse and a list adds nothing.
  if (view === 'home' && homeLayout !== 'grid') {
    tilesContainer.classList.add(`layout-${homeLayout}`);
  }
  tilesContainer.innerHTML = '';
  tileEls = [];
  railCol = [];
  inRail = false;
  inNowPlaying = false;

  items.forEach((item) => {
    const el = document.createElement('div');
    el.className = 'tile';
    el.tabIndex = 0;
    el.style.setProperty('--accent', item.color || '#E8A33D');
    if (item.image) el.classList.add('has-image');
    el.innerHTML = tileInnerHTML(item);
    el.addEventListener('click', () => item.onActivate(el));
    tilesContainer.appendChild(el);
    tileEls.push({ id: item.id, el, onActivate: item.onActivate, playlistId: item.playlistId || null, trackUri: item.trackUri || null, appId: item.appId || null });
  });

  requestAnimationFrame(buildGrid);
}

// Renders a home-screen-style layout: a vertical stack of horizontally
// scrolling rows, each with an optional heading (e.g. "Jump back in").
// Unlike renderTileGrid, the nav grid is built directly from `sections`
// instead of measured from the DOM afterwards — each section is already
// exactly one nav row, so there's nothing to detect.
// `rail` (Spotify home only) is a list of { icon, label, onActivate },
// drawn as a sticky icon column left of the content. `hero` is a
// { image, eyebrow, title, subtitle, actions: [{ label, onActivate }] },
// whose action buttons form the first focus row.
function renderTileRows(sections, hero = null, rail = null) {
  tilesContainer.classList.add('rows-mode');
  tilesContainer.innerHTML = '';
  tileEls = [];
  railCol = [];
  inRail = false;
  inNowPlaying = false;
  railPos = 0;
  grid = [];

  let contentEl = tilesContainer;
  if (rail) {
    const layoutEl = document.createElement('div');
    layoutEl.className = 'rail-layout';
    const railEl = document.createElement('div');
    railEl.className = 'rail';
    rail.forEach((item) => {
      const el = document.createElement('button');
      el.className = 'rail-btn';
      el.textContent = item.icon;
      el.title = item.label;
      el.addEventListener('click', () => item.onActivate(el));
      railEl.appendChild(el);
      railCol.push(tileEls.length);
      tileEls.push({ id: `__rail_${item.label}__`, el, onActivate: item.onActivate });
    });
    contentEl = document.createElement('div');
    contentEl.className = 'rail-content';
    layoutEl.append(railEl, contentEl);
    tilesContainer.appendChild(layoutEl);
  }

  if (hero) {
    const heroEl = document.createElement('div');
    heroEl.className = 'hero';
    heroEl.innerHTML = `
      <div class="hero-art" style="background-image: url('${escapeHtml(hero.image)}')"></div>
      <div class="hero-text">
        <div class="hero-eyebrow">${escapeHtml(hero.eyebrow)}</div>
        <div class="hero-title">${escapeHtml(hero.title)}</div>
        <div class="hero-subtitle">${escapeHtml(hero.subtitle)}</div>
        <div class="hero-actions"></div>
      </div>
    `;
    const actionsEl = heroEl.querySelector('.hero-actions');
    const heroRow = [];
    hero.actions.forEach((action, i) => {
      const el = document.createElement('button');
      el.className = i === 0 ? 'hero-btn hero-btn--primary' : 'hero-btn';
      el.textContent = action.label;
      el.addEventListener('click', () => action.onActivate(el));
      actionsEl.appendChild(el);
      heroRow.push(tileEls.length);
      tileEls.push({ id: `__hero_${i}__`, el, onActivate: action.onActivate });
    });
    contentEl.appendChild(heroEl);
    grid.push(heroRow);
  }

  sections.forEach((section) => {
    const rowEl = document.createElement('div');
    rowEl.className = 'tile-row';

    if (section.title) {
      const heading = document.createElement('div');
      heading.className = 'tile-row-title';
      heading.textContent = section.title;
      rowEl.appendChild(heading);
    }

    const stripEl = document.createElement('div');
    stripEl.className = 'tile-row-strip';
    const rowIndices = [];

    section.items.forEach((item) => {
      const el = document.createElement('div');
      el.className = 'tile tile--row';
      el.tabIndex = 0;
      el.style.setProperty('--accent', item.color || '#E8A33D');
      if (item.image) el.classList.add('has-image');
      el.innerHTML = tileInnerHTML(item);
      el.addEventListener('click', () => item.onActivate(el));
      stripEl.appendChild(el);
      rowIndices.push(tileEls.length);
      tileEls.push({ id: item.id, el, onActivate: item.onActivate, playlistId: item.playlistId || null, trackUri: item.trackUri || null, appId: item.appId || null });
    });

    rowEl.appendChild(stripEl);
    // Floating overlay scrollbar for this row — see wireRowScrollbar().
    const scrollbarEl = document.createElement('div');
    scrollbarEl.className = 'row-scrollbar';
    const thumbEl = document.createElement('div');
    thumbEl.className = 'row-scrollbar-thumb';
    scrollbarEl.appendChild(thumbEl);
    rowEl.appendChild(scrollbarEl);
    wireRowScrollbar(stripEl, scrollbarEl, thumbEl);

    contentEl.appendChild(rowEl);
    if (rowIndices.length) grid.push(rowIndices);
  });

  focusRow = 0;
  focusCol = 0;
  applyFocus();
}

// A floating "overlay scrollbar" (macOS/mobile style) for a row strip: a
// slim pill synced to actual scroll position, that fades in while
// scrolling (including the programmatic scroll from D-Pad focus) and
// fades back out shortly after — replacing the native OS scrollbar, which
// stayed on screen permanently and ate into the row's height.
function wireRowScrollbar(stripEl, scrollbarEl, thumbEl) {
  let hideTimer = null;

  function update() {
    const { scrollWidth, clientWidth, scrollLeft } = stripEl;
    if (scrollWidth <= clientWidth + 1) {
      scrollbarEl.classList.remove('visible');
      return;
    }
    const thumbWidthPct = Math.max(8, (clientWidth / scrollWidth) * 100);
    const maxScroll = scrollWidth - clientWidth;
    const thumbLeftPct = maxScroll > 0 ? (scrollLeft / maxScroll) * (100 - thumbWidthPct) : 0;
    thumbEl.style.width = `${thumbWidthPct}%`;
    thumbEl.style.left = `${thumbLeftPct}%`;

    scrollbarEl.classList.add('visible');
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => scrollbarEl.classList.remove('visible'), 900);
  }

  stripEl.addEventListener('scroll', update);
  requestAnimationFrame(update);
}


// Works out which tiles share a visual row, so left/right moves along a row
// and up/down moves between rows.
//
// This used to compare offsetTop for *exact* equality, which meant a single
// pixel of difference — from a wrapped label, an uneven tile height, or
// sub-pixel layout rounding — silently split one visual row into two
// logical ones. The symptom was navigation that stopped partway along a
// row (a phantom "end of row"), and up/down landing on the first tile
// because the short row clamped the column index to 0.
//
// Comparing against the row's own top with a tolerance of half a tile
// height is what we actually mean by "on the same row": tiles that
// visually overlap vertically belong together, however their tops round.
function buildGrid() {
  grid = [];
  if (!tileEls.length) {
    focusRow = 0;
    focusCol = 0;
    return;
  }

  let row = [];
  let rowTop = null;

  tileEls.forEach((t, i) => {
    const top = t.el.offsetTop;
    const tolerance = Math.max(20, t.el.offsetHeight / 2);

    if (rowTop === null || Math.abs(top - rowTop) <= tolerance) {
      // Anchor on the first tile of the row, not the previous tile, so a
      // run of slightly-increasing tops can't creep into a false split.
      if (rowTop === null) rowTop = top;
      row.push(i);
    } else {
      grid.push(row);
      row = [i];
      rowTop = top;
    }
  });

  if (row.length) grid.push(row);
  focusRow = 0;
  focusCol = 0;
  applyFocus();
}

function applyFocus() {
  tileEls.forEach((t) => t.el.classList.remove('focused'));
  npButtons.forEach((b, i) => b.classList.toggle('focused', inNowPlaying && i === npFocus));
  const idx = focusedIndex();
  if (idx == null) return;
  const target = tileEls[idx].el;
  target.classList.add('focused');
  if (inRail) return; // the rail is sticky — always on screen, nothing to scroll
  // Anything above the first row (the Spotify hero) isn't focusable, so
  // 'nearest' below would never scroll back up to it: once you'd moved
  // down and back, the hero stayed scrolled out of view.
  if (focusRow === 0) tilesContainer.scrollTop = 0;
  // Carousel is built around a centred focus; the others just need the
  // focused tile brought into view without moving more than necessary.
  const inCarousel = tilesContainer.classList.contains('layout-carousel');
  target.scrollIntoView({
    block: 'nearest',
    inline: inCarousel ? 'center' : 'nearest',
    behavior: inCarousel ? 'smooth' : 'auto',
  });
}

// Left/right walk every tile in order, crossing row boundaries; up/down
// move between rows keeping the column.
//
// Horizontal movement used to stop at the end of a row. That was fine
// while everything fitted on one line, but as soon as the grid wraps —
// which it does at the largest font size, or on a narrow window — a tile
// that wrapped onto its own row could only be reached with up/down. Now
// right from the last tile of a row lands on the first of the next, so
// every tile is reachable with left/right alone whatever the layout.
function moveFocus(dRow, dCol) {
  if (inNowPlaying) {
    if (dRow < 0) {
      leaveNowPlaying();
      return;
    }
    npFocus = Math.max(0, Math.min(npButtons.length - 1, npFocus + dCol));
    applyFocus();
    return;
  }
  if (inRail) {
    if (dCol > 0) {
      inRail = false;
      focusCol = 0;
    } else if (dRow !== 0) {
      railPos = Math.max(0, Math.min(railCol.length - 1, railPos + dRow));
    }
    applyFocus();
    return;
  }
  if (!grid.length) return;
  // Left from the first tile of a row enters the rail, where there is one.
  if (dCol < 0 && focusCol === 0 && railCol.length) {
    inRail = true;
    applyFocus();
    return;
  }

  if (dCol !== 0) {
    // Flatten to a single sequence, step through it, and map back.
    const flat = [];
    grid.forEach((row, r) => row.forEach((_, c) => flat.push([r, c])));
    const pos = flat.findIndex(([r, c]) => r === focusRow && c === focusCol);
    if (pos === -1) return;

    const next = pos + dCol;
    // Stop at the ends rather than cycling — wrapping from the last tile
    // back to the first makes it easy to lose track of where you are.
    if (next < 0 || next >= flat.length) return;

    [focusRow, focusCol] = flat[next];
    applyFocus();
    return;
  }

  // Down from the bottom row enters the now-playing bar, while it's showing.
  if (dRow > 0 && focusRow === grid.length - 1 && !keyboardOpen
      && nowPlayingEl.classList.contains('visible')) {
    inNowPlaying = true;
    npFocus = NP_DEFAULT_FOCUS;
    applyFocus();
    return;
  }

  const r = Math.max(0, Math.min(grid.length - 1, focusRow + dRow));
  // Shorter row below a longer one: keep as close to the same column as
  // that row allows.
  const c = Math.max(0, Math.min(grid[r].length - 1, focusCol));
  focusRow = r;
  focusCol = c;
  applyFocus();
}

async function launchTile(tileId, el) {
  el.classList.add('launching');
  const result = await window.launcher.launchTile(tileId);
  if (!result.ok) reportError('launch-tile', `Couldn't launch: ${result.error}`);
  setTimeout(() => el.classList.remove('launching'), 800);
}

// ---------- Error reporting (goes to error.log, not the screen) ----------
// Errors used to pop up as an on-screen toast or replace the tile grid with
// raw command output — useful for debugging but ugly sitting over the
// wallpaper in normal use. Everything now goes to error.log instead, via
// main.js. Nothing here shows anything on screen.
async function reportError(source, message) {
  const text = message || 'Unknown error';
  console.error(`[${source}]`, text);
  try {
    await window.launcher.logError(source, text);
  } catch (err) {
    // If even the IPC call fails there's nowhere else useful to put this.
    console.error('Failed to forward error to error.log:', err);
  }
}

// Anything that slips past a try/catch — unexpected JS errors, rejected
// promises nobody awaited — still ends up in error.log instead of just
// disappearing into devtools nobody's looking at on a TV.
window.addEventListener('error', (e) => {
  reportError('window-error', e.error ? (e.error.stack || e.error.message) : e.message);
});
window.addEventListener('unhandledrejection', (e) => {
  const reason = e.reason;
  reportError('unhandled-rejection', reason instanceof Error ? (reason.stack || reason.message) : String(reason));
});

// The one place that answers "which tile has focus" — rail or grid.
function focusedIndex() {
  if (inNowPlaying) return null;
  return inRail ? railCol[railPos] : grid[focusRow]?.[focusCol];
}

function leaveNowPlaying() {
  inNowPlaying = false;
  applyFocus();
  // The bar doesn't fade while focused; if playback is paused, let the
  // usual fade-out timer start now.
  refreshNowPlaying();
}

function activateFocused() {
  if (inNowPlaying) {
    npButtons[npFocus].click();
    return;
  }
  const idx = focusedIndex();
  if (idx == null) return;
  const t = tileEls[idx];
  t.onActivate(t.el);
}

// Pins/unpins the focused tile if — and only if — it's a playlist tile in
// the Spotify home "Your Playlists" row (playlistId is only ever set
// there). Harmless no-op anywhere else, so it's safe to wire to a
// global button/key without needing to guard the call site.
// X is contextual: on a playlist tile it pins, on a track tile it queues,
// and anywhere else it toggles shuffle — so the button always does the
// most useful thing for whatever is focused.
async function contextActionFocused() {
  const idx = focusedIndex();
  const tile = idx == null ? null : tileEls[idx];
  if (tile?.appId) return toggleAppFavourite(tile.appId, tile.el);
  if (tile?.playlistId) return togglePinFocused();
  if (tile?.trackUri) return queueFocused();
  return spotifyShuffle();
}

async function togglePinFocused() {
  const idx = focusedIndex();
  if (idx == null) return;
  const tile = tileEls[idx];
  if (!tile?.playlistId) return;
  const result = await window.launcher.spotify.togglePin(tile.playlistId);
  if (!result.ok) {
    reportError('spotify-pin', result.error);
    return;
  }
  openSpotifyHome();
}

// Jump straight to the home grid from anywhere, however deep you are —
// a folder in the APK browser, a Spotify search, a nested submenu. B walks
// back out one level at a time, which is right for undoing a wrong turn
// but tedious when you just want to start again somewhere else.
// Any open overlay is dismissed first, so this is always a way out.
function goHomeFromAnywhere() {
  if (volumeOpen) closeVolume();
  if (keyboardOpen) closeKeyboard();
  if (powerMenuOpen) closePowerMenu();

  submenuStack = [];
  apkBrowserStack = [];
  spotifyView = 'home';
  renderHome();
}

function goBack() {
  if (view === 'waydroid') {
    goHome();
  } else if (view === 'apps') {
    goHome();
  } else if (view === 'apk-browser') {
    // Walk back out the way you came in, one folder per press, rather than
    // jumping straight out of the browser from wherever you'd got to.
    apkBrowserStack.pop();
    const previous = apkBrowserStack.pop();
    if (previous) showApkDirectory(previous);
    else openWaydroidHub(apkBrowserTile);
  } else if (view === 'spotify') {
    if (spotifyView === 'search') openSpotifyHome();
    else goHome();
  } else if (view === 'submenu') {
    backFromSubmenu();
  }
}

// ---------- On-screen keyboard (controller-friendly typing, e.g. Spotify search) ----------
const KEYBOARD_ROWS = [
  '1234567890'.split(''),
  'qwertyuiop'.split(''),
  'asdfghjkl'.split(''),
  'zxcvbnm'.split(''),
];

const keyboardEl = document.getElementById('keyboard');
const keyboardPreviewEl = document.getElementById('keyboard-preview');
const keyboardKeysEl = keyboardEl.querySelector('.keyboard-keys');

let keyboardOpen = false;
let keyboardQuery = '';
let keyboardOnSubmit = null;
// The hub's own nav state, saved while the keyboard borrows the shared
// grid/tileEls/focus variables, and restored if the user cancels.
let savedNav = null;

function openKeyboard(initialQuery, onSubmit) {
  savedNav = { grid, tileEls, focusRow, focusCol, railCol, railPos, inRail };
  keyboardOpen = true;
  keyboardQuery = initialQuery || '';
  keyboardOnSubmit = onSubmit;
  keyboardEl.classList.add('open');
  renderKeyboardGrid();
  updateKeyboardPreview();
}

function closeKeyboard() {
  keyboardOpen = false;
  keyboardOnSubmit = null;
  keyboardEl.classList.remove('open');
  if (savedNav) {
    ({ grid, tileEls, focusRow, focusCol, railCol, railPos, inRail } = savedNav);
    savedNav = null;
    applyFocus();
  }
}

function updateKeyboardPreview() {
  keyboardPreviewEl.textContent = keyboardQuery || 'Type to search…';
}

function appendQueryChar(ch) {
  keyboardQuery += ch;
  updateKeyboardPreview();
}

function backspaceQuery() {
  keyboardQuery = keyboardQuery.slice(0, -1);
  updateKeyboardPreview();
}

function submitSearch() {
  const query = keyboardQuery.trim();
  const onSubmit = keyboardOnSubmit;
  keyboardOpen = false;
  keyboardOnSubmit = null;
  keyboardEl.classList.remove('open');
  savedNav = null; // discarded — the submit handler builds a fresh results grid
  if (query && onSubmit) onSubmit(query);
}

function makeKeyEl(label, onActivate) {
  const el = document.createElement('div');
  el.className = 'keyboard-key';
  el.tabIndex = 0;
  el.textContent = label;
  el.addEventListener('click', onActivate);
  return el;
}

function renderKeyboardGrid() {
  keyboardKeysEl.innerHTML = '';
  tileEls = [];
  railCol = [];
  inRail = false;
  inNowPlaying = false;
  grid = [];

  KEYBOARD_ROWS.forEach((row) => {
    const rowEl = document.createElement('div');
    rowEl.className = 'keyboard-row';
    const rowIndices = [];
    row.forEach((ch) => {
      const onActivate = () => appendQueryChar(ch);
      const el = makeKeyEl(ch.toUpperCase(), onActivate);
      rowEl.appendChild(el);
      rowIndices.push(tileEls.length);
      tileEls.push({ id: `key-${ch}`, el, onActivate });
    });
    keyboardKeysEl.appendChild(rowEl);
    grid.push(rowIndices);
  });

  const actionRow = document.createElement('div');
  actionRow.className = 'keyboard-row';
  const actionIndices = [];
  [
    { label: 'Space', onActivate: () => appendQueryChar(' ') },
    { label: '⌫ Delete', onActivate: () => backspaceQuery() },
    { label: 'Cancel', onActivate: () => closeKeyboard() },
    { label: 'Search', onActivate: () => submitSearch() },
  ].forEach((action) => {
    const el = makeKeyEl(action.label, action.onActivate);
    el.classList.add('keyboard-key--wide');
    actionRow.appendChild(el);
    actionIndices.push(tileEls.length);
    tileEls.push({ id: `action-${action.label}`, el, onActivate: action.onActivate });
  });
  keyboardKeysEl.appendChild(actionRow);
  grid.push(actionIndices);

  focusRow = 0;
  focusCol = 0;
  applyFocus();
}

// ---------- Settings cog ----------
document.getElementById('settings-btn').addEventListener('click', () => {
  window.launcher.powerAction('settings');
});

// ---------- Power menu ----------
const powerWrap = document.getElementById('power-wrap');
let hoverCloseTimer = null;

function openPowerMenu() {
  powerMenuOpen = true;
  powerFocusIndex = 0;
  clearConfirm();
  powerMenu.classList.add('open');
  applyPowerFocus();
}

function closePowerMenu() {
  powerMenuOpen = false;
  clearConfirm();
  powerMenu.classList.remove('open');
  powerBtn.classList.remove('focused');
}

function togglePowerMenu() {
  if (powerMenuOpen) closePowerMenu();
  else openPowerMenu();
}

// Hover-to-open, like a normal desktop tray menu — closes shortly after the
// pointer leaves both the button and the menu, unless it re-enters in time.
function cancelHoverClose() {
  if (hoverCloseTimer) {
    clearTimeout(hoverCloseTimer);
    hoverCloseTimer = null;
  }
}

function scheduleHoverClose() {
  cancelHoverClose();
  hoverCloseTimer = setTimeout(() => closePowerMenu(), 300);
}

powerWrap.addEventListener('mouseenter', () => {
  cancelHoverClose();
  openPowerMenu();
});
powerWrap.addEventListener('mouseleave', scheduleHoverClose);

function applyPowerFocus() {
  powerMenuItems.forEach((el, i) => el.classList.toggle('focused', i === powerFocusIndex));
}

function movePowerFocus(delta) {
  clearConfirm();
  powerFocusIndex = Math.max(0, Math.min(powerMenuItems.length - 1, powerFocusIndex + delta));
  applyPowerFocus();
}

function clearConfirm() {
  if (confirmTimeout) clearTimeout(confirmTimeout);
  confirmTimeout = null;
  if (confirmAction) {
    const el = powerMenuItems.find((i) => i.dataset.action === confirmAction);
    if (el) el.classList.remove('confirming');
  }
  confirmAction = null;
}

async function activatePowerItem() {
  const el = powerMenuItems[powerFocusIndex];
  const action = el.dataset.action;

  if (action === 'exit' || action === 'settings') {
    // Non-destructive — no confirmation needed.
    const result = await window.launcher.powerAction(action);
    if (!result.ok) reportError(`power-${action}`, result.error);
    closePowerMenu();
    return;
  }

  // Shutdown / restart require a second press within 4s.
  if (confirmAction === action) {
    clearConfirm();
    closePowerMenu();
    const result = await window.launcher.powerAction(action);
    if (!result.ok) reportError(`power-${action}`, result.error);
    return;
  }

  clearConfirm();
  confirmAction = action;
  el.classList.add('confirming');
  confirmTimeout = setTimeout(clearConfirm, 4000);
}

// Click still opens it (needed for touch, or anyone not hovering) —
// hover/mouseleave/Backspace/B button remain the ways to close it.
powerBtn.addEventListener('click', openPowerMenu);
powerMenuItems.forEach((el, i) => {
  el.addEventListener('click', () => {
    powerFocusIndex = i;
    applyPowerFocus();
    activatePowerItem();
  });
});
document.addEventListener('click', (e) => {
  if (powerMenuOpen && !powerMenu.contains(e.target) && e.target !== powerBtn) {
    closePowerMenu();
  }
});

// ---------- Keyboard navigation ----------
document.addEventListener('keydown', (e) => {
  // Checked before the overlay handlers so it's always an escape hatch.
  // Only the dedicated Home key: 'h' is a character the on-screen keyboard
  // needs for typing, so that binding lives in the main switch below where
  // no overlay has focus.
  if (e.key === 'Home') { goHomeFromAnywhere(); return; }

  if (volumeOpen) {
    switch (e.key) {
      case 'ArrowLeft': adjustVolume(-VOLUME_STEP); return;
      case 'ArrowRight': adjustVolume(VOLUME_STEP); return;
      case 'Escape': case 'Backspace': closeVolume(); return;
      case 'Enter': closeVolume(); return;
      default: return; // swallow everything else while it owns input
    }
  }
  if (keyboardOpen) {
    if (e.key === 'Escape') { closeKeyboard(); return; }
    if (e.key === 'Enter') { submitSearch(); return; }
    if (e.key === 'Backspace') { backspaceQuery(); return; }
    switch (e.key) {
      case 'ArrowUp': moveFocus(-1, 0); return;
      case 'ArrowDown': moveFocus(1, 0); return;
      case 'ArrowLeft': moveFocus(0, -1); return;
      case 'ArrowRight': moveFocus(0, 1); return;
    }
    // A physical keyboard can just type directly — no need to click
    // through the on-screen keys letter by letter.
    if (e.key.length === 1) { appendQueryChar(e.key); }
    return;
  }
  if (powerMenuOpen) {
    switch (e.key) {
      case 'ArrowUp': movePowerFocus(-1); break;
      case 'ArrowDown': movePowerFocus(1); break;
      case 'Enter': activatePowerItem(); break;
      case 'Backspace': closePowerMenu(); break;
    }
    return;
  }
  switch (e.key) {
    case 'ArrowUp': moveFocus(-1, 0); break;
    case 'ArrowDown': moveFocus(1, 0); break;
    case 'ArrowLeft': moveFocus(0, -1); break;
    case 'ArrowRight': moveFocus(0, 1); break;
    case 'Enter': activateFocused(); break;
    case 'Backspace': if (inNowPlaying) leaveNowPlaying(); else goBack(); break;
    case 'p': case 'P': openPowerMenu(); break;
    case 's': case 'S': window.launcher.powerAction('settings'); break;
    case ' ': spotifyToggle(); break;
    case '[': spotifyPrevious(); break;
    case ']': spotifyNext(); break;
    case 'x': case 'X': contextActionFocused(); break;
    case 'v': case 'V': openVolume(); break;
    case 'h': case 'H': case 'Home': goHomeFromAnywhere(); break;
  }
});

// ---------- Gamepad navigation (8BitDo in XInput mode = standard mapping) ----------
const AXIS_THRESHOLD = 0.5;
const REPEAT_MS = 220;
let lastMoveAt = 0;
let lastButtonState = {};

function pollGamepad() {
  const pads = navigator.getGamepads ? navigator.getGamepads() : [];
  const pad = pads[0];

  // The Gamepad API keeps reporting input regardless of which window the
  // user is actually looking at, so without this check the launcher keeps
  // navigating underneath a launched app — you'd move through Moonlight's
  // menu and CouchUI's tile grid at the same time. Apps that take focus
  // properly (Kodi) hid the bug; ones that don't, exposed it.
  if (!document.hasFocus()) {
    // Keep tracking what is held so a button still down when focus returns
    // isn't read as a fresh press.
    lastButtonState = pad ? pad.buttons.map((b) => b.pressed) : [];
    requestAnimationFrame(pollGamepad);
    return;
  }

  if (!pad) {
    requestAnimationFrame(pollGamepad);
    return;
  }

  // Handled before the overlay branches below, which return early — Home
  // has to work from anywhere, including with the volume popup or the
  // on-screen keyboard open, or it isn't an escape hatch.
  const selectNow = pad.buttons[8]?.pressed;
  if (selectNow && !lastButtonState[8]) {
    lastButtonState[8] = selectNow;
    goHomeFromAnywhere();
    requestAnimationFrame(pollGamepad);
    return;
  }
  lastButtonState[8] = selectNow;

  const now = Date.now();
  const dpadUp = pad.buttons[12]?.pressed;
  const dpadDown = pad.buttons[13]?.pressed;
  const dpadLeft = pad.buttons[14]?.pressed;
  const dpadRight = pad.buttons[15]?.pressed;

  const stickX = pad.axes[0] || 0;
  const stickY = pad.axes[1] || 0;
  const ltNow = pad.buttons[6]?.pressed;   // volume down
  const rtNow = pad.buttons[7]?.pressed;   // volume up

  const up = dpadUp || stickY < -AXIS_THRESHOLD;
  const down = dpadDown || stickY > AXIS_THRESHOLD;
  const left = dpadLeft || stickX < -AXIS_THRESHOLD;
  const right = dpadRight || stickX > AXIS_THRESHOLD;

  if (volumeOpen) {
    if (now - lastMoveAt > REPEAT_MS) {
      if (left || ltNow) { adjustVolume(-VOLUME_STEP); lastMoveAt = now; }
      else if (right || rtNow) { adjustVolume(VOLUME_STEP); lastMoveAt = now; }
    }
    // B closes; everything else is ignored so a stray press can't launch
    // something while the popup has focus.
    const bNow = pad.buttons[1]?.pressed;
    if (bNow && !lastButtonState[1]) closeVolume();
    lastButtonState[1] = bNow;
    requestAnimationFrame(pollGamepad);
    return;
  }

  if (now - lastMoveAt > REPEAT_MS) {
    if (keyboardOpen) {
      if (up) { moveFocus(-1, 0); lastMoveAt = now; }
      else if (down) { moveFocus(1, 0); lastMoveAt = now; }
      else if (left) { moveFocus(0, -1); lastMoveAt = now; }
      else if (right) { moveFocus(0, 1); lastMoveAt = now; }
    } else if (powerMenuOpen) {
      if (up) { movePowerFocus(-1); lastMoveAt = now; }
      else if (down) { movePowerFocus(1); lastMoveAt = now; }
    } else {
      if (up) { moveFocus(-1, 0); lastMoveAt = now; }
      else if (down) { moveFocus(1, 0); lastMoveAt = now; }
      else if (left) { moveFocus(0, -1); lastMoveAt = now; }
      else if (right) { moveFocus(0, 1); lastMoveAt = now; }
    }
  }

  // LT/RT open the volume popup and take the first step; once it's open,
  // the popup branch above handles held triggers like left/right.
  if (!powerMenuOpen && !keyboardOpen && (ltNow || rtNow) && now - lastMoveAt > REPEAT_MS) {
    const delta = ltNow ? -VOLUME_STEP : VOLUME_STEP;
    lastMoveAt = now;
    openVolume().then(() => { if (volumeOpen) adjustVolume(delta); });
  }

  // Standard mapping: 0 = A, 1 = B, 2 = X, 3 = Y, 4 = LB, 5 = RB, 9 = Start
  const aPressed = pad.buttons[0]?.pressed;
  const bPressed = pad.buttons[1]?.pressed;
  const xPressed = pad.buttons[2]?.pressed;
  const yPressed = pad.buttons[3]?.pressed;
  const lbPressed = pad.buttons[4]?.pressed;
  const rbPressed = pad.buttons[5]?.pressed;
  const startPressed = pad.buttons[9]?.pressed;

  if (aPressed && !lastButtonState[0]) {
    if (powerMenuOpen) activatePowerItem();
    else activateFocused();
  }
  if (bPressed && !lastButtonState[1]) {
    if (keyboardOpen) closeKeyboard();
    else if (powerMenuOpen) closePowerMenu();
    else if (inNowPlaying) leaveNowPlaying();
    else goBack();
  }
  if (!powerMenuOpen && !keyboardOpen && xPressed && !lastButtonState[2]) contextActionFocused();
  if (!powerMenuOpen && !keyboardOpen && yPressed && !lastButtonState[3]) spotifyToggle();
  if (!powerMenuOpen && !keyboardOpen && lbPressed && !lastButtonState[4]) spotifyPrevious();
  if (!powerMenuOpen && !keyboardOpen && rbPressed && !lastButtonState[5]) spotifyNext();
  if (!keyboardOpen && startPressed && !lastButtonState[9]) {
    togglePowerMenu();
  }

  lastButtonState[0] = aPressed;
  lastButtonState[1] = bPressed;
  lastButtonState[2] = xPressed;
  lastButtonState[3] = yPressed;
  lastButtonState[4] = lbPressed;
  lastButtonState[5] = rbPressed;
  lastButtonState[9] = startPressed;

  requestAnimationFrame(pollGamepad);
}

window.addEventListener('gamepadconnected', () => console.log('Gamepad connected'));
requestAnimationFrame(pollGamepad);

// ---------- Now Playing bar (Spotify) ----------
const nowPlayingEl = document.getElementById('now-playing');
const npArt = document.getElementById('now-playing-art');
const npTrack = document.getElementById('now-playing-track');
const npArtist = document.getElementById('now-playing-artist');
const npProgressFill = document.getElementById('np-progress-fill');
const npToggleBtn = document.getElementById('np-toggle');
const npShuffleBtn = document.getElementById('np-shuffle');
let shuffleOn = true;

// Fades out this many ms after playback is paused, so a pause registers
// visually before the bar drops away rather than vanishing instantly.
const NOW_PLAYING_HIDE_DELAY_MS = 6000;
let nowPlayingHideTimer = null;

function hideNowPlayingNow() {
  clearTimeout(nowPlayingHideTimer);
  nowPlayingHideTimer = null;
  nowPlayingEl.classList.remove('visible');
  if (inNowPlaying) {
    inNowPlaying = false;
    applyFocus();
  }
}

async function refreshNowPlaying() {
  const authResult = await window.launcher.spotify.isAuthed();
  if (!authResult.authed) {
    hideNowPlayingNow();
    return;
  }
  const state = await window.launcher.spotify.getState();
  if (!state.ok || !state.active) {
    hideNowPlayingNow();
    return;
  }

  const wasVisible = nowPlayingEl.classList.contains('visible');
  if (!state.isPlaying && !wasVisible) {
    // Paused, and the bar has already faded out — a background poll
    // shouldn't bring it back just because nothing changed.
    return;
  }

  npTrack.textContent = state.trackName;
  npArtist.textContent = state.artistName;
  npArt.src = state.albumArt || '';
  // Shows what pressing the button will do next: a pause icon means it's
  // currently playing (press to pause), a play icon means it's paused.
  npToggleBtn.textContent = state.isPlaying ? '⏸' : '▶';
  shuffleOn = !!state.shuffle;
  npShuffleBtn.classList.toggle('active', shuffleOn);
  const progressRatio = state.durationMs ? Math.min(1, state.progressMs / state.durationMs) : 0;
  npProgressFill.style.transform = `scaleX(${progressRatio})`;
  if (state.volume != null) currentVolume = state.volume;
  nowPlayingEl.classList.add('visible');

  clearTimeout(nowPlayingHideTimer);
  nowPlayingHideTimer = state.isPlaying || inNowPlaying
    ? null
    : setTimeout(hideNowPlayingNow, NOW_PLAYING_HIDE_DELAY_MS);
}

// ---------- Volume popup ----------
// Opens above the Now Playing bar and captures input, so left/right adjust
// volume instead of moving tile focus. Closes on B/Escape, or after
// VOLUME_TIMEOUT_MS of no adjustment — the timer resets on every change so
// it can't close out from under you mid-adjustment.
const VOLUME_TIMEOUT_MS = 10000;
const VOLUME_STEP = 5;

const volumePopup = document.getElementById('volume-popup');
const volumeFill = document.getElementById('volume-fill');
const volumeValue = document.getElementById('volume-value');
const volumeIconEl = document.getElementById('volume-icon');

let currentVolume = 50;
let volumeTimer = null;
let volumePushTimer = null;

function renderVolume() {
  volumeFill.style.transform = `scaleX(${currentVolume / 100})`;
  volumeValue.textContent = `${currentVolume}%`;
  volumeIconEl.textContent = currentVolume === 0 ? '🔇' : currentVolume < 40 ? '🔉' : '🔊';
}

function armVolumeTimeout() {
  clearTimeout(volumeTimer);
  volumeTimer = setTimeout(closeVolume, VOLUME_TIMEOUT_MS);
}

async function openVolume() {
  if (!nowPlayingEl.classList.contains('visible')) return;
  // Read the device's real level first so the popup doesn't open showing a
  // stale value and then jump.
  const state = await window.launcher.spotify.getState();
  if (state.ok && state.volume != null) currentVolume = state.volume;

  volumeOpen = true;
  renderVolume();
  volumePopup.classList.add('visible');
  armVolumeTimeout();
}

function closeVolume() {
  clearTimeout(volumeTimer);
  volumeTimer = null;
  volumeOpen = false;
  volumePopup.classList.remove('visible');
}

function adjustVolume(delta) {
  currentVolume = Math.max(0, Math.min(100, currentVolume + delta));
  renderVolume();
  armVolumeTimeout();

  // Held input would otherwise fire an API call per step; send only the
  // level you settled on.
  clearTimeout(volumePushTimer);
  volumePushTimer = setTimeout(async () => {
    const result = await window.launcher.spotify.setVolume(currentVolume);
    if (!result.ok) reportError('spotify-volume', result.error);
  }, 250);
}

async function spotifyShuffle() {
  const next = !shuffleOn;
  const result = await window.launcher.spotify.setShuffle(next);
  if (!result.ok) {
    reportError('spotify-shuffle', result.error);
    return;
  }
  shuffleOn = next;
  npShuffleBtn.classList.toggle('active', shuffleOn);
}

// Adds to the up-next queue instead of interrupting what's playing —
// the "queue this" behaviour you'd expect from a music app.
async function queueFocused() {
  const idx = focusedIndex();
  if (idx == null) return;
  const tile = tileEls[idx];
  if (!tile?.trackUri) return;
  tile.el.classList.add('launching');
  const result = await window.launcher.spotify.queue(tile.trackUri);
  setTimeout(() => tile.el.classList.remove('launching'), 500);
  if (!result.ok) reportError('spotify-queue', result.error);
}

async function spotifyToggle() {
  const result = await window.launcher.spotify.toggle();
  if (!result.ok) reportError('spotify-control', result.error);
  else setTimeout(refreshNowPlaying, 300);
}

async function spotifyNext() {
  const result = await window.launcher.spotify.next();
  if (!result.ok) reportError('spotify-control', result.error);
  else setTimeout(refreshNowPlaying, 300);
}

async function spotifyPrevious() {
  const result = await window.launcher.spotify.previous();
  if (!result.ok) reportError('spotify-control', result.error);
  else setTimeout(refreshNowPlaying, 300);
}

document.getElementById('np-toggle').addEventListener('click', spotifyToggle);
document.getElementById('np-shuffle').addEventListener('click', spotifyShuffle);
document.getElementById('np-volume').addEventListener('click', openVolume);
document.getElementById('np-next').addEventListener('click', spotifyNext);
document.getElementById('np-prev').addEventListener('click', spotifyPrevious);

setInterval(refreshNowPlaying, 8000);

// ---------- Theme, background, and font (set from the Settings window) ----------
const bgLayers = [document.getElementById('bg-layer-a'), document.getElementById('bg-layer-b')];
let bgActiveLayer = 0;
let bgSlideshowTimer = null;

function stopSlideshow() {
  clearInterval(bgSlideshowTimer);
  bgSlideshowTimer = null;
}

function showBackgroundImage(imagePath) {
  const nextLayer = bgLayers[1 - bgActiveLayer];
  const curLayer = bgLayers[bgActiveLayer];
  nextLayer.style.backgroundImage = `url("file://${imagePath}")`;
  nextLayer.style.opacity = '1';
  curLayer.style.opacity = '0';
  bgActiveLayer = 1 - bgActiveLayer;

  // Re-measure text contrast for this specific image. Runs per image (so a
  // slideshow re-evaluates on each change), never per frame.
  sampleBackgroundImage(imagePath).then(applySampledBackgroundText);
}

function applyBackground(background) {
  stopSlideshow();
  document.body.classList.remove('has-custom-bg');
  document.body.style.backgroundColor = '';
  bgLayers.forEach((l) => {
    l.style.opacity = '0';
    l.style.backgroundImage = '';
  });
  // Any previously sampled per-region colors belong to an image that's no
  // longer showing — clear them so they can't leak into color/theme mode.
  applySampledBackgroundText(null);

  if (background.mode === 'color' && background.color) {
    document.body.classList.add('has-custom-bg');
    document.body.style.backgroundColor = background.color;
    return;
  }

  // 'image' mode is just a one-picture slideshow — same crossfade layers,
  // just nothing to rotate to.
  const images = background.mode === 'slideshow'
    ? background.slideshow.images
    : background.mode === 'image' && background.image ? [background.image] : [];

  if (!images.length) return; // 'theme' mode, or nothing configured yet

  document.body.classList.add('has-custom-bg');
  document.documentElement.style.setProperty('--bg-fade-duration', `${background.slideshow.fadeSeconds ?? 2}s`);
  showBackgroundImage(images[0]);

  if (images.length > 1) {
    let index = 0;
    const intervalMs = Math.max(1, background.slideshow.intervalSeconds || 15) * 1000;
    bgSlideshowTimer = setInterval(() => {
      index = (index + 1) % images.length;
      showBackgroundImage(images[index]);
    }, intervalMs);
  }
}

const SHIPPED_FONT_STACKS = {
  roboto: "'CL Roboto', sans-serif",
  'open-sans': "'CL Open Sans', sans-serif",
  merriweather: "'CL Merriweather', serif",
  'jetbrains-mono': "'CL JetBrains Mono', monospace",
};

function hexToRgba(hex, opacityPercent) {
  const clean = (hex || '').replace('#', '');
  const r = parseInt(clean.substring(0, 2), 16) || 0;
  const g = parseInt(clean.substring(2, 4), 16) || 0;
  const b = parseInt(clean.substring(4, 6), 16) || 0;
  const a = Math.max(0, Math.min(100, opacityPercent)) / 100;
  return `rgba(${r}, ${g}, ${b}, ${a})`;
}

// WCAG relative luminance, used to pick a readable text color for whatever
// solid background color is chosen — a fixed light/dark text color can't
// stay readable against an arbitrary color, but this can.
function relativeLuminance(hex) {
  const clean = (hex || '').replace('#', '');
  const channel = (i) => {
    const c = (parseInt(clean.substring(i, i + 2), 16) || 0) / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };
  return 0.2126 * channel(0) + 0.7152 * channel(2) + 0.0722 * channel(4);
}

function contrastRatio(hexA, hexB) {
  const a = relativeLuminance(hexA);
  const b = relativeLuminance(hexB);
  const hi = Math.max(a, b);
  const lo = Math.min(a, b);
  return (hi + 0.05) / (lo + 0.05);
}

// The luminance at which black and white text give exactly equal contrast.
// Solving (1.05)/(L+0.05) = (L+0.05)/0.05 gives L = sqrt(0.0525) - 0.05.
// Above this, black text wins; below it, white does. Worth deriving rather
// than eyeballing: an intuitive-looking 0.4 is badly wrong — it picks white
// text on a mid-gray background (3.95:1) when black would give 5.32:1.
const TEXT_COLOR_CROSSOVER = Math.sqrt(0.0525) - 0.05; // ≈ 0.179

function autoContrastTextHex(bgHex) {
  return relativeLuminance(bgHex) > TEXT_COLOR_CROSSOVER ? '#14161C' : '#F2EFE9';
}

// ---------- Background image sampling (adaptive text color) ----------
// Text sits in two fixed corners of the screen, so a single average over
// the whole image is the wrong measure — a photo that's dark on the left and
// bright on the right averages to a mid-gray that suits neither the clock
// nor the weather. Instead each region is sampled separately and gets its
// own contrast decision.
//
// Cost is negligible: the image is drawn once to a 32x32 off-screen canvas
// (the downscale is hardware-accelerated), and we average ~1000 pixels —
// sub-millisecond, and it runs once per image load, not per frame.
const BG_SAMPLE_SIZE = 32;

// Fractional (x, y, w, h) boxes matching where each group of text actually
// sits, so we measure what's behind the text rather than the whole picture.
const BG_SAMPLE_REGIONS = {
  topLeft: [0, 0, 0.45, 0.25],      // clock + date
  topRight: [0.55, 0, 0.45, 0.25],   // weather
};

// At the crossover above, whichever color we pick still gets ~4.58:1, which
// clears WCAG AA — so a *flat* background is never genuinely unreadable.
// The real problem is a busy region (half dark, half bright), where the
// average is misleading and neither color works across the whole area.
// High spread is the signal for that, so that's what we measure.
const BG_HIGH_VARIANCE = 0.12; // stddev of per-pixel luminance

function sampleRegion(pixels, canvasSize, [fx, fy, fw, fh]) {
  const x0 = Math.floor(fx * canvasSize);
  const y0 = Math.floor(fy * canvasSize);
  const x1 = Math.min(canvasSize, Math.ceil((fx + fw) * canvasSize));
  const y1 = Math.min(canvasSize, Math.ceil((fy + fh) * canvasSize));

  const toLinear = (v) => {
    const c = v / 255;
    return c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
  };

  const lums = [];
  for (let y = y0; y < y1; y++) {
    for (let x = x0; x < x1; x++) {
      const i = (y * canvasSize + x) * 4;
      lums.push(0.2126 * toLinear(pixels[i]) + 0.7152 * toLinear(pixels[i + 1]) + 0.0722 * toLinear(pixels[i + 2]));
    }
  }
  if (!lums.length) return { mean: 0, stdDev: 0 };

  const mean = lums.reduce((a, b) => a + b, 0) / lums.length;
  const variance = lums.reduce((acc, l) => acc + (l - mean) ** 2, 0) / lums.length;
  return { mean, stdDev: Math.sqrt(variance) };
}

// Resolves to { topLeft, topRight } of { textHex, uncertain },
// or null if the image can't be read (missing file, decode failure) — in
// which case the caller just leaves the theme's own colors alone.
function sampleBackgroundImage(imagePath) {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = BG_SAMPLE_SIZE;
        canvas.height = BG_SAMPLE_SIZE;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        ctx.drawImage(img, 0, 0, BG_SAMPLE_SIZE, BG_SAMPLE_SIZE);
        const { data } = ctx.getImageData(0, 0, BG_SAMPLE_SIZE, BG_SAMPLE_SIZE);

        const result = {};
        for (const [name, box] of Object.entries(BG_SAMPLE_REGIONS)) {
          const { mean, stdDev } = sampleRegion(data, BG_SAMPLE_SIZE, box);
          result[name] = {
            textHex: mean > TEXT_COLOR_CROSSOVER ? '#14161C' : '#F2EFE9',
            uncertain: stdDev > BG_HIGH_VARIANCE,
          };
        }
        resolve(result);
      } catch (err) {
        resolve(null);
      }
    };
    img.onerror = () => resolve(null);
    img.src = `file://${imagePath}`;
  });
}

// Pushes sampled per-region colors into the CSS variables the
// background-sitting text reads from (see theme.css / style.css).
function applySampledBackgroundText(sample) {
  const root = document.documentElement;
  const regionVars = {
    topLeft: '--bg-text-topleft',
    topRight: '--bg-text-topright',
  };

  if (!sample) {
    Object.values(regionVars).forEach((v) => {
      root.style.removeProperty(v);
      root.style.removeProperty(`${v}-dim`);
    });
    document.body.classList.remove('bg-uncertain-topleft', 'bg-uncertain-topright');
    return;
  }

  for (const [name, varName] of Object.entries(regionVars)) {
    const { textHex, uncertain } = sample[name];
    root.style.setProperty(varName, hexToRgba(textHex, 100));
    root.style.setProperty(`${varName}-dim`, hexToRgba(textHex, 72));
    document.body.classList.toggle(
      `bg-uncertain-${name.toLowerCase()}`,
      uncertain
    );
  }
}

// Minimum contrast a text color needs against a background before it's
// trusted — below this it's treated the same as not having set a color at
// all. This is what stops an explicit font color chosen against one
// background (or one theme) from silently making text unreadable after
// switching to a background/theme it was never actually checked against.
const MIN_TEXT_CONTRAST = 3;

let customFontStyleEl = null;

// autoTextHex: when set (solid-color background, no explicit font color
// chosen), used as the text color's base instead of the theme default —
// so clock/date/weather text stays readable no matter which solid
// color preset is picked, without needing the user to also pick a font
// color by hand.
function applyFont(font, autoTextHex) {
  const root = document.documentElement;

  // Family — 'system' (default) leaves --user-font-family unset, which
  // falls back to the existing font stack, so nothing changes by default.
  if (font.family === 'custom' && font.customPath && font.customName) {
    if (!customFontStyleEl) {
      customFontStyleEl = document.createElement('style');
      customFontStyleEl.id = 'custom-font-face';
      document.head.appendChild(customFontStyleEl);
    }
    customFontStyleEl.textContent = `@font-face { font-family: '${font.customName}'; src: url("file://${font.customPath}"); }`;
    root.style.setProperty('--user-font-family', `'${font.customName}'`);
  } else {
    if (customFontStyleEl) customFontStyleEl.textContent = '';
    const stack = SHIPPED_FONT_STACKS[font.family];
    if (stack) root.style.setProperty('--user-font-family', stack);
    else root.style.removeProperty('--user-font-family');
  }

  // Size — percent scale multiplied into every font-size in style.css.
  root.style.setProperty('--user-font-scale', String((font.scale || 100) / 100));

  // Explicit font color + opacity (Settings → Appearance → Font). Only
  // applies if it actually contrasts against both the tile surface and
  // the page background — this is what makes switching theme (or a color
  // you set once against a different background) unable to leave you
  // with invisible text. Feeds --user-text-color, which only --text/
  // --text-dim read from — i.e. tiles, buttons, the power menu: anything
  // sitting on its own opaque --surface panel, which stays the same
  // regardless of any custom page background.
  const opacity = font.opacity ?? 100;
  const surfaceHex = getComputedStyle(root).getPropertyValue('--surface').trim() || '#FFFFFF';
  const bgHex = getComputedStyle(root).getPropertyValue('--bg').trim() || '#14161C';
  const themeHex = getComputedStyle(root).getPropertyValue('--text-theme').trim() || '#F2EFE9';

  const explicitColorIsReadable = font.color
    && contrastRatio(font.color, surfaceHex) >= MIN_TEXT_CONTRAST
    && contrastRatio(font.color, bgHex) >= MIN_TEXT_CONTRAST;

  let baseHex = null;
  if (explicitColorIsReadable) baseHex = font.color;
  else if (opacity < 100) baseHex = themeHex;

  if (baseHex) {
    root.style.setProperty('--user-text-color', hexToRgba(baseHex, opacity));
    root.style.setProperty('--user-text-dim-color', hexToRgba(baseHex, opacity * 0.65));
  } else {
    root.style.removeProperty('--user-text-color');
    root.style.removeProperty('--user-text-dim-color');
  }

  // Solid-background auto-contrast (autoTextHex, from applyAppSettings).
  // Feeds --bg-auto-text-color, which only --bg-text/--bg-text-dim read
  // from — used only by text sitting directly on the raw page background
  // (clock, weather, tile row titles), the only text an
  // arbitrary background color can actually make unreadable. Kept
  // completely separate from --user-text-color above on purpose: those
  // two used to share one variable, which meant this auto-contrast color
  // was incorrectly overriding tile/button text too (it doesn't sit on
  // the page background, it sits on --surface, which is already always
  // theme-consistent regardless of the page background).
  if (autoTextHex) {
    root.style.setProperty('--bg-auto-text-color', hexToRgba(autoTextHex, 100));
    root.style.setProperty('--bg-auto-text-dim-color', hexToRgba(autoTextHex, 70));
  } else {
    root.style.removeProperty('--bg-auto-text-color');
    root.style.removeProperty('--bg-auto-text-dim-color');
  }
}

function applyAppSettings(settings) {
  document.documentElement.setAttribute('data-theme', settings.theme || 'dark');
  const background = settings.background || { mode: 'theme' };
  applyBackground(background);
  const autoTextHex = background.mode === 'color' && background.color
    ? autoContrastTextHex(background.color)
    : null;
  applyFont(settings.font || { family: 'system', scale: 100, opacity: 100 }, autoTextHex);

  const nextLayout = settings.homeLayout || 'grid';
  const nextSkin = settings.skin || 'classic';
  if (nextLayout !== homeLayout || nextSkin !== skin) {
    homeLayout = nextLayout;
    skin = nextSkin;
    if (view === 'home') renderHome();
  }

  if (settings.location) {
    clockSettings = { ...clockSettings, ...settings.location };
    restartClock();
  }
  if (settings.weather) {
    // Refetch only when a weather setting actually changed. This used to
    // run on every settings broadcast, so toggling an unrelated thing —
    // skin, layout, theme — fired a request each time. Toggling back and
    // forth hammered Open-Meteo until it rate-limited and returned a
    // payload with no `current`, which is where the error flood came from.
    const changed = JSON.stringify(settings.weather) !== JSON.stringify(weatherSettings);
    weatherSettings = { ...weatherSettings, ...settings.weather };
    if (appConfig && changed) loadWeather(appConfig, { force: true });
  }
}

window.launcher.onSettingsUpdated((settings) => applyAppSettings(settings));

// The update check's network request runs here rather than in the main
// process: main-process fetch uses Node's network stack, which on some
// setups can't reach the network even when the app clearly can (it's what
// broke the city search). This is the same path the weather lookup uses.
window.launcher.onRunUpdateCheck(async ({ channel, repo, currentVersion }) => {
  try {
    if (!repo) {
      window.launcher.sendUpdateCheckResult(channel, { ok: false, error: 'No repository configured.' });
      return;
    }
    const res = await fetch(`https://api.github.com/repos/${repo}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json' },
    });
    if (res.status === 404) {
      window.launcher.sendUpdateCheckResult(channel, {
        ok: true,
        release: { latestVersion: null, updateAvailable: false, noReleases: true },
      });
      return;
    }
    if (!res.ok) {
      window.launcher.sendUpdateCheckResult(channel, { ok: false, error: `GitHub returned ${res.status}` });
      return;
    }
    const release = await res.json();
    window.launcher.sendUpdateCheckResult(channel, {
      ok: true,
      release: parseGithubRelease(release, currentVersion),
    });
  } catch (err) {
    window.launcher.sendUpdateCheckResult(channel, { ok: false, error: err.message });
  }
});

// Mirrors updater.js — the renderer can't require() it under context
// isolation, so the parsing lives here and the module stays the reference
// for the same logic used elsewhere.
function compareVersionsRenderer(a, b) {
  const clean = (v) => String(v || '').trim().replace(/^v/i, '').split('-')[0];
  const pa = clean(a).split('.').map((n) => parseInt(n, 10) || 0);
  const pb = clean(b).split('.').map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d !== 0) return d;
  }
  return 0;
}

function parseGithubRelease(release, currentVersion) {
  if (!release || release.prerelease || release.draft) return { latestVersion: null, updateAvailable: false };
  const latestVersion = String(release.tag_name || '').replace(/^v/i, '');
  if (!latestVersion) return { latestVersion: null, updateAvailable: false };
  const asset = (release.assets || []).find((a) => /\.zip$/i.test(a.name || ''));
  return {
    latestVersion,
    updateAvailable: compareVersionsRenderer(latestVersion, currentVersion) > 0,
    downloadUrl: asset?.browser_download_url || release.html_url || null,
    releaseUrl: release.html_url || null,
    releaseName: release.name || null,
  };
}

// The weather location lives in config.json, so a change there needs to
// refresh the widget too — not just app-settings changes.
window.launcher.onConfigUpdated((config) => {
  const tilesChanged = JSON.stringify(config.tiles) !== JSON.stringify(appConfig.tiles);
  appConfig = config;
  loadWeather(appConfig, { force: true });
  if (!tilesChanged) return;

  // Tiles hold references to the config they were built from, and the
  // submenu stack holds the submenu tile objects themselves, so anything
  // built before this change is stale. Re-point the stack at the new
  // objects by id; if a submenu on the path no longer exists, the path is
  // gone and we're home.
  let level = appConfig.tiles;
  const refreshed = [];
  for (const old of submenuStack) {
    const next = level.find((t) => t.id === old.id);
    if (!next) break;
    refreshed.push(next);
    level = next.tiles || [];
  }
  const pathSurvived = refreshed.length === submenuStack.length;
  submenuStack = refreshed;

  // Only the two views that show config tiles are redrawn; Spotify, the
  // Apps library etc. pick up the new stack when you go back to them.
  if (view === 'home') renderHome();
  else if (view === 'submenu') {
    if (pathSurvived) renderSubmenu();
    else renderHome();
  }
});

// ---------- Boot ----------
(async function init() {
  // Settings first: the home layout comes from here, and rendering before
  // it's known would draw a grid and then immediately redraw as a list.
  const appSettings = await window.launcher.getAppSettings();
  homeLayout = appSettings.homeLayout || 'grid';
  skin = appSettings.skin || 'classic';
  applyAppSettings(appSettings);

  appConfig = await window.launcher.getConfig();
  renderHome();
  loadWeather(appConfig);
  setInterval(() => loadWeather(appConfig), 1000 * 60 * 15); // refresh every 15 min

  refreshNowPlaying();
})();
