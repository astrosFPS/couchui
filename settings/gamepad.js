// Controller navigation for the Settings window.
// D-pad / left stick: up and down move, left goes to the sidebar, right goes
// into the pane (on a dropdown or slider, left and right change the value).
// A selects. B goes back to the sidebar, then closes the window.
// Text fields, the colour picker and the file dialogs need a mouse or
// keyboard, so they are not part of the controller's focus order.
const PAD_SELECTOR = [
  '.pane.active .switch',
  '.pane.active select',
  '.pane.active input[type="range"]',
  '.pane.active input[type="number"]',
  '.pane.active button:not(#choose-image-btn):not(#add-slideshow-images-btn):not(#upload-font-btn)',
].join(', ');
const PAD_REPEAT_MS = 220;
let padHeld = [];
let padMovedAt = 0;

function sidebarItem() {
  return document.querySelector('.nav-item.active');
}

function focusPad(el) {
  el.tabIndex = 0;
  el.focus({ focusVisible: true });
  el.scrollIntoView({ block: 'nearest' });
}

function paneTargets() {
  return Array.from(document.querySelectorAll(PAD_SELECTOR))
    .filter((el) => !el.disabled && el.getClientRects().length && !el.querySelector('input:disabled'));
}

function movePadFocus(delta) {
  const current = document.activeElement;
  const list = current.classList.contains('nav-item') ? navItems : paneTargets();
  const index = list.indexOf(current);
  // Focus is lost when a list re-renders; start again from the sidebar.
  if (index === -1) return focusPad(sidebarItem());
  const next = list[Math.max(0, Math.min(list.length - 1, index + delta))];
  focusPad(next);
  if (next.classList.contains('nav-item')) next.click();
}

function adjustOrSwitchColumn(delta) {
  const el = document.activeElement;
  if (el.matches('select')) {
    el.selectedIndex = Math.max(0, Math.min(el.options.length - 1, el.selectedIndex + delta));
  } else if (el.matches('input[type="range"], input[type="number"]')) {
    if (delta > 0) el.stepUp(); else el.stepDown();
    el.dispatchEvent(new Event('input'));
  } else {
    const target = delta > 0 ? paneTargets()[0] : sidebarItem();
    if (target) focusPad(target);
    return;
  }
  el.dispatchEvent(new Event('change'));
}

function pollPad() {
  requestAnimationFrame(pollPad);
  const pad = navigator.getGamepads()[0];
  if (!pad) return;
  const held = pad.buttons.map((b) => b.pressed);
  const wasHeld = padHeld;
  padHeld = held;
  if (!document.hasFocus()) return;

  // wasHeld is empty on the first frame, when the A press that opened this
  // window may still be down.
  const pressed = (i) => held[i] && wasHeld[i] === false;
  if (pressed(0) && document.activeElement !== document.body) document.activeElement.click();
  if (pressed(1)) {
    if (document.activeElement.classList.contains('nav-item')) window.close();
    else focusPad(sidebarItem());
  }

  const x = pad.axes[0] || 0;
  const y = pad.axes[1] || 0;
  const dy = (held[13] || y > 0.5) - (held[12] || y < -0.5);
  const dx = (held[15] || x > 0.5) - (held[14] || x < -0.5);
  if ((!dx && !dy) || Date.now() - padMovedAt < PAD_REPEAT_MS) return;
  padMovedAt = Date.now();
  if (document.activeElement === document.body) focusPad(sidebarItem());
  else if (dy) movePadFocus(dy);
  else adjustOrSwitchColumn(dx);
}
requestAnimationFrame(pollPad);
