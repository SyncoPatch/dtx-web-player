// Library view renderers for the three aesthetics (modern / studio / arcade).
// Pure DOM builders: no app state, no imports from main.js. Everything the
// views need (formatters, callbacks, the song/box records) comes in via args.
//
// Song record shape used here (see js/main.js songCard):
//   { id, title, artist, source: 'dtx'|'guitarpro', size, addedAt,
//     dtxs: [{ path, label?, title?, level?, bpm? }], sync?: { audio?, stems? } }
// Box record: { id, title?, folder?, color?, genre?, parent? }
// counts: { total: Map<boxId, n>, kids: Map<parentId|null, boxId[]> }

import { icon } from './icons.js';
import { normLevel } from '../library.js';

// ---- tiny pure helpers -----------------------------------------------------

const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text != null) n.textContent = text;
  return n;
};

// Arcade split-decimal level: "9.40" → <span.lv-int>9</span><span.lv-dec>.40</span>.
// Anything else ("—", "LV", "12") stays plain textContent.
export function appendSplitLevel(node, levelText) {
  if (!node) return node;
  const s = levelText == null ? '' : String(levelText);
  const m = /^(\d+)(\.\d+)$/.exec(s.trim());
  if (!m) { node.textContent = s; return node; }
  node.replaceChildren(el('span', 'lv-int', m[1]), el('span', 'lv-dec', m[2]));
  return node;
}

const btn = (cls, { label = '', iconName = '', title = '', onClick } = {}) => {
  const b = el('button', cls);
  b.type = 'button';
  if (iconName) b.append(icon(iconName, 'icon icon-sm'));
  if (label) b.append(el('span', 'btn-label', label));
  if (title) { b.title = title; if (!label) b.setAttribute('aria-label', title); }
  if (onClick) b.addEventListener('click', (e) => { e.stopPropagation(); onClick(e, b); });
  return b;
};

const boxTitle = (b) => (b && (b.title || b.folder)) || 'Untitled box';
const basename = (p) => String(p || '').split('/').pop();
const chartName = (d) => d.label || d.title || basename(d.path);
const isGp = (song) => song?.source === 'guitarpro';
const hasRec = (song) => !!song?.sync?.audio;
const hasStems = (song) => !!song?.sync?.stems;
const plural = (n, w, pl = w + 's') => `${n} ${n === 1 ? w : pl}`;

function hashStr(str) {
  let h = 2166136261;
  for (const ch of String(str || '')) {
    h ^= ch.codePointAt(0);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

// Deterministic cover art for songs without artwork: a rich three-stop
// gradient (hue from the title) plus a 1–3 char monogram.
export function artGradientFor(str) {
  const s = String(str || '').trim();
  const h = hashStr(s);
  const hue = h % 360;
  const hue2 = (hue + 40 + ((h >>> 9) % 80)) % 360;
  const hue3 = (hue + 180 + ((h >>> 17) % 60)) % 360;
  const angle = 120 + ((h >>> 5) % 120);
  const gradient =
    `radial-gradient(120% 90% at 18% 12%, hsl(${hue} 85% 62% / .9), transparent 60%), ` +
    `radial-gradient(110% 110% at 100% 100%, hsl(${hue3} 80% 50% / .75), transparent 58%), ` +
    `linear-gradient(${angle}deg, hsl(${hue2} 60% 30%), hsl(${hue} 55% 14%))`;
  const words = s.replace(/[\[\](){}「」『』【】"'“”‘’]/g, ' ').split(/[\s\-_/·:]+/).filter(Boolean);
  let mono;
  if (!words.length) mono = '♪';
  else if (/^[A-Za-z0-9]/.test(words[0])) {
    mono = words.length > 1
      ? words.slice(0, 3).map((w) => [...w][0]).join('')
      : [...words[0]].slice(0, 2).join('');
    mono = mono.toUpperCase();
  } else {
    mono = [...words[0]].slice(0, 2).join(''); // CJK etc.: first glyphs
  }
  return { gradient, monogram: mono, hue };
}

// Arcade difficulty tier from a chart label (falls back on the chart's index).
export function diffTier(label, idx = 0) {
  const s = String(label || '').toLowerCase();
  if (/\b(real|raw)\b/.test(s)) return 'real';
  if (/\b(mas|mst|master)/.test(s)) return 'mas';
  if (/\b(ext|extreme|expert)/.test(s)) return 'ext';
  if (/\b(adv|advanced|regular)/.test(s)) return 'adv';
  if (/\b(bas|bsc|basic|novice)/.test(s)) return 'bsc';
  return ['bsc', 'adv', 'ext', 'mas', 'real'][Math.max(0, Math.min(4, idx | 0))];
}
const TIER_ORDER = ['bsc', 'adv', 'ext', 'mas', 'real'];
const TIER_SHORT = { bsc: 'BSC', adv: 'ADV', ext: 'EXT', mas: 'MAS', real: 'DTX' };
const TIER_LONG = { bsc: 'BASIC', adv: 'ADVANCED', ext: 'EXTREME', mas: 'MASTER', real: 'REAL' };
const levelNum = (l) => (l == null ? -1 : normLevel(l));

// Charts with their tier, sorted easy → hard (stable for equal levels).
export function tieredCharts(song) {
  return (song?.dtxs || []).map((d, i) => ({ d, i, tier: diffTier(chartName(d), i) }));
}
function hardestChart(song) {
  const list = song?.dtxs || [];
  let best = list[0] || null;
  for (const d of list) if (levelNum(d.level) > levelNum(best?.level)) best = d;
  return best;
}

// GITADORA / DTXMania sticky difficulty resolver: returns { d, i, tier } for
// the chart matching preferredTier, else the closest available tier in
// TIER_ORDER (breaking ties toward harder), or the hardest chart if unset.
export function chartForTier(song, preferredTier = null) {
  const charts = tieredCharts(song);
  if (!charts.length) return null;
  if (!preferredTier || !TIER_ORDER.includes(preferredTier)) {
    const top = hardestChart(song);
    const idx = Math.max(0, (song?.dtxs || []).indexOf(top));
    return charts[idx] || charts[0];
  }
  const exact = charts.find((c) => c.tier === preferredTier);
  if (exact) return exact;
  const want = TIER_ORDER.indexOf(preferredTier);
  let best = charts[0];
  let bestDist = Infinity;
  for (const c of charts) {
    const ci = TIER_ORDER.indexOf(c.tier);
    const dist = Math.abs(ci - want);
    if (dist < bestDist || (dist === bestDist && ci > TIER_ORDER.indexOf(best.tier))) {
      best = c;
      bestDist = dist;
    }
  }
  return best;
}

// Updates an existing Arcade wheel row's displayed level & tier accent in place
// when the user switches sticky difficulty tier (keeps scroll & focus intact).
export function updateArcadeRowTier(li, song, preferredTier, fmtLevel) {
  if (!li || !song) return;
  const chosen = chartForTier(song, preferredTier);
  if (!chosen) return;
  const charts = song.dtxs || [];
  li.dataset.tier = chosen.tier;
  const bar = li.querySelector('.arc-row-tier-bar');
  if (bar) bar.dataset.tier = chosen.tier;
  const lb = li.querySelector('.arc-row-lvl');
  if (lb) {
    lb.dataset.tier = chosen.tier;
    lb.replaceChildren();
    const lvl = fmtLevel?.(chosen.d.level) || null;
    appendSplitLevel(lb, lvl || '—');
    lb.title = `${TIER_LONG[chosen.tier]}${charts.length > 1 ? ` · ${plural(charts.length, 'chart')}` : ''}`;
  }
}
function bpmText(song) {
  const bpms = (song?.dtxs || []).map((d) => d.bpm).filter((b) => Number.isFinite(b) && b > 0);
  if (!bpms.length) return '';
  const f = (b) => String(Math.round(b * 100) / 100);
  const lo = Math.min(...bpms), hi = Math.max(...bpms);
  return Math.abs(hi - lo) < 0.005 ? f(lo) : `${f(lo)}–${f(hi)}`;
}

// ---- Jackets ----------------------------------------------------------------
// Real cover art (#PREIMAGE / iTunes coverUrl) when known, else the matte
// studio-disc default with a quiet title monogram in the corner. Every jacket
// box carries data-song-jacket={song.id} so main.js can swap a lazily
// resolved cover in later (see setSongJacket).

export const DEFAULT_JACKET = 'assets/default-jacket.webp';

const jacketUrlOf = (song, jacketUrl) => {
  const u = jacketUrl ?? song?.jacketUrl ?? song?.coverUrl ?? null;
  return typeof u === 'string' && u.trim() ? u : null;
};

function jacketImg(url, isDefault = false) {
  const img = el('img', isDefault ? 'jacket-img is-default' : 'jacket-img');
  img.alt = '';
  img.decoding = 'async';
  if (!isDefault) img.loading = 'lazy';
  img.addEventListener('error', () => {
    if (img.classList.contains('is-default')) { img.hidden = true; return; }
    img.classList.add('is-default');
    img.parentElement?.classList.remove('has-jacket');
    img.src = DEFAULT_JACKET;
  });
  img.src = url;
  return img;
}

// Swap a resolved cover into every jacket box rendered for songId under root.
export function setSongJacket(root, songId, url) {
  if (!root?.querySelectorAll || songId == null || typeof url !== 'string' || !url) return 0;
  const id = String(songId).replace(/["\\]/g, '\\$&');
  let n = 0;
  for (const box of root.querySelectorAll(`[data-song-jacket="${id}"]`)) {
    let img = box.querySelector(':scope > img.jacket-img');
    if (!img) { img = jacketImg(url); box.prepend(img); }
    else { img.hidden = false; img.classList.remove('is-default'); img.src = url; }
    box.classList.add('has-jacket');
    n++;
  }
  return n;
}

// Jacket box: <div.{cls}.art-jacket[data-song-jacket]> img.jacket-img + watermark.
// preimage: the skin's 5_preimage stands in for the default jacket.
function jacketBox(cls, { title = '', songId = null, url = null, preimage = false } = {}) {
  const a = artGradientFor(title);
  const box = el('div', `${cls} art-jacket`);
  box.style.setProperty('--art-hue', String(a.hue));
  if (songId != null) box.dataset.songJacket = String(songId);
  if (url) { box.classList.add('has-jacket'); box.append(jacketImg(url)); }
  else if (!preimage) box.append(jacketImg(DEFAULT_JACKET, true));
  box.append(el('span', 'art-mono art-mono-mark', a.monogram));
  return box;
}

function artTile(song, cls = 'art', { badges = true, jacketUrl = null, jacket = false, preimage = false } = {}) {
  const url = jacketUrlOf(song, jacketUrl);
  let art;
  if (url || jacket) {
    art = jacketBox(cls, { title: song?.title, songId: song?.id, url, preimage });
  } else {
    const a = artGradientFor(song?.title);
    art = el('div', `${cls} art-gen`);
    art.style.setProperty('--art-hue', String(a.hue));
    art.style.setProperty('--art-bg', a.gradient); // library.css: .art-gen
    art.append(el('span', 'art-mono', a.monogram));
  }
  if (badges) {
    const tags = [];
    if (isGp(song)) tags.push('GP');
    if (hasStems(song)) tags.push('STEMS');
    if (tags.length) {
      const wrap = el('span', 'art-badges');
      for (const t of tags) wrap.append(el('span', 'badge', t));
      art.append(wrap);
    }
  }
  return art;
}

function statusBadges(song) {
  const wrap = el('div', 'lv-badges');
  wrap.append(el('span', 'badge', isGp(song) ? 'Guitar Pro' : 'DTX'));
  if (hasRec(song)) wrap.append(el('span', 'badge badge-accent', 'Recording'));
  if (hasStems(song)) wrap.append(el('span', 'badge badge-accent', 'Drum stems'));
  return wrap;
}

function chartChip(song, d, i, { fmtLevel, onOpenChart, cls = 'chart-btn', withIcon = true, short = false }) {
  const name = chartName(d);
  const tier = diffTier(name, i);
  const b = el('button', cls);
  b.type = 'button';
  b.dataset.diff = tier;
  b.title = `Play ${name}`;
  if (withIcon) b.append(icon('play', 'icon icon-sm'));
  b.append(el('span', 'chart-name', short ? TIER_SHORT[tier] : name));
  const lvl = fmtLevel?.(d.level);
  if (lvl) b.append(el('span', 'lvl', lvl));
  b.addEventListener('click', (e) => { e.stopPropagation(); onOpenChart?.(song, d); });
  return b;
}

function menuBtn(onMenu, song) {
  const b = btn('btn btn-ghost btn-icon btn-sm card-menu-btn', { iconName: 'more', title: 'More actions' });
  b.setAttribute('aria-haspopup', 'menu');
  b.setAttribute('aria-expanded', 'false');
  b.addEventListener('click', (e) => { e.stopPropagation(); onMenu?.(b, song); });
  return b;
}

// Roots (boxes without a known parent), sorted by title.
function sortedKids(boxes, counts, parent) {
  const byId = new Map(boxes.map((b) => [b.id, b]));
  let ids = counts?.kids?.get(parent) || [];
  if (parent === null) {
    // Orphans (parent missing) count as roots too.
    ids = boxes.filter((b) => b.parent == null || !byId.has(b.parent)).map((b) => b.id);
  }
  return ids.map((id) => byId.get(id)).filter(Boolean)
    .sort((a, b) => boxTitle(a).localeCompare(boxTitle(b), undefined, { sensitivity: 'base', numeric: true }));
}
function rootTotal(boxes, counts, totalSongs) {
  if (Number.isFinite(totalSongs)) return totalSongs;
  if (counts?.total?.has(null)) return counts.total.get(null);
  return sortedKids(boxes, counts, null).reduce((n, b) => n + (counts?.total?.get(b.id) || 0), 0);
}

// ---- Modern: sidebar boxes + playlist hero --------------------------------

export function renderSidebarBoxes(container, { boxes = [], counts, curBox = null, totalSongs, onSelectBox } = {}) {
  if (!container) return;
  const items = [];
  const mk = (id, label, n, color, iconName) => {
    const b = el('button', 'nav-box');
    b.type = 'button';
    b.dataset.box = id ?? '';
    if (color) b.style.setProperty('--box-color', color);
    if (iconName) b.append(icon(iconName, 'icon icon-sm'));
    else b.append(el('span', 'nav-box-dot'));
    const t = el('span', 'nav-box-title nav-label', label);
    t.title = label;
    b.append(t, el('span', 'nav-box-count', String(n ?? 0)));
    if ((curBox ?? null) === (id ?? null)) b.setAttribute('aria-current', 'true');
    b.addEventListener('click', () => onSelectBox?.(id ?? null));
    const li = el('li', 'nav-box-item');
    li.append(b);
    items.push(li);
  };
  mk(null, 'All Songs', rootTotal(boxes, counts, totalSongs), '', 'library');
  for (const b of sortedKids(boxes, counts, null)) mk(b.id, boxTitle(b), counts?.total?.get(b.id) || 0, b.color);
  let list = container.querySelector(':scope > ul.nav-box-list');
  if (!list) {
    list = el('ul', 'nav-box-list');
    list.setAttribute('role', 'list');
    container.replaceChildren(list);
  }
  let head = container.querySelector(':scope > .nav-boxes-head');
  if (!head) head = el('div', 'nav-boxes-head', 'Boxes');
  if (head.nextElementSibling !== list) container.insertBefore(head, list);
  list.replaceChildren(...items);
}

export function renderBoxHero(container, { box = null, songCount = 0, subCount = 0, onExport, onEdit } = {}) {
  if (!container) return;
  container.hidden = !box;
  if (!box) { container.replaceChildren(); return; }
  const color = box.color || '';
  if (color) container.style.setProperty('--box-color', color);
  else container.style.removeProperty('--box-color');
  const art = el('div', 'hero-art');
  art.append(icon('folder'));
  const text = el('div', 'hero-text');
  text.append(el('span', 'hero-kicker', 'Box'));
  const h = el('h2', 'hero-title', boxTitle(box));
  h.title = boxTitle(box);
  text.append(h);
  const meta = [box.genre, plural(songCount, 'song'), subCount ? plural(subCount, 'box', 'boxes') : '']
    .filter(Boolean).join(' · ');
  text.append(el('span', 'hero-meta', meta));
  if (box.comment) text.append(el('p', 'hero-comment', box.comment));
  const actions = el('div', 'hero-actions');
  if (onExport) actions.append(btn('btn', { label: 'Export', iconName: 'export', title: 'Export this box as a ZIP', onClick: () => onExport(box) }));
  if (onEdit) actions.append(btn('btn btn-ghost', { label: 'Edit', iconName: 'sliders', title: 'Edit box details', onClick: () => onEdit(box) }));
  text.append(actions);
  container.replaceChildren(art, text);
}

// ---- Studio: DAW browser tree + inspector ---------------------------------

const SMART_POOLS = [
  ['', 'All Kinds', 'library'],
  ['dtx', 'DTX Charts', 'music'],
  ['gp', 'Guitar Pro', 'file-text'],
  ['rec', 'Has Recording', 'volume'],
  ['stems', 'Has Drum Stems', 'sliders'],
];

export function renderDawTree(container, {
  boxes = [], counts, curBox = null, activeKind = '', totalSongs, onSelectBox, onSelectKind,
} = {}) {
  if (!container) return;
  const section = (title) => {
    const s = el('section', 'daw-sec');
    s.append(el('h3', 'daw-sec-title', title));
    const ul = el('ul', 'daw-tree');
    ul.setAttribute('role', 'list');
    s.append(ul);
    return [s, ul];
  };
  const row = (label, n, { depth = 0, color = '', iconName = '', current = false, onClick, data = {} }) => {
    const b = el('button', 'daw-node');
    b.type = 'button';
    b.style.setProperty('--depth', String(depth));
    for (const [k, v] of Object.entries(data)) b.dataset[k] = v;
    if (color) b.style.setProperty('--box-color', color);
    b.append(iconName ? icon(iconName, 'icon icon-sm') : el('span', 'daw-swatch'));
    const t = el('span', 'daw-node-title', label);
    t.title = label;
    b.append(t);
    if (n != null) b.append(el('span', 'daw-node-count', String(n)));
    if (current) b.setAttribute('aria-current', 'true');
    b.addEventListener('click', onClick);
    const li = el('li');
    li.append(b);
    return li;
  };

  const [treeSec, tree] = section('Library Tree');
  const cur = curBox ?? null;
  tree.append(row('All Songs', rootTotal(boxes, counts, totalSongs), {
    iconName: 'library', current: cur === null, data: { box: '' }, onClick: () => onSelectBox?.(null),
  }));
  const seen = new Set();
  const walk = (parent, depth) => {
    for (const b of sortedKids(boxes, counts, parent)) {
      if (seen.has(b.id)) continue;
      seen.add(b.id);
      tree.append(row(boxTitle(b), counts?.total?.get(b.id) || 0, {
        depth: depth + 1, color: b.color || '', current: cur === b.id, data: { box: String(b.id) },
        onClick: () => onSelectBox?.(b.id),
      }));
      if (depth < 8) walk(b.id, depth + 1);
    }
  };
  walk(null, 0);

  const [poolSec, pools] = section('Smart Pools');
  for (const [kind, label, ic] of SMART_POOLS) {
    pools.append(row(label, null, {
      iconName: ic, current: (activeKind || '') === kind, data: { kind },
      onClick: () => onSelectKind?.(kind),
    }));
  }
  container.replaceChildren(treeSec, poolSec);
}

export function renderDawInspector(container, {
  song = null, boxPath = '', fmtSize, fmtLevel, songInfoText,
  onPlayChart, onMenu, onImage, onPdf, onExportZip, previewing = false, onPreview,
} = {}) {
  if (!container) return;
  if (!song) {
    const empty = el('div', 'daw-insp-empty');
    empty.append(icon('sliders'), el('p', '', 'Select a song row to inspect charts & audio'));
    container.replaceChildren(empty);
    return;
  }
  const head = el('header', 'daw-insp-head');
  const art = artTile(song, 'art daw-insp-art', { badges: false });
  songPreviewCover(art, song, previewing, onPreview);
  head.append(art);
  const ht = el('div', 'daw-insp-titles');
  const title = el('h3', 'daw-insp-title', song.title || 'Untitled');
  title.title = song.title || '';
  ht.append(title, el('span', 'daw-insp-artist', song.artist || '—'));
  head.append(ht);

  const props = el('dl', 'daw-props');
  const prop = (k, v) => {
    if (!v) return;
    props.append(el('dt', '', k), el('dd', '', v));
  };
  prop('BPM', bpmText(song));
  prop('Box', boxPath);
  prop('Size', song.size ? fmtSize?.(song.size) : '');
  prop('Charts', String(song.dtxs?.length || 0));
  if (song.addedAt) prop('Added', new Date(song.addedAt).toLocaleDateString());
  const info = songInfoText?.(song);
  if (info && !song.artist) prop('Info', info);

  const chartsSec = el('section', 'daw-sec');
  chartsSec.append(el('h3', 'daw-sec-title', 'Charts'));
  const list = el('ul', 'daw-charts');
  for (const { d, i, tier } of tieredCharts(song)) {
    const li = el('li', 'daw-chart');
    li.dataset.diff = tier;
    const play = btn('btn btn-icon btn-sm daw-chart-play', { iconName: 'play', title: `Play ${chartName(d)}`, onClick: () => onPlayChart?.(song, d) });
    const name = el('span', 'daw-chart-name', chartName(d));
    name.title = chartName(d);
    const lvl = fmtLevel?.(d.level);
    const lv = el('span', 'daw-chart-lvl', lvl || '—');
    li.append(play, el('span', 'daw-chart-tier', TIER_SHORT[tier]), name, lv);
    if (onImage) li.append(btn('btn btn-ghost btn-icon btn-sm', { iconName: 'image', title: 'Chart PNG', onClick: () => onImage(song, d) }));
    if (onPdf) li.append(btn('btn btn-ghost btn-icon btn-sm', { iconName: 'file-text', title: 'Chart PDF', onClick: () => onPdf(song, d) }));
    li.addEventListener('dblclick', () => onPlayChart?.(song, d));
    list.append(li);
  }
  chartsSec.append(list);

  const actSec = el('section', 'daw-sec');
  actSec.append(el('h3', 'daw-sec-title', 'Actions'));
  const acts = el('div', 'daw-actions');
  if (onExportZip) acts.append(btn('btn btn-sm', { label: 'Export ZIP', iconName: 'export', onClick: () => onExportZip(song) }));
  const more = btn('btn btn-sm btn-ghost', { label: 'More actions…', iconName: 'more' });
  more.setAttribute('aria-haspopup', 'menu');
  more.addEventListener('click', (e) => { e.stopPropagation(); onMenu?.(more, song); });
  acts.append(more);
  actSec.append(acts);

  const optSec = el('section', 'daw-sec');
  optSec.append(el('h3', 'daw-sec-title', 'Song options'), el('div', 'daw-options'));
  container.replaceChildren(head, statusBadges(song), props, chartsSec, optSec, actSec);
}

// ---- Arcade: shared cabinet monitor parts ---------------------------------

// 0–100 % for a level on the 0.00–9.99 scale (accepts 0–99 integer levels too).
const levelPct = (l) => {
  const n = levelNum(Number(l));
  return n > 0 ? Math.min(100, (n / 10) * 100) : 0;
};
const fmtBpmNum = (b) => String(Math.round(b * 100) / 100);

// Horizontal level meter: .diff-bar > .diff-bar-fill (width = level / 10).
function diffBar(level) {
  const bar = el('span', 'diff-bar');
  bar.setAttribute('aria-hidden', 'true');
  const fill = el('span', 'diff-bar-fill');
  const pct = levelPct(level);
  fill.style.width = `${pct}%`;
  bar.style.setProperty('--diff-pct', String(pct / 100));
  bar.append(fill);
  return bar;
}

// Small status pills: [{ text, kind?, title? }] → .arcade-pills > .arcade-pill.
function pillRow(pills = []) {
  const wrap = el('span', 'arcade-pills');
  for (const p of pills) {
    if (!p.text) continue;
    const pill = el('span', 'arcade-pill', p.text);
    if (p.kind) pill.dataset.kind = p.kind;
    if (p.title) pill.title = p.title;
    wrap.append(pill);
  }
  return wrap;
}

// Vitals pill: <span.arc-vital[data-kind]><small>BPM</small><b>174</b></span>.
function vital(kind, label, value) {
  const b = el('span', `arc-vital is-${kind}`);
  b.dataset.kind = kind;
  b.append(el('small', 'arc-vital-label', label), el('b', 'arc-vital-val', value || '—'));
  return b;
}

// Vitals column: BPM rectangle on top, then a stacked CHARTS · SIZE/LENGTH
// read-out. vitals: [[kind, label, value], …] (the 'bpm' entry leads).
function vitalsCol(vitals) {
  const col = el('div', 'arc-vitals');
  const bpm = vitals.find(([k]) => k === 'bpm');
  if (bpm) col.append(vital(...bpm));
  const rest = vitals.filter(([k]) => k !== 'bpm');
  if (rest.length) {
    const grp = el('div', 'arc-vital-group');
    for (const [k, l, v] of rest) grp.append(vital(k, l, v));
    col.append(grp);
  }
  return col;
}

// 3-column music-select stage (with the wheel as the 3rd column):
//   .arc-side  (BPM · CHARTS/SIZE · 9-lane GRAPH)
//   .arc-main  (.arc-frame: jacket | title plate · .arc-deck · .arc-cta)
function showcaseStage(container, { jacket, vitals, plate, deck, cta, graph, options = null }) {
  const side = el('div', 'arc-side');
  side.append(vitalsCol(vitals), graph);
  const wrap = el('div', 'arc-jacket-wrap');
  wrap.append(jacket);
  const frame = el('div', 'arc-frame');
  frame.append(wrap, plate);
  const main = el('div', 'arc-main');
  if (cta) main.append(frame, deck, cta);
  else main.append(frame, deck);
  if (options) main.append(options); // main.js fills it with the song's own options
  container.replaceChildren(side, main);
}

// 9-lane GRAPH: LC HH LP SD HT BD LT FT CY. Real per-lane counts when the
// chart record carries them ({ lanes: { SD: 120, … } }), else a deterministic
// drum-kit profile scaled by the level (seeded by the chart path / title).
const GRAPH_LANES = ['LC', 'HH', 'LP', 'SD', 'HT', 'BD', 'LT', 'FT', 'CY'];
const GRAPH_LANE_LABELS = ['Left Cymbal', 'Hi-Hat', 'Left Pedal', 'Snare', 'High Tom', 'Bass Drum', 'Low Tom', 'Floor Tom', 'Cymbal / Ride'];
const LANE_PROFILE = { LC: 0.42, HH: 0.9, LP: 0.38, SD: 0.82, HT: 0.36, BD: 0.78, LT: 0.32, FT: 0.4, CY: 0.5 };
function laneHeights({ lanes, level, seed }) {
  const real = lanes && typeof lanes === 'object'
    ? GRAPH_LANES.map((k) => Number(lanes[k] ?? lanes[k.toLowerCase()]) || 0) : null;
  if (real && real.some((n) => n > 0)) {
    const max = Math.max(...real);
    return real.map((n) => n / max);
  }
  const pct = levelPct(level) / 100;
  const h = hashStr(seed);
  return GRAPH_LANES.map((k, i) => {
    const jitter = 0.78 + (((h >>> (i * 3)) & 7) / 7) * 0.44; // 0.78–1.22
    return Math.max(0.06, Math.min(1, LANE_PROFILE[k] * (0.3 + 0.75 * pct) * jitter));
  });
}
function laneGraph({ lanes, level, levelText, notes, seed, tier }) {
  const g = el('div', 'arc-graph');
  g.setAttribute('role', 'img');
  if (tier) g.dataset.tier = tier;
  g.append(el('span', 'arc-graph-head', 'GRAPH'));
  const bars = el('div', 'arc-graph-bars');
  bars.setAttribute('aria-hidden', 'true');
  laneHeights({ lanes, level, seed }).forEach((v, i) => {
    const b = el('span', 'arc-graph-bar');
    b.dataset.lane = GRAPH_LANES[i];
    b.title = GRAPH_LANE_LABELS[i];
    b.style.setProperty('--h', v.toFixed(3));
    bars.append(b);
  });
  const n = Number(notes);
  const foot = el('span', 'arc-graph-foot');
  const stat = (k, v) => {
    const s = el('span', 'arc-graph-stat');
    s.append(el('small', '', k), el('b', '', v));
    foot.append(s);
  };
  stat('LV', levelText || '—');
  if (Number.isFinite(n) && n > 0) stat('TOTAL', String(Math.round(n)));
  g.append(bars, foot);
  g.setAttribute('aria-label', `Lane graph · ${[...foot.children].map((s) => s.textContent.replace(/^([A-Z]+)/, '$1 ')).join(' · ')}`);
  return g;
}

// Hardest at the top: REAL → MASTER → EXTREME → ADVANCED → BASIC, then level.
const TIER_RANK = { real: 5, mas: 4, ext: 3, adv: 2, bsc: 1, lv: 0 };
const hardestFirst = (a, b) => (TIER_RANK[b.tier] - TIER_RANK[a.tier])
  || (levelNum(b.d.level) - levelNum(a.d.level)) || (a.i - b.i);

const fmtDuration = (s) => {
  const n = Number(s);
  if (!Number.isFinite(n) || n <= 0) return '';
  const t = Math.round(n);
  return `${Math.floor(t / 60)}:${String(t % 60).padStart(2, '0')}`;
};

// Wide difficulty pill bar: [TIER NAME] [level meter + chart name] [9.40].
function diffTile(tag, { tier, tierLabel, level, levelText, name, title }) {
  const tile = el(tag, 'arc-tile arcade-diff-tile');
  tile.dataset.tier = tier;
  if (title) tile.title = title;
  const body = el('span', 'arc-tile-body');
  body.append(diffBar(level));
  const norm = String(name || '').trim().toUpperCase();
  const dup = new Set([String(tierLabel || '').toUpperCase(), String(tier || '').toUpperCase(),
    'BSC', 'ADV', 'EXT', 'MAS', 'REAL', 'BASIC', 'ADVANCED', 'EXTREME', 'MASTER']);
  if (norm && !dup.has(norm)) body.append(el('span', 'arc-tile-name', name));
  tile.append(el('span', 'arc-tile-tier', tierLabel), body,
    appendSplitLevel(el('span', 'arc-tile-lvl'), levelText || '—'));
  return tile;
}

// Jacket background: the skin's 5_preimage (via CSS var) over the generated art.
function applyPreimage(node, gradient, hasPreimageSkin) {
  if (!hasPreimageSkin) return;
  node.classList.add('has-preimage');
  node.dataset.preimage = '1';
  node.style.setProperty('--art-bg', `var(--skin-preimage, none) center / cover no-repeat, ${gradient}`);
}

// ---- Arcade: music-select showcase ----------------------------------------

export function renderArcadeShowcase(container, {
  song = null, selectedChartPath = null, activeChart = null, hasPreimageSkin = false, jacketUrl = null,
  fmtSize, fmtLevel, songInfoText,
  onSelectChart, onPlay, onMenu, onImage, onPdf, previewing = false, onPreview, onOptions,
} = {}) {
  if (!container) return;
  delete container.dataset.tier;
  if (!song) {
    const empty = el('div', 'arc-empty');
    empty.append(icon('music'), el('p', 'arc-empty-title', 'NO SONG SELECTED'), el('p', '', 'Pick a song from the wheel — or import charts to fill this box.'));
    container.replaceChildren(empty);
    return;
  }
  const charts = tieredCharts(song);
  const active = (activeChart && charts.find((c) => c.d === activeChart || (activeChart.path != null && c.d.path === activeChart.path)))
    || charts.find((c) => c.d.path === selectedChartPath)
    || charts.find((c) => c.d === hardestChart(song)) || charts[0];

  const cover = jacketUrlOf(song, jacketUrl);
  const jacket = artTile(song, 'art arc-jacket', { badges: false, jacket: true, jacketUrl: cover, preimage: hasPreimageSkin });
  if (!cover) applyPreimage(jacket, artGradientFor(song.title).gradient, hasPreimageSkin);
  songPreviewCover(jacket, song, previewing, onPreview);
  const bpm = bpmText(song);
  const length = fmtDuration(song.duration ?? song.sync?.audio?.duration);
  const vitals = [['bpm', 'BPM', bpm], ['charts', 'CHARTS', String(charts.length)]];
  if (length) vitals.push(['length', 'LENGTH', length]);
  else vitals.push(['size', 'SIZE', song.size ? fmtSize?.(song.size) || '' : '']);

  const plate = el('div', 'arc-plate');
  const t = el('h2', 'arc-title', song.title || 'Untitled');
  t.title = song.title || '';
  const artist = el('p', 'arc-artist', song.artist || songInfoText?.(song) || '—');
  artist.title = artist.textContent;
  plate.append(t, artist);

  const pills = [{ text: isGp(song) ? 'GP' : 'DTX', kind: isGp(song) ? 'gp' : 'dtx' }];
  if (hasRec(song)) pills.push({ text: 'REC', kind: 'rec', title: 'Has a recording' });
  if (hasStems(song)) pills.push({ text: 'STEMS', kind: 'stems', title: 'Has drum stems' });
  plate.append(pillRow(pills));

  const deck = el('div', 'arc-deck arcade-diff-deck');
  deck.setAttribute('role', 'radiogroup');
  deck.setAttribute('aria-label', 'Difficulty');
  for (const c of [...charts].sort(hardestFirst)) {
    const tile = diffTile('button', {
      tier: c.tier, tierLabel: TIER_LONG[c.tier], level: c.d.level,
      levelText: fmtLevel?.(c.d.level), name: chartName(c.d), title: chartName(c.d),
    });
    tile.type = 'button';
    tile.setAttribute('role', 'radio');
    const on = c === active;
    tile.setAttribute('aria-checked', String(on));
    if (on) tile.classList.add('is-active');
    tile.addEventListener('click', () => (on ? onPlay?.(song, c.d) : onSelectChart?.(song, c.d)));
    deck.append(tile);
  }

  const cta = el('div', 'arc-cta');
  const play = el('button', 'arc-play arcade-play-cta');
  play.type = 'button';
  play.append(icon('play'), el('span', 'arc-play-label', 'PLAY'));
  if (active) {
    const sub = `${TIER_LONG[active.tier]} ${fmtLevel?.(active.d.level) || ''}`.trim();
    play.append(el('span', 'arc-play-sep', '·'), el('small', 'arc-play-sub', sub));
    play.dataset.tier = active.tier;
    play.setAttribute('aria-label', `Play · ${sub}`);
  }
  play.disabled = !active;
  play.addEventListener('click', () => active && onPlay?.(song, active.d));
  const tools = el('div', 'arc-tools');
  if (onImage) tools.append(btn('btn btn-sm', { label: 'Chart PNG', iconName: 'image', onClick: () => active && onImage(song, active.d) }));
  if (onPdf) tools.append(btn('btn btn-sm', { label: 'PDF', iconName: 'file-text', onClick: () => active && onPdf(song, active.d) }));
  const more = btn('btn btn-sm btn-icon', { iconName: 'more', title: 'More actions' });
  more.setAttribute('aria-haspopup', 'menu');
  more.addEventListener('click', (e) => { e.stopPropagation(); onMenu?.(more, song); });
  if (onOptions) { // narrow screens; elsewhere the options sit right below
    const opts = btn('btn btn-sm btn-icon arc-opts-btn', { iconName: 'sliders', title: 'Song options', onClick: () => onOptions() });
    opts.dataset.opensSongOptions = '';
    tools.append(opts);
  }
  tools.append(more);
  cta.append(play, tools);

  const graph = laneGraph({
    lanes: active?.d.lanes, level: active?.d.level, levelText: active ? fmtLevel?.(active.d.level) : '',
    notes: active?.d.notes, seed: `${song.id}|${active?.d.path ?? ''}`, tier: active?.tier,
  });
  showcaseStage(container, { jacket, vitals, plate, deck, cta, graph, options: el('section', 'arc-options') });
  if (active) container.dataset.tier = active.tier;
}

// ---- Arcade: catalog online music-select monitor --------------------------

const CAT_LEVELS = [['bsc', 'BSC', 'BASIC'], ['adv', 'ADV', 'ADVANCED'], ['ext', 'EXT', 'EXTREME'],
  ['mas', 'MAS', 'MASTER'], ['real', 'DTX', 'REAL'], ['lv', 'LV', 'LEVEL']];

const YT_ID_RE = /^[\w-]{11}$/;
const clampPct = (v) => Math.max(0, Math.min(100, Number(v) || 0));

// Below the deck: quality breakdown bars + quiet meta rows / YouTube link.
function catInfoPanel(entry, safe) {
  const info = el('div', 'arc-cat-info');
  const q = entry.quality;
  const metrics = [['FIDELITY', q?.fidelity], ['CRAFT', q?.craft], ['SYNC', q?.sync], ['FILES', q?.integrity]]
    .filter(([, v]) => v != null && Number.isFinite(Number(v)));
  if (metrics.length) {
    const grid = el('div', 'arc-q-grid');
    grid.setAttribute('aria-label', 'Quality breakdown');
    for (const [label, v] of metrics) {
      const pct = clampPct(v);
      const row = el('div', 'arc-q-row');
      row.title = `${label} ${Math.round(pct)} / 100`;
      const track = el('span', 'arc-q-track');
      const fill = el('span', 'arc-q-fill');
      fill.style.width = `${pct}%`;
      track.append(fill);
      row.append(el('small', 'arc-q-label', label), track, el('b', 'arc-q-val', String(Math.round(pct))));
      grid.append(row);
    }
    info.append(grid);
  }
  const rows = [];
  const album = entry.album && entry.album !== entry.title && entry.album !== entry.genre ? String(entry.album) : '';
  if (album) rows.push(['ALBUM', album]);
  if (entry.genre) rows.push(['GENRE', String(entry.genre)]);
  const added = Number(entry.addedAt);
  if (Number.isFinite(added) && added > 0) rows.push(['ADDED', new Date(added).toLocaleDateString()]);
  const note = String(entry.comment || '').trim();
  if (note) rows.push(['NOTE', note, 'is-note']);
  const ytRaw = entry.youtube ? String(entry.youtube) : '';
  const ytHref = YT_ID_RE.test(ytRaw) ? `https://www.youtube.com/watch?v=${encodeURIComponent(ytRaw)}` : safe(ytRaw);
  if (rows.length || ytHref) {
    const meta = el('div', 'arc-meta-grid');
    for (const [k, v, cls] of rows) {
      const item = el('div', `arc-meta-item${cls ? ` ${cls}` : ''}`);
      const val = el('span', 'arc-meta-val', v);
      val.title = v;
      item.append(el('small', 'arc-meta-key', k), val);
      meta.append(item);
    }
    if (ytHref) {
      const a = el('a', 'btn btn-sm arc-cat-yt', 'YouTube ↗');
      a.href = ytHref;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.title = 'Watch on YouTube';
      meta.append(a);
    }
    info.append(meta);
  }
  return info.childElementCount ? info : null;
}

// The monitor's one ⬇ DOWNLOAD bar (the jacket already toggles the preview).
function catDownloadCta(entry, { installed, busy, busyText, failed, canDownload, onDownload, safe }) {
  const cta = el('div', 'arc-cta');
  const ext = !entry.direct && !installed && !busy ? safe(entry.url || entry.homepage) : null;
  if (ext) {
    const a = el('a', 'arc-play arcade-cat-download', 'EXTERNAL LINK ↗');
    a.href = ext;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.title = entry.reason || 'Open the download page in a new tab';
    cta.append(a);
    return cta;
  }
  const state = installed ? ' is-installed' : busy ? ' is-busy' : '';
  const b = btn(`arc-play arcade-cat-download${state}`, {
    iconName: installed ? 'check' : 'download',
    label: installed ? 'IN LIBRARY' : busy ? busyText || 'QUEUED' : failed ? 'RETRY DOWNLOAD' : 'DOWNLOAD',
    title: installed ? 'Already in the library' : busy ? 'Downloading' : canDownload ? 'Download into the library' : entry.reason || 'No download link',
    onClick: () => onDownload?.(),
  });
  b.disabled = installed || busy || !canDownload;
  cta.append(b);
  return cta;
}

export function renderCatalogArcadeShowcase(container, {
  entry = null, installed = false, busy = false, busyText = '', failed = false, previewing = false,
  canDownload = false, canPreview, hasPreimageSkin = false, fmtSize, safeUrl,
  selectedTier = null, onSelectTier,
  onPreview, onDownload, onFilterCharter, onFilterPack, onExternalOpen,
} = {}) {
  if (!container) return;
  delete container.dataset.tier;
  const safe = (u) => (u && typeof safeUrl === 'function' ? safeUrl(u) : null);
  if (!entry) {
    const empty = el('div', 'arc-empty arcade-cat-standby');
    empty.append(icon('music'), el('p', 'arc-empty-title', 'SELECT A SONG FROM THE WHEEL'),
      el('p', 'arcade-cat-hint', '↑↓ BROWSE · ENTER PREVIEW'));
    container.replaceChildren(empty);
    return;
  }

  // Jacket: the banner / cover image, else the skin preimage, else the
  // default studio-disc jacket (monogram watermark in the corner).
  const banner = safe(entry.jacketUrl || entry.coverUrl || entry.bannerUrl);
  const jacket = jacketBox('art arc-jacket arcade-cat-jacket', { title: entry.title, url: banner, preimage: hasPreimageSkin });
  if (banner) {
    jacket.classList.add('has-banner');
    const img = jacket.querySelector('.jacket-img');
    img?.classList.add('arcade-cat-banner');
    img?.addEventListener('error', () => jacket.classList.remove('has-banner'));
  } else applyPreimage(jacket, artGradientFor(entry.title).gradient, hasPreimageSkin);
  if (onPreview && canPreview !== false) {
    previewToggle(jacket, onPreview);
    jacket.classList.toggle('is-previewing', previewing);
  }
  const bpmNum = Number(entry.bpm);

  // Nameplate + status pills.
  const plate = el('div', 'arc-plate');
  const t = el('h2', 'arc-title', entry.title || 'Untitled');
  t.title = entry.title || '';
  const artist = el('p', 'arc-artist', entry.artist || '—');
  artist.title = entry.artist || '';
  plate.append(t, artist);

  const status = el('div', 'arcade-cat-status');
  const q = entry.quality;
  if (q?.mode === 'stem') {
    const s = el('span', 'cat-rating q-stem', '🎛 Stem chart');
    s.title = `Keysound / stem chart (not star-graded) · Craft ${q.craft} · Files ${q.integrity}`;
    status.append(s);
  } else if (q?.mode === 'full-mix' && Number.isFinite(q.stars)) {
    const tier = q.stars >= 4.5 ? 'q-gold' : q.stars >= 4.0 ? 'q-good' : q.stars >= 3.5 ? 'q-mid' : 'q-low';
    const s = el('span', `cat-rating ${tier}`, `★ ${q.stars.toFixed(1)}`);
    const lv = Number.isFinite(q.chartLevel) ? ` (Lv ${q.chartLevel.toFixed(2)})` : '';
    s.title = `Hardest chart${lv} · Fidelity ${q.fidelity} · Craft ${q.craft} · Sync ${q.sync} · Files ${q.integrity}`;
    status.append(s);
  }
  if (entry.charter) {
    const c = btn('cat-charter arcade-pill-btn', { label: String(entry.charter), title: `Show only songs by ${entry.charter}`,
      onClick: () => onFilterCharter?.(entry.charter) });
    status.append(c);
  }
  if (entry.pack) {
    const pk = typeof entry.pack === 'object' ? entry.pack : { id: entry.pack, label: entry.pack };
    const label = `📦 ${pk.label || pk.id}${pk.totalCount ? ` · ${pk.totalCount}` : ''}`;
    status.append(btn('cat-pack arcade-pill-btn', { label, title: `Show the songs of ${pk.label || pk.id}`,
      onClick: () => onFilterPack?.(pk.id ?? pk.label) }));
  }
  if (entry.noAudio || q?.mode === 'static') {
    const na = el('span', 'cat-noaudio', '🔇 Chart only');
    na.title = 'Chart only (no audio included) — supply audio or use YouTube backing';
    status.append(na);
  }
  const pills = [];
  if (entry.size) pills.push({ text: fmtSize?.(entry.size) || '', kind: 'size' });
  if (entry.genre) pills.push({ text: String(entry.genre), kind: 'genre' });
  if (installed) pills.push({ text: 'IN LIBRARY', kind: 'installed' });
  const pillWrap = pillRow(pills);
  if (pillWrap.childElementCount) status.append(pillWrap);
  if (status.childElementCount) plate.append(status);

  // Difficulty deck: vertical stack of wide pill bars, hardest on top.
  const deck = el('div', 'arc-deck arcade-diff-deck');
  deck.setAttribute('role', 'radiogroup');
  deck.setAttribute('aria-label', 'Difficulties');
  let top = null;
  const tiles = new Map();
  for (const [k, , long] of CAT_LEVELS) {
    const raw = entry.levels?.[k];
    if (raw == null || raw === '') continue;
    const n = levelNum(Number(raw));
    const lv = Number.isFinite(n) ? n.toFixed(2) : '';
    const info = { k, n, raw, lv };
    tiles.set(k, { info, tile: diffTile('button', { tier: k, tierLabel: long, level: raw, levelText: lv, title: `${long} ${lv}`.trim() }) });
    if (k !== 'lv' && Number.isFinite(n) && (!top || top.k === 'lv' || n >= top.n)) top = info;
    else if (!top && Number.isFinite(n)) top = info;
  }
  const active = (selectedTier != null && tiles.has(selectedTier) ? tiles.get(selectedTier).info : null) || top;
  for (const [k] of [...CAT_LEVELS].sort((a, b) => TIER_RANK[b[0]] - TIER_RANK[a[0]])) {
    const t = tiles.get(k);
    if (!t) continue;
    const { tile } = t;
    const on = active?.k === k;
    tile.type = 'button';
    tile.setAttribute('role', 'radio');
    tile.setAttribute('aria-checked', String(on));
    if (on) tile.classList.add('is-active');
    tile.addEventListener('click', (ev) => { ev.stopPropagation(); onSelectTier?.(k); });
    deck.append(tile);
  }
  if (!deck.childElementCount) {
    deck.classList.add('is-empty');
    deck.append(el('span', 'arcade-diff-none', 'NO LEVEL DATA'));
  }

  const vitals = [['bpm', 'BPM', Number.isFinite(bpmNum) && bpmNum > 0 ? fmtBpmNum(bpmNum) : ''],
    ['charts', 'CHARTS', tiles.size ? String(tiles.size) : '']];
  const length = fmtDuration(entry.duration);
  if (length) vitals.push(['length', 'LENGTH', length]);
  else vitals.push(['size', 'SIZE', entry.size ? fmtSize?.(entry.size) || '' : '']);

  const graph = laneGraph({
    lanes: entry.lanes, level: active?.raw, levelText: active?.lv, notes: entry.notes,
    seed: `${entry.id ?? ''}|${entry.title ?? ''}|${active?.k ?? ''}`, tier: active?.k,
  });
  const cta = document.createDocumentFragment();
  cta.append(catDownloadCta(entry, { installed, busy, busyText, failed, canDownload, onDownload, safe }));
  const info = catInfoPanel(entry, safe);
  if (info) cta.append(info);
  showcaseStage(container, { jacket, vitals, plate, deck, cta, graph });
  if (active) container.dataset.tier = active.k;
}

// ---- Song rows/cards -------------------------------------------------------

// Animated 3-bar equalizer over the jacket, revealed by `.is-previewing`.
function previewEqOverlay() {
  const fx = el('span', 'art-preview-fx');
  fx.setAttribute('aria-hidden', 'true');
  const eq = el('span', 'art-eq');
  eq.append(el('i'), el('i'), el('i'));
  fx.append(icon('play', 'icon art-fx-play'), eq);
  return fx;
}

// Makes a cover art box play / stop the preview on click, Enter or Space,
// without triggering whatever the surrounding row or card does.
function previewToggle(node, toggle, title = 'Play / stop preview') {
  node.classList.add('preview-cover');
  node.setAttribute('role', 'button');
  node.tabIndex = 0;
  node.title = title;
  node.setAttribute('aria-label', node.title);
  node.append(previewEqOverlay());
  node.addEventListener('click', (e) => {
    if (e.target.closest('button, a')) return;
    e.stopPropagation();
    toggle();
  });
  node.addEventListener('dblclick', (e) => e.stopPropagation());
  node.addEventListener('keydown', (e) => {
    if (e.target !== node || (e.key !== 'Enter' && e.key !== ' ')) return;
    e.preventDefault();
    e.stopPropagation();
    toggle();
  });
}

// A cover outside the song list: main.js repaints it by data-preview-for.
function songPreviewCover(node, song, previewing, onPreview) {
  if (!onPreview) return;
  previewToggle(node, () => onPreview(song));
  node.dataset.previewFor = song.id;
  node.classList.toggle('is-previewing', !!previewing);
}

export function renderSongItem(song, aesthetic = 'modern', {
  pathChip = false, boxPathText = '', matchHint = null, selected = false, previewing = false,
  preferredTier = null, fmtSize, fmtLevel, songInfoText, onOpenChart, onSelectSong, onPreviewSong = null,
  onMenu, onOpenBox, selectedChart = null, onPlaySelected = null, onPickChart = null, jacketUrl = null,
} = {}) {
  const li = el('li');
  li.dataset.songId = song.id;
  const info = songInfoText?.(song) || '';
  const pathBtn = () => {
    const chip = el('button', 'path-chip', boxPathText);
    chip.type = 'button';
    chip.title = 'Open this box';
    chip.addEventListener('click', (e) => { e.stopPropagation(); onOpenBox?.(song); });
    return chip;
  };
  const hintEl = () => {
    if (matchHint instanceof Node) return matchHint; // e.g. main.js matchHintBadge()
    const h = el('span', 'cat-match-hint', typeof matchHint === 'string' ? matchHint : matchHint?.text || '');
    h.title = h.textContent;
    return h;
  };

  if (aesthetic === 'studio') {
    li.className = 'daw-row' + (selected ? ' is-selected' : '');
    li.tabIndex = 0;
    li.setAttribute('aria-selected', String(!!selected));
    const c1 = el('div', 'daw-col-title');
    const t = el('span', 'song-title', song.title);
    t.title = song.title;
    const kind = el('span', 'daw-kind', isGp(song) ? 'GP' : 'DTX');
    kind.dataset.kind = isGp(song) ? 'gp' : 'dtx';
    const line = el('div', 'daw-title-line');
    line.append(kind, t);
    c1.append(line, el('span', 'song-info', song.artist || '—'));
    if (pathChip && boxPathText) c1.append(pathBtn());
    if (matchHint) c1.append(hintEl());
    const c2 = el('span', 'daw-col-bpm', bpmText(song) || '—');
    const c3 = el('div', 'daw-col-charts charts');
    tieredCharts(song).forEach(({ d, i }) => c3.append(chartChip(song, d, i, { fmtLevel, onOpenChart, cls: 'chart-btn daw-chip', withIcon: false, short: true })));
    const c4 = el('span', 'daw-col-meta');
    c4.append(el('span', hasRec(song) ? 'daw-flag on' : 'daw-flag', 'REC'),
      el('span', hasStems(song) ? 'daw-flag on' : 'daw-flag', 'STM'),
      el('span', 'daw-size', song.size ? fmtSize?.(song.size) || '' : ''));
    li.append(c1, c2, c3, c4, menuBtn(onMenu, song));
    li.addEventListener('click', () => onSelectSong?.(song));
    li.addEventListener('dblclick', () => { const d = hardestChart(song); if (d) onOpenChart?.(song, d); });
    li.addEventListener('keydown', (e) => {
      if (e.target !== li) return;
      if (e.key === 'Enter') { const d = hardestChart(song); if (d) onOpenChart?.(song, d); }
      else if (e.key === ' ') { e.preventDefault(); onSelectSong?.(song); }
    });
    return li;
  }

  if (aesthetic === 'arcade') {
    const charts = tieredCharts(song);
    const chosen = chartForTier(song, preferredTier);
    const top = chosen?.d || hardestChart(song);
    const topTier = chosen?.tier || (top ? diffTier(chartName(top), song.dtxs.indexOf(top)) : 'bsc');
    li.className = 'arcade-row' + (selected ? ' is-selected' : '') + (previewing ? ' is-previewing' : '');
    li.dataset.tier = topTier;
    li.tabIndex = 0;
    li.setAttribute('aria-selected', String(!!selected));
    const thumb = artTile(song, 'art arc-row-thumb', { badges: false, jacket: true, jacketUrl });
    if (onPreviewSong) previewToggle(thumb, () => { onSelectSong?.(song); onPreviewSong(song, { toggle: true }); });
    // Right-edge tier bar: tinted by the hardest tier, banded by the tier set.
    const tierBar = el('span', 'arc-row-tier-bar');
    tierBar.setAttribute('aria-hidden', 'true');
    tierBar.dataset.tier = topTier;
    const tierSet = ['bsc', 'adv', 'ext', 'mas', 'real'].filter((x) => charts.some((c) => c.tier === x));
    if (tierSet.length > 1) {
      tierBar.style.setProperty('--tier-bands',
        `linear-gradient(to bottom, ${tierSet.map((x) => `var(--arc-tier-${x})`).join(', ')})`);
    }
    const main = el('div', 'arc-row-main');
    const t = el('span', 'song-title', song.title);
    t.title = song.title;
    main.append(t, el('span', 'song-info', song.artist || '—'));
    if (pathChip && boxPathText) main.append(pathBtn());
    if (matchHint) main.append(hintEl());
    const side = el('div', 'arc-row-side');
    const bpm = bpmText(song);
    if (bpm) side.append(el('span', 'arc-row-bpm', `BPM ${bpm}`));
    const lvl = top ? fmtLevel?.(top.level) : null;
    const lb = appendSplitLevel(el('span', 'arc-row-lvl'), lvl || '—');
    lb.dataset.tier = topTier;
    lb.title = `${TIER_LONG[topTier]}${charts.length > 1 ? ` · ${plural(charts.length, 'chart')}` : ''}`;
    side.append(lb);
    li.append(thumb, main, side, menuBtn(onMenu, song), tierBar);
    // Launch the difficulty picked on the showcase (resolved at click time via
    // onPlaySelected, else the selectedChart given at render), else the hardest.
    const launch = () => {
      if (onPlaySelected) { onPlaySelected(song); return; }
      const d = (selectedChart && song.dtxs?.find((x) => x === selectedChart || x.path === selectedChart.path)) || top;
      if (d) onOpenChart?.(song, d);
    };
    li.addEventListener('click', (ev) => {
      if (ev.target.closest('button, a, input, label, select, textarea')) return;
      if (li.classList.contains('is-selected')) launch();
      else { onSelectSong?.(song); onPreviewSong?.(song, { toggle: false }); }
    });
    li.addEventListener('dblclick', launch);
    li.addEventListener('keydown', (e) => {
      if (e.target !== li) return;
      if (e.key === 'Enter') launch();
      else if (e.key === ' ') { e.preventDefault(); onSelectSong?.(song); }
    });
    return li;
  }

  // modern
  li.className = 'song-card' + (selected ? ' is-selected' : '') + (previewing ? ' is-previewing' : '');
  // The card picks, the now-previewing bar plays: the first click selects and
  // previews, the cover plays / pauses, a level pill picks that difficulty. A click
  // on a selected card is the shortcut into the player, at the picked difficulty.
  li.addEventListener('click', (ev) => {
    if (ev.target.closest('button, a, input, label, select, textarea')) return;
    if (window.getSelection?.().toString()) return;
    if (li.classList.contains('is-selected') && song.dtxs?.length) onPlaySelected?.(song);
    else { onSelectSong?.(song); onPreviewSong?.(song, { toggle: false }); }
  });
  const art = artTile(song, 'art', { jacketUrl, jacket: true });
  if (onPreviewSong) previewToggle(art, () => { onSelectSong?.(song); onPreviewSong(song, { toggle: true }); }, 'Play / pause preview');
  const head = el('div', 'song-head');
  const title = el('span', 'song-title', song.title);
  title.title = song.title;
  head.append(title, menuBtn(onMenu, song));
  li.append(art, head);
  if (pathChip && boxPathText) li.append(pathBtn());
  if (matchHint) li.append(hintEl());
  const infoEl = el('div', 'song-info', info);
  infoEl.title = info;
  infoEl.hidden = !info;
  infoEl.dataset.songId = song.id;
  const meta = el('div', 'song-meta');
  const kind = isGp(song) ? (hasRec(song) ? 'Guitar Pro + recording · ' : 'Guitar Pro · ') : '';
  meta.textContent = `${kind}${plural(song.dtxs?.length || 0, 'chart')}${song.size ? ` · ${fmtSize?.(song.size) || ''}` : ''}`;
  const charts = el('div', 'charts modern-levels');
  for (const { d, tier } of tieredCharts(song)) {
    const name = chartName(d);
    const lvl = fmtLevel?.(d.level) || '';
    const chip = el('button', 'modern-lv-chip');
    chip.type = 'button';
    chip.dataset.diff = tier;
    chip.dataset.path = d.path;
    chip.setAttribute('aria-pressed', 'false'); // main.js marks the picked one
    const label = `Select ${name}${lvl ? ` ${lvl}` : ''}`;
    chip.title = label;
    chip.setAttribute('aria-label', label);
    const dot = el('span', 'modern-lv-dot');
    dot.setAttribute('aria-hidden', 'true');
    chip.append(dot, el('span', 'modern-lv-val', lvl || TIER_SHORT[tier]));
    // The picked one again: into the player, like a click on a selected card.
    chip.addEventListener('click', (e) => {
      e.stopPropagation();
      if (chip.getAttribute('aria-pressed') === 'true') onPlaySelected?.(song);
      else onPickChart?.(song, d);
    });
    charts.append(chip);
  }
  li.append(infoEl, meta, charts);
  return li;
}
