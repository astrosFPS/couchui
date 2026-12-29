const { app, BrowserWindow, ipcMain, dialog, screen, session } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, execFile, execFileSync } = require('child_process');
const util = require('util');
const execFileAsync = util.promisify(execFile);
const settingsStore = require('./store');
const spotify = require('./spotify');
const apps = require('./apps');
const updater = require('./updater');

const CONFIG_PATH = path.join(__dirname, 'config.json');
const CONFIG_EXAMPLE_PATH = path.join(__dirname, 'config.example.json');
const ERROR_LOG_PATH = path.join(__dirname, 'error.log');

// config.json holds your Spotify client ID and weather location, so it's
// kept out of git (see .gitignore) and config.example.json is committed in
// its place. On a fresh clone there's no config.json yet, so seed one from
// the example — otherwise the app would have nothing to read.
function ensureConfigExists() {
  if (fs.existsSync(CONFIG_PATH)) return;
  try {
    fs.copyFileSync(CONFIG_EXAMPLE_PATH, CONFIG_PATH);
  } catch (err) {
    console.error('Failed to create config.json from config.example.json:', err.message);
  }
}
ensureConfigExists();

// Running inside a VM (VMware, VirtualBox, etc.) commonly has no real
// VAAPI-capable GPU exposed to it, which spams "vaInitialize failed"
// warnings on every launch and can make Chromium's GPU process flaky.
// CouchUI itself doesn't need hardware-accelerated video — VLC/Kodi run
// as their own separate processes and handle their own decoding — so it's
// safe to just turn it off here. Remove these two lines if you later run
// on bare metal with a real GPU and want Electron's own UI to use it.
app.disableHardwareAcceleration();
// disableHardwareAcceleration() above stops Chromium's GPU compositor, but
// VAAPI hardware video decode/encode is a separate feature that still
// probes for a GPU on startup regardless — that's what's still printing
// "vaInitialize failed" even with the line above in place. This turns
// that specific feature off so the probe never runs at all.
app.commandLine.appendSwitch('disable-features', 'VaapiVideoDecoder,VaapiVideoEncoder');

// ===================== Error log =====================
// Every operational failure (failed launches, Waydroid/Spotify/Wi-Fi/BT
// errors, etc.) is appended here instead of being dumped on screen. See
// Troubleshooting in DOCUMENTATION.md.
// Cap the log so a failure that repeats forever can't fill the disk. A
// misbehaving app can log every few seconds indefinitely on a machine
// that's left running for months — the Kodi/AppArmor denial loop did
// exactly that. One rotation is kept, so the worst case on disk is
// 2 × ERROR_LOG_MAX_BYTES.
const ERROR_LOG_MAX_BYTES = 1024 * 1024; // 1 MB

function rotateErrorLogIfNeeded() {
  try {
    if (!fs.existsSync(ERROR_LOG_PATH)) return;
    if (fs.statSync(ERROR_LOG_PATH).size < ERROR_LOG_MAX_BYTES) return;
    // Overwrites any previous rotation — two files is enough history for
    // diagnosing something that's still happening.
    fs.renameSync(ERROR_LOG_PATH, `${ERROR_LOG_PATH}.1`);
  } catch (err) {
    console.error('Failed to rotate error.log:', err.message);
  }
}

function logError(source, message) {
  const line = `[${new Date().toISOString()}] [${source}] ${message}\n`;
  try {
    rotateErrorLogIfNeeded();
    fs.appendFileSync(ERROR_LOG_PATH, line);
  } catch (err) {
    // If we can't even write the log, this is the one case that still
    // goes to the terminal.
    console.error('Failed to write error.log:', err.message);
  }
  console.error(line.trim());
}

process.on('uncaughtException', (err) => {
  logError('main-uncaught', err.stack || err.message);
});
process.on('unhandledRejection', (reason) => {
  logError('main-unhandled-rejection', reason instanceof Error ? (reason.stack || reason.message) : String(reason));
});

ipcMain.handle('log-error', (event, { source, message } = {}) => {
  logError(source || 'renderer', message || 'Unknown error');
  return { ok: true };
});

// A tile's `image` can be an absolute path or one relative to the app
// folder (e.g. "assets/tiles/stremio.png"). Relative is the tidier option:
// it keeps machine-specific paths like /home/<you>/... out of config.json,
// and the image travels with the project. Resolved here so the renderer
// only ever deals with a finished file:// URL.
function resolveTileImages(tiles) {
  if (!Array.isArray(tiles)) return [];
  return tiles.map((tile) => {
    const resolved = { ...tile };
    if (tile.image) {
      const abs = path.isAbsolute(tile.image)
        ? tile.image
        : path.join(__dirname, tile.image);
      if (fs.existsSync(abs)) {
        resolved.imageUrl = `file://${abs}`;
      } else {
        // Don't fail the whole config over one missing picture — the tile
        // just falls back to its built-in icon.
        logError('tile-image', `Image not found for tile "${tile.id}": ${abs}`);
      }
    }
    if (Array.isArray(tile.tiles)) resolved.tiles = resolveTileImages(tile.tiles);
    return resolved;
  });
}

// A config written by an older version won't have keys that newer versions
// added, and update.sh deliberately preserves your config.json so your
// Spotify client ID and tiles survive an upgrade. The result was that new
// settings silently never arrived, and the feature looked broken rather
// than unconfigured — `updates.repo` did exactly this in 0.8.3.
//
// So: top-level keys missing from your config are filled in from the
// shipped example. Only absent keys are added — anything you've set is
// never touched, and `tiles` is skipped entirely so the example's demo
// tiles can't reappear after you've customised yours.
function mergeMissingConfigKeys(config) {
  let example;
  try {
    example = JSON.parse(fs.readFileSync(CONFIG_EXAMPLE_PATH, 'utf-8'));
  } catch (err) {
    return config; // no example to merge from; nothing to do
  }

  const added = [];
  for (const [key, value] of Object.entries(example)) {
    if (key === 'tiles') continue;
    if (config[key] === undefined) {
      config[key] = value;
      added.push(key);
    } else if (value && typeof value === 'object' && !Array.isArray(value)
               && config[key] && typeof config[key] === 'object' && !Array.isArray(config[key])) {
      // One level deep, so e.g. a new spotify.launchCommand arrives
      // without overwriting the clientId beside it.
      for (const [subKey, subValue] of Object.entries(value)) {
        if (config[key][subKey] === undefined) {
          config[key][subKey] = subValue;
          added.push(`${key}.${subKey}`);
        }
      }
    }
  }

  if (added.length) {
    try {
      fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n');
      logError('config-merge', `Added missing settings from config.example.json: ${added.join(', ')}`);
    } catch (err) {
      logError('config-merge', `Couldn't write merged config: ${err.message}`);
    }
  }
  return config;
}

function loadConfig() {
  try {
    const config = mergeMissingConfigKeys(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8')));
    config.tiles = resolveTileImages(config.tiles);
    return config;
  } catch (err) {
    logError('load-config', err.message);
    return { weather: {}, tiles: [] };
  }
}

let mainWindow;

// Window modes:
//   kiosk      — fullscreen and locked; no way out but the Escape hatch
//   fullscreen — fullscreen, but the WM can still switch away from it
//   borderless — no frame or title bar, sized to the screen. Seamless
//                without being exclusive, so overlays and notifications
//                still appear over it
//   windowed   — an ordinary window, useful while developing
//
// `frame` can only be set when the window is created, so switching to or
// from borderless rebuilds the window. The others apply live.
function windowOptionsFor(mode) {
  const base = {
    autoHideMenuBar: true,
    backgroundColor: '#14161C',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  };

  if (mode === 'borderless') {
    const { width, height } = screen.getPrimaryDisplay().workAreaSize;
    return { ...base, frame: false, width, height, x: 0, y: 0 };
  }
  if (mode === 'windowed') return { ...base, width: 1280, height: 800 };
  if (mode === 'fullscreen') return { ...base, fullscreen: true };
  return { ...base, fullscreen: true, kiosk: true };
}

function createWindow() {
  const mode = settingsStore.load().windowMode || 'kiosk';
  mainWindow = new BrowserWindow(windowOptionsFor(mode));

  mainWindow.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  // Applied after load, or the zoom is reset by the navigation.
  mainWindow.webContents.on('did-finish-load', () => {
    applyAppScale(settingsStore.load().appScale);
  });

  // Escape key is the documented "break glass" exit — useful while you're
  // setting this up. It drops out of kiosk for this session only; the
  // saved window mode is unchanged and returns on the next launch.
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (input.key === 'Escape' && input.type === 'keyDown') {
      mainWindow.setKiosk(false);
      mainWindow.setFullScreen(false);
    }
  });
}

ipcMain.handle('set-window-mode', (event, mode) => {
  try {
    const data = settingsStore.load();
    const previous = data.windowMode || 'kiosk';
    data.windowMode = mode;
    settingsStore.save(data);
    broadcastSettings(data);

    if (!mainWindow || mainWindow.isDestroyed()) return { ok: true, mode };

    // Only a change of frame needs the window rebuilt; everything else is
    // applied in place so the view isn't reloaded for nothing.
    const framelessBefore = previous === 'borderless';
    const framelessAfter = mode === 'borderless';
    if (framelessBefore !== framelessAfter) {
      const old = mainWindow;
      createWindow();
      old.destroy();
      return { ok: true, mode, recreated: true };
    }

    mainWindow.setKiosk(mode === 'kiosk');
    mainWindow.setFullScreen(mode === 'kiosk' || mode === 'fullscreen');
    if (mode === 'windowed') {
      mainWindow.setFullScreen(false);
      mainWindow.setSize(1280, 800);
      mainWindow.center();
    }
    return { ok: true, mode };
  } catch (err) {
    logError('set-window-mode', err.message);
    return { ok: false, error: err.message };
  }
});

app.whenReady().then(() => {
  // With no languages set, Chromium never downloads a spellcheck dictionary
  // from Google.
  session.defaultSession.setSpellCheckerLanguages([]);
  createWindow();
  scheduleAutoUpdateChecks();
});

app.on('window-all-closed', () => {
  app.quit();
});

// ===================== Settings window =====================
let settingsWindow = null;

function createSettingsWindow() {
  if (settingsWindow && !settingsWindow.isDestroyed()) {
    settingsWindow.focus();
    return;
  }
  settingsWindow = new BrowserWindow({
    // Full screen, like the launcher itself. A small floating window is
    // fine at a desk but unusable from a couch — text is too small and it
    // needs a pointer to move or resize.
    fullscreen: true,
    title: 'Settings',
    backgroundColor: '#14161C',
    autoHideMenuBar: true,
    webPreferences: {
      preload: path.join(__dirname, 'settings', 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  traceSettingsWindow(settingsWindow);
  settingsWindow.loadFile(path.join(__dirname, 'settings', 'index.html'));
  // Escape closes it — without a title bar in fullscreen there's otherwise
  // no way out with a keyboard.
  settingsWindow.webContents.on('before-input-event', (event, input) => {
    if (input.key === 'Escape' && input.type === 'keyDown') settingsWindow.close();
  });
  settingsWindow.on('closed', () => { settingsWindow = null; });
}

// DIAGNOSTIC (0.9.6): the settings window sometimes opens in the bottom-
// right half of the screen on first open. Theory: fullscreen is requested
// at construction, before the window manager has mapped the window, and
// the page lays out at the pre-fullscreen size. This records window
// geometry against the page's own viewport at each step, so error.log
// shows which one is wrong. Remove once the cause is confirmed.
function traceSettingsWindow(win) {
  const t0 = Date.now();
  const display = screen.getPrimaryDisplay().bounds;
  const trace = (stage) => {
    if (win.isDestroyed()) return;
    const b = win.getBounds();
    const c = win.getContentBounds();
    win.webContents.executeJavaScript('[innerWidth, innerHeight, screenX, screenY]')
      .catch(() => null)
      .then((page) => logError('settings-window-trace',
        `+${Date.now() - t0}ms ${stage}: bounds=${b.x},${b.y} ${b.width}x${b.height} ` +
        `content=${c.x},${c.y} ${c.width}x${c.height} fullscreen=${win.isFullScreen()} ` +
        `display=${display.width}x${display.height} page=${page ? page.join(',') : 'n/a'}`));
  };
  trace('constructed');
  win.once('ready-to-show', () => trace('ready-to-show'));
  win.once('show', () => trace('show'));
  win.on('enter-full-screen', () => trace('enter-full-screen'));
  win.on('resize', () => trace('resize'));
  win.webContents.once('did-finish-load', () => trace('did-finish-load'));
  setTimeout(() => trace('settled+2s'), 2000);
}

ipcMain.handle('open-settings', () => {
  createSettingsWindow();
  return { ok: true };
});

function broadcastSettings(data) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('settings-updated', data);
  }
}

ipcMain.handle('get-app-settings', () => settingsStore.load());

ipcMain.handle('set-theme', (event, theme) => {
  const data = settingsStore.load();
  data.theme = theme === 'light' ? 'light' : 'dark';
  settingsStore.save(data);
  broadcastSettings(data);
  return { ok: true, data };
});

// App scaling is Electron's own zoom on the launcher window, so unlike
// display scaling it works identically on X11 and Wayland and needs no
// external tool. It also doesn't touch the rest of the desktop.
function applyAppScale(percent) {
  const factor = Math.max(0.5, Math.min(2, (Number(percent) || 100) / 100));
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.setZoomFactor(factor);
  }
  return factor;
}

ipcMain.handle('set-app-scale', (event, percent) => {
  const data = settingsStore.load();
  data.appScale = Math.max(50, Math.min(200, Math.round(Number(percent) || 100)));
  settingsStore.save(data);
  applyAppScale(data.appScale);
  broadcastSettings(data);
  return { ok: true, appScale: data.appScale };
});

ipcMain.handle('set-skin', (event, skin) => {
  const data = settingsStore.load();
  data.skin = skin;
  settingsStore.save(data);
  broadcastSettings(data);
  return { ok: true, skin };
});

ipcMain.handle('set-home-layout', (event, layout) => {
  const data = settingsStore.load();
  data.homeLayout = layout;
  settingsStore.save(data);
  broadcastSettings(data);
  return { ok: true, layout };
});

ipcMain.handle('set-background', (event, background) => {
  const data = settingsStore.load();
  data.background = {
    ...data.background,
    ...background,
    slideshow: { ...data.background.slideshow, ...background?.slideshow },
  };
  settingsStore.save(data);
  broadcastSettings(data);
  return { ok: true, data };
});

ipcMain.handle('set-background-color', (event, color) => {
  const data = settingsStore.load();
  data.background.mode = 'color';
  data.background.color = color;
  settingsStore.save(data);
  broadcastSettings(data);
  return { ok: true, data };
});

ipcMain.handle('choose-background-image', async () => {
  const result = await dialog.showOpenDialog(settingsWindow, {
    title: 'Choose a background image',
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
    properties: ['openFile'],
  });
  if (result.canceled || !result.filePaths.length) return { ok: false };
  const data = settingsStore.load();
  data.background.mode = 'image';
  data.background.image = result.filePaths[0];
  settingsStore.save(data);
  broadcastSettings(data);
  return { ok: true, data };
});

ipcMain.handle('choose-slideshow-images', async () => {
  const result = await dialog.showOpenDialog(settingsWindow, {
    title: 'Choose slideshow images',
    filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp'] }],
    properties: ['openFile', 'multiSelections'],
  });
  if (result.canceled || !result.filePaths.length) return { ok: false };
  const data = settingsStore.load();
  data.background.mode = 'slideshow';
  data.background.slideshow.images = [...data.background.slideshow.images, ...result.filePaths];
  settingsStore.save(data);
  broadcastSettings(data);
  return { ok: true, data };
});

ipcMain.handle('remove-slideshow-image', (event, imagePath) => {
  const data = settingsStore.load();
  data.background.slideshow.images = data.background.slideshow.images.filter((p) => p !== imagePath);
  settingsStore.save(data);
  broadcastSettings(data);
  return { ok: true, data };
});

ipcMain.handle('set-slideshow-timing', (event, { intervalSeconds, fadeSeconds } = {}) => {
  const data = settingsStore.load();
  if (intervalSeconds != null) data.background.slideshow.intervalSeconds = Math.max(1, Number(intervalSeconds) || 15);
  if (fadeSeconds != null) data.background.slideshow.fadeSeconds = Math.max(0, Number(fadeSeconds) || 2);
  settingsStore.save(data);
  broadcastSettings(data);
  return { ok: true, data };
});

ipcMain.handle('clear-background', () => {
  const data = settingsStore.load();
  data.background.mode = 'theme';
  settingsStore.save(data);
  broadcastSettings(data);
  return { ok: true, data };
});

ipcMain.handle('set-font', (event, font) => {
  const data = settingsStore.load();
  data.font = { ...data.font, ...font };
  settingsStore.save(data);
  broadcastSettings(data);
  return { ok: true, data };
});

ipcMain.handle('choose-custom-font', async () => {
  const result = await dialog.showOpenDialog(settingsWindow, {
    title: 'Choose a font file',
    filters: [{ name: 'Fonts', extensions: ['ttf', 'otf', 'woff', 'woff2'] }],
    properties: ['openFile'],
  });
  if (result.canceled || !result.filePaths.length) return { ok: false };
  const filePath = result.filePaths[0];
  const baseName = path.basename(filePath, path.extname(filePath));
  const data = settingsStore.load();
  data.font.family = 'custom';
  data.font.customPath = filePath;
  data.font.customName = `Custom ${baseName}`;
  settingsStore.save(data);
  broadcastSettings(data);
  return { ok: true, data };
});

// ===================== Updates =====================
// The actual check is a stub for now — see updater.js. Everything here
// (manual check, the auto-check toggle, and its schedule) is fully wired
// and ready for whenever that stub is filled in.
const AUTO_UPDATE_CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000; // 24h
// How often to look whether a check is due. Much shorter than the interval, so
// a machine that is switched off every night still gets checked.
const AUTO_UPDATE_POLL_MS = 60 * 60 * 1000; // 1h
let autoUpdateTimer = null;

async function runDueUpdateCheck() {
  const { autoCheck, lastChecked } = settingsStore.load().updates;
  if (!autoCheck) return;
  if (lastChecked && Date.now() - Date.parse(lastChecked) < AUTO_UPDATE_CHECK_INTERVAL_MS) return;
  if (!loadConfig().updates?.repo || loadConfig().updates.repo.startsWith('YOUR_GITHUB_USER')) return;
  try {
    const result = await requestUpdateCheck();
    if (!result.ok) {
      logError('auto-update-check', result.error);
      return;
    }
    const data = settingsStore.load();
    data.updates.lastChecked = new Date().toISOString();
    settingsStore.save(data);
    broadcastSettings(data);
    if (result.release?.updateAvailable) {
      logError('auto-update-check', `Update available: v${result.release.latestVersion}`);
    }
  } catch (err) {
    logError('auto-update-check', err.message);
  }
}

// The request runs in the launcher window, so the first look waits for it.
function scheduleAutoUpdateChecks() {
  clearInterval(autoUpdateTimer);
  autoUpdateTimer = setInterval(runDueUpdateCheck, AUTO_UPDATE_POLL_MS);
  if (mainWindow.webContents.isLoading()) mainWindow.webContents.once('did-finish-load', runDueUpdateCheck);
  else runDueUpdateCheck();
}

ipcMain.handle('get-app-version', () => app.getVersion());

// ===================== Location & weather display =====================
// A curated set rather than the full ~418-zone IANA list — that's far more
// than anyone scrolls through, and most entries are duplicates of the same
// offset and rules. These cover the major population centres and every
// commonly used offset. DST still comes from Intl's own database, so a zone
// like Pacific/Auckland shifts on its own at the right dates.
// Add to this list to support somewhere that isn't covered.
const COMMON_TIMEZONES = [
  'Pacific/Auckland', 'Pacific/Chatham', 'Pacific/Fiji',
  'Australia/Sydney', 'Australia/Brisbane', 'Australia/Adelaide',
  'Australia/Darwin', 'Australia/Perth',
  'Asia/Tokyo', 'Asia/Seoul', 'Asia/Shanghai', 'Asia/Hong_Kong',
  'Asia/Singapore', 'Asia/Manila', 'Asia/Jakarta', 'Asia/Bangkok',
  'Asia/Kolkata', 'Asia/Karachi', 'Asia/Dubai', 'Asia/Tehran',
  'Asia/Jerusalem', 'Europe/Istanbul', 'Europe/Moscow',
  'Africa/Cairo', 'Africa/Nairobi', 'Africa/Lagos', 'Africa/Johannesburg',
  'Europe/Athens', 'Europe/Helsinki', 'Europe/Berlin', 'Europe/Paris',
  'Europe/Madrid', 'Europe/Rome', 'Europe/Amsterdam', 'Europe/Stockholm',
  'Europe/Warsaw', 'Europe/Lisbon', 'Europe/London', 'Europe/Dublin',
  'Atlantic/Reykjavik', 'UTC',
  'America/Sao_Paulo', 'America/Argentina/Buenos_Aires', 'America/Santiago',
  'America/Bogota', 'America/Lima', 'America/New_York', 'America/Toronto',
  'America/Chicago', 'America/Mexico_City', 'America/Denver',
  'America/Phoenix', 'America/Los_Angeles', 'America/Vancouver',
  'America/Anchorage', 'Pacific/Honolulu',
];

ipcMain.handle('list-timezones', () => ({ ok: true, zones: COMMON_TIMEZONES }));

ipcMain.handle('set-location', (event, location) => {
  const data = settingsStore.load();
  data.location = { ...data.location, ...location };
  settingsStore.save(data);
  broadcastSettings(data);
  return { ok: true, data };
});

ipcMain.handle('set-weather-display', (event, weather) => {
  const data = settingsStore.load();
  data.weather = { ...data.weather, ...weather };
  settingsStore.save(data);
  broadcastSettings(data);
  return { ok: true, data };
});

// Geocoding runs in the settings renderer, not here. Main-process fetch
// uses Node's network stack rather than Chromium's, so it doesn't pick up
// the same proxy/DNS configuration and can fail with a bare "fetch failed"
// on setups where the renderer reaches the network fine. The weather
// lookup already fetches from the renderer for the same reason.

// The weather location lives in config.json (it's a tile-level concern like
// the rest of that file), so this writes there rather than app-settings.
ipcMain.handle('set-weather-location', (event, { latitude, longitude, locationName }) => {
  try {
    const config = readConfigRaw();
    config.weather = { ...config.weather, latitude, longitude, locationName };
    writeConfigRaw(config);
    return { ok: true };
  } catch (err) {
    logError('set-weather-location', err.message);
    return { ok: false, error: err.message };
  }
});

// The fetch runs in the main window's renderer (see updater.js for why),
// so this asks it to do the work and waits for the reply. One request at a
// time, with a timeout, so a renderer that never answers can't wedge the
// Settings button.
const UPDATE_FETCH_TIMEOUT_MS = 20000;
let updateRequestSeq = 0;

function requestUpdateCheck() {
  return new Promise((resolve) => {
    if (!mainWindow || mainWindow.isDestroyed()) {
      resolve({ ok: false, error: 'The launcher window isn\'t open.' });
      return;
    }
    const requestId = ++updateRequestSeq;
    const channel = `update-check-result-${requestId}`;

    const timer = setTimeout(() => {
      ipcMain.removeAllListeners(channel);
      resolve({ ok: false, error: 'Timed out contacting GitHub.' });
    }, UPDATE_FETCH_TIMEOUT_MS);

    ipcMain.once(channel, (event, payload) => {
      clearTimeout(timer);
      resolve(payload);
    });

    const config = loadConfig();
    mainWindow.webContents.send('run-update-check', {
      channel,
      repo: config.updates?.repo || null,
      currentVersion: app.getVersion(),
    });
  });
}

ipcMain.handle('check-for-update', async () => {
  const checkedAt = new Date().toISOString();
  try {
    const config = loadConfig();
    const repo = config.updates?.repo;
    // The example's placeholder counts as unset — merged configs get it
    // verbatim, and hitting GitHub with it would fail as a confusing 404
    // rather than saying what's actually wrong.
    if (!repo || repo.startsWith('YOUR_GITHUB_USER')) {
      return {
        ok: true, configured: false, checkedAt,
        currentVersion: app.getVersion(),
        error: 'No release source set. Add "updates": { "repo": "owner/name" } to config.json.',
      };
    }

    const result = await requestUpdateCheck();
    if (!result.ok) {
      return { ok: false, configured: true, checkedAt, error: result.error };
    }
    const data = settingsStore.load();
    data.updates.lastChecked = checkedAt;
    settingsStore.save(data);
    broadcastSettings(data);
    return {
      ok: true,
      configured: true,
      checkedAt,
      currentVersion: app.getVersion(),
      ...result.release,
    };
  } catch (err) {
    logError('check-for-update', err.message);
    return { ok: false, configured: true, checkedAt, error: err.message };
  }
});

ipcMain.handle('get-update-repo', () => {
  const repo = loadConfig().updates?.repo || '';
  return { ok: true, repo: repo.startsWith('YOUR_GITHUB_USER') ? '' : repo };
});

ipcMain.handle('set-auto-update', (event, enabled) => {
  const data = settingsStore.load();
  data.updates.autoCheck = !!enabled;
  settingsStore.save(data);
  broadcastSettings(data);
  scheduleAutoUpdateChecks();
  return { ok: true, data };
});

// ===================== System info (Info pane) =====================
function cpuSnapshot() {
  return os.cpus().map((c) => ({ ...c.times }));
}

function getCpuUsagePercent() {
  return new Promise((resolve) => {
    const start = cpuSnapshot();
    setTimeout(() => {
      const end = cpuSnapshot();
      let idleDelta = 0;
      let totalDelta = 0;
      start.forEach((core, i) => {
        const endCore = end[i];
        const idle = endCore.idle - core.idle;
        const total = Object.keys(endCore).reduce(
          (sum, k) => sum + (endCore[k] - core[k]), 0
        );
        idleDelta += idle;
        totalDelta += total;
      });
      const usage = totalDelta > 0 ? 100 * (1 - idleDelta / totalDelta) : 0;
      resolve(Math.round(usage));
    }, 200);
  });
}

function getPrimaryIPv4() {
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const iface of ifaces[name]) {
      if (iface.family === 'IPv4' && !iface.internal) {
        return iface.address;
      }
    }
  }
  return 'Not connected';
}

ipcMain.handle('get-system-info', async () => {
  const cpus = os.cpus();
  const cpuUsage = await getCpuUsagePercent();
  const totalMem = os.totalmem();
  const freeMem = os.freemem();
  return {
    ok: true,
    ip: getPrimaryIPv4(),
    hostname: os.hostname(),
    cpuModel: cpus[0]?.model?.trim() || 'Unknown CPU',
    cpuCores: cpus.length,
    cpuUsage,
    ramTotalGB: (totalMem / 1024 ** 3).toFixed(1),
    ramUsedGB: ((totalMem - freeMem) / 1024 ** 3).toFixed(1),
  };
});

// ===================== Storage pane =====================
ipcMain.handle('get-storage', async () => {
  try {
    const { stdout } = await execFileAsync('df', [
      '-h', '--output=source,target,size,used,avail,pcent',
      '-x', 'tmpfs', '-x', 'devtmpfs', '-x', 'squashfs', '-x', 'overlay',
    ]);
    const lines = stdout.trim().split('\n').slice(1); // drop header
    const volumes = lines.map((line) => {
      const [source, target, size, used, avail, pcent] = line.trim().split(/\s+/);
      return { source, target, size, used, avail, pcent };
    });
    return { ok: true, volumes };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ===================== Connections pane: WiFi (nmcli) =====================
ipcMain.handle('wifi-status', async () => {
  try {
    const { stdout } = await execFileAsync('nmcli', ['radio', 'wifi']);
    return { ok: true, enabled: stdout.trim() === 'enabled' };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('wifi-toggle', async (event, enabled) => {
  try {
    await execFileAsync('nmcli', ['radio', 'wifi', enabled ? 'on' : 'off']);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('wifi-list', async () => {
  try {
    const { stdout } = await execFileAsync('nmcli', [
      '-t', '-f', 'IN-USE,SSID,SIGNAL,SECURITY', 'dev', 'wifi', 'list',
    ]);
    const networks = stdout.trim().split('\n').filter(Boolean).map((line) => {
      const [inUse, ssid, signal, security] = line.split(':');
      return {
        ssid: ssid || '(hidden)',
        signal: parseInt(signal, 10) || 0,
        secured: !!security,
        connected: inUse === '*',
      };
    }).filter((n) => n.ssid !== '(hidden)');
    return { ok: true, networks };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('wifi-connect', async (event, { ssid, password }) => {
  try {
    const args = ['dev', 'wifi', 'connect', ssid];
    if (password) args.push('password', password);
    await execFileAsync('nmcli', args, { timeout: 20000 });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ===================== Installed applications =====================
const MAX_RECENTS = 12;

ipcMain.handle('apps-list', () => {
  try {
    const installed = apps.scanApplications();
    const { favourites, recents } = settingsStore.load().apps;
    const byId = new Map(installed.map((a) => [a.id, a]));

    // Favourites and recents are stored as ids, so an app that's since been
    // uninstalled simply drops out rather than leaving a dead tile.
    return {
      ok: true,
      favourites: favourites.map((id) => byId.get(id)).filter(Boolean),
      recents: recents.map((r) => byId.get(r.id)).filter(Boolean),
      applications: installed.filter((a) => !a.isGame),
      games: installed.filter((a) => a.isGame),
    };
  } catch (err) {
    logError('apps-list', err.message);
    return { ok: false, error: err.message, favourites: [], recents: [], applications: [], games: [] };
  }
});

ipcMain.handle('apps-launch', (event, id) => {
  try {
    const app = apps.scanApplications().find((a) => a.id === id);
    if (!app) return { ok: false, error: `No application "${id}" — it may have been uninstalled.` };

    const child = spawn(app.command, app.args, { detached: true, stdio: 'ignore' });
    child.unref();
    child.on('error', (err) => logError('apps-launch', `${id}: ${err.message}`));

    const data = settingsStore.load();
    data.apps.recents = [
      { id, at: new Date().toISOString() },
      ...data.apps.recents.filter((r) => r.id !== id),
    ].slice(0, MAX_RECENTS);
    settingsStore.save(data);

    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('apps-toggle-favourite', (event, id) => {
  const data = settingsStore.load();
  const list = data.apps.favourites;
  const idx = list.indexOf(id);
  if (idx === -1) list.push(id);
  else list.splice(idx, 1);
  settingsStore.save(data);
  return { ok: true, favourite: idx === -1 };
});

// ===================== Display (xrandr) =====================
// xrandr covers X11 and XWayland. A native Wayland session has no
// equivalent CLI that works across compositors, so rather than guess we
// detect it and say so — a half-working control is worse than an honest
// "not supported here".
function parseXrandr(stdout) {
  const outputs = [];
  let current = null;

  for (const line of stdout.split('\n')) {
    // "HDMI-A-1 connected primary 1920x1080+0+0 ..."
    const head = line.match(/^(\S+)\s+(connected|disconnected)(\s+primary)?/);
    if (head) {
      if (current) outputs.push(current);
      current = {
        name: head[1],
        connected: head[2] === 'connected',
        primary: !!head[3],
        modes: [],
        currentMode: null,
        currentRate: null,
      };
      continue;
    }
    if (!current) continue;

    // "   1920x1080     60.00*+  50.00    59.94"
    const mode = line.match(/^\s+(\d+x\d+)\s+(.*)$/);
    if (mode) {
      const resolution = mode[1];
      const rates = mode[2].trim().split(/\s+/).map((r) => {
        const active = r.includes('*');
        const value = parseFloat(r.replace(/[*+]/g, ''));
        if (active) {
          current.currentMode = resolution;
          current.currentRate = value;
        }
        return { rate: value, active };
      }).filter((r) => !Number.isNaN(r.rate));
      current.modes.push({ resolution, rates });
    }
  }
  if (current) outputs.push(current);
  return outputs.filter((o) => o.connected);
}

function isWaylandSession() {
  return !!process.env.WAYLAND_DISPLAY && !process.env.DISPLAY;
}

ipcMain.handle('display-list', async () => {
  try {
    if (isWaylandSession()) {
      return {
        ok: false, wayland: true, outputs: [],
        error: 'Display settings need X11. This is a Wayland session, which has no cross-compositor way to change modes — use your desktop\'s own display settings.',
      };
    }
    const { stdout } = await execFileAsync('xrandr', ['--query'], { timeout: 8000 });
    return { ok: true, outputs: parseXrandr(stdout) };
  } catch (err) {
    const detail = err.code === 'ENOENT'
      ? 'xrandr not found — install x11-xserver-utils.'
      : (err.stderr?.trim() || err.message);
    return { ok: false, error: detail, outputs: [] };
  }
});

ipcMain.handle('display-set-mode', async (event, { output, resolution, rate }) => {
  try {
    const args = ['--output', output, '--mode', resolution];
    if (rate) args.push('--rate', String(rate));
    await execFileAsync('xrandr', args, { timeout: 15000 });
    return { ok: true };
  } catch (err) {
    logError('display-set-mode', `${output} ${resolution}@${rate}: ${err.stderr?.trim() || err.message}`);
    return { ok: false, error: err.stderr?.trim() || err.message };
  }
});

// ===================== Audio (pactl) =====================
// pactl talks to PipeWire as well as PulseAudio — PipeWire ships a
// pulse-compatible server — so one tool covers both without having to
// detect which is running.
function parsePactlDevices(stdout, kind) {
  // `pactl list sinks` output is a block per device; Name, Description,
  // Mute and Volume are the lines worth having.
  const devices = [];
  let current = null;

  for (const raw of stdout.split('\n')) {
    const line = raw.trim();
    if (/^(Sink|Source) #\d+/.test(line)) {
      if (current) devices.push(current);
      current = { kind, name: null, description: null, muted: false, volume: null };
      continue;
    }
    if (!current) continue;

    const name = line.match(/^Name:\s*(.+)$/);
    if (name) { current.name = name[1]; continue; }
    const desc = line.match(/^Description:\s*(.+)$/);
    if (desc) { current.description = desc[1]; continue; }
    const mute = line.match(/^Mute:\s*(yes|no)$/);
    if (mute) { current.muted = mute[1] === 'yes'; continue; }
    // "Volume: front-left: 32768 /  50% / -18.06 dB, ..." — the first
    // percentage is representative; channels are almost always linked.
    const vol = line.match(/^Volume:.*?(\d+)%/);
    if (vol) { current.volume = Number(vol[1]); continue; }
  }
  if (current) devices.push(current);

  // Monitor sources are loopbacks of outputs, not real inputs — listing
  // them as microphones is just confusing.
  return devices.filter((d) => d.name && !d.name.endsWith('.monitor'));
}

ipcMain.handle('audio-devices', async () => {
  // pactl translates its field names, and the parser reads the English ones.
  // C.UTF-8 rather than C so non-ASCII device names survive.
  const pactlEnv = { ...process.env, LC_ALL: 'C.UTF-8' };
  try {
    const [sinks, sources, defSink, defSource] = await Promise.all([
      execFileAsync('pactl', ['list', 'sinks'], { timeout: 6000, env: pactlEnv }),
      execFileAsync('pactl', ['list', 'sources'], { timeout: 6000, env: pactlEnv }),
      execFileAsync('pactl', ['get-default-sink'], { timeout: 5000 }).catch(() => ({ stdout: '' })),
      execFileAsync('pactl', ['get-default-source'], { timeout: 5000 }).catch(() => ({ stdout: '' })),
    ]);

    const defaultSink = defSink.stdout.trim();
    const defaultSource = defSource.stdout.trim();

    return {
      ok: true,
      outputs: parsePactlDevices(sinks.stdout, 'sink')
        .map((d) => ({ ...d, isDefault: d.name === defaultSink })),
      inputs: parsePactlDevices(sources.stdout, 'source')
        .map((d) => ({ ...d, isDefault: d.name === defaultSource })),
    };
  } catch (err) {
    const detail = err.code === 'ENOENT'
      ? 'pactl not found — install pulseaudio-utils.'
      : (err.stderr?.trim() || err.message);
    return { ok: false, error: detail, outputs: [], inputs: [] };
  }
});

// Installing is offered only for the one package the Audio pane needs, and
// the name is hardcoded rather than taken from the renderer — a package
// name arriving over IPC would be an obvious way to install anything.
ipcMain.handle('audio-install-tools', async () => {
  try {
    // pkexec raises the desktop's own authentication prompt, so no
    // password handling here and no passwordless sudo rule required.
    await execFileAsync('pkexec', ['apt-get', 'install', '-y', 'pulseaudio-utils'], { timeout: 180000 });
    return { ok: true };
  } catch (err) {
    const detail = err.stderr?.trim() || err.message;
    if (/dismissed|not authorized|cancel/i.test(detail)) {
      return { ok: false, error: 'Installation was cancelled.' };
    }
    logError('audio-install-tools', detail);
    return { ok: false, error: detail };
  }
});

ipcMain.handle('audio-set-default', async (event, { kind, name }) => {
  try {
    await execFileAsync('pactl', [kind === 'sink' ? 'set-default-sink' : 'set-default-source', name], { timeout: 5000 });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.stderr?.trim() || err.message };
  }
});

ipcMain.handle('audio-set-volume', async (event, { kind, name, percent }) => {
  try {
    const vol = Math.max(0, Math.min(150, Math.round(percent)));
    await execFileAsync('pactl', [kind === 'sink' ? 'set-sink-volume' : 'set-source-volume', name, `${vol}%`], { timeout: 5000 });
    return { ok: true, volume: vol };
  } catch (err) {
    return { ok: false, error: err.stderr?.trim() || err.message };
  }
});

ipcMain.handle('audio-set-mute', async (event, { kind, name, muted }) => {
  try {
    await execFileAsync('pactl', [kind === 'sink' ? 'set-sink-mute' : 'set-source-mute', name, muted ? '1' : '0'], { timeout: 5000 });
    return { ok: true, muted };
  } catch (err) {
    return { ok: false, error: err.stderr?.trim() || err.message };
  }
});

// ===================== Autostart (systemd user service) =====================
// The unit is written here rather than by install.sh because this process
// knows things the script has to guess: the exact Electron binary in use
// (process.execPath) and the display environment it's actually running
// under. install.sh --autostart defers to this.
const SERVICE_NAME = 'couch-ui.service';
const SERVICE_PATH = path.join(os.homedir(), '.config', 'systemd', 'user', SERVICE_NAME);

async function systemctlAvailable() {
  try {
    await execFileAsync('which', ['systemctl'], { timeout: 3000 });
    return true;
  } catch (err) {
    return false;
  }
}

function buildServiceUnit() {
  // Without DISPLAY/WAYLAND_DISPLAY a user service starts and dies
  // immediately with "Missing X server", so carry whatever this process
  // is using.
  const envLines = [];
  for (const key of ['DISPLAY', 'WAYLAND_DISPLAY', 'XAUTHORITY']) {
    if (process.env[key]) envLines.push(`Environment=${key}=${process.env[key]}`);
  }

  return `[Unit]
Description=CouchUI (TV-style kiosk launcher)
After=graphical-session.target
PartOf=graphical-session.target

[Service]
Type=simple
WorkingDirectory=${__dirname}
${envLines.join('\n')}
ExecStart=${process.execPath} ${__dirname}
Restart=on-failure
RestartSec=3
StartLimitIntervalSec=120
StartLimitBurst=5

[Install]
WantedBy=graphical-session.target
`;
}

ipcMain.handle('autostart-status', async () => {
  try {
    if (!await systemctlAvailable()) {
      return { ok: true, available: false, enabled: false };
    }
    const { stdout } = await execFileAsync('systemctl', ['--user', 'is-enabled', SERVICE_NAME], { timeout: 5000 })
      .catch((err) => ({ stdout: err.stdout || '' }));
    return { ok: true, available: true, enabled: stdout.trim() === 'enabled' };
  } catch (err) {
    return { ok: false, available: false, enabled: false, error: err.message };
  }
});

ipcMain.handle('set-autostart', async (event, enabled) => {
  try {
    if (!await systemctlAvailable()) {
      return { ok: false, error: 'systemctl not available on this system.' };
    }

    if (enabled) {
      fs.mkdirSync(path.dirname(SERVICE_PATH), { recursive: true });
      fs.writeFileSync(SERVICE_PATH, buildServiceUnit());
      await execFileAsync('systemctl', ['--user', 'daemon-reload'], { timeout: 10000 });
      await execFileAsync('systemctl', ['--user', 'enable', SERVICE_NAME], { timeout: 10000 });
      const warning = (process.env.DISPLAY || process.env.WAYLAND_DISPLAY)
        ? null
        : 'No display found in this session — the service may fail to start.';
      return { ok: true, enabled: true, warning };
    }

    await execFileAsync('systemctl', ['--user', 'disable', SERVICE_NAME], { timeout: 10000 })
      .catch(() => {}); // already disabled is not a failure
    return { ok: true, enabled: false };
  } catch (err) {
    logError('set-autostart', err.stderr?.trim() || err.message);
    return { ok: false, error: err.stderr?.trim() || err.message };
  }
});

// ===================== KDE Connect (phone as remote/trackpad) =====================
// Everything goes through kdeconnect-cli rather than talking to D-Bus
// directly — it's a stable interface and it activates the daemon for us, so
// there's no separate "is the service running" step to manage.
async function kdeconnectAvailable() {
  try {
    await execFileAsync('which', ['kdeconnect-cli'], { timeout: 3000 });
    return true;
  } catch (err) {
    return false;
  }
}

// `kdeconnect-cli -l` prints lines like:
//   - Pixel 7: _a1b2c3d4_ (paired and reachable)
// Status words vary by version, so match on the words rather than assuming
// a fixed phrase.
function parseKdeconnectDevices(stdout) {
  return stdout.split('\n')
    .map((line) => line.trim())
    .filter((line) => line.startsWith('-'))
    .map((line) => {
      const m = line.match(/^-\s*(.+?):\s*(\S+)\s*\((.*)\)\s*$/);
      if (!m) return null;
      const status = m[3].toLowerCase();
      return {
        name: m[1].trim(),
        id: m[2].replace(/^_|_$/g, ''),
        paired: status.includes('paired') && !status.includes('not paired'),
        reachable: status.includes('reachable'),
        status: m[3].trim(),
      };
    })
    .filter(Boolean);
}

ipcMain.handle('kdeconnect-status', async () => {
  const installed = await kdeconnectAvailable();
  return { ok: true, installed };
});

ipcMain.handle('kdeconnect-devices', async () => {
  try {
    if (!await kdeconnectAvailable()) {
      return { ok: false, installed: false, devices: [], error: 'kdeconnect-cli not found' };
    }
    // -a lists all known devices, paired or not, so unpaired phones on the
    // network still show up to be paired with.
    const { stdout } = await execFileAsync('kdeconnect-cli', ['-a'], { timeout: 8000 });
    return { ok: true, installed: true, devices: parseKdeconnectDevices(stdout) };
  } catch (err) {
    return { ok: false, installed: true, devices: [], error: err.stderr?.trim() || err.message };
  }
});

ipcMain.handle('kdeconnect-refresh', async () => {
  try {
    await execFileAsync('kdeconnect-cli', ['--refresh'], { timeout: 8000 });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.stderr?.trim() || err.message };
  }
});

ipcMain.handle('kdeconnect-pair', async (event, deviceId) => {
  try {
    await execFileAsync('kdeconnect-cli', ['--pair', '-d', deviceId], { timeout: 15000 });
    return { ok: true };
  } catch (err) {
    logError('kdeconnect-pair', `${deviceId}: ${err.stderr?.trim() || err.message}`);
    return { ok: false, error: err.stderr?.trim() || err.message };
  }
});

ipcMain.handle('kdeconnect-unpair', async (event, deviceId) => {
  try {
    await execFileAsync('kdeconnect-cli', ['--unpair', '-d', deviceId], { timeout: 10000 });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.stderr?.trim() || err.message };
  }
});

ipcMain.handle('kdeconnect-ping', async (event, deviceId) => {
  try {
    await execFileAsync('kdeconnect-cli', ['--ping', '-d', deviceId], { timeout: 10000 });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.stderr?.trim() || err.message };
  }
});

// ===================== Web shortcuts (editable from Settings) =====================
// Web tiles live in the submenu with id "web-menu" so there's one
// predictable place to manage them; it's created on demand if the user
// removed it. Everything else in config.json is left untouched — this
// rewrites the file, so it must preserve tiles it doesn't own.
const WEB_MENU_ID = 'web-menu';

function readConfigRaw() {
  return JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf-8'));
}

function writeConfigRaw(config) {
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(config, null, 2) + '\n');
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('config-updated', loadConfig());
  }
}

function ensureWebMenu(config) {
  config.tiles = config.tiles || [];
  let menu = config.tiles.find((t) => t.id === WEB_MENU_ID);
  if (!menu) {
    menu = {
      id: WEB_MENU_ID,
      label: 'Web',
      subtitle: 'Browser shortcuts',
      type: 'submenu',
      color: '#E8622C',
      icon: 'browser',
      tiles: [],
    };
    config.tiles.push(menu);
  }
  menu.tiles = menu.tiles || [];
  return menu;
}

ipcMain.handle('get-web-shortcuts', () => {
  try {
    const config = readConfigRaw();
    const menu = (config.tiles || []).find((t) => t.id === WEB_MENU_ID);
    return { ok: true, shortcuts: (menu?.tiles || []).filter((t) => t.type === 'web') };
  } catch (err) {
    return { ok: false, error: err.message, shortcuts: [] };
  }
});

ipcMain.handle('save-web-shortcut', (event, shortcut) => {
  try {
    if (!shortcut.label?.trim()) return { ok: false, error: 'A name is required.' };
    if (!shortcut.url?.trim()) return { ok: false, error: 'A URL is required.' };

    // A bare domain is the likely input from a remote; make it valid rather
    // than rejecting it.
    let url = shortcut.url.trim();
    if (!/^https?:\/\//i.test(url)) url = `https://${url}`;
    try {
      new URL(url);
    } catch (err) {
      return { ok: false, error: `"${url}" isn't a valid URL.` };
    }

    const config = readConfigRaw();
    const menu = ensureWebMenu(config);

    // Slug from the name for new entries; ids must be unique because
    // launching looks tiles up by id.
    const id = shortcut.id
      || `web-${shortcut.label.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '')}`;

    const existing = menu.tiles.find((t) => t.id === id);
    if (!shortcut.id && existing) {
      return { ok: false, error: `A shortcut named "${shortcut.label}" already exists.` };
    }

    const entry = {
      id,
      label: shortcut.label.trim(),
      subtitle: (shortcut.subtitle || '').trim(),
      type: 'web',
      url,
      color: shortcut.color || '#E8622C',
    };
    if (shortcut.args?.length) entry.args = shortcut.args;

    if (existing) Object.assign(existing, entry);
    else menu.tiles.push(entry);

    writeConfigRaw(config);
    return { ok: true, id };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('delete-web-shortcut', (event, id) => {
  try {
    const config = readConfigRaw();
    const menu = (config.tiles || []).find((t) => t.id === WEB_MENU_ID);
    if (!menu) return { ok: false, error: 'No web shortcuts to remove.' };
    const before = menu.tiles.length;
    menu.tiles = menu.tiles.filter((t) => t.id !== id);
    if (menu.tiles.length === before) return { ok: false, error: `No shortcut with id "${id}".` };
    writeConfigRaw(config);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ===================== Tile images (editable from Settings → Tiles) =====================
// Images only: a tile's label, command and position stay in config.json.
// Picking stores the chosen absolute path in the tile's `image`, the same
// way the wallpaper picker does; resolveTileImages() already understands it.
function flattenTiles(tiles, parentLabel = null) {
  return (tiles || []).flatMap((t) => [
    { id: t.id, label: t.label, parent: parentLabel, image: t.image || null },
    ...(t.type === 'submenu' ? flattenTiles(t.tiles, t.label) : []),
  ]);
}

function findTile(tiles, id) {
  for (const t of tiles || []) {
    if (t.id === id) return t;
    const inner = findTile(t.tiles, id);
    if (inner) return inner;
  }
  return null;
}

ipcMain.handle('get-tiles', () => {
  try {
    return { ok: true, tiles: flattenTiles(readConfigRaw().tiles) };
  } catch (err) {
    return { ok: false, error: err.message, tiles: [] };
  }
});

ipcMain.handle('choose-tile-image', async (event, id) => {
  try {
    const result = await dialog.showOpenDialog(settingsWindow, {
      title: 'Choose an image for this tile',
      filters: [{ name: 'Images', extensions: ['png', 'jpg', 'jpeg', 'webp', 'svg'] }],
      properties: ['openFile'],
    });
    if (result.canceled || !result.filePaths.length) return { ok: false };
    const config = readConfigRaw();
    const tile = findTile(config.tiles, id);
    if (!tile) return { ok: false, error: `No tile with id "${id}".` };
    tile.image = result.filePaths[0];
    writeConfigRaw(config);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('clear-tile-image', (event, id) => {
  try {
    const config = readConfigRaw();
    const tile = findTile(config.tiles, id);
    if (!tile) return { ok: false, error: `No tile with id "${id}".` };
    delete tile.image;
    writeConfigRaw(config);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ===================== Connections pane: Bluetooth (bluetoothctl) =====================
ipcMain.handle('bt-status', async () => {
  try {
    const { stdout } = await execFileAsync('bluetoothctl', ['show'], { timeout: 5000 });
    const enabled = /Powered:\s*yes/.test(stdout);
    return { ok: true, enabled };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('bt-toggle', async (event, enabled) => {
  try {
    await execFileAsync('bluetoothctl', ['power', enabled ? 'on' : 'off'], { timeout: 5000 });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('bt-scan', async () => {
  try {
    // Bounded scan (bluez 5.65+ supports --timeout on scan on).
    await execFileAsync('bluetoothctl', ['--timeout', '6', 'scan', 'on'], { timeout: 9000 });
    const { stdout } = await execFileAsync('bluetoothctl', ['devices'], { timeout: 5000 });
    const devices = stdout.trim().split('\n').filter(Boolean).map((line) => {
      const match = line.match(/Device\s+([0-9A-F:]+)\s+(.*)/i);
      return match ? { mac: match[1], name: match[2] } : null;
    }).filter(Boolean);
    return { ok: true, devices };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// Currently-connected devices, with battery where the device reports it.
// `bluetoothctl devices Connected` gives the list; battery level only comes
// from `info <mac>`, which has to be asked per device — there's no bulk
// form. Peripherals vary in whether they expose it at all, so a missing
// battery is normal rather than an error.
ipcMain.handle('bt-connected', async () => {
  try {
    const { stdout } = await execFileAsync('bluetoothctl', ['devices', 'Connected'], { timeout: 5000 });
    const macs = stdout.trim().split('\n').filter(Boolean).map((line) => {
      const m = line.match(/Device\s+([0-9A-F:]+)\s+(.*)/i);
      return m ? { mac: m[1], name: m[2] } : null;
    }).filter(Boolean);

    const devices = await Promise.all(macs.map(async (dev) => {
      try {
        const { stdout: info } = await execFileAsync('bluetoothctl', ['info', dev.mac], { timeout: 5000 });
        // Reported as: "Battery Percentage: 0x55 (85)" — the decimal in
        // brackets is the useful part.
        const battery = info.match(/Battery Percentage:\s*0x[0-9a-f]+\s*\((\d+)\)/i);
        const alias = info.match(/Alias:\s*(.+)/);
        const icon = info.match(/Icon:\s*(.+)/);
        return {
          ...dev,
          name: (alias?.[1] || dev.name).trim(),
          battery: battery ? Number(battery[1]) : null,
          kind: icon?.[1]?.trim() || null,
        };
      } catch (err) {
        return { ...dev, battery: null, kind: null };
      }
    }));

    return { ok: true, devices };
  } catch (err) {
    // No connected devices makes bluetoothctl exit non-zero on some
    // versions, which isn't a failure worth surfacing as one.
    return { ok: true, devices: [] };
  }
});

ipcMain.handle('bt-disconnect', async (event, mac) => {
  try {
    await execFileAsync('bluetoothctl', ['disconnect', mac], { timeout: 10000 });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('bt-connect', async (event, mac) => {
  try {
    await execFileAsync('bluetoothctl', ['connect', mac], { timeout: 15000 });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// ===================== Spotify =====================
function spotifyConfig() {
  const config = loadConfig();
  return config.spotify || {};
}

// The Web API can only control a Spotify player that already exists — it
// can't create one. So if nothing is running, every play request fails
// with "no device found" until the user manually opens Spotify first.
// This starts the desktop client on their behalf and waits for it to
// register as a Connect device, which is what actually makes playback
// possible from a cold start.
const SPOTIFY_LAUNCH_TIMEOUT_MS = 25000;
const SPOTIFY_POLL_INTERVAL_MS = 1000;

let spotifyLaunchInFlight = null;

async function ensureSpotifyClient(clientId) {
  const devices = await spotify.listDevices(clientId);
  if (devices.length) return;

  // Several tiles can be activated in quick succession; without this,
  // each one would spawn its own Spotify process.
  if (spotifyLaunchInFlight) return spotifyLaunchInFlight;

  spotifyLaunchInFlight = (async () => {
    const command = spotifyConfig().launchCommand || 'spotify';
    await new Promise((resolve, reject) => {
      const child = spawn(command, [], { detached: true, stdio: 'ignore' });
      child.on('error', (err) => {
        reject(new Error(
          err.code === 'ENOENT'
            ? `Couldn't start Spotify: no "${command}" command found. Install the Spotify desktop app, or set spotify.launchCommand in config.json.`
            : `Couldn't start Spotify: ${err.message}`
        ));
      });
      child.unref();
      // spawn() reports ENOENT asynchronously, so give it a tick to fail
      // before treating the launch as successfully started.
      setTimeout(resolve, 100);
    });

    const deadline = Date.now() + SPOTIFY_LAUNCH_TIMEOUT_MS;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, SPOTIFY_POLL_INTERVAL_MS));
      const found = await spotify.listDevices(clientId);
      if (found.length) return;
    }
    throw new Error('Started Spotify but it didn\'t come online in time. Try again in a moment.');
  })();

  try {
    await spotifyLaunchInFlight;
  } finally {
    spotifyLaunchInFlight = null;
  }
}

ipcMain.handle('spotify-is-authed', () => ({ ok: true, authed: spotify.isAuthed() }));

ipcMain.handle('spotify-login', async () => {
  try {
    const { clientId, redirectUri } = spotifyConfig();
    await spotify.login(clientId, redirectUri);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('spotify-logout', () => {
  spotify.logout();
  return { ok: true };
});

ipcMain.handle('spotify-get-home', async () => {
  try {
    const { clientId } = spotifyConfig();
    const [playlists, recentlyPlayed, recentTracks, topArtists, topTracks] = await Promise.all([
      spotify.getPlaylists(clientId),
      spotify.getRecentlyPlayed(clientId).catch(() => []),
      spotify.getRecentTracks(clientId).catch(() => []),
      // user-top-read is guaranteed by isAuthed(), so a failure here is
      // real and surfaces as an error rather than an empty row.
      spotify.getTopArtists(clientId),
      spotify.getTopTracks(clientId),
    ]);

    const madeForYou = spotify.pickMadeForYou(playlists);
    const madeForYouIds = new Set(madeForYou.map((p) => p.id));
    const { pinnedPlaylistIds } = settingsStore.load().spotify;

    return {
      ok: true,
      // Made for You playlists are shown in their own row, so drop them
      // from "Your Playlists" rather than listing everything twice.
      playlists: playlists.filter((p) => !madeForYouIds.has(p.id)),
      madeForYou,
      recentlyPlayed,
      recentTracks,
      topArtists,
      topTracks,
      pinnedPlaylistIds,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('spotify-toggle-pin', (event, playlistId) => {
  const data = settingsStore.load();
  const ids = data.spotify.pinnedPlaylistIds;
  const idx = ids.indexOf(playlistId);
  if (idx === -1) ids.push(playlistId);
  else ids.splice(idx, 1);
  settingsStore.save(data);
  return { ok: true, pinnedPlaylistIds: ids, pinned: idx === -1 };
});

ipcMain.handle('spotify-play', async (event, uri) => {
  try {
    const { clientId } = spotifyConfig();
    await ensureSpotifyClient(clientId);
    const { shuffle } = settingsStore.load().spotify;
    await spotify.playAny(clientId, uri, { shuffle });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('spotify-set-shuffle', async (event, state) => {
  try {
    const { clientId } = spotifyConfig();
    const data = settingsStore.load();
    data.spotify.shuffle = !!state;
    settingsStore.save(data);
    // Apply immediately if something is already playing; if nothing is,
    // the saved preference gets used on the next play.
    await spotify.setShuffle(clientId, !!state).catch(() => {});
    return { ok: true, shuffle: !!state };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('spotify-set-volume', async (event, percent) => {
  try {
    const { clientId } = spotifyConfig();
    await spotify.setVolume(clientId, percent);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('spotify-queue', async (event, uri) => {
  try {
    const { clientId } = spotifyConfig();
    await ensureSpotifyClient(clientId);
    await spotify.queueUri(clientId, uri);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('spotify-get-queue', async () => {
  try {
    const { clientId } = spotifyConfig();
    return { ok: true, queue: await spotify.getQueue(clientId) };
  } catch (err) {
    return { ok: false, error: err.message, queue: [] };
  }
});

ipcMain.handle('spotify-search', async (event, query) => {
  try {
    const { clientId } = spotifyConfig();
    const results = await spotify.search(clientId, query);
    return { ok: true, ...results };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('spotify-get-state', async () => {
  try {
    const { clientId } = spotifyConfig();
    const state = await spotify.getState(clientId);
    return { ok: true, ...state };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('spotify-toggle', async () => {
  try {
    const { clientId } = spotifyConfig();
    await ensureSpotifyClient(clientId);
    await spotify.togglePlayback(clientId);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('spotify-next', async () => {
  try {
    const { clientId } = spotifyConfig();
    await spotify.nextTrack(clientId);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('spotify-previous', async () => {
  try {
    const { clientId } = spotifyConfig();
    await spotify.previousTrack(clientId);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// --- IPC: config ---
ipcMain.handle('get-config', () => loadConfig());

// --- IPC: launch an app by tile id ---
// Tiles can be nested inside submenus, so a flat find() over the top level
// would miss anything grouped — launching an app from inside a submenu
// failed with "Unknown tile" before this.
function findTileById(tiles, id) {
  for (const tile of tiles || []) {
    if (tile.id === id) return tile;
    const nested = findTileById(tile.tiles, id);
    if (nested) return nested;
  }
  return null;
}

// A "web" tile is a browser shortcut: it opens a single site in the
// browser's app mode, which gives a chromeless window with no tabs or
// address bar — so it behaves like a dedicated app rather than a browser
// with a page in it. Flags come from config.web so they're set once
// rather than repeated on every tile.
// ---------- Resolving which packaging is actually installed ----------
// A tile can list several ways the same app might be installed — snap,
// apt, Flatpak — and the launcher picks whichever is genuinely present.
//
// Deliberately resolution-by-detection, not try-then-fail-over. Running a
// candidate and falling back when it errors would hide a wrong config
// (you'd never learn) and would also treat a genuine crash on first launch
// as "not installed" and silently run something else. Checking what exists
// is deterministic, and the choice is logged so it's inspectable.
const commandAvailability = new Map();

function candidateInstalled(candidate) {
  const key = `${candidate.command} ${(candidate.args || []).join(' ')}`;
  if (commandAvailability.has(key)) return commandAvailability.get(key);

  let installed = false;
  try {
    if (candidate.command === 'flatpak') {
      // args look like ["run", "com.example.App"]
      const appId = (candidate.args || []).find((a) => a.includes('.'));
      execFileSync('flatpak', ['info', appId], { stdio: 'ignore', timeout: 5000 });
      installed = true;
    } else if (candidate.command === 'snap') {
      const snapName = (candidate.args || [])[1];
      execFileSync('snap', ['list', snapName], { stdio: 'ignore', timeout: 5000 });
      installed = true;
    } else {
      execFileSync('which', [candidate.command], { stdio: 'ignore', timeout: 5000 });
      installed = true;
    }
  } catch (err) {
    installed = false;
  }

  commandAvailability.set(key, installed);
  return installed;
}

// Returns the candidate to run, plus every option considered, so a failure
// can say what was looked for rather than just naming one missing command.
function resolveTileCommand(tile) {
  const candidates = Array.isArray(tile.commands) && tile.commands.length
    ? tile.commands
    : [{ command: tile.command, args: tile.args || [] }];

  const usable = candidates.filter((c) => c && c.command);
  const chosen = usable.find(candidateInstalled) || null;
  return { chosen, candidates: usable };
}

function buildWebLaunch(tile, config) {
  const web = config.web || {};
  const command = web.command || 'brave';
  const args = [
    `--app=${tile.url}`,
    ...(web.args || []),
    ...(tile.args || []),
  ];
  return { command, args };
}

ipcMain.handle('launch-tile', (event, tileId) => {
  const config = loadConfig();
  const tile = findTileById(config.tiles, tileId);
  if (!tile) return { ok: false, error: 'Unknown tile: ' + tileId };

  try {
    // Optional pre-launch shell step (e.g. starting a waydroid session,
    // or a gamepad-to-mouse mapper before opening a browser tile).
    if (tile.prelaunch) {
      spawn('bash', ['-c', tile.prelaunch], { detached: true, stdio: 'ignore' }).unref();
    }

    let launch;
    if (tile.type === 'web') {
      launch = buildWebLaunch(tile, config);
    } else {
      const { chosen, candidates } = resolveTileCommand(tile);
      if (!candidates.length) {
        return { ok: false, error: `Tile "${tileId}" has no command or url` };
      }
      if (!chosen) {
        const tried = candidates.map((c) => [c.command, ...(c.args || [])].join(' ')).join('  |  ');
        logError('launch-tile', `Nothing installed for "${tileId}". Tried: ${tried}`);
        return { ok: false, error: `${tile.label || tileId} isn't installed. Tried: ${tried}` };
      }
      if (candidates.length > 1) {
        logError('launch-tile', `${tileId}: using "${[chosen.command, ...(chosen.args || [])].join(' ')}"`);
      }
      launch = { command: chosen.command, args: chosen.args || [] };
    }

    const child = spawn(launch.command, launch.args, {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    child.on('error', (err) => {
      logError('launch-tile', `Failed to launch ${launch.command}: ${err.message}`);
    });
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// --- IPC: list Android apps installed inside Waydroid ---
function parseWaydroidApps(output) {
  const apps = [];
  const blocks = output.split(/\n\s*\n/);
  for (const block of blocks) {
    const nameMatch = block.match(/Name:\s*(.+)/);
    const pkgMatch = block.match(/packageName:\s*(.+)/);
    if (nameMatch && pkgMatch) {
      apps.push({ name: nameMatch[1].trim(), packageName: pkgMatch[1].trim() });
    }
  }
  return apps;
}

ipcMain.handle('list-waydroid-apps', async () => {
  try {
    const { stdout } = await execFileAsync('waydroid', ['app', 'list'], { timeout: 8000 });
    const apps = parseWaydroidApps(stdout);
    return { ok: true, apps };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// --- IPC: launch a specific Android app inside Waydroid by package name ---
// --- Browsing the filesystem for an APK ---
// The native file dialog is mouse-and-keyboard only, which is no use from
// a couch, so the renderer draws its own tile-grid browser and this just
// supplies directory listings. Nothing here takes a shell string — the
// path is used directly and commands run via execFile with an argument
// array, so a filename can't turn into a command.
ipcMain.handle('list-directory', (event, { dirPath, showAll = false } = {}) => {
  try {
    const target = path.resolve(dirPath || os.homedir());
    const entries = fs.readdirSync(target, { withFileTypes: true });

    const folders = entries
      .filter((e) => e.isDirectory() && !e.name.startsWith('.'))
      .map((e) => ({ name: e.name, path: path.join(target, e.name) }))
      .sort((a, b) => a.name.localeCompare(b.name));

    const files = entries
      .filter((e) => {
        if (!e.isFile() || e.name.startsWith('.')) return false;
        // APK-only is the default; showAll opens it up to everything else.
        return showAll || path.extname(e.name).toLowerCase() === '.apk';
      })
      .map((e) => ({
        name: e.name,
        path: path.join(target, e.name),
        isApk: path.extname(e.name).toLowerCase() === '.apk',
      }))
      .sort((a, b) => a.name.localeCompare(b.name));

    return {
      ok: true,
      path: target,
      parent: path.dirname(target) === target ? null : path.dirname(target),
      folders,
      files,
    };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

ipcMain.handle('get-common-paths', () => ({
  ok: true,
  home: os.homedir(),
  downloads: path.join(os.homedir(), 'Downloads'),
}));

ipcMain.handle('install-apk', async (event, apkPath) => {
  try {
    // No timeout: installs of a large APK legitimately take a while, and
    // killing one part-way is worse than waiting.
    const { stdout, stderr } = await execFileAsync('waydroid', ['app', 'install', apkPath]);
    return { ok: true, output: (stdout || stderr || '').trim() };
  } catch (err) {
    logError('install-apk', `${apkPath}: ${err.stderr?.trim() || err.message}`);
    return { ok: false, error: err.stderr?.trim() || err.message };
  }
});

ipcMain.handle('launch-waydroid-app', (event, packageName) => {
  try {
    const child = spawn('waydroid', ['app', 'launch', packageName], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err.message };
  }
});

// --- IPC: power actions ---
ipcMain.handle('power-action', async (event, action) => {
  try {
    if (action === 'exit') {
      app.quit();
      return { ok: true };
    }
    if (action === 'settings') {
      createSettingsWindow();
      return { ok: true };
    }
    // systemctl, not loginctl. loginctl only gained poweroff/reboot verbs
    // in systemd v250 and doesn't have them in every build — which failed
    // here with "Unknown command verb 'poweroff'". systemctl has supported
    // both for as long as systemd has existed.
    if (action === 'shutdown') {
      await execFileAsync('systemctl', ['poweroff']);
      return { ok: true };
    }
    if (action === 'restart') {
      await execFileAsync('systemctl', ['reboot']);
      return { ok: true };
    }
    return { ok: false, error: 'Unknown power action: ' + action };
  } catch (err) {
    const detail = err.stderr?.trim() || err.message;
    // Polkit refuses these on a session it doesn't consider "active",
    // which is common with kiosk/autologin setups. The raw message is
    // unhelpful, so say what it actually means. See §7.7.
    if (/interactive authentication required|not authorized|access denied/i.test(detail)) {
      return {
        ok: false,
        error: 'The system refused the request (polkit). See Troubleshooting §7.7 — '
             + 'you need a polkit rule, or a passwordless sudo entry for systemctl.',
      };
    }
    return { ok: false, error: detail };
  }
});
