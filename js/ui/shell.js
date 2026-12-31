// App shell state: .app[data-screen] / [data-zen] / [data-playing] /
// [data-console-open], nav active state (Library | Catalog), the Import
// dropdown, collapsible filter drawers, the Player mixer popover / Studio DAW
// console and the Settings sheet tablist.
//
// DOM-only and stateless beyond the attributes it writes; js/main.js owns the
// app logic and passes callbacks in. Every lookup is null-safe so a missing
// optional element never throws at startup.

const byId = (id) => document.getElementById(id);
const app = () => document.querySelector('.app');

export const SCREENS = ['library', 'catalog', 'player'];
export const NAV_DESTINATIONS = ['library', 'catalog'];

// ---- screens & nav -------------------------------------------------------

let navHandler = null;

export function initNav(onNavigate) {
  navHandler = onNavigate;
  for (const item of document.querySelectorAll('.app-nav [data-nav]')) {
    item.addEventListener('click', (e) => {
      e.preventDefault();
      if (item.getAttribute('aria-disabled') === 'true') return;
      navHandler?.(item.dataset.nav);
    });
  }
}

export function setScreen(name) {
  const a = app();
  if (!a) return;
  a.dataset.screen = name;
  if (name !== 'player') {
    setZen(false);
    delete a.dataset.playing;
  }
  // The nav is hidden on the full-bleed player; Library/Catalog are the only
  // top-level destinations.
  for (const item of document.querySelectorAll('.app-nav [data-nav]')) {
    if (item.dataset.nav === name) item.setAttribute('aria-current', 'page');
    else item.removeAttribute('aria-current');
  }
  closeTransient();
}

export function currentScreen() {
  const s = app()?.dataset.screen;
  return SCREENS.includes(s) ? s : 'library';
}

// Back-compat no-op: Stage is no longer a nav destination (the player is a
// full-bleed screen reached by opening a chart).
export function setStageAvailable() {}

export function setPlaying(on) {
  const a = app();
  if (!a) return;
  if (on) a.dataset.playing = '';
  else delete a.dataset.playing;
}

// ---- Zen / Stage Focus ---------------------------------------------------

let chromeTimer = 0;

export function isZen() {
  return !!app()?.hasAttribute('data-zen');
}

export function setZen(on) {
  const a = app();
  if (!a) return;
  if (on) a.dataset.zen = '';
  else {
    delete a.dataset.zen;
    delete a.dataset.chrome;
  }
  clearTimeout(chromeTimer);
  const btn = byId('btn-zen');
  if (btn) {
    btn.setAttribute('aria-pressed', String(!!on));
    btn.title = on ? 'Exit Stage Focus (Esc)' : 'Stage Focus: hide everything but the stage';
  }
  closeTransient();
}

function revealChrome() {
  const a = app();
  if (!a || !a.hasAttribute('data-zen')) return;
  a.dataset.chrome = '';
  clearTimeout(chromeTimer);
  chromeTimer = setTimeout(() => { delete a.dataset.chrome; }, 2600);
}

export function initZen() {
  byId('btn-zen')?.addEventListener('click', () => setZen(!isZen()));
  byId('zen-exit')?.addEventListener('click', () => setZen(false));
  const screen = byId('screen-player');
  screen?.addEventListener('pointermove', (e) => { if (e.pointerType === 'mouse') revealChrome(); });
  screen?.addEventListener('pointerdown', revealChrome);
}

// ---- popovers: Import menu, Mixer ---------------------------------------

const popovers = new Map(); // id -> trigger button

function setPopover(id, open) {
  const pop = byId(id);
  const trigger = popovers.get(id);
  if (!pop) return;
  if (open) {
    for (const other of popovers.keys()) if (other !== id) setPopover(other, false);
    pop.dataset.open = '';
    pop.hidden = false;
  } else {
    delete pop.dataset.open;
    // The Studio console keeps the mixer visible while docked.
    pop.hidden = id === 'mixer-popover' ? !mixerDocked() : true;
  }
  trigger?.setAttribute('aria-expanded', String(!!open));
}

export function isPopoverOpen(id) {
  return !!byId(id)?.hasAttribute('data-open');
}

export function togglePopover(id, force) {
  setPopover(id, force ?? !isPopoverOpen(id));
}

function registerPopover(triggerId, popId) {
  const trigger = byId(triggerId);
  const pop = byId(popId);
  if (!trigger || !pop) return;
  popovers.set(popId, trigger);
  trigger.setAttribute('aria-haspopup', pop.getAttribute('role') === 'menu' ? 'menu' : 'dialog');
  trigger.setAttribute('aria-controls', popId);
  trigger.setAttribute('aria-expanded', 'false');
  trigger.addEventListener('click', (e) => {
    e.stopPropagation();
    togglePopover(popId);
    if (isPopoverOpen(popId) && pop.getAttribute('role') === 'menu') pop.querySelector('[role="menuitem"]')?.focus();
  });
  // Menu items close the menu after acting.
  if (pop.getAttribute('role') === 'menu') {
    pop.addEventListener('click', (e) => { if (e.target.closest('[role="menuitem"]')) setPopover(popId, false); });
    pop.addEventListener('keydown', (e) => {
      const items = [...pop.querySelectorAll('[role="menuitem"]')];
      const i = items.indexOf(document.activeElement);
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        const n = items.length;
        items[(i + (e.key === 'ArrowDown' ? 1 : -1) + n) % n]?.focus();
      }
    });
  }
}

// Close the Import menu / Mixer / song options. Returns true when something was open (so
// Escape stops there).
export function closeTransient() {
  let closed = false;
  for (const id of popovers.keys()) {
    if (isPopoverOpen(id)) {
      setPopover(id, false);
      closed = true;
    }
  }
  return closed;
}

export function initPopovers() {
  registerPopover('btn-import', 'import-menu');
  registerPopover('btn-mixer', 'mixer-popover');
  registerPopover('btn-song-options', 'song-options-panel');
  byId('mixer-close')?.addEventListener('click', () => setPopover('mixer-popover', false));
  document.addEventListener('pointerdown', (e) => {
    for (const [id, trigger] of popovers) {
      const pop = byId(id);
      if (!isPopoverOpen(id) || pop.contains(e.target) || trigger.contains(e.target)) continue;
      // The console toggle doubles as a mixer trigger outside the docked layout.
      if (id === 'mixer-popover' && e.target.closest?.('#btn-console-toggle')) continue;
      if (id === 'song-options-panel' && e.target.closest?.('[data-opens-song-options]')) continue;
      setPopover(id, false);
    }
  });
}

// ---- Studio DAW console (docked mixer/inspector on the player) -----------
//
// .app[data-console-open] docks the console beside the stage in `studio` on
// wide viewports (CSS owns the layout). Elsewhere the mixer stays a popover.

const CONSOLE_MQ = '(min-width: 960px)';
let consolePref = null; // null = follow the default for the current style/viewport

function consoleDockable() {
  const style = typeof document !== 'undefined' ? document.documentElement.dataset.style : '';
  const wide = typeof matchMedia === 'function' ? matchMedia(CONSOLE_MQ).matches : false;
  return style === 'studio' && wide;
}

export function isConsoleOpen() {
  return !!app()?.hasAttribute('data-console-open');
}

function syncConsoleButton(on) {
  const btn = byId('btn-console-toggle');
  if (!btn) return;
  btn.setAttribute('aria-pressed', String(!!on));
  btn.title = on ? 'Hide console' : 'Show console';
}

// Docked = console open in studio on a wide viewport (CSS lays it out).
function mixerDocked() {
  return isConsoleOpen() && consoleDockable();
}

// base.css `[hidden] { display: none !important }` would hide the docked
// console, so its `hidden` follows the dock unless the popover is open.
function syncDockedMixer() {
  const pop = byId('mixer-popover');
  if (pop && !isPopoverOpen('mixer-popover')) pop.hidden = !mixerDocked();
}

export function setConsoleOpen(on, { remember = true } = {}) {
  const a = app();
  if (!a) return;
  if (remember) consolePref = !!on;
  if (on) a.dataset.consoleOpen = '';
  else delete a.dataset.consoleOpen;
  syncConsoleButton(on);
  syncDockedMixer();
}

// Re-apply the default (open in studio ≥960px unless the user chose otherwise).
export function refreshConsole() {
  const on = consoleDockable() && (consolePref ?? true);
  setConsoleOpen(on, { remember: false });
}

export function initConsoleToggle() {
  byId('btn-console-toggle')?.addEventListener('click', (e) => {
    e.stopPropagation();
    if (consoleDockable()) {
      setConsoleOpen(!isConsoleOpen());
    } else {
      // Narrow viewport or modern/arcade: fall back to the mixer popover.
      togglePopover('mixer-popover');
    }
  });
  if (typeof matchMedia === 'function') {
    matchMedia(CONSOLE_MQ).addEventListener?.('change', refreshConsole);
  }
  // Follow aesthetic switches (theme.js writes <html data-style>).
  if (typeof MutationObserver === 'function') {
    new MutationObserver(refreshConsole).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-style'],
    });
  }
  refreshConsole();
}

// ---- filter drawers -------------------------------------------------------

// Drawers that CSS pins permanently open in a given layout (Studio's catalog
// facet sidebar, css/screens/catalog.css). A pinned drawer is never inert.
const PINNED_DRAWERS = {
  'cat-filters': { style: 'studio', mq: '(min-width: 1024px)', within: '.cat-workspace' },
};

function isDrawerPinned(drawer) {
  const pin = PINNED_DRAWERS[drawer?.id];
  if (!pin || typeof document === 'undefined') return false;
  if (document.documentElement.dataset.style !== pin.style) return false;
  if (typeof matchMedia !== 'function' || !matchMedia(pin.mq).matches) return false;
  return !pin.within || !!drawer.closest(pin.within);
}

export function setDrawer(id, open) {
  const drawer = byId(id);
  if (!drawer) return;
  if (open) drawer.dataset.open = '';
  else delete drawer.dataset.open;
  drawer.inert = !open && !isDrawerPinned(drawer);
  for (const t of document.querySelectorAll(`[data-drawer="${id}"]`)) t.setAttribute('aria-expanded', String(!!open));
}

function refreshDrawers() {
  for (const id of Object.keys(PINNED_DRAWERS)) {
    const d = byId(id);
    if (d) setDrawer(id, d.hasAttribute('data-open'));
  }
}

export function initDrawers() {
  for (const t of document.querySelectorAll('[data-drawer]')) {
    const id = t.dataset.drawer;
    t.setAttribute('aria-controls', id);
    setDrawer(id, byId(id)?.hasAttribute('data-open'));
    t.addEventListener('click', () => setDrawer(id, !byId(id)?.hasAttribute('data-open')));
  }
  if (typeof matchMedia === 'function') {
    for (const { mq } of Object.values(PINNED_DRAWERS)) matchMedia(mq).addEventListener?.('change', refreshDrawers);
  }
  if (typeof MutationObserver === 'function') {
    new MutationObserver(refreshDrawers).observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-style'],
    });
  }
}

// Active-filter count badge on a drawer toggle.
export function setFilterCount(badgeId, n) {
  const b = byId(badgeId);
  if (!b) return;
  b.textContent = String(n);
  b.hidden = !n;
}

// ---- tablists (Settings sheet) --------------------------------------------

export function selectTab(tablist, tab, { focus = false } = {}) {
  if (!tablist || !tab) return;
  for (const t of tablist.querySelectorAll('[role="tab"]')) {
    const on = t === tab;
    t.setAttribute('aria-selected', String(on));
    t.tabIndex = on ? 0 : -1;
    const panel = byId(t.getAttribute('aria-controls'));
    if (panel) panel.hidden = !on;
  }
  if (focus) tab.focus();
}

export function initTablist(tablist, onSelect) {
  if (!tablist) return;
  const tabs = () => [...tablist.querySelectorAll('[role="tab"]:not([hidden])')];
  const vertical = () => tablist.getAttribute('aria-orientation') === 'vertical' && matchMedia('(min-width: 641px)').matches;
  tablist.addEventListener('click', (e) => {
    const tab = e.target.closest('[role="tab"]');
    if (!tab) return;
    selectTab(tablist, tab);
    onSelect?.(tab);
  });
  tablist.addEventListener('keydown', (e) => {
    const list = tabs();
    const i = list.indexOf(document.activeElement);
    if (i < 0) return;
    const next = vertical() ? 'ArrowDown' : 'ArrowRight';
    const prev = vertical() ? 'ArrowUp' : 'ArrowLeft';
    let j = null;
    if (e.key === next || e.key === 'ArrowDown' || e.key === 'ArrowRight') j = (i + 1) % list.length;
    else if (e.key === prev || e.key === 'ArrowUp' || e.key === 'ArrowLeft') j = (i - 1 + list.length) % list.length;
    else if (e.key === 'Home') j = 0;
    else if (e.key === 'End') j = list.length - 1;
    if (j == null) return;
    e.preventDefault();
    selectTab(tablist, list[j], { focus: true });
    onSelect?.(list[j]);
  });
  const sel = tabs().find((t) => t.getAttribute('aria-selected') === 'true') || tabs()[0];
  selectTab(tablist, sel);
}

// ---- range fill (webkit track gradient uses --fill) -----------------------

export function syncRangeFill(input) {
  if (!input || input.type !== 'range') return;
  const min = Number(input.min || 0), max = Number(input.max || 100);
  const pct = max > min ? ((Number(input.value) - min) / (max - min)) * 100 : 0;
  input.style.setProperty('--fill', `${Math.max(0, Math.min(100, pct))}%`);
}

export function refreshRangeFills(root = document) {
  for (const r of root.querySelectorAll('input[type="range"]')) syncRangeFill(r);
}

export function initRangeFills() {
  document.addEventListener('input', (e) => syncRangeFill(e.target), true);
  refreshRangeFills();
}

// ---- one-call init ---------------------------------------------------------

export function initShell({ onNavigate } = {}) {
  initNav(onNavigate);
  initZen();
  initPopovers();
  initConsoleToggle();
  initDrawers();
  initRangeFills();
}
