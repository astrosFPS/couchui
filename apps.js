// ===================== Installed application discovery =====================
// Finds what's installed by reading XDG desktop entries, so apps installed
// later — from the App Centre, apt, a snap, a Flatpak — appear without
// anyone editing config.json.
//
// No network, no package-manager queries: desktop entries are the common
// denominator every packaging format writes, which is why the same scan
// covers apt, snap and Flatpak at once.

const fs = require('fs');
const path = require('path');
const os = require('os');

// Every standard location, plus the export dirs snap and Flatpak use.
function applicationDirs() {
  const home = os.homedir();
  const dataDirs = (process.env.XDG_DATA_DIRS || '/usr/local/share:/usr/share')
    .split(':')
    .filter(Boolean)
    .map((d) => path.join(d, 'applications'));

  return [
    path.join(process.env.XDG_DATA_HOME || path.join(home, '.local', 'share'), 'applications'),
    ...dataDirs,
    '/var/lib/snapd/desktop/applications',
    '/var/lib/flatpak/exports/share/applications',
    path.join(home, '.local', 'share', 'flatpak', 'exports', 'share', 'applications'),
  ];
}

function iconSearchDirs() {
  const home = os.homedir();
  const themes = ['hicolor', 'Adwaita', 'breeze', 'Papirus', 'gnome'];
  // Largest first: a tile is big, so a small icon would be visibly soft.
  const sizes = ['scalable', '512x512', '256x256', '128x128', '96x96', '64x64', '48x48'];
  const roots = [
    path.join(home, '.local', 'share', 'icons'),
    '/usr/share/icons',
    '/var/lib/flatpak/exports/share/icons',
    path.join(home, '.local', 'share', 'flatpak', 'exports', 'share', 'icons'),
  ];

  const dirs = [];
  for (const root of roots) {
    for (const theme of themes) {
      for (const size of sizes) {
        dirs.push(path.join(root, theme, size, 'apps'));
      }
    }
  }
  // Legacy flat locations, still used by plenty of packages.
  dirs.push('/usr/share/pixmaps', path.join(home, '.local', 'share', 'pixmaps'));
  return dirs;
}

const ICON_EXTENSIONS = ['.png', '.svg', '.xpm'];
let iconDirCache = null;

function resolveIcon(iconName) {
  if (!iconName) return null;
  // An absolute path is allowed by the spec and needs no searching.
  if (path.isAbsolute(iconName)) {
    return fs.existsSync(iconName) ? iconName : null;
  }

  if (!iconDirCache) {
    iconDirCache = iconSearchDirs().filter((d) => {
      try { return fs.statSync(d).isDirectory(); } catch (err) { return false; }
    });
  }

  // Some entries name the file with its extension already.
  const base = ICON_EXTENSIONS.includes(path.extname(iconName))
    ? iconName.slice(0, -path.extname(iconName).length)
    : iconName;

  for (const dir of iconDirCache) {
    for (const ext of ICON_EXTENSIONS) {
      const candidate = path.join(dir, base + ext);
      if (fs.existsSync(candidate)) return candidate;
    }
  }
  return null;
}

// Desktop entries are INI-like; only the [Desktop Entry] group matters.
function parseDesktopEntry(contents) {
  const entry = {};
  let inMainGroup = false;

  for (const raw of contents.split('\n')) {
    const line = raw.trim();
    if (line.startsWith('[')) {
      inMainGroup = line === '[Desktop Entry]';
      continue;
    }
    if (!inMainGroup || !line || line.startsWith('#')) continue;

    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    const value = line.slice(eq + 1).trim();
    // Ignore localised keys (Name[de]) — the unlocalised one is the default
    // and picking between locales isn't worth the complexity here.
    if (!key.includes('[')) entry[key] = value;
  }
  return entry;
}

// Exec= carries field codes the spec says to substitute; with nothing to
// substitute they must be removed, or they end up as literal arguments.
function cleanExec(exec) {
  if (!exec) return null;
  const cleaned = exec.replace(/%[fFuUdDnNickvm]/g, '').trim();
  if (!cleaned) return null;

  // Split respecting quotes, which may start part-way through an argument
  // (--title="My Show"). Inside quotes the spec escapes " ` $ and \.
  const parts = cleaned.match(/(?:"(?:\\.|[^"\\])*"|[^\s"])+/g) || [];
  const args = parts.map((part) => part.replace(/"((?:\\.|[^"\\])*)"/g,
    (match, quoted) => quoted.replace(/\\(["`$\\])/g, '$1')));
  const command = args.shift();
  return command ? { command, args } : null;
}

function isGame(entry) {
  return (entry.Categories || '').split(';').some((c) => c.trim() === 'Game');
}

function scanApplications() {
  const found = [];
  const seen = new Set();   // desktop file names; earlier dirs win, even to hide

  for (const dir of applicationDirs()) {
    let files;
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith('.desktop'));
    } catch (err) {
      continue; // directory absent is normal, not an error
    }

    for (const file of files) {
      if (seen.has(file)) continue; // user overrides system, per XDG precedence

      let entry;
      try {
        entry = parseDesktopEntry(fs.readFileSync(path.join(dir, file), 'utf-8'));
      } catch (err) {
        continue;
      }
      seen.add(file);

      // Hidden and NoDisplay entries are deliberately not user-facing, and
      // terminal apps have nothing useful to show on a TV.
      if (entry.Type !== 'Application') continue;
      if (entry.NoDisplay === 'true' || entry.Hidden === 'true') continue;
      if (entry.Terminal === 'true') continue;
      if (!entry.Name) continue;

      const launch = cleanExec(entry.Exec);
      if (!launch) continue;

      found.push({
        id: file.replace(/\.desktop$/, ''),
        name: entry.Name,
        comment: entry.Comment || '',
        command: launch.command,
        args: launch.args,
        icon: resolveIcon(entry.Icon),
        isGame: isGame(entry),
      });
    }
  }

  return found.sort((a, b) => a.name.localeCompare(b.name));
}

module.exports = { scanApplications, parseDesktopEntry, cleanExec, resolveIcon };
