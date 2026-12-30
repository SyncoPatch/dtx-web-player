import { test } from 'node:test';
import assert from 'node:assert/strict';
import { defaultCanvasTheme } from '../js/player.js';
import {
  AESTHETICS, MODES, DEFAULT_AESTHETIC, DEFAULT_MODE, META_THEME_COLORS,
  canvasThemeFor, normalizeTheme, applyAppTheme,
} from '../js/ui/theme.js';
import { layoutChart, drawChartView } from '../js/chartview.js';
import { parseDTX } from '../js/dtx.js';

const COMBOS = AESTHETICS.flatMap((a) => MODES.map((m) => [a, m]));
const HEX = /^#[0-9a-f]{6}$/i;

test('defaultCanvasTheme is a complete, fresh dark baseline', () => {
  const a = defaultCanvasTheme();
  const b = defaultCanvasTheme();
  assert.notEqual(a, b, 'returns a new object each call');
  assert.deepEqual(a, b);
  assert.equal(a.stageStyle, 'clean');
  assert.equal(a.noteOutline, null);
  assert.equal(a.tabBg, null);
  for (const [k, v] of Object.entries(a)) assert.notEqual(v, undefined, `default ${k} is undefined`);
});

test('constants', () => {
  assert.deepEqual(AESTHETICS, ['modern', 'studio', 'arcade']);
  assert.deepEqual(MODES, ['dark', 'light']);
  assert.equal(DEFAULT_AESTHETIC, 'modern');
  assert.equal(DEFAULT_MODE, 'dark');
  assert.equal(COMBOS.length, 6);
  for (const [a, m] of COMBOS) assert.match(META_THEME_COLORS[`${a}:${m}`], HEX, `${a}:${m}`);
  assert.equal(Object.keys(META_THEME_COLORS).length, 6);
});

for (const [aesthetic, mode] of COMBOS) {
  test(`canvasThemeFor(${aesthetic}, ${mode}) matches the defaultCanvasTheme contract`, () => {
    const base = defaultCanvasTheme();
    const th = canvasThemeFor(aesthetic, mode);
    assert.deepEqual(Object.keys(th).sort(), Object.keys(base).sort(), 'same key set as defaultCanvasTheme');
    for (const [k, v] of Object.entries(th)) {
      assert.notEqual(v, undefined, `${k} is undefined`);
      assert.ok(['string', 'number', 'boolean'].includes(typeof v) || v === null, `${k} has a bad type`);
      // null base values are nullable strings; otherwise the type must match the default.
      if (v !== null) assert.equal(typeof v, base[k] === null ? 'string' : typeof base[k], `${k} type`);
    }
    assert.equal(th.stageStyle, aesthetic === 'arcade' ? 'gitadora' : 'clean');
    assert.equal(th.ambientArt, aesthetic === 'modern', 'ambient cover-art flanks only in Modern');
    assert.ok(th.laneFillAlpha > 0 && th.laneFillAlpha <= 1);
    // The merge Player.setTheme performs must not drop or invent keys.
    assert.deepEqual(Object.keys({ ...base, ...th }).sort(), Object.keys(base).sort());
    if (mode === 'light') {
      assert.ok(th.tabBg, 'light sets a sheet-paper tabBg');
      assert.ok(th.noteOutline, 'light sets noteOutline');
      assert.ok(th.labelColor, 'light sets labelColor');
      assert.match(th.tabStem, /^(#000000|rgb\(\d+,\d+,\d+\))$/, 'light tabStem is solid ink');
      assert.notEqual(th.tabStem, base.tabStem);
    } else {
      assert.equal(th.noteOutline, null);
    }
  });
}

for (const aesthetic of AESTHETICS) {
  test(`${aesthetic}:dark lanes are a pure pitch-black well`, () => {
    const th = canvasThemeFor(aesthetic, 'dark');
    assert.equal(th.laneWellBg, '#000000');
    assert.equal(th.laneFill, '#000000');
    assert.equal(th.laneAltFill, null);
  });
}

test('arcade:dark is Konasute / NEX+AGE: black lanes, steel rails, cyan laser, gold HUD', () => {
  const dark = canvasThemeFor('arcade', 'dark');
  assert.equal(dark.stageStyle, 'gitadora');
  assert.equal(dark.laneWellBg, '#000000');
  assert.equal(dark.laneFill, '#000000');
  assert.equal(dark.laneFillAlpha, 1.0);
  assert.equal(dark.laneAltFill, null);
  assert.equal(dark.bg, '#0a0c12');
  assert.equal(dark.bgBottom, '#121620');
  assert.equal(dark.laneBorder, 'rgba(180,196,216,0.12)');
  assert.equal(dark.railColor, '#b8c4d6');
  assert.equal(dark.railBg, '#1b202b');
  assert.equal(dark.beatLine, 'rgba(255,255,255,0.10)');
  assert.equal(dark.barLine, 'rgba(255,255,255,0.32)');
  assert.equal(dark.measureText, 'rgba(190,204,222,0.58)');
  assert.equal(dark.hitLineCore, '#38e8ff');
  assert.equal(dark.hitLineGlow, 'rgba(56,232,255,0.26)');
  assert.equal(dark.hudBg, 'rgba(12,15,22,0.84)');
  assert.equal(dark.hudBorder, 'rgba(168,182,202,0.34)');
  assert.equal(dark.hudLabel, 'rgba(176,190,210,0.72)');
  assert.equal(dark.hudValue, '#f4f7fc');
  assert.equal(dark.hudAccent, '#f0c929');
  assert.equal(dark.tabPlayhead, '#f0c929');
  assert.equal(dark.tabDivider, 'rgba(168,182,202,0.24)');
  assert.equal(dark.loopEdgeOn, 'rgba(240,201,41,0.80)');
  assert.equal(dark.loopFillOn, 'rgba(240,201,41,0.12)');
  assert.equal(dark.countInAccent, '#d8e820');
  assert.equal(META_THEME_COLORS['arcade:dark'], '#0a0c12');
});

test('arcade:light is refined GALAXY WAVE: ink on pearl, amber hit line, indigo rails + HUD', () => {
  const light = canvasThemeFor('arcade', 'light');
  assert.equal(light.stageStyle, 'gitadora');
  assert.equal(light.bg, '#f4f6fc');
  assert.equal(light.bgBottom, '#eaedf9');
  assert.equal(light.laneWellBg, '#ffffff');
  assert.equal(light.noteOutline, '#141828');
  assert.equal(light.labelColor, '#141828');
  assert.equal(light.tabBg, '#ffffff');
  assert.equal(light.hitLineCore, '#e07b24');
  assert.equal(light.tabPlayhead, '#e07b24');
  assert.equal(light.railColor, '#3b4998');
  assert.equal(light.hudAccent, '#2e3a8c');
  assert.equal(light.hudBorder, 'rgba(52,66,134,0.28)');
  assert.equal(light.hudBg, 'rgba(255,255,255,0.88)');
  assert.equal(light.hudValue, '#141828');
  assert.equal(light.hudLabel, '#475569');
  assert.equal(META_THEME_COLORS['arcade:light'], '#f4f6fc');
});

test('modern:dark is Apple Music / Hi-Fi charcoal with a crimson-coral accent', () => {
  const dark = canvasThemeFor('modern', 'dark');
  assert.equal(dark.ambientArt, true);
  assert.equal(dark.bg, '#0f0f12');
  assert.equal(dark.bgBottom, '#0a0a0d');
  assert.equal(dark.laneWellBg, '#000000');
  assert.equal(dark.laneFillAlpha, 1.0);
  assert.equal(dark.laneBorder, 'rgba(255,255,255,0.08)');
  assert.equal(dark.railColor, 'rgba(255,255,255,0.14)');
  assert.equal(dark.railBg, '#141419');
  assert.equal(dark.hitLineCore, '#fa4d5c');
  assert.equal(dark.hitLineGlow, 'rgba(250,77,92,0.22)');
  assert.equal(dark.tabPlayhead, '#fa4d5c');
  assert.equal(dark.hudAccent, '#fa4d5c');
  assert.equal(dark.hudBorder, 'rgba(255,255,255,0.12)');
  assert.equal(dark.loopEdgeOn, 'rgba(250,77,92,0.65)');
  assert.equal(dark.loopFillOn, 'rgba(250,77,92,0.12)');
  assert.equal(META_THEME_COLORS['modern:dark'], '#0f0f12');
});

test('modern:light is warm pearl paper with a deep crimson accent', () => {
  const light = canvasThemeFor('modern', 'light');
  assert.equal(light.ambientArt, true);
  assert.equal(light.bg, '#f8f7f5');
  assert.equal(light.tabBg, '#ffffff');
  assert.equal(light.laneWellBg, '#ffffff');
  assert.equal(light.labelColor, 'rgb(20,20,24)');
  assert.equal(light.railColor, 'rgba(20,20,24,0.16)');
  assert.equal(light.railBg, '#f1efec');
  assert.equal(light.hitLineCore, '#d92b4b');
  assert.equal(light.hitLineGlow, 'rgba(217,43,75,0.18)');
  assert.equal(light.tabPlayhead, '#d92b4b');
  assert.equal(light.hudAccent, '#d92b4b');
  assert.equal(light.hudBorder, 'rgba(20,20,24,0.14)');
  assert.equal(light.loopEdgeOn, 'rgba(217,43,75,0.60)');
  assert.equal(light.loopFillOn, 'rgba(217,43,75,0.10)');
  assert.equal(META_THEME_COLORS['modern:light'], '#f8f7f5');
});

test('studio and arcade palettes are unchanged by the modern update', () => {
  for (const m of MODES) {
    assert.equal(canvasThemeFor('studio', m).ambientArt, false);
    assert.equal(canvasThemeFor('arcade', m).ambientArt, false);
  }
  assert.equal(META_THEME_COLORS['studio:dark'], '#0c0e12');
  assert.equal(META_THEME_COLORS['studio:light'], '#eeede7');
  assert.equal(canvasThemeFor('studio', 'dark').hitLineCore, '#f59e0b');
  assert.equal(canvasThemeFor('studio', 'light').hitLineCore, '#c2410c');
});

test('canvasThemeFor returns independent objects and normalizes bad input', () => {
  const a = canvasThemeFor('modern', 'dark');
  a.bg = 'tampered';
  assert.notEqual(canvasThemeFor('modern', 'dark').bg, 'tampered');
  assert.deepEqual(canvasThemeFor('nope', 'sepia'), canvasThemeFor(DEFAULT_AESTHETIC, DEFAULT_MODE));
  assert.deepEqual(canvasThemeFor(), canvasThemeFor('modern', 'dark'));
  assert.deepEqual(normalizeTheme('studio', 'x'), { aesthetic: 'studio', mode: 'dark' });
});

test('applyAppTheme pushes the palette to the player without a DOM', () => {
  assert.equal(typeof document, 'undefined');
  const calls = [];
  const player = { setTheme: (p) => calls.push(p) };
  const t = applyAppTheme({ aesthetic: 'arcade', mode: 'light', player });
  assert.deepEqual(t, { aesthetic: 'arcade', mode: 'light' });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], canvasThemeFor('arcade', 'light'));
  assert.doesNotThrow(() => applyAppTheme({ aesthetic: 'studio', mode: 'dark' }));
});

test('applyAppTheme sets data attributes and theme-color when a DOM exists', () => {
  const meta = { attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  const root = { dataset: {} };
  globalThis.document = {
    documentElement: root,
    head: { appendChild() {} },
    querySelector: (sel) => (sel === 'meta[name="theme-color"]' ? meta : null),
  };
  try {
    applyAppTheme({ aesthetic: 'studio', mode: 'light' });
    assert.equal(root.dataset.style, 'studio');
    assert.equal(root.dataset.mode, 'light');
    assert.equal(meta.attrs.content, META_THEME_COLORS['studio:light']);
  } finally {
    delete globalThis.document;
  }
});

// ---- chartview ---------------------------------------------------------

const DTX = parseDTX([
  '#TITLE: theme test',
  '#BPM: 120',
  '#00111: 01010101',
  '#00112: 00010001',
  '#00113: 01000100',
  '#00118: 00000001',
  '#00211: 0101',
  '#WAV01: x.wav',
].join('\n'));

// Minimal 2D context that records fill/stroke styles at each draw call.
function recordingCtx() {
  const ops = [];
  const ctx = {
    fillStyle: '', strokeStyle: '', lineWidth: 1, globalAlpha: 1,
    font: '', textAlign: '', textBaseline: '',
    fillRect(...a) { ops.push({ op: 'fillRect', style: this.fillStyle, alpha: this.globalAlpha, a }); },
    strokeRect(...a) { ops.push({ op: 'strokeRect', style: this.strokeStyle, a }); },
    fillText(text) { ops.push({ op: 'fillText', style: this.fillStyle, text }); },
    stroke() { ops.push({ op: 'stroke', style: this.strokeStyle }); },
    beginPath() {}, moveTo() {}, lineTo() {},
  };
  return { ctx, ops };
}

test('chartview without a theme keeps the classic dark output', () => {
  assert.ok(DTX.chips.length > 0, 'fixture parsed');
  const layout = layoutChart(DTX, { background: '#000' });
  const { ctx, ops } = recordingCtx();
  drawChartView(ctx, layout);
  assert.equal(ops[0].op, 'fillRect');
  assert.equal(ops[0].style, '#000');
  assert.ok(ops.some((o) => o.op === 'fillRect' && o.style === 'rgba(255,255,255,0.05)'));
  assert.ok(ops.some((o) => o.op === 'stroke' && o.style === 'rgba(255,255,255,0.32)'));
  // Only the open hi-hat is stroked; no outlines on solid chips.
  const strokes = ops.filter((o) => o.op === 'strokeRect');
  assert.ok(strokes.length >= 1);
  assert.ok(strokes.every((o) => !String(o.style).startsWith('rgba(15')));
});

for (const aesthetic of AESTHETICS) {
  test(`chartview renders a ${aesthetic} light theme cleanly`, () => {
    const theme = canvasThemeFor(aesthetic, 'light');
    // Via layout option…
    const layout = layoutChart(DTX, { background: '#000', theme });
    const { ctx, ops } = recordingCtx();
    assert.doesNotThrow(() => drawChartView(ctx, layout));
    assert.equal(ops[0].style, theme.tabBg, 'paper background');
    assert.equal(ctx.globalAlpha, 1, 'alpha restored');
    assert.ok(ops.some((o) => o.op === 'stroke' && o.style === theme.barLine));
    assert.ok(ops.some((o) => o.op === 'stroke' && o.style === theme.beatLine));
    assert.ok(ops.some((o) => o.op === 'fillText' && o.style === theme.labelColor), 'ink lane labels');
    assert.ok(ops.some((o) => o.op === 'fillText' && o.style === theme.measureText));
    assert.ok(ops.some((o) => o.op === 'strokeRect' && o.style === theme.noteOutline), 'outlined chips');
    for (const o of ops) assert.notEqual(o.style, undefined);
    // …and via the drawChartView argument on a theme-less layout.
    const rec2 = recordingCtx();
    drawChartView(rec2.ctx, layoutChart(DTX, {}), theme);
    assert.equal(rec2.ops[0].style, theme.tabBg);
    assert.ok(rec2.ops.some((o) => o.op === 'strokeRect' && o.style === theme.noteOutline));
  });
}

test('layoutChart geometry is unaffected by the theme', () => {
  const a = layoutChart(DTX, {});
  const b = layoutChart(DTX, { theme: canvasThemeFor('arcade', 'light') });
  assert.equal(a.width, b.width);
  assert.equal(a.height, b.height);
  assert.equal(a.measures.length, b.measures.length);
});
