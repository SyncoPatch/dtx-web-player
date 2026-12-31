// App wiring: import (ZIP / folder), persisted song list, playback screen.

import { extractZip } from './zip.js';
import { extractArchive, extractRemoteArchive } from './archive.js';
import { resolveMegaDownload, downloadMegaFolder } from './mega.js';
import { createZip } from './zipwrite.js';
import { parseDTX, decodeText } from './dtx.js';
import {
  listSongs, addSong, patchSong, getSong, deleteSong, getSongFiles, listFileMeta,
  listSkins, addSkin, deleteSkin, getBoxes, updateBoxes,
  getCatalogCache, putCatalogCache, deleteCatalogCache, openDB,
} from './db.js';
import {
  normPath, dirname, basename, makeResolver, scanTree,
  searchTerms, matchTerms, boxPathOf, descendantIds, passesFilters, SORTS,
  writeBoxDef, encodeShiftJIS, AUDIO_EXTS, normalizeForSearch, normLevel,
} from './library.js';
import {
  BUILTIN_SOURCES, COMMUNITY_DIRECTORY, resolveDownloadUrl, resolveOneDriveDownloadUrl, parseSourceInput, fetchCatalogSource,
  resolveGoogleDriveDownloadUrl, distinctCharters, buildInstalledMatcher, isEntryInstalled, filterCatalog, createDownloadQueue,
  applyRelayAvailability, resolveRelayDownloadUrl, downloadOneDriveFolder, downloadGoogleDriveFolder, applySearchIndex, applyQualityIndex,
  lookupItunesPreview, lookupItunesArtwork, previewArtistAliasesFor, packKeyOf, buildPacks, groupCatalogEntries, defaultSortDir, CATALOG_SORT_KEYS, CATALOG_GROUPS,
  dedupeDownloadList, filterPacks, songKey as catSongKey, archiveKey, isOtherCatalogChart,
} from './catalog.js';
import { createSearchEngine } from './search.js';
import { Player, NOTE_TYPES, LANE_IDS, GROUP_RULES, defaultColors, defaultDisplay } from './player.js';
import { Skin, collectSkinFiles } from './skin.js';
import { isGuitarProFile, convertGuitarPro } from './gp.js'; // alphaTab itself loads lazily
import { writeDtx } from './dtxwrite.js';
import { renderDrumKit, KIT_FILES } from './drumkit.js';
import { buildTimedChart, barTimesForSync } from './gpsync.js';
import { assignFeet, kickKey, pedalKey, DEFAULT_FEET, CH_BD, CH_LBD, CH_LP } from './feet.js';
import { SoundBank } from './audio.js';
import { createYouTubeBacking, parseYouTubeId } from './ytback.js'; // the IFrame API itself loads lazily
import { ROLES, listModels, removeModel, installFromFiles, installFromUrl, opfsAvailable } from './models.js';
import { applyAppTheme, canvasThemeFor, DEFAULT_AESTHETIC, DEFAULT_MODE, normalizeTheme } from './ui/theme.js';
import { icon } from './ui/icons.js';
import { toast, confirmDialog, promptDialog } from './ui/dialogs.js';
import {
  initShell, setScreen, setPlaying, setZen, isZen, closeTransient,
  setFilterCount, initTablist, selectTab, syncRangeFill, refreshRangeFills, setConsoleOpen,
  togglePopover,
} from './ui/shell.js';
import {
  renderSidebarBoxes, renderBoxHero, renderDawTree, renderDawInspector, renderArcadeShowcase,
  renderSongItem, diffTier, chartForTier, updateArcadeRowTier, renderCatalogArcadeShowcase, artGradientFor, tieredCharts,
  setSongJacket,
} from './ui/library-views.js';

// GITADORA tier colors (css/tokens.css --diff-*), for the player's cabinet HUD.
const TIER_COLORS = { bsc: '#3fb8ff', adv: '#ffc02e', ext: '#ff4a5c', mas: '#c45cff', real: '#e8e8f0' };
const CONSOLE_WIDE = '(min-width: 960px)';

const $ = (id) => document.getElementById(id);

// Non-blocking feedback (replaces window.alert). Failures stay up longer.
function notify(message, tone) {
  const text = String(message ?? '');
  const t = tone || (/fail|couldn|could not|can’t|can't|cannot|isn’t ready|doesn’t look|no longer|missing|error/i.test(text) ? 'error'
    : /warning/i.test(text) ? 'warn'
      : /^(imported|exported|removed|saved)/i.test(text) ? 'ok' : 'info');
  return toast(text, { tone: t });
}

// ---- multilingual search (aliases, CJK readings, catalog search index) ----
// One engine for catalog and library. Dictionaries load lazily, once each, in
// the background; a query that is open when one arrives is repainted.
const searchEngine = createSearchEngine();
let catSearchIndex = null;     // catalog/search-index.json, once loaded
let curatedAliases = null;     // js/data/aliases.json, once loaded
const searchDataLoads = new Map();

function repaintOpenSearch() {
  // Only runs after a fetch settles, so the catalog bindings below are initialised.
  if (catalogVisible() && $('cat-search').value.trim()) paintCatalog();
  if ($('lib-search').value.trim()) paintLibrary();
}

function loadSearchData(key, url, apply) {
  if (!searchDataLoads.has(key)) {
    searchDataLoads.set(key, (async () => {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        apply(await res.json());
        repaintOpenSearch();
      } catch (err) {
        console.warn('search data load failed', url, err);
        searchDataLoads.delete(key); // allow a later retry
      }
    })());
  }
  return searchDataLoads.get(key);
}

const loadAliasesData = () => loadSearchData('aliases', './js/data/aliases.json', (d) => { curatedAliases = d; searchEngine.setAliases(d); });
const loadCjkReadings = () => loadSearchData('cjk', './js/data/cjk-readings.json', (d) => searchEngine.setCjkReadings(d));
const loadSearchDictionaries = () => { loadAliasesData(); loadCjkReadings(); };

function useCatalogSearchIndex(data) {
  catSearchIndex = data;
  searchEngine.setSearchIndex(data);
  applySearchIndex(catEntries, data);
  catPacks = buildPacks(catEntries); // albums from the index make packs too
  paintCatViewTabs();
  if (catalogVisible() && catView === 'packs') paintPacks();
  fillCatSelects();
  if (catalogVisible()) paintCatalog();
}

let catSearchIndexLoading = null;
function loadCatalogSearchIndex(forceRefresh = false) {
  if (catSearchIndexLoading) return catSearchIndexLoading;
  if (catSearchIndex && !forceRefresh) return Promise.resolve();
  catSearchIndexLoading = (async () => {
    try {
      if (!forceRefresh && !catSearchIndex) {
        const c = await getCatalogCache('search-index').catch(() => null);
        if (c?.data?.songs) useCatalogSearchIndex(c.data);
      }
      await loadCatalogConfig();
      const opts = { cache: forceRefresh ? 'no-cache' : 'default' };
      const base = catalogBaseUrlNow();
      let res = await fetch(`${base}/search-index.json`, opts).catch((err) => {
        if (base === LOCAL_CATALOG_BASE) throw err;
        return null;
      });
      // A separate index host (SyncoPatch/dtx-index) that is down or not published yet:
      // the app's own ./catalog copy.
      if (base !== LOCAL_CATALOG_BASE && !res?.ok) res = await fetch(`${LOCAL_CATALOG_BASE}/search-index.json`, opts);
      if (res.status === 404) return; // not generated yet
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!data || typeof data !== 'object' || !data.songs) return;
      putCatalogCache('search-index', { fetchedAt: Date.now(), data }).catch((err) => console.warn('search index cache write failed', err));
      useCatalogSearchIndex(data);
    } catch (err) {
      console.warn('catalog search index load failed', err);
    } finally {
      catSearchIndexLoading = null;
    }
  })();
  return catSearchIndexLoading;
}

// ---- catalog chart quality (catalog/quality.json from rate-index.yml, AUDIO_CONTRACT §9) ----
// Compact precomputed ratings + .dtx-harvested metadata. Fetched lazily in the background;
// the browser never analyzes catalog audio itself.
let catQualityIndex = null;
let catQualityLoading = null;

function useCatalogQualityIndex(data) {
  catQualityIndex = data;
  applyQualityIndex(catEntries, data);
  catPacks = buildPacks(catEntries); // harvested artists / levels feed packs too
  paintCatViewTabs();
  if (catalogVisible()) {
    paintCatalog();
    if (catView === 'packs') paintPacks();
  }
}

function loadCatalogQualityIndex(forceRefresh = false) {
  if (catQualityLoading) return catQualityLoading;
  if (catQualityIndex && !forceRefresh) return Promise.resolve();
  catQualityLoading = (async () => {
    try {
      // Hydrate from IDB right away, then always revalidate over the network: the browser's
      // HTTP cache (ETag / 304) keeps that cheap, and newly published ratings show up.
      if (!forceRefresh && !catQualityIndex) {
        const c = await getCatalogCache('quality-index').catch(() => null);
        if (c?.data?.ratings && Object.keys(c.data.ratings).length > 0) useCatalogQualityIndex(c.data);
      }
      await loadCatalogConfig();
      const opts = { cache: forceRefresh ? 'no-cache' : 'default' };
      const base = catalogBaseUrlNow();
      let res = await fetch(`${base}/quality.json`, opts).catch((err) => {
        if (base === LOCAL_CATALOG_BASE) throw err;
        return null;
      });
      if (base !== LOCAL_CATALOG_BASE && !res?.ok) res = await fetch(`${LOCAL_CATALOG_BASE}/quality.json`, opts);
      if (res.status === 404) return; // not generated yet
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await res.json();
      if (!data || typeof data !== 'object' || data.version !== 1 || !data.ratings) return;
      // Never persist an empty placeholder: it would mask ratings published later.
      if (Object.keys(data.ratings).length > 0) {
        putCatalogCache('quality-index', { fetchedAt: Date.now(), data }).catch((err) => console.warn('quality index cache write failed', err));
      }
      useCatalogQualityIndex(data);
    } catch (err) {
      console.warn('catalog quality index load failed', err);
    } finally {
      catQualityLoading = null;
    }
  })();
  return catQualityLoading;
}

// crypto.randomUUID exists only in secure contexts (HTTPS, localhost); a LAN
// dev server (http://192.168.…) on iPad lacks it. getRandomValues works anywhere.
function newId() {
  if (crypto.randomUUID) return crypto.randomUUID();
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const h = [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

const el = {
  screenSelect: $('screen-select'),
  screenCatalog: $('screen-catalog'),
  screenPlayer: $('screen-player'),
  songList: $('song-list'),
  emptyHint: $('empty-hint'),
  fileZip: $('file-zip'),
  fileFolder: $('file-folder'),
  overlay: $('overlay'),
  overlayText: $('overlay-text'),
  npTitle: $('np-title'),
  npSub: $('np-sub'),
  npWarn: $('np-warn'),
  btnPlay: $('btn-play'),
  seek: $('seek'),
  timeCur: $('time-cur'),
  timeTotal: $('time-total'),
};

let player = null;
let seeking = false;
let currentDtx = null;   // parsed chart of the open song (for PDF export)
let currentMeta = null;  // { title, artist, bpm, level, label }
let current = null;      // { song, chartInfo, fileMap } of the open chart

// ---- persisted playback settings ----

const SETTINGS_KEY = 'dtx-settings';
// Tab strip: tabPos is what's showing ('off' or a dock); tabDock is the
// remembered side it returns to when switched back on.
const TAB_DOCKS = ['bottom', 'top', 'right', 'left'];
const TAB_DOCK_LABELS = { bottom: 'Bottom', top: 'Top', right: 'Right', left: 'Left' };
const settings = {
  scroll: 1, playSpeed: 1, offsetMs: 0, tabPos: 'off', tabDock: 'bottom', tabZoom: 1,
  volMaster: 0.9, volBgm: 1, volNotes: 1,
  groups: { lc: false, lp: false, ft: false, rd: false },
  laneOrder: [...LANE_IDS],
  colors: defaultColors(),
  display: defaultDisplay(),
  hiddenLanes: [],
  skinId: null,
  gpFeet: { kickSplit: true, hhClose: true }, // last choice in the GP import dialog
  keepVideos: false, // store BGA videos found in imports (they aren't played)
  libSort: 'title',  // library order: title | artist | level | bpm | added
  libView: 'grid',   // library layout: grid | list
  libTier: null,     // Modern: last difficulty tier picked (null = start on the hardest)
  volClick: 0.8,     // count-in click volume (the count-in itself is per song)
  aesthetic: DEFAULT_AESTHETIC, // interface style: modern | studio | arcade
  mode: DEFAULT_MODE,           // color mode: dark | light (high-contrast)
};
try {
  const saved = JSON.parse(localStorage.getItem(SETTINGS_KEY) || '{}');
  Object.assign(settings, saved, {
    groups: { ...settings.groups, ...saved.groups },
    colors: { ...defaultColors(), ...saved.colors },
    display: { ...defaultDisplay(), ...saved.display },
    laneOrder: Array.isArray(saved.laneOrder) ? saved.laneOrder : settings.laneOrder,
    hiddenLanes: Array.isArray(saved.hiddenLanes) ? saved.hiddenLanes : [],
    // Migrate the old full-screen tab mode to the bottom strip.
    tabPos: saved.tabPos ?? (saved.view === 'tab' ? 'bottom' : 'off'),
    tabDock: TAB_DOCKS.includes(saved.tabDock) ? saved.tabDock
      : TAB_DOCKS.includes(saved.tabPos) ? saved.tabPos : 'bottom',
  });
} catch { /* keep defaults */ }
if (settings.tabPos !== 'off' && !TAB_DOCKS.includes(settings.tabPos)) settings.tabPos = 'off';
Object.assign(settings, normalizeTheme(settings.aesthetic, settings.mode));
// Studio DAW is hidden from the pickers until it pairs with the chart editor.
if (settings.aesthetic === 'studio') settings.aesthetic = 'modern';
if (settings.libView !== 'list') settings.libView = 'grid';
// Appearance applies at once on boot (index.html pre-applies it before first paint).
applyAppTheme({ aesthetic: settings.aesthetic, mode: settings.mode });

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings));
  } catch { /* storage blocked: settings stay for this session */ }
}

// ---- appearance (aesthetic × mode) ----

const canvasTheme = () => canvasThemeFor(settings.aesthetic, settings.mode);

function paintAppearanceControls() {
  for (const r of document.querySelectorAll('input[name="aesthetic"]')) r.checked = r.value === settings.aesthetic;
  for (const r of document.querySelectorAll('input[name="mode"]')) r.checked = r.value === settings.mode;
  for (const o of document.querySelectorAll('.theme-option, .empty-style-card')) o.dataset.modePreview = settings.mode;
  for (const b of document.querySelectorAll('[data-onboarding-style]')) {
    b.setAttribute('aria-pressed', String(b.dataset.onboardingStyle === settings.aesthetic));
  }
  const light = settings.mode === 'light';
  const t = $('btn-theme-mode');
  if (t) {
    t.setAttribute('aria-pressed', String(light));
    t.title = light ? 'Switch to Dark' : 'Switch to Light / High-Contrast';
    t.replaceChildren(icon(light ? 'moon' : 'sun'));
    const label = document.createElement('span');
    label.className = 'nav-label';
    label.textContent = light ? 'Dark' : 'Light / HC';
    t.append(label);
  }
}

let themeSwitchTimer = 0;

// Updates the DOM, the player canvas and an open chart image live. A real
// look change animates (View Transition, else a CSS fallback) unless the
// user prefers reduced motion or a chart is playing on stage.
function setAppearance({ aesthetic = settings.aesthetic, mode = settings.mode } = {}) {
  const commit = () => {
    const prevAesthetic = settings.aesthetic;
    Object.assign(settings, applyAppTheme({ aesthetic, mode, player }));
    saveSettings();
    paintAppearanceControls();
    if (settings.aesthetic !== prevAesthetic) {
      // Each style has its own library layout: rebuild it live.
      paintLibrary();
      lcdOn = settings.aesthetic === 'studio';
      resetLcd();
      // Studio docks the DAW console beside the stage on wide viewports.
      if (settings.aesthetic === 'studio' && matchMedia(CONSOLE_WIDE).matches) setConsoleOpen(true);
      // Arcade menus wear the skin's 5_* art: decode it now if the player
      // hasn't yet (applySkin then sets the vars), else just toggle the vars.
      if (settings.aesthetic === 'arcade' && (settings.skinId || null) !== loadedSkinId) applySkin();
      else applySkinMenuVars();
      if (catalogVisible()) paintCatalogArcadeShowcase();
      paintCatBatch(); // Arcade swaps Select visible for the Select-mode toggle
    }
    if (!$('chart-view-panel').hidden && viewerDtx) {
      import('./chartview.js')
        .then(({ renderChartView }) => renderChartView($('chart-view'), viewerDtx, chartViewerOpts()))
        .catch((err) => console.warn('chart image re-theme failed', err));
    }
  };
  if (aesthetic === settings.aesthetic && mode === settings.mode) {
    commit();
    return;
  }
  const reduced = matchMedia('(prefers-reduced-motion: reduce)').matches;
  const playingOnStage = !el.screenPlayer.hidden && !!player?.playing;
  const root = document.documentElement;
  if (!reduced && !playingOnStage && typeof document.startViewTransition === 'function') {
    root.classList.add('is-theme-vt');
    try {
      const vt = document.startViewTransition(commit);
      vt.finished.finally(() => root.classList.remove('is-theme-vt')).catch(() => {});
    } catch {
      root.classList.remove('is-theme-vt');
      commit();
    }
  } else if (!reduced) {
    root.classList.add('is-theme-switching');
    commit();
    clearTimeout(themeSwitchTimer);
    themeSwitchTimer = setTimeout(() => root.classList.remove('is-theme-switching'), 260);
  } else {
    commit();
  }
}

// Per-chart display offsets (ms), added on top of the global offsetMs.
const CHART_OFFSETS_KEY = 'dtx-chart-offsets';
let chartOffsets = {};
try { chartOffsets = JSON.parse(localStorage.getItem(CHART_OFFSETS_KEY) || '{}') || {}; } catch { /* keep empty */ }
let currentChartKey = null; // `${songId}::${chartPath}` of the loaded chart

function chartOffset() {
  return currentChartKey ? (chartOffsets[currentChartKey] || 0) : 0;
}

function applyOffset() {
  player?.setOffset(settings.offsetMs / 1000, chartOffset() / 1000);
}

function applySettings(p) {
  p.speed = settings.scroll;
  p.setTabPos(settings.tabPos);
  p.setTabZoom(settings.tabZoom);
  p.setOffset(settings.offsetMs / 1000, chartOffset() / 1000);
  p.setPlaySpeed(settings.playSpeed);
  p.setVolume(settings.volMaster);
  p.setBgmVolume(settings.volBgm);
  p.setNotesVolume(settings.volNotes);
  p.setClickVolume(settings.volClick);
  p.setColors(settings.colors);
  p.setDisplay(settings.display);
  p.setGroups(settings.groups);       // rebuilds lanes,
  p.setHiddenLanes(settings.hiddenLanes);
  p.setLaneOrder(settings.laneOrder); // so order last
  p.setSkin(currentSkin);
}

// ---- DTXMania skins ----

let currentSkin = null;   // loaded Skin instance, or null = procedural
let loadedSkinId = null;  // skin id currentSkin was decoded from
let skinGen = 0;          // discards stale loads on rapid switching

// Loads settings.skinId into ImageBitmaps (lazily, cached) and hands it to
// the player. Safe to call fire-and-forget.
async function applySkin() {
  const id = settings.skinId || null;
  if (id === loadedSkinId) {
    player?.setSkin(currentSkin);
    applySkinMenuVars();
    return;
  }
  const gen = ++skinGen;
  let next = null;
  if (id) {
    try {
      next = await Skin.load(id);
    } catch (err) {
      console.warn('Failed to load skin', err);
    }
  }
  if (gen !== skinGen) { next?.dispose(); return; } // superseded
  const prev = currentSkin;
  currentSkin = next;
  loadedSkinId = next ? id : null;
  player?.setSkin(currentSkin);
  // Swap the CSS menu art before revoking the old skin's blob: URLs.
  applySkinMenuVars();
  prev?.dispose();
}

// DTXManiaNX song-select art (5_*.png) as CSS custom properties, Arcade only.
const MENU_SKIN_VARS = {
  bg: '--skin-menu-bg', header: '--skin-header-img', footer: '--skin-footer-img',
  status: '--skin-status-img', preimage: '--skin-preimage',
  barScore: '--skin-bar-score', barSelected: '--skin-bar-selected',
  barBox: '--skin-bar-box', barBoxSelected: '--skin-bar-box-selected',
  diffPanel: '--skin-diff-panel', historyPanel: '--skin-history-panel', bpmPanel: '--skin-bpm-panel',
};
function applySkinMenuVars() {
  const urls = settings.aesthetic === 'arcade' ? currentSkin?.getMenuUrls?.() : null;
  const root = document.documentElement;
  let any = false;
  for (const [k, cssVar] of Object.entries(MENU_SKIN_VARS)) {
    if (urls?.[k]) {
      root.style.setProperty(cssVar, `url("${urls[k]}")`);
      any = true;
    } else root.style.removeProperty(cssVar);
  }
  if (any) root.dataset.hasMenuSkin = 'true';
  else delete root.dataset.hasMenuSkin;
  // Jackets read hasPreimageSkin at render time.
  if (settings.aesthetic === 'arcade') {
    paintLibSelection();
    if (catalogVisible()) paintCatalogArcadeShowcase();
  }
}
const hasMenuPreimage = () => Boolean(settings.aesthetic === 'arcade' && currentSkin?.getMenuUrls?.()?.preimage);

// ---- helpers ----

// The overlay is a manual popover where supported, so progress stays visible
// above an open modal (Settings → skin / model import).
const canPopover = 'showPopover' in HTMLElement.prototype;
if (canPopover) el.overlay.setAttribute('popover', 'manual');
function showOverlay(text) {
  el.overlayText.textContent = text;
  el.overlay.hidden = false;
  if (canPopover) {
    try {
      if (el.overlay.matches(':popover-open')) el.overlay.hidePopover();
      el.overlay.showPopover();
    } catch { /* not supported here */ }
  }
}
function hideOverlay() {
  el.overlay.hidden = true;
  if (canPopover && el.overlay.matches(':popover-open')) el.overlay.hidePopover();
}

// ---- screens ----

// What #preview-bar shows: { kind: 'lib', song } | { kind: 'cat', entry } | null.
// Up here so a showScreen() during startup can read it.
let previewBarItem = null;

const SCREEN_EL = () => ({ library: el.screenSelect, catalog: el.screenCatalog, player: el.screenPlayer });
function showScreen(name) {
  const screens = SCREEN_EL();
  const prev = Object.keys(screens).find((k) => !screens[k].hidden) || null;
  for (const [key, node] of Object.entries(screens)) node.hidden = key !== name;
  setScreen(name);
  if (prev === name) return;
  paintSongOptions();
  if (previewBarItem) dismissPreviewBar();
  else paintPreviewBar(); // Modern library: back with its picked song
  // Arcade's stage shutter is run by openChart() / leaveStage(), around this switch.
  if (settings.aesthetic !== 'arcade') playScreenFade(screens[name]);
}

// ---- screen transitions ----

const DEFAULT_JACKET = 'assets/default-jacket.webp';
let _fadeTimer = 0;
let _fadeNode = null;

// Arcade stage shutter: the blades close over the old screen, the switch (and, on the way in,
// all the loading) happens behind them, then they open. Blocks input until they are gone.
const SHUTTER_CLASSES = ['is-closing', 'is-holding', 'is-opening', 'has-card'];
const SHUTTER_MS = {
  enterClose: 260, enterHold: 400, enterOpen: 380, // enterHold: the least time the song card is readable
  enterBeat: 250,                                  // clear view of the stage before the chart starts
  exitClose: 320, exitHold: 120, exitOpen: 420,
};
const SHUTTER_REDUCED_MS = 80; // blades cross-fade instead (player.css)
let shutterBusy = false;

const wait = (ms) => new Promise((r) => { setTimeout(r, ms); });

function shutterPhase(cls, ms) {
  const root = $('stage-shutter');
  const t = matchMedia('(prefers-reduced-motion: reduce)').matches ? SHUTTER_REDUCED_MS : ms;
  root.style.setProperty('--shutter-ms', `${t}ms`);
  root.classList.remove('is-closing', 'is-holding', 'is-opening');
  root.classList.add(cls);
  return wait(t);
}

// card: { title, sub, tier, tierColor, jacketUrl } on the way in, null on the way out.
async function closeStageShutter(card = null) {
  const root = $('stage-shutter');
  shutterBusy = true;
  root.classList.remove(...SHUTTER_CLASSES);
  void root.offsetWidth; // start from the open position
  if (card) {
    $('shutter-title').textContent = card.title || '';
    $('shutter-sub').textContent = card.sub || '';
    const tierEl = $('shutter-tier');
    tierEl.textContent = card.tier || '';
    tierEl.hidden = !card.tier;
    if (card.tierColor) tierEl.style.setProperty('--tier', card.tierColor);
    else tierEl.style.removeProperty('--tier');
    const art = $('shutter-art');
    const src = card.jacketUrl || DEFAULT_JACKET;
    art.onerror = () => { art.onerror = null; art.src = DEFAULT_JACKET; };
    if (art.getAttribute('src') !== src) art.src = src;
    root.classList.add('has-card');
  }
  await shutterPhase('is-closing', card ? SHUTTER_MS.enterClose : SHUTTER_MS.exitClose);
  root.classList.replace('is-closing', 'is-holding');
}

async function openStageShutter(ms) {
  await shutterPhase('is-opening', ms);
  $('stage-shutter').classList.remove(...SHUTTER_CLASSES);
  shutterBusy = false;
}

// The shutter element takes the pointer; this takes the keys (not browser shortcuts).
window.addEventListener('keydown', (e) => {
  if (!shutterBusy || e.metaKey || e.ctrlKey || e.altKey || /^F\d+$/.test(e.key)) return;
  e.preventDefault();
  e.stopImmediatePropagation();
}, true);

// Progress while a chart opens: on the shutter's song card (Arcade) and the loading overlay.
function setLoadText(text) {
  el.overlayText.textContent = text;
  $('shutter-status').textContent = text;
}

// Modern / Studio: a subtle 200ms fade-in on the newly shown screen.
function playScreenFade(node) {
  clearTimeout(_fadeTimer);
  _fadeNode?.classList.remove('is-entering');
  if (!node) return;
  void node.offsetWidth;
  node.classList.add('is-entering');
  _fadeNode = node;
  _fadeTimer = setTimeout(() => { node.classList.remove('is-entering'); _fadeNode = null; }, 220);
}

// Play/Pause hero button (icon + accessible label) and .app[data-playing].
function setPlayButton(playing) {
  const b = el.btnPlay;
  b.setAttribute('aria-pressed', String(!!playing));
  b.setAttribute('aria-label', playing ? 'Pause' : 'Play');
  b.title = playing ? 'Pause (Space)' : 'Play (Space)';
  b.replaceChildren(icon(playing ? 'pause' : 'play'));
  setPlaying(!!playing && !el.screenPlayer.hidden);
}

function fmtTime(s) {
  s = Math.max(0, Math.floor(s));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function fmtLevel(l) {
  if (l == null) return null;
  // #DLEVEL is usually an integer out of 100; show DTXMania-style x.xx.
  return normLevel(l).toFixed(2);
}

function fmtSize(bytes) {
  if (bytes >= 1 << 30) return (bytes / (1 << 30)).toFixed(2) + ' GB';
  if (bytes >= 1 << 20) return (bytes / (1 << 20)).toFixed(1) + ' MB';
  return Math.round(bytes / 1024) + ' KB';
}

// ---- import ----

// entries: [{ path (original, /-separated), data: Blob }]
// Video files (BGA/AVI). The player shows no video, and they are often the
// largest files in a package, so imports skip them unless settings.keepVideos.
const VIDEO_EXTS = new Set(['.avi', '.mp4', '.m4v', '.mov', '.wmv', '.mpg', '.mpeg', '.webm', '.mkv', '.flv', '.ogv', '.asf']);

function isVideoPath(path) {
  const i = path.lastIndexOf('.');
  return i >= 0 && VIDEO_EXTS.has(path.slice(i).toLowerCase());
}

const skipVideo = () => (settings.keepVideos ? null : isVideoPath);

// Remote-ZIP progress (zip.js extractRemoteZip onProgress) as one line:
// "Downloading 11.4 MB / 12.1 MB · skipping 311 MB video".
function dlProgressText(p) {
  if (!p) return 'Downloading…';
  if (p.phase === 'import') return 'Importing…';
  if (p.phase === 'extract') return p.total ? `Extracting ${p.loaded} / ${p.total}…` : 'Extracting…';
  const got = fmtSize(p.loaded || 0);
  const skip = p.skippedBytes > 0 ? ` · skipping ${fmtSize(p.skippedBytes)} video` : '';
  return p.total ? `Downloading ${got} / ${fmtSize(p.total)}${skip}` : `Downloading ${got}…${skip}`;
}

// "Skipped 2 video files (180.3 MB) …" for an import summary, or ''.
function skippedVideosNote(skipped) {
  if (!skipped.length) return '';
  const bytes = skipped.reduce((a, f) => a + (f.size || 0), 0);
  return `Skipped ${skipped.length} video file${skipped.length > 1 ? 's' : ''} (${fmtSize(bytes)}): ` +
    'the player doesn\u2019t show videos. Settings \u2192 Storage \u2192 Keep videos stores them anyway.';
}

// addSong with a readable message when the browser is out of storage, and a
// request (once granted, it sticks) that the library not be evicted.
async function storeSong(song, files) {
  try {
    await addSong(song, files);
  } catch (err) {
    if (err?.name !== 'QuotaExceededError') throw err;
    let free = '';
    try {
      const { usage, quota } = await navigator.storage.estimate();
      free = ` About ${fmtSize(Math.max(0, quota - usage))} is free for this site.`;
    } catch { /* estimate unavailable */ }
    throw new Error(`Not enough storage space: "${song.title}" needs ${fmtSize(song.size)}.${free} ` +
      'Delete songs or remove videos in Settings \u2192 Storage.');
  }
  navigator.storage?.persist?.().catch(() => {});
}

const readText = async (blob) => decodeText(await blob.arrayBuffer());

// Import a folder tree (ZIP, URL or folder) into the box that is open:
// DTXMania folder rules (library.js scanTree) give boxes and songs. Each
// song is stored in its own transaction, so a failure loses only that song.
// Boxes that already exist (same parent and folder name) are reused, and a
// song already in the library (same box, folder and charts) is skipped, so
// re-importing an updated library adds only what's new.
// Returns { imported, duplicates, failed: [{ title, error }], boxes, stopped }.
// opts: targetBoxId (box to import into instead of the open one; null = top
// level), catalogUid / catalogUrl / youtube / charter / album (stored on the song record so the
// catalog sees it as installed), silent (no overlay: the background queue).
async function importTree(fallbackTitle, entries, opts = {}) {
  const { targetBoxId = undefined, catalogUid = null, catalogUrl = null, youtube = null, charter = null, album = '', silent = false } = opts;
  if (!silent) showOverlay('Reading charts…');
  const { boxes, songs } = await scanTree(entries, readText);
  if (!songs.length) throw new Error('No .dtx files found in the import.');

  const base = targetBoxId !== undefined ? targetBoxId : libraryBox();
  const keyToId = new Map();
  let newBoxes = 0;
  if (boxes.length) {
    await updateBoxes((list) => {
      keyToId.clear();
      newBoxes = 0;
      for (const b of boxes) {
        const parent = b.parentKey == null ? base : keyToId.get(b.parentKey) ?? base;
        const folder = b.folder.toLowerCase();
        const existing = list.find((x) => (x.parent ?? null) === parent && (x.folder || '').toLowerCase() === folder);
        if (existing) { keyToId.set(b.key, existing.id); continue; }
        const id = newId();
        keyToId.set(b.key, id);
        list.push({
          id, parent, title: b.title, genre: b.genre, color: b.color, comment: b.comment,
          artist: b.artist, folder: b.folder, def: b.def, addedAt: Date.now(),
        });
        newBoxes++;
      }
    });
  }

  const songKey = (box, folder, paths) => `${box ?? ''}\n${(folder || '').toLowerCase()}\n${[...paths].sort().join('\n')}`;
  const have = new Map(); // songKey -> the catalog record of each song with it
  const addHave = (key, rec) => (have.get(key) || have.set(key, []).get(key)).push(rec);
  for (const s of await listSongs()) addHave(songKey(s.box ?? null, s.folder, s.dtxs.map((d) => d.path)), s.catalog);
  const origin = { uid: catalogUid, url: catalogUrl };

  const res = { imported: 0, duplicates: 0, failed: [], boxes: newBoxes, stopped: false, songs: [] };
  for (let i = 0; i < songs.length; i++) {
    const sc = songs[i];
    const box = sc.boxKey == null ? base : keyToId.get(sc.boxKey) ?? base;
    const title = sc.title || fallbackTitle;
    const key = songKey(box, sc.folder, sc.dtxs.map((d) => d.path));
    // Another catalog entry's chart may use the same folder and file names.
    if (have.get(key)?.some((rec) => !isOtherCatalogChart(rec, origin))) { res.duplicates++; continue; }
    if (!silent) el.overlayText.textContent = songs.length > 1 ? `Importing ${i + 1} / ${songs.length} — ${title}` : `Importing ${title}…`;
    const song = {
      id: newId(),
      title,
      artist: sc.artist,
      genre: sc.genre,
      dtxs: sc.dtxs,
      addedAt: Date.now(),
      size: sc.files.reduce((a, f) => a + f.blob.size, 0),
      box,
      folder: sc.folder,
    };
    if (catalogUid || catalogUrl || youtube) {
      song.catalog = { ...(catalogUid && { uid: catalogUid }), ...(catalogUrl && { url: catalogUrl }), ...(youtube && { youtube }) };
    }
    if (charter) song.charter = charter;
    if (album) song.album = album;
    if (sc.preimagePath) song.preimagePath = sc.preimagePath; // #PREIMAGE jacket (a path in its files)
    try {
      await storeSong(song, sc.files);
      addHave(key, song.catalog);
      res.imported++;
      res.songs.push(song);
    } catch (err) {
      console.error(err);
      res.failed.push({ title, error: err.message });
      if (/storage space/i.test(err.message)) { res.stopped = true; break; } // the rest won't fit either
    }
  }
  return res;
}

// "Imported 37 songs, 2 boxes · 3 already in the library · …" for a
// multi-song import, or '' for a plain single-song import that worked.
function importSummary(r) {
  const n = (k, w) => `${k} ${w}${k === 1 ? '' : 's'}`;
  if (r.imported <= 1 && !r.duplicates && !r.failed.length && !r.boxes) return '';
  const boxes = r.boxes ? ` and ${r.boxes} new box${r.boxes === 1 ? '' : 'es'}` : '';
  const bits = [`Imported ${n(r.imported, 'song')}${boxes}.`];
  if (r.duplicates) bits.push(`${n(r.duplicates, 'song')} already in the library ${r.duplicates === 1 ? 'was' : 'were'} skipped.`);
  if (r.failed.length) {
    bits.push(`${n(r.failed.length, 'song')} failed:`);
    for (const f of r.failed.slice(0, 8)) bits.push(`  • ${f.title}: ${f.error}`);
    if (r.failed.length > 8) bits.push(`  • … and ${r.failed.length - 8} more`);
  }
  if (r.stopped) bits.push('The import stopped because storage is full.');
  return bits.join('\n');
}

function importNotes(...notes) {
  const text = notes.filter(Boolean).join('\n\n');
  if (text) notify(text);
}

// Guitar Pro: each drum track becomes a generated .dtx chart played with a
// synthesized kit. The original file and a beat-domain model are stored too,
// so charts can be regenerated (e.g. re-timed to a recording) later.
// audio: the attached recording; barTimes: an alignment's measure starts
// (audio seconds); align: its summary; pins: [{ bar, time }] marked by ear.
// stems: drum separation of the recording (separate.js), or null:
// { files: { nodrums, kick, snare, … }: stored paths, models, backend, at, use }.
// With use on, the drumless backing plays as BGM and every drum note plays
// its own hit sliced from the stems (stemslice.js).
// feet: foot-assignment options (feet.js) plus per-chart note edits,
// { [chartPath]: { [key]: action } }. Off unless chosen at import or in
// Settings, so songs imported before this feature stay as they were.
const NO_FEET = { ...DEFAULT_FEET, kickSplit: false, hhClose: false, edits: {} };
const NO_SYNC = { audio: null, kit: true, shiftMs: 0, barTimes: null, align: null, pins: [], feet: NO_FEET, stems: null };
const NO_TIMING = { shiftMs: 0, barTimes: null, align: null, pins: [] };

function feetOf(sync) {
  return { ...NO_FEET, ...sync?.feet };
}

// The chart model with feet assigned, for one chart of a song.
function footedModel(model, sync, path) {
  const feet = feetOf(sync);
  return assignFeet(model, feet, feet.edits[path] || {});
}

// DTX text for a Guitar Pro chart under a song's sync state: the score's own
// timing with no recording, else timed to the recording placed as BGM.
// path: the chart's .dtx path, which keys its note edits.
function gpChartText(source, sync, path) {
  const model = footedModel(source, sync, path);
  const kitVolume = sync.kit === false ? 0 : 100;
  if (!sync.audio) return writeDtx(model, model.tempos, { wavs: KIT_FILES, kitVolume });
  const timed = buildTimedChart(model, barTimesForSync(model, sync));
  const bgm = stemsInUse(sync) ? sync.stems.files.nodrums : sync.audio.path;
  return writeDtx(timed.model, timed.tempos, {
    wavs: KIT_FILES, kitVolume, bgm: { file: bgm, ...timed.bgm },
  });
}

function stemsInUse(sync) {
  return !!(sync?.audio && sync.stems?.use && sync.stems.files?.nodrums);
}

function dtxBlob(text) {
  return new Blob(['﻿' + text], { type: 'text/plain' });
}

// feetOpts: { kickSplit, hhClose } chosen in the import dialog.
async function importGuitarPro(file, feetOpts = {}) {
  const sync = { ...NO_SYNC, feet: { ...NO_FEET, ...feetOpts } };
  showOverlay(`Reading ${file.name}…`);
  const gp = await convertGuitarPro(new Uint8Array(await file.arrayBuffer()));
  showOverlay(`Importing ${file.name}…`);
  const kit = await renderDrumKit();

  const files = [{ path: normPath('source/' + basename(file.name)), origPath: file.name, blob: file }];
  for (const k of kit.values()) files.push({ path: k.file, origPath: k.file, blob: k.blob });

  const dtxs = [];
  const warnings = [];
  gp.charts.forEach((chart, i) => {
    const stem = gp.charts.length > 1 ? `drums-${i + 1}` : 'drums';
    files.push({ path: stem + '.dtx', origPath: stem + '.dtx', blob: dtxBlob(gpChartText(chart.model, sync, stem + '.dtx')) });
    files.push({ path: stem + '.model.json', origPath: stem + '.model.json', blob: new Blob([JSON.stringify(chart.model)], { type: 'application/json' }) });
    dtxs.push({
      path: stem + '.dtx',
      title: chart.model.title || stem,
      label: chart.name,
      level: null,
      bpm: Math.round(chart.model.tempos[0].bpm * 100) / 100,
      model: stem + '.model.json',
    });
    for (const w of chart.warnings) warnings.push(gp.charts.length > 1 ? `${chart.name}: ${w}` : w);
  });

  const song = {
    id: newId(),
    title: gp.title || file.name.replace(/\.[^.]+$/, ''),
    artist: gp.artist || '',
    dtxs,
    addedAt: Date.now(),
    size: files.reduce((a, f) => a + f.blob.size, 0),
    source: 'guitarpro',
    sync,
    box: libraryBox(),
  };
  await storeSong(song, files);
  return warnings;
}

// Asks how to assign feet for the Guitar Pro files being imported.
// Resolves to { kickSplit, hhClose }, or null when cancelled.
function askGpImportOptions(names) {
  const dlg = $('gp-import');
  const kick = $('gp-kick-split');
  const hh = $('gp-hh-close');
  kick.checked = settings.gpFeet?.kickSplit !== false;
  hh.checked = settings.gpFeet?.hhClose !== false;
  $('gp-import-files').textContent = names.join(', ');
  return new Promise((resolve) => {
    dlg.onclose = () => {
      if (dlg.returnValue !== 'ok') return resolve(null);
      settings.gpFeet = { kickSplit: kick.checked, hhClose: hh.checked };
      saveSettings();
      resolve({ ...settings.gpFeet });
    };
    dlg.returnValue = '';
    dlg.showModal();
  });
}

async function importZipFiles(fileList) {
  const gpNames = fileList.filter((f) => isGuitarProFile(f.name)).map((f) => f.name);
  const gpOpts = gpNames.length ? await askGpImportOptions(gpNames) : null;
  const skipped = [];
  const summaries = [];
  for (const file of fileList) {
    if (isGuitarProFile(file.name)) {
      if (!gpOpts) continue; // dialog cancelled
      try {
        const warnings = await importGuitarPro(file, gpOpts);
        if (warnings.length) notify(`Imported ${file.name} with warnings:\n\n${warnings.join('\n')}`);
      } catch (err) {
        console.error(err);
        notify(`Failed to import ${file.name}:\n${err.message}`);
      }
      continue;
    }
    try {
      showOverlay(`Extracting ${file.name}…`);
      const entries = await extractArchive(file, { name: file.name, skip: skipVideo() });
      const r = await importTree(
        file.name.replace(/\.(?:zip|rar|7z)$/i, ''),
        entries.map((e) => ({ path: e.name, blob: e.blob })),
      );
      skipped.push(...entries.skipped);
      summaries.push(fileList.length > 1 && importSummary(r) ? `${file.name}: ${importSummary(r)}` : importSummary(r));
    } catch (err) {
      console.error(err);
      notify(`Failed to import ${file.name}:\n${err.message}`);
    }
  }
  hideOverlay();
  await renderSongList();
  importNotes(...summaries, skippedVideosNote(skipped));
}

// Download + extract a resolved link (resolveDownloadUrl result) of any
// supported host -> { files (extractZip-style array), name (file name, or '') }.
async function downloadRemoteArchive(dl, { name = '', size = 0, signal = null, onProgress = null } = {}) {
  const opts = { format: dl.format || null, skip: skipVideo(), onProgress, signal };
  if (dl.format === 'folder') {
    // A loose song folder (no archive): its files, one by one.
    const fo = { skip: opts.skip, onProgress, signal };
    if (dl.host === 'onedrive') return { name, files: await downloadOneDriveFolder(dl.url, fo) };
    if (dl.host === 'gdrive') return { name, files: await downloadGoogleDriveFolder(dl.fileId || dl.url, await getGDriveApiKey(), fo) };
    if (dl.host === 'mega') return { name, files: await downloadMegaFolder(dl.url, fo) };
    throw new Error('Song folders can only be downloaded from OneDrive, Google Drive or MEGA');
  }
  if (dl.host === 'mega') {
    const m = await resolveMegaDownload(dl.url, { signal });
    const n = m.name || name;
    return { name: n, files: await extractRemoteArchive(m.url, { ...opts, name: n, fetchFn: m.fetchFn, size: m.size }) };
  }
  if (dl.host === 'gdrive') {
    const gd = await resolveGoogleDriveDownloadUrl(dl.fileId || dl.url, await getGDriveApiKey(), { signal });
    const n = gd.name || name;
    return { name: n, files: await extractRemoteArchive(gd.url, { ...opts, name: n, size: gd.size }) };
  }
  if (dl.host === 'onedrive') {
    const od = await resolveOneDriveDownloadUrl(dl.url, { signal });
    const n = od.name || name;
    return { name: n, files: await extractRemoteArchive(od.url, { ...opts, name: n, size: od.size }) };
  }
  if (dl.needsRelay) {
    const r = await resolveRelayDownloadUrl(dl.url, dl.host, await getRelayUrl(), { signal });
    const n = r.name || name;
    return { name: n, files: await extractRemoteArchive(r.url, { ...opts, name: n, size }) };
  }
  return { name, files: await extractRemoteArchive(dl.url, { ...opts, name, size }) };
}

async function importFromUrl() {
  const url = ((await promptDialog('A direct link, Google Drive, OneDrive, MEGA, archive.org or GitHub link to a ZIP, RAR or 7z with .dtx charts and audio.', {
    title: 'Import from URL', placeholder: 'https://…', okLabel: 'Import', type: 'url',
  })) || '').trim();
  if (!url) return;
  const resolved = resolveDownloadUrl(url, '', { hasRelay: !!(await getRelayUrl()) });
  if (!resolved.direct) {
    if (resolved.host === 'invalid') notify(`Can’t import from this link:\n${resolved.reason}.`);
    else if (await confirmDialog(`This link can’t be downloaded inside the browser:\n${resolved.reason}.`, {
      title: 'Open in a new tab?', okLabel: 'Open link',
    })) {
      window.open(resolved.url, '_blank', 'noopener,noreferrer');
    }
    return;
  }
  try {
    showOverlay('Downloading…');
    let fallback = 'download';
    if (resolved.host === 'gdrive') fallback = 'Google Drive download';
    else if (resolved.host === 'onedrive') fallback = 'OneDrive download';
    else if (resolved.host === 'mega') fallback = 'MEGA download';
    else {
      try { fallback = decodeURIComponent(new URL(url, location.href).pathname.split('/').pop() || fallback); } catch { /* keep */ }
    }
    const { files: entries, name } = await downloadRemoteArchive(resolved, {
      name: fallback,
      onProgress: (p) => { el.overlayText.textContent = dlProgressText(p); },
    });
    const r = await importTree(
      (name || fallback).replace(/\.(?:zip|rar|7z)$/i, ''),
      entries.map((e) => ({ path: e.name, blob: e.blob })),
    );
    hideOverlay();
    await renderSongList();
    importNotes(importSummary(r), skippedVideosNote(entries.skipped));
  } catch (err) {
    console.error(err);
    const corsHint = err instanceof TypeError
      ? '\n\nThis is usually a CORS restriction or a network error: the server hosting '
        + 'the file must allow cross-origin requests. If it does not, download the ZIP '
        + 'in your browser and use "Import ZIP" instead.'
      : '';
    notify(`Failed to import from URL:\n${err.message}${corsHint}`);
  }
  hideOverlay();
  await renderSongList();
}

async function importFolder(fileList) {
  const files = [...fileList];
  if (!files.length) return;
  try {
    showOverlay('Importing folder…');
    const root = (files[0].webkitRelativePath || files[0].name).split('/')[0];
    const skip = skipVideo();
    const skipped = [];
    const kept = [];
    for (const f of files) {
      const path = f.webkitRelativePath || f.name;
      if (skip?.(path)) skipped.push({ name: path, size: f.size });
      else kept.push({ path, blob: f });
    }
    const r = await importTree(root, kept);
    hideOverlay();
    await renderSongList();
    importNotes(importSummary(r), skippedVideosNote(skipped));
    return;
  } catch (err) {
    console.error(err);
    notify(`Failed to import folder:\n${err.message}`);
  }
  hideOverlay();
  await renderSongList();
}

// ---- library: boxes, search, song list ----

const LIB_BOX_KEY = 'dtx-library-box';
const LIB_PAGE = 200;
let libSongs = [];       // every song record, as last read
let libBoxes = [];       // the box tree
let libSearchItems = new Map(); // song id -> song + boxPath, as the search engine reads it (cached by identity)
let libMatchHints = new Map();  // song id -> why a search hit matched (hidden field)
let curBox = null;       // id of the open box, null = top level
try { curBox = localStorage.getItem(LIB_BOX_KEY) || null; } catch { /* storage blocked */ }
let libShown = LIB_PAGE; // result cards shown while searching
let libGen = 0;          // only the newest render paints

// The open box, if it still exists.
function libraryBox() {
  return curBox && libBoxes.some((b) => b.id === curBox) ? curBox : null;
}

function enterBox(id) {
  curBox = id || null;
  try {
    if (curBox) localStorage.setItem(LIB_BOX_KEY, curBox);
    else localStorage.removeItem(LIB_BOX_KEY);
  } catch { /* storage blocked */ }
  libShown = LIB_PAGE;
  paintLibrary();
  // The scroller is .screen-body (modern) or the main column (studio/arcade panes).
  for (const n of el.screenSelect.querySelectorAll('.screen-body, .lib-main-col')) n.scrollTop = 0;
}

const songBox = (song) => (song.box && libBoxes.some((b) => b.id === song.box) ? song.box : null);
const boxTitle = (b) => b.title || b.folder || 'Untitled box';
const boxPathText = (id) => ['Library', ...boxPathOf(libBoxes, id).map(boxTitle)].join(' › ');

async function renderSongList() {
  const gen = ++libGen;
  let songs, boxes;
  try {
    [songs, boxes] = await Promise.all([listSongs(), getBoxes()]);
  } catch (err) {
    console.error(err);
    notify(`Couldn’t read the library:\n${err.message}`);
    return;
  }
  if (gen !== libGen) return;
  libSongs = songs;
  libBoxes = boxes;
  pruneJackets(songs);
  const paths = new Map();
  libSearchItems = new Map(songs.map((s) => {
    const b = songBox(s);
    if (!paths.has(b)) paths.set(b, boxPathOf(boxes, b).map((x) => ({ title: x.title, genre: x.genre })));
    return [s.id, { ...s, boxPath: paths.get(b) }];
  }));
  paintLibrary();
  catalogLibraryChanged();
  backfillArtists(songs.filter((s) => s.artist === undefined));
}

function libFilters() {
  const num = (id) => {
    const v = $(id).value.trim();
    return v === '' || !Number.isFinite(Number(v)) ? null : Number(v);
  };
  return {
    levelMin: num('flt-lvl-min'), levelMax: num('flt-lvl-max'),
    bpmMin: num('flt-bpm-min'), bpmMax: num('flt-bpm-max'),
    kind: $('flt-kind').value,
  };
}

const filtersActive = (f) => f.levelMin != null || f.levelMax != null || f.bpmMin != null || f.bpmMax != null || !!f.kind;
// Badge on the Filters toggle: level range, BPM range, kind, "this box" scope.
const libFilterCount = (f) => (f.levelMin != null || f.levelMax != null ? 1 : 0)
  + (f.bpmMin != null || f.bpmMax != null ? 1 : 0) + (f.kind ? 1 : 0) + ($('lib-scope').value === 'box' ? 1 : 0);

function paintLibrary() {
  const box = libraryBox();
  if (curBox && !box) curBox = null;
  const query = $('lib-search').value.trim();
  const pq = query ? searchEngine.parseQuery(query) : null;
  const hasQuery = !!pq?.terms.length;
  const filters = libFilters();
  const searching = hasQuery || filtersActive(filters);
  libMatchHints = new Map();
  $('btn-clear-filters').hidden = !filtersActive(filters);
  setFilterCount('lib-filter-count', libFilterCount(filters));
  paintCrumbs(box, searching);
  const sort = SORTS[settings.libSort] || SORTS.title;
  el.emptyHint.hidden = libSongs.length > 0 || libBoxes.length > 0;

  const aesthetic = settings.aesthetic;
  const counts = boxSongCounts();
  const boxRec = box ? libBoxes.find((b) => b.id === box) : null;
  const kids = searching ? [] : libBoxes.filter((b) => (b.parent ?? null) === box)
    .sort((a, b) => SORTS.title({ title: boxTitle(a) }, { title: boxTitle(b) }));

  // Songs in display order (what the wheel / track table / grid shows).
  let shown = [];
  let hitCount = 0;
  if (searching) {
    const scope = $('lib-scope').value === 'box' && box ? descendantIds(libBoxes, box) : null;
    let hits = libSongs.filter((s) => (!scope || scope.has(songBox(s))) && passesFilters(s, filters));
    if (hasQuery) {
      loadSearchDictionaries();
      const scores = new Map();
      hits = hits.filter((s) => {
        const { score, matchHint } = searchEngine.scoreEntry(libSearchItems.get(s.id) || s, pq, 'library');
        if (!(score > 0)) return false;
        scores.set(s, score);
        if (matchHint) libMatchHints.set(s.id, matchHint);
        return true;
      }).sort((a, b) => scores.get(b) - scores.get(a) || sort(a, b));
    } else hits.sort(sort);
    hitCount = hits.length;
    shown = hits.slice(0, libShown);
  } else {
    shown = libSongs.filter((s) => songBox(s) === box).sort(sort);
  }
  libVisibleSongs = shown;
  // Studio inspector / Arcade showcase always show a song: keep the
  // selection if it is still visible, else default to the first song.
  if (!shown.some((s) => s.id === selectedLibSongId)) {
    selectedLibSongId = shown[0]?.id ?? null;
    selectedLibChartPath = null;
  }

  const items = [];
  for (const b of kids) items.push(safeCard(() => boxCard(b, counts), null));
  for (const s of shown) items.push(safeCard(() => libSongItem(s, { pathChip: searching }), s));
  if (searching) {
    if (!hitCount) items.push(libNote('lib-empty', 'No songs match.'));
    if (hitCount > libShown) {
      const more = document.createElement('li');
      more.className = 'lib-more';
      const btn = document.createElement('button');
      btn.className = 'btn';
      btn.textContent = `Show more (${hitCount - libShown} left)`;
      btn.onclick = () => { libShown += LIB_PAGE; paintLibrary(); };
      more.append(btn);
      items.push(more);
    }
  } else if (!items.length && (libSongs.length || libBoxes.length)) {
    items.push(libNote('lib-empty', box ? 'This box is empty. Import songs while it is open, or move songs here from their ⋯ menu.' : 'Nothing here.'));
  }
  el.songList.replaceChildren(...items);

  // Modern: "Your Boxes" in the sidebar (top-level boxes; the open box's
  // root is highlighted) + a playlist-style hero inside a box.
  const rootBox = boxPathOf(libBoxes, box)[0]?.id ?? null;
  renderSidebarBoxes($('nav-boxes'), {
    boxes: libBoxes, counts, curBox: rootBox, totalSongs: libSongs.length,
    onSelectBox: (id) => libGoToBox(id),
  });
  renderBoxHero($('lib-box-hero'), {
    box: aesthetic === 'modern' && !searching ? boxRec : null,
    songCount: boxRec ? counts.total.get(boxRec.id) || 0 : 0,
    subCount: kids.length,
    onExport: (b) => exportLibrary(b.id),
    onEdit: (b) => editBox(b),
  });

  // Studio: DAW browser tree + Smart Pools (the Kind filter).
  if (aesthetic === 'studio') {
    renderDawTree($('lib-daw-tree'), {
      boxes: libBoxes, counts, curBox: box, activeKind: filters.kind, totalSongs: libSongs.length,
      onSelectBox: (id) => libGoToBox(id),
      onSelectKind: (kind) => { $('flt-kind').value = kind; libShown = LIB_PAGE; paintLibrary(); },
    });
  } else $('lib-daw-tree').replaceChildren();
  paintLibSelection();
  paintPreviewBar();
}

let libVisibleSongs = [];       // songs in the list, in display order
let selectedLibSongId = null;   // Studio inspector / Arcade showcase song
let selectedLibChartPath = null; // Arcade showcase difficulty (null = sticky tier)
let libPickedId = null;         // song the user clicked (Modern: click again to play)
let preferredLibTier = 'mas';    // GITADORA / DTXMania sticky difficulty tier

function libGoToBox(id) {
  clearSearch();
  if (catalogVisible()) closeCatalog();
  enterBox(id);
}

// ---- song jackets: the #PREIMAGE file, else a stored coverUrl (catalog banner / iTunes cover),
// else (idle Library browsing only) one iTunes album-cover lookup per song per session ----
const _jacketUrlCache = new Map(); // song id -> object URL of its #PREIMAGE, or an https cover URL
const _jacketPending = new Set();  // song ids whose #PREIMAGE load / iTunes lookup has started
const _jacketLoads = new Map();    // song id -> Promise<string|null> of its #PREIMAGE object URL
let _jacketLookupTimer = 0;

// One stored file's blob, or null (a single keyed read, not the whole song).
async function readSongFile(songId, path) {
  const db = await openDB();
  return new Promise((resolve) => {
    const r = db.transaction('files').objectStore('files').get([songId, path]);
    r.onsuccess = () => resolve(r.result?.blob || null);
    r.onerror = () => resolve(null);
  });
}

function loadPreimageUrl(song) {
  if (!_jacketLoads.has(song.id)) {
    _jacketPending.add(song.id);
    _jacketLoads.set(song.id, readSongFile(song.id, song.preimagePath).then((blob) => {
      if (!blob?.size) return null;
      const url = URL.createObjectURL(blob);
      _jacketUrlCache.set(song.id, url);
      return url;
    }).catch(() => null));
  }
  return _jacketLoads.get(song.id);
}

// Puts a resolved jacket on every rendered card / row / showcase of that song, in place, and on
// the now-previewing bar when it shows the song.
function paintSongJacket(id, url) {
  if (!url) return;
  setSongJacket(document, id, url);
  if (previewBarItem?.kind === 'lib' && previewBarItem.song.id === id) paintPreviewBar();
}

async function persistCoverUrl(id, url) {
  const live = libSongs.find((x) => x.id === id);
  if (live) live.coverUrl = url;
  try {
    await patchSong(id, (song) => { if (song.coverUrl === url) return false; song.coverUrl = url; });
  } catch (err) { console.warn('Couldn’t save the song cover', err); }
}

// The jacket URL known right now (or null); starts loading the #PREIMAGE when there is one and
// paints it once ready.
function resolveSongJacketUrl(song) {
  if (!song?.id) return null;
  const cached = _jacketUrlCache.get(song.id);
  if (cached) return cached;
  if (song.preimagePath) {
    loadPreimageUrl(song).then((url) => paintSongJacket(song.id, url));
  }
  return safeUrl(song.coverUrl);
}

// Same, awaiting the #PREIMAGE load (Player Stage).
async function songJacketUrl(song) {
  if (!song?.id) return null;
  if (_jacketUrlCache.has(song.id)) return _jacketUrlCache.get(song.id);
  if (song.preimagePath) {
    const url = await loadPreimageUrl(song);
    if (url) return url;
  }
  return safeUrl(song.coverUrl);
}

// The Arcade showcase song has no jacket at all: after it stays selected a moment on the
// Library, look up its iTunes album cover once and keep it. Songs without an artist are
// skipped (a title-only match is too often someone else's song).
function scheduleJacketLookup(song) {
  clearTimeout(_jacketLookupTimer);
  if (!song?.id || song.preimagePath || safeUrl(song.coverUrl) || _jacketPending.has(song.id)) return;
  if (!String(song.artist || '').trim()) return;
  _jacketLookupTimer = setTimeout(() => {
    if (song.id !== selectedLibSongId || el.screenSelect.hidden || _jacketPending.has(song.id)) return;
    _jacketPending.add(song.id);
    const query = { title: song.title, artist: song.artist, genre: song.genre, charter: song.charter, album: song.album };
    lookupItunesArtwork(query).then(async (url) => {
      url = safeUrl(url);
      if (!url) return;
      _jacketUrlCache.set(song.id, url);
      await persistCoverUrl(song.id, url);
      paintSongJacket(song.id, url);
    }).catch(() => {});
  }, 800);
}

// Drops (and revokes) jackets of songs that are gone.
function pruneJackets(songs) {
  const ids = new Set(songs.map((s) => s.id));
  for (const [id, url] of _jacketUrlCache) {
    if (ids.has(id)) continue;
    if (url.startsWith('blob:')) URL.revokeObjectURL(url);
    _jacketUrlCache.delete(id);
    _jacketLoads.delete(id);
    _jacketPending.delete(id);
  }
}

function libSongItem(s, { pathChip = false } = {}) {
  const hint = pathChip ? libMatchHints.get(s.id) : null;
  return renderSongItem(s, settings.aesthetic, {
    jacketUrl: resolveSongJacketUrl(s),
    pathChip,
    boxPathText: pathChip ? boxPathText(songBox(s)) : '',
    matchHint: hint ? matchHintBadge(hint) : null,
    // Modern has no default selection: only a song the user clicked.
    selected: s.id === (settings.aesthetic === 'modern' ? libPickedId : selectedLibSongId),
    previewing: s.id === libPreviewId,
    preferredTier: settings.aesthetic === 'arcade' ? preferredLibTier : null,
    fmtSize, fmtLevel, songInfoText,
    onOpenChart: openChartFromLibrary,
    onSelectSong: (song) => selectLibSong(song.id),
    onPreviewSong: (song, opts) => toggleLibPreview(song, opts),
    onMenu: showCardMenu,
    onOpenBox: (song) => { clearSearch(); enterBox(songBox(song)); },
    // Clicking the selected row / card plays the picked difficulty.
    onPlaySelected: (song) => {
      const d = settings.aesthetic === 'arcade' ? selectedLibChart(song) : pickedChart(song);
      if (d) openChartFromLibrary(song, d);
    },
    onPickChart: pickLibChart,
  });
}

// ---- Modern: the picked song's difficulty (pills on its card and in the bar) ----

let libPick = null; // { id, path }: the exact chart picked for a song

function pickedChart(song) {
  return (libPick?.id === song.id && song.dtxs?.find((d) => d.path === libPick.path))
    || chartForTier(song, settings.libTier)?.d || null;
}

// A level pill was clicked: a new song is also selected and previewed; on the
// current one only the difficulty changes (its clip is left as it is).
function pickLibChart(song, d) {
  const isNew = libPickedId !== song.id;
  libPick = { id: song.id, path: d.path };
  settings.libTier = tieredCharts(song).find((c) => c.d.path === d.path)?.tier || null;
  saveSettings();
  selectLibSong(song.id);
  if (isNew) toggleLibPreview(song, { toggle: false });
}

function paintPickedPills(song) {
  const path = song ? pickedChart(song)?.path : null;
  for (const chip of el.songList.querySelectorAll('.song-card .modern-lv-chip')) {
    const on = !!song && chip.dataset.path === path && chip.closest('li').dataset.songId === String(song.id);
    if ((chip.getAttribute('aria-pressed') === 'true') === on) continue;
    chip.setAttribute('aria-pressed', String(on));
    chip.title = chip.title.replace(/^(Select|Play) /, on ? 'Play ' : 'Select '); // what a click does now
    chip.setAttribute('aria-label', chip.title);
  }
  for (const chip of $('pvb-levels').querySelectorAll('button')) {
    const on = chip.dataset.path === path;
    chip.setAttribute('aria-pressed', String(on));
    if (on) { // keep it in view when the row scrolls
      const box = chip.parentElement;
      if (chip.offsetLeft < box.scrollLeft) box.scrollLeft = chip.offsetLeft - 4;
      else if (chip.offsetLeft + chip.offsetWidth > box.scrollLeft + box.clientWidth) box.scrollLeft = chip.offsetLeft + chip.offsetWidth - box.clientWidth + 4;
    }
  }
}

// × on the bar: no song is picked any more.
function clearLibPick() {
  libPickedId = null;
  for (const li of el.songList.querySelectorAll(':scope > li.song-card.is-selected')) li.classList.remove('is-selected');
  paintSongOptions();
}

const selectedLibSong = () => libVisibleSongs.find((s) => s.id === selectedLibSongId) || null;

// The difficulty the Arcade showcase has active: the explicitly picked chart,
// else the song's chart matching the sticky preferredLibTier (or closest tier).
function selectedLibChart(song) {
  if (!song?.dtxs?.length) return null;
  const picked = selectedLibChartPath && song.dtxs.find((d) => d.path === selectedLibChartPath);
  if (picked) return picked;
  return chartForTier(song, preferredLibTier)?.d || song.dtxs[0];
}

// Updates every visible Arcade wheel row's level badge when the sticky tier changes.
function paintLibWheelTiers() {
  if (settings.aesthetic !== 'arcade') return;
  const byId = new Map(libVisibleSongs.map((s) => [s.id, s]));
  for (const li of el.songList.querySelectorAll(':scope > li.arcade-row[data-song-id]')) {
    const s = byId.get(li.dataset.songId);
    if (s) updateArcadeRowTier(li, s, preferredLibTier, fmtLevel);
  }
}

// Moves the selection without rebuilding the list (keeps scroll & focus).
function selectLibSong(id, { chartPath = null, reveal = false } = {}) {
  const prevTier = preferredLibTier;
  if (id !== selectedLibSongId) selectedLibChartPath = chartPath;
  else if (chartPath) selectedLibChartPath = chartPath;
  selectedLibSongId = id;
  libPickedId = id;
  if (chartPath) {
    const song = libVisibleSongs.find((s) => s.id === id);
    const idx = song?.dtxs ? song.dtxs.findIndex((d) => d.path === chartPath) : -1;
    if (idx >= 0) {
      const d = song.dtxs[idx];
      preferredLibTier = diffTier(d.label || d.title || '', idx);
    }
  }
  for (const li of el.songList.querySelectorAll(':scope > li[data-song-id]')) {
    const on = li.dataset.songId === id;
    li.classList.toggle('is-selected', on);
    if (li.hasAttribute('aria-selected')) li.setAttribute('aria-selected', String(on));
    if (on && reveal) {
      li.scrollIntoView({ block: 'nearest' });
      li.focus({ preventScroll: true });
    }
  }
  if (preferredLibTier !== prevTier) paintLibWheelTiers();
  paintLibSelection();
  paintPreviewBar();
}

// Studio inspector + Arcade showcase for the selected song.
function paintLibSelection() {
  const aesthetic = settings.aesthetic;
  // The panes are rebuilt around the song options: whoever types in them keeps the focus.
  const focused = songOpts.root.contains(document.activeElement) ? document.activeElement : null;
  const song = aesthetic === 'modern' ? null : selectedLibSong();
  if (aesthetic === 'studio') {
    renderDawInspector($('lib-daw-inspector'), {
      song, boxPath: song ? boxPathText(songBox(song)) : '', fmtSize, fmtLevel, songInfoText,
      onPlayChart: openChartFromLibrary, onMenu: showCardMenu,
      onImage: openChartViewerFromLibrary, onPdf: exportChartPdfFromLibrary, onExportZip: exportSongZip,
      previewing: !!song && song.id === libPreviewId, onPreview: (s) => toggleLibPreview(s),
    });
  } else $('lib-daw-inspector').replaceChildren();
  if (aesthetic === 'arcade') {
    scheduleJacketLookup(song);
    renderArcadeShowcase($('lib-arcade-showcase'), {
      song, selectedChartPath: song ? selectedLibChart(song)?.path ?? null : null,
      jacketUrl: resolveSongJacketUrl(song),
      hasPreimageSkin: hasMenuPreimage(),
      fmtSize, fmtLevel, songInfoText,
      onSelectChart: (s, d) => selectLibSong(s.id, { chartPath: d.path }),
      onPlay: openChartFromLibrary, onMenu: showCardMenu,
      onImage: openChartViewerFromLibrary, onPdf: exportChartPdfFromLibrary,
      previewing: !!song && song.id === libPreviewId, onPreview: (s) => toggleLibPreview(s),
      onOptions: () => togglePopover('song-options-panel'),
    });
  } else $('lib-arcade-showcase').replaceChildren();
  paintSongOptions();
  if (focused?.isConnected && focused !== document.activeElement) focused.focus({ preventScroll: true });
}

// GITADORA music-select keys (Arcade, on the Library): ↑/↓ move through the
// wheel, ←/→ pick the difficulty, Enter plays it.
function arcadeLibraryKey(e) {
  if (settings.aesthetic !== 'arcade' || el.screenSelect.hidden) return false;
  if (e.metaKey || e.ctrlKey || e.altKey || openMenu) return false;
  const t = e.target;
  if (/^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName) || t.isContentEditable || document.querySelector('dialog[open]')) return false;
  const songs = libVisibleSongs;
  if (!songs.length) return false;
  const i = songs.findIndex((s) => s.id === selectedLibSongId);
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    const step = e.key === 'ArrowDown' ? 1 : -1;
    const j = i < 0 ? 0 : Math.max(0, Math.min(songs.length - 1, i + step));
    selectLibSong(songs[j].id, { reveal: true });
    return true;
  }
  const song = songs[i];
  if (!song) return false;
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    const list = song.dtxs || [];
    if (list.length < 2) return true;
    const cur = list.indexOf(selectedLibChart(song));
    const j = (cur + (e.key === 'ArrowRight' ? 1 : -1) + list.length) % list.length;
    selectLibSong(song.id, { chartPath: list[j].path });
    return true;
  }
  if (e.key === 'Enter') {
    // Buttons (showcase tiles, menus, box bars) keep their own Enter.
    if (t !== document.body && t !== document.documentElement && !t.classList?.contains('arcade-row')) return false;
    const d = selectedLibChart(song);
    if (d) openChartFromLibrary(song, d);
    return true;
  }
  return false;
}
// Capture phase: runs before the wheel rows' own Enter (hardest chart).
document.addEventListener('keydown', (e) => {
  if (arcadeLibraryKey(e)) {
    e.preventDefault();
    e.stopPropagation();
  }
}, true);

function matchHintBadge(hint) {
  const b = document.createElement('span');
  b.className = 'cat-match-hint';
  b.textContent = `↳ ${hint}`;
  b.title = `Matched ${hint}`;
  return b;
}

function libNote(cls, text) {
  const li = document.createElement('li');
  li.className = cls;
  li.textContent = text;
  return li;
}

// A card that fails to build becomes a "damaged" card with Delete, so one
// bad record can't hide the rest of the list.
function safeCard(build, song) {
  try {
    return build();
  } catch (err) {
    console.error('card failed', song?.id, err);
    const li = document.createElement('li');
    li.className = 'song-card damaged';
    const head = document.createElement('div');
    head.className = 'song-head';
    const title = document.createElement('span');
    title.className = 'song-title';
    title.textContent = `${song?.title || 'Unknown item'} (damaged)`;
    head.append(title);
    if (song?.id) {
      const menuBtn = cardMenuButton((btn) => showMenu(btn, `song:${song.id}`, [
        { label: 'Delete…', icon: 'trash', danger: true, fn: () => removeSong(song) },
      ]));
      head.append(menuBtn);
    }
    const meta = document.createElement('div');
    meta.className = 'song-meta';
    meta.textContent = 'This entry couldn’t be shown.';
    li.append(cardArt(song?.title || '?', 'x'), head, meta);
    return li;
  }
}

// Generated artwork tile: hue from the title, a sprite icon, optional badge.
function cardArt(seed, iconName, badge = '') {
  const art = document.createElement('div');
  art.className = 'art';
  let h = 0;
  for (const ch of String(seed)) h = (h * 31 + ch.codePointAt(0)) % 360;
  art.style.setProperty('--art-hue', String(h));
  art.append(icon(iconName));
  if (badge) {
    const b = document.createElement('span');
    b.className = 'art-badges';
    const t = document.createElement('span');
    t.className = 'badge';
    t.textContent = badge;
    b.append(t);
    art.append(b);
  }
  return art;
}

function cardMenuButton(open) {
  const b = document.createElement('button');
  b.type = 'button';
  b.className = 'btn btn-ghost btn-icon btn-sm card-menu-btn';
  b.title = 'More actions';
  b.setAttribute('aria-label', 'More actions');
  b.setAttribute('aria-haspopup', 'menu');
  b.append(icon('more'));
  b.onclick = (e) => { e.stopPropagation(); open(b); };
  return b;
}

function paintCrumbs(box, searching) {
  const nav = $('lib-crumbs');
  const parts = [];
  const trail = [{ id: null, title: 'Library' }, ...boxPathOf(libBoxes, box).map((b) => ({ id: b.id, title: boxTitle(b) }))];
  trail.forEach((c, i) => {
    if (i) {
      const sep = document.createElement('span');
      sep.className = 'crumb-sep';
      sep.textContent = '›';
      parts.push(sep);
    }
    if (i === trail.length - 1 && !searching) {
      const here = document.createElement('span');
      here.className = 'crumb-here';
      here.textContent = c.title;
      parts.push(here);
    } else {
      const b = document.createElement('button');
      b.textContent = c.title;
      b.onclick = () => { clearSearch(); enterBox(c.id); };
      parts.push(b);
    }
  });
  if (searching) {
    const sep = document.createElement('span');
    sep.className = 'crumb-sep';
    sep.textContent = '›';
    const here = document.createElement('span');
    here.className = 'crumb-here';
    here.textContent = 'Search';
    parts.push(sep, here);
  }
  nav.replaceChildren(...parts);
}

// Songs in each box including its sub-boxes.
function boxSongCounts() {
  const direct = new Map();
  for (const s of libSongs) {
    const b = songBox(s);
    direct.set(b, (direct.get(b) || 0) + 1);
  }
  const total = new Map();
  const kids = new Map();
  for (const b of libBoxes) {
    const p = b.parent ?? null;
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push(b.id);
  }
  const visit = (id, seen) => {
    if (total.has(id)) return total.get(id);
    if (seen.has(id)) return 0;
    seen.add(id);
    let n = direct.get(id) || 0;
    for (const k of kids.get(id) || []) n += visit(k, seen);
    total.set(id, n);
    return n;
  };
  for (const b of libBoxes) visit(b.id, new Set());
  return { total, kids };
}

function boxCard(b, counts) {
  const li = document.createElement('li');
  li.className = 'box-card';
  if (b.color) li.style.setProperty('--box-color', b.color);
  li.tabIndex = 0;
  li.setAttribute('role', 'button');
  const head = document.createElement('div');
  head.className = 'song-head';
  const title = document.createElement('span');
  title.className = 'song-title';
  title.textContent = boxTitle(b);
  title.title = boxTitle(b);
  const menuBtn = cardMenuButton((btn) => showBoxMenu(btn, b));
  head.append(title, menuBtn);
  const meta = document.createElement('div');
  meta.className = 'song-meta';
  const n = counts.total.get(b.id) || 0;
  const sub = (counts.kids.get(b.id) || []).length;
  meta.textContent = [b.genre, `${n} song${n === 1 ? '' : 's'}`, sub ? `${sub} box${sub === 1 ? '' : 'es'}` : '']
    .filter(Boolean).join(' · ');
  li.append(cardArt(boxTitle(b), 'folder'), head, meta);
  if (b.comment) {
    const c = document.createElement('div');
    c.className = 'song-meta';
    c.textContent = b.comment;
    li.append(c);
  }
  li.onclick = () => enterBox(b.id);
  li.onkeydown = (e) => { if (e.key === 'Enter' && e.target === li) enterBox(b.id); };
  return li;
}

async function removeSong(song) {
  if (!(await confirmDialog(`“${song.title}” and its charts, audio and settings will be removed from this browser.`, {
    title: 'Delete song?', okLabel: 'Delete', danger: true,
  }))) return;
  await deleteSong(song.id);
  let pruned = false;
  for (const key of Object.keys(chartOffsets)) {
    if (key.startsWith(song.id + '::')) { delete chartOffsets[key]; pruned = true; }
  }
  if (pruned) localStorage.setItem(CHART_OFFSETS_KEY, JSON.stringify(chartOffsets));
  renderSongList();
}

// Open from a card with the record as stored now, not the card's copy (it
// may predate an attach, alignment or other change).
async function openChartFromLibrary(song, chartInfo) {
  await flushSongEdits(); // a value changed just before Play counts
  const fresh = await getSong(song.id).catch(() => null);
  if (!fresh) {
    notify('This song is no longer in the library.');
    renderSongList();
    return;
  }
  opening = new Promise((r) => { opened = r; });
  openChart(fresh, fresh.dtxs.find((d) => d.path === chartInfo.path) || chartInfo);
}

const fmtBpm = (b) => String(Math.round(b * 100) / 100);

// "Artist · BPM 140" (or a range when the charts disagree).
function songInfoText(song) {
  const bits = [];
  if (song.artist) bits.push(song.artist);
  const bpms = song.dtxs.map((d) => d.bpm).filter((b) => Number.isFinite(b) && b > 0);
  if (bpms.length) {
    const lo = Math.min(...bpms), hi = Math.max(...bpms);
    bits.push(Math.abs(hi - lo) < 0.005 ? `BPM ${fmtBpm(lo)}` : `BPM ${fmtBpm(lo)}–${fmtBpm(hi)}`);
  }
  return bits.join(' · ');
}

// Songs imported before artists were stored: read it from the first chart's
// header once and save only that field (patchSong edits the stored record,
// so a slow pass can't overwrite newer changes or bring back a deleted song).
const backfilling = new Set();
async function backfillArtists(list) {
  for (const song of list) {
    if (backfilling.has(song.id)) continue;
    backfilling.add(song.id);
    try {
      const files = await getSongFiles(song.id);
      const blob = files.find((f) => f.path === song.dtxs[0]?.path)?.blob;
      let artist = '';
      if (blob) artist = parseDTX(await readText(blob), { headersOnly: true }).artist || '';
      const saved = await patchSong(song.id, (s) => {
        if (s.artist !== undefined) return false;
        s.artist = artist;
      });
      const now = saved?.artist ?? artist;
      const cached = libSongs.find((s) => s.id === song.id);
      if (cached) cached.artist = now;
      for (const info of el.songList.querySelectorAll('.song-info')) {
        if (info.dataset.songId !== song.id) continue;
        info.textContent = songInfoText({ ...song, artist: now });
        info.title = info.textContent;
        info.hidden = !info.textContent;
      }
      if (song.id === selectedLibSongId) paintLibSelection();
    } catch (err) {
      console.warn('artist backfill failed', song.id, err);
    }
    backfilling.delete(song.id);
  }
}

// ---- search & filters ----

function clearSearch() {
  $('lib-search').value = '';
  libShown = LIB_PAGE;
}

let searchTimer = null;
$('lib-search').addEventListener('input', () => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => { libShown = LIB_PAGE; paintLibrary(); }, 120);
});
$('lib-search').addEventListener('keydown', (e) => {
  if (e.key === 'Escape') {
    e.stopPropagation();
    if ($('lib-search').value) { clearSearch(); paintLibrary(); } else $('lib-search').blur();
  }
});
for (const id of ['lib-scope', 'flt-kind', 'flt-lvl-min', 'flt-lvl-max', 'flt-bpm-min', 'flt-bpm-max']) {
  $(id).addEventListener('input', () => { libShown = LIB_PAGE; paintLibrary(); });
}
$('lib-sort').value = SORTS[settings.libSort] ? settings.libSort : 'title';
$('lib-sort').addEventListener('change', () => {
  settings.libSort = $('lib-sort').value;
  saveSettings();
  paintLibrary();
});
$('btn-clear-filters').onclick = () => {
  for (const id of ['flt-lvl-min', 'flt-lvl-max', 'flt-bpm-min', 'flt-bpm-max']) $(id).value = '';
  $('flt-kind').value = '';
  paintLibrary();
};

// Grid / List view (persisted in settings.libView).
function applyLibView() {
  const list = settings.libView === 'list';
  el.songList.dataset.view = list ? 'list' : 'grid';
  $('lib-view-grid').setAttribute('aria-pressed', String(!list));
  $('lib-view-list').setAttribute('aria-pressed', String(list));
}
for (const [id, view] of [['lib-view-grid', 'grid'], ['lib-view-list', 'list']]) {
  $(id).onclick = () => {
    settings.libView = view;
    saveSettings();
    applyLibView();
  };
}

// ---- boxes: create, edit, move, delete ----

function askBox(heading, init = {}) {
  const dlg = $('box-dialog');
  $('box-dialog-title').textContent = heading;
  $('box-title').value = init.title || '';
  $('box-genre').value = init.genre || '';
  const hex = /^#[0-9a-f]{6}$/i.test(init.color || '') ? init.color : '#ffffff';
  $('box-color').value = hex;
  $('box-color-on').checked = !!init.color;
  $('box-color').oninput = () => { $('box-color-on').checked = true; };
  return new Promise((resolve) => {
    dlg.onclose = () => {
      if (dlg.returnValue !== 'ok') { resolve(null); return; }
      resolve({
        title: $('box-title').value.trim(),
        genre: $('box-genre').value.trim(),
        // Keep a named colour (box.def allows "White") unless it was changed.
        color: $('box-color-on').checked
          ? ($('box-color').value.toLowerCase() === hex.toLowerCase() && init.color ? init.color : $('box-color').value)
          : '',
      });
    };
    dlg.returnValue = '';
    dlg.showModal();
  });
}

$('btn-new-box').onclick = async () => {
  const v = await askBox('New box');
  if (!v?.title) return;
  const parent = libraryBox();
  await updateBoxes((list) => {
    list.push({ id: newId(), parent, title: v.title, genre: v.genre, color: v.color, comment: '', artist: '', folder: '', def: '', addedAt: Date.now() });
  });
  await renderSongList();
};

async function editBox(b) {
  const v = await askBox('Edit box', b);
  if (!v?.title) return;
  await updateBoxes((list) => {
    const x = list.find((y) => y.id === b.id);
    if (!x) return false;
    Object.assign(x, v);
  });
  await renderSongList();
}

// Pick a destination box. disabled: box ids that can't be chosen.
function pickBox(heading, disabled = new Set(), here = null) {
  const dlg = $('move-dialog');
  $('move-dialog-title').textContent = heading;
  const ul = $('move-tree');
  const kids = new Map();
  for (const b of libBoxes) {
    const p = b.parent && libBoxes.some((x) => x.id === b.parent) ? b.parent : null;
    if (!kids.has(p)) kids.set(p, []);
    kids.get(p).push(b);
  }
  const rows = [];
  return new Promise((resolve) => {
    const add = (id, label, depth) => {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.textContent = label;
      btn.style.paddingLeft = `${8 + depth * 18}px`;
      btn.disabled = disabled.has(id);
      if (id === here) { btn.classList.add('here'); btn.textContent += ' (current)'; btn.disabled = true; }
      btn.onclick = () => { resolve({ id }); dlg.onclose = null; dlg.close(); };
      li.append(btn);
      rows.push(li);
    };
    const walk = (p, depth, seen) => {
      for (const b of (kids.get(p) || []).sort((x, y) => SORTS.title({ title: boxTitle(x) }, { title: boxTitle(y) }))) {
        if (seen.has(b.id)) continue;
        seen.add(b.id);
        add(b.id, `▸ ${boxTitle(b)}`, depth);
        walk(b.id, depth + 1, seen);
      }
    };
    add(null, 'Library (top level)', 0);
    walk(null, 1, new Set());
    ul.replaceChildren(...rows);
    dlg.onclose = () => resolve(null);
    dlg.showModal();
  });
}

async function moveSong(song) {
  const dest = await pickBox(`Move “${song.title}” to…`, new Set(), songBox(song));
  if (!dest) return;
  await patchSong(song.id, (s) => { s.box = dest.id; });
  await renderSongList();
}

async function moveBox(b) {
  const banned = descendantIds(libBoxes, b.id);
  const dest = await pickBox(`Move box “${boxTitle(b)}” to…`, banned, b.parent ?? null);
  if (!dest) return;
  await updateBoxes((list) => {
    const x = list.find((y) => y.id === b.id);
    if (!x || descendantIds(list, b.id).has(dest.id)) return false; // never into itself
    x.parent = dest.id;
  });
  await renderSongList();
}

// Delete a box. withContents: also delete every song and box inside it;
// otherwise they move up to the box's parent.
async function deleteBox(b, withContents) {
  const ids = descendantIds(libBoxes, b.id);
  const inside = libSongs.filter((s) => ids.has(songBox(s)));
  const direct = libSongs.filter((s) => songBox(s) === b.id);
  const parent = b.parent && libBoxes.some((x) => x.id === b.parent) ? b.parent : null;
  const where = parent ? `“${boxTitle(libBoxes.find((x) => x.id === parent))}”` : 'the top level';
  const msg = withContents
    ? `Delete the box “${boxTitle(b)}” and everything in it: ${inside.length} song${inside.length === 1 ? '' : 's'}`
      + ` and ${ids.size - 1} box${ids.size - 1 === 1 ? '' : 'es'}? This can’t be undone.`
    : `Delete the box “${boxTitle(b)}”? Its songs and boxes move to ${where}.`;
  if (!(await confirmDialog(msg, { title: 'Delete box?', okLabel: 'Delete', danger: true }))) return;
  try {
    showOverlay('Deleting…');
    if (withContents) {
      for (let i = 0; i < inside.length; i++) {
        el.overlayText.textContent = `Deleting ${i + 1} / ${inside.length}…`;
        await deleteSong(inside[i].id);
      }
      await updateBoxes((list) => {
        const all = descendantIds(list, b.id);
        for (let i = list.length - 1; i >= 0; i--) if (all.has(list[i].id)) list.splice(i, 1);
      });
    } else {
      for (const s of direct) await patchSong(s.id, (x) => { x.box = parent; });
      await updateBoxes((list) => {
        const i = list.findIndex((x) => x.id === b.id);
        if (i < 0) return false;
        list.splice(i, 1);
        for (const x of list) if (x.parent === b.id) x.parent = parent;
      });
    }
  } catch (err) {
    console.error(err);
    notify(`Failed to delete the box:\n${err.message}`);
  }
  hideOverlay();
  if (curBox && !libBoxes.some((x) => x.id === curBox && !ids.has(x.id))) curBox = parent;
  if (ids.has(curBox)) enterBox(parent);
  await renderSongList();
}

// ⋯ menus. items: [{ label, icon?, fn, title?, danger? } | 'sep']. A second
// click on the same ⋯ (same key) toggles the menu closed.
function showMenu(btn, key, items) {
  const reopen = openMenu?.dataset.key !== key;
  closeCardMenu();
  if (!reopen) return;
  const menu = document.createElement('div');
  menu.className = 'popover menu card-menu';
  menu.setAttribute('role', 'menu');
  menu.dataset.key = key;
  for (const it of items) {
    if (it === 'sep') {
      const s = document.createElement('div');
      s.className = 'menu-sep';
      s.setAttribute('role', 'separator');
      menu.append(s);
      continue;
    }
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `menu-item card-menu-item${it.danger ? ' is-danger' : ''}`;
    b.setAttribute('role', 'menuitem');
    if (it.icon) b.append(icon(it.icon));
    const t = document.createElement('span');
    t.className = 'menu-label';
    t.textContent = it.label;
    b.append(t);
    if (it.title) b.title = it.title;
    b.onclick = () => { closeCardMenu(); it.fn(); };
    menu.append(b);
  }
  menu.addEventListener('keydown', (e) => {
    const list = [...menu.querySelectorAll('[role="menuitem"]')];
    const i = list.indexOf(document.activeElement);
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      list[(i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]?.focus();
    }
  });
  btn.setAttribute('aria-expanded', 'true');
  menu.opener = btn;
  placeMenu(menu, btn);
  menu.querySelector('[role="menuitem"]')?.focus({ preventScroll: true });
}

function showBoxMenu(btn, b) {
  showMenu(btn, `box:${b.id}`, [
    { label: 'Edit…', icon: 'sliders', fn: () => editBox(b) },
    { label: 'Move to…', icon: 'folder', fn: () => moveBox(b) },
    { label: 'Export', icon: 'export', fn: () => exportLibrary(b.id), title: 'Download this box with its songs as DTXMania folders' },
    'sep',
    { label: 'Delete box (keep songs)…', icon: 'trash', danger: true, fn: () => deleteBox(b, false) },
    { label: 'Delete box and its songs…', icon: 'trash', danger: true, fn: () => deleteBox(b, true) },
  ]);
}

function placeMenu(menu, btn) {
  const r = btn.getBoundingClientRect();
  menu.style.position = 'fixed';
  document.body.append(menu);
  const h = menu.offsetHeight;
  const w = menu.offsetWidth || 240;
  const below = r.bottom + 4 + h <= window.innerHeight;
  menu.style.top = `${below ? r.bottom + 4 : Math.max(8, r.top - 4 - h)}px`;
  menu.style.left = `${Math.max(8, Math.min(r.right - w, window.innerWidth - w - 8))}px`;
  openMenu = menu;
}

$('btn-export-lib').onclick = () => exportLibrary(libraryBox());

// ---- song card menu ----

let openMenu = null;

function closeCardMenu() {
  openMenu?.opener?.setAttribute('aria-expanded', 'false');
  openMenu?.remove();
  openMenu = null;
}

// Clicking anywhere else closes an open ⋯ menu.
document.addEventListener('pointerdown', (e) => {
  if (openMenu && !openMenu.contains(e.target) && !openMenu.opener?.contains(e.target)) closeCardMenu();
});

function showCardMenu(btn, song) {
  const items = [
    { label: 'Move to…', icon: 'folder', fn: () => moveSong(song) },
    {
      label: 'Export ZIP', icon: 'download', fn: () => exportSongZip(song),
      title: song.source === 'guitarpro'
        ? 'Download the generated DTX charts with their sounds, recording and the original Guitar Pro file'
        : 'Download this song as a DTX package',
    },
  ];
  for (const d of song.dtxs) {
    const name = d.label || d.title || basename(d.path);
    items.push(
      { label: `Chart image — ${name}`, icon: 'image', fn: () => openChartViewerFromLibrary(song, d) },
      { label: `Export PDF — ${name}`, icon: 'file-text', fn: () => exportChartPdfFromLibrary(song, d) },
    );
  }
  items.push('sep', { label: 'Delete…', icon: 'trash', danger: true, fn: () => removeSong(song) });
  showMenu(btn, `song:${song.id}`, items);
}

const safeFileName = (s, fallback) => (s || '').replace(/[\\/:*?"<>|]+/g, '_').trim().slice(0, 120) || fallback;

function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}

// The song's stored files under one top folder, re-importable via Import ZIP.
async function exportSongZip(song) {
  try {
    showOverlay('Building ZIP…');
    const folder = safeFileName(song.title, 'song');
    const files = await getSongFiles(song.id);
    if (!files.length) throw new Error('No files stored for this song.');
    // Generated Guitar Pro charts reference the stored paths (a recording's
    // origPath is the user's file name), so use those; DTX packages keep
    // their original names and case.
    const gp = song.source === 'guitarpro';
    const blob = await createZip(files.map((f) => ({
      name: `${folder}/${((gp ? f.path : f.origPath) || f.path).replace(/^\/+/, '')}`,
      blob: f.blob,
    })));
    downloadBlob(blob, `${folder}.zip`);
  } catch (err) {
    console.error(err);
    notify(`Failed to export ZIP:\n${err.message}`);
  }
  hideOverlay();
}

// ---- library export ----

// The whole library (rootId null) or one box as DTXMania folders: every box
// becomes a folder with a box.def, every song its folder inside it. Files
// stay Blob references, so nothing is held in memory whole.
// Returns { top, entries: [{ name, blob }] }.
async function buildLibraryExport(rootId) {
  const [songs, boxes] = await Promise.all([listSongs(), getBoxes()]);
  const byId = new Map(boxes.map((b) => [b.id, b]));
  const parentOf = (b) => (b.parent && byId.has(b.parent) ? b.parent : null);
  const inScope = rootId ? descendantIds(boxes, rootId) : null;

  const used = new Map(); // folder path -> Set of lowercased child names
  const uniqueChild = (dir, name) => {
    if (!used.has(dir)) used.set(dir, new Set());
    const set = used.get(dir);
    let n = name, k = 2;
    while (set.has(n.toLowerCase())) n = `${name} (${k++})`;
    set.add(n.toLowerCase());
    return n;
  };
  const boxFolderName = (b) => safeFileName(b.folder || boxTitle(b), 'Box');

  const top = rootId ? boxFolderName(byId.get(rootId)) : 'DTX Library';
  const dirs = new Map();
  const dirOf = (id) => {
    if (id === (rootId ?? null)) return top;
    if (dirs.has(id)) return dirs.get(id);
    const b = byId.get(id);
    const parentDir = dirOf(parentOf(b));
    const d = `${parentDir}/${uniqueChild(parentDir, boxFolderName(b))}`;
    dirs.set(id, d);
    return d;
  };

  const entries = [];
  const sortedBoxes = [...boxes].sort((a, b) => SORTS.title({ title: boxTitle(a) }, { title: boxTitle(b) }));
  for (const b of sortedBoxes) {
    if (inScope && !inScope.has(b.id)) continue;
    const text = writeBoxDef(b.def, { title: boxTitle(b), genre: b.genre || '', color: b.color || '', comment: b.comment || '', artist: b.artist || '' });
    entries.push({ name: `${dirOf(b.id)}/box.def`, blob: new Blob([encodeShiftJIS(text)]) });
  }

  // Song files. Identical paths (shared sounds, a set.def with several
  // songs) are written once; a different file at a taken path moves the
  // song to a renamed folder.
  const written = new Map(); // lowercased name -> size
  for (const song of songs.sort(SORTS.title)) {
    const box = song.box && byId.has(song.box) ? song.box : null;
    if (inScope && !inScope.has(box)) continue;
    const dir = dirOf(box);
    const files = await getSongFiles(song.id);
    if (!files.length) continue;
    const gp = song.source === 'guitarpro';
    let rel = files.map((f) => ((gp ? f.path : f.origPath) || f.path).replace(/^\/+/, ''));
    // Songs imported with their folder keep it; others (older imports, Guitar
    // Pro, single songs from a ZIP root) get one named after the title
    // unless their files already share a top folder.
    const tops = new Set(rel.map((r) => (r.includes('/') ? r.split('/')[0].toLowerCase() : '')));
    const hasFolder = (typeof song.folder === 'string' && song.folder !== '') || (tops.size === 1 && !tops.has(''));
    let prefix = hasFolder ? '' : `${uniqueChild(dir, safeFileName(song.title, 'Song'))}/`;
    const clash = () => rel.some((r) => {
      const size = written.get(`${dir}/${prefix}${r}`.toLowerCase());
      return size !== undefined && size !== files[rel.indexOf(r)].blob.size;
    });
    if (clash()) {
      const first = hasFolder ? rel[0].split('/')[0] : safeFileName(song.title, 'Song');
      const renamed = uniqueChild(dir, first);
      if (hasFolder) rel = rel.map((r) => (r.split('/')[0].toLowerCase() === first.toLowerCase() ? renamed + r.slice(first.length) : r));
      else prefix = `${renamed}/`;
    }
    files.forEach((f, i) => {
      const name = `${dir}/${prefix}${rel[i]}`;
      if (written.has(name.toLowerCase())) return;
      written.set(name.toLowerCase(), f.blob.size);
      entries.push({ name, blob: f.blob });
    });
  }
  return { top, entries };
}

async function writeToFolder(root, entries) {
  const dirCache = new Map([['', root]]);
  const dirHandle = async (path) => {
    if (dirCache.has(path)) return dirCache.get(path);
    const parent = await dirHandle(dirname(path));
    const h = await parent.getDirectoryHandle(basename(path), { create: true });
    dirCache.set(path, h);
    return h;
  };
  for (let i = 0; i < entries.length; i++) {
    el.overlayText.textContent = `Writing ${i + 1} / ${entries.length}…`;
    const { name, blob } = entries[i];
    const dir = await dirHandle(dirname(name));
    const fh = await dir.getFileHandle(basename(name), { create: true });
    const w = await fh.createWritable();
    await w.write(blob);
    await w.close();
  }
}

async function exportLibrary(rootId) {
  const what = rootId ? `the box “${boxTitle(libBoxes.find((b) => b.id === rootId) || {})}”` : 'the whole library';
  // Chromium can write a real folder tree; elsewhere it's a ZIP.
  let folder = null;
  if (window.showDirectoryPicker) {
    const asFolder = await confirmDialog(`Save ${what} into a folder you choose (for DTXMania's Songs folder), or download it as a ZIP.`, {
      title: 'Export', okLabel: 'Choose folder…', cancelLabel: 'Download ZIP',
    });
    if (asFolder) {
      try {
        folder = await window.showDirectoryPicker({ mode: 'readwrite' });
      } catch (err) {
        if (err?.name === 'AbortError') return;
        throw err;
      }
    }
  }
  try {
    showOverlay('Collecting files…');
    const { top, entries } = await buildLibraryExport(rootId);
    if (!entries.length) throw new Error('There is nothing to export here.');
    if (folder) {
      await writeToFolder(folder, entries);
      hideOverlay();
      notify(`Exported ${entries.length} files into “${folder.name}/${top}”.`);
    } else {
      const zip = await createZip(entries, {
        onProgress: (i, n) => { el.overlayText.textContent = `Building ZIP… ${i} / ${n}`; },
      });
      downloadBlob(zip, `${top}.zip`);
    }
  } catch (err) {
    console.error(err);
    notify(`Failed to export:\n${err.message}`);
  }
  hideOverlay();
}

document.addEventListener('pointerdown', (e) => {
  if (openMenu && !openMenu.contains(e.target) && !e.target.closest?.('.card-menu-btn')) {
    closeCardMenu();
  }
});

// ---- playback ----

// opts.fileMap reuses already-loaded files (and so their decoded audio);
// opts.at starts at that song time; opts.autoplay = false stays paused.
// opts.audioAt (instead of at) starts at that point of the backing audio.
async function openChart(song, chartInfo, { fileMap = null, at = 0, audioAt = null, autoplay = true } = {}) {
  stopPreview(); // AUDIO_CONTRACT §7: no catalog preview over chart playback
  stopYouTubeBacking(); // §8: a reload or another song never keeps the old video
  // Arcade, coming from another screen: load behind the closed shutter instead of the overlay.
  let shutter = null; // resolves once it is closed and the song card had its moment
  if (settings.aesthetic === 'arcade' && el.screenPlayer.hidden) {
    shutter = closeStageShutter({
      title: song.title,
      sub: song.artist || '',
      tier: [chartInfo.label, fmtLevel(chartInfo.level)].filter(Boolean).join(' '),
      tierColor: TIER_COLORS[diffTier(chartInfo.label || '', 0)],
      jacketUrl: resolveSongJacketUrl(song),
    }).then(() => wait(SHUTTER_MS.enterHold));
  }
  try {
    setLoadText('Loading files…');
    if (!shutter) showOverlay('Loading files…');
    if (!fileMap) {
      const stored = await getSongFiles(song.id);
      fileMap = new Map(stored.map((f) => [f.path, f.blob]));
    }

    const dtxBlob = fileMap.get(chartInfo.path);
    if (!dtxBlob) throw new Error('Chart file missing from local storage. Try re-importing the song.');

    let dtx = parseDTX(decodeText(await dtxBlob.arrayBuffer()));
    if (!dtx.chips.length) throw new Error('This chart contains no playable chips.');

    if (!player) {
      player = new Player($('chart'));
      applyAppTheme({ aesthetic: settings.aesthetic, mode: settings.mode, player }); // canvas palette, once
      player.onFrame = onPlayerFrame;
      player.onEnded = () => setPlayButton(false);
      // YouTube backing follows the player's clock (AUDIO_CONTRACT §8).
      player.onPlay = (info) => { if (ytBacking.active) ytBacking.syncPlay(info); };
      player.onPause = (info) => { if (ytBacking.active) ytBacking.syncPause(info); };
      player.onSeek = (t) => { if (ytBacking.active) ytBacking.syncSeek(t); };
      player.onSpeed = (v) => { if (ytBacking.active) ytBacking.syncSpeed(v); };
      player.onLoopChange = updateLoopUI;
      player.onChipEdit = editFoot;
      player.onTabZoom = (z) => { // pinch / ctrl+wheel zoom on the strip
        settings.tabZoom = Math.round(z * 100) / 100;
        saveSettings();
        refreshSteppers('tabZoom');
      };
      player.onStretchProgress = (p) => {
        setLoadText(`Time-stretching audio… ${Math.round(p * 100)}%`);
      };
      applySettings(player);
    }
    applySkin(); // async; decodes the selected skin on first player use

    currentChartKey = `${song.id}::${chartInfo.path}`;
    applyOffset();

    const shownBpm = await gpDisplayInfo(song, chartInfo, fileMap, dtx);
    let resolve = makeResolver(fileMap, dirname(chartInfo.path));
    // An attached recording replaces the chart's BGM, timed by its alignment
    // and shift; the stored .dtx stays as it was.
    const dtxAudio = attachedDtxAudio(song, fileMap);
    if (dtxAudio) {
      const { applyDtxTiming } = await import('./align.js');
      dtx = applyDtxTiming(dtx, {
        barTimes: dtxAudio.barTimes || null,
        shiftMs: dtxAudio.shiftMs || 0,
        bgmWavId: DTX_AUDIO_WAV,
        bgmFile: dtxAudio.path,
        bgmDuration: dtxAudio.duration || 0,
      });
      const chartResolve = resolve;
      resolve = (file) => (file === dtxAudio.path ? fileMap.get(dtxAudio.path) : chartResolve(file));
    }
    if (audioAt != null) at = Math.max(0, audioAt + bgmTime(dtx));
    player.setCountIn(song.countIn || null);
    const { missing, failed } = await player.load(dtx, resolve, (done, total) => {
      setLoadText(`Decoding audio ${done} / ${total}…`);
    });
    await loadStemKeysounds(song, fileMap, dtx, missing, failed);
    const bgmChips = dtx.chips.filter((c) => c.ch === 0x01);
    missingBgm = song.source !== 'guitarpro' && !dtxAudio && (bgmChips.length
      ? bgmChips.some((c) => !player.bank.sounds.has(c.wav)) // its file was missing or failed to decode
      : player.bank.sounds.size < 5);                         // no BGM lane and hardly any keysounds

    el.npTitle.textContent = dtx.title || song.title;
    const sub = [];
    if (dtx.artist) sub.push(dtx.artist);
    sub.push(`BPM ${shownBpm}`);
    if (chartInfo.label) sub.push(chartInfo.label);
    const lvl = fmtLevel(chartInfo.level ?? dtx.level);
    if (lvl) sub.push(`Lv ${lvl}`);
    el.npSub.textContent = sub.join(' · ');

    currentDtx = dtx;
    current = { song, chartInfo, fileMap, missingBgm };
    player.editFeet = editingFeet && song.source === 'guitarpro';
    currentMeta = {
      title: dtx.title || song.title,
      artist: dtx.artist,
      bpm: shownBpm,
      level: lvl,
      label: chartInfo.label,
    };
    // Visual-only HUD metadata (AUDIO_CONTRACT: setChartMeta has no audio impact).
    // currentMeta.level is already formatted by fmtLevel. monogram/artHue
    // match the library's generated cover art for the stage jacket.
    const art = artGradientFor(song.title || currentMeta.title);
    const stageMeta = {
      monogram: art.monogram,
      artHue: art.hue,
      title: currentMeta.title,
      artist: currentMeta.artist,
      label: currentMeta.label,
      level: currentMeta.level,
      tierColor: TIER_COLORS[diffTier(currentMeta.label, 0)],
      hasStems: !!(song.stems || song.sync?.stems),
    };
    player.setChartMeta(stageMeta);
    // Top-bar mini jacket: default disc now, real cover once it resolves.
    const npArt = $('np-art');
    if (npArt) {
      npArt.onerror = () => {
        if (npArt.getAttribute('src') === DEFAULT_JACKET) { npArt.onerror = null; npArt.hidden = true; return; }
        npArt.src = DEFAULT_JACKET;
      };
      npArt.src = DEFAULT_JACKET;
      npArt.hidden = false;
    }
    // Real cover art for the stage jacket, when it loads (else the monogram stays).
    songJacketUrl(song).then((url) => {
      if (!url) return;
      if (npArt && currentDtx === dtx) { npArt.hidden = false; npArt.src = url; }
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.decoding = 'async';
      img.onload = () => { if (currentDtx === dtx) player.setChartMeta({ ...stageMeta, coverImg: img }); };
      img.src = url;
    }).catch(() => {});
    resetLcd();

    const problems = missing.length + failed.length;
    if (problems) {
      el.npWarn.textContent = `⚠ ${problems} sound${problems > 1 ? 's' : ''} unavailable`;
      el.npWarn.title =
        (missing.length ? `Missing files:\n${missing.join('\n')}\n` : '') +
        (failed.length ? `Could not decode (unsupported format, e.g. .wma):\n${failed.join('\n')}` : '');
    } else {
      el.npWarn.textContent = '';
      el.npWarn.title = '';
    }

    el.timeTotal.textContent = fmtTime(player.duration);
    if (catalogVisible() && $('catalog-sources-dialog').open) $('catalog-sources-dialog').close();
    if (shutter) {
      // Now, not after the animation: iOS wants the resume close to the tap.
      if (autoplay) player.ctx.resume().catch(() => {});
      await shutter;
    }
    showScreen('player');
    opened();
    hideOverlay();
    if (noAudioDismissed !== song.id) noAudioDismissed = null;
    const yb = song.ytBacking;
    if (song.source !== 'guitarpro' && !dtxAudio && yb?.enabled && yb.videoId) startYouTubeBacking(yb);
    updatePlayerAudioUI();
    buildSongOptions();

    if (at > 0) player.seek(at);
    if (shutter) {
      setPlayButton(false);
      await openStageShutter(SHUTTER_MS.enterOpen);
      if (autoplay) await wait(SHUTTER_MS.enterBeat);
      // Left again, on another chart, or in a background tab: don't start.
      if (shutterBusy || el.screenPlayer.hidden || currentDtx !== dtx || document.hidden) return;
    }
    if (!autoplay) {
      setPlayButton(false);
      return;
    }
    await player.play({ countIn: true });
    setPlayButton(true);

    // iOS: if decoding took long enough that the resume fell outside the
    // original tap gesture, the context may still be suspended. Show "Play"
    // and let the next tap (a real gesture) start audio.
    if (player.ctx.state !== 'running') {
      player.pause();
      setPlayButton(false);
      const retry = () => { player?.ctx.resume().catch(() => {}); };
      document.addEventListener('pointerdown', retry, { once: true });
    }
  } catch (err) {
    console.error(err);
    opened();
    hideOverlay();
    if (shutter && shutterBusy) {
      await shutter;
      await openStageShutter(SHUTTER_MS.enterOpen);
    }
    notify(`Failed to load chart:\n${err.message}`);
  }
}

// Write to the DOM only when a value actually changed — unconditional writes
// dirty layout every frame and force a reflow when the canvas reads its size.
let lastTimeCur = '', lastTimeTotal = '', lastSeek = -1, lastSeekFill = -1;
function onPlayerFrame(p) {
  const cur = fmtTime(p.time);
  if (cur !== lastTimeCur) {
    lastTimeCur = cur;
    el.timeCur.textContent = cur;
  }
  const total = fmtTime(p.duration); // can change with play speed
  if (total !== lastTimeTotal) {
    lastTimeTotal = total;
    el.timeTotal.textContent = total;
  }
  if (!seeking && p.duration > 0) {
    const v = Math.round((Math.min(p.time, p.duration) / p.duration) * 1000);
    if (v !== lastSeek) {
      lastSeek = v;
      el.seek.value = v;
      const fill = Math.round(v / 10); // track fill: at most ~100 style writes per song
      if (fill !== lastSeekFill) {
        lastSeekFill = fill;
        el.seek.style.setProperty('--fill', `${fill}%`);
      }
    }
  }
  if (lcdOn) paintLcd(p);
}

// Studio DAW LCD (.player-top #daw-lcd). Every segment writes only when its
// string changes; nothing here allocates unless a value actually changed.
const lcd = {
  bar: $('lcd-bar'), time: $('lcd-time'), bpm: $('lcd-bpm'),
  speed: $('lcd-speed'), offset: $('lcd-offset'), loop: $('lcd-loop'),
};
const lcdLast = { bar: '', time: '', bpm: '', speed: '', offset: '', loop: '' };
const lcdNum = { bar: NaN, tenths: NaN, bpm: NaN, speed: NaN, offset: NaN, loop: null, loopOn: null };
let lcdOn = settings.aesthetic === 'studio';
function lcdSet(key, text) {
  if (text === lcdLast[key]) return;
  lcdLast[key] = text;
  if (lcd[key]) lcd[key].textContent = text;
}
function resetLcd() {
  for (const k of Object.keys(lcdLast)) lcdLast[k] = '';
  lcdNum.bar = lcdNum.tenths = lcdNum.bpm = lcdNum.speed = lcdNum.offset = NaN;
  lcdNum.loop = lcdNum.loopOn = null;
}
function paintLcd(p) {
  const t = Math.max(0, p.time);
  const bars = p.bars;
  if (bars?.length) {
    let lo = 0, hi = bars.length - 1; // last bar starting at or before t
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (bars[mid].time <= t + 1e-9) lo = mid; else hi = mid - 1;
    }
    const n = bars[lo].num;
    if (n !== lcdNum.bar) { lcdNum.bar = n; lcdSet('bar', String(n).padStart(3, '0')); }
  }
  const tenths = Math.floor(t * 10);
  if (tenths !== lcdNum.tenths) {
    lcdNum.tenths = tenths;
    lcdSet('time', `${fmtTime(t)}.${tenths % 10}`);
  }
  const bpm = Math.round((p.currentBpm || 0) * 10) / 10;
  if (bpm !== lcdNum.bpm) { lcdNum.bpm = bpm; lcdSet('bpm', bpm > 0 ? String(bpm) : '—'); }
  const speed = p.playSpeed;
  if (speed !== lcdNum.speed) { lcdNum.speed = speed; lcdSet('speed', `${speed.toFixed(2)}×`); }
  const off = settings.offsetMs + chartOffset();
  if (off !== lcdNum.offset) { lcdNum.offset = off; lcdSet('offset', `${off > 0 ? '+' : ''}${off} ms`); }
  const L = p.loop;
  const on = !!L?.enabled;
  if (L !== lcdNum.loop || on !== lcdNum.loopOn) {
    lcdNum.loop = L;
    lcdNum.loopOn = on;
    lcdSet('loop', L ? `${on ? '' : '(off) '}${L.startNum}–${L.endNum}` : 'OFF');
  }
}

function stopStage() {
  player?.pause();
  setPlayButton(false);
  stopYouTubeBacking();
  missingBgm = false;
  // No chart is open any more: the song options follow the library's pick again.
  current = null;
  currentChartKey = null;
  updatePlayerAudioUI();
}

function backToSelect() {
  stopStage();
  showScreen('library');
}

// Back / Escape on the stage. Arcade: silent at once, then out through the shutter.
async function leaveStage() {
  if (settings.aesthetic !== 'arcade') { backToSelect(); return; }
  if (shutterBusy) return;
  stopStage();
  await closeStageShutter();
  showScreen('library');
  await wait(SHUTTER_MS.exitHold);
  await openStageShutter(SHUTTER_MS.exitOpen);
}

// ---- events ----

$('btn-import-zip').onclick = () => el.fileZip.click();
// First-run onboarding hero (#empty-hint).
$('btn-empty-catalog').onclick = () => showScreen('catalog');
$('btn-empty-import').onclick = () => $('btn-import-zip').click();
for (const b of document.querySelectorAll('[data-onboarding-style]')) {
  b.onclick = () => setAppearance({ aesthetic: b.dataset.onboardingStyle });
}
$('btn-import-url').onclick = () => importFromUrl();
$('btn-import-folder').onclick = () => el.fileFolder.click();
el.fileZip.onchange = () => { importZipFiles([...el.fileZip.files]); el.fileZip.value = ''; };
el.fileFolder.onchange = () => { importFolder(el.fileFolder.files); el.fileFolder.value = ''; };

$('btn-back').onclick = () => leaveStage();

$('btn-play').onclick = async () => {
  if (!player) return;
  if (player.playing) {
    player.pause();
    setPlayButton(false);
  } else {
    await player.play({ countIn: true });
    setPlayButton(true);
  }
};

// ---- PDF export ----

// Rasterize a text line via canvas so non-WinAnsi titles (Japanese, …)
// appear in the PDF without font embedding.
function textToImage(text, sizePt, bold) {
  const scale = 4;
  const c = document.createElement('canvas');
  let g = c.getContext('2d');
  const font = `${bold ? '700' : '400'} ${sizePt * scale}px -apple-system, "Hiragino Kaku Gothic ProN", "Yu Gothic", Meiryo, sans-serif`;
  g.font = font;
  const w = Math.ceil(g.measureText(text).width) + 4;
  const h = Math.ceil(sizePt * scale * 1.35);
  c.width = w;
  c.height = h;
  g = c.getContext('2d');
  g.fillStyle = '#fff';
  g.fillRect(0, 0, w, h);
  g.fillStyle = '#000';
  g.font = font;
  g.fillText(text, 2, Math.round(sizePt * scale * 1.02));
  const src = g.getImageData(0, 0, w, h).data;
  const rgb = new Uint8Array(w * h * 3);
  for (let i = 0, j = 0; i < src.length; i += 4, j += 3) {
    rgb[j] = src[i]; rgb[j + 1] = src[i + 1]; rgb[j + 2] = src[i + 2];
  }
  return { width: w, height: h, data: rgb, pxWidth: w / scale, pxHeight: h / scale };
}

async function exportPdf(dtx, meta) {
  try {
    showOverlay('Generating PDF…');
    const { buildScorePdf } = await import('./score.js');
    const bytes = await buildScorePdf({
      title: meta.title,
      artist: meta.artist,
      bpm: meta.bpm,
      level: meta.level,
      chips: dtx.chips,
      bars: dtx.bars,
      beats: dtx.beats,
    }, { textToImage });
    const name = `${meta.title}${meta.label ? ` (${meta.label})` : ''}`
      .replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120) || 'score';
    const url = URL.createObjectURL(new Blob([bytes], { type: 'application/pdf' }));
    const a = document.createElement('a');
    a.href = url;
    a.download = `${name}.pdf`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  } catch (err) {
    console.error(err);
    notify(`Failed to generate PDF:\n${err.message}`);
  }
  hideOverlay();
}

$('btn-pdf').onclick = () => {
  if (currentDtx) exportPdf(currentDtx, currentMeta);
};

// Export straight from the library: parse the chart on demand (no audio).
async function exportChartPdfFromLibrary(song, chartInfo) {
  try {
    showOverlay('Loading chart…');
    const stored = await getSongFiles(song.id);
    const fileMap = new Map(stored.map((f) => [f.path, f.blob]));
    const blob = fileMap.get(chartInfo.path);
    if (!blob) throw new Error('Chart file missing from local storage.');
    const dtx = parseDTX(decodeText(await blob.arrayBuffer()));
    const bpm = await gpDisplayInfo(song, chartInfo, fileMap, dtx);
    await exportPdf(dtx, {
      title: dtx.title || song.title,
      artist: dtx.artist,
      bpm,
      level: fmtLevel(chartInfo.level ?? dtx.level),
      label: chartInfo.label,
    });
  } catch (err) {
    console.error(err);
    hideOverlay();
    notify(`Failed to export PDF:\n${err.message}`);
  }
}

// ---- static chart viewer ----

let viewerDtx = null;
let viewerMeta = null;

function chartViewerOpts() {
  return {
    colors: settings.colors,
    laneOrder: settings.laneOrder,
    groups: settings.groups,
    hiddenLanes: settings.hiddenLanes,
    background: '#000',
    theme: canvasTheme(), // Light / HC renders ink-on-paper here and in the PNG
  };
}

async function openChartViewer(dtx, meta) {
  if (!dtx.bars.length || !dtx.chips.length) {
    notify('This chart has no notes to display.');
    return;
  }
  try {
    showOverlay('Rendering chart…');
    const { renderChartView } = await import('./chartview.js');
    viewerDtx = dtx;
    viewerMeta = meta;
    const bits = [meta.title || 'Chart'];
    if (meta.label) bits.push(meta.label);
    if (meta.bpm) bits.push(`BPM ${meta.bpm}`);
    $('chart-view-title').textContent = bits.join(' · ');
    renderChartView($('chart-view'), dtx, chartViewerOpts());
    $('chart-view-panel').hidden = false;
    $('chart-view-wrap').scrollTop = $('chart-view').clientHeight; // start at chart bottom
  } catch (err) {
    console.error(err);
    notify(`Failed to render chart:\n${err.message}`);
  }
  hideOverlay();
}

async function openChartViewerFromLibrary(song, chartInfo) {
  try {
    showOverlay('Loading chart…');
    const stored = await getSongFiles(song.id);
    const fileMap = new Map(stored.map((f) => [f.path, f.blob]));
    const blob = fileMap.get(chartInfo.path);
    if (!blob) throw new Error('Chart file missing from local storage.');
    const dtx = parseDTX(decodeText(await blob.arrayBuffer()));
    const bpm = await gpDisplayInfo(song, chartInfo, fileMap, dtx);
    await openChartViewer(dtx, {
      title: dtx.title || song.title,
      artist: dtx.artist,
      bpm,
      level: fmtLevel(chartInfo.level ?? dtx.level),
      label: chartInfo.label,
    });
  } catch (err) {
    console.error(err);
    hideOverlay();
    notify(`Failed to open chart:\n${err.message}`);
  }
}

$('btn-image')?.addEventListener('click', () => {
  if (currentDtx) openChartViewer(currentDtx, currentMeta);
});

$('chart-view-close').onclick = () => {
  $('chart-view-panel').hidden = true;
};

$('chart-view-download').onclick = async () => {
  if (!viewerDtx) return;
  try {
    showOverlay('Saving image…');
    const { exportChartPng } = await import('./chartview.js');
    const blob = await exportChartPng(viewerDtx, chartViewerOpts());
    const name = `${viewerMeta.title || 'chart'}${viewerMeta.label ? ` (${viewerMeta.label})` : ''}`
      .replace(/[\\/:*?"<>|]+/g, '_').slice(0, 120) || 'chart';
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `${name}.png`;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  } catch (err) {
    console.error(err);
    notify(`Failed to save image:\n${err.message}`);
  }
  hideOverlay();
};

// ---- tab strip & practice loop ----

// Binary on/off (button, T key, Settings checkbox) plus a remembered dock side.
function setTabEnabled(on) {
  settings.tabPos = on ? settings.tabDock : 'off';
  saveSettings();
  player?.setTabPos(settings.tabPos);
  updateViewButton();
}

function setTabDock(dock) {
  settings.tabDock = TAB_DOCKS.includes(dock) ? dock : 'bottom';
  if (settings.tabPos !== 'off') {
    settings.tabPos = settings.tabDock;
    player?.setTabPos(settings.tabPos);
  }
  saveSettings();
  updateViewButton();
}

function updateViewButton() {
  const on = settings.tabPos !== 'off';
  const side = TAB_DOCK_LABELS[settings.tabDock] || 'Bottom';
  const btn = $('btn-view');
  btn.classList.toggle('active', on);
  btn.setAttribute('aria-pressed', String(on));
  btn.title = on ? 'Hide drum sheet tab strip (T)' : `Show drum sheet tab strip at ${side} (T)`;
  const pos = $('btn-tab-pos');
  pos.hidden = !on;
  pos.title = `Tab strip position: ${side} — click to switch (Bottom / Top / Right / Left)`;
  $('tab-pos-label').textContent = side;
  $('tabzoom-wrap').hidden = !on;
  // Settings → Lanes & Display controls, when that panel is built.
  const cb = document.getElementById('opt-tab-on');
  if (cb) cb.checked = on;
  const sel = document.getElementById('opt-tab-dock');
  if (sel) sel.value = settings.tabDock;
}

$('btn-view').onclick = () => setTabEnabled(settings.tabPos === 'off');
$('btn-tab-pos').onclick = () => {
  const i = TAB_DOCKS.indexOf(settings.tabDock);
  setTabDock(TAB_DOCKS[(i + 1) % TAB_DOCKS.length]);
};

function updateLoopUI(loop) {
  const info = $('loop-info');
  info.hidden = !loop;
  if (loop) {
    const pad = (n) => String(n).padStart(3, '0');
    $('loop-text').textContent =
      `Loop ${pad(loop.startNum)}–${pad(loop.endNum)}${loop.enabled ? '' : ' (off)'}`;
    info.classList.toggle('disabled', !loop.enabled);
  }
}

$('loop-text').onclick = () => player?.toggleLoop();
$('btn-loop-clear').onclick = () => player?.clearLoop();

$('btn-restart').onclick = () => {
  if (!player) return;
  // From the top, with the count-in (also when restarting mid-song).
  player.pause({ keepOutput: true });
  player.seek(0);
  player.play({ countIn: 'start' }); // the top, even with a loop on
  setPlayButton(true);
};

el.seek.addEventListener('pointerdown', () => { seeking = true; });
el.seek.addEventListener('pointerup', () => { seeking = false; });
el.seek.addEventListener('change', () => {
  if (player) player.seek((el.seek.value / 1000) * player.duration);
  seeking = false;
});

// ---- shared setting setters (keep the bottom bar and the panel in sync) ----

const steppers = {
  scroll: [], playSpeed: [], offsetGlobal: [], offsetChart: [], tabZoom: [], syncCoarse: [], syncFine: [], feetRun: [], countIn: [],
  dtxCoarse: [], dtxFine: [], ytCoarse: [], ytFine: [],
};
const volEls = { volMaster: [], volBgm: [], volNotes: [], volClick: [] }; // range inputs

function refreshSteppers(key) {
  steppers[key] = steppers[key].filter((s) => s.el.isConnected);
  for (const s of steppers[key]) s.refresh();
}

function setScrollSetting(v) {
  settings.scroll = v;
  saveSettings();
  if (player) player.speed = v;
  refreshSteppers('scroll');
}

// Applying play speed re-runs the time-stretcher, so debounce it: the value
// display updates per click, the audio switches shortly after the last one.
let playSpeedTimer = null;
let stretchJobs = 0;
function setPlaySpeedSetting(v) {
  settings.playSpeed = v;
  saveSettings();
  refreshSteppers('playSpeed');
  clearTimeout(playSpeedTimer);
  playSpeedTimer = setTimeout(applyPlaySpeedNow, 350);
}

async function applyPlaySpeedNow() {
  if (!player || Math.abs(player.playSpeed - settings.playSpeed) < 1e-9) return;
  const busy = player.needsStretch(settings.playSpeed);
  if (busy) {
    stretchJobs++;
    showOverlay('Time-stretching audio…');
  }
  await player.setPlaySpeed(settings.playSpeed);
  if (busy && --stretchJobs === 0) hideOverlay();
}

function setGlobalOffset(v) {
  settings.offsetMs = v;
  saveSettings();
  applyOffset();
  refreshSteppers('offsetGlobal');
}

function setChartOffset(v, t) {
  const key = chartKeyOf(t);
  if (v === 0) delete chartOffsets[key];
  else chartOffsets[key] = v;
  localStorage.setItem(CHART_OFFSETS_KEY, JSON.stringify(chartOffsets));
  if (key === currentChartKey) applyOffset();
  refreshSteppers('offsetChart');
}

function setTabZoomSetting(v) {
  settings.tabZoom = v;
  saveSettings();
  player?.setTabZoom(v);
  refreshSteppers('tabZoom');
}

const VOL_APPLY = {
  volMaster: (p, v) => p.setVolume(v),
  volBgm: (p, v) => p.setBgmVolume(v),
  volNotes: (p, v) => p.setNotesVolume(v),
  volClick: (p, v) => p.setClickVolume(v),
};

function setVolumeSetting(key, v) {
  settings[key] = v;
  saveSettings();
  if (player) VOL_APPLY[key](player, v);
  volEls[key] = volEls[key].filter((n) => n.isConnected);
  for (const n of volEls[key]) {
    n.value = v;
    syncRangeFill(n);
  }
}

// Register a stepper / volume control, dropping ones whose DOM was rebuilt
// (the Settings sheet rebuilds its sections on every open).
function trackStepper(key, stepper) {
  steppers[key] = steppers[key].filter((s) => s.el.isConnected);
  steppers[key].push(stepper);
}
function trackVolume(key, input) {
  volEls[key] = volEls[key].filter((n) => n.isConnected);
  volEls[key].push(input);
  syncRangeFill(input);
}

const fmtX = (v) => v.toFixed(2) + 'x';
const fmtMs = (v) => (v > 0 ? '+' : '') + v + ' ms';

// get / apply / enabled also receive the song options' target (songTarget()) of steppers made for one.
const STEPPER_DEFS = {
  scroll: {
    min: 0.25, max: 10, step: 0.25, fmt: fmtX,
    get: () => settings.scroll, apply: setScrollSetting,
  },
  playSpeed: {
    min: 0.25, max: 2, step: 0.05, fmt: fmtX,
    get: () => settings.playSpeed, apply: setPlaySpeedSetting,
  },
  offsetGlobal: {
    min: -1000, max: 1000, step: 5, fmt: fmtMs,
    get: () => settings.offsetMs, apply: setGlobalOffset,
  },
  offsetChart: {
    min: -1000, max: 1000, step: 5, fmt: fmtMs,
    get: (t) => chartOffsets[chartKeyOf(t)] || 0, apply: setChartOffset,
  },
  // Per song; values: the only ones there are.
  countIn: {
    min: 0, max: 4, step: 1, values: [0, 1, 2, 4], fmt: (v) => (v ? `${v} bar${v > 1 ? 's' : ''}` : 'Off'),
    get: (t) => t.song.countIn?.bars || 0, apply: setCountInBars,
  },
  tabZoom: {
    min: 0.25, max: 4, step: 0.25, fmt: fmtX,
    get: () => settings.tabZoom, apply: setTabZoomSetting,
  },
  // Two steps over the same value: coarse for long intros, fine for nudging.
  syncCoarse: {
    min: -60000, max: 60000, step: 100, fmt: fmtMs,
    get: syncShiftValue, apply: setSyncShift,
    enabled: (t) => !!syncOf(t.song)?.audio,
  },
  syncFine: {
    min: -60000, max: 60000, step: 5, fmt: fmtMs,
    get: syncShiftValue, apply: setSyncShift,
    enabled: (t) => !!syncOf(t.song)?.audio,
  },
  // Attached recording of a DTX chart: same coarse / fine pair.
  dtxCoarse: {
    min: -60000, max: 60000, step: 100, fmt: fmtMs,
    get: dtxShiftValue, apply: setDtxShift,
    enabled: (t) => !!dtxAudioOf(t),
  },
  dtxFine: {
    min: -60000, max: 60000, step: 5, fmt: fmtMs,
    get: dtxShiftValue, apply: setDtxShift,
    enabled: (t) => !!dtxAudioOf(t),
  },
  // YouTube backing: video time of chart time 0.
  ytCoarse: {
    min: -600000, max: 600000, step: 100, fmt: fmtMs,
    get: ytOffsetValue, apply: setYouTubeOffset,
    enabled: ytEnabled,
  },
  ytFine: {
    min: -600000, max: 600000, step: 10, fmt: fmtMs,
    get: ytOffsetValue, apply: setYouTubeOffset,
    enabled: ytEnabled,
  },
  // Kicks at most this far apart form a run that alternates feet.
  feetRun: {
    min: 60, max: 250, step: 10, fmt: (v) => `${Math.round(v)} ms`,
    get: feetRunValue, apply: setFeetRun,
    enabled: (t) => !!syncOf(t.song),
  },
};

// A −/+ stepper with press-and-hold repeat; the value is also a text box
// that takes any number in range (not snapped to the step).
function makeStepper(key, target = null) {
  const def = STEPPER_DEFS[key];
  const { min, max, step, fmt, values } = def;
  const get = () => def.get(target);
  const applyValue = (v) => def.apply(v, target);
  const enabled = def.enabled && (() => def.enabled(target));
  const decimals = STEPPER_DEFS[key].decimals ?? (step < 1 ? 2 : 0);

  const root = document.createElement('span');
  root.className = 'stepper';
  const mkBtn = (txt) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = txt;
    return b;
  };
  const down = mkBtn('−');
  const up = mkBtn('+');
  const val = document.createElement('input');
  val.type = 'text';
  val.inputMode = decimals ? 'decimal' : 'numeric';
  val.className = 'stepper-val';
  val.autocomplete = 'off';
  val.spellcheck = false;

  const stepper = {
    el: root,
    refresh() {
      if (enabled && !enabled()) {
        val.value = '—';
        down.disabled = up.disabled = val.disabled = true;
        return;
      }
      val.disabled = false;
      const v = get();
      if (document.activeElement !== val) val.value = fmt(v);
      down.disabled = v <= min + 1e-9;
      up.disabled = v >= max - 1e-9;
    },
  };
  const bump = (d) => {
    if (enabled && !enabled()) return;
    let v;
    if (values) {
      v = d > 0 ? values.find((x) => x > get()) ?? max : values.findLast((x) => x < get()) ?? min;
    } else {
      v = Math.round((get() + d * step) / step) * step;
      v = Math.max(min, Math.min(max, +v.toFixed(4)));
    }
    if (v !== get()) applyValue(v);
  };
  // Typed entry: focus shows the bare number; Enter or leaving commits,
  // Escape reverts. Anything unparsable reverts too.
  val.addEventListener('focus', () => {
    val.value = String(+get().toFixed(decimals));
    val.select();
  });
  const commit = () => {
    const n = parseFloat(val.value.replace(/[x×\s]|ms/gi, '').replace(',', '.'));
    if (Number.isFinite(n) && !(enabled && !enabled())) {
      let v = Math.max(min, Math.min(max, +n.toFixed(decimals)));
      if (values) v = values.reduce((a, b) => (Math.abs(b - n) < Math.abs(a - n) ? b : a));
      if (v !== get()) applyValue(v);
    }
    stepper.refresh();
  };
  val.addEventListener('blur', commit);
  val.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      val.blur(); // commits
    } else if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation(); // don't close the panel / leave the player
      val.value = String(+get().toFixed(decimals));
      val.blur();
    }
  });

  for (const [btn, d] of [[down, -1], [up, 1]]) {
    let holdTimer = 0, repeatTimer = 0;
    btn.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      if (document.activeElement === val) val.blur(); // commit typed text first
      bump(d);
      holdTimer = setTimeout(() => { repeatTimer = setInterval(() => bump(d), 80); }, 400);
    });
    const stop = () => { clearTimeout(holdTimer); clearInterval(repeatTimer); };
    btn.addEventListener('pointerup', stop);
    btn.addEventListener('pointerleave', stop);
    btn.addEventListener('pointercancel', stop);
    // Keyboard activation (Enter/Space) arrives as a click with detail 0.
    btn.addEventListener('click', (e) => { if (e.detail === 0) bump(d); });
  }

  root.append(down, val, up);
  trackStepper(key, stepper);
  stepper.refresh();
  return stepper;
}

function initControlsFromSettings() {
  $('speed-stepper').append(makeStepper('scroll').el);
  $('playspeed-stepper').append(makeStepper('playSpeed').el);
  $('tabzoom-stepper').append(makeStepper('tabZoom').el);
  for (const [key, id] of [['volMaster', 'vol'], ['volBgm', 'vol-bgm'], ['volNotes', 'vol-notes'], ['volClick', 'vol-click']]) {
    const input = $(id);
    input.value = settings[key];
    input.oninput = () => setVolumeSetting(key, parseFloat(input.value));
    trackVolume(key, input);
  }
}

// ---- lane display panel ----

const lanePanel = $('lane-panel');

function applyLaneSettings() {
  if (!player) return;
  player.setColors(settings.colors);
  player.setDisplay(settings.display);
  player.setGroups(settings.groups);
  player.setHiddenLanes(settings.hiddenLanes);
  player.setLaneOrder(settings.laneOrder);
}

function buildLaneOrderList() {
  const ul = $('lane-order');
  ul.replaceChildren();
  settings.laneOrder.forEach((id, i) => {
    const li = document.createElement('li');
    const rule = GROUP_RULES[id];
    const merged = rule && settings.groups[rule[0]];
    const laneHidden = settings.hiddenLanes.includes(id);
    if (merged || laneHidden) li.classList.add('merged');

    const mv = document.createElement('span');
    mv.className = 'mv';
    for (const [txt, delta] of [['▲', -1], ['▼', 1]]) {
      const b = document.createElement('button');
      b.textContent = txt;
      b.disabled = i + delta < 0 || i + delta >= settings.laneOrder.length;
      b.onclick = () => {
        const o = settings.laneOrder;
        [o[i], o[i + delta]] = [o[i + delta], o[i]];
        saveSettings();
        applyLaneSettings();
        buildLaneOrderList();
      };
      mv.append(b);
    }

    const tag = document.createElement('span');
    tag.className = 'lane-tag';
    tag.textContent = id;
    tag.style.color = settings.colors[id];

    // Per-lane show/hide.
    const showLabel = document.createElement('label');
    showLabel.className = 'show-label';
    showLabel.title = 'Show or hide this lane (sound is unaffected)';
    const showCb = document.createElement('input');
    showCb.type = 'checkbox';
    showCb.checked = !laneHidden;
    showCb.onchange = () => {
      settings.hiddenLanes = showCb.checked
        ? settings.hiddenLanes.filter((h) => h !== id)
        : [...settings.hiddenLanes, id];
      saveSettings();
      applyLaneSettings();
      buildLaneOrderList();
    };
    showLabel.append(showCb, 'show');

    li.append(mv, tag, showLabel);

    if (rule) {
      const [key, target] = rule;
      const label = document.createElement('label');
      label.className = 'merge-label';
      const cb = document.createElement('input');
      cb.type = 'checkbox';
      cb.checked = !!settings.groups[key];
      cb.onchange = () => {
        settings.groups[key] = cb.checked;
        saveSettings();
        applyLaneSettings();
        buildLaneOrderList();
      };
      label.append(cb, `merge → ${target}`);
      li.append(label);
    }
    ul.append(li);
  });
  paintLanePresets();
}

function buildNoteColorList() {
  const wrap = $('note-colors');
  wrap.replaceChildren();
  for (const t of NOTE_TYPES) {
    const label = document.createElement('label');
    const input = document.createElement('input');
    input.type = 'color';
    input.value = settings.colors[t.key];
    input.oninput = () => {
      settings.colors[t.key] = input.value;
      tag.style.color = input.value;
      saveSettings();
      player?.setColors(settings.colors);
      buildLaneOrderList(); // lane tags reflect colors
    };
    const tag = document.createElement('span');
    tag.className = 'type-tag';
    tag.textContent = t.key;
    tag.style.color = settings.colors[t.key];
    const name = document.createElement('span');
    name.className = 'type-name';
    name.textContent = t.label;
    label.append(input, tag, name);
    wrap.append(label);
  }
}

// DTXMania-style display options.
const DISPLAY_TOGGLES = [
  ['barLines', 'Bar lines'],
  ['beatLines', 'Beat lines'],
  ['measureNumbers', 'Measure numbers'],
  ['hitLine', 'Hit line'],
  ['laneFlash', 'Lane hit flash'],
  ['reverse', 'Reverse scroll'],
  ['sudden', 'Sudden (appear near line)'],
  ['hidden', 'Hidden (vanish near line)'],
];

function buildDisplayOpts() {
  const wrap = $('display-opts');
  wrap.replaceChildren();

  // Dark mode (OFF / HALF / FULL), like DTXMania's Dark setting.
  const darkLabel = document.createElement('label');
  darkLabel.className = 'display-row';
  const darkSel = document.createElement('select');
  for (const [val, txt] of [['off', 'OFF'], ['half', 'HALF (no lane frames)'], ['full', 'FULL (chips only)']]) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = txt;
    darkSel.append(opt);
  }
  darkSel.value = settings.display.dark;
  darkSel.onchange = () => {
    settings.display.dark = darkSel.value;
    saveSettings();
    player?.setDisplay(settings.display);
  };
  darkLabel.append('Dark', darkSel);
  wrap.append(darkLabel);

  // Tab strip on/off + dock side (same state as the transport pill and T key).
  const tabOnLabel = document.createElement('label');
  tabOnLabel.className = 'display-row';
  const tabOn = document.createElement('input');
  tabOn.type = 'checkbox';
  tabOn.id = 'opt-tab-on';
  tabOn.checked = settings.tabPos !== 'off';
  tabOn.onchange = () => setTabEnabled(tabOn.checked);
  tabOnLabel.append(tabOn, 'Show tab strip');
  wrap.append(tabOnLabel);

  const tabDockLabel = document.createElement('label');
  tabDockLabel.className = 'display-row';
  const tabDockSel = document.createElement('select');
  tabDockSel.id = 'opt-tab-dock';
  for (const [val, txt] of [['bottom', 'Bottom'], ['top', 'Top'], ['right', 'Right (side)'], ['left', 'Left (side)']]) {
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = txt;
    tabDockSel.append(opt);
  }
  tabDockSel.value = settings.tabDock;
  tabDockSel.onchange = () => setTabDock(tabDockSel.value);
  tabDockLabel.append('Tab position', tabDockSel);
  wrap.append(tabDockLabel);

  for (const [key, text] of DISPLAY_TOGGLES) {
    const label = document.createElement('label');
    label.className = 'display-row';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = !!settings.display[key];
    cb.onchange = () => {
      settings.display[key] = cb.checked;
      saveSettings();
      player?.setDisplay(settings.display);
    };
    label.append(cb, text);
    wrap.append(label);
  }

  // Lane background opacity ("Lane Trans").
  const opLabel = document.createElement('label');
  opLabel.className = 'display-row';
  const op = document.createElement('input');
  op.type = 'range';
  op.min = '0';
  op.max = '100';
  op.step = '5';
  op.value = settings.display.laneOpacity;
  op.oninput = () => {
    settings.display.laneOpacity = parseInt(op.value, 10);
    saveSettings();
    player?.setDisplay(settings.display);
  };
  opLabel.append('Lane opacity', op);
  wrap.append(opLabel);
}

// DTXMania skin selector: imported skins reskin the play screen (notes, lane
// panels, hit bar, background, hit effects); "None" keeps procedural drawing.
async function buildSkinSection() {
  const wrap = $('skin-opts');
  wrap.replaceChildren();

  const skins = await listSkins();

  const selLabel = document.createElement('label');
  selLabel.className = 'display-row';
  const sel = document.createElement('select');
  const none = document.createElement('option');
  none.value = '';
  none.textContent = 'None (default flat style)';
  sel.append(none);
  for (const s of skins) {
    const opt = document.createElement('option');
    opt.value = s.id;
    opt.textContent = s.name;
    sel.append(opt);
  }
  sel.value = skins.some((s) => s.id === settings.skinId) ? settings.skinId : '';
  sel.onchange = () => {
    settings.skinId = sel.value || null;
    saveSettings();
    applySkin();
    del.disabled = !sel.value;
  };
  selLabel.append('Skin', sel);
  wrap.append(selLabel);

  const btns = document.createElement('div');
  btns.className = 'display-row';
  const imp = document.createElement('button');
  imp.className = 'btn small';
  imp.textContent = 'Import skin ZIP…';
  imp.title = 'A DTXMania skin: a ZIP containing a Graphics folder (7_chips_drums.png etc.)';
  imp.onclick = () => $('file-skin').click();
  const del = document.createElement('button');
  del.className = 'btn small';
  del.textContent = 'Delete';
  del.disabled = !sel.value;
  del.onclick = async () => {
    const id = sel.value;
    if (!id || !(await confirmDialog('The skin’s images are removed from this browser.', { title: 'Delete skin?', okLabel: 'Delete', danger: true }))) return;
    await deleteSkin(id);
    if (settings.skinId === id) {
      settings.skinId = null;
      saveSettings();
      applySkin();
    }
    buildSkinSection();
  };
  btns.append(imp, del);
  wrap.append(btns);
}

async function importSkinZip(file) {
  try {
    showOverlay(`Extracting ${file.name}…`);
    const entries = await extractZip(file);
    const files = collectSkinFiles(entries);
    const skin = {
      id: newId(),
      name: file.name.replace(/\.zip$/i, ''),
      addedAt: Date.now(),
      size: files.reduce((a, f) => a + f.blob.size, 0),
      fileCount: files.length,
    };
    await addSkin(skin, files);
    settings.skinId = skin.id;
    saveSettings();
    applySkin();
    await buildSkinSection();
  } catch (err) {
    console.error(err);
    notify(`Failed to import skin:\n${err.message}`);
  }
  hideOverlay();
}

const fileSkin = $('file-skin');
fileSkin.onchange = () => {
  if (fileSkin.files[0]) importSkinZip(fileSkin.files[0]);
  fileSkin.value = '';
};

function buildPlaybackSection() {
  const wrap = $('playback-opts');
  wrap.replaceChildren();
  const row = (text, node) => {
    const r = document.createElement('span');
    r.className = 'display-row';
    r.append(text, node);
    wrap.append(r);
  };
  row('Scroll speed', makeStepper('scroll').el);
  row('Play speed', makeStepper('playSpeed').el);
  const g = makeStepper('offsetGlobal');
  g.el.title = 'Display-audio offset: positive shifts notes later, to compensate for audio output latency (real-time ms, independent of play speed)';
  row('Display offset', g.el);
  for (const [key, text] of [['volClick', 'Count-in volume'], ['volNotes', 'Notes volume'], ['volBgm', 'BGM volume'], ['volMaster', 'Master volume']]) {
    const input = document.createElement('input');
    input.type = 'range';
    input.min = '0';
    input.max = '1';
    input.step = '0.01';
    input.value = settings[key];
    input.oninput = () => setVolumeSetting(key, parseFloat(input.value));
    trackVolume(key, input);
    row(text, input);
  }
}

// A control like the stage bar's Scroll / Speed: small label, then the control.
function labelledCtl(text, control, title = '') {
  const wrap = document.createElement('span');
  wrap.className = 'speed-ctl';
  wrap.title = title;
  const label = document.createElement('span');
  label.className = 'ctl-label';
  label.textContent = text;
  wrap.append(label, control);
  control.querySelector('input')?.setAttribute('aria-label', text);
  return wrap;
}

// Per-song count-in: how many bars, and the bar you come in at. The clicks
// play over the bars before it while the music runs; starting at or after
// it (Play, Restart, a loop pass) counts in with silent bars instead.
const COUNT_IN_DEFAULT = { bars: 0, entry: null, on: { start: true, resume: true, loop: true } };
const lastCountIn = new Map(); // song id -> its last settings, so stepping through Off keeps them (session only)
function countInOf(t) {
  const last = t.song.countIn || { ...lastCountIn.get(t.song.id), bars: 0 };
  return { ...COUNT_IN_DEFAULT, ...last, on: { ...COUNT_IN_DEFAULT.on, ...last.on } };
}

function setCountInBars(bars, t) {
  saveSongCountIn(t, { ...countInOf(t), bars });
  refreshSteppers('countIn');
  const more = songOpts.main.querySelector('.countin-more');
  if (more) more.hidden = !bars;
}

// Where you come in and when it counts, below the main controls while the count-in is on.
function countInDetails(t) {
  const cfg = countInOf(t);
  const entryWrap = document.createElement('span');
  entryWrap.className = 'countin-entry';
  const entry = document.createElement('input');
  entry.type = 'number';
  entry.min = '0';
  entry.step = '1';
  entry.inputMode = 'numeric';
  entry.value = cfg.entry ?? '';
  entry.placeholder = t.live ? `Auto (${String(player.autoEntryNum()).padStart(3, '0')})` : 'Auto';
  entryWrap.append(entry);

  const when = document.createElement('span');
  when.className = 'countin-when';
  const boxes = {};
  for (const [key, text, title] of [
    ['start', 'Start', 'Count in when playing from the top, and on Restart'],
    ['resume', 'After pause', 'Count in when playing from anywhere else'],
    ['loop', 'Loop', 'Count in on each pass of a practice loop'],
  ]) {
    const label = document.createElement('label');
    const box = document.createElement('input');
    box.type = 'checkbox';
    box.checked = cfg.on[key];
    label.title = title;
    label.append(box, ` ${text}`);
    when.append(label);
    boxes[key] = box;
  }

  const save = () => {
    const v = entry.value.trim();
    saveSongCountIn(t, {
      bars: countInOf(t).bars,
      entry: v === '' || !Number.isFinite(Number(v)) ? null : Math.max(0, Math.round(Number(v))),
      on: { start: boxes.start.checked, resume: boxes.resume.checked, loop: boxes.loop.checked },
    });
  };
  for (const b of Object.values(boxes)) b.onchange = save;
  entry.onchange = save;
  if (t.live) {
    const here = document.createElement('button');
    here.className = 'btn small';
    here.textContent = 'Playhead';
    here.title = 'Come in at the measure under the playhead';
    here.onclick = () => {
      entry.value = String(player.barNumAt(player.time));
      save();
    };
    entryWrap.append(here);
  }

  const more = document.createElement('div');
  more.className = 'song-opts-ctls countin-more';
  more.hidden = !cfg.bars;
  more.append(labelledCtl('Enter at', entryWrap,
    'Measure number where you come in, as the lanes show it. Empty = Auto: the first measure with drum notes.'), when);
  return more;
}

async function saveSongCountIn(t, cfg) {
  const { id } = t.song;
  const value = cfg.bars ? cfg : null;
  lastCountIn.set(id, cfg);
  // The copies in memory too, so no list reload (or lost focus) is needed.
  for (const song of [t.song, current?.song, libSongs.find((x) => x.id === id)]) if (song?.id === id) song.countIn = value;
  if (isLive(id)) player.setCountIn(value);
  try {
    await track(patchSong(id, (s) => {
      if (value) s.countIn = value;
      else delete s.countIn;
    }));
  } catch (err) {
    console.error(err);
    notify(`Couldn\u2019t save the count-in:\n${err.message}`);
  }
}

// ---- song options: the target of the count-in, offset, backing and feet controls ----

// The chart open on the stage, else the song picked in the library; null = none.
// live: it is on the stage, so changes also reach the player.
function songTarget() {
  if (!el.screenPlayer.hidden) return current && { song: current.song, chartInfo: current.chartInfo, live: true };
  if (el.screenSelect.hidden) return null;
  const modern = settings.aesthetic === 'modern';
  const song = modern ? libSongs.find((x) => x.id === libPickedId) : selectedLibSong();
  const chartInfo = song && (modern ? pickedChart(song) : selectedLibChart(song));
  return chartInfo ? { song, chartInfo, live: false } : null;
}
const isLive = (id) => !el.screenPlayer.hidden && current?.song.id === id;
const chartKeyOf = (t) => `${t.song.id}::${t.chartInfo.path}`;

// The song as stored now and its files, whether or not it is open.
const latestSong = async (id) => (isLive(id) ? current.song : getSong(id));
async function filesOf(id) {
  if (isLive(id)) return current.fileMap;
  return new Map((await getSongFiles(id)).map((f) => [f.path, f.blob]));
}

// A chart being opened from the library: saves wait until it is on the stage, so they never
// leave it with an outdated song record. And opening waits for the saves already under way.
let opening = null;
let opened = () => {};
const storing = new Set();
function track(p) {
  storing.add(p);
  const done = () => storing.delete(p);
  p.then(done, done);
  return p;
}

// Stepper values saved shortly after the last click, each held for its own song.
const pendingEdits = new Map(); // `${key}|${songId}` -> { v, timer, run }
function pendEdit(key, t, v, save) {
  const k = `${key}|${t.song.id}`;
  clearTimeout(pendingEdits.get(k)?.timer);
  const e = { v };
  e.run = () => {
    clearTimeout(e.timer);
    e.saving ||= Promise.resolve(save(v)).finally(() => { if (pendingEdits.get(k) === e) pendingEdits.delete(k); });
  };
  e.timer = setTimeout(e.run, 500);
  pendingEdits.set(k, e);
}
const pendingValue = (key, t) => pendingEdits.get(`${key}|${t.song.id}`)?.v;
function dropEdit(key, t) {
  const k = `${key}|${t.song.id}`;
  clearTimeout(pendingEdits.get(k)?.timer);
  pendingEdits.delete(k);
}
async function flushSongEdits() {
  for (const e of pendingEdits.values()) e.run();
  await Promise.allSettled([...storing]);
}

// Work that ends after another song was picked or opened says whose it was.
function announceDone(song, text) {
  if (songTarget()?.song.id !== song.id) notify(`“${song.title}”: ${text}`, 'ok');
}

// ---- recording sync (Guitar Pro charts) ----

const AUDIO_ACCEPT = 'audio/*,.ogg,.mp3,.wav,.m4a,.aac,.flac,.opus,.webm,.xa';
const modelCache = new Map(); // `${songId}::${path}` -> parsed model.json

function syncOf(song) {
  return song?.source === 'guitarpro' ? { ...NO_SYNC, ...song.sync } : null;
}
const currentSync = () => syncOf(current?.song);

async function loadModel(song, path, fileMap) {
  const key = `${song.id}::${path}`;
  if (!modelCache.has(key)) {
    const blob = fileMap.get(path);
    if (!blob) throw new Error('This chart is missing its Guitar Pro model. Try re-importing the song.');
    modelCache.set(key, JSON.parse(await blob.text()));
  }
  return modelCache.get(key);
}

// Guitar Pro charts timed to a recording change tempo nearly every measure,
// so the chart viewer labels them with the score's tempos, and the BPM shown
// is the score's. Returns the BPM to display.
async function gpDisplayInfo(song, chartInfo, fileMap, dtx) {
  if (song.source !== 'guitarpro') return dtx.bpm;
  const nominal = chartInfo.bpm ?? dtx.bpm;
  const sync = { ...NO_SYNC, ...song.sync };
  if (!sync.audio || !chartInfo.model) return nominal;
  try {
    const model = await loadModel(song, chartInfo.model, fileMap);
    const lead = buildTimedChart(model, barTimesForSync(model, sync)).leadBars;
    const labels = new Map([[0, model.tempos[0].bpm]]);
    // Labels sit at measure starts; a mid-measure change shows on the next one.
    for (const t of model.tempos) labels.set(t.bar + lead + (t.tick === 0 ? 0 : 1), t.bpm);
    dtx.tempoLabels = labels;
  } catch (err) {
    console.warn('Tempo labels unavailable:', err);
  }
  return nominal;
}

function bgmTime(dtx) {
  return dtx?.chips.find((c) => c.ch === 0x01)?.time ?? 0;
}

// Sync changes are applied one at a time, in order.
let syncQueue = Promise.resolve();

// Regenerates a Guitar Pro song's charts for a sync state and stores them
// with the changed files. Updates fileMap; resolves to the updated song.
async function saveSongSync(song, fileMap, sync, putFiles = [], deletePaths = []) {
  for (const f of putFiles) fileMap.set(f.path, f.blob);
  for (const p of deletePaths) fileMap.delete(p);
  const charts = [];
  for (const d of song.dtxs) {
    const model = await loadModel(song, d.model, fileMap);
    charts.push({ path: d.path, origPath: d.path, blob: dtxBlob(gpChartText(model, sync, d.path)) });
  }
  for (const f of charts) fileMap.set(f.path, f.blob);
  const size = [...fileMap.values()].reduce((a, b) => a + b.size, 0);
  // Only sync and size change; the rest of the stored record (box, artist,
  // …) stays as it is now, not as it was when the chart was opened.
  const saved = await patchSong(song.id, (s) => { s.sync = sync; s.size = size; }, [...putFiles, ...charts], deletePaths);
  if (!saved) throw new Error('This song was deleted from the library.');
  return saved;
}

// Regenerates every chart of a Guitar Pro song for a new sync state and saves it. When it is
// open, it is reloaded at the same point of the recording.
// patch: an object, or a (sync) => object | null function that runs in
// queue order, so it sees every earlier change (null = nothing to do).
function applySync(t, patch, { putFiles = [], deletePaths = [] } = {}) {
  const { id } = t.song;
  let stored;
  track(new Promise((r) => { stored = r; }));
  syncQueue = syncQueue.then(async () => {
    await opening;
    const busy = isLive(id) || el.screenPlayer.hidden; // no overlay over another song's stage
    try {
      const song = await latestSong(id);
      if (!song) throw new Error('This song is no longer in the library.');
      const before = syncOf(song);
      if (!before) return;
      if (typeof patch === 'function') patch = await patch(before);
      if (!patch) return;
      if (busy) showOverlay('Updating chart…');
      const fileMap = await filesOf(id);
      const updated = await saveSongSync(song, fileMap, { ...before, ...patch }, putFiles, deletePaths);
      stored();
      if (isLive(id)) {
        const { chartInfo } = current;
        const wasPlaying = player?.playing;
        const audioPos = (player?.time ?? 0) - bgmTime(currentDtx);
        player?.pause();
        current = { song: updated, chartInfo, fileMap };
        const next = parseDTX(decodeText(await fileMap.get(chartInfo.path).arrayBuffer()));
        await openChart(updated, chartInfo, {
          fileMap, at: Math.max(0, audioPos + bgmTime(next)), autoplay: !!wasPlaying,
        });
        renderSongList();
      } else {
        if (busy) hideOverlay();
        await renderSongList();
      }
    } catch (err) {
      console.error(err);
      if (busy) hideOverlay();
      notify(`Could not update the chart:\n${err.message}`);
    } finally {
      stored();
    }
    buildSongOptions();
  });
  return syncQueue;
}

function syncShiftValue(t) {
  return pendingValue('shift', t) ?? syncOf(t.song)?.shiftMs ?? 0;
}

// The value updates per click; the chart regenerates after the last one.
function setSyncShift(v, t) {
  pendEdit('shift', t, v, (shiftMs) => applySync(t, { shiftMs }));
  refreshSteppers('syncCoarse');
  refreshSteppers('syncFine');
}

function pickFile(accept) {
  return new Promise((resolve) => {
    // In the document while open: iOS Safari ignores clicks on detached inputs.
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.hidden = true;
    input.onchange = () => { resolve(input.files[0] || null); input.remove(); };
    input.addEventListener('cancel', () => { resolve(null); input.remove(); });
    document.body.append(input);
    input.click();
  });
}

async function attachRecording(t) {
  const file = await pickFile(AUDIO_ACCEPT);
  if (!file) return;
  showOverlay(`Decoding ${file.name}…`);
  let buffer;
  try {
    // Decoding here also fills the decode cache for the reload below.
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    buffer = await new SoundBank(player?.ctx || new OAC(1, 1, 44100)).decode(file);
  } catch {
    hideOverlay();
    notify(`Could not decode ${file.name}. Try an OGG, MP3, WAV, M4A or XA file.`);
    return;
  }
  const path = normPath('audio/' + basename(file.name));
  const before = syncOf(await latestSong(t.song.id));
  const old = before?.audio?.path;
  dropEdit('shift', t);
  await applySync(
    t,
    {
      audio: { path, name: file.name, size: file.size, duration: Math.round(buffer.duration * 1000) / 1000 },
      kit: false, // the recording already has the drums
      stems: null,
      ...NO_TIMING,
    },
    {
      putFiles: [{ path, origPath: file.name, blob: file }],
      deletePaths: [...(old && old !== path ? [old] : []), ...stemPaths(before)],
    },
  );
}

async function removeRecording(t) {
  const before = syncOf(await latestSong(t.song.id));
  if (!before?.audio) return;
  dropEdit('shift', t);
  applySync(t, { audio: null, kit: true, stems: null, ...NO_TIMING }, { deletePaths: [before.audio.path, ...stemPaths(before)] });
}

// ---- backing audio for chart-only DTX songs (AUDIO_CONTRACT §8) ----
// song.dtxAudio = { path, name, size, duration, shiftMs, barTimes, align }:
// a recording stored with the song that replaces the chart's BGM at play
// time (applyDtxTiming); the .dtx itself is never rewritten.
// song.ytBacking = { videoId, offsetMs, enabled }: a YouTube video that
// follows the chart clock when no recording is attached.

const DTX_AUDIO_WAV = 1295; // WAVZZ: the attached recording's BGM slot

let missingBgm = false;       // the open DTX chart has no playable backing track
let noAudioDismissed = null;  // song id whose missing-BGM bar was closed
let ytError = null;           // { code, embedBlocked, message } from the open video

const ytBacking = createYouTubeBacking({
  container: $('player-yt-frame'),
  getPlayer: () => player,
  onError: (info) => {
    ytError = info;
    updatePlayerAudioUI();
  },
});

function attachedDtxAudio(song, fileMap) {
  const a = song?.source !== 'guitarpro' ? song?.dtxAudio : null;
  return a?.path && fileMap?.has(a.path) ? a : null;
}

function currentDtxAudio() {
  return current ? attachedDtxAudio(current.song, current.fileMap) : null;
}

// The attached recording of the song options' target.
function dtxAudioOf(t) {
  return t.song.source !== 'guitarpro' && t.song.dtxAudio?.path ? t.song.dtxAudio : null;
}

function isDtxSong() {
  return !!current && current.song.source !== 'guitarpro';
}

function startYouTubeBacking({ videoId, offsetMs = 0 }) {
  ytError = null;
  ytBacking.load(videoId, { offsetMs, playSpeed: player?.playSpeed ?? 1 }).catch((err) => {
    ytError = { code: null, embedBlocked: false, message: err.message };
    updatePlayerAudioUI();
  });
}

function stopYouTubeBacking() {
  ytBacking.destroy();
  ytError = null;
}

// Missing-BGM bar and YouTube dock, from the open song's state.
function updatePlayerAudioUI() {
  const bar = $('player-noaudio-bar');
  const dock = $('player-yt-dock');
  const onPlayer = !el.screenPlayer.hidden && isDtxSong();
  const blocked = !!ytError?.embedBlocked;

  dock.hidden = !onPlayer || !ytBacking.active;
  if (!dock.hidden) {
    $('yt-offset').textContent = fmtMs(ytBacking.offsetMs);
    $('player-yt-err').hidden = !ytError;
    $('player-yt-err-msg').textContent = ytError?.message || '';
  }

  bar.hidden = !onPlayer || noAudioDismissed === current?.song.id || currentDtxAudio()
    || !(blocked || (missingBgm && !ytBacking.active));
  if (bar.hidden) return;
  $('player-noaudio-msg').textContent = blocked ? `🔇 ${ytError.message}` : '🔇 No backing audio found in this chart.';
  const yt = $('noaudio-yt');
  const known = ytCandidate();
  yt.hidden = blocked;
  yt.textContent = known ? '▶ Play with YouTube' : '▶ Link YouTube…';
  yt.title = known ? 'Play the song’s YouTube video in sync with the chart.' : 'Paste a YouTube link of this song to play it in sync with the chart.';
}

function ytCandidate() {
  const s = current?.song;
  return s?.ytBacking?.videoId || s?.catalog?.youtube || null;
}

async function promptYouTube() {
  const v = await promptDialog('A YouTube link or video id of this song.', {
    title: 'Link YouTube backing', value: ytCandidate() ? `https://youtu.be/${ytCandidate()}` : '', placeholder: 'https://youtu.be/…', okLabel: 'Link',
  });
  const t = songTarget();
  if (t && v != null && v.trim()) enableYouTubeBacking(t, v);
}

// Saves a change to a DTX song (plus file changes). When it is open, reload: true also reloads
// the chart at the same point of its backing audio. Changes run in order.
let dtxQueue = Promise.resolve();
function saveDtxSong(t, change, { putFiles = [], deletePaths = [], reload = true } = {}) {
  const { id } = t.song;
  let stored;
  track(new Promise((r) => { stored = r; }));
  dtxQueue = dtxQueue.then(async () => {
    await opening;
    const busy = reload && (isLive(id) || el.screenPlayer.hidden); // no overlay over another song's stage
    if (busy) showOverlay('Updating chart…');
    try {
      const fileMap = await filesOf(id);
      for (const f of putFiles) fileMap.set(f.path, f.blob);
      for (const p of deletePaths) fileMap.delete(p);
      const size = [...fileMap.values()].reduce((a, b) => a + b.size, 0);
      const saved = await patchSong(id, (s) => { change(s); s.size = size; }, putFiles, deletePaths);
      stored();
      if (!saved) throw new Error('This song was deleted from the library.');
      if (!isLive(id)) {
        if (busy) hideOverlay();
        await renderSongList();
      } else {
        if (!reload) {
          current = { ...current, song: saved };
        } else {
          const { chartInfo } = current;
          const wasPlaying = player?.playing;
          const audioAt = (player?.time ?? 0) - bgmTime(currentDtx);
          player?.pause();
          current = { song: saved, chartInfo, fileMap };
          await openChart(saved, chartInfo, { fileMap, audioAt, autoplay: !!wasPlaying });
        }
        renderSongList();
      }
    } catch (err) {
      console.error(err);
      if (busy) hideOverlay();
      notify(`Could not update the song:\n${err.message}`);
    } finally {
      stored();
    }
    buildSongOptions();
    updatePlayerAudioUI();
  });
  return dtxQueue;
}

// A path in the song for a new file that never replaces one of the chart's own.
function freeAudioPath(fileMap, name, mine) {
  const base = normPath('audio/' + basename(name));
  if (base === mine || !fileMap.has(base)) return base;
  for (let i = 2; ; i++) {
    const p = normPath(`audio/attached-${i}-${basename(name)}`);
    if (p === mine || !fileMap.has(p)) return p;
  }
}

async function attachDtxAudio(t = songTarget()) {
  if (!t || t.song.source === 'guitarpro') return;
  const file = await pickFile(AUDIO_ACCEPT);
  if (!file) return;
  showOverlay(`Decoding ${file.name}…`);
  let buffer;
  try {
    // Decoding here also fills the decode cache for the reload below.
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    buffer = await new SoundBank(player?.ctx || new OAC(1, 1, 44100)).decode(file);
  } catch {
    hideOverlay();
    notify(`Could not decode ${file.name}. Try an OGG, MP3, WAV, M4A or XA file.`);
    return;
  }
  if (isLive(t.song.id)) stopYouTubeBacking(); // never alongside a local recording
  const old = (await latestSong(t.song.id))?.dtxAudio?.path || null;
  const path = freeAudioPath(await filesOf(t.song.id), file.name, old);
  dropEdit('dtxShift', t);
  dropEdit('yt', t);
  await saveDtxSong(t, (s) => {
    s.dtxAudio = {
      path, name: file.name, size: file.size,
      duration: Math.round(buffer.duration * 1000) / 1000,
      shiftMs: 0, barTimes: null, align: null,
    };
    if (s.ytBacking?.enabled) s.ytBacking = { ...s.ytBacking, enabled: false };
  }, {
    putFiles: [{ path, origPath: file.name, blob: file }],
    deletePaths: old && old !== path ? [old] : [],
  });
}

async function removeDtxAudio(t) {
  const old = (await latestSong(t.song.id))?.dtxAudio?.path;
  if (!old) return;
  dropEdit('dtxShift', t);
  saveDtxSong(t, (s) => { delete s.dtxAudio; }, { deletePaths: [old] });
}

function resetDtxTiming(t) {
  dropEdit('dtxShift', t);
  saveDtxSong(t, (s) => { if (s.dtxAudio) s.dtxAudio = { ...s.dtxAudio, shiftMs: 0, barTimes: null, align: null }; });
}

async function autoAlignDtx(t) {
  const audio = dtxAudioOf(t);
  if (!audio || aligning) return;
  const { song, chartInfo } = t;
  const controller = new AbortController();
  aligning = { controller, progress: 0, songId: song.id };
  buildSongOptions();
  try {
    const fileMap = await filesOf(song.id);
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const buffer = await new SoundBank(player?.ctx || new OAC(1, 1, 44100)).decode(fileMap.get(audio.path));
    // The chart as written: alignment maps its own measures to the recording.
    const raw = parseDTX(decodeText(await fileMap.get(chartInfo.path).arrayBuffer()));
    const { alignDtxRecording } = await import('./align.js');
    const res = await alignDtxRecording(buffer, raw, {
      signal: controller.signal,
      onProgress: (p) => { if (aligning) { aligning.progress = p; updateAlignStatus(); } },
    });
    aligning = null;
    const uncertain = res.confidence.map((c, b) => (c !== null && c < 0.35 ? b : -1)).filter((b) => b >= 0);
    dropEdit('dtxShift', t);
    await saveDtxSong(t, (s) => {
      if (s.dtxAudio?.path !== audio.path) return; // replaced or removed meanwhile
      s.dtxAudio = {
        ...s.dtxAudio,
        barTimes: res.barTimes,
        shiftMs: 0,
        align: { overall: res.overall, method: res.method, uncertain, at: Date.now() },
      };
    });
    announceDone(song, 'aligned to its recording.');
  } catch (err) {
    aligning = null;
    if (err.name !== 'AbortError') {
      console.error(err);
      notify(`Auto-align failed:\n${err.message}`);
    }
    buildSongOptions();
  }
}

function dtxShiftValue(t) {
  return pendingValue('dtxShift', t) ?? dtxAudioOf(t)?.shiftMs ?? 0;
}

// The value updates per click; the chart reloads after the last one.
function setDtxShift(v, t) {
  pendEdit('dtxShift', t, v, (shiftMs) => saveDtxSong(t, (s) => { if (s.dtxAudio) s.dtxAudio = { ...s.dtxAudio, shiftMs }; }));
  refreshSteppers('dtxCoarse');
  refreshSteppers('dtxFine');
}

// On the stage the running video counts; elsewhere what is stored.
function ytEnabled(t) {
  return t.live ? ytBacking.active : !!t.song.ytBacking?.enabled && !dtxAudioOf(t);
}
function ytOffsetValue(t) {
  return pendingValue('yt', t) ?? (t.live && ytBacking.active ? ytBacking.offsetMs : t.song.ytBacking?.offsetMs || 0);
}

async function enableYouTubeBacking(t, videoIdOrUrl) {
  if (t.song.source === 'guitarpro') return;
  const videoId = parseYouTubeId(videoIdOrUrl);
  if (!videoId) {
    notify('That doesn’t look like a YouTube link or video id.');
    return;
  }
  if (dtxAudioOf(t)) {
    notify('This song has an attached audio file, which plays instead of YouTube. Remove it first to use YouTube backing.');
    return;
  }
  const offsetMs = t.song.ytBacking?.videoId === videoId ? ytOffsetValue(t) : 0;
  const ytb = { videoId, offsetMs, enabled: true };
  dropEdit('yt', t);
  if (isLive(t.song.id)) {
    startYouTubeBacking(ytb);
    updatePlayerAudioUI();
  }
  await saveDtxSong(t, (s) => { s.ytBacking = ytb; }, { reload: false });
}

async function disableYouTubeBacking(t) {
  const offsetMs = ytOffsetValue(t);
  dropEdit('yt', t);
  if (isLive(t.song.id)) {
    stopYouTubeBacking();
    updatePlayerAudioUI();
  }
  await saveDtxSong(t, (s) => { if (s.ytBacking) s.ytBacking = { ...s.ytBacking, offsetMs, enabled: false }; }, { reload: false });
}

// On the stage it applies at once; saved shortly after the last change.
function setYouTubeOffset(ms, t = songTarget()) {
  if (!t || !ytEnabled(t)) return;
  const offsetMs = Math.max(-600000, Math.min(600000, Math.round(ms)));
  if (isLive(t.song.id)) ytBacking.setOffsetMs(offsetMs);
  pendEdit('yt', t, offsetMs, () => saveDtxSong(t, (s) => { if (s.ytBacking) s.ytBacking = { ...s.ytBacking, offsetMs }; }, { reload: false }));
  refreshSteppers('ytCoarse');
  refreshSteppers('ytFine');
  updatePlayerAudioUI();
}

// Locks the video's current time onto the chart's playhead: pause both at
// the same beat (e.g. beat 1 of the first measure), then tap.
function syncYouTubeBeat1() {
  const ytTime = ytBacking.getCurrentTime();
  if (!player || ytTime == null) {
    notify('The YouTube video isn’t ready yet.');
    return;
  }
  if (player.countingIn) return;
  setYouTubeOffset((ytTime - player.time) * 1000);
}

$('noaudio-yt').onclick = () => { const id = ytCandidate(); if (id) enableYouTubeBacking(songTarget(), id); else promptYouTube(); };
$('noaudio-attach').onclick = () => attachDtxAudio();
$('noaudio-close').onclick = () => { noAudioDismissed = current?.song.id ?? null; updatePlayerAudioUI(); };
$('yt-sync').onclick = () => syncYouTubeBeat1();
$('yt-attach').onclick = () => attachDtxAudio();
$('yt-err-attach').onclick = () => attachDtxAudio();
$('yt-close').onclick = () => disableYouTubeBacking();
for (const b of document.querySelectorAll('#player-yt-dock [data-nudge]')) {
  b.onclick = () => setYouTubeOffset(ytBacking.offsetMs + Number(b.dataset.nudge));
}

// ---- drum separation (separate.js) ----

function stemPaths(sync) {
  return Object.values(sync?.stems?.files || {});
}

// Decodes the open song's drum stems and hands them to the player, which
// slices one keysound per drum note. missing / failed collect problems.
async function loadStemKeysounds(song, fileMap, dtx, missing, failed) {
  const sync = song.source === 'guitarpro' ? { ...NO_SYNC, ...song.sync } : null;
  if (!stemsInUse(sync)) {
    player.setStemKeysounds(null);
    return;
  }
  setLoadText('Decoding drum stems…');
  const buffers = {};
  for (const [name, path] of Object.entries(sync.stems.files)) {
    if (name === 'nodrums') continue;
    const blob = fileMap.get(path);
    if (!blob) { missing.push(path); continue; }
    try { buffers[name] = await player.bank.decode(blob); } catch { failed.push(path); }
  }
  player.setStemKeysounds(buffers, bgmTime(dtx));
}

let separating = null; // { controller, progress, phase, songId, t0 } while running
let modelState = null; // listModels() result; null until first read
let modelTask = null;  // { controller, text } while a model installs

function modelsReady() {
  return !!(modelState?.drums && modelState?.drumsep);
}

async function refreshModels() {
  modelState = await listModels().catch(() => ({ drums: null, drumsep: null }));
  buildModelsSection();
  buildSongOptions();
}

async function separateDrums(t) {
  const { song } = t;
  const sync = syncOf(song);
  if (!sync?.audio || separating) return;
  const controller = new AbortController();
  separating = { controller, progress: 0, phase: 'Starting', songId: song.id, t0: performance.now() };
  buildSongOptions();
  try {
    const fileMap = await filesOf(song.id);
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const buffer = await new SoundBank(player?.ctx || new OAC(1, 1, 44100)).decode(fileMap.get(sync.audio.path));
    const { separateRecording, STEM_DIR } = await import('./separate.js');
    const res = await separateRecording(buffer, {
      signal: controller.signal,
      onProgress: (p, phase, stats) => {
        if (!separating) return;
        separating.progress = p;
        if (phase) { separating.phase = phase; separating.stats = ''; }
        if (stats) separating.stats = stats;
        updateSeparateStatus();
      },
    });
    separating = null;
    const files = {};
    const putFiles = [];
    for (const [name, blob] of Object.entries(res.files)) {
      const path = STEM_DIR + name + (blob.type === 'audio/ogg' ? '.ogg' : '.flac');
      files[name] = path;
      putFiles.push({ path, origPath: path, blob });
    }
    const stems = {
      files,
      models: res.models,
      backend: res.backend,
      seconds: Math.round(res.seconds),
      bytes: putFiles.reduce((a, f) => a + f.blob.size, 0),
      at: Date.now(),
      use: true,
    };
    // Stored with its own song, whichever is picked or open by now.
    const old = stemPaths(syncOf(await latestSong(song.id))).filter((p) => !Object.values(files).includes(p));
    await applySync(t, (now) => (now.audio?.path === sync.audio.path ? { stems, kit: false } : null), { putFiles, deletePaths: old });
    announceDone(song, 'drums separated.');
  } catch (err) {
    separating = null;
    if (err.name !== 'AbortError') {
      console.error(err);
      notify(`Drum separation failed:\n${err.message}`);
    }
    buildSongOptions();
  }
}

async function removeStems(t) {
  const paths = stemPaths(syncOf(await latestSong(t.song.id)));
  if (!paths.length) return;
  applySync(t, { stems: null }, { deletePaths: paths });
}

function separateStatusText(sync, t) {
  if (separating && separating.songId === t.song.id) {
    const { progress, phase, t0, stats } = separating;
    let text = `${phase}… ${Math.round(progress * 100)}%`;
    const elapsed = (performance.now() - t0) / 1000;
    if (progress > 0.03 && elapsed > 5) text += ` · about ${fmtTime((elapsed / progress) * (1 - progress) + 30)} left`;
    if (stats) text += ` · ${stats}`;
    return text;
  }
  const st = sync.stems;
  if (st) {
    const size = st.bytes ? `, ${fmtSize(st.bytes)}` : '';
    const how = `Separated with ${st.models.join(' + ')} (${st.backend}, ${fmtTime(st.seconds)}${size}).`;
    if (!st.use) return `${how} Off: the full recording plays.`;
    let text = `${how} The recording plays without its drums, and every drum note plays its own hit from it.`;
    if (!sync.barTimes && !sync.align) text += ' Align the chart first so each note finds its hit.';
    return text;
  }
  if (!modelState) return '';
  if (!modelsReady()) return 'Splits the recording into a drumless backing track and one keysound per drum note. Install the two separation models first (Settings → Drum separation).';
  let text = 'Splits the recording into a drumless backing track and one keysound per drum note. Takes a few minutes.';
  if (!navigator.gpu) text += ' This browser has no WebGPU, so it runs on the CPU and is much slower.';
  return text;
}

function updateSeparateStatus() {
  const node = document.getElementById('sync-sep-status');
  const t = songTarget();
  const sync = syncOf(t?.song);
  if (node && sync) node.textContent = separateStatusText(sync, t);
}

function pickFiles(accept) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = true;
    input.hidden = true;
    input.onchange = () => { resolve([...input.files]); input.remove(); };
    input.addEventListener('cancel', () => { resolve([]); input.remove(); });
    document.body.append(input);
    input.click();
  });
}

async function installModels(kind) {
  if (modelTask) return;
  let run;
  if (kind === 'files') {
    const files = await pickFiles('.onnx,.json');
    if (!files.length) return;
    run = (opts) => installFromFiles(files, opts);
  } else {
    const url = await promptDialog('URL of a model’s .json manifest (its .onnx must sit next to it, and the server must allow CORS).', {
      title: 'Install model from URL', placeholder: 'https://…/model.json', okLabel: 'Install', type: 'url',
    });
    if (!url?.trim()) return;
    run = (opts) => installFromUrl(url.trim(), opts);
  }
  const controller = new AbortController();
  modelTask = { controller, text: 'Installing…' };
  buildModelsSection();
  try {
    await run({
      signal: controller.signal,
      onProgress: (p, m) => {
        if (!modelTask) return;
        modelTask.text = `Installing ${m.name}… ${Math.round(p * 100)}%`;
        const node = document.getElementById('model-status');
        if (node) node.textContent = modelTask.text;
      },
    });
  } catch (err) {
    if (err.name !== 'AbortError') {
      console.error(err);
      notify(`Model install failed:\n${err.message}`);
    }
  }
  modelTask = null;
  await refreshModels();
}

function buildModelsSection() {
  const wrap = $('model-opts');
  if (!wrap) return;
  wrap.replaceChildren();
  const note = (text) => {
    const p = document.createElement('p');
    p.className = 'panel-note';
    p.textContent = text;
    wrap.append(p);
    return p;
  };
  if (!opfsAvailable()) {
    note('This browser can’t store separation models.');
    return;
  }
  const row = (text, ...nodes) => {
    const r = document.createElement('span');
    r.className = 'display-row sync-recording';
    r.append(text, ...nodes);
    wrap.append(r);
    return r;
  };
  const button = (text, onclick, title = '') => {
    const b = document.createElement('button');
    b.className = 'btn small';
    b.textContent = text;
    b.title = title;
    b.onclick = onclick;
    return b;
  };
  for (const [role, label] of Object.entries(ROLES)) {
    const m = modelState?.[role];
    const name = document.createElement('span');
    name.className = 'sync-file';
    name.textContent = modelState ? (m ? `${m.manifest.name} (${fmtSize(m.size)})` : 'Not installed') : '…';
    name.title = m ? `${m.manifest.stems.join(', ')} · ${m.manifest.sampleRate} Hz` : '';
    const actions = document.createElement('span');
    if (m && !modelTask) {
      actions.append(button('Remove', async () => {
        if (!(await confirmDialog(`Remove the ${label.toLowerCase()} (${m.manifest.name})?`, { title: 'Remove model?', okLabel: 'Remove', danger: true }))) return;
        await removeModel(role);
        await refreshModels();
      }));
    }
    row(label, name, actions);
  }
  const actions = document.createElement('span');
  if (modelTask) {
    actions.append(button('Cancel', () => modelTask?.controller.abort()));
  } else {
    actions.append(
      button('Import files…', () => installModels('files'), 'Pick a model’s .onnx and .json files (both models at once is fine).'),
      button('From URL…', () => installModels('url'), 'Download a model from the URL of its .json manifest.'),
    );
  }
  row('Add', actions);
  const status = note(modelTask?.text || '');
  status.id = 'model-status';
  if (!modelTask) {
    note('Models made from Music-Source-Separation-Training checkpoints with tools/msst-onnx/export.py (see its README). ' +
      'They stay in this browser. ' + (navigator.gpu ? 'Runs on the GPU (WebGPU).' : 'No WebGPU here: separation runs on the CPU and is slow.'));
  }
  if (!modelState) refreshModels();
}


// ---- automatic alignment ----

let aligning = null; // { controller, progress, songId } while running

// All charts of a song share its measures; their notes together give the
// alignment the most to go on.
async function songAlignModel(song, fileMap) {
  const models = [];
  for (const d of song.dtxs) models.push(await loadModel(song, d.model, fileMap));
  const bars = models[0].bars.map((b, i) => ({ ticks: b.ticks, notes: models.flatMap((m) => m.bars[i]?.notes || []) }));
  return { ...models[0], bars };
}

async function autoAlign(t, pins = null) {
  const { song } = t;
  const sync = syncOf(song);
  if (!sync?.audio || aligning) return;
  pins ??= sync.pins || [];
  const controller = new AbortController();
  aligning = { controller, progress: 0, songId: song.id };
  buildSongOptions();
  try {
    const fileMap = await filesOf(song.id);
    const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const buffer = await new SoundBank(player?.ctx || new OAC(1, 1, 44100)).decode(fileMap.get(sync.audio.path));
    const model = await songAlignModel(song, fileMap);
    const { alignRecording } = await import('./align.js');
    const res = await alignRecording(buffer, model, {
      pins,
      signal: controller.signal,
      onProgress: (p) => { if (aligning) { aligning.progress = p; updateAlignStatus(); } },
    });
    aligning = null;
    const uncertain = res.confidence.map((c, b) => (c !== null && c < 0.35 ? b : -1)).filter((b) => b >= 0);
    dropEdit('shift', t);
    // Nothing to do when the recording was replaced or removed meanwhile.
    await applySync(t, (now) => (now.audio?.path === sync.audio.path ? {
      barTimes: res.barTimes,
      shiftMs: 0,
      pins,
      align: { overall: res.overall, method: res.method, uncertain, at: Date.now() },
    } : null));
    announceDone(song, 'aligned to its recording.');
  } catch (err) {
    aligning = null;
    if (err.name !== 'AbortError') {
      console.error(err);
      notify(`Auto-align failed:\n${err.message}`);
    }
    buildSongOptions();
  }
}

// Pins the measure nearest the playhead to this point of the recording (as
// heard, so minus the output latency the display offset compensates), then
// re-aligns. Pins are soft (±0.25 s), so tapping a little late is fine.
async function pinAtPlayhead() {
  const sync = currentSync();
  if (!sync?.audio || !player || aligning) return;
  const { song, chartInfo, fileMap } = current;
  const model = await loadModel(song, chartInfo.model, fileMap);
  const now = player.time - bgmTime(currentDtx) - (settings.offsetMs / 1000) * player.playSpeed;
  const times = barTimesForSync(model, sync);
  let bar = 0;
  for (let b = 1; b < model.bars.length; b++) if (Math.abs(times[b] - now) < Math.abs(times[bar] - now)) bar = b;
  // Keep the pins in order: drop any the new one contradicts.
  const pins = (sync.pins || []).filter((p) => p.bar !== bar && (p.bar < bar ? p.time < now : p.time > now));
  pins.push({ bar, time: now });
  pins.sort((a, b) => a.bar - b.bar);
  autoAlign({ song, chartInfo, live: true }, pins);
}

// Lead-in measures of a song's charts; null when its score isn't loaded (off the stage).
function leadBarsOf(t) {
  const sync = syncOf(t.song);
  if (!sync?.audio) return 0;
  const model = modelCache.get(`${t.song.id}::${t.chartInfo.model}`);
  if (!model) return null;
  try { return buildTimedChart(model, barTimesForSync(model, sync)).leadBars; } catch { return 0; }
}

// Measure numbers as the player shows them (lead-in measures included).
function measureList(bars, lead) {
  const nums = bars.map((b) => b + lead);
  const parts = [];
  for (let i = 0; i < nums.length; i++) {
    let j = i;
    while (j + 1 < nums.length && nums[j + 1] === nums[j] + 1) j++;
    const a = String(nums[i]).padStart(3, '0');
    parts.push(j > i ? `${a}–${String(nums[j]).padStart(3, '0')}` : a);
    i = j;
  }
  return parts.length > 6 ? parts.slice(0, 6).join(', ') + ', …' : parts.join(', ');
}

function alignStatusText(sync, t) {
  if (aligning && aligning.songId === t.song.id) return `Aligning… ${Math.round(aligning.progress * 100)}%`;
  const a = sync.align;
  if (!a) return 'Not aligned yet. Auto-align times every measure to the recording.';
  const pct = Math.round(a.overall * 100);
  let text = `${a.method === 'constant' ? 'Steady tempo' : 'Follows the recording’s tempo'} · ${pct}% confident.`;
  if (a.overall < 0.5) {
    text += syncOf(t.song)
      ? ' This may be wrong: while it plays, press P at a few downbeats to pin them, which re-aligns.'
      : ' This may be wrong: check it while it plays, and Reset if it drifts.';
  }
  else if (a.uncertain?.length) {
    const lead = leadBarsOf(t);
    const many = a.uncertain.length > 1 ? 's' : '';
    text += lead == null ? ` Uncertain in ${a.uncertain.length} measure${many}.` : ` Uncertain: measure${many} ${measureList(a.uncertain, lead)}.`;
  }
  if (sync.pins?.length) text += ` ${sync.pins.length} pinned.`;
  return text;
}

function updateAlignStatus() {
  const node = document.getElementById('sync-align-status');
  const t = songTarget();
  const sync = t && (syncOf(t.song) || dtxAudioOf(t));
  if (node && sync) node.textContent = alignStatusText(sync, t);
}

// One element, moved to wherever the options show now (so open sections and ids are kept):
// the Arcade info pane, the panel over Modern's bar, or Settings → This song on the stage.
const songOpts = (() => {
  const root = document.createElement('div');
  root.className = 'song-opts';
  const main = document.createElement('div');
  main.className = 'song-opts-main';
  const box = document.createElement('details');
  box.className = 'song-opts-sec';
  const head = document.createElement('summary');
  const title = document.createElement('span');
  const state = document.createElement('span');
  state.className = 'song-opts-state';
  head.append(icon('chevron-right', 'icon icon-sm'), title, state);
  const rows = document.createElement('div');
  rows.className = 'opts-list';
  box.append(head, rows);
  root.append(main, box);
  return { root, main, title, state, rows };
})();
const SONG_OPTS_WIDE = matchMedia('(min-width: 820px)'); // Arcade: narrower, the pane sits over the wheel
let songOptsFor = null; // the target they were built for

function songOptsHost(t) {
  if (t.live) return $('song-opts');
  if (settings.aesthetic === 'arcade' && SONG_OPTS_WIDE.matches) return $('lib-arcade-showcase').querySelector('.arc-options');
  if (settings.aesthetic === 'studio') return $('lib-daw-inspector').querySelector('.daw-options');
  return $('song-options-body');
}

// Puts the options where they belong and rebuilds them when they are for another song or chart.
function paintSongOptions() {
  const t = songTarget();
  const host = t && songOptsHost(t);
  if (!host) {
    songOpts.root.remove();
    songOptsFor = null;
    togglePopover('song-options-panel', false);
    return;
  }
  if (songOpts.root.parentNode !== host) host.replaceChildren(songOpts.root);
  if (host.id !== 'song-options-body') togglePopover('song-options-panel', false);
  if (songOptsFor?.song !== t.song || songOptsFor.chartInfo.path !== t.chartInfo.path || songOptsFor.live !== t.live) buildSongOptions();
}

function buildSongOptions() {
  const t = songTarget();
  if (!t) { paintSongOptions(); return; }
  songOptsFor = t;
  $('song-options-title').textContent = t.song.title || 'Untitled';
  $('song-opts-name').textContent = t.song.title || 'Untitled';
  const { main, title, state, rows } = songOpts;

  const ctls = document.createElement('div');
  ctls.className = 'song-opts-ctls';
  const chart = t.chartInfo.label || t.chartInfo.title || basename(t.chartInfo.path);
  ctls.append(
    labelledCtl('Count-in', makeStepper('countIn', t).el, 'Clicks before the bar you come in at, for this song (all its charts)'),
    labelledCtl('Offset', makeStepper('offsetChart', t).el,
      `Extra offset for this chart (${chart}), added on top of the global display offset (song-time ms, scales with play speed)`),
  );
  main.replaceChildren(ctls, countInDetails(t));

  const heading = (text) => {
    const h = document.createElement('span');
    h.className = 'sync-subhead';
    h.textContent = text;
    rows.append(h);
  };
  const sync = syncOf(t.song);
  title.textContent = sync ? 'Backing audio & feet' : 'Backing audio';
  state.textContent = (sync ? sync.audio : dtxAudioOf(t))?.name
    || (sync ? 'Drum sounds only' : ytEnabled(t) ? 'YouTube' : 'From the chart');
  rows.replaceChildren();
  if (sync) {
    heading('Recording');
    buildSyncSection(rows, t, sync);
    heading('Guitar Pro feet');
    buildFeetSection(rows, t, sync);
  } else buildDtxAudioSection(rows, t);
  // Freshly made controls register themselves; put the block in place last.
  paintSongOptions();
}
SONG_OPTS_WIDE.addEventListener('change', () => paintSongOptions());

// Recording, timing and stems of a Guitar Pro song.
function buildSyncSection(wrap, t, sync) {
  const row = (text, ...nodes) => {
    const r = document.createElement('span');
    r.className = 'display-row';
    r.append(text, ...nodes);
    wrap.append(r);
    return r;
  };
  const button = (text, onclick, title = '') => {
    const b = document.createElement('button');
    b.className = 'btn small';
    b.textContent = text;
    b.title = title;
    b.onclick = onclick;
    return b;
  };

  const name = document.createElement('span');
  name.className = 'sync-file';
  name.textContent = sync.audio ? `${sync.audio.name} (${fmtTime(sync.audio.duration)})` : 'None';
  name.title = sync.audio?.name || '';
  const actions = document.createElement('span');
  actions.append(button(sync.audio ? 'Replace…' : 'Attach…', () => attachRecording(t), 'Pick an audio file of this song (OGG, MP3, WAV, M4A…). It is stored with the song in this browser.'));
  if (sync.audio) actions.append(button('Remove', () => removeRecording(t)));
  row(name, actions).classList.add('sync-recording');

  const kit = document.createElement('input');
  kit.type = 'checkbox';
  kit.checked = sync.kit !== false;
  kit.onchange = () => applySync(t, { kit: kit.checked });
  const kitLabel = document.createElement('label');
  kitLabel.append(kit, ' Play drum kit');
  kitLabel.title = 'Play the built-in drum sounds for the chart’s notes. Off by default with a recording, since it already has the drums.';
  row('Drum sounds', kitLabel);

  if (sync.audio) {
    const coarse = makeStepper('syncCoarse', t);
    coarse.el.title = 'Move the chart against the recording: positive = notes later. 100 ms steps.';
    row('Shift chart', coarse.el);
    const fine = makeStepper('syncFine', t);
    fine.el.title = 'Fine shift, 5 ms steps.';
    row('Fine shift', fine.el);

    const running = aligning && aligning.songId === t.song.id;
    const alignActions = document.createElement('span');
    if (running) {
      alignActions.append(button('Cancel', () => aligning?.controller.abort()));
    } else {
      alignActions.append(alignButton(sync.align, () => autoAlign(t)));
      if (sync.barTimes || sync.pins?.length) {
        alignActions.append(button('Reset', () => applySync(t, { ...NO_TIMING }), 'Back to the score’s own tempo (clears the alignment, pins and shift).'));
      }
    }
    row('Timing', alignActions).classList.add('sync-recording');
    const status = document.createElement('span');
    status.id = 'sync-align-status';
    status.className = 'sync-status';
    status.textContent = alignStatusText(sync, t);
    wrap.append(status);

    if (!running && t.live) {
      const pinActions = document.createElement('span');
      pinActions.append(button('Pin (P)', pinAtPlayhead,
        'While the recording plays, press at a downbeat: the nearest measure is pinned there and the chart re-aligns. Shortcut: P.'));
      if (sync.pins?.length) pinActions.append(button('Clear', () => applySync(t, { pins: [] }), 'Forget the pinned measures (keeps the current timing).'));
      row('Pins', pinActions).classList.add('sync-recording');
    }

    const sepRunning = separating && separating.songId === t.song.id;
    const sepActions = document.createElement('span');
    if (sepRunning) {
      sepActions.append(button('Cancel', () => separating?.controller.abort()));
    } else if (sync.stems) {
      const use = document.createElement('input');
      use.type = 'checkbox';
      use.checked = !!sync.stems.use;
      use.onchange = () => {
        const on = use.checked;
        applySync(t, (s) => (s.stems ? { stems: { ...s.stems, use: on }, kit: on ? false : s.kit } : null));
      };
      const useLabel = document.createElement('label');
      useLabel.append(use, ' Use');
      useLabel.title = 'Play the drumless backing track, with every drum note playing its own hit from the recording.';
      sepActions.append(useLabel, button('Remove', () => removeStems(t), 'Delete the separated stems of this song.'));
    } else {
      const b = button('Separate drums', () => separateDrums(t),
        'Split the recording into a drumless backing track and drum keysounds, in this browser.');
      b.disabled = !modelsReady() || !!separating;
      sepActions.append(b);
    }
    row('Drum stems', sepActions).classList.add('sync-recording');
    const sepStatus = document.createElement('span');
    sepStatus.id = 'sync-sep-status';
    sepStatus.className = 'sync-status';
    sepStatus.textContent = separateStatusText(sync, t);
    wrap.append(sepStatus);
    if (!modelState) refreshModels();
  }
}

const alignButton = (again, onclick) => {
  const b = document.createElement('button');
  b.className = 'btn small';
  b.textContent = again ? 'Re-align' : 'Auto-align';
  b.disabled = !!aligning; // one at a time
  b.title = aligning ? 'Another song is being aligned.' : 'Find where every measure falls in the recording, following its tempo changes.';
  b.onclick = onclick;
  return b;
};

// Audio & backing track of a chart-only DTX song: an attached recording
// (timed by shift / Auto-align) or a synced YouTube video.
function buildDtxAudioSection(wrap, t) {
  const audio = dtxAudioOf(t);
  const ytOn = ytEnabled(t);
  const row = (text, ...nodes) => {
    const r = document.createElement('span');
    r.className = 'display-row';
    r.append(text, ...nodes);
    wrap.append(r);
    return r;
  };
  const button = (text, onclick, title = '') => {
    const b = document.createElement('button');
    b.className = 'btn small';
    b.textContent = text;
    b.title = title;
    b.onclick = onclick;
    return b;
  };
  const heading = (text) => {
    const h = document.createElement('span');
    h.className = 'sync-subhead';
    h.textContent = text;
    wrap.append(h);
  };
  const note = (text) => {
    const p = document.createElement('p');
    p.className = 'panel-note';
    p.textContent = text;
    wrap.append(p);
  };

  heading('Local audio file');
  const name = document.createElement('span');
  name.className = 'sync-file';
  name.textContent = audio ? `${audio.name} (${fmtTime(audio.duration)})` : 'None';
  name.title = audio?.name || '';
  const actions = document.createElement('span');
  actions.append(button(audio ? 'Replace…' : 'Attach…', () => attachDtxAudio(t),
    'Pick an audio file of this song (OGG, MP3, WAV, M4A…). It plays as the backing track, stored with the song in this browser; the chart file is left as it is.'));
  if (audio) actions.append(button('Remove', () => removeDtxAudio(t)));
  row(name, actions).classList.add('sync-recording');

  if (audio) {
    const coarse = makeStepper('dtxCoarse', t);
    coarse.el.title = 'Move the chart against the recording: positive = notes later. 100 ms steps.';
    row('Shift chart', coarse.el);
    const fine = makeStepper('dtxFine', t);
    fine.el.title = 'Fine shift, 5 ms steps.';
    row('Fine shift', fine.el);

    const running = aligning && aligning.songId === t.song.id;
    const alignActions = document.createElement('span');
    if (running) {
      alignActions.append(button('Cancel', () => aligning?.controller.abort()));
    } else {
      alignActions.append(alignButton(audio.align, () => autoAlignDtx(t)));
      if (audio.barTimes || audio.shiftMs) {
        alignActions.append(button('Reset', () => resetDtxTiming(t), 'Back to the chart’s own tempo (clears the alignment and shift).'));
      }
    }
    row('Timing', alignActions).classList.add('sync-recording');
    const status = document.createElement('span');
    status.id = 'sync-align-status';
    status.className = 'sync-status';
    status.textContent = alignStatusText(audio, t);
    wrap.append(status);
  }

  heading('YouTube backing');
  const yb = t.song.ytBacking;
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'sync-yt-input';
  input.placeholder = 'YouTube link or video id';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.value = yb?.videoId || t.song.catalog?.youtube || '';
  input.onkeydown = (e) => { if (e.key === 'Enter') { e.preventDefault(); enableYouTubeBacking(t, input.value); } };
  const ytActions = document.createElement('span');
  if (ytOn) {
    ytActions.append(button('Disable', () => disableYouTubeBacking(t), 'Don’t play the YouTube video with this song.'));
  } else {
    const b = button('Enable', () => enableYouTubeBacking(t, input.value), 'Play this video in sync with the chart.');
    b.disabled = !!audio;
    if (audio) b.title = 'The attached audio file plays instead. Remove it to use YouTube.';
    ytActions.append(b);
  }
  row(input, ytActions).classList.add('sync-recording');

  if (ytOn) {
    const coarse = makeStepper('ytCoarse', t);
    coarse.el.title = 'Video time of the chart’s start: positive = the video runs ahead. 100 ms steps.';
    row('Video offset', coarse.el);
    const fine = makeStepper('ytFine', t);
    fine.el.title = 'Fine offset, 10 ms steps.';
    row('Fine video offset', fine.el);
    if (t.live) {
      const syncActions = document.createElement('span');
      syncActions.append(button('Sync here', syncYouTubeBeat1,
        'Lock the video’s current time onto the chart’s playhead: pause both at the same beat (e.g. the first downbeat), then press.'));
      row('Align', syncActions).classList.add('sync-recording');
    }
    if (t.live && ytError) note(`⚠ ${ytError.message}`);
  }
  note('YouTube needs a connection and only offers 0.25x steps of play speed. A local audio file plays offline, follows any play speed exactly (pitch kept), and can be auto-aligned.');
}

// ---- foot edits (Guitar Pro charts) ----

let editingFeet = false; // session only: taps in the tab strip edit feet

function setEditingFeet(on) {
  editingFeet = on;
  if (player) player.editFeet = on && current?.song.source === 'guitarpro';
}

// A tapped kick switches feet; a tapped hi-hat or pedal note toggles the
// pedal at that point. Edits are stored only where they differ from what
// the rules would do on their own.
function editFoot(chip) {
  if (chip.m == null || !current) return;
  const path = current.chartInfo.path;
  applySync(songTarget(), (sync) => (current?.chartInfo.path === path ? footEditPatch(chip, sync) : null));
}

async function footEditPatch(chip, sync) {
  const { song, chartInfo, fileMap } = current;
  const model = await loadModel(song, chartInfo.model, fileMap);
  const lead = sync.audio ? buildTimedChart(model, barTimesForSync(model, sync)).leadBars : 0;
  const bar = chip.m - lead;
  if (!model.bars[bar]) return null;
  const tick = Math.round(chip.pos * model.bars[bar].ticks);

  const feet = feetOf(sync);
  const edits = { ...(feet.edits[chartInfo.path] || {}) };
  const notesAt = (m) => m.bars[bar].notes.filter((n) => n.tick === tick).map((n) => n.ch);
  let key, want, auto;
  if (chip.ch === CH_BD || chip.ch === CH_LBD) {
    key = kickKey(bar, tick);
    want = notesAt(assignFeet(model, feet, edits)).includes(CH_LBD) ? 'R' : 'L';
    delete edits[key];
    auto = notesAt(assignFeet(model, feet, edits)).includes(CH_LBD) ? 'L' : 'R';
  } else {
    key = pedalKey(bar, tick);
    want = notesAt(assignFeet(model, feet, edits)).includes(CH_LP) ? '-' : '+';
    delete edits[key];
    auto = notesAt(assignFeet(model, feet, edits)).includes(CH_LP) ? '+' : '-';
  }
  if (want !== auto) edits[key] = want;
  const all = { ...feet.edits, [chartInfo.path]: edits };
  if (!Object.keys(edits).length) delete all[chartInfo.path];
  return { feet: { ...feet, edits: all } };
}

function editCount(sync, t) {
  return Object.keys(feetOf(sync).edits[t.chartInfo.path] || {}).length;
}

// Run-limit clicks update the value at once; the chart regenerates after
// the last one, like the sync shift.
function feetRunValue(t) {
  return pendingValue('run', t) ?? feetOf(syncOf(t.song)).runMs;
}

function setFeetRun(v, t) {
  pendEdit('run', t, v, (runMs) => applySync(t, (s) => ({ feet: { ...feetOf(s), runMs } })));
  refreshSteppers('feetRun');
}

function buildFeetSection(wrap, t, sync) {
  const row = (text, ...nodes) => {
    const r = document.createElement('span');
    r.className = 'display-row';
    r.append(text, ...nodes);
    wrap.append(r);
    return r;
  };
  const button = (text, onclick, title = '') => {
    const b = document.createElement('button');
    b.className = 'btn small';
    b.textContent = text;
    b.title = title;
    b.onclick = onclick;
    return b;
  };
  const feet = feetOf(sync);
  const check = (text, key, title) => {
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = !!feet[key];
    input.onchange = () => {
      const on = input.checked;
      applySync(t, (s) => ({ feet: { ...feetOf(s), [key]: on } }));
    };
    const label = document.createElement('label');
    label.append(input, ' ', text);
    label.title = title;
    return label;
  };
  row('Kicks', check('Split fast runs between both feet', 'kickSplit',
    'Kicks closer together than the run limit alternate right and left foot, by their place in the beat.'));
  row('Run limit', makeStepper('feetRun', t).el).title = 'Kicks at most this far apart count as one run.';
  row('Hi-hat', check('Close with the pedal', 'hhClose',
    'Adds a hi-hat pedal note where a closed hit follows an open hi-hat.'));

  const edit = document.createElement('input');
  edit.type = 'checkbox';
  edit.checked = editingFeet;
  edit.onchange = () => setEditingFeet(edit.checked);
  const editLabel = document.createElement('label');
  editLabel.append(edit, ' Edit in the tab strip');
  editLabel.title = 'While paused, tap a kick in the tab strip to switch feet, or a hi-hat note to add or remove the pedal. Needs the tab strip on.';
  const actions = document.createElement('span');
  if (t.live) actions.append(editLabel); // needs the tab strip
  const n = editCount(sync, t);
  if (n) {
    const path = t.chartInfo.path;
    actions.append(button(`Reset ${n} edit${n > 1 ? 's' : ''}`, () => applySync(t, (s) => {
      const f = feetOf(s);
      const edits = { ...f.edits };
      delete edits[path];
      return { feet: { ...f, edits } };
    }), 'Forget the note edits on this chart.'));
  }
  if (actions.childNodes.length) row('Edits', actions).classList.add('sync-recording');
}

// ---- storage ----

let storageBusy = false;

async function buildStorageSection() {
  const wrap = $('storage-opts');
  if (!wrap) return;
  const row = (text, ...nodes) => {
    const r = document.createElement('span');
    r.className = 'display-row';
    r.append(text, ...nodes);
    return r;
  };
  const note = (text) => {
    const p = document.createElement('p');
    p.className = 'panel-note';
    p.textContent = text;
    return p;
  };

  const keep = document.createElement('input');
  keep.type = 'checkbox';
  keep.checked = !!settings.keepVideos;
  keep.onchange = () => { settings.keepVideos = keep.checked; saveSettings(); };
  const keepLabel = document.createElement('label');
  keepLabel.append(keep, ' Keep videos when importing');
  keepLabel.title = 'The player doesn\u2019t show background videos, so imports skip them to save space. '
    + 'Turn this on to store them anyway.';

  const usage = document.createElement('span');
  usage.textContent = '\u2026';
  const videos = document.createElement('span');
  videos.className = 'sync-recording';
  videos.textContent = '\u2026';
  wrap.replaceChildren(row('Used', usage), row('Videos', videos), row('Import', keepLabel));

  let estimate = null, persisted = null, meta = [];
  try { estimate = await navigator.storage?.estimate?.(); } catch { /* unavailable */ }
  try { persisted = await navigator.storage?.persisted?.(); } catch { /* unavailable */ }
  try { meta = await listFileMeta(); } catch (err) { console.warn('storage listing failed', err); }

  const library = meta.reduce((a, f) => a + f.size, 0);
  usage.textContent = `Songs ${fmtSize(library)}` +
    (estimate?.quota ? ` \u00b7 this site ${fmtSize(estimate.usage || 0)} of ${fmtSize(estimate.quota)}` : '');
  if (persisted === false) {
    wrap.append(note('The browser may clear this library when the device runs low on space, or (Safari) after '
      + 'a week without visits. Installing the app to the Home Screen / Dock protects it.'));
  }

  const vids = meta.filter((f) => isVideoPath(f.path));
  const vidBytes = vids.reduce((a, f) => a + f.size, 0);
  videos.replaceChildren(vids.length
    ? `${vids.length} file${vids.length > 1 ? 's' : ''}, ${fmtSize(vidBytes)} `
    : 'None stored');
  if (!vids.length) return;
  const btn = document.createElement('button');
  btn.className = 'btn small';
  btn.textContent = 'Remove videos';
  btn.title = 'Delete the stored video files from every song. Charts and audio are kept.';
  btn.disabled = storageBusy;
  btn.onclick = async () => {
    if (!(await confirmDialog(`Remove ${vids.length} video file${vids.length > 1 ? 's' : ''} (${fmtSize(vidBytes)}) from the library? `
      + 'Charts and audio stay; the videos aren\u2019t played anyway.', { title: 'Remove videos?', okLabel: 'Remove', danger: true }))) return;
    storageBusy = true;
    btn.disabled = true;
    try {
      const bySong = new Map();
      for (const f of vids) {
        if (!bySong.has(f.songId)) bySong.set(f.songId, []);
        bySong.get(f.songId).push(f);
      }
      const songs = new Map((await listSongs()).map((s) => [s.id, s]));
      for (const [songId, files] of bySong) {
        if (!songs.has(songId)) continue; // orphaned files: leave them to deleteSong
        const freed = files.reduce((a, f) => a + f.size, 0);
        await patchSong(songId, (song) => { song.size = Math.max(0, (song.size || 0) - freed); }, [], files.map((f) => f.path));
      }
      notify(`Removed ${vids.length} video file${vids.length > 1 ? 's' : ''}, freeing ${fmtSize(vidBytes)}.`);
    } catch (err) {
      console.error(err);
      notify(`Failed to remove videos:\n${err.message}`);
    }
    storageBusy = false;
    await renderSongList();
    buildStorageSection();
  };
  videos.append(btn);
}

// Settings sheet (<dialog>): sections are rebuilt on each open so they show
// the current song; `tab` picks the section (default: the last one used).
function openSettingsPanel(tab) {
  buildPlaybackSection();
  buildSongOptions();
  buildModelsSection();
  buildLaneOrderList();
  buildNoteColorList();
  buildDisplayOpts();
  buildSkinSection();
  buildStorageSection();
  paintAppearanceControls();
  paintLanePresets();
  // This song: only for the chart on the stage.
  const live = !!songTarget()?.live;
  $('stab-song').hidden = !live;
  if (!live && $('stab-song').getAttribute('aria-selected') === 'true') selectTab($('settings-tabs'), $('stab-appearance'));
  if (typeof tab === 'string') selectTab($('settings-tabs'), $(`stab-${tab}`));
  closeCardMenu();
  closeTransient();
  if (!lanePanel.open) lanePanel.showModal();
  refreshRangeFills(lanePanel);
}

function closeSettingsPanel() {
  if (lanePanel.open) lanePanel.close();
}

initTablist($('settings-tabs'));
$('btn-player-settings').onclick = () => openSettingsPanel();
$('lane-panel-close').onclick = closeSettingsPanel;
lanePanel.addEventListener('click', (e) => {
  if (e.target === lanePanel) closeSettingsPanel(); // backdrop
});
$('btn-settings-export').onclick = () => { closeSettingsPanel(); exportLibrary(null); };

// Appearance: interface style cards, Dark vs Light / HC (also the nav quick toggle).
for (const r of document.querySelectorAll('input[name="aesthetic"]')) {
  r.addEventListener('change', () => { if (r.checked) setAppearance({ aesthetic: r.value }); });
}
for (const r of document.querySelectorAll('input[name="mode"]')) {
  r.addEventListener('change', () => { if (r.checked) setAppearance({ mode: r.value }); });
}
$('btn-theme-mode').onclick =() => setAppearance({ mode: settings.mode === 'light' ? 'dark' : 'light' });

// Lanes & Display quick presets: every lane (NX) or the merged 6-lane layout.
const ALL_GROUPS_OFF = { lc: false, lp: false, ft: false, rd: false };
const ALL_GROUPS_ON = { lc: true, lp: true, ft: true, rd: true };
function lanePresetNow() {
  const order = settings.laneOrder.join() === LANE_IDS.join() && !settings.hiddenLanes.length;
  const g = Object.keys(ALL_GROUPS_OFF).map((k) => !!settings.groups[k]);
  if (order && g.every((v) => !v)) return 'nx';
  if (order && g.every(Boolean)) return 'classic';
  return null;
}
function paintLanePresets() {
  const p = lanePresetNow();
  $('preset-nx').setAttribute('aria-pressed', String(p === 'nx'));
  $('preset-classic').setAttribute('aria-pressed', String(p === 'classic'));
}
function applyLanePreset(groups) {
  settings.laneOrder = [...LANE_IDS];
  settings.groups = { ...groups };
  settings.hiddenLanes = [];
  saveSettings();
  applyLaneSettings();
  buildLaneOrderList();
}
$('preset-nx').onclick = () => applyLanePreset(ALL_GROUPS_OFF);
$('preset-classic').onclick = () => applyLanePreset(ALL_GROUPS_ON);

$('lane-reset').onclick = () => {
  settings.laneOrder = [...LANE_IDS];
  settings.colors = defaultColors();
  settings.groups = { lc: false, lp: false, ft: false, rd: false };
  settings.display = defaultDisplay();
  settings.hiddenLanes = [];
  saveSettings();
  applyLaneSettings();
  buildLaneOrderList();
  buildNoteColorList();
  buildDisplayOpts();
  refreshRangeFills(lanePanel);
};

// Escape priority: card menu → Import menu / Mixer → open dialog (closes
// itself) → Stage Focus → leave the player → leave the catalog.
document.addEventListener('keydown', (e) => {
  if (e.code === 'Escape') {
    if (openMenu) closeCardMenu();
    else if (closeTransient()) { /* closed a popover */ }
    else if (document.querySelector('dialog[open]')) { /* native cancel closes it */ }
    else if (!el.screenPlayer.hidden && isZen()) setZen(false);
    else if (!el.screenPlayer.hidden) leaveStage();
    else if (catalogVisible() && e.target.id !== 'cat-search') closeCatalog();
    return;
  }
  if (el.screenPlayer.hidden) {
    const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName) || document.querySelector('dialog[open]');
    if (e.key === '/' && !typing && !e.metaKey && !e.ctrlKey && !e.altKey) {
      e.preventDefault();
      $(catalogVisible() ? 'cat-search' : 'lib-search').focus();
    }
    return;
  }
  if (e.target.tagName === 'INPUT' || e.target.tagName === 'SELECT' || e.target.tagName === 'TEXTAREA') return;
  if (document.querySelector('dialog[open]')) return; // Space activates buttons inside Settings
  if (e.code === 'Space') {
    // preventDefault also cancels space-activation of a focused button,
    // so this always means play/pause and never re-clicks a toggle.
    e.preventDefault();
    $('btn-play').click();
  } else if (e.code === 'KeyP' && !e.metaKey && !e.ctrlKey && !e.altKey && currentSync()?.audio) {
    e.preventDefault();
    pinAtPlayhead();
  } else if (e.code === 'KeyT' && !e.metaKey && !e.ctrlKey && !e.altKey && !$('lane-panel').open) {
    e.preventDefault();
    setTabEnabled(settings.tabPos === 'off');
  }
});

// ---- song catalog: browse & download ----
// Song lists from community sources (catalog.js), cached per source in
// IndexedDB, downloaded one at a time by a background queue. Previews use a
// standalone <audio> element, never the player's AudioContext
// (docs/AUDIO_CONTRACT.md §7).

const CAT_SOURCES_KEY = 'dtx-catalog-sources';
const CAT_PAGE = 60;
const CAT_GROUPS_PAGE = 20;    // group headers rendered per "Show more groups"
const CAT_GROUP_CARDS = 12;    // cards first shown inside an expanded group
const CAT_MAX_AGE = 24 * 3600 * 1000;
const CAT_DESTS = ['current', 'charter', 'source', 'pack'];

// { custom: [source defs], enabled: { id: bool } (user choices), dest, direct, sort,
//   sortDir ('' = the sort's default, 'asc' | 'desc'), group (groupCatalogEntries mode),
//   gdriveApiKey (optional user override of the site's Drive API key),
//   relayUrl (optional user override of the site's CORS relay, tools/cors-relay) }
const catPrefs = {
  custom: [], enabled: {}, dest: 'current', direct: 'direct', sort: 'newest', sortDir: '', group: '', gdriveApiKey: '', relayUrl: '',
};
try {
  const saved = JSON.parse(localStorage.getItem(CAT_SOURCES_KEY) || 'null');
  const custom = Array.isArray(saved) ? saved : saved?.custom;
  if (Array.isArray(custom)) catPrefs.custom = custom.filter((s) => s && typeof s === 'object' && s.id && s.type);
  if (saved?.enabled && typeof saved.enabled === 'object') catPrefs.enabled = saved.enabled;
  for (const k of ['dest', 'direct', 'sort', 'sortDir', 'group', 'gdriveApiKey', 'relayUrl']) if (typeof saved?.[k] === 'string') catPrefs[k] = saved[k];
} catch { /* keep defaults */ }

function saveCatPrefs() {
  try { localStorage.setItem(CAT_SOURCES_KEY, JSON.stringify(catPrefs)); } catch { /* storage blocked */ }
}

// Deploy-time settings (./catalog-config.json, optional): { gdriveApiKey, relayUrl }.
let catRuntimeConfig = {};
let catConfigPromise = null;
function loadCatalogConfig() {
  catConfigPromise ||= fetch('./catalog-config.json', { cache: 'no-store' })
    .then((r) => (r.ok ? r.json() : {}))
    .then((c) => { catRuntimeConfig = c && typeof c === 'object' ? c : {}; return catRuntimeConfig; })
    .catch(() => { catRuntimeConfig = {}; return catRuntimeConfig; })
    .then((c) => { if (relayUrlNow()) rebuildCatalog(); return c; }); // relay-only entries become downloadable
  return catConfigPromise;
}

// Where community.json / search-index.json live: the deploy's catalogBaseUrl
// (e.g. https://syncopatch.github.io/dtx-index), else the app's own ./catalog.
const LOCAL_CATALOG_BASE = './catalog';
function catalogBaseUrlNow() {
  return String(catRuntimeConfig.catalogBaseUrl || '').trim().replace(/\/+$/, '') || LOCAL_CATALOG_BASE;
}

// The built-in Community Index from catalogBaseUrl, falling back to ./catalog when
// that host fails (cutover, offline mirror) so the catalog never comes up empty.
async function fetchCommunityIndex(s, opts) {
  await loadCatalogConfig();
  const base = catalogBaseUrlNow();
  const local = { ...s, url: `${LOCAL_CATALOG_BASE}/community.json` };
  if (base === LOCAL_CATALOG_BASE) return fetchCatalogSource(local, opts);
  try {
    const r = await fetchCatalogSource({ ...s, url: `${base}/community.json` }, opts);
    if (!r.missing) return r;
  } catch (err) {
    console.warn('catalog index host failed; using ./catalog', err);
  }
  return fetchCatalogSource(local, opts);
}

// The CORS relay (tools/cors-relay): the user's override, else the site's.
const relayUrlNow = () => String(catPrefs.relayUrl || '').trim() || String(catRuntimeConfig.relayUrl || '').trim() || '';
async function getRelayUrl() {
  await loadCatalogConfig();
  return relayUrlNow();
}

async function getGDriveApiKey() {
  await loadCatalogConfig();
  return String(catPrefs.gdriveApiKey || '').trim() || String(catRuntimeConfig.gdriveApiKey || '').trim() || '';
}

const catData = new Map();     // sourceId -> { entries, fetchedAt, missing, error }
const catLoading = new Map();  // sourceId -> refresh promise
const catExplicit = new Set(); // fallback sources the user refreshed by hand
let catCachesRead = false;
let catEntries = [];           // merged, de-duplicated entries of the active sources
let catByUid = new Map();
let catMatcher = buildInstalledMatcher([]);
let catFiltered = [];
let catFilteredDl = 0;         // direct, not installed, not queued among catFiltered
let catShown = CAT_PAGE;
const catSel = new Set();      // selected uids
const catCards = new Map();    // uid -> { entry, li, cb, rail, acts, prog, sig } of rendered cards
let catSelMode = false;        // Arcade explicit batch-selection mode (Select / Done)
let catPacks = new Map();      // buildPacks(catEntries): multi-song packs by packKeyOf() id
let catPackFilter = null;      // a pack id: list only that pack (session only)
let catGroups = [];            // groupCatalogEntries(catFiltered) while grouped
let catGroupsShown = CAT_GROUPS_PAGE;
const catGroupCollapsed = new Set();   // group keys the user collapsed
const catGroupCardsShown = new Map();  // group key -> cards rendered
let catGroupView = new Map();          // group key -> { g, head, nodes, btn, counts } of rendered groups

const catalogVisible = () => !$('screen-catalog').hidden;

function catSources() {
  return [...BUILTIN_SOURCES, ...catPrefs.custom].map((s) => ({ ...s, enabled: catPrefs.enabled[s.id] ?? s.enabled !== false }));
}

// A primary index (community.json) that loaded songs makes the sources it
// stands in for unnecessary, unless the user asked for them.
function catCovered(s) {
  if (!s.fallbackFor) return false;
  const primary = catSources().find((p) => p.id === s.fallbackFor);
  const d = catData.get(s.fallbackFor);
  if (!primary?.enabled || !d || d.missing || !d.entries?.length) return false;
  return catPrefs.enabled[s.id] !== true && !catExplicit.has(s.id);
}
const catActive = () => catSources().filter((s) => s.enabled && !catCovered(s));

async function readCatalogCaches() {
  if (catCachesRead) return;
  catCachesRead = true;
  await Promise.all(catSources().map(async (s) => {
    if (catData.has(s.id)) return;
    try {
      const c = await getCatalogCache(s.id);
      if (c && Array.isArray(c.entries)) catData.set(s.id, { entries: c.entries, fetchedAt: c.fetchedAt || 0, missing: !!c.missing, error: null });
    } catch (err) {
      console.warn('catalog cache read failed', s.id, err);
    }
  }));
}

function refreshSource(s) {
  if (catLoading.has(s.id)) return catLoading.get(s.id);
  const p = (async () => {
    const prev = catData.get(s.id);
    try {
      const hasRelay = !!(await getRelayUrl());
      const r = s.id === 'community' && s.builtin
        ? await fetchCommunityIndex(s, { hasRelay })
        : await fetchCatalogSource(s, { hasRelay });
      const data = { entries: r.entries, fetchedAt: r.fetchedAt, missing: !!r.missing };
      catData.set(s.id, { ...data, error: null, relay: hasRelay });
      putCatalogCache(s.id, data).catch((err) => console.warn('catalog cache write failed', s.id, err));
    } catch (err) {
      console.warn('catalog source failed', s.id, err);
      catData.set(s.id, { entries: prev?.entries || [], fetchedAt: prev?.fetchedAt || 0, missing: !!prev?.missing, error: err?.message || String(err) });
    } finally {
      catLoading.delete(s.id);
    }
    rebuildCatalog();
  })();
  catLoading.set(s.id, p);
  paintCatStatus();
  if ($('catalog-sources-dialog').open) paintSourcesList();
  return p;
}

// Refresh sources with no cache or a cache older than a day (all with force).
// Primary indexes go first: whether they have songs decides the fallbacks.
async function autoRefreshCatalog(force = false) {
  loadCatalogSearchIndex(force);
  loadCatalogQualityIndex(force);
  const stale = (s) => {
    const d = catData.get(s.id);
    return force || !d || d.missing || !d.fetchedAt || Date.now() - d.fetchedAt > CAT_MAX_AGE;
  };
  const enabled = catSources().filter((s) => s.enabled);
  const primaryIds = new Set(enabled.map((s) => s.fallbackFor).filter(Boolean));
  await Promise.all(enabled.filter((s) => primaryIds.has(s.id) && stale(s)).map(refreshSource));
  await Promise.all(catActive().filter((s) => !primaryIds.has(s.id) && stale(s)).map(refreshSource));
}

const entryRichness = (e) => (e.direct ? 4 : 0) + Object.keys(e.levels || {}).length
  + ['artist', 'charter', 'bpm', 'bannerUrl', 'previewUrl', 'youtube', 'comment', 'addedAt', 'genre', 'folder']
    .reduce((n, k) => n + (e[k] != null && e[k] !== '' ? 1 : 0), 0);

// One entry per song across sources: same uid or same Google Drive file.
// The richer entry wins; its blanks are filled from the other.
// A packed archive (one Drive file a source lists under >= 2 different titles, e.g. a
// "Tsukuyomi collection.zip" holding 9 songs) merges per file + title instead.
function mergeCatalogEntries(lists) {
  const fileIdOf = (e) => (e?.uid && e.host === 'gdrive' && e.url ? resolveDownloadUrl(e.url).fileId : null);
  const packed = new Set();
  for (const list of lists) {
    const titles = new Map(); // fileId -> Set of song keys
    for (const e of list || []) {
      const fid = fileIdOf(e);
      if (!fid) continue;
      if (!titles.has(fid)) titles.set(fid, new Set());
      titles.get(fid).add(catSongKey(e.title));
    }
    for (const [fid, t] of titles) if (t.size >= 2) packed.add(fid);
  }
  const out = [];
  const at = new Map();
  for (const e of lists.flat()) {
    if (!e?.uid) continue;
    const fileId = fileIdOf(e);
    const keys = ['u:' + e.uid];
    if (fileId) keys.push(packed.has(fileId) ? `gd:${fileId}:${catSongKey(e.title)}` : 'gd:' + fileId);
    const i = keys.map((k) => at.get(k)).find((v) => v != null);
    if (i == null) {
      const idx = out.push(e) - 1;
      for (const k of keys) at.set(k, idx);
      continue;
    }
    const cur = out[i];
    const [keep, other] = entryRichness(e) > entryRichness(cur) ? [e, cur] : [cur, e];
    const merged = { ...keep };
    for (const [k, v] of Object.entries(other)) {
      if ((merged[k] == null || merged[k] === '') && v != null && v !== '') merged[k] = v;
    }
    if (!keep.pack && other.pack) { // pack and its kind travel together
      merged.pack = other.pack;
      merged.packKind = other.packKind || null;
    }
    if (!Object.keys(merged.levels || {}).length && Object.keys(other.levels || {}).length) {
      merged.levels = other.levels;
      merged.level = other.level;
    }
    // "Chart only" describes the winning download; an inferior copy never flips it on.
    // (Entries cached before the field existed have it undefined: take the other's.)
    merged.noAudio = typeof keep.noAudio === 'boolean' ? keep.noAudio : Boolean(other.noAudio);
    out[i] = merged;
    for (const k of keys) at.set(k, i);
  }
  return out;
}

function rebuildCatalog() {
  // Cached entries were resolved with whatever relay was set back then.
  const hasRelay = !!relayUrlNow();
  for (const d of catData.values()) {
    if (d.relay !== hasRelay) { applyRelayAvailability(d.entries, hasRelay); d.relay = hasRelay; }
  }
  catEntries = mergeCatalogEntries(catActive().map((s) => catData.get(s.id)?.entries || []));
  if (catSearchIndex) applySearchIndex(catEntries, catSearchIndex);
  if (catQualityIndex) applyQualityIndex(catEntries, catQualityIndex);
  catPacks = buildPacks(catEntries);
  catByUid = new Map(catEntries.map((e) => [e.uid, e]));
  for (const uid of catSel) if (!catByUid.has(uid)) catSel.delete(uid);
  fillCatSelects();
  paintCatViewTabs();
  if (catalogVisible()) {
    paintCatalog();
    if (catView === 'packs') paintPacks();
  }
  paintCatStatus();
  if ($('catalog-sources-dialog').open) paintSourcesList();
}

function setOptions(sel, first, opts) {
  const keep = sel.value;
  const o0 = new Option(first, '');
  sel.replaceChildren(o0, ...opts.map(([value, label]) => new Option(label, value)));
  sel.value = opts.some(([v]) => v === keep) ? keep : '';
}

function fillCatSelects() {
  const sources = new Map();
  for (const e of catEntries) {
    const s = sources.get(e.sourceId);
    if (s) s.n++;
    else sources.set(e.sourceId, { name: e.sourceName || e.sourceId, n: 1 });
  }
  setOptions($('cat-source'), 'All sources', [...sources].map(([id, s]) => [id, `${s.name} (${s.n})`]));
  setOptions($('cat-charter'), 'All charters', distinctCharters(catEntries).map((c) => [c.name, `${c.name} (${c.count})`]));
}

function fmtAgo(t) {
  const s = Math.max(0, (Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.floor(s / 60)} min ago`;
  if (s < 86400) return `${Math.floor(s / 3600)} h ago`;
  return `${Math.floor(s / 86400)} d ago`;
}

let catWasSyncing = false;
let catStatusFlashTimer = 0;

function paintCatStatus() {
  const active = catActive();
  const loading = active.filter((s) => catLoading.has(s.id));
  const failed = active.filter((s) => catData.get(s.id)?.error);
  const times = active.map((s) => catData.get(s.id)?.fetchedAt).filter(Boolean);
  const bits = [`${catEntries.length.toLocaleString()} song${catEntries.length === 1 ? '' : 's'}`];
  if (loading.length) bits.push(`loading ${loading.map((s) => s.name).join(', ')}…`);
  else if (times.length) bits.push(`synced ${fmtAgo(Math.min(...times))}`);
  if (failed.length) bits.push(`⚠ ${failed.length} source${failed.length === 1 ? '' : 's'} failed`);
  const st = $('cat-status');
  st.textContent = bits.join(' · ');
  st.title = failed.map((s) => `${s.name}: ${catData.get(s.id).error}`).join('\n');
  $('cat-refresh').disabled = loading.length > 0;
  // Floating popover under Refresh: visible while syncing, then flashes the
  // fresh result briefly before fading (hover/focus also reveal it).
  const wrap = $('cat-refresh-wrap');
  const syncing = loading.length > 0;
  wrap.classList.toggle('is-syncing', syncing);
  wrap.classList.toggle('has-error', failed.length > 0);
  if (syncing && catStatusFlashTimer) {
    clearTimeout(catStatusFlashTimer);
    catStatusFlashTimer = 0;
    wrap.classList.remove('is-status-flash');
  } else if (catWasSyncing && !syncing) {
    clearTimeout(catStatusFlashTimer);
    wrap.classList.add('is-status-flash');
    catStatusFlashTimer = setTimeout(() => {
      catStatusFlashTimer = 0;
      wrap.classList.remove('is-status-flash');
    }, 2600);
  }
  catWasSyncing = syncing;
}

function catOpts() {
  return {
    query: $('cat-search').value,
    sourceId: $('cat-source').value || null,
    charter: $('cat-charter').value || null,
    levelMin: $('cat-lvl-min').value,
    levelMax: $('cat-lvl-max').value,
    status: $('cat-status-flt').value,
    directOnly: $('cat-direct-flt').value !== 'all',
    minRating: $('cat-rating-flt')?.value || '',
    sort: $('cat-sort').value,
    sortDir: catSortDir(),
    pack: catPackFilter,
  };
}

const catSortDir = () => (catPrefs.sortDir === 'asc' || catPrefs.sortDir === 'desc' ? catPrefs.sortDir : defaultSortDir($('cat-sort').value));
const catGroupBy = () => $('cat-group').value;

function paintSortDir() {
  const asc = catSortDir() === 'asc';
  const b = $('cat-sort-dir');
  b.textContent = asc ? '↑' : '↓';
  b.title = asc ? 'Ascending — click for descending' : 'Descending — click for ascending';
  b.setAttribute('aria-label', `Sort direction: ${asc ? 'ascending' : 'descending'}`);
}

const catBusy = (uid) => ['queued', 'running', 'done'].includes(catQueueByUid.get(uid)?.status);
// A packed ZIP shared by several songs is busy for all of them while any one is in flight.
const catBusyEntry = (e) => catBusy(e.uid) || (!!archiveKey(e) && catBusyArchives.has(archiveKey(e)));
const catCanDownload = (e) => e.direct && !!e.downloadUrl && !isEntryInstalled(e, catMatcher) && !catBusyEntry(e);

function catEmptyText() {
  if (catLoading.size && !catEntries.length) return 'Loading song lists…';
  if (!catEntries.length) return 'No songs loaded. Check Sources & Directory… or Refresh.';
  if ($('cat-direct-flt').value !== 'all') return 'No auto-downloadable songs match. Try “All incl. external”.';
  return 'No songs match.';
}

let catMatchHints = new Map(); // uid -> why a search hit matched (hidden field)

// Badge on the catalog Filters toggle (the drawer's non-default fields).
function catFilterCount() {
  const o = catOpts();
  return (o.sourceId ? 1 : 0) + (o.charter ? 1 : 0) + (o.levelMin || o.levelMax ? 1 : 0)
    + (o.status ? 1 : 0) + (o.directOnly ? 0 : 1) + (o.minRating ? 1 : 0);
}

function paintCatalog() {
  if (catPackFilter && !catPacks.has(catPackFilter)) catPackFilter = null; // gone after a refresh
  setFilterCount('cat-filter-count', catFilterCount());
  catMatchHints = new Map();
  catFiltered = filterCatalog(catEntries, { ...catOpts(), hints: catMatchHints }, catMatcher, searchEngine);
  catCards.clear();
  catGroupView = new Map();
  const list = $('cat-list');
  list.replaceChildren();
  if (!catFiltered.length) list.append(libNote('lib-empty', catEmptyText()));
  const by = catGroupBy();
  // Grouping is one O(n) pass; only CAT_GROUPS_PAGE groups are rendered (AUDIO_CONTRACT §7).
  catGroups = by && catFiltered.length ? groupCatalogEntries(catFiltered, by, catMatcher, { sortDir: catSortDir() }) : [];
  if (by) appendCatGroups(0);
  else appendCatPage(0);
  recountCatFiltered();
  catShowcaseSig = null; // new list: re-render the monitor
  paintCatalogArcadeShowcase();
  paintPreviewBar();
}

// Back to the first page (flat and grouped) before a repaint.
function resetCatPaging() {
  catShown = CAT_PAGE;
  catGroupsShown = CAT_GROUPS_PAGE;
  catGroupCardsShown.clear();
}

function moreRow(text, onclick, cls = '') {
  const li = document.createElement('li');
  li.className = `lib-more ${cls}`.trim();
  const btn = document.createElement('button');
  btn.className = 'btn';
  btn.textContent = text;
  btn.onclick = onclick;
  li.append(btn);
  return li;
}

// Render group headers (with their cards) [from, catGroupsShown) and the "Show more groups" row.
function appendCatGroups(from) {
  const list = $('cat-list');
  list.querySelector(':scope > .cat-groups-more')?.remove();
  const frag = document.createDocumentFragment();
  for (const g of catGroups.slice(from, catGroupsShown)) {
    const view = { g, head: null, nodes: [], btn: null, counts: null };
    catGroupView.set(g.key, view);
    view.head = catGroupHead(view);
    frag.append(view.head);
    view.nodes = catGroupBody(g);
    frag.append(...view.nodes);
  }
  if (catGroups.length > catGroupsShown) {
    const left = catGroups.length - catGroupsShown;
    frag.append(moreRow(`Show more groups (${left} left)`, () => {
      const start = catGroupsShown;
      catGroupsShown += CAT_GROUPS_PAGE;
      appendCatGroups(start);
      recountCatFiltered();
    }, 'cat-groups-more'));
  }
  list.append(frag);
}

// Groups whose songs can be downloaded together from the header.
const GROUP_DL = { pack: 'pack', album: 'pack', artist: 'group', charter: 'group', genre: 'group' };

function catGroupHead(view) {
  const { g } = view;
  const li = document.createElement('li');
  li.className = 'cat-group-head';
  const collapsed = catGroupCollapsed.has(g.key);
  li.classList.toggle('collapsed', collapsed);
  const tog = document.createElement('button');
  tog.className = 'cat-group-toggle';
  tog.type = 'button';
  tog.setAttribute('aria-expanded', String(!collapsed));
  const chev = document.createElement('span');
  chev.className = 'cat-group-chev';
  chev.textContent = collapsed ? '▸' : '▾';
  const title = document.createElement('span');
  title.className = 'cat-group-title';
  title.textContent = (g.kind && PACK_ICONS[g.kind] ? PACK_ICONS[g.kind] + ' ' : '') + g.label;
  title.title = g.label;
  tog.append(chev, title);
  tog.onclick = () => toggleCatGroup(g.key);
  const counts = document.createElement('span');
  counts.className = 'cat-group-counts';
  view.counts = counts;
  li.append(tog, counts);
  const kind = GROUP_DL[catGroupBy()];
  if (kind && g.key !== '') {
    view.btn = smallBtn('', () => downloadCatList(g.entries.filter(catCanDownload), `“${g.label}”`), { cls: 'cat-group-dl' });
    view.btn.dataset.kind = kind;
    li.append(view.btn);
  }
  paintGroupHead(view);
  return li;
}

// Counts and the download button follow the queue / library.
function paintGroupHead(view) {
  const { g } = view;
  let dl = 0, inLib = 0;
  for (const e of g.entries) {
    if (isEntryInstalled(e, catMatcher)) inLib++;
    else if (catCanDownload(e)) dl++;
  }
  const n = g.entries.length;
  view.counts.textContent = [`${n} song${n === 1 ? '' : 's'}`, dl ? `${dl} downloadable` : '',
    inLib ? `${inLib} in library` : '', g.totalBytes ? fmtSize(g.totalBytes) : ''].filter(Boolean).join(' · ');
  if (view.btn) {
    const zips = dl ? dedupeDownloadList(g.entries.filter(catCanDownload)).length : 0;
    view.btn.textContent = catDlText(view.btn.dataset.kind, dl, zips);
    view.btn.disabled = !dl;
    view.btn.title = dl ? `Queue the ${dl} downloadable song${dl === 1 ? '' : 's'} of “${g.label}”` : 'Nothing left to download here';
  }
}

// "⬇ Download pack (3)", or "⬇ Download 1 ZIP (9 songs)" when the songs share one archive.
function catDlText(noun, songs, archives) {
  if (archives === 1 && songs > 1) return `⬇ Download 1 ZIP (${songs} songs)`;
  if (archives && archives < songs) return `⬇ Download ${noun} (${archives} ZIPs · ${songs} songs)`;
  return `⬇ Download ${noun} (${songs})`;
}

// The cards of an expanded group (and its "Show more" row); [] when collapsed.
function catGroupBody(g) {
  if (catGroupCollapsed.has(g.key)) return [];
  const shown = catGroupCardsShown.get(g.key) || CAT_GROUP_CARDS;
  const nodes = g.entries.slice(0, shown).map(safeCatCard);
  if (g.entries.length > shown) {
    const left = g.entries.length - shown;
    nodes.push(moreRow(`Show ${Math.min(left, CAT_PAGE)} more (${left} left)`, () => {
      catGroupCardsShown.set(g.key, shown + CAT_PAGE);
      rerenderCatGroup(g.key);
    }, 'cat-group-more'));
  }
  return nodes;
}

function rerenderCatGroup(key) {
  const view = catGroupView.get(key);
  if (!view) return;
  for (const n of view.nodes) n.remove();
  for (const e of view.g.entries) {
    const c = catCards.get(e.uid);
    if (c && !c.li.isConnected) catCards.delete(e.uid);
  }
  view.nodes = catGroupBody(view.g);
  view.head.after(...view.nodes);
  const collapsed = catGroupCollapsed.has(key);
  view.head.classList.toggle('collapsed', collapsed);
  view.head.querySelector('.cat-group-toggle').setAttribute('aria-expanded', String(!collapsed));
  view.head.querySelector('.cat-group-chev').textContent = collapsed ? '▸' : '▾';
}

function toggleCatGroup(key) {
  if (catGroupCollapsed.has(key)) catGroupCollapsed.delete(key);
  else catGroupCollapsed.add(key);
  rerenderCatGroup(key);
}

const PACK_ICONS = { game: '🎮', album: '💿', folder: '📁', pack: '📦' };
const PACK_KIND_LABELS = { game: 'Game release', album: 'Album', folder: 'Folder', pack: 'Pack' };

function setPackFilter(id) {
  catPackFilter = id || null;
  catRepaint();
}

function paintPackBanner() {
  const p = catPackFilter ? catPacks.get(catPackFilter) : null;
  $('cat-pack-banner').hidden = !p;
  if (!p) return;
  $('cat-pack-label').textContent = `${PACK_ICONS[p.kind] || '📦'} ${p.label}`;
  $('cat-pack-label').title = p.label;
  $('cat-pack-meta').textContent = [PACK_KIND_LABELS[p.kind] || 'Pack', p.charter, `${p.totalCount} songs`,
    p.totalBytes ? fmtSize(p.totalBytes) : ''].filter(Boolean).join(' · ');
  const dl = p.entries.filter(catCanDownload);
  $('cat-pack-dl').textContent = catDlText('pack', dl.length, dedupeDownloadList(dl).length);
  $('cat-pack-dl').disabled = !dl.length;
}

const CAT_DEST_TEXT = { current: 'the current box', charter: 'a box per charter', source: 'a box per source', pack: 'a box per pack / album' };

// Queue a batch (filtered list, a pack, a group): one archive each (songs packed in one ZIP
// download once), one at a time (AUDIO_CONTRACT §7), confirmed above 5 archives.
async function downloadCatList(list, what = '') {
  if (!list.length) return;
  const archives = dedupeDownloadList(list);
  const where = CAT_DEST_TEXT[$('cat-dest').value] || 'the current box';
  const n = archives.length;
  const count = n === list.length ? `${n} songs` : `${n} archive${n === 1 ? '' : 's'} (${list.length} songs)`;
  if (n > 5 && !(await confirmDialog(`Download ${count}${what ? ` from ${what}` : ''} into ${where}?\n\nThey download one at a time in the background; you can keep playing meanwhile.`, {
    title: 'Download songs?', okLabel: 'Download',
  }))) return;
  enqueueCatalog(archives);
}

// ---- catalog: pack browser (Songs / Packs view) ----

const CAT_PACKS_PAGE = 40;     // pack cards per page (AUDIO_CONTRACT §7: keep the DOM light)
let catView = 'songs';         // 'songs' | 'packs' (session only)
let catPacksFiltered = [];     // filterPacks(catPacks, …) while the Packs view is open
let catPacksShown = CAT_PACKS_PAGE;
const catPackCards = new Map(); // pack id -> { p, li, stats, btn } of rendered cards

function paintCatViewTabs() {
  const packs = catView === 'packs';
  for (const [id, on] of [['cat-view-songs', !packs], ['cat-view-packs', packs]]) {
    $(id).classList.toggle('active', on);
    $(id).setAttribute('aria-selected', String(on));
  }
  $('cat-view-packs').textContent = catPacks.size ? `Packs (${catPacks.size.toLocaleString()})` : 'Packs';
}

function setCatView(view) {
  catView = view === 'packs' ? 'packs' : 'songs';
  const packs = catView === 'packs';
  if (packs && catSelMode) { catSelMode = false; paintCatBatch(); }
  $('screen-catalog').classList.toggle('view-packs', packs);
  $('cat-packs-bar').hidden = !packs;
  $('cat-packs-list').hidden = !packs;
  $('catp-dest').value = $('cat-dest').value;
  paintCatViewTabs();
  if (packs) catPacksRepaint();
  else { catPackCards.clear(); $('cat-packs-list').replaceChildren(); }
  paintCatalogArcadeShowcase();
}

function paintPacks() {
  catPacksFiltered = filterPacks(catPacks, {
    query: $('catp-search').value, kind: $('catp-kind').value, sort: $('catp-sort').value, matcher: catMatcher,
  });
  catPackCards.clear();
  const list = $('cat-packs-list');
  list.replaceChildren();
  if (!catPacksFiltered.length) {
    list.append(libNote('lib-empty', catPacks.size ? 'No packs match.' : catLoading.size ? 'Loading song lists…' : 'No packs in the loaded song lists.'));
  }
  appendPackPage(0);
}

const catPacksRepaint = () => { catPacksShown = CAT_PACKS_PAGE; paintPacks(); el.screenCatalog.scrollTop = 0; };

function appendPackPage(from) {
  const list = $('cat-packs-list');
  list.querySelector(':scope > .lib-more')?.remove();
  const frag = document.createDocumentFragment();
  for (const p of catPacksFiltered.slice(from, catPacksShown)) frag.append(packCard(p));
  if (catPacksFiltered.length > catPacksShown) {
    frag.append(moreRow(`Show more packs (${catPacksFiltered.length - catPacksShown} left)`, () => {
      const start = catPacksShown;
      catPacksShown += CAT_PACKS_PAGE;
      appendPackPage(start);
    }));
  }
  list.append(frag);
}

function packCard(p) {
  const li = document.createElement('li');
  li.className = 'cat-pack-card';
  const head = document.createElement('div');
  head.className = 'cat-pack-head';
  const title = document.createElement('span');
  title.className = 'cat-pack-title';
  title.textContent = `${PACK_ICONS[p.kind] || '📦'} ${p.label}`;
  title.title = p.label;
  const kind = document.createElement('span');
  kind.className = 'cat-pack-kind';
  kind.textContent = p.sharedArchive && p.kind === 'pack' ? 'Packed ZIP' : PACK_KIND_LABELS[p.kind] || 'Pack';
  head.append(title, kind);
  const stats = document.createElement('div');
  stats.className = 'cat-pack-stats';
  li.append(head, stats);
  const more = p.totalCount - p.sampleTitles.length;
  if (p.sampleTitles.length) {
    const samples = document.createElement('div');
    samples.className = 'cat-pack-samples';
    samples.textContent = p.sampleTitles.join(' · ') + (more > 0 ? ` +${more} more` : '');
    samples.title = p.entries.slice(0, 30).map((e) => e.title).join('\n') + (p.entries.length > 30 ? '\n…' : '');
    li.append(samples);
  }
  const acts = document.createElement('div');
  acts.className = 'cat-pack-acts';
  const browse = smallBtn('Browse songs', () => browsePack(p.id), { title: `List the songs of “${p.label}”` });
  const btn = smallBtn('', () => downloadCatList(p.entries.filter(catCanDownload), `“${p.label}”`), { cls: 'primary' });
  acts.append(browse, btn);
  li.append(acts);
  const view = { p, li, stats, btn };
  catPackCards.set(p.id, view);
  paintPackCard(view);
  return li;
}

// Stats and the download button follow the queue / library.
function paintPackCard(view) {
  const { p, li, stats, btn } = view;
  let inLib = 0, busy = 0;
  const dl = [];
  for (const e of p.entries) {
    if (isEntryInstalled(e, catMatcher)) inLib++;
    else if (catCanDownload(e)) dl.push(e);
    else if (catBusyEntry(e)) busy++;
  }
  const zips = dedupeDownloadList(dl).length;
  const n = p.totalCount;
  const archives = p.sharedArchive ? '1 packed ZIP'
    : p.archiveCount > 1 && p.archiveCount < n ? `${p.archiveCount} ZIPs` : '';
  stats.textContent = [p.charter, `${n} song${n === 1 ? '' : 's'}`, archives, inLib ? `${inLib} in library` : '',
    busy ? `${busy} queued` : '', p.totalBytes ? fmtSize(p.totalBytes) : ''].filter(Boolean).join(' · ');
  const all = inLib === n;
  li.classList.toggle('installed', all);
  btn.disabled = !dl.length;
  btn.textContent = dl.length ? catDlText('pack', dl.length, zips)
    : all ? 'In library ✓' : busy ? 'Queued…' : inLib ? 'Rest is external' : 'External links only';
  btn.title = dl.length ? `Queue the ${dl.length} downloadable song${dl.length === 1 ? '' : 's'} of “${p.label}”`
    : 'Nothing left to download here';
}

// "Browse songs": the Songs view, filtered to this pack only.
function browsePack(id) {
  for (const k of ['cat-search', 'cat-source', 'cat-charter', 'cat-lvl-min', 'cat-lvl-max', 'cat-status-flt']) $(k).value = '';
  setCatView('songs');
  setPackFilter(id);
}

// Render cards [from, catShown) and the "Show more" row.
function appendCatPage(from) {
  const list = $('cat-list');
  list.querySelector(':scope > .lib-more')?.remove();
  const frag = document.createDocumentFragment();
  for (const e of catFiltered.slice(from, catShown)) frag.append(safeCatCard(e));
  if (catFiltered.length > catShown) {
    frag.append(moreRow(`Show more (${catFiltered.length - catShown} left)`, () => {
      const start = catShown;
      catShown += CAT_PAGE;
      appendCatPage(start);
    }));
  }
  list.append(frag);
}

function recountCatFiltered() {
  catFilteredDl = catFiltered.reduce((n, e) => n + (catCanDownload(e) ? 1 : 0), 0);
  paintCatBatch();
  paintPackBanner();
  for (const v of catGroupView.values()) paintGroupHead(v);
  for (const v of catPackCards.values()) paintPackCard(v);
}

function paintCatBatch() {
  const n = catSel.size;
  const arcade = settings.aesthetic === 'arcade';
  const selecting = catSelMode || n > 0;
  $('screen-catalog').classList.toggle('is-selecting', selecting);
  const modeBtn = $('cat-sel-mode');
  // With a selection, Clear exits selection, so the bar stays single-line.
  modeBtn.hidden = n > 0;
  modeBtn.textContent = catSelMode ? 'Done' : 'Select';
  modeBtn.setAttribute('aria-pressed', String(catSelMode));
  $('cat-sel-vis').hidden = arcade && !catSelMode && n === 0;
  const clr = $('cat-sel-clear');
  const dlSel = $('cat-dl-sel');
  clr.hidden = !n;
  clr.disabled = !n;
  dlSel.hidden = !n;
  dlSel.disabled = !n;
  dlSel.textContent = n ? `Download selected (${n})` : 'Download selected';
  $('cat-dl-filtered').hidden = n > 0 || (arcade && catSelMode);
  $('cat-dl-filtered').disabled = !catFilteredDl;
  $('cat-dl-filtered').textContent = catFilteredDl ? `Download filtered (${catFilteredDl})` : 'Download filtered';
}

// Toggles one card's batch selection (Arcade long-press / Cmd/Ctrl+click).
function toggleCatSelection(uid) {
  const c = catCards.get(uid);
  if (!c || c.cb.hidden) return false;
  const on = !catSel.has(uid);
  if (on) catSel.add(uid); else catSel.delete(uid);
  c.cb.checked = on;
  c.li.classList.toggle('selected', on);
  paintCatBatch();
  return true;
}

// http(s) or same-origin relative links only (sheets and JSON are untrusted).
function safeUrl(u) {
  if (!u) return null;
  try {
    const url = new URL(String(u), location.href);
    return /^https?:$/.test(url.protocol) ? url.href : null;
  } catch { return null; }
}

function linkBtn(text, href, title) {
  const url = safeUrl(href);
  if (!url) return null;
  const a = document.createElement('a');
  a.className = 'btn small';
  a.textContent = text;
  a.href = url;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  if (title) a.title = title;
  return a;
}

// Compact icon-only YouTube link; a CSS data-tip tooltip (no native title).
function ytIconBtn(id) {
  const a = document.createElement('a');
  a.className = 'btn btn-icon btn-sm cat-yt-btn';
  a.href = `https://www.youtube.com/watch?v=${encodeURIComponent(id)}`;
  a.target = '_blank';
  a.rel = 'noopener noreferrer';
  a.setAttribute('aria-label', 'Watch on YouTube');
  a.dataset.tip = 'Watch on YouTube';
  a.append(icon('youtube'));
  return a;
}

function smallBtn(text, onclick, { title = '', cls = '' } = {}) {
  const b = document.createElement('button');
  b.className = `btn small ${cls}`.trim();
  b.textContent = text;
  if (title) b.title = title;
  b.onclick = onclick;
  return b;
}

const LEVEL_CHIPS = [['bsc', 'BSC'], ['adv', 'ADV'], ['ext', 'EXT'], ['mas', 'MAS'], ['real', 'DTX'], ['lv', 'LV']];
const LEVEL_NAMES = { bsc: 'Basic', adv: 'Advanced', ext: 'Extreme', mas: 'Master', real: 'Real', lv: 'Level' };
// Cap level chips at 4: drop the easiest chart(s), keep the given (BSC → … → DTX) order.
function capLevels(all, lvOf) {
  const omitted = all.length > 4 ? [...all].sort((a, b) => lvOf(a) - lvOf(b)).slice(0, all.length - 4) : [];
  return { chips: all.filter((c) => !omitted.includes(c)), omitted };
}
const CAT_DEFAULT_JACKET = 'assets/default-jacket.webp';

function safeCatCard(e) {
  try {
    return catCard(e);
  } catch (err) {
    console.error('catalog card failed', e?.uid, err);
    return libNote('song-card damaged', `${e?.title || 'Unknown song'} (couldn’t be shown)`);
  }
}

// Precomputed chart quality pill: stars for audio-verified full-mix charts, a plain
// label for keysound / stem charts (not star-graded).
function qualityBadge(q) {
  const b = document.createElement('span');
  if (q.mode === 'stem') {
    b.className = 'cat-rating q-stem';
    b.textContent = '🎛 Stem chart';
    b.title = `Keysound / stem chart (not star-graded) · Craft ${q.craft} · Files ${q.integrity}`;
    return b;
  }
  const tier = q.stars >= 4.5 ? 'q-gold' : q.stars >= 4.0 ? 'q-good' : q.stars >= 3.5 ? 'q-mid' : 'q-low';
  const lvStr = q.chartLevel != null ? ` (Lv ${q.chartLevel.toFixed(2)})` : '';
  b.className = `cat-rating ${tier}`;
  b.textContent = `★ ${q.stars.toFixed(1)}`;
  b.title = `Hardest chart${lvStr} · Fidelity ${q.fidelity} · Craft ${q.craft} · Sync ${q.sync} · Files ${q.integrity}`;
  return b;
}

function catCard(e) {
  const li = document.createElement('li');
  li.className = 'cat-card';
  li.dataset.uid = e.uid;
  if (settings.aesthetic === 'arcade' && e.uid === selectedCatUid) li.classList.add('is-active');
  // Click anywhere on the card (outside buttons/links/checkboxes or a text
  // drag) to immediately toggle its audio preview; Arcade also focuses the
  // card in the left showcase monitor.
  // Arcade: touch long-press or Cmd/Ctrl+click toggles batch selection.
  const INTERACTIVE = 'button, a, input, label, select, textarea';
  let lpTimer = 0, lpX = 0, lpY = 0, suppressClick = false;
  const cancelLp = () => { if (lpTimer) { clearTimeout(lpTimer); lpTimer = 0; } };
  li.addEventListener('pointerdown', (ev) => {
    if (settings.aesthetic !== 'arcade' || ev.pointerType === 'mouse' || ev.target.closest(INTERACTIVE) || cb.hidden) return;
    cancelLp();
    lpX = ev.clientX;
    lpY = ev.clientY;
    lpTimer = setTimeout(() => {
      lpTimer = 0;
      suppressClick = true;
      catSelMode = true;
      toggleCatSelection(e.uid);
      navigator.vibrate?.(12);
    }, 420);
  });
  li.addEventListener('pointermove', (ev) => {
    if (lpTimer && Math.hypot(ev.clientX - lpX, ev.clientY - lpY) > 10) cancelLp();
  });
  li.addEventListener('pointerup', cancelLp);
  li.addEventListener('pointercancel', cancelLp);
  li.addEventListener('click', (ev) => {
    if (suppressClick) { suppressClick = false; ev.preventDefault(); return; }
    if (catView === 'packs') return;
    if (settings.aesthetic === 'arcade' && (ev.metaKey || ev.ctrlKey) && !ev.target.closest(INTERACTIVE) && !cb.hidden) {
      ev.preventDefault();
      toggleCatSelection(e.uid);
      return;
    }
    if (ev.target.closest(INTERACTIVE)) return;
    if (window.getSelection?.().toString()) return;
    if (settings.aesthetic === 'arcade') selectCatEntry(e.uid);
    toggleCatPreview(e);
  });
  const side = document.createElement('div');
  side.className = 'cat-side';
  // Semantic selection rail: a label around the native checkbox. Modern/Studio
  // render the plain checkbox; Arcade turns the label into a left-edge rail.
  const rail = document.createElement('label');
  rail.className = 'cat-sel-rail';
  rail.title = 'Select for batch download';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.className = 'cat-sel-input';
  cb.setAttribute('aria-label', `Select ${e.title}`);
  cb.onchange = () => {
    if (cb.checked) catSel.add(e.uid); else catSel.delete(e.uid);
    li.classList.toggle('selected', cb.checked);
    paintCatBatch();
  };
  const grip = document.createElement('span');
  grip.className = 'cat-sel-grip';
  grip.setAttribute('aria-hidden', 'true');
  rail.append(cb, grip, icon('check', 'icon cat-sel-check'));
  side.append(rail);
  // Always-present cover: the banner, else (or on load failure) the default
  // jacket; .cat-cover-fx overlays ▶ on hover and an equalizer while previewing.
  const cover = document.createElement('div');
  cover.className = 'cat-cover';
  const img = document.createElement('img');
  img.className = 'cat-banner';
  img.loading = 'lazy';
  img.decoding = 'async';
  img.alt = '';
  const banner = safeUrl(e.bannerUrl);
  if (banner) {
    img.onerror = () => {
      img.onerror = null;
      img.classList.add('is-default');
      img.src = CAT_DEFAULT_JACKET;
    };
    img.src = banner;
  } else {
    img.classList.add('is-default');
    img.src = CAT_DEFAULT_JACKET;
  }
  const fx = document.createElement('span');
  fx.className = 'cat-cover-fx';
  fx.setAttribute('aria-hidden', 'true');
  const eq = document.createElement('span');
  eq.className = 'cat-eq';
  eq.append(document.createElement('i'), document.createElement('i'), document.createElement('i'));
  fx.append(icon('play', 'icon cat-fx-play'), eq);
  cover.append(img, fx);
  side.append(cover);

  const main = document.createElement('div');
  main.className = 'cat-main';
  const title = document.createElement('div');
  title.className = 'cat-title';
  title.textContent = e.title;
  title.title = e.title;
  main.append(title);
  const sub = document.createElement('div');
  sub.className = 'cat-sub';
  const artist = document.createElement('span');
  artist.className = 'cat-artist';
  artist.textContent = e.artist || '';
  artist.title = e.artist || '';
  sub.append(artist);
  if (e.charter) {
    const pill = document.createElement('button');
    pill.className = 'cat-charter';
    pill.textContent = e.charter;
    pill.title = `Show only songs by ${e.charter}`;
    pill.onclick = () => setCharterFilter(e.charter);
    sub.append(pill);
  }
  const q = e.quality;
  if (q?.mode === 'full-mix' && q.stars != null) sub.append(qualityBadge(q));
  else if (q?.mode === 'stem') sub.append(qualityBadge(q));
  if (e.noAudio || q?.mode === 'static') {
    const na = document.createElement('span');
    na.className = 'cat-noaudio';
    na.textContent = '🔇 Chart only';
    na.title = 'Chart only (no audio included) — supply audio or use YouTube backing'
      + (q?.mode === 'static' ? ` · Craft ${q.craft} · Files ${q.integrity}` : '');
    sub.append(na);
  }
  const hint = catMatchHints.get(e.uid);
  if (hint) sub.append(matchHintBadge(hint));
  main.append(sub);
  const pk = packKeyOf(e);
  const pack = pk && catPacks.get(pk.id);
  if (pack) {
    const pill = document.createElement('button');
    pill.className = 'cat-pack';
    pill.type = 'button';
    pill.textContent = `${PACK_ICONS[pack.kind] || '📦'} ${pack.label} · ${pack.totalCount}`;
    pill.title = catPackFilter === pk.id ? `Showing the ${pack.totalCount} songs of ${pack.label}`
      : `Show the ${pack.totalCount} songs of ${pack.label} (${PACK_KIND_LABELS[pack.kind] || 'Pack'})`;
    pill.onclick = () => setPackFilter(pk.id);
    main.append(pill);
  }
  const album = e.album && e.album !== e.title && e.album !== e.genre ? e.album : '';
  const metaText = [e.bpm ? `BPM ${fmtBpm(e.bpm)}` : '', album, e.genre, e.comment, e.size ? fmtSize(e.size) : ''].filter(Boolean).join(' · ');
  if (metaText) {
    const meta = document.createElement('div');
    meta.className = 'cat-meta';
    meta.textContent = metaText;
    meta.title = metaText;
    main.append(meta);
  }
  const foot = document.createElement('div');
  foot.className = 'cat-foot';
  const { chips, omitted } = capLevels(LEVEL_CHIPS.filter(([k]) => e.levels?.[k] != null), ([k]) => normLevel(Number(e.levels[k])));
  if (chips.length) {
    const lv = document.createElement('div');
    lv.className = 'cat-levels';
    if (omitted.length) {
      const also = omitted.map(([k, label]) => `${label} ${normLevel(Number(e.levels[k])).toFixed(2)}`).join(', ');
      lv.title = `Also has ${also} — select song to see all ${chips.length + omitted.length} charts`;
    }
    for (const [k, label] of chips) {
      const val = normLevel(Number(e.levels[k])).toFixed(2);
      const chip = document.createElement('span');
      chip.className = `cat-lv ${k}`;
      chip.title = `${LEVEL_NAMES[k] || label} ${val}`;
      const tier = document.createElement('span');
      tier.className = 'cat-lv-tier';
      tier.textContent = `${label} `;
      const num = document.createElement('span');
      num.className = 'cat-lv-num';
      num.textContent = val;
      chip.append(tier, num);
      lv.append(chip);
    }
    foot.append(lv);
  }

  const acts = document.createElement('div');
  acts.className = 'cat-actions';
  foot.append(acts);
  li.append(side, main, foot);
  const card = { entry: e, li, cb, rail, acts, prog: null, sig: null };
  catCards.set(e.uid, card);
  paintCardActs(card);
  return li;
}

function setCharterFilter(name) {
  const sel = $('cat-charter');
  const key = normalizeForSearch(name).trim();
  const opt = [...sel.options].find((o) => o.value && normalizeForSearch(o.value).trim() === key);
  sel.value = opt ? opt.value : '';
  catRepaint();
}

// Where an entry's download stands: shared by its card, the preview bar and the YouTube dock.
function catActionState(e) {
  const it = catQueueByUid.get(e.uid);
  const st = it?.status || null;
  const inLib = isEntryInstalled(e, catMatcher) || st === 'done' || st === 'skipped';
  const archBusy = !inLib && !st && catBusyEntry(e); // a sibling's download covers this song's archive
  return { it, st, inLib, archBusy };
}

// The download / cancel / open-link control for that state, and its progress button if running.
function catActionNode(e, { it, st, inLib, archBusy }) {
  let prog = null;
  const push = document.createElement('span');
  push.className = 'cat-push';
  if (st === 'queued' || st === 'running') {
    const b = smallBtn(st === 'queued' ? 'Queued' : 'Cancel', () => catQueue.cancelItem(e.uid), {
      cls: 'cat-act-main cat-cancel-btn' + (st === 'running' ? ' is-running' : ''),
      title: st === 'queued' ? 'Queued — click to cancel' : `${dlProgressText(it.phase ? it : null)} — click to cancel`,
    });
    if (st === 'running') {
      b.style.setProperty('--pct', `${itemPercent(it)}%`);
      prog = b;
    }
    push.append(b);
  } else if (archBusy) {
    const q = document.createElement('span');
    q.className = 'btn small cat-act-main cat-state-btn is-queued';
    q.textContent = 'Queued';
    q.title = 'Its packed ZIP is already being downloaded for another song';
    push.append(q);
  } else if (inLib) {
    const badge = document.createElement('span');
    badge.className = 'btn small cat-act-main cat-badge cat-in-lib';
    badge.textContent = '✓ In library';
    push.append(badge);
  } else if (st === 'error') {
    const err = document.createElement('span');
    err.className = 'cat-err';
    const msg = String(it.error || 'Failed');
    err.textContent = msg.length > 60 ? msg.slice(0, 57).trimEnd() + '…' : msg;
    err.title = msg;
    push.append(err, smallBtn('Retry', () => enqueueCatalog([e]), { title: msg }));
    const open = linkBtn('Open link ↗', e.url || e.homepage, 'Open the download page in a new tab');
    if (open) push.append(open);
  } else if (!e.direct) {
    const open = linkBtn('Open link ↗', e.url || e.homepage, e.reason || 'Open in a new tab');
    if (open) push.append(open);
    else {
      const none = document.createElement('span');
      none.className = 'cat-meta';
      none.textContent = e.reason || 'No download link';
      push.append(none);
    }
  } else {
    push.append(smallBtn('Download', () => enqueueCatalog([e]), { cls: 'primary cat-act-main', title: e.downloadUrl }));
  }
  return { push, prog };
}

function paintCatProgress(prog, it) {
  prog.style.setProperty('--pct', `${itemPercent(it)}%`);
  prog.title = `${dlProgressText(it.phase ? it : null)} — click to cancel`;
}

// The action row of a card. Rebuilt only when its state changes, so a
// button is never swapped out mid-click by progress updates.
function paintCardActs(c) {
  const e = c.entry;
  const state = catActionState(e);
  const { it, st, inLib, archBusy } = state;
  const sig = [inLib, st, archBusy, previewUid === e.uid ? previewMode : '', previewFailed.has(e.uid)].join('|');
  if (sig === c.sig) {
    if (c.prog && st === 'running') paintCatProgress(c.prog, it);
    return;
  }
  c.sig = sig;
  const selectable = e.direct && !!e.downloadUrl && !inLib && !archBusy && st !== 'queued' && st !== 'running';
  c.cb.hidden = !selectable;
  c.rail.hidden = !selectable;
  if (!selectable) catSel.delete(e.uid);
  c.cb.checked = catSel.has(e.uid);
  c.li.classList.toggle('selected', c.cb.checked);
  c.li.classList.toggle('is-previewing', previewUid === e.uid);
  c.li.classList.toggle('installed', inLib);
  c.li.classList.toggle('is-preview-finding', previewUid === e.uid && previewMode === 'finding');
  c.li.classList.toggle('is-preview-failed', previewFailed.has(e.uid));
  c.li.classList.toggle('no-side', c.cb.hidden && !c.li.querySelector('.cat-cover, .cat-banner'));

  const nodes = [];
  nodes.push(previewButton(e));
  if (e.youtube) nodes.push(ytIconBtn(e.youtube));
  const { push, prog } = catActionNode(e, state);
  c.prog = prog;
  c.acts.replaceChildren(...nodes.filter(Boolean), push);
}

function repaintCard(uid) {
  const c = uid != null && catCards.get(uid);
  if (c) paintCardActs(c);
  if (uid != null && uid === selectedCatUid) paintCatalogArcadeShowcase();
  paintPreviewBar();
}

// ---- catalog: Arcade split-screen monitor (#cat-arcade-showcase) ----

let selectedCatUid = null;     // song in the Arcade monitor (≠ catSel batch checkboxes)
let catShowcaseSig = null;     // last rendered monitor state (skips per-frame rebuilds)
let selectedCatTier = null;    // difficulty shown in the monitor's GRAPH (null = hardest)
let catFilteredSetSrc = null;
let catFilteredSet = new Set();
const catArcadeOn = () => settings.aesthetic === 'arcade' && catView !== 'packs';

function catInFiltered(uid) {
  if (catFilteredSetSrc !== catFiltered) {
    catFilteredSetSrc = catFiltered;
    catFilteredSet = new Set(catFiltered.map((e) => e.uid));
  }
  return catFilteredSet.has(uid);
}

function paintCatalogArcadeShowcase() {
  const box = $('cat-arcade-showcase');
  if (!catArcadeOn()) {
    if (box.childElementCount) box.replaceChildren();
    delete box.dataset.tier;
    catShowcaseSig = null;
    for (const c of catCards.values()) c.li.classList.remove('is-active');
    return;
  }
  const entry = (selectedCatUid != null && catInFiltered(selectedCatUid) && catByUid.get(selectedCatUid))
    || catFiltered[0] || null;
  selectedCatUid = entry?.uid ?? null;
  for (const [uid, c] of catCards) c.li.classList.toggle('is-active', uid === selectedCatUid);

  const it = entry && catQueueByUid.get(entry.uid);
  const st = it?.status || null;
  const installed = !!entry && (isEntryInstalled(entry, catMatcher) || st === 'done' || st === 'skipped');
  const running = st === 'running';
  const busy = !!entry && !installed && (st === 'queued' || running || catBusyEntry(entry));
  const busyText = !busy ? '' : running ? (it.phase ? dlProgressText(it) : 'CONNECTING…') : 'QUEUED';
  const previewing = !!entry && previewUid === entry.uid;
  const sig = entry ? [entry.uid, installed, busy, st, previewing, previewMode, previewFailed.has(entry.uid),
    hasMenuPreimage(), catPackFilter, selectedCatTier].join('|') : '';
  if (sig === catShowcaseSig && box.childElementCount) {
    // Only the download progress moved: update the label in place.
    const lbl = busy && box.querySelector('.arcade-cat-download.is-busy .btn-label');
    if (lbl && lbl.textContent !== busyText) lbl.textContent = busyText;
    return;
  }
  catShowcaseSig = sig;
  const pk = entry && packKeyOf(entry);
  const pack = pk && catPacks.get(pk.id);
  renderCatalogArcadeShowcase(box, {
    entry: entry && { ...entry, pack: pack ? { id: pk.id, label: pack.label, totalCount: pack.totalCount } : null },
    installed, busy, busyText, failed: st === 'error', previewing,
    canDownload: !!entry && catCanDownload(entry),
    canPreview: entry && previewFailed.has(entry.uid) ? false : undefined,
    hasPreimageSkin: hasMenuPreimage(),
    fmtSize, safeUrl,
    selectedTier: selectedCatTier,
    onSelectTier: (k) => { selectedCatTier = k; paintCatalogArcadeShowcase(); },
    // Callbacks act on the real entry (the monitor gets an enriched copy).
    onPreview: () => toggleCatPreview(entry),
    onDownload: () => enqueueCatalog([entry]),
    onFilterCharter: setCharterFilter,
    onFilterPack: setPackFilter,
  });
}

function toggleCatPreview(e) {
  if (!e) return;
  if (previewUid === e.uid) stopOrPausePreview();
  else if (!previewFailed.has(e.uid)) startPreview(e);
}

// Moves the monitor selection without rebuilding the list.
function selectCatEntry(uid, { reveal = false } = {}) {
  selectedCatUid = uid;
  paintCatalogArcadeShowcase();
  if (reveal) catCards.get(uid)?.li.scrollIntoView({ block: 'nearest' });
}

// GITADORA music-select keys on the Catalog (Arcade): ↑/↓ browse the
// rendered bars, Enter toggles the preview.
function arcadeCatalogKey(e) {
  if (!catArcadeOn() || !catalogVisible()) return false;
  if (e.metaKey || e.ctrlKey || e.altKey || openMenu) return false;
  const t = e.target;
  if (/^(INPUT|SELECT|TEXTAREA)$/.test(t.tagName) || t.isContentEditable || document.querySelector('dialog[open]')) return false;
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
    const uids = [...$('cat-list').querySelectorAll('.cat-card[data-uid]')].map((li) => li.dataset.uid);
    if (!uids.length) return false;
    const i = uids.indexOf(selectedCatUid);
    const step = e.key === 'ArrowDown' ? 1 : -1;
    const j = i < 0 ? 0 : Math.max(0, Math.min(uids.length - 1, i + step));
    selectCatEntry(uids[j], { reveal: true });
    return true;
  }
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    // Step through the monitor's difficulties (hardest-first, as in .arc-deck).
    const box = $('cat-arcade-showcase');
    const tiers = [...box.querySelectorAll('.arc-deck .arc-tile[data-tier]')].map((n) => n.dataset.tier);
    if (!tiers.length) return false;
    const i = tiers.indexOf(box.dataset.tier);
    const step = e.key === 'ArrowRight' ? 1 : -1;
    const j = i < 0 ? 0 : Math.max(0, Math.min(tiers.length - 1, i + step));
    if (tiers[j] !== box.dataset.tier) {
      selectedCatTier = tiers[j];
      paintCatalogArcadeShowcase();
    }
    return true;
  }
  if (e.key === 'Enter') {
    // Buttons / links keep their own Enter.
    if (t.closest?.('button, a, [role="button"]')) return false;
    const entry = selectedCatUid != null && catByUid.get(selectedCatUid);
    if (!entry) return false;
    toggleCatPreview(entry);
    return true;
  }
  return false;
}
document.addEventListener('keydown', (e) => {
  if (arcadeCatalogKey(e)) {
    e.preventDefault();
    e.stopPropagation();
  }
}, true);

// ---- catalog: previews (standalone of SoundBank / player.js, AUDIO_CONTRACT §7) ----
// Tier 1: entry.previewUrl in one <audio> (.ogg only where the browser plays it);
// tier 2: an iTunes 30 s .m4a — entry.itunesPreviewUrl from the search index, else
// looked up on demand (abortable); tier 3: a 30 s YouTube clip in #cat-yt-dock.
// A tier that can't play (OGG on Safari, no match, a load error) falls through to the next.

const previewAudio = new Audio();
previewAudio.preload = 'none';
let previewUid = null;
let previewEntry = null;
let previewMode = null;     // 'audio' | 'yt' | 'finding' while previewUid is set
let previewTier = null;     // 'direct' | 'itunes' while previewMode === 'audio'
let previewAbort = null;    // AbortController of an iTunes lookup
let previewYtTimer = 0;
const previewFailed = new Set();       // no tier could play
const previewDirectFailed = new Set(); // tier 1 failed: skip straight to 2 / 3
const previewItunesFailed = new Set(); // tier 2 failed to play: skip straight to 3
const itunesPreviewCache = new Map();  // uid -> on-demand .m4a url | null (no match)
const isOggUrl = (u) => /\.og[ga](?:[?#]|$)/i.test(String(u || ''));
const YT_PREVIEW_MS = 32000;

function previewButton(e) {
  if (previewFailed.has(e.uid)) {
    // A disabled button shows no tooltip in some browsers: put it on a wrapper.
    const wrap = document.createElement('span');
    wrap.className = 'cat-preview-btn';
    wrap.title = 'No playable preview: no audio clip, YouTube video or iTunes match';
    const b = smallBtn('No preview found', null);
    b.disabled = true;
    wrap.append(b);
    return wrap;
  }
  if (previewUid === e.uid && previewMode === 'finding') {
    const b = smallBtn('Finding…', null, { title: 'Looking for an iTunes preview', cls: 'cat-preview-btn' });
    b.disabled = true;
    return b;
  }
  const on = previewUid === e.uid;
  return smallBtn(on ? 'Preview ⏹' : 'Preview ▶', () => (on ? stopPreview() : startPreview(e)), { title: on ? 'Stop the preview' : 'Play a preview', cls: 'cat-preview-btn' });
}

function directPreviewUrl(e) {
  const url = safeUrl(e.previewUrl);
  if (!url || previewDirectFailed.has(e.uid)) return null;
  if (isOggUrl(url) && !previewAudio.canPlayType('audio/ogg')) return null; // Safari / iPadOS
  return url;
}

function startPreview(e) {
  stopPreview();
  previewUid = e.uid;
  previewEntry = e;
  previewBarItem = { kind: 'cat', entry: e };
  const url = directPreviewUrl(e);
  // A previewUrl backfilled from the search index is the iTunes clip itself: tier 2.
  if (url) playPreviewAudio(e, url, url === safeUrl(e.itunesPreviewUrl) ? 'itunes' : 'direct');
  else fallbackPreview(e);
}

// Alternate titles from the search index, for the on-demand iTunes lookup's one fallback search.
function previewAliases(e) {
  const al = catSearchIndex?.songs?.[e.uid]?.al;
  return Array.isArray(al) && al.length ? al : null;
}

// Other names of the listed artist (search index + curated aliases): they count as an artist
// match, and the first distinct one gets one more iTunes search.
function previewArtistAliases(e) {
  const al = previewArtistAliasesFor(e.artist, catSearchIndex, curatedAliases);
  return al.length ? al : null;
}

// Tier 2 (iTunes), else tier 3 (YouTube), else no preview.
function fallbackPreview(e) {
  if (previewItunesFailed.has(e.uid)) { youtubePreviewOrFail(e); return; }
  const pre = safeUrl(e.itunesPreviewUrl);
  if (pre) { playPreviewAudio(e, pre, 'itunes'); return; }
  if (itunesPreviewCache.has(e.uid)) {
    const url = itunesPreviewCache.get(e.uid);
    if (url) playPreviewAudio(e, url, 'itunes');
    else youtubePreviewOrFail(e);
    return;
  }
  const ac = new AbortController();
  previewAbort = ac;
  previewMode = 'finding';
  repaintCard(e.uid);
  lookupItunesPreview(e, { signal: ac.signal, aliases: previewAliases(e), artistAliases: previewArtistAliases(e) }).then((url) => {
    if (ac.signal.aborted) return;
    itunesPreviewCache.set(e.uid, url || null);
    previewAbort = null;
    if (previewUid !== e.uid) return;
    if (url) playPreviewAudio(e, url, 'itunes');
    else youtubePreviewOrFail(e);
  }, (err) => {
    if (ac.signal.aborted || err?.name === 'AbortError') return;
    console.warn('iTunes preview lookup failed', err);
    previewAbort = null;
    if (previewUid === e.uid) youtubePreviewOrFail(e);
  });
}

function youtubePreviewOrFail(e) {
  if (e.youtube) playYouTubePreview(e);
  else failPreview(e.uid);
}

function playPreviewAudio(e, url, tier) {
  previewMode = 'audio';
  previewTier = tier;
  previewPaused = false;
  previewAudio.src = url;
  previewAudio.play().catch((err) => {
    if (previewUid !== e.uid || previewMode !== 'audio' || err?.name === 'AbortError') return;
    console.warn('preview failed', err);
    previewAudioFailed();
  });
  repaintCard(e.uid);
}

function releasePreviewAudio() {
  if (previewAudio.getAttribute('src')) {
    previewAudio.pause();
    previewAudio.removeAttribute('src');
    previewAudio.load();
  }
}

// The <audio> couldn't play: a direct clip falls through to iTunes, an iTunes one to YouTube.
function previewAudioFailed() {
  const e = previewEntry;
  if (!e) return;
  previewMode = null;
  releasePreviewAudio();
  if (previewTier === 'direct') {
    previewDirectFailed.add(e.uid);
    fallbackPreview(e);
  } else {
    previewItunesFailed.add(e.uid);
    itunesPreviewCache.set(e.uid, null);
    youtubePreviewOrFail(e);
  }
}

function failPreview(uid) {
  previewFailed.add(uid);
  stopPreview();
  repaintCard(uid);
}

function playYouTubePreview(e) {
  previewMode = 'yt';
  const frame = document.createElement('iframe');
  frame.title = `YouTube preview: ${e.title}`;
  frame.allow = 'autoplay; encrypted-media';
  frame.referrerPolicy = 'strict-origin-when-cross-origin';
  frame.src = `https://www.youtube-nocookie.com/embed/${encodeURIComponent(e.youtube)}?autoplay=1&start=20&end=50&rel=0&modestbranding=1`;
  $('cat-yt-title').textContent = e.title || '';
  $('cat-yt-artist').textContent = e.artist || '';
  $('cat-yt-frame').replaceChildren(frame);
  $('cat-yt-dock').hidden = false;
  previewYtTimer = setTimeout(() => { if (previewUid === e.uid && previewMode === 'yt') stopPreview(); }, YT_PREVIEW_MS);
  repaintCard(e.uid);
}

function teardownYouTubePreview() {
  clearTimeout(previewYtTimer);
  previewYtTimer = 0;
  const holder = $('cat-yt-frame');
  for (const f of holder.querySelectorAll('iframe')) { f.src = 'about:blank'; f.remove(); }
  $('cat-yt-dock').hidden = true;
}

// ---- library: click-to-preview (AUDIO_CONTRACT §7) ----
// Isolated from player.js's AudioContext. Prefers local #PREVIEW / BGM / GP
// recording via standalone previewAudio (with a lazy isolated AudioContext +
// SoundBank.decode fallback for Safari .ogg / BandJAM .xa blobs), else iTunes.

let libPreviewId = null;
let libPreviewGen = 0;
let libPreviewBlobUrl = null;
let libPreviewCtx = null;
let libPreviewSource = null;
let libPreviewStopTimer = 0;
const LIB_PREVIEW_AUDIO_RE = /\.(mp3|m4a|aac|ogg|oga|wav|flac|xa)$/i;
const isXaPath = (p) => /\.xa$/i.test(String(p || ''));
const AUDIO_MIME_BY_EXT = {
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac',
  '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg',
  '.wav': 'audio/wav', '.flac': 'audio/flac', '.webm': 'audio/webm',
};
function typedAudioBlob(blob, path) {
  if (blob?.type) return blob;
  const m = String(path || '').toLowerCase().match(/\.[a-z0-9]+$/);
  const type = m ? AUDIO_MIME_BY_EXT[m[0]] : '';
  return type ? new Blob([blob], { type }) : blob;
}

function paintLibPreviewState() {
  for (const li of el.songList.querySelectorAll(':scope > li[data-song-id]')) {
    li.classList.toggle('is-previewing', libPreviewId != null && li.dataset.songId === String(libPreviewId));
  }
  // Jackets outside the list: Arcade showcase, Studio inspector.
  for (const box of document.querySelectorAll('[data-preview-for]')) {
    box.classList.toggle('is-previewing', libPreviewId != null && box.dataset.previewFor === String(libPreviewId));
  }
}

async function resolveLibPreviewBlob(song) {
  const stored = await getSongFiles(song.id);
  if (!stored.length) return null;
  const fileMap = new Map(stored.map((f) => [f.path, f.blob]));
  // pathMap maps path -> { path, blob } so makeResolver returns both path and blob!
  const pathMap = new Map(stored.map((f) => [f.path, f]));
  // 1. Guitar Pro synced recording
  if (song.sync?.audioPath && fileMap.has(song.sync.audioPath)) {
    return { blob: fileMap.get(song.sync.audioPath), path: song.sync.audioPath, fullTrack: true };
  }
  // 2. Attached DTX backing recording
  const attached = attachedDtxAudio(song, fileMap);
  if (attached) {
    return { blob: fileMap.get(attached.path), path: attached.path, fullTrack: true };
  }
  // 3. Explicit #PREVIEW or BGM channel (0x01) WAV from the first DTX chart
  const firstChart = song.dtxs?.[0];
  if (firstChart?.path && fileMap.has(firstChart.path)) {
    try {
      const resolve = makeResolver(pathMap, dirname(firstChart.path));
      const dtx = parseDTX(await readText(fileMap.get(firstChart.path)));
      if (dtx.preview) {
        const hit = resolve(dtx.preview);
        if (hit?.blob) return { blob: hit.blob, path: hit.path, fullTrack: false };
      }
      // First BGM chip (channel 0x01) is the song's backing track
      for (const c of dtx.chips) {
        if (c.ch !== 0x01) continue;
        const def = dtx.wavs.get(c.wav);
        if (!def?.file) continue;
        const hit = resolve(def.file);
        if (hit?.blob) return { blob: hit.blob, path: hit.path, fullTrack: true };
      }
    } catch { /* fall through to audio file scan */ }
  }
  // 4. Preview-named clip, BGM-named file, or largest non-drum-stem audio (>= 24 KB)
  let namedPre = null;
  let namedBgm = null;
  let largest = null;
  for (const f of stored) {
    if (!LIB_PREVIEW_AUDIO_RE.test(f.path)) continue;
    const base = basename(f.path);
    if (/(^|[^a-z])(pre|preview)([^a-z]|$)/i.test(base) && (!namedPre || f.blob.size > namedPre.blob.size)) {
      namedPre = { blob: f.blob, path: f.path, fullTrack: false };
    } else if (/(^|[^a-z])(bgm|song|music|full|backing)([^a-z]|$)/i.test(base) && (!namedBgm || f.blob.size > namedBgm.blob.size)) {
      namedBgm = { blob: f.blob, path: f.path, fullTrack: true };
    }
    const isDrumStem = /(^|\/)_?stems\/drums\./i.test(f.path);
    if (!isDrumStem && f.blob.size >= 24 * 1024 && (!largest || f.blob.size > largest.blob.size)) {
      largest = { blob: f.blob, path: f.path, fullTrack: true };
    }
  }
  return namedPre || namedBgm || largest;
}

async function playLibPreviewDecoded(blob, fullTrack, gen) {
  const AC = window.AudioContext || window.webkitAudioContext;
  if (!AC) return false;
  if (!libPreviewCtx || libPreviewCtx.state === 'closed') libPreviewCtx = new AC();
  if (libPreviewCtx.state === 'suspended') await libPreviewCtx.resume();
  const bank = new SoundBank(libPreviewCtx);
  const buf = await bank.decode(blob);
  if (gen !== libPreviewGen) return false;
  const dur = buf.duration || 0;
  if (dur <= 0.05) return false;
  const offset = fullTrack && dur > 45 ? Math.min(dur * 0.22, Math.max(0, dur - 30)) : 0;
  const playDur = fullTrack ? Math.min(30, Math.max(0.1, dur - offset)) : Math.max(0.1, dur);
  const src = libPreviewCtx.createBufferSource();
  const gain = libPreviewCtx.createGain();
  src.buffer = buf;
  gain.gain.setValueAtTime(1, libPreviewCtx.currentTime);
  if (playDur > 1.2) {
    gain.gain.setValueAtTime(1, libPreviewCtx.currentTime + playDur - 0.6);
    gain.gain.linearRampToValueAtTime(0, libPreviewCtx.currentTime + playDur);
  }
  src.connect(gain);
  gain.connect(libPreviewCtx.destination);
  libPreviewSource = src;
  src.onended = () => { if (gen === libPreviewGen) stopPreview(); };
  src.start(0, offset, playDur);
  return true;
}

function toggleLibPreview(song, { toggle = true } = {}) {
  if (!song?.id) return;
  if (toggle && libPreviewId === song.id) { stopOrPausePreview(); return; }
  if (!toggle && libPreviewId === song.id) return;
  startLibPreview(song);
}

async function startLibPreview(song) {
  stopPreview();
  const gen = ++libPreviewGen;
  libPreviewId = song.id;
  previewBarItem = { kind: 'lib', song };
  paintLibPreviewState();
  paintPreviewBar();
  // Unlock standalone preview AudioContext synchronously inside the click
  // gesture so Safari/iPadOS .ogg / .xa decoding never stalls after await.
  const AC = window.AudioContext || window.webkitAudioContext;
  if (AC) {
    try {
      if (!libPreviewCtx || libPreviewCtx.state === 'closed') libPreviewCtx = new AC();
      if (libPreviewCtx.state === 'suspended') libPreviewCtx.resume().catch(() => {});
    } catch { /* ignore */ }
  }
  try {
    const local = await resolveLibPreviewBlob(song);
    if (gen !== libPreviewGen) return;
    if (local) {
      const canNative = !isXaPath(local.path) && (!isOggUrl(local.path) || !!previewAudio.canPlayType('audio/ogg'));
      if (canNative) {
        const url = URL.createObjectURL(typedAudioBlob(local.blob, local.path));
        libPreviewBlobUrl = url;
        previewAudio.src = url;
        if (local.fullTrack) {
          const seekOnce = () => {
            if (gen !== libPreviewGen) return;
            const dur = previewAudio.duration;
            if (Number.isFinite(dur) && dur > 45) {
              try { previewAudio.currentTime = Math.min(dur * 0.22, Math.max(0, dur - 30)); } catch { /* ignore */ }
            }
          };
          previewAudio.addEventListener('loadedmetadata', seekOnce, { once: true });
          armLibStop(30000);
        }
        try {
          await previewAudio.play();
          return;
        } catch (err) {
          if (gen !== libPreviewGen || err?.name === 'AbortError') return;
          clearTimeout(libPreviewStopTimer);
          libPreviewStopTimer = 0;
          releasePreviewAudio();
          if (libPreviewBlobUrl) { URL.revokeObjectURL(libPreviewBlobUrl); libPreviewBlobUrl = null; }
        }
      }
      if (await playLibPreviewDecoded(local.blob, local.fullTrack, gen)) return;
    }
    // Fallback for chart-only / keysound-only songs: stored preview URL or iTunes lookup
    const fallbackUrl = safeUrl(song.previewUrl) || safeUrl(song.itunesPreviewUrl);
    if (fallbackUrl) {
      previewAudio.src = fallbackUrl;
      await previewAudio.play();
      return;
    }
    if (String(song.artist || '').trim()) {
      const ac = new AbortController();
      previewAbort = ac;
      const url = await lookupItunesPreview({ title: song.title, artist: song.artist }, { signal: ac.signal });
      previewAbort = null;
      if (gen !== libPreviewGen) return;
      if (url) {
        previewAudio.src = url;
        await previewAudio.play();
        return;
      }
    }
  } catch (err) {
    if (err?.name !== 'AbortError') console.warn('library preview failed', err);
    else if (previewPaused) return; // paused before it could start: the resume plays it
  }
  if (gen === libPreviewGen) stopPreview();
}

// ---- previews: pause / resume (Modern covers; Arcade's play / stop) ----

let previewPaused = false;
let libStopAt = 0;   // when the 30 s cap of a full track runs out
let libStopLeft = 0; // what was left of it when paused

function armLibStop(ms) {
  const gen = libPreviewGen;
  clearTimeout(libPreviewStopTimer);
  libStopAt = performance.now() + ms;
  libPreviewStopTimer = setTimeout(() => { if (gen === libPreviewGen) stopPreview(); }, ms);
}

function stopOrPausePreview() {
  if (settings.aesthetic === 'arcade' || previewMode === 'yt') stopPreview();
  else togglePreviewPause();
}

function togglePreviewPause() {
  const ctx = libPreviewSource ? libPreviewCtx : null; // decoded .ogg / .xa clip, else <audio>
  if (!ctx && !previewAudio.getAttribute('src')) return; // still looking for a clip
  previewPaused = !previewPaused;
  if (previewPaused) {
    if (ctx) ctx.suspend().catch(() => {});
    else previewAudio.pause();
    if (libPreviewStopTimer) {
      libStopLeft = Math.max(1, libStopAt - performance.now());
      clearTimeout(libPreviewStopTimer);
      libPreviewStopTimer = 0;
    }
  } else {
    const item = previewBarItem;
    (ctx ? ctx.resume() : previewAudio.play()).catch((err) => {
      if (err?.name !== 'AbortError' && previewBarItem === item) stopPreview();
    });
    if (libStopLeft) armLibStop(libStopLeft);
    libStopLeft = 0;
  }
  paintPreviewBar();
}

// Stop every tier at once (AUDIO_CONTRACT §7: on another preview, the stop
// button, closing the catalog, opening the player or the editor).
function stopPreview() {
  const uid = previewUid;
  previewUid = null;
  previewEntry = null;
  previewMode = null;
  previewTier = null;
  const hadLib = libPreviewId != null;
  libPreviewId = null;
  libPreviewGen++;
  previewPaused = false;
  libStopLeft = 0;
  clearTimeout(libPreviewStopTimer);
  libPreviewStopTimer = 0;
  if (libPreviewSource) {
    try { libPreviewSource.onended = null; libPreviewSource.stop(); libPreviewSource.disconnect(); } catch { /* ignore */ }
    libPreviewSource = null;
  }
  if (previewAbort) { previewAbort.abort(); previewAbort = null; }
  releasePreviewAudio();
  if (libPreviewBlobUrl) { URL.revokeObjectURL(libPreviewBlobUrl); libPreviewBlobUrl = null; }
  teardownYouTubePreview();
  repaintCard(uid);
  if (hadLib) paintLibPreviewState();
}

previewAudio.addEventListener('ended', () => stopPreview());
previewAudio.addEventListener('error', () => {
  if (previewUid == null || previewMode !== 'audio' || !previewAudio.getAttribute('src')) return;
  previewAudioFailed();
});
$('cat-yt-close').addEventListener('click', () => stopPreview());

// ---- now-previewing bar (Modern / Studio; Arcade has its monitor) ----
// Library: shown while a song is picked — it's where a song is played from.
// Catalog: shown while a preview plays; once it stops, only while the song's card is off
// screen, so the song can still be replayed or downloaded.

const pvbSlot = { node: $('pvb-act'), sig: null, prog: null };
const ytSlot = { node: $('cat-yt-act'), sig: null, prog: null };
let previewBarLi = null; // card watched while the preview is stopped
const previewBarIO = new IntersectionObserver((recs) => {
  const r = recs[recs.length - 1];
  if (r.target === previewBarLi && r.intersectionRatio >= 0.5) dismissPreviewBar();
}, { threshold: 0.5 });

function watchPreviewCard(li) {
  if (li === previewBarLi) return;
  previewBarIO.disconnect();
  previewBarLi = li;
  if (li) previewBarIO.observe(li);
}

function dismissPreviewBar() {
  previewBarItem = null;
  stopPreview(); // repaints the bar
}

// Rebuilt only when the state changes, so a button is never swapped out mid-click.
function paintCatActSlot(slot, e) {
  const state = catActionState(e);
  const sig = [e.uid, state.st, state.inLib, state.archBusy].join('|');
  if (sig === slot.sig) {
    if (slot.prog && state.st === 'running') paintCatProgress(slot.prog, state.it);
    return;
  }
  const { push, prog } = catActionNode(e, state);
  slot.sig = sig;
  slot.prog = prog;
  slot.node.replaceChildren(push);
}

// Level pills like the cards': buttons that pick that chart (library), read-outs (catalog).
let pvbLevelsSig = null;
function paintPreviewLevels(rec, lib) {
  const label = (k) => LEVEL_CHIPS.find((c) => c[0] === k)?.[1] || k;
  const all = lib
    ? tieredCharts(rec).map(({ d, tier }) => ({ tier, d, lv: d.level == null ? -1 : normLevel(d.level), name: d.label || label(tier) }))
    : LEVEL_CHIPS.filter(([k]) => rec.levels?.[k] != null)
      .map(([k]) => ({ tier: k, lv: normLevel(Number(rec.levels[k])), name: LEVEL_NAMES[k] }));
  const sig = JSON.stringify([lib, lib ? rec.id : rec.uid, all.map((c) => [c.tier, c.lv, c.d?.path])]);
  if (sig === pvbLevelsSig) return;
  pvbLevelsSig = sig;
  const { chips, omitted } = lib ? { chips: all, omitted: [] } : capLevels(all, (c) => c.lv);
  const text = (c) => (c.lv >= 0 ? c.lv.toFixed(2) : label(c.tier));
  const box = $('pvb-levels');
  box.title = omitted.length ? `Also has ${omitted.map((c) => `${c.name} ${text(c)}`).join(', ')}` : '';
  box.replaceChildren(...chips.map((c) => {
    const chip = document.createElement(lib ? 'button' : 'span');
    chip.className = 'modern-lv-chip';
    chip.dataset.diff = c.tier;
    const dot = document.createElement('span');
    dot.className = 'modern-lv-dot';
    dot.setAttribute('aria-hidden', 'true');
    chip.append(dot, text(c));
    chip.title = `${lib ? 'Select ' : ''}${c.name} ${text(c)}`;
    chip.setAttribute('aria-label', chip.title);
    if (lib) {
      chip.type = 'button';
      chip.dataset.path = c.d.path;
      chip.onclick = () => pickLibChart(rec, c.d);
    }
    return chip;
  }));
}

function paintPreviewBar() {
  // The Modern library's bar follows the picked song, playing or not.
  const libHome = settings.aesthetic === 'modern' && !el.screenSelect.hidden;
  if (libHome && libPickedId && previewBarItem?.song?.id !== libPickedId) {
    const s = libSongs.find((x) => x.id === libPickedId);
    if (s) previewBarItem = { kind: 'lib', song: s };
    else libPickedId = null; // deleted
  }
  const it = previewBarItem;
  const lib = it?.kind === 'lib';
  const song = lib ? libSongs.find((s) => s.id === it.song.id) : null;
  if (lib && !song) { // deleted
    if (libPickedId === it.song.id) libPickedId = null;
    dismissPreviewBar();
    return;
  }
  const on = !!it && (lib ? libPreviewId === it.song.id : previewUid === it.entry.uid);
  const yt = on && !lib && previewMode === 'yt'; // the YouTube dock stands in for the bar
  if (yt) paintCatActSlot(ytSlot, it.entry);
  const arcade = settings.aesthetic === 'arcade';
  const show = !!it && !yt && !arcade;
  $('preview-bar').hidden = !show;
  document.body.classList.toggle('has-preview-bar', show);
  document.body.classList.toggle('preview-paused', previewPaused);
  if (!show) {
    watchPreviewCard(null);
    if (!on) previewBarItem = null;
    paintPickedPills(null);
    return;
  }
  const rec = lib ? song : it.entry;
  const failed = !lib && previewFailed.has(rec.uid);
  $('pvb-title').textContent = $('pvb-title').title = rec.title || 'Untitled';
  $('pvb-sub').textContent = on && previewMode === 'finding' ? 'Finding preview…'
    : failed ? 'No preview found' : rec.artist || '';
  const src = (lib ? resolveSongJacketUrl(rec) : safeUrl(rec.bannerUrl)) || DEFAULT_JACKET;
  const img = $('pvb-img');
  if (img.dataset.src !== src) { img.dataset.src = src; img.src = src; }
  const cover = $('pvb-cover');
  const playing = on && !previewPaused;
  cover.classList.toggle('is-previewing', playing);
  cover.title = playing ? 'Pause the preview' : on ? 'Resume the preview' : 'Play the preview again';
  cover.setAttribute('aria-label', cover.title);
  cover.disabled = failed;
  paintPreviewLevels(rec, lib);
  $('btn-song-options').hidden = !lib;
  if (!lib) paintCatActSlot(pvbSlot, rec);
  else {
    paintPickedPills(rec);
    const d = pickedChart(rec);
    const sig = `lib|${rec.id}|${d?.path}`;
    if (pvbSlot.sig !== sig) {
      const name = d ? [d.label || d.title, fmtLevel(d.level)].filter(Boolean).join(' ') : '';
      const play = smallBtn('Play', () => openChartFromLibrary(rec, d), { cls: 'primary', title: `Play ${name}`.trim() });
      play.disabled = !d;
      pvbSlot.sig = sig;
      pvbSlot.prog = null;
      pvbSlot.node.replaceChildren(play);
    }
  }
  watchPreviewCard((!on && !lib && catCards.get(rec.uid)?.li) || null);
}

$('pvb-img').addEventListener('error', (ev) => {
  if (ev.target.getAttribute('src') !== DEFAULT_JACKET) ev.target.src = DEFAULT_JACKET;
});
$('pvb-cover').addEventListener('click', () => {
  if (previewBarItem?.kind === 'lib') toggleLibPreview(previewBarItem.song);
  else if (previewBarItem) toggleCatPreview(previewBarItem.entry);
});
$('song-options-close').addEventListener('click', () => togglePopover('song-options-panel', false));
$('pvb-close').addEventListener('click', () => {
  if (previewBarItem?.kind === 'lib') clearLibPick();
  dismissPreviewBar();
});
// The centered bar rises above the bottom-right download queue only where they'd overlap.
function placePreviewBar() {
  const bar = $('preview-bar');
  const q = $('cat-queue').getBoundingClientRect();
  const left = bar.offsetLeft; // unaffected by the pop-in animation
  const overlaps = !bar.hidden && q.height > 0 && left < q.right + 12 && left + bar.offsetWidth + 12 > q.left;
  const lift = overlaps ? q.height + 12 : 0;
  const root = document.documentElement.style;
  root.setProperty('--pvb-lift', `${lift}px`);
  root.setProperty('--pvb-clear', bar.hidden ? '0px' : `${lift + bar.offsetHeight + 12}px`);
}
const previewBarRO = new ResizeObserver(placePreviewBar);
for (const n of [$('cat-queue'), $('preview-bar'), document.querySelector('.app-main')]) previewBarRO.observe(n);

// ---- catalog: download queue ----

let catQueueState = { items: [], counts: {}, active: false, running: null };
let catQueueMin = false; // queue collapsed to its floating FAB
let catQueueByUid = new Map();
let catBusyArchives = new Set(); // archiveKey of every queued / running / done queue item
let catQueueRaf = 0;
let catQueueSig = '';

const catQueue = createDownloadQueue({
  runItem: runCatalogDownload,
  isInstalled: (e) => isEntryInstalled(e, catMatcher),
  onChange: (st) => {
    catQueueState = st;
    catQueueByUid = new Map(st.items.map((i) => [i.uid, i]));
    catBusyArchives = new Set();
    for (const i of st.items) {
      if (!['queued', 'running', 'done'].includes(i.status)) continue;
      const k = archiveKey(i.entry);
      if (k) catBusyArchives.add(k);
    }
    if (!catQueueRaf) catQueueRaf = requestAnimationFrame(() => { catQueueRaf = 0; paintQueue(); });
  },
});

// Find or create a box by title under parentId (for "Box per charter / source").
async function ensureAutoBox(title, parentId = null) {
  const name = String(title || '').trim() || 'Untitled box';
  const key = name.toLowerCase();
  let id = null;
  await updateBoxes((list) => {
    const hit = list.find((b) => (b.parent ?? null) === parentId
      && ((b.folder || '').toLowerCase() === key || (b.title || '').toLowerCase() === key));
    if (hit) { id = hit.id; return false; }
    id = newId();
    list.push({ id, parent: parentId, title: name, genre: '', color: '', comment: '', artist: '', folder: '', def: '', addedAt: Date.now() });
  });
  return id;
}

// Jackets for songs a catalog download just imported, unless they carry a #PREIMAGE: the entry's
// banner, else (in the background, never awaited) its iTunes album cover.
function assignCatalogJackets(entry, songs) {
  const need = (songs || []).filter((s) => !s.preimagePath);
  if (!need.length) return;
  const apply = async (url) => {
    for (const s of need) {
      await persistCoverUrl(s.id, url);
      paintSongJacket(s.id, url);
    }
  };
  const banner = safeUrl(entry.bannerUrl);
  if (banner) { apply(banner).catch(() => {}); return; }
  for (const s of need) _jacketPending.add(s.id);
  lookupItunesArtwork(entry, { aliases: previewAliases(entry), artistAliases: previewArtistAliases(entry) })
    .then((url) => { url = safeUrl(url); return url ? apply(url) : null; })
    .catch(() => {});
}

let libRefreshTimer = 0;
function scheduleLibraryRefresh() {
  clearTimeout(libRefreshTimer);
  libRefreshTimer = setTimeout(() => renderSongList(), 400);
}

async function runCatalogDownload(entry, { signal, onProgress }) {
  const dl = { url: entry.downloadUrl, host: entry.host, fileId: entry.fileId, format: entry.format, needsRelay: entry.needsRelay };
  let { files } = await downloadRemoteArchive(dl, { name: entry.filename || '', size: entry.needsRelay ? entry.size || 0 : 0, signal, onProgress });
  if (signal.aborted) throw new DOMException('The download was cancelled', 'AbortError');
  if (entry.format === 'folder') {
    // Loose files arrive relative to the song folder: put them back in it,
    // so the song keeps its folder name (and re-downloads dedupe).
    const dir = String(entry.folder || entry.title || 'Download').replace(/[/\\]+/g, '_').trim() || 'Download';
    files = files.map((f) => ({ name: `${dir}/${f.name}`, blob: f.blob }));
  }
  onProgress({ phase: 'import', loaded: 0, total: 0 });
  const dest = entry.dest || { mode: 'current', box: null };
  let box = dest.box ?? null;
  if (box && !(await getBoxes()).some((b) => b.id === box)) box = null; // deleted meanwhile
  if (dest.mode === 'charter') box = await ensureAutoBox(entry.charter || 'Unknown charter', box);
  else if (dest.mode === 'source') box = await ensureAutoBox(entry.sourceName || 'Catalog', box);
  else if (dest.mode === 'pack') box = await ensureAutoBox(entry.pack || entry.album || entry.sourceName || 'Pack', box);
  const r = await importTree(entry.title || entry.folder || 'Download', files.map((f) => ({ path: f.name, blob: f.blob })), {
    targetBoxId: box, catalogUid: entry.uid, catalogUrl: entry.url, youtube: entry.youtube || null, charter: entry.charter || null, album: entry.album || '', silent: true,
  });
  if (r.imported || r.boxes) scheduleLibraryRefresh();
  assignCatalogJackets(entry, r.songs);
  if (r.stopped || (!r.imported && !r.duplicates)) {
    throw new Error(r.failed[r.failed.length - 1]?.error || 'Nothing could be imported');
  }
}

function enqueueCatalog(entries) {
  const dest = { mode: $('cat-dest').value, box: libraryBox() };
  const list = dedupeDownloadList(entries.filter((e) => e?.direct && e.downloadUrl)).map((e) => ({ ...e, dest }));
  const added = catQueue.enqueue(list);
  for (const uid of added) catSel.delete(uid);
  paintCatBatch();
  return added;
}

const QUEUE_STATUS = { queued: 'Queued', done: 'Done ✓', skipped: 'In library ✓', cancelled: 'Cancelled' };

function itemPercent(it) {
  if (!it) return 0;
  if (it.phase === 'import') return 100;
  return it.total ? Math.min(100, Math.round((it.loaded / it.total) * 100)) : 0;
}

function paintQueue() {
  const { items, counts } = catQueueState;
  const queued = counts.queued || 0;
  const running = items.find((i) => i.status === 'running');
  const done = (counts.done || 0) + (counts.skipped || 0);
  const failed = counts.error || 0;
  const pending = queued + (running ? 1 : 0);
  const finished = items.length - pending;

  const pct = running ? itemPercent(running) : pending ? 0 : 100;
  if (!items.length) catQueueMin = false; // the next batch starts expanded
  $('cat-queue').hidden = !items.length;
  $('cat-queue').classList.toggle('is-min', catQueueMin);
  $('catq-fab').hidden = !catQueueMin;
  $('catq-panel').hidden = catQueueMin;
  const ring = $('catq-ring-fg');
  const circ = 2 * Math.PI * 17;
  ring.style.strokeDasharray = `${circ}`;
  ring.style.strokeDashoffset = `${circ * (1 - pct / 100)}`;
  const badge = $('catq-fab-badge');
  badge.textContent = String(pending || failed);
  badge.hidden = !pending && !failed;
  badge.classList.toggle('has-error', !pending && failed > 0);
  $('catq-fab').title = pending ? `Show downloads · ${pct}%` : 'Show downloads';
  $('catq-title').textContent = running ? running.entry.title : pending ? 'Starting…' : 'Downloads finished';
  $('catq-phase').textContent = running ? (running.phase ? dlProgressText(running) : 'Connecting…')
    : failed ? `${failed} failed — Retry failed to try again` : '';
  $('catq-fill').style.width = `${pct}%`;
  $('catq-counts').textContent = `${queued} queued · ${done} done · ${failed} failed`;
  $('catq-cancel-all').disabled = !pending;
  $('catq-retry').disabled = !failed;
  $('catq-clear').disabled = !finished;
  if (!$('catq-list').hidden) paintQueueList();

  const pill = $('lib-dl-pill');
  const total = items.filter((i) => i.status !== 'cancelled').length;
  pill.hidden = !pending && !failed;
  pill.classList.toggle('has-errors', !pending && failed > 0);
  pill.textContent = pending
    ? `⬇ ${Math.min(total, done + failed + 1)} / ${total} · ${itemPercent(running)}%${failed ? ` · ${failed} failed` : ''}`
    : `⚠ ${failed} download${failed === 1 ? '' : 's'} failed`;
  // Sidebar quick indicator mirrors the pill.
  const navDl = $('nav-dl');
  navDl.hidden = pill.hidden;
  navDl.classList.toggle('has-errors', !pending && failed > 0);
  navDl.title = `${pill.textContent} — open the catalog`;
  $('nav-dl-count').textContent = String(pending || failed);
  $('nav-dl-label').textContent = pending ? `${itemPercent(running)}%` : 'Failed';

  // Cards: actions follow the queue; counts only when the set of states changes.
  for (const c of catCards.values()) paintCardActs(c);
  paintPreviewBar();
  if (catalogVisible()) paintCatalogArcadeShowcase();
  const sig = items.map((i) => i.uid + ':' + i.status).join(',');
  if (sig !== catQueueSig) {
    catQueueSig = sig;
    if (catalogVisible()) recountCatFiltered();
  }
}

let catqListSig = '';
function paintQueueList() {
  const ul = $('catq-list');
  const items = catQueueState.items;
  const sig = items.map((i) => i.uid + ':' + i.status).join(',');
  if (sig === catqListSig) {
    // Same rows: only refresh the running item's progress text.
    for (const li of ul.children) {
      const it = catQueueByUid.get(li.dataset.uid);
      if (it?.status === 'running') li.querySelector('.catq-st').textContent = it.phase ? dlProgressText(it) : 'Connecting…';
    }
    return;
  }
  catqListSig = sig;
  ul.replaceChildren(...items.map((it) => {
    const li = document.createElement('li');
    li.className = `st-${it.status}`;
    li.dataset.uid = it.uid;
    const name = document.createElement('span');
    name.className = 'catq-name';
    name.textContent = it.entry.title;
    name.title = [it.entry.title, it.entry.artist, it.entry.charter].filter(Boolean).join(' · ');
    const st = document.createElement('span');
    st.className = 'catq-st';
    st.textContent = it.status === 'running' ? (it.phase ? dlProgressText(it) : 'Connecting…')
      : it.status === 'error' ? 'Failed' : QUEUE_STATUS[it.status] || it.status;
    if (it.error) st.title = it.error;
    li.append(name, st);
    if (it.status === 'queued' || it.status === 'running') li.append(smallBtn('Cancel', () => catQueue.cancelItem(it.uid)));
    if (it.status === 'error' || it.status === 'cancelled') {
      li.append(smallBtn('Retry', () => catQueue.enqueue(it.entry), { title: it.error || '' }));
    }
    if (it.status === 'error') {
      const open = linkBtn('Open link ↗', it.entry.url, 'Open the download page in a new tab');
      if (open) li.append(open);
    }
    return li;
  }));
}

// Library changed (import, delete): re-check what is installed.
function catalogLibraryChanged() {
  catMatcher = buildInstalledMatcher(libSongs);
  if (!catalogVisible()) return;
  if ($('cat-status-flt').value) paintCatalog();
  else {
    for (const c of catCards.values()) paintCardActs(c);
    recountCatFiltered();
    paintCatalogArcadeShowcase();
    paintPreviewBar();
  }
}

// ---- catalog: screen ----

async function openCatalog() {
  stopPreview();
  if (openMenu) closeCardMenu();
  if (!el.screenPlayer.hidden) backToSelect(); // pauses; leaving the stage drops YouTube backing (§8)
  showScreen('catalog');
  resetCatPaging();
  catMatcher = buildInstalledMatcher(libSongs);
  paintCatalog();
  if (catView === 'packs') catPacksRepaint();
  paintCatStatus();
  paintQueue();
  loadSearchDictionaries();
  loadCatalogSearchIndex();
  loadCatalogQualityIndex();
  await readCatalogCaches(); // cached lists show at once …
  rebuildCatalog();
  autoRefreshCatalog();      // … then stale ones refresh in the background
}

function closeCatalog() {
  stopPreview();
  if (catSelMode) { catSelMode = false; paintCatBatch(); }
  if ($('catalog-sources-dialog').open) $('catalog-sources-dialog').close();
  showScreen('library');
}

// ---- shell navigation (sidebar / rail / tab bar) ----

function navigate(dest) {
  if (dest === 'settings') { openSettingsPanel(); return; }
  if (dest === 'catalog') { if (!catalogVisible()) openCatalog(); return; }
  // library
  if (!el.screenPlayer.hidden) backToSelect();
  else if (catalogVisible()) closeCatalog();
}

$('btn-catalog').onclick = () => openCatalog();
$('lib-dl-pill').onclick = () => openCatalog();
$('nav-dl').onclick = () => { if (!catalogVisible()) openCatalog(); };
$('cat-back').onclick = closeCatalog;
$('cat-refresh').onclick = () => autoRefreshCatalog(true);

const catRepaint = () => { resetCatPaging(); paintCatalog(); el.screenCatalog.scrollTop = 0; };
let catSearchTimer = null;
$('cat-search').addEventListener('input', () => {
  clearTimeout(catSearchTimer);
  catSearchTimer = setTimeout(catRepaint, 150);
});
$('cat-search').addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  e.stopPropagation();
  if ($('cat-search').value) { $('cat-search').value = ''; catRepaint(); } else $('cat-search').blur();
});
// A new sort starts in its own default direction (registered before the repaint below).
$('cat-sort').addEventListener('input', () => { catPrefs.sortDir = ''; paintSortDir(); });
for (const id of ['cat-source', 'cat-charter', 'cat-lvl-min', 'cat-lvl-max', 'cat-status-flt', 'cat-direct-flt', 'cat-sort', 'cat-group']) {
  $(id).addEventListener('input', catRepaint);
}
$('cat-rating-flt').addEventListener('change', catRepaint);
$('cat-direct-flt').value = catPrefs.direct === 'all' ? 'all' : 'direct';
$('cat-sort').value = CATALOG_SORT_KEYS.includes(catPrefs.sort) ? catPrefs.sort : 'newest';
$('cat-group').value = CATALOG_GROUPS.includes(catPrefs.group) ? catPrefs.group : '';
$('cat-dest').value = CAT_DESTS.includes(catPrefs.dest) ? catPrefs.dest : 'current';
paintSortDir();
for (const [id, key] of [['cat-direct-flt', 'direct'], ['cat-sort', 'sort'], ['cat-dest', 'dest'], ['cat-group', 'group']]) {
  $(id).addEventListener('change', () => { catPrefs[key] = $(id).value; saveCatPrefs(); });
}
$('cat-sort-dir').onclick = () => {
  catPrefs.sortDir = catSortDir() === 'asc' ? 'desc' : 'asc';
  saveCatPrefs();
  paintSortDir();
  catRepaint();
};
$('cat-clear').onclick = () => {
  for (const id of ['cat-search', 'cat-source', 'cat-charter', 'cat-lvl-min', 'cat-lvl-max', 'cat-status-flt', 'cat-rating-flt']) $(id).value = '';
  catPackFilter = null;
  catRepaint();
};
$('cat-pack-clear').onclick = () => setPackFilter(null);
$('cat-pack-dl').onclick = () => {
  const p = catPackFilter && catPacks.get(catPackFilter);
  if (p) downloadCatList(p.entries.filter(catCanDownload), `“${p.label}”`);
};

$('cat-view-songs').onclick = () => setCatView('songs');
$('cat-view-packs').onclick = () => setCatView('packs');
let catpSearchTimer = null;
$('catp-search').addEventListener('input', () => {
  clearTimeout(catpSearchTimer);
  catpSearchTimer = setTimeout(catPacksRepaint, 150);
});
$('catp-search').addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  e.stopPropagation();
  if ($('catp-search').value) { $('catp-search').value = ''; catPacksRepaint(); } else $('catp-search').blur();
});
for (const id of ['catp-kind', 'catp-sort']) $(id).addEventListener('input', catPacksRepaint);
$('catp-clear').onclick = () => {
  $('catp-search').value = '';
  $('catp-kind').value = '';
  catPacksRepaint();
};
// One destination for both views.
$('catp-dest').value = $('cat-dest').value;
$('catp-dest').addEventListener('change', () => {
  $('cat-dest').value = $('catp-dest').value;
  catPrefs.dest = $('cat-dest').value;
  saveCatPrefs();
});
$('cat-dest').addEventListener('change', () => { $('catp-dest').value = $('cat-dest').value; });

$('cat-sel-vis').onclick = () => {
  for (const c of catCards.values()) {
    if (c.cb.hidden) continue;
    catSel.add(c.entry.uid);
    c.cb.checked = true;
    c.li.classList.add('selected');
  }
  paintCatBatch();
};
$('cat-sel-mode').onclick = () => {
  catSelMode = !catSelMode;
  paintCatBatch();
};
$('cat-sel-clear').onclick = () => {
  catSel.clear();
  catSelMode = false;
  for (const c of catCards.values()) { c.cb.checked = false; c.li.classList.remove('selected'); }
  paintCatBatch();
};
$('cat-dl-sel').onclick = () => {
  enqueueCatalog([...catSel].map((uid) => catByUid.get(uid)).filter(Boolean));
  catSel.clear();
  catSelMode = false;
  for (const c of catCards.values()) { c.cb.checked = false; c.li.classList.remove('selected'); }
  paintCatBatch();
};
$('cat-dl-filtered').onclick = () => downloadCatList(catFiltered.filter(catCanDownload));

$('catq-toggle').onclick = () => {
  const ul = $('catq-list');
  ul.hidden = !ul.hidden;
  $('catq-toggle').querySelector('use').setAttribute('href', `icons/sprite.svg#i-chevron-${ul.hidden ? 'right' : 'down'}`);
  $('catq-toggle').setAttribute('aria-expanded', String(!ul.hidden));
  catqListSig = '';
  if (!ul.hidden) paintQueueList();
};
$('catq-cancel-all').onclick = () => catQueue.cancelAll();
$('catq-retry').onclick = () => catQueue.retryFailed();
$('catq-clear').onclick = () => catQueue.clearFinished();
$('catq-min').onclick = () => { catQueueMin = true; paintQueue(); };
$('catq-fab').onclick = () => { catQueueMin = false; paintQueue(); };

window.addEventListener('beforeunload', (e) => {
  if (!catQueueState.active) return;
  e.preventDefault();
  e.returnValue = ''; // downloads in progress would be lost
});

// ---- catalog: sources & community directory ----

const KIND_LABELS = {
  gdrive: 'Drive', 'gdrive-folder': 'Drive', onedrive: 'OneDrive', mega: 'Mega', mediafire: 'MediaFire',
  dropbox: 'Dropbox', blog: 'Blog', sheet: 'Sheet', archive: 'Archive', skin: 'Skin', youtube: 'YouTube',
  niconico: 'Niconico', web: 'Web', uploader: 'Uploader',
};

function openSourcesDialog() {
  paintSourcesList();
  paintDirectory();
  $('cats-add-msg').hidden = true;
  $('cats-gdrive-key').value = '';
  paintGDriveKeyStat();
  $('cats-relay-url').value = '';
  paintRelayStat();
  $('catalog-sources-dialog').showModal();
}

// The site key is never shown, only reported, so the input stays for overrides.
async function paintGDriveKeyStat() {
  await loadCatalogConfig();
  const stat = $('cats-gdrive-stat');
  const custom = String(catPrefs.gdriveApiKey || '').trim();
  const site = String(catRuntimeConfig.gdriveApiKey || '').trim();
  stat.textContent = custom ? 'Using custom key'
    : site ? 'Using site key'
      : 'Not configured — paste a free Google Drive API key to enable in-browser Drive downloads';
  stat.classList.toggle('warn', !custom && !site);
  $('cats-gdrive-clear').disabled = !custom;
}

$('cats-gdrive').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const key = $('cats-gdrive-key').value.trim();
  if (!key) return;
  catPrefs.gdriveApiKey = key;
  saveCatPrefs();
  $('cats-gdrive-key').value = '';
  paintGDriveKeyStat();
});
$('cats-gdrive-clear').onclick = () => {
  catPrefs.gdriveApiKey = '';
  saveCatPrefs();
  $('cats-gdrive-key').value = '';
  paintGDriveKeyStat();
};

async function paintRelayStat() {
  await loadCatalogConfig();
  const stat = $('cats-relay-stat');
  const custom = String(catPrefs.relayUrl || '').trim();
  const site = String(catRuntimeConfig.relayUrl || '').trim();
  stat.textContent = custom ? 'Using custom relay'
    : site ? 'Using site relay'
      : 'Not set — optional, unlocks Jumprocks, MediaFire, Dropbox & archive.org';
  stat.classList.toggle('warn', !custom && !site);
  $('cats-relay-clear').disabled = !custom;
}

function setRelayUrl(url) {
  catPrefs.relayUrl = url;
  saveCatPrefs();
  $('cats-relay-url').value = '';
  paintRelayStat();
  rebuildCatalog(); // relay-only entries flip between downloadable and not
}

$('cats-relay').addEventListener('submit', (ev) => {
  ev.preventDefault();
  const raw = $('cats-relay-url').value.trim();
  if (!raw) return;
  let u;
  try { u = new URL(raw); } catch { u = null; }
  if (!u || !/^https?:$/.test(u.protocol)) {
    $('cats-relay-stat').textContent = 'Enter the Worker URL, e.g. https://dtx-relay.you.workers.dev';
    $('cats-relay-stat').classList.add('warn');
    return;
  }
  setRelayUrl(u.origin + u.pathname.replace(/\/+$/, ''));
});
$('cats-relay-clear').onclick = () => setRelayUrl('');

function showSourcesTab(tab) {
  for (const b of document.querySelectorAll('.cats-tabs [data-tab]')) {
    const on = b.dataset.tab === tab;
    b.classList.toggle('active', on);
    b.setAttribute('aria-selected', String(on));
  }
  $('cats-sources').hidden = tab !== 'sources';
  $('cats-directory').hidden = tab !== 'directory';
}

function sourceStatText(s) {
  const d = catData.get(s.id);
  if (catLoading.has(s.id)) return ['Loading…', false];
  if (d?.error) return [`Failed: ${d.error}`, true];
  if (s.enabled && catCovered(s)) {
    const primary = catSources().find((p) => p.id === s.fallbackFor);
    return [`Covered by ${primary?.name || s.fallbackFor} — Refresh to load it anyway`, false];
  }
  if (d?.missing) return ['Not published yet', false];
  if (d) return [`${d.entries.length.toLocaleString()} song${d.entries.length === 1 ? '' : 's'}${d.fetchedAt ? ` · synced ${fmtAgo(d.fetchedAt)}` : ''}`, false];
  return ['Not loaded yet', false];
}

function paintSourcesList() {
  $('cats-list').replaceChildren(...catSources().map((s) => {
    const li = document.createElement('li');
    li.classList.toggle('off', !s.enabled);
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = s.enabled;
    cb.title = 'Show this source in the catalog';
    cb.onchange = () => {
      catPrefs.enabled[s.id] = cb.checked;
      saveCatPrefs();
      const src = catSources().find((x) => x.id === s.id);
      if (cb.checked && src && !catData.get(src.id)?.fetchedAt) refreshSource(src);
      rebuildCatalog();
      paintSourcesList();
    };
    const info = document.createElement('div');
    info.className = 'cats-info';
    const name = document.createElement('span');
    name.className = 'cats-name';
    name.textContent = s.name || s.id;
    name.title = s.url || s.homepage || s.spreadsheetId || s.item || '';
    const [text, isErr] = sourceStatText(s);
    const stat = document.createElement('span');
    stat.className = `cats-stat${isErr ? ' error' : ''}`;
    stat.textContent = text;
    info.append(name, stat);
    const refresh = smallBtn('Refresh', () => {
      catExplicit.add(s.id);
      refreshSource(catSources().find((x) => x.id === s.id) || s);
    });
    refresh.disabled = catLoading.has(s.id) || !s.enabled;
    li.append(cb, info, refresh);
    if (!s.builtin) {
      li.append(smallBtn('Remove', async () => {
        if (!(await confirmDialog(`Remove the source “${s.name || s.id}”? Songs already downloaded stay in the library.`, {
          title: 'Remove source?', okLabel: 'Remove', danger: true,
        }))) return;
        catPrefs.custom = catPrefs.custom.filter((x) => x.id !== s.id);
        delete catPrefs.enabled[s.id];
        saveCatPrefs();
        catData.delete(s.id);
        deleteCatalogCache(s.id).catch(() => {});
        rebuildCatalog();
        paintSourcesList();
      }, { cls: 'danger' }));
    }
    return li;
  }));
}

function addSourceMsg(text, isError = false) {
  const m = $('cats-add-msg');
  m.hidden = !text;
  m.textContent = text;
  m.classList.toggle('error', isError);
}

$('cats-add').addEventListener('submit', async (ev) => {
  ev.preventDefault();
  const url = $('cats-url').value.trim();
  const overrides = {};
  if ($('cats-name').value.trim()) overrides.name = $('cats-name').value.trim();
  if ($('cats-charter').value.trim()) overrides.defaultCharter = $('cats-charter').value.trim();
  const btn = $('cats-add-btn');
  btn.disabled = true;
  addSourceMsg('Loading…');
  try {
    const src = parseSourceInput(url, overrides);
    const known = new Set(catSources().map((s) => s.id));
    if (known.has(src.id)) throw new Error('This source is already in the list.');
    const r = await fetchCatalogSource(src, { hasRelay: !!(await getRelayUrl()) });
    const store = (id, entries) => {
      const data = { entries, fetchedAt: r.fetchedAt, missing: false };
      catData.set(id, { ...data, error: null });
      putCatalogCache(id, data).catch((err) => console.warn('catalog cache write failed', id, err));
    };
    let note;
    if (r.metaSources) {
      // A meta-index: register each source it lists.
      const fresh = r.metaSources.filter((m) => !known.has(m.id));
      if (!fresh.length) throw new Error('Every source in this index is already in the list.');
      const byId = new Map();
      for (const e of r.entries) (byId.get(e.sourceId) || byId.set(e.sourceId, []).get(e.sourceId)).push(e);
      const failed = new Map((r.errors || []).map((x) => [x.sourceId, x.message]));
      for (const m of fresh) {
        const { builtin, ...def } = m;
        catPrefs.custom.push({ ...def, fromIndex: src.url });
        if (failed.has(m.id)) catData.set(m.id, { entries: [], fetchedAt: 0, missing: false, error: failed.get(m.id) });
        else if (m.enabled !== false) store(m.id, byId.get(m.id) || []);
      }
      note = `Added ${fresh.length} source${fresh.length === 1 ? '' : 's'} from the index (${r.entries.length.toLocaleString()} songs)`
        + (failed.size ? ` · ${failed.size} failed to load` : '') + '.';
    } else {
      if (!r.entries.length) throw new Error(r.missing ? 'Nothing was found at this link.' : 'No songs were found in this source.');
      const { builtin, ...def } = src;
      catPrefs.custom.push(def);
      store(src.id, r.entries);
      note = `Added “${src.name}” — ${r.entries.length.toLocaleString()} songs.`;
    }
    saveCatPrefs();
    for (const id of ['cats-url', 'cats-name', 'cats-charter']) $(id).value = '';
    rebuildCatalog();
    paintSourcesList();
    addSourceMsg(note);
  } catch (err) {
    console.warn('add source failed', err);
    const hint = err instanceof TypeError ? ' (network or CORS error — is the link public?)' : '';
    addSourceMsg(`${err.message}${hint}`, true);
  } finally {
    btn.disabled = false;
  }
});

function paintDirectory() {
  const terms = searchTerms($('catd-search').value);
  const groups = [['featured', 'catd-featured'], ['active', 'catd-active'], ['inactive', 'catd-inactive']];
  for (const [status, id] of groups) {
    const list = COMMUNITY_DIRECTORY.filter((d) => d.status === status && (!terms.length
      || matchTerms(normalizeForSearch([d.name, d.note, d.kind, KIND_LABELS[d.kind]].filter(Boolean).join('\n')), terms)));
    $(id).replaceChildren(...(list.length ? list.map(directoryItem) : [libNote('catd-note', terms.length ? 'No matches.' : 'None.')]));
    if (status === 'inactive' && terms.length && list.length) $('catd-inactive-wrap').open = true;
  }
}

function directoryItem(d) {
  const li = document.createElement('li');
  const info = document.createElement('div');
  info.className = 'catd-info';
  const name = document.createElement('span');
  name.className = 'catd-name';
  name.textContent = d.name;
  info.append(name);
  if (d.note) {
    const note = document.createElement('span');
    note.className = 'catd-note';
    note.textContent = d.note;
    info.append(note);
  }
  const kind = document.createElement('span');
  kind.className = 'catd-kind';
  kind.textContent = KIND_LABELS[d.kind] || d.kind;
  li.append(info, kind);
  const open = linkBtn('Open ↗', d.url, d.url);
  if (open) li.append(open);
  return li;
}

$('cat-sources-btn').onclick = openSourcesDialog;
$('cats-close').onclick = () => $('catalog-sources-dialog').close();
for (const b of document.querySelectorAll('.cats-tabs [data-tab]')) b.onclick = () => showSourcesTab(b.dataset.tab);
let catdTimer = null;
$('catd-search').addEventListener('input', () => {
  clearTimeout(catdTimer);
  catdTimer = setTimeout(paintDirectory, 100);
});

// ---- init ----

navigator.storage?.persist?.().catch(() => {});
// PWA app shell (HTTPS only, so serve.py development stays cache-free).
if ('serviceWorker' in navigator && location.protocol === 'https:') {
  navigator.serviceWorker.register('sw.js').catch(() => {});
}
// initShell also runs initConsoleToggle(): the Studio console docks open by
// default on ≥960px (refreshConsole), and follows later aesthetic switches.
initShell({ onNavigate: navigate });
initControlsFromSettings();
// Arcade menus use the skin's song-select art from the start.
if (settings.aesthetic === 'arcade' && settings.skinId) applySkin();
updateViewButton();
setPlayButton(false);
paintAppearanceControls();
applyLibView();
refreshRangeFills();
renderSongList();
