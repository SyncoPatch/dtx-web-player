// App appearance: aesthetic (modern | studio | arcade) × mode (dark | light).
//
// Pure ES module — importing it touches no DOM, so Node tests can call
// canvasThemeFor() directly. applyAppTheme() is the only DOM-facing export and
// guards on `document`.
//
// Canvas palettes follow the defaultCanvasTheme() contract in js/player.js
// (AUDIO_CONTRACT §6.1): every key is present, and the object is pushed once
// via player.setTheme() on init / theme change — never read per frame.

export const AESTHETICS = ['modern', 'studio', 'arcade'];
export const MODES = ['dark', 'light'];
export const DEFAULT_AESTHETIC = 'modern';
export const DEFAULT_MODE = 'dark';

// <meta name="theme-color"> per `${aesthetic}:${mode}` (matches the app
// chrome background in css/themes/modes.css).
export const META_THEME_COLORS = Object.freeze({
  'modern:dark': '#0f0f12',
  'modern:light': '#f8f7f5',
  'studio:dark': '#0c0e12',
  'studio:light': '#eeede7',
  'arcade:dark': '#0a0c12',
  'arcade:light': '#f4f6fc',
});

export function normalizeTheme(aesthetic, mode) {
  return {
    aesthetic: AESTHETICS.includes(aesthetic) ? aesthetic : DEFAULT_AESTHETIC,
    mode: MODES.includes(mode) ? mode : DEFAULT_MODE,
  };
}

// Shared dark baseline (identical to player.js defaultCanvasTheme()).
const DARK_BASE = {
  stageStyle: 'clean',
  ambientArt: false,
  bg: '#101018',
  bgBottom: null,
  tabBg: null,
  tabDivider: 'rgba(255,255,255,0.18)',
  laneWellBg: '#000000',
  laneFill: '#ffffff',
  laneFillAlpha: 0.12,
  laneAltFill: 'rgba(255,255,255,0.03)',
  laneBorder: 'rgba(255,255,255,0.10)',
  railColor: 'rgba(0,229,255,0.55)',
  railBg: '#101324',
  beatLine: 'rgba(255,255,255,0.12)',
  barLine: 'rgba(255,255,255,0.35)',
  measureText: 'rgba(255,255,255,0.45)',
  hitLineCore: '#ff4d4d',
  hitLineGlow: 'rgba(255,80,80,0.15)',
  noteHighlight: 'rgba(255,255,255,0.45)',
  noteOutline: null,
  labelColor: null,
  padBg: '#131628',
  padRim: 'rgba(255,255,255,0.22)',
  hudBg: 'rgba(10,12,24,0.72)',
  hudBorder: 'rgba(0,229,255,0.28)',
  hudLabel: 'rgba(180,190,225,0.68)',
  hudValue: '#f4f7ff',
  hudAccent: '#00e5ff',
  tabStaff: 'rgba(255,255,255,0.45)',
  tabBar: 'rgba(255,255,255,0.50)',
  tabBeat: 'rgba(255,255,255,0.15)',
  tabText: 'rgba(255,255,255,0.45)',
  tabLedger: 'rgba(255,255,255,0.40)',
  tabStem: 'rgba(235,235,245,0.90)',
  tabPlayhead: '#ff4d4d',
  tabFallbackNote: '#ffffff',
  loopFillOn: 'rgba(77,163,255,0.10)',
  loopFillOff: 'rgba(165,165,180,0.08)',
  loopEdgeOn: 'rgba(77,163,255,0.55)',
  loopEdgeOff: 'rgba(165,165,180,0.45)',
  editHint: 'rgba(255,200,90,0.85)',
  editFootBadge: 'rgba(255,200,90,0.95)',
  countInStroke: 'rgba(0,0,0,0.75)',
  countInText: '#ffffff',
  countInAccent: '#ffd24d',
};

// Light sheet-paper baseline: ink-on-paper lines, outlined chips, dark labels.
function lightBase(ink, paper, stage) {
  return {
    bg: stage,
    laneWellBg: stage,
    tabBg: paper,
    tabDivider: `rgba(${ink},0.20)`,
    laneFill: `rgb(${ink})`,
    laneFillAlpha: 0.05,
    laneAltFill: `rgba(${ink},0.025)`,
    laneBorder: `rgba(${ink},0.16)`,
    beatLine: `rgba(${ink},0.12)`,
    barLine: `rgba(${ink},0.45)`,
    measureText: `rgba(${ink},0.62)`,
    noteHighlight: 'rgba(255,255,255,0.55)',
    noteOutline: `rgba(${ink},0.78)`,
    labelColor: `rgb(${ink})`,
    padRim: `rgba(${ink},0.28)`,
    hudLabel: `rgba(${ink},0.62)`,
    hudValue: `rgb(${ink})`,
    tabStaff: `rgba(${ink},0.55)`,
    tabBar: `rgba(${ink},0.70)`,
    tabBeat: `rgba(${ink},0.16)`,
    tabText: `rgba(${ink},0.62)`,
    tabLedger: `rgba(${ink},0.55)`,
    tabStem: `rgb(${ink})`,
    tabFallbackNote: `rgb(${ink})`,
    loopFillOff: `rgba(${ink},0.06)`,
    loopEdgeOff: `rgba(${ink},0.40)`,
    editHint: 'rgba(180,100,0,0.90)',
    editFootBadge: 'rgba(180,100,0,0.95)',
    countInStroke: 'rgba(255,255,255,0.90)',
    countInText: `rgb(${ink})`,
  };
}

const PALETTES = {
  // Modern Music App (Apple Music / Hi-Fi): neutral charcoal, crimson-coral
  // accent, ambient blurred cover-art flanks.
  'modern:dark': {
    ambientArt: true,
    bg: '#0f0f12',
    bgBottom: '#0a0a0d',
    laneWellBg: '#000000',
    laneFill: '#000000',
    laneFillAlpha: 1.0,
    laneAltFill: null,
    laneBorder: 'rgba(255,255,255,0.08)',
    railColor: 'rgba(255,255,255,0.14)',
    railBg: '#141419',
    hitLineCore: '#fa4d5c',
    hitLineGlow: 'rgba(250,77,92,0.22)',
    padBg: '#16161b',
    hudBg: 'rgba(15,15,18,0.82)',
    hudBorder: 'rgba(255,255,255,0.12)',
    hudLabel: 'rgba(190,190,202,0.72)',
    hudAccent: '#fa4d5c',
    tabPlayhead: '#fa4d5c',
    loopFillOn: 'rgba(250,77,92,0.12)',
    loopEdgeOn: 'rgba(250,77,92,0.65)',
    countInAccent: '#ff7a85',
  },
  'modern:light': {
    ...lightBase('20,20,24', '#ffffff', '#f8f7f5'),
    ambientArt: true,
    bgBottom: '#f2f0ec',
    laneWellBg: '#ffffff',
    railColor: 'rgba(20,20,24,0.16)',
    railBg: '#f1efec',
    hitLineCore: '#d92b4b',
    hitLineGlow: 'rgba(217,43,75,0.18)',
    padBg: '#f3f1ee',
    hudBg: 'rgba(255,255,255,0.88)',
    hudBorder: 'rgba(20,20,24,0.14)',
    hudAccent: '#d92b4b',
    tabPlayhead: '#d92b4b',
    loopFillOn: 'rgba(217,43,75,0.10)',
    loopEdgeOn: 'rgba(217,43,75,0.60)',
    countInAccent: '#d92b4b',
  },

  // Studio DAW: matte graphite, amber + cyan meters.
  'studio:dark': {
    bg: '#000000',
    bgBottom: null,
    tabDivider: 'rgba(255,255,255,0.14)',
    laneWellBg: '#000000',
    laneFill: '#000000',
    laneFillAlpha: 1.0,
    laneAltFill: null,
    laneBorder: 'rgba(255,255,255,0.09)',
    railColor: 'rgba(56,189,248,0.50)',
    railBg: '#14171d',
    beatLine: 'rgba(255,255,255,0.10)',
    barLine: 'rgba(245,158,11,0.45)',
    measureText: 'rgba(245,158,11,0.70)',
    hitLineCore: '#f59e0b',
    hitLineGlow: 'rgba(245,158,11,0.16)',
    padBg: '#15181e',
    hudBg: 'rgba(18,20,26,0.86)',
    hudBorder: 'rgba(56,189,248,0.30)',
    hudLabel: 'rgba(170,178,190,0.72)',
    hudValue: '#e8eaee',
    hudAccent: '#38bdf8',
    tabPlayhead: '#f59e0b',
    loopFillOn: 'rgba(56,189,248,0.10)',
    loopEdgeOn: 'rgba(56,189,248,0.60)',
    countInAccent: '#f59e0b',
  },
  'studio:light': {
    ...lightBase('28,25,23', '#faf9f5', '#eeede7'),
    bgBottom: null,
    barLine: 'rgba(146,64,14,0.55)',
    measureText: 'rgba(146,64,14,0.85)',
    railColor: 'rgba(3,105,161,0.55)',
    railBg: '#e4e2da',
    hitLineCore: '#c2410c',
    hitLineGlow: 'rgba(194,65,12,0.14)',
    padBg: '#e7e5dd',
    hudBg: 'rgba(250,249,245,0.92)',
    hudBorder: 'rgba(3,105,161,0.35)',
    hudAccent: '#0369a1',
    tabPlayhead: '#c2410c',
    loopFillOn: 'rgba(3,105,161,0.10)',
    loopEdgeOn: 'rgba(3,105,161,0.60)',
    countInAccent: '#c2410c',
  },

  // Arcade Stage: procedural drum-cabinet stage in both modes.
  // Konasute / NEX+AGE: flat smoked-steel flanks, pure #000 highway, brushed
  // silver rails, crisp cyan-white laser hit line, warm gold HUD accent.
  'arcade:dark': {
    stageStyle: 'gitadora',
    bg: '#0a0c12',
    bgBottom: '#121620',
    tabDivider: 'rgba(168,182,202,0.24)',
    laneWellBg: '#000000',
    laneFill: '#000000',
    laneFillAlpha: 1.0,
    laneAltFill: null,
    laneBorder: 'rgba(180,196,216,0.12)',
    railColor: '#b8c4d6',
    railBg: '#1b202b',
    beatLine: 'rgba(255,255,255,0.10)',
    barLine: 'rgba(255,255,255,0.32)',
    measureText: 'rgba(190,204,222,0.58)',
    hitLineCore: '#38e8ff',
    hitLineGlow: 'rgba(56,232,255,0.26)',
    padBg: '#12161f',
    padRim: 'rgba(184,196,214,0.32)',
    hudBg: 'rgba(12,15,22,0.84)',
    hudBorder: 'rgba(168,182,202,0.34)',
    hudLabel: 'rgba(176,190,210,0.72)',
    hudValue: '#f4f7fc',
    hudAccent: '#f0c929',
    tabPlayhead: '#f0c929',
    loopFillOn: 'rgba(240,201,41,0.12)',
    loopEdgeOn: 'rgba(240,201,41,0.80)',
    countInAccent: '#d8e820',
  },
  // Refined GALAXY WAVE luminous broadcast: ink on pearl paper, amber hit
  // line, royal indigo rails + HUD.
  'arcade:light': {
    ...lightBase('20,24,40', '#ffffff', '#f4f6fc'),
    stageStyle: 'gitadora',
    bgBottom: '#eaedf9',
    laneWellBg: '#ffffff',
    laneBorder: 'rgba(52,66,134,0.20)',
    barLine: 'rgba(20,24,40,0.52)',
    railColor: '#3b4998',
    railBg: '#e6eaf7',
    hitLineCore: '#e07b24',
    hitLineGlow: 'rgba(224,123,36,0.20)',
    noteOutline: '#141828',
    labelColor: '#141828',
    padBg: '#eef1fb',
    padRim: 'rgba(52,66,134,0.30)',
    hudBg: 'rgba(255,255,255,0.88)',
    hudBorder: 'rgba(52,66,134,0.28)',
    hudLabel: '#475569',
    hudValue: '#141828',
    hudAccent: '#2e3a8c',
    tabPlayhead: '#e07b24',
    loopFillOn: 'rgba(46,58,140,0.10)',
    loopEdgeOn: 'rgba(46,58,140,0.60)',
    countInAccent: '#c2621a',
  },
};

// Complete canvas palette for Player.setTheme() / chartview's `theme` option.
export function canvasThemeFor(aesthetic, mode) {
  const t = normalizeTheme(aesthetic, mode);
  return { ...DARK_BASE, ...PALETTES[`${t.aesthetic}:${t.mode}`] };
}

// Apply the theme to the document chrome and the player canvas. Returns the
// normalized { aesthetic, mode }.
export function applyAppTheme({ aesthetic, mode, player } = {}) {
  const t = normalizeTheme(aesthetic, mode);
  if (typeof document !== 'undefined') {
    const root = document.documentElement;
    root.dataset.style = t.aesthetic;
    root.dataset.mode = t.mode;
    const color = META_THEME_COLORS[`${t.aesthetic}:${t.mode}`];
    let meta = document.querySelector('meta[name="theme-color"]');
    if (!meta && document.head) {
      meta = document.createElement('meta');
      meta.name = 'theme-color';
      document.head.appendChild(meta);
    }
    meta?.setAttribute('content', color);
  }
  player?.setTheme?.(canvasThemeFor(t.aesthetic, t.mode));
  return t;
}
