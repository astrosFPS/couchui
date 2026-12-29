// ===================== Controller support for Settings =====================
// The Settings window was mouse-and-keyboard only, which made half the app
// undrivable from a couch. This adds two things:
//
//   1. A focus model over the existing controls — no per-pane layout code,
//      so panes added later work without touching this file.
//   2. An on-screen keyboard for text inputs, since a controller otherwise
//      can't fill in a Wi-Fi password or a city name.
//
// Deliberately standalone: it reads the DOM rather than being wired into
// each pane's logic, so the two stay independent.

// ---------- On-screen keyboard ----------
const OSK_ROWS = [
  '1234567890'.split(''),
  'qwertyuiop'.split(''),
  'asdfghjkl'.split(''),
  'zxcvbnm'.split(''),
];

let oskEl = null;
let oskResolve = null;
let oskValue = '';
let oskShift = false;
let oskRow = 0;
let oskCol = 0;
let oskKeyGrid = [];

function buildOsk() {
  oskEl = document.createElement('div');
  oskEl.className = 'osk';
  oskEl.innerHTML = `
    <div class="osk-panel">
      <div class="osk-label" id="osk-label"></div>
      <div class="osk-preview" id="osk-preview"></div>
      <div class="osk-keys" id="osk-keys"></div>
      <div class="osk-hint">D-Pad move · A select · B cancel · Y backspace · Start accept</div>
    </div>`;
  document.body.appendChild(oskEl);
}

function renderOskKeys() {
  const keys = document.getElementById('osk-keys');
  keys.innerHTML = '';
  oskKeyGrid = [];

  OSK_ROWS.forEach((row) => {
    const rowEl = document.createElement('div');
    rowEl.className = 'osk-row';
    const rowKeys = [];
    row.forEach((ch) => {
      const el = document.createElement('div');
      el.className = 'osk-key';
      el.textContent = oskShift ? ch.toUpperCase() : ch;
      el.addEventListener('click', () => { oskType(ch); });
      rowEl.appendChild(el);
      rowKeys.push({ el, action: () => oskType(ch) });
    });
    keys.appendChild(rowEl);
    oskKeyGrid.push(rowKeys);
  });

  // Actions get their own row so they're reachable by the same up/down.
  const actionRow = document.createElement('div');
  actionRow.className = 'osk-row';
  const actions = [
    { label: oskShift ? 'ABC' : 'abc', run: () => { oskShift = !oskShift; renderOskKeys(); applyOskFocus(); } },
    { label: 'Space', run: () => oskType(' ') },
    { label: '⌫', run: () => oskBackspace() },
    { label: '.', run: () => oskType('.') },
    { label: '@', run: () => oskType('@') },
    { label: '-', run: () => oskType('-') },
    { label: 'Cancel', run: () => closeOsk(null) },
    { label: 'Done', run: () => closeOsk(oskValue) },
  ];
  const rowKeys = [];
  actions.forEach((a) => {
    const el = document.createElement('div');
    el.className = 'osk-key osk-key--wide';
    el.textContent = a.label;
    el.addEventListener('click', a.run);
    actionRow.appendChild(el);
    rowKeys.push({ el, action: a.run });
  });
  keys.appendChild(actionRow);
  oskKeyGrid.push(rowKeys);
}

function applyOskFocus() {
  oskKeyGrid.flat().forEach((k) => k.el.classList.remove('focused'));
  oskRow = Math.max(0, Math.min(oskKeyGrid.length - 1, oskRow));
  oskCol = Math.max(0, Math.min(oskKeyGrid[oskRow].length - 1, oskCol));
  oskKeyGrid[oskRow][oskCol].el.classList.add('focused');
}

function oskType(ch) {
  oskValue += oskShift ? ch.toUpperCase() : ch;
  updateOskPreview();
}

function oskBackspace() {
  oskValue = oskValue.slice(0, -1);
  updateOskPreview();
}

function updateOskPreview() {
  document.getElementById('osk-preview').textContent = oskValue || ' ';
}

function closeOsk(result) {
  oskEl.classList.remove('open');
  const resolve = oskResolve;
  oskResolve = null;
  if (resolve) resolve(result);
}

// Returns the typed string, or null if cancelled.
function openOsk(label, initial = '') {
  if (!oskEl) buildOsk();
  oskValue = initial;
  oskShift = false;
  oskRow = 1;
  oskCol = 0;
  document.getElementById('osk-label').textContent = label;
  updateOskPreview();
  renderOskKeys();
  applyOskFocus();
  oskEl.classList.add('open');
  return new Promise((resolve) => { oskResolve = resolve; });
}

const oskIsOpen = () => !!oskResolve;

// ---------- Focus model ----------
// Two zones: the sidebar and the active pane. Up/Down moves within a zone,
// Right enters the pane, Left returns to the sidebar — except on a slider
// or dropdown, where Left/Right adjust the value instead, which is what
// those controls are for.
let zone = 'sidebar';
let focusIndex = 0;

function visible(el) {
  return !!(el.offsetWidth || el.offsetHeight || el.getClientRects().length);
}

function sidebarItems() {
  return Array.from(document.querySelectorAll('.nav-item')).filter(visible);
}

function paneItems() {
  const pane = document.querySelector('.pane.active');
  if (!pane) return [];
  return Array.from(pane.querySelectorAll('button, input, select')).filter(visible);
}

function currentItems() {
  return zone === 'sidebar' ? sidebarItems() : paneItems();
}

function applyFocus() {
  document.querySelectorAll('.cw-focus').forEach((el) => el.classList.remove('cw-focus'));
  const items = currentItems();
  if (!items.length) return;
  focusIndex = Math.max(0, Math.min(items.length - 1, focusIndex));
  const el = items[focusIndex];
  el.classList.add('cw-focus');
  el.scrollIntoView({ block: 'nearest' });
}

function moveFocus(delta) {
  const items = currentItems();
  if (!items.length) return;
  focusIndex = Math.max(0, Math.min(items.length - 1, focusIndex + delta));
  applyFocus();
}

function enterPane() {
  if (!paneItems().length) return;
  zone = 'pane';
  focusIndex = 0;
  applyFocus();
}

function backToSidebar() {
  zone = 'sidebar';
  const panes = Array.from(document.querySelectorAll('.pane'));
  const activeIdx = panes.findIndex((p) => p.classList.contains('active'));
  focusIndex = Math.max(0, activeIdx);
  applyFocus();
}

function focusedEl() {
  const items = currentItems();
  return items[focusIndex] || null;
}

// A slider or dropdown owns Left/Right; anything else uses them to move
// between the sidebar and the pane.
function adjustHorizontal(dir) {
  const el = focusedEl();
  if (el && el.tagName === 'INPUT' && el.type === 'range') {
    const step = Number(el.step) || 1;
    el.value = String(Number(el.value) + dir * step);
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }
  if (el && el.tagName === 'SELECT') {
    const next = el.selectedIndex + dir;
    if (next >= 0 && next < el.options.length) {
      el.selectedIndex = next;
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    return true;
  }
  return false;
}

async function activate() {
  const el = focusedEl();
  if (!el) return;

  if (zone === 'sidebar') {
    el.click();
    enterPane();
    return;
  }

  if (el.tagName === 'INPUT' && (el.type === 'text' || el.type === 'password')) {
    const label = el.placeholder || 'Enter text';
    const result = await openOsk(label, el.value);
    if (result !== null) {
      el.value = result;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    }
    applyFocus();
    return;
  }

  if (el.tagName === 'INPUT' && el.type === 'checkbox') {
    el.checked = !el.checked;
    el.dispatchEvent(new Event('change', { bubbles: true }));
    return;
  }

  el.click();
}

// ---------- Input ----------
document.addEventListener('keydown', (e) => {
  if (oskIsOpen()) {
    switch (e.key) {
      case 'ArrowUp': oskRow--; applyOskFocus(); return;
      case 'ArrowDown': oskRow++; applyOskFocus(); return;
      case 'ArrowLeft': oskCol--; applyOskFocus(); return;
      case 'ArrowRight': oskCol++; applyOskFocus(); return;
      case 'Enter': oskKeyGrid[oskRow][oskCol].action(); return;
      case 'Backspace': oskBackspace(); return;
      case 'Escape': closeOsk(null); return;
      default:
        if (e.key.length === 1) { oskValue += e.key; updateOskPreview(); }
        return;
    }
  }

  switch (e.key) {
    case 'ArrowUp': moveFocus(-1); break;
    case 'ArrowDown': moveFocus(1); break;
    case 'ArrowLeft': if (!adjustHorizontal(-1)) backToSidebar(); break;
    case 'ArrowRight': if (!adjustHorizontal(1)) enterPane(); break;
    case 'Enter': activate(); break;
  }
});

// ---------- Gamepad ----------
const REPEAT_MS = 200;
const AXIS_THRESHOLD = 0.5;
let lastMove = 0;
let lastButtons = {};

function pollPad() {
  const pad = (navigator.getGamepads ? navigator.getGamepads() : [])[0];
  if (!pad || !document.hasFocus()) {
    // Keep tracking what is held so a button still down when focus returns
    // isn't read as a fresh press.
    lastButtons = pad ? pad.buttons.map((b) => b.pressed) : [];
    requestAnimationFrame(pollPad);
    return;
  }

  const now = Date.now();
  const up = pad.buttons[12]?.pressed || (pad.axes[1] || 0) < -AXIS_THRESHOLD;
  const down = pad.buttons[13]?.pressed || (pad.axes[1] || 0) > AXIS_THRESHOLD;
  const left = pad.buttons[14]?.pressed || (pad.axes[0] || 0) < -AXIS_THRESHOLD;
  const right = pad.buttons[15]?.pressed || (pad.axes[0] || 0) > AXIS_THRESHOLD;

  if (now - lastMove > REPEAT_MS) {
    if (oskIsOpen()) {
      if (up) { oskRow--; applyOskFocus(); lastMove = now; }
      else if (down) { oskRow++; applyOskFocus(); lastMove = now; }
      else if (left) { oskCol--; applyOskFocus(); lastMove = now; }
      else if (right) { oskCol++; applyOskFocus(); lastMove = now; }
    } else {
      if (up) { moveFocus(-1); lastMove = now; }
      else if (down) { moveFocus(1); lastMove = now; }
      else if (left) { if (!adjustHorizontal(-1)) backToSidebar(); lastMove = now; }
      else if (right) { if (!adjustHorizontal(1)) enterPane(); lastMove = now; }
    }
  }

  const a = pad.buttons[0]?.pressed;
  const b = pad.buttons[1]?.pressed;
  const y = pad.buttons[3]?.pressed;
  const start = pad.buttons[9]?.pressed;

  if (a && !lastButtons[0]) {
    if (oskIsOpen()) oskKeyGrid[oskRow][oskCol].action();
    else activate();
  }
  if (b && !lastButtons[1]) {
    // Back out one layer at a time, and only close Settings from the
    // sidebar — otherwise B in a pane would exit the whole window.
    if (oskIsOpen()) closeOsk(null);
    else if (zone === 'pane') backToSidebar();
    else window.close();
  }
  if (y && !lastButtons[3] && oskIsOpen()) oskBackspace();
  if (start && !lastButtons[9] && oskIsOpen()) closeOsk(oskValue);

  lastButtons[0] = a; lastButtons[1] = b; lastButtons[3] = y; lastButtons[9] = start;
  requestAnimationFrame(pollPad);
}

// Re-apply focus when the pane changes, since its controls are replaced.
const paneObserver = new MutationObserver(() => {
  if (zone !== 'pane') return;
  if (currentItems().length) applyFocus();
  else backToSidebar();
});
document.querySelectorAll('.pane').forEach((p) => {
  paneObserver.observe(p, { childList: true, subtree: true });
});

applyFocus();
requestAnimationFrame(pollPad);
