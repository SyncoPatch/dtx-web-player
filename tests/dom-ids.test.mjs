// Shell ↔ script consistency: every element id js/main.js looks up exists in
// index.html (no null refs at startup), ids are unique, and the Pass 2 shell
// landmarks the CSS contracts style are present.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const HTML = read('index.html');
const MAIN = read('js/main.js');

const htmlIds = [...HTML.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
const ID_SET = new Set(htmlIds);
// Ids main.js creates itself (element.id = '…').
const created = new Set([...MAIN.matchAll(/\.id = '([\w-]+)'/g)].map((m) => m[1]));

test('index.html ids are unique', () => {
  const seen = new Set();
  for (const id of htmlIds) {
    assert.ok(!seen.has(id), `duplicate id #${id}`);
    seen.add(id);
  }
});

test('every $(\'id\') in js/main.js exists in index.html', () => {
  const used = new Set([...MAIN.matchAll(/\$\('([\w-]+)'\)/g)].map((m) => m[1]));
  // Template lookups like $(`stab-${tab}`) resolve to the settings tabs.
  assert.ok(used.size > 100, 'found the lookups');
  const missing = [...used].filter((id) => !ID_SET.has(id) && !created.has(id));
  assert.deepEqual(missing, [], `missing in index.html: ${missing.join(', ')}`);
});

test('the shell landmarks match the CSS contracts', () => {
  assert.match(HTML, /<html lang="en" data-style="modern" data-mode="dark">/);
  for (const sel of [
    'class="app"', 'class="app-nav"', 'class="app-main"', 'class="toast-region"',
    'id="screen-select"', 'id="screen-catalog"', 'id="screen-player"',
    'id="lane-panel" class="modal modal-full settings-sheet"', 'id="mixer-popover" class="mixer-popover"',
    'id="controls" class="transport"', 'id="canvas-wrap" class="stage-frame"',
    'id="cat-yt-dock"', 'id="cat-yt-act"', 'id="preview-bar"', 'id="player-yt-dock"', 'id="cat-queue"', 'id="lib-dl-pill"',
  ]) assert.ok(HTML.includes(sel), `index.html has ${sel}`);
  for (const nav of ['library', 'catalog', 'settings']) {
    assert.ok(HTML.includes(`data-nav="${nav}"`), `nav item ${nav}`);
  }
  for (const tab of ['appearance', 'playback', 'lanes', 'audio', 'library']) {
    assert.ok(ID_SET.has(`stab-${tab}`) && ID_SET.has(`spanel-${tab}`), `settings tab ${tab}`);
  }
  assert.ok(!HTML.includes('css/style.css'), 'legacy stylesheet is no longer loaded');
});

// Markup between two tags with a known start (cheap, no DOM parser).
const NAV = HTML.match(/<nav class="app-nav"[\s\S]*?<\/nav>/)?.[0] || '';
const sectionOf = (id) => {
  const i = HTML.indexOf(`<section id="${id}"`);
  const j = HTML.indexOf('<!-- =================', i + 1);
  return i < 0 ? '' : HTML.slice(i, j < 0 ? undefined : j);
};

test('the app nav has no Stage: only Library and Catalog destinations', () => {
  assert.ok(NAV, 'found .app-nav');
  assert.ok(!/data-nav="stage"/.test(HTML), 'no [data-nav="stage"] anywhere');
  const dests = [...NAV.matchAll(/data-nav="([\w-]+)"/g)].map((m) => m[1]).filter((d) => d !== 'settings');
  assert.deepEqual(dests, ['library', 'catalog']);
  for (const sel of ['class="nav-brand"', 'id="nav-boxes" class="nav-boxes"', 'class="nav-spacer"',
    'id="nav-dl"', 'id="btn-theme-mode"', 'data-nav="settings"']) {
    assert.ok(NAV.includes(sel), `.app-nav has ${sel}`);
  }
  assert.ok(!/setStageAvailable|resumeStage|'stage'/.test(MAIN), 'main.js has no Stage-nav logic');
});

test('library has the three per-aesthetic containers and a filters slot above the body', () => {
  const lib = sectionOf('screen-select');
  for (const id of ['lib-workspace', 'lib-daw-tree', 'lib-arcade-showcase', 'lib-daw-inspector', 'lib-box-hero', 'empty-hint', 'song-list']) {
    assert.ok(lib.includes(`id="${id}"`), `#screen-select has #${id}`);
  }
  assert.ok(lib.includes('class="lib-main-col"'));
  const slot = lib.indexOf('class="screen-filters-slot"');
  const filters = lib.indexOf('id="lib-filters"');
  const body = lib.indexOf('class="screen-body"');
  assert.ok(lib.indexOf('class="screen-header"') < slot && slot < filters && filters < body,
    'header → .screen-filters-slot > #lib-filters → .screen-body');
  assert.ok(body < lib.indexOf('id="lib-workspace"'), '#lib-workspace lives in .screen-body');
});

test('catalog filters sit in .cat-workspace beside (not inside) the scrolling body', () => {
  const cat = sectionOf('screen-catalog');
  const ws = cat.indexOf('class="cat-workspace"');
  const filters = cat.indexOf('id="cat-filters" class="filter-drawer cat-songs-only"');
  const body = cat.indexOf('class="screen-body"');
  assert.ok(cat.indexOf('class="screen-header"') < ws && ws < filters && filters < body);
});

// Direct element children of the first `<div class="${cls}">` (tag-balanced scan, no DOM).
function childrenOf(html, openTag) {
  const start = html.indexOf(openTag);
  assert.ok(start >= 0, `found ${openTag}`);
  const kids = [];
  const re = /<(\/?)([a-z][\w-]*)\b([^>]*?)(\/?)>/gi;
  re.lastIndex = start + openTag.length;
  const VOID = new Set(['input', 'img', 'br', 'hr', 'meta', 'link', 'source', 'use', 'path', 'col', 'wbr']);
  let depth = 0;
  for (let m; (m = re.exec(html));) {
    const [, close, tag, attrs, self] = m;
    const t = tag.toLowerCase();
    if (close) {
      if (depth === 0) break; // closes the parent
      depth--;
      continue;
    }
    if (depth === 0) kids.push(`<${t}${attrs}>`);
    if (!self && !VOID.has(t)) depth++;
  }
  return kids;
}

test('#cat-arcade-showcase is a direct .cat-workspace child between the filters slot and the body', () => {
  const cat = sectionOf('screen-catalog');
  const kids = childrenOf(cat, '<div class="cat-workspace">');
  const slot = kids.findIndex((k) => /class="cat-filters-slot"/.test(k));
  const show = kids.findIndex((k) => /id="cat-arcade-showcase"/.test(k));
  const body = kids.findIndex((k) => /class="screen-body"/.test(k));
  assert.ok(slot >= 0 && show === slot + 1 && body === show + 1,
    `.cat-workspace > [.cat-filters-slot, #cat-arcade-showcase, .screen-body], got ${kids.join(' ')}`);
  assert.match(kids[show], /^<aside id="cat-arcade-showcase" class="cat-arcade-showcase" aria-label="Selected catalog song">$/);
});

test('#arcade-footer sits in .app-main after the screens with the five key hints', () => {
  const main = HTML.slice(HTML.indexOf('<main class="app-main">'), HTML.indexOf('</main>'));
  const foot = main.indexOf('<footer id="arcade-footer" class="arcade-footer" aria-hidden="true">');
  assert.ok(foot > main.lastIndexOf('</section>'), 'after the last screen');
  const hints = main.slice(foot, main.indexOf('</footer>', foot));
  assert.deepEqual([...hints.matchAll(/<kbd>([^<]+)<\/kbd>/g)].map((m) => m[1]), ['↑↓', '←→', 'Enter', '/', 'Esc']);
  assert.equal((hints.match(/class="af-key"/g) || []).length, 5);
});

test('Arcade: the chart loads behind the shutter and starts only once it has opened', () => {
  assert.ok(ID_SET.has('shutter-status'), 'load progress on the song card');
  const open = MAIN.slice(MAIN.indexOf('async function openChart('), MAIN.indexOf('function onPlayerFrame('));
  const order = ['closeStageShutter(', 'player.load(', 'await shutter;', "showScreen('player')", 'await openStageShutter(', 'player.play(']
    .map((s) => open.indexOf(s));
  assert.ok(order.every((n, i) => n > (i ? order[i - 1] : -1)), `in order: ${order}`);
});

test('song-specific options live in the song options, not in the app-wide Settings tabs', () => {
  for (const id of ['stab-song', 'spanel-song', 'song-opts', 'btn-song-options', 'song-options-panel', 'song-options-body']) assert.ok(ID_SET.has(id), `#${id}`);
  assert.match(HTML, /<button id="stab-song"[^>]* hidden>/, 'the tab only shows with a chart open');
  for (const id of ['sync-opts', 'feet-opts']) assert.ok(!ID_SET.has(id), `no #${id} in Settings`);
  const body = (name) => MAIN.match(new RegExp(`^(?:async )?function ${name}\\(.*?^}`, 'ms'))[0];
  assert.doesNotMatch(body('buildPlaybackSection'), /offsetChart|CountIn/);
  // Count-in and offset are steppers like Scroll / Speed; everything else is in one dropdown.
  assert.match(body('buildSongOptions'), /makeStepper\('countIn', t\)[\s\S]*makeStepper\('offsetChart', t\)/);
  assert.equal((MAIN.match(/className = 'song-opts-sec'/g) || []).length, 1);
  // Leaving the stage forgets the open chart, so nothing can edit it from the library.
  assert.match(body('stopStage'), /current = null;\s+currentChartKey = null;/);
  // Saves name their song instead of writing to whichever chart was open last.
  for (const name of ['applySync', 'saveDtxSong', 'saveSongCountIn', 'setChartOffset']) assert.match(body(name), /\bt\b/, `${name} takes its target`);
});

test('#preview-bar sits in .app (it needs --nav-w) and its cover is the play / pause button', () => {
  const bar = HTML.indexOf('<section id="preview-bar"');
  assert.ok(bar > HTML.indexOf('</main>') && bar < HTML.indexOf('<div id="stage-shutter"'), 'between </main> and the shutter');
  assert.match(HTML, /<button id="pvb-cover"/);
  for (const id of ['pvb-levels', 'pvb-act', 'pvb-close']) assert.ok(ID_SET.has(id), `#${id}`);
  assert.ok(!ID_SET.has('pvb-toggle'), 'no separate stop button');
  // The card picks, the bar plays: no second play button on the Modern cards.
  assert.doesNotMatch(read('js/ui/library-views.js'), /'art-play'/);
  assert.doesNotMatch(read('css/screens/library.css'), /\.art-play\b/);
});

test('main.js wires the Arcade catalog monitor and the menu-skin CSS vars', () => {
  assert.match(MAIN, /import \{[^}]*\brenderCatalogArcadeShowcase\b[^}]*\} from '\.\/ui\/library-views\.js'/);
  assert.match(MAIN, /\brenderCatalogArcadeShowcase\(/);
  assert.ok(MAIN.includes("$('cat-arcade-showcase')"), "main.js looks up $('cat-arcade-showcase')");
  assert.match(MAIN, /\bfunction paintCatalogArcadeShowcase\(/);
  assert.match(MAIN, /\bfunction applySkinMenuVars\(/);
  for (const v of ['--skin-menu-bg', '--skin-header-img', '--skin-footer-img', '--skin-status-img', '--skin-preimage']) {
    assert.ok(MAIN.includes(`'${v}'`), `main.js maps ${v}`);
  }
  assert.ok(!/setProperty\([^)]*,\s*''\)/.test(MAIN), 'never sets an empty custom property');
});

test('player has the DAW LCD, console toggle and a stage body docking the mixer', () => {
  const pl = sectionOf('screen-player');
  for (const id of ['daw-lcd', 'lcd-bar', 'lcd-time', 'lcd-bpm', 'lcd-speed', 'lcd-offset', 'lcd-loop',
    'btn-console-toggle', 'btn-zen', 'btn-player-settings', 'np-info', 'np-warn', 'btn-back',
    'player-noaudio-bar', 'player-yt-dock']) {
    assert.ok(pl.includes(`id="${id}"`), `#screen-player has #${id}`);
  }
  assert.equal((pl.match(/class="lcd-seg"/g) || []).length, 6);
  const stage = pl.indexOf('class="player-stage-body"');
  assert.ok(stage >= 0 && stage < pl.indexOf('id="canvas-wrap"') && stage < pl.indexOf('id="mixer-popover"'));
  assert.ok(pl.indexOf('id="mixer-popover"') < pl.indexOf('id="player-yt-dock"'), 'mixer docks inside the stage body');
});

test('tab strip is a binary toggle with a remembered 4-side dock pill', () => {
  const pl = sectionOf('screen-player');
  for (const id of ['tab-ctl-group', 'btn-view', 'btn-tab-pos', 'tab-pos-label']) {
    assert.ok(pl.includes(`id="${id}"`), `#screen-player has #${id}`);
  }
  const kids = childrenOf(pl, '<span id="tab-ctl-group" class="tab-ctl-group">');
  assert.ok(/id="btn-view"/.test(kids[0]) && /id="btn-tab-pos"/.test(kids[1]), '#tab-ctl-group > [#btn-view, #btn-tab-pos]');
  assert.ok(!/\bTAB_CYCLE\b/.test(MAIN), 'no old TAB_CYCLE carousel');
  assert.match(MAIN, /const TAB_DOCKS = \['bottom', 'top', 'right', 'left'\];/);
  for (const fn of ['setTabEnabled', 'setTabDock', 'updateViewButton']) {
    assert.match(MAIN, new RegExp(`\\bfunction ${fn}\\(`), `main.js defines ${fn}()`);
  }
  assert.ok(MAIN.includes("e.code === 'KeyT'"), 'T toggles the tab strip');
  for (const id of ['opt-tab-on', 'opt-tab-dock']) assert.ok(created.has(id), `Settings builds #${id}`);
});

test('main.js wires every library view renderer', () => {
  for (const fn of ['renderSidebarBoxes', 'renderBoxHero', 'renderDawTree', 'renderDawInspector',
    'renderArcadeShowcase', 'renderSongItem', 'setChartMeta']) {
    assert.ok(new RegExp(`\\b${fn}\\(`).test(MAIN), `main.js calls ${fn}()`);
  }
  assert.match(MAIN, /from '\.\/ui\/library-views\.js'/);
});

test('stylesheets load in @layer order', () => {
  const links = [...HTML.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map((m) => m[1]);
  assert.deepEqual(links, [
    'css/tokens.css', 'css/themes/modes.css', 'css/themes/aesthetics.css', 'css/base.css',
    'css/components.css', 'css/screens/library.css', 'css/screens/catalog.css',
    'css/screens/player.css', 'css/screens/settings.css',
  ]);
});

test('screen CSS targets the library section id main.js uses', () => {
  const lib = read('css/screens/library.css');
  assert.ok(!/#screen-library\b/.test(lib), 'library.css must not target #screen-library');
  assert.ok(MAIN.includes("$('screen-select')"));
});

test('sprite icons used by the shell exist', () => {
  const svg = read('icons/sprite.svg');
  const have = new Set([...svg.matchAll(/<symbol\b[^>]*\bid="i-([^"]+)"/g)].map((m) => m[1]));
  const names = new Set([
    ...[...HTML.matchAll(/sprite\.svg#i-([\w-]+)/g)].map((m) => m[1]),
    ...[...MAIN.matchAll(/\bicon\('([\w-]+)'/g)].map((m) => m[1]),
    ...[...MAIN.matchAll(/\bicon: '([\w-]+)'/g)].map((m) => m[1]),
  ]);
  for (const n of names) assert.ok(have.has(n), `sprite is missing #i-${n}`);
});
