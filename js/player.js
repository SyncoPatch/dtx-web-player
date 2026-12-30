// Autoplay engine + DTXMania-style lane renderer.
//
// Audio is scheduled ahead of time on a Web Audio clock (lookahead scheduler);
// the canvas renders falling notes against the same clock. All chip times are
// in "song seconds"; playSpeed stretches them onto the real-time clock
// (sources play at the matching playbackRate, so buffer time tracks song time).

import { SoundBank } from './audio.js';
import { Stretcher } from './stretch.js';
import { assignSlices } from './stemslice.js';
import { countInPlan, entryBarIndex, introClicks } from './countin.js';

// Note types the user can color independently. Colors are kept per type even
// when lanes are grouped, so e.g. RD chips stay distinguishable on the CY lane.
export const NOTE_TYPES = [
  { key: 'LC',  label: 'Left cymbal',     ch: 0x1A, color: '#ce7cff' },
  { key: 'HH',  label: 'Hi-hat (closed)', ch: 0x11, color: '#41c8ff' },
  { key: 'OH',  label: 'Hi-hat (open)',   ch: 0x18, color: '#c2f3ff' },
  { key: 'LP',  label: 'Left pedal',      ch: 0x1B, color: '#ff5bd6' },
  { key: 'LBD', label: 'Left bass drum',  ch: 0x1C, color: '#9d8aff' },
  { key: 'SD',  label: 'Snare',           ch: 0x12, color: '#ffd23b' },
  { key: 'HT',  label: 'High tom',        ch: 0x14, color: '#4dee6f' },
  { key: 'BD',  label: 'Bass drum',       ch: 0x13, color: '#9d8aff' },
  { key: 'LT',  label: 'Low tom',         ch: 0x15, color: '#ff5252' },
  { key: 'FT',  label: 'Floor tom',       ch: 0x17, color: '#ff9030' },
  { key: 'CY',  label: 'Cymbal',          ch: 0x16, color: '#4d7bff' },
  { key: 'RD',  label: 'Ride',            ch: 0x19, color: '#6fe0e8' },
];

export const CH_TYPE = new Map(NOTE_TYPES.map((t) => [t.ch, t.key]));

export function defaultColors() {
  return Object.fromEntries(NOTE_TYPES.map((t) => [t.key, t.color]));
}

// Default dark-mode canvas theme palette. Passed via Player.prototype.setTheme()
// so _render() stays strictly zero-DOM-read and zero-allocation (AUDIO_CONTRACT §6.1).
export function defaultCanvasTheme() {
  return {
    stageStyle: 'clean',              // 'clean' | 'gitadora' (modern GITADORA arcade stage)
    ambientArt: false,                // true in Modern: subtle off-RAF blurred cover-art flanks
    bg: '#000000',
    bgBottom: null,                   // optional outer stage backdrop gradient stop
    laneWellBg: '#000000',            // pure pitch-black lane well in dark mode
    tabBg: null,                      // null = inherit bg (or crisp sheet-paper bg in Light/HC)
    tabDivider: 'rgba(255,255,255,0.18)',
    laneFill: '#000000',              // dark mode: black shield over skin/stage bg; light mode: subtle ink tint
    laneFillAlpha: 1.0,
    laneAltFill: null,                // null in dark mode for uniform pitch-black reading contrast
    laneBorder: 'rgba(255,255,255,0.09)',
    railColor: 'rgba(0,229,255,0.55)',
    railBg: '#101324',
    beatLine: 'rgba(255,255,255,0.12)',
    barLine: 'rgba(255,255,255,0.35)',
    measureText: 'rgba(255,255,255,0.45)',
    hitLineCore: '#ff4d4d',
    hitLineGlow: 'rgba(255,80,80,0.15)',
    noteHighlight: 'rgba(255,255,255,0.45)',
    noteOutline: null,                // e.g. 'rgba(15,23,42,0.72)' in Light, '#000000' in High-Contrast
    labelColor: null,                 // null = per-lane note color; set ink color in Light/HC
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
}

// DTXMania-style display options.
export function defaultDisplay() {
  return {
    dark: 'off',          // 'off' | 'half' (no lane frames) | 'full' (chips only)
    barLines: true,       // measure lines
    beatLines: true,      // beat lines (dimmer)
    measureNumbers: true,
    hitLine: true,
    laneFlash: true,      // hit flash on the lanes
    laneOpacity: 25,      // 0-100 lane background opacity ("Lane Trans")
    reverse: false,       // notes scroll upward instead of falling
    sudden: false,        // notes appear only near the hit line
    hidden: false,        // notes vanish near the hit line
  };
}

// DTXManiaNX default drum lane order (left to right).
export const LANE_IDS = ['LC', 'HH', 'LP', 'SD', 'HT', 'BD', 'LT', 'FT', 'CY', 'RD'];

export const LANE_DEF = {
  LC: { channels: [0x1A], w: 1.0 },
  HH: { channels: [0x11, 0x18], w: 1.0 },
  LP: { channels: [0x1B, 0x1C], w: 1.0 },
  SD: { channels: [0x12], w: 1.1 },
  HT: { channels: [0x14], w: 1.0 },
  BD: { channels: [0x13], w: 1.2 },
  LT: { channels: [0x15], w: 1.0 },
  FT: { channels: [0x17], w: 1.0 },
  CY: { channels: [0x16], w: 1.1 },
  RD: { channels: [0x19], w: 1.0 },
};

// DTXManiaNX 7_Paret.png exact lane-width ratios (total 558px at 1280x720)
// used in Arcade Stage (stageStyle === 'gitadora') for true cabinet geometry.
const PARET_WIDTHS = {
  LC: 72, HH: 49, LP: 51, SD: 57, HT: 49, BD: 69, LT: 49, FT: 54, CY: 70, RD: 38,
};

// DTXMania-style grouping: lane id -> [settings key, lane it merges into].
export const GROUP_RULES = {
  LC: ['lc', 'HH'], // HH group
  LP: ['lp', 'BD'], // BD group
  FT: ['ft', 'LT'], // FT group
  RD: ['rd', 'CY'], // CY group
};

// Open/close hi-hat and left pedal choke each other.
const HH_GROUP = new Set([0x11, 0x18, 0x1B]);

// Resolve the visible lanes and channel->lane-index map for a given lane order,
// grouping, and hidden-lane set. Pure (no `this`) so the static chart viewer
// (chartview.js) and the live highway (_rebuildLanes) share identical lane
// resolution. Returns { lanes: [{id, channels, w}], chToLane: Map<ch, idx> }.
export function buildLanes({ laneOrder = LANE_IDS, groups = {}, hiddenLanes = new Set() } = {}) {
  const grouped = new Set();
  for (const [laneId, [key]] of Object.entries(GROUP_RULES)) {
    if (groups[key]) grouped.add(laneId);
  }
  const hidden = new Set([...hiddenLanes, ...grouped]);
  const lanes = laneOrder
    .filter((id) => !hidden.has(id))
    .map((id) => ({ id, ...LANE_DEF[id] }));
  const idx = new Map(lanes.map((l, i) => [l.id, i]));
  const chToLane = new Map();
  for (const id of LANE_IDS) {
    const target = grouped.has(id) ? GROUP_RULES[id][1] : id;
    for (const ch of LANE_DEF[id].channels) chToLane.set(ch, idx.get(target));
  }
  return { lanes, chToLane };
}

// ---- drum tab (sheet notation) ----
// Staff positions in half-steps from the top staff line (even = on a line).
// Hands are stemmed/beamed upward, feet downward, like standard kit notation.
// (Exported for the PDF score engine in score.js.)
export const TAB_HANDS = new Map([
  [0x1A, -4], // LC: high ledger
  [0x16, -2], // CY: ledger above staff
  [0x11, -1], [0x18, -1], // HH closed/open: above top line
  [0x19, 0],  // RD: top line
  [0x14, 1],  // HT
  [0x15, 2],  // LT
  [0x12, 3],  // SD
  [0x17, 5],  // FT
]);
export const TAB_FEET = new Map([
  [0x13, 7], [0x1C, 7], // BD / LBD: bottom space
  [0x1B, 9],            // LP: below the staff
]);
export const TAB_XHEAD = new Set([0x1A, 0x16, 0x11, 0x18, 0x19, 0x1B]); // cymbals & pedal
const TAB_PPS = 150;     // horizontal px/second at scroll speed 1.0
const TAB_GAP = 12;      // staff line spacing
const TAB_STRIP_H = 170; // height of the tab strip above/below the lanes
const EDITABLE_CH = new Set([0x11, 0x18, 0x13, 0x1B, 0x1C]); // HH, BD, LP, LBD

const LOOKAHEAD = 0.35;   // real seconds of audio scheduled ahead
const TICK_MS = 60;       // scheduler interval
const START_DELAY = 0.08; // gap between pressing play and audio start
const BASE_PPS = 260;     // scroll pixels/second at scroll speed 1.0

// At playSpeed != 1, sounds longer than this are pitch-preserving
// time-stretched (BGM, long pads). Shorter one-shots (drum hits, SE) play
// unmodified — only their trigger times change — which keeps transients and
// pitch perfect, like DTXMania's timestretch mode.
const STRETCH_MIN_SECONDS = 4;

function lowerBound(arr, t) {
  let lo = 0, hi = arr.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (arr[mid].time < t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

// Zero-allocation rounded-rectangle path helper (Safari/iPadOS safe).
function roundRectPath(g, x, y, w, h, r) {
  const rad = Math.max(0, Math.min(r, w * 0.5, h * 0.5));
  g.beginPath();
  g.moveTo(x + rad, y);
  g.arcTo(x + w, y, x + w, y + h, rad);
  g.arcTo(x + w, y + h, x, y + h, rad);
  g.arcTo(x, y + h, x, y, rad);
  g.arcTo(x, y, x + w, y, rad);
  g.closePath();
}

// Parse '#rrggbb' or '#rgb' to [r, g, b] once when building cached beam gradients.
function parseHexRgb(hex) {
  if (typeof hex !== 'string') return [255, 255, 255];
  const h = hex.trim().replace(/^#/, '');
  if (h.length === 3) {
    return [parseInt(h[0] + h[0], 16) || 0, parseInt(h[1] + h[1], 16) || 0, parseInt(h[2] + h[2], 16) || 0];
  }
  if (h.length >= 6) {
    return [parseInt(h.slice(0, 2), 16) || 0, parseInt(h.slice(2, 4), 16) || 0, parseInt(h.slice(4, 6), 16) || 0];
  }
  return [255, 255, 255];
}

export class Player {
  constructor(canvas) {
    this.canvas = canvas;
    this.g = canvas.getContext('2d');

    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AC();
    // iOS drives the context into suspended/interrupted whenever the tab is
    // backgrounded (switch tabs to download a file, phone call, control centre,
    // …). A plain resume() often can't clear that: the context comes back either
    // silent or with seconds of output latency. When we detect degradation we
    // rebuild the context outright (see _ensureRunning / _recreateContext).
    this._audioDegraded = false;
    this._unlockAudio();
    this._buildGraph();
    this._attachStateListener();
    this._onVisible = () => {
      if (document.hidden) {
        // Being backgrounded — the context will be interrupted. Freeze the
        // clock now (while it still reads correctly) and mark for recovery.
        this._audioDegraded = true;
        if (this.playing) this.pause();
        return;
      }
      // Back in the foreground: nothing to do. The context was released by the
      // pause above, and play() brings it back (recreating it if degraded).
      // Resuming here would reclaim the audio device without the user asking.
    };
    document.addEventListener('visibilitychange', this._onVisible);
    // Output devices came or went (AirPods handed off to another device,
    // headphones unplugged, …). Rebuild the context on the next user-started
    // play so it opens on the current default output, as a page reload would.
    // Not while playing: seeks and loop jumps call play() outside a gesture,
    // and a context created there starts suspended on iOS.
    this._deviceChanged = false;
    this._onDeviceChange = () => {
      if (this.playing) this._deviceChanged = true;
      else this._audioDegraded = true;
    };
    navigator.mediaDevices?.addEventListener?.('devicechange', this._onDeviceChange);
    this.bank = new SoundBank(this.ctx);
    this.stretcher = new Stretcher();
    this._stretched = new Map(); // wavId -> stretched AudioBuffer (playSpeed != 1)
    this._stretchCache = new WeakMap(); // source AudioBuffer -> { speed, buffer }, latest speed only
    this._stretchGen = 0;
    this._chartEnd = 0;

    this.chips = [];
    this.notes = [];   // visible chips with lane index for the current grouping
    this.bars = [];
    this.duration = 0;

    this.playing = false;
    this.pausedAt = 0;
    this.startOffset = 0;
    this.ctxStart = 0;
    // Count-in (per song, setCountIn): clicks over the bars before the entry
    // bar while the music plays (_intro), plus silent pre-roll when starting
    // at or after the entry, or when the intro is too short. While in the
    // pre-roll, _countIn = { start, plan } and song time runs from
    // start - plan.seconds up to start. _countView = { clicks, end } drives
    // the beat number on screen.
    this._ci = null;
    this._intro = null;
    this._introOn = false; // intro clicks enabled for the current run
    this._clickIdx = 0;
    this._horizon = 0;     // song time scheduled up to (_tick)
    this._countIn = null;
    this._countView = null;
    this._bpm0 = 120;
    this._bpmChanges = [];
    this.speed = 1.0;      // scroll speed (visual only)
    this.playSpeed = 1.0;  // playback tempo (audio + clock)
    this.globalOffset = 0; // display-audio offset in real seconds (visual
                           // only): positive shifts notes later to compensate
                           // for audio output latency
    this.chartOffset = 0;  // per-chart correction in song seconds
    this.tabPos = 'off';   // tab strip position: 'off' | 'top' | 'bottom'
    this.tabZoom = 1;      // tab horizontal zoom (0.25..4)
    this._tabScroll = 0;   // paused-view scroll offset in song seconds
    this._tabDrag = null;  // { mode, anchorT, lastX, ... } during strip drags
    this._tabPointers = new Map(); // active touch pointers on the strip
    this._pinch = null;    // { d0, z0 } during two-finger pinch zoom
    this.loop = null;      // { startIdx, endIdx, startNum, endNum, startTime, endTime }
    this._tab = { cols: [], groups: [] };
    this.groups = { lc: false, lp: false, ft: false, rd: false };
    this.laneOrder = [...LANE_IDS];
    this.colors = defaultColors();
    this.display = defaultDisplay();
    this.theme = Object.freeze(defaultCanvasTheme());
    this._chartMeta = null;
    this._hitGrad = null;
    this._hitGradKey = '';
    this._bgGrad = null;
    this._bgGradKey = '';
    this._beamCrestGrads = new Map();
    this._beamCoreGrad = null;
    this._hitBloomSprites = new Map();
    this._beamCacheKey = '';
    this._ambientCanvas = null;       // reused 64x64 off-RAF blurred cover wash (Modern stage)
    this._ambientSmall = null;        // reused 16x16 downsample canvas (Safari-safe blur)
    this._ambientKey = '';
    this.hiddenLanes = new Set();
    this.lanes = [];
    this.chToLane = new Map();
    this.beats = [];

    this._schedIdx = 0;
    this._schedTimer = null;
    this._visIdx = 0;
    this._laneFlash = [];
    this._laneFlashColor = [];
    this.skin = null;   // DTXMania skin (skin.js Skin), or null = procedural
    this._fx = [];      // active skin hit explosions: { lane, key, time }
    this._sources = new Set();
    this._activeByWav = new Map();
    this._activeHH = new Map();
    this._stems = null; // { name: AudioBuffer } separated drum stems, or null

    this.onFrame = null; // (player) called every rendered frame
    this.onEnded = null;
    this.onPlay = null;  // ({ startOffset, preRollSec, playSpeed }) external backing hook (AUDIO_CONTRACT §8)
    this.onPause = null; // ({ pausedAt, keepOutput })
    this.onSeek = null;  // (time)
    this.onSpeed = null; // (playSpeed)
    this.onStretchProgress = null; // (0..1) while preparing time-stretch
    this.onLoopChange = null; // (loop | null) after loop edits
    this.onTabZoom = null; // (zoom) after wheel/pinch zoom on the strip
    this.editFeet = false; // paused taps on foot / hi-hat notes edit them
    this.onChipEdit = null; // (chip) a tapped note in edit mode

    // Tab strip interactions.
    // Mouse: click seeks / toggles the loop region; drag (paused) paints a
    //   measure-snapped loop; edge grips resize; wheel scrolls; ctrl+wheel
    //   zooms.
    // Touch: tap seeks / toggles; one-finger drag (paused) pans the view;
    //   press-and-hold then drag paints a loop; two-finger pinch zooms;
    //   edge grips (wider hit area) resize immediately.
    const inStrip = (e) => {
      const r = this._tabRegion();
      return r && e.offsetX >= r.left && e.offsetX <= r.left + r.w && e.offsetY >= r.top && e.offsetY <= r.top + r.h ? r : null;
    };
    const startResize = (edge) => {
      // Resize: the opposite boundary stays fixed; anchoring inside its
      // measure lets a drag past the other edge flip naturally.
      const L = this.loop;
      return {
        mode: 'resize',
        anchorT: this.bars[edge === 'start' ? L.endIdx : L.startIdx].time,
        keepEnabled: L.enabled,
      };
    };
    const clearDrag = () => {
      if (this._tabDrag?.timer) clearTimeout(this._tabDrag.timer);
      this._tabDrag = null;
    };

    canvas.addEventListener('pointerdown', (e) => {
      const r = inStrip(e);
      if (!r || !this.bars.length) return;
      try { canvas.setPointerCapture(e.pointerId); } catch { /* synthetic events */ }
      const touch = e.pointerType === 'touch';

      if (touch) {
        this._tabPointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
        if (this._tabPointers.size === 2) {
          // Second finger: switch to pinch-zoom, abandon any drag.
          clearDrag();
          const [a, b] = [...this._tabPointers.values()];
          this._pinch = { d0: Math.hypot(a.x - b.x, a.y - b.y) || 1, z0: this.tabZoom };
          return;
        }
        if (this._tabPointers.size > 2) return;
      }

      const loc = this._tabLocalXY(r, e.offsetX, e.offsetY);
      const edge = this._loopEdgeAt(loc.lx, touch ? 16 : 7, r);
      const base = { lastL: loc.lx, startL: loc.lx, touch, timer: 0 };
      if (edge && !this.playing) {
        this._tabDrag = { ...base, ...startResize(edge) };
      } else {
        const d = {
          ...base,
          mode: 'pending',
          anchorT: this._tabTimeAt(loc.lx, r),
          keepEnabled: true,
          startScroll: this._tabScroll,
        };
        if (touch && !this.playing) {
          // Press-and-hold turns the pending tap into loop painting.
          d.timer = setTimeout(() => {
            if (this._tabDrag === d && d.mode === 'pending' && !this.playing) {
              d.mode = 'paint';
              this._loopFromTimes(d.anchorT, d.anchorT, true);
            }
          }, 400);
        }
        this._tabDrag = d;
      }
    });

    canvas.addEventListener('pointermove', (e) => {
      if (e.pointerType === 'touch' && this._tabPointers.has(e.pointerId)) {
        this._tabPointers.set(e.pointerId, { x: e.offsetX, y: e.offsetY });
        if (this._pinch && this._tabPointers.size >= 2) {
          const [a, b] = [...this._tabPointers.values()];
          const dist = Math.hypot(a.x - b.x, a.y - b.y) || 1;
          this.setTabZoom(this._pinch.z0 * (dist / this._pinch.d0));
          this.onTabZoom?.(this.tabZoom);
          return;
        }
      }
      const d = this._tabDrag;
      const r = this._tabRegion();
      if (!d) {
        if (e.pointerType !== 'touch') {
          const sr = inStrip(e);
          if (sr) {
            const loc = this._tabLocalXY(sr, e.offsetX, e.offsetY);
            canvas.style.cursor = this._loopEdgeAt(loc.lx, 7, sr)
              ? (sr.vertical ? 'ns-resize' : 'ew-resize')
              : this._editChipAt(loc.lx, loc.ly, sr) ? 'crosshair' : 'pointer';
          } else {
            canvas.style.cursor = '';
          }
        }
        return;
      }
      if (!r) return;
      const loc = this._tabLocalXY(r, e.offsetX, e.offsetY);
      d.lastL = loc.lx;
      if (d.mode === 'pending' && Math.abs(loc.lx - d.startL) > (d.touch ? 8 : 5)) {
        clearTimeout(d.timer);
        if (!this.playing) d.mode = d.touch ? 'pan' : 'paint';
      }
      if (d.mode === 'pan') {
        this._tabScroll = d.startScroll - (loc.lx - d.startL) / this._tabPps();
        this._clampTabScroll();
      } else if (d.mode === 'paint' || d.mode === 'resize') {
        this._loopFromTimes(d.anchorT, this._tabTimeAt(loc.lx, r), d.keepEnabled);
      }
    });

    canvas.addEventListener('pointerup', (e) => {
      if (e.pointerType === 'touch') {
        this._tabPointers.delete(e.pointerId);
        if (this._tabPointers.size < 2) this._pinch = null;
      }
      const d = this._tabDrag;
      if (!d) return;
      clearDrag();
      if (d.mode !== 'pending') return;
      const r = this._tabRegion();
      if (!r) return;
      const loc = this._tabLocalXY(r, e.offsetX, e.offsetY);
      const chip = this._editChipAt(loc.lx, loc.ly, r);
      if (chip) {
        this.onChipEdit?.(chip);
        return;
      }
      // Plain click/tap: inside the loop region toggles it; elsewhere seeks
      // to the start of the clicked measure.
      const t = this._tabTimeAt(loc.lx, r);
      if (this.loop && t >= this.loop.startTime && t < this.loop.endTime) {
        this.toggleLoop();
        return;
      }
      if (t >= 0 && t < this.duration) {
        let idx = lowerBound(this.bars, t + 1e-9) - 1;
        if (idx < 0) idx = 0;
        this.seek(this.bars[idx].time);
      }
    });
    canvas.addEventListener('pointercancel', (e) => {
      this._tabPointers.delete(e.pointerId);
      if (this._tabPointers.size < 2) this._pinch = null;
      clearDrag();
    });
    canvas.addEventListener('wheel', (e) => {
      const r = inStrip(e);
      if (!r) return;
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) { // pinch gestures arrive as ctrl+wheel
        this.setTabZoom(this.tabZoom * Math.exp(-e.deltaY * 0.0015));
        this.onTabZoom?.(this.tabZoom);
      } else if (!this.playing) {
        const delta = r.vertical
          ? (this.display.reverse ? e.deltaY : -e.deltaY)
          : (Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY);
        this._tabScroll += delta / this._tabPps();
        this._clampTabScroll();
      }
    }, { passive: false });

    // Track the canvas CSS size via ResizeObserver instead of reading
    // clientWidth/Height every frame (those force a synchronous reflow
    // whenever anything dirtied layout).
    this._cssW = 0;
    this._cssH = 0;
    this._ro = new ResizeObserver(() => {
      this._cssW = canvas.clientWidth;
      this._cssH = canvas.clientHeight;
    });
    this._ro.observe(canvas);

    this._rebuildLanes();
    this._raf = requestAnimationFrame(this._render);
  }

  get time() {
    if (!this.playing) return this.pausedAt;
    const dt = this.ctx.currentTime - this.ctxStart;
    if (dt < 0 && this._countIn) {
      return this.startOffset + Math.max(dt * this.playSpeed, -this._countIn.plan.seconds);
    }
    return this.startOffset + Math.max(0, dt) * this.playSpeed;
  }

  // True while the count-in clicks before the start point are playing.
  get countingIn() {
    return !!this._countIn && this.playing && this.time < this._countIn.start;
  }

  // iOS unlocks audio only inside a user gesture. The Player is created (and the
  // context recreated) inside a click/tap handler, so resume immediately and
  // play one silent frame.
  _unlockAudio() {
    this.ctx.resume().catch(() => {});
    try {
      const unlock = this.ctx.createBufferSource();
      unlock.buffer = this.ctx.createBuffer(1, 1, this.ctx.sampleRate);
      unlock.connect(this.ctx.destination);
      unlock.start(0);
    } catch { /* not fatal */ }
  }

  // master gain -> destination, with separate buses for drum-note keysounds and
  // BGM/auto-played sounds. Rebuilt from scratch after a context recreation.
  _buildGraph() {
    this.master = this.ctx.createGain();
    this.master.gain.value = 0.9;
    this.master.connect(this.ctx.destination);
    this.noteGain = this.ctx.createGain();
    this.noteGain.connect(this.master);
    this.autoGain = this.ctx.createGain();
    this.autoGain.connect(this.master);
    this.clickGain = this.ctx.createGain();
    this.clickGain.gain.value = this._clickVol ?? 0.8;
    this.clickGain.connect(this.master);
  }

  // Safari flips to the 'interrupted' state on backgrounding without always
  // firing visibilitychange (control centre, another tab grabbing audio, …).
  _attachStateListener() {
    this.ctx.addEventListener('statechange', () => {
      if (this.ctx.state === 'interrupted') this._audioDegraded = true;
    });
  }

  // Tear down the wedged context and build a fresh one. Decoded AudioBuffers are
  // context-independent, so bank sounds and stretched buffers are reused as-is;
  // only the tiny gain graph is rebuilt. Runs inside a user gesture (play()).
  async _recreateContext() {
    const vol = {
      master: this.master.gain.value,
      note: this.noteGain.gain.value,
      auto: this.autoGain.gain.value,
      click: this.clickGain.gain.value,
    };
    // Sources belong to the dying context; drop the stale bookkeeping.
    this._sources.clear();
    this._activeByWav.clear();
    this._activeHH.clear();

    try { this.ctx.close(); } catch { /* already closed */ }
    const AC = window.AudioContext || window.webkitAudioContext;
    this.ctx = new AC();
    this._unlockAudio();
    this._buildGraph();
    this.master.gain.value = vol.master;
    this.noteGain.gain.value = vol.note;
    this.autoGain.gain.value = vol.auto;
    this.clickGain.gain.value = vol.click;
    this.bank.ctx = this.ctx;
    this._attachStateListener();
    this._audioDegraded = false;
    try { await this.ctx.resume(); } catch { /* resumed by the gesture anyway */ }
  }

  // Get a healthy, running context before scheduling. Recreate if it was
  // interrupted/backgrounded, or if a plain resume can't reach 'running'.
  async _ensureRunning() {
    if (this._audioDegraded) { await this._recreateContext(); return; }
    try { await this.ctx.resume(); } catch { /* fall through to recreate */ }
    if (this.ctx.state !== 'running') await this._recreateContext();
  }

  async load(dtx, resolveFile, onProgress) {
    this.pause();
    this.stopAudio();
    this.pausedAt = 0;
    const result = await this.bank.load(dtx, resolveFile, onProgress);

    this.chips = dtx.chips;
    this.bars = dtx.bars;
    this.beats = dtx.beats || [];
    this._chartEnd = dtx.chartEnd;
    this._bpm0 = dtx.bpm;
    this._bpmChanges = dtx.bpmChanges || [];
    this._countIn = null;
    this._countView = null;
    this._computeIntro();
    this.loop = null;
    this.onLoopChange?.(null);
    this._rebuildLanes();
    this._buildTab();
    await this._prepareStretched(); // also computes this.duration
    this._stems = null;
    return result;
  }

  // Separated drum stems ({ kick: AudioBuffer, … }, or null to stop using
  // them): each drum chip then plays its own hit, sliced from its stem at
  // the chip's place in the recording, which starts at song time bgmTime.
  // Call after load(). Returns the number of chips that got a slice.
  setStemKeysounds(stems, bgmTime = 0) {
    this.stopAudio();
    this._stems = stems;
    if (!stems) {
      for (const c of this.chips) delete c.slice;
      return 0;
    }
    const data = {};
    for (const [name, buf] of Object.entries(stems)) data[name] = { data: buf.getChannelData(0), sr: buf.sampleRate };
    return assignSlices(this.chips, bgmTime, data);
  }

  // countIn: true for a user-started Play (from the top = 'start', else
  // 'resume'; with a practice loop on and the song's loop count-in on, it
  // goes back to the loop start as a 'loop' pass), 'start' for Restart,
  // 'loop' for a loop pass; the song's count-in settings say which of these
  // count in. false = an internal restart (seek while playing, speed
  // change): no pre-roll, and intro clicks stay as they were.
  async play({ countIn = false } = {}) {
    if (this.playing || !this.chips.length) return;
    clearTimeout(this._releaseTimer);
    this._releaseTimer = null;
    await this._ensureRunning();
    if (this.playing) return; // a second play() finished first
    if (countIn === true && this.loop?.enabled && this._ci?.on.loop) {
      this.pausedAt = Math.max(0, Math.min(this.loop.startTime, this.duration));
      this._tabScroll = 0;
      countIn = 'loop';
    }
    if (this.pausedAt >= this.duration - 0.05) this.pausedAt = 0;

    this.startOffset = this.pausedAt;
    const intro = this._intro;
    const chart = { bars: this.bars, bpm: this._bpm0, bpmChanges: this._bpmChanges };
    const trigger = countIn === 'loop' || countIn === 'start' ? countIn
      : countIn ? (this.startOffset <= 1e-3 ? 'start' : 'resume') : null;
    const allowed = !!(trigger && this._ci?.on[trigger]);
    // The clicks over the intro are the count-in from the start: whenever
    // playback is still before the entry bar (from the top, or resumed in
    // the intro), they follow the Start setting.
    if (trigger) this._introOn = !!this._ci?.on.start;
    let plan = null;
    if (allowed && intro) {
      const introCounts = this._introOn && this.startOffset < intro.entryTime - 1e-6;
      // At/after the entry (or with the intro clicks off): the full count-in
      // as silent pre-roll. From the top with too short an intro: pre-roll
      // for the bars it lacks. Resuming in the intro: the intro clicks will.
      if (!introCounts) plan = countInPlan(chart, this.startOffset, this._ci.bars);
      else if (trigger === 'start' && intro.missing > 0) plan = countInPlan(chart, 0, intro.missing);
    }
    this._countIn = plan ? { start: this.startOffset, plan } : null;
    // Intro clicks still ahead are scheduled like chips (see _tick).
    this._clickIdx = 0;
    const introAhead = [];
    if (intro) {
      while (this._clickIdx < intro.clicks.length && intro.clicks[this._clickIdx].t < this.startOffset - 1e-6) this._clickIdx++;
      if (this._introOn && this.startOffset < intro.entryTime - 1e-6) introAhead.push(...intro.clicks.slice(this._clickIdx));
    }
    this._horizon = this.startOffset;
    const shown = [...(plan?.clicks || []), ...introAhead];
    this._countView = shown.length
      ? { clicks: shown, end: introAhead.length ? intro.entryTime : this.startOffset }
      : null;
    this.ctxStart = this.ctx.currentTime + START_DELAY + (plan ? plan.seconds / this.playSpeed : 0);
    this.playing = true;
    if (plan) {
      for (const c of plan.clicks) this._playClick(this.ctxStart + (c.t - this.startOffset) / this.playSpeed, c.accent);
    }
    this._tabScroll = 0; // resume following the playhead
    this._resetPointers(this.startOffset);

    // Chips that started earlier but are still sounding (BGM after a seek,
    // long cymbal tails, …) restart at the right offset into their buffer.
    // song seconds -> real buffer seconds is /playSpeed for both stretched
    // buffers and unmodified one-shots.
    this._schedIdx = 0;
    for (let i = 0; i < this.chips.length; i++) {
      const c = this.chips[i];
      if (c.time >= this.startOffset) break;
      this._schedIdx = i + 1;
      if (c.slice) {
        const offset = (this.startOffset - c.time) / this.playSpeed;
        if (c.slice.len - offset > 0.05) this._playChip(c, this.ctxStart, offset);
        continue;
      }
      const s = this.bank.get(c.wav);
      if (!s) continue;
      const buffer = this._stretched.get(c.wav) || s.buffer;
      const offset = (this.startOffset - c.time) / this.playSpeed;
      if (buffer.duration - offset > 0.05) this._playChip(c, this.ctxStart, offset);
    }

    this._schedTimer = setInterval(() => this._tick(), TICK_MS);
    this._tick();
    this.onPlay?.({
      startOffset: this.startOffset,
      preRollSec: plan ? plan.seconds / this.playSpeed : 0,
      playSpeed: this.playSpeed,
    });
  }

  // keepOutput: an internal pause that play() follows right away (seek, loop
  // jump, play-speed change). Otherwise the output is released (see below).
  pause({ keepOutput = false } = {}) {
    if (!this.playing) return;
    // Paused during a count-in: stay at the start point.
    this.pausedAt = Math.min(Math.max(this.time, this._countIn?.start ?? -Infinity), this.duration);
    this._countIn = null;
    this._countView = null;
    this.playing = false;
    clearInterval(this._schedTimer);
    this._schedTimer = null;
    this.stopAudio();
    this.onPause?.({ pausedAt: this.pausedAt, keepOutput });
    if (!keepOutput) this._releaseOutput();
  }

  // Suspend the context while paused so the browser closes its output stream.
  // A running context streams silence forever, and macOS hands AirPods back to
  // the Mac only when audio *starts* — so after the AirPods moved to a phone,
  // pressing Play could never reclaim them without a reload. With the stream
  // closed, play()'s resume() is a fresh start. Short delay so quick
  // pause/play taps don't reopen the Bluetooth link each time.
  _releaseOutput() {
    if (this._deviceChanged) { this._deviceChanged = false; this._audioDegraded = true; }
    clearTimeout(this._releaseTimer);
    this._releaseTimer = setTimeout(() => {
      this._releaseTimer = null;
      if (!this.playing && this.ctx.state === 'running') this.ctx.suspend().catch(() => {});
    }, 1000);
  }

  seek(t) {
    const wasPlaying = this.playing;
    this.pause({ keepOutput: wasPlaying });
    this.pausedAt = Math.max(0, Math.min(t, this.duration));
    this._tabScroll = 0;
    this._resetPointers(this.pausedAt);
    this.onSeek?.(this.pausedAt);
    if (wasPlaying) this.play();
  }

  // Gently shift the running playback clock by deltaSongSec (positive advances
  // song time) for external backing-track drift correction (AUDIO_CONTRACT §8).
  // Clamped to +-0.5 s and ignored while paused or counting in.
  nudgeClock(deltaSongSec) {
    if (!this.playing || this.countingIn || !Number.isFinite(deltaSongSec)) return;
    const clamped = Math.max(-0.5, Math.min(0.5, deltaSongSec));
    this.ctxStart -= clamped / this.playSpeed;
    if (clamped < 0) this._resetPointers(this.time);
  }

  // True if changing to speed v involves (re)stretching audio — callers can
  // use this to decide whether to show a busy indicator.
  needsStretch(v = this.playSpeed) {
    if (Math.abs(v - 1) < 1e-6) return false;
    for (const [, s] of this.bank.sounds) {
      if (s.buffer.duration >= STRETCH_MIN_SECONDS) return true;
    }
    return false;
  }

  async setPlaySpeed(v) {
    v = Math.max(0.1, v);
    if (Math.abs(v - this.playSpeed) < 1e-9) return;
    const wasPlaying = this.playing;
    const t = this.countingIn ? this._countIn.start : this.time;
    if (wasPlaying) this.pause({ keepOutput: true });
    this.playSpeed = v;
    this.onSpeed?.(this.playSpeed);
    const gen = this._stretchGen + 1;
    await this._prepareStretched();
    if (this._stretchGen !== gen) return; // superseded by a newer change
    if (wasPlaying) {
      this.pausedAt = Math.min(t, this.duration);
      await this.play();
    }
  }

  // Rebuild the stretched-buffer set for the current playSpeed (long sounds
  // only) and recompute the song duration.
  async _prepareStretched() {
    const gen = ++this._stretchGen;
    const speed = this.playSpeed;

    const targets = [];
    if (Math.abs(speed - 1) > 1e-6) {
      for (const [id, s] of this.bank.sounds) {
        if (s.buffer.duration >= STRETCH_MIN_SECONDS) targets.push([id, s.buffer]);
      }
    }

    const newMap = new Map();
    let done = 0;
    for (const [id, buf] of targets) {
      // Reloading the same recording at the same speed reuses its stretch.
      const cached = this._stretchCache.get(buf);
      if (cached && cached.speed === speed) {
        newMap.set(id, cached.buffer);
        done++;
        continue;
      }
      const channels = [];
      for (let ch = 0; ch < buf.numberOfChannels; ch++) channels.push(buf.getChannelData(ch).slice());
      const out = await this.stretcher.stretch(channels, buf.sampleRate, speed, (p) => {
        if (gen === this._stretchGen) this.onStretchProgress?.((done + p) / targets.length);
      });
      if (gen !== this._stretchGen) return; // superseded
      const nb = this.ctx.createBuffer(buf.numberOfChannels, out[0].length, buf.sampleRate);
      for (let ch = 0; ch < out.length; ch++) nb.copyToChannel(out[ch], ch);
      newMap.set(id, nb);
      this._stretchCache.set(buf, { speed, buffer: nb });
      done++;
      this.onStretchProgress?.(done / targets.length);
    }
    this._stretched = newMap;

    // Song length: stretched sounds still cover their original span in song
    // time; unmodified one-shots cover realDuration * speed song seconds.
    let end = this._chartEnd;
    for (const c of this.chips) {
      const s = this.bank.get(c.wav);
      if (!s) continue;
      const songLen = newMap.has(c.wav) ? s.buffer.duration : s.buffer.duration * speed;
      end = Math.max(end, c.time + songLen);
    }
    this.duration = end + 0.5;
  }

  setGroups(groups) {
    this.groups = { ...this.groups, ...groups };
    this._rebuildLanes();
  }

  // Arbitrary lane order; unknown ids are dropped, missing lanes appended in
  // default order so the chart never loses a lane.
  setLaneOrder(order) {
    const seen = new Set();
    const clean = [];
    for (const id of order || []) {
      if (LANE_DEF[id] && !seen.has(id)) { seen.add(id); clean.push(id); }
    }
    for (const id of LANE_IDS) if (!seen.has(id)) clean.push(id);
    this.laneOrder = clean;
    this._rebuildLanes();
  }

  // Per-note-type colors ({ HH: '#41c8ff', ... }); the renderer reads these
  // live, so no rebuild is needed.
  setColors(colors) {
    this.colors = { ...defaultColors(), ...colors };
    this._beamCacheKey = '';
  }

  // Display options (see defaultDisplay); read live by the renderer.
  setDisplay(display) {
    this.display = { ...defaultDisplay(), ...display };
  }

  // Canvas theme palette (see defaultCanvasTheme); frozen and cached outside
  // RAF so rendering performs zero DOM reads or gradient allocations per frame.
  setTheme(palette) {
    this.theme = Object.freeze({ ...defaultCanvasTheme(), ...(palette || {}) });
    this._hitGradKey = '';
    this._bgGradKey = '';
    this._beamCacheKey = '';
  }

  // Visual-only chart metadata for GITADORA cabinet flank HUD and Modern
  // "Now Playing" ambient stage flanks (zero audio impact).
  setChartMeta(meta) {
    this._chartMeta = meta ? Object.freeze({ ...meta }) : null;
    this._bakeAmbientArt(this._chartMeta);
  }

  // Off-RAF ambient artwork wash for Modern Music stage (AUDIO_CONTRACT §6.1).
  // Two-pass 16x16 -> 64x64 bilinear softening on reused offscreen canvases
  // produces an Apple Music ambient glow with zero ctx.filter or RAF allocations.
  _bakeAmbientArt(meta) {
    if (typeof document === 'undefined' || !meta) {
      this._ambientKey = '';
      return;
    }
    const img = meta.coverImg && meta.coverImg.complete && meta.coverImg.naturalWidth > 0 ? meta.coverImg : null;
    const hue = Number.isFinite(meta.artHue) ? Math.round(meta.artHue) : 350;
    const key = img ? `img:${img.src}|${img.naturalWidth}x${img.naturalHeight}` : `hue:${hue}`;
    if (this._ambientKey === key && this._ambientCanvas) return;
    if (!this._ambientCanvas) {
      this._ambientCanvas = document.createElement('canvas');
      this._ambientCanvas.width = 64;
      this._ambientCanvas.height = 64;
    }
    const g = this._ambientCanvas.getContext('2d');
    if (!g) return;
    g.clearRect(0, 0, 64, 64);
    if (img) {
      if (!this._ambientSmall) {
        this._ambientSmall = document.createElement('canvas');
        this._ambientSmall.width = 16;
        this._ambientSmall.height = 16;
      }
      const sg = this._ambientSmall.getContext('2d');
      if (sg) {
        sg.imageSmoothingEnabled = true;
        sg.imageSmoothingQuality = 'high';
        sg.clearRect(0, 0, 16, 16);
        sg.drawImage(img, 0, 0, 16, 16);
        g.imageSmoothingEnabled = true;
        g.imageSmoothingQuality = 'high';
        g.drawImage(this._ambientSmall, 0, 0, 64, 64);
      }
    } else {
      const h2 = (hue + 42) % 360;
      const g1 = g.createRadialGradient(14, 16, 2, 14, 16, 44);
      g1.addColorStop(0, `hsla(${hue}, 58%, 48%, 0.90)`);
      g1.addColorStop(1, `hsla(${hue}, 58%, 48%, 0)`);
      g.fillStyle = g1;
      g.fillRect(0, 0, 64, 64);
      const g2 = g.createRadialGradient(50, 46, 2, 50, 46, 42);
      g2.addColorStop(0, `hsla(${h2}, 48%, 42%, 0.75)`);
      g2.addColorStop(1, `hsla(${h2}, 48%, 42%, 0)`);
      g.fillStyle = g2;
      g.fillRect(0, 0, 64, 64);
    }
    this._ambientKey = key;
  }

  // Current live BPM at playhead (read by DAW LCD transport and GITADORA HUD).
  get currentBpm() {
    return this._bpmAt(this.time);
  }

  // DTXMania skin (skin.js Skin) or null for procedural drawing; read live
  // by the renderer, which falls back per element when an image is missing.
  setSkin(skin) {
    this.skin = skin || null;
    this._fx.length = 0;
  }

  // Display-audio offsets in seconds; only the renderer's clock shifts, audio
  // scheduling is untouched. globalSec is real time, chartSec is song time.
  setOffset(globalSec, chartSec = 0) {
    this.globalOffset = globalSec;
    this.chartOffset = chartSec;
  }

  // Effective display offset in song seconds. Global offset compensates
  // real-time audio latency, so it scales with playSpeed; chart offset
  // corrects chart-vs-recording misalignment, which lives in song time.
  get offset() {
    return this.globalOffset * this.playSpeed + this.chartOffset;
  }

  setTabPos(pos) {
    this.tabPos = pos === 'top' || pos === 'bottom' || pos === 'left' || pos === 'right' ? pos : 'off';
    if (this.tabPos === 'off') this.canvas.style.cursor = '';
  }

  setTabZoom(z) {
    this.tabZoom = Math.max(0.25, Math.min(4, z));
  }

  _tabPps() {
    return TAB_PPS * this.tabZoom;
  }

  _isModernStage() {
    return !!this.theme.ambientArt && this.theme.stageStyle !== 'gitadora';
  }

  _padBand() {
    if (this.theme.stageStyle === 'gitadora') return 118;
    if (!this._isModernStage()) return 78;
    // Modern stage runs full-bleed behind floating frosted .player-top and
    // .transport bars: reserve clearance unless a horizontal Tab strip already
    // offsets that edge.
    const narrow = this._cssW > 0 && this._cssW <= 640;
    const horizBot = this.tabPos === 'bottom' || ((this.tabPos === 'left' || this.tabPos === 'right') && this._cssW < 540);
    if (this.display.reverse) return this.tabPos === 'top' ? 58 : (narrow ? 114 : 122);
    return horizBot ? 58 : (narrow ? 156 : 148);
  }

  _hitY(y0, y1) {
    const padBand = this._padBand();
    return this.display.reverse ? y0 + padBand : y1 - padBand;
  }

  // Map canvas CSS pointer coordinates into the tab strip's local frame
  // (lx along the time axis, ly across the 5-line staff depth 0..TAB_STRIP_H).
  // In vertical side mode (90°-rotated), normal scroll maps local +lx UP the
  // screen so future notes sit above hitY and fall downward in lockstep with
  // the highway; reverse scroll maps local +lx DOWN the screen.
  _tabLocalXY(r, ox, oy) {
    if (!r.vertical) return { lx: ox - r.left, ly: oy - r.top };
    if (!this.display.reverse) return { lx: (r.top + r.h) - oy, ly: ox - r.left };
    return { lx: oy - r.top, ly: (r.left + r.w) - ox };
  }

  // Local time-axis position of the playhead. In vertical side mode this aligns
  // pixel-for-pixel with the highway judgement line hitY.
  _tabPlayheadLocalX(r) {
    if (!r.vertical) return Math.round(r.w * 0.25);
    const hitY = this._hitY(0, this._cssH);
    return this.display.reverse ? (hitY - r.top) : ((r.top + r.h) - hitY);
  }

  // Song time under local time-axis coordinate lx, honoring paused-view scroll.
  _tabTimeAt(lx, r = this._tabRegion()) {
    const now = Math.min(this.time - this.offset, this.duration);
    const viewT = now + this._tabScroll;
    const phX = r ? this._tabPlayheadLocalX(r) : this._cssW * 0.25;
    return viewT + (lx - phX) / this._tabPps();
  }

  // Local time-axis coordinate of song time t in the tab strip's current view.
  _tabLocalXOf(t, r = this._tabRegion()) {
    const now = Math.min(this.time - this.offset, this.duration);
    const phX = r ? this._tabPlayheadLocalX(r) : this._cssW * 0.25;
    return phX + (t - (now + this._tabScroll)) * this._tabPps();
  }

  // In foot-edit mode: the editable note (kick, hi-hat or pedal) drawn
  // nearest to local (lx, ly) in the tab strip, or null.
  _editChipAt(lx, ly, r = this._tabRegion()) {
    if (!this.editFeet || this.playing || !r) return null;
    const staffTop = 60;
    const t = this._tabTimeAt(lx, r);
    const cols = this._tab.cols;
    const reach = 9 / this._tabPps();
    let best = null, bestD = Infinity;
    for (let i = Math.max(0, lowerBound(cols, t - reach)); i < cols.length && cols[i].time <= t + reach; i++) {
      const dx = this._tabLocalXOf(cols[i].time, r) - lx;
      for (const n of [...cols[i].hands, ...cols[i].feet]) {
        if (!EDITABLE_CH.has(n.ch)) continue;
        const dy = staffTop + (n.p * TAB_GAP) / 2 - ly;
        const d = Math.hypot(dx, dy);
        if (d < bestD && Math.abs(dy) <= TAB_GAP) { best = n.chip; bestD = d; }
      }
    }
    return best;
  }

  _clampTabScroll() {
    const now = Math.min(this.time - this.offset, this.duration);
    this._tabScroll = Math.max(-now - 1, Math.min(this.duration - now + 1, this._tabScroll));
  }

  // Measure-snapped loop between two song times (either order).
  _loopFromTimes(t1, t2, enabled = true) {
    const idxOf = (t) => {
      let i = lowerBound(this.bars, Math.max(0, t) + 1e-9) - 1;
      return Math.max(0, Math.min(i, this.bars.length - 1));
    };
    this.setLoop(idxOf(Math.min(t1, t2)), idxOf(Math.max(t1, t2)), enabled);
  }

  // 'start' | 'end' when local lx is within grabbing range of a loop edge.
  _loopEdgeAt(lx, range = 7, r = this._tabRegion()) {
    if (!this.loop || this.playing || !r) return null;
    if (Math.abs(lx - this._tabLocalXOf(this.loop.startTime, r)) <= range) return 'start';
    if (Math.abs(lx - this._tabLocalXOf(this.loop.endTime, r)) <= range) return 'end';
    return null;
  }

  // Tab strip rectangle in CSS px, or null when hidden / canvas too short.
  // Supports 'bottom', 'top', and true 90°-rotated sideways 'right' / 'left'
  // panes (falling back cleanly to 'bottom' when the canvas is narrower than 540px).
  _tabRegion() {
    if (this.tabPos === 'off') return null;
    const W = this._cssW, H = this._cssH;
    if (!W || !H) return null;
    if ((this.tabPos === 'left' || this.tabPos === 'right') && W >= 540) {
      return {
        left: this.tabPos === 'left' ? 0 : W - TAB_STRIP_H,
        top: 0,
        w: TAB_STRIP_H,
        h: H,
        side: this.tabPos,
        vertical: true,
      };
    }
    if (H < TAB_STRIP_H + 160) return null;
    const side = this.tabPos === 'top' ? 'top' : 'bottom';
    const modern = this._isModernStage();
    const narrow = W <= 640;
    const topInset = modern ? (narrow ? 64 : 72) : 0;
    const botInset = modern ? (narrow ? 104 : 94) : 0;
    const top = side === 'top' ? topInset : H - botInset - TAB_STRIP_H;
    return { left: 0, top, w: W, h: TAB_STRIP_H, side, vertical: false };
  }

  // Practice loop over whole measures (bar indices, inclusive). A disabled
  // loop keeps its region (drawn grey) but does not affect playback.
  setLoop(startIdx, endIdx, enabled = true) {
    const last = this.bars.length - 1;
    if (last < 0) return;
    const a = Math.max(0, Math.min(startIdx, last));
    const b = Math.max(a, Math.min(endIdx, last));
    this.loop = {
      startIdx: a,
      endIdx: b,
      startNum: this.bars[a].num,
      endNum: this.bars[b].num,
      startTime: this.bars[a].time,
      endTime: this.bars[b + 1]?.time ?? this.duration,
      enabled,
    };
    this.onLoopChange?.(this.loop);
  }

  toggleLoop() {
    if (!this.loop) return;
    this.loop = { ...this.loop, enabled: !this.loop.enabled };
    this.onLoopChange?.(this.loop);
  }

  clearLoop() {
    this.loop = null;
    this.onLoopChange?.(null);
  }

  // Completely hide individual lanes (their chips are not drawn; audio is
  // unaffected).
  setHiddenLanes(ids) {
    this.hiddenLanes = new Set(ids);
    this._rebuildLanes();
  }

  setVolume(v) { this.master.gain.value = v; }
  setNotesVolume(v) { this.noteGain.gain.value = v; }
  setBgmVolume(v) { this.autoGain.gain.value = v; }

  stopAudio() {
    for (const src of this._sources) {
      try { src.stop(); } catch { /* already stopped */ }
    }
    this._sources.clear();
    this._activeByWav.clear();
    this._activeHH.clear();
  }

  destroy() {
    this.pause();
    cancelAnimationFrame(this._raf);
    this._ro.disconnect();
    document.removeEventListener('visibilitychange', this._onVisible);
    navigator.mediaDevices?.removeEventListener?.('devicechange', this._onDeviceChange);
    clearTimeout(this._releaseTimer);
    this.ctx.close();
  }

  _rebuildLanes() {
    // Lanes folded into another lane by grouping redirect their chips there;
    // user-hidden lanes simply drop theirs. Shared with the static chart viewer.
    const { lanes, chToLane } = buildLanes({
      laneOrder: this.laneOrder,
      groups: this.groups,
      hiddenLanes: this.hiddenLanes,
    });
    this.lanes = lanes;
    this.chToLane = chToLane;

    this.notes = [];
    for (const c of this.chips) {
      if (!c.visible) continue;
      const lane = this.chToLane.get(c.ch);
      if (lane !== undefined) this.notes.push({ time: c.time, lane, ch: c.ch });
    }
    this._laneFlash = new Array(this.lanes.length).fill(-Infinity);
    this._laneFlashColor = new Array(this.lanes.length).fill(null);
    this._resetPointers(this.playing ? this.time : this.pausedAt);
  }

  // Precompute notation columns (simultaneous chips) and beam groups.
  // Beaming: hands and feet are grouped per beat; adjacent columns closer
  // than a 16th get a double beam, up to a dotted-8th gap a single beam.
  _buildTab() {
    const cols = [];
    let cur = null;
    for (const c of this.chips) {
      if (!c.visible) continue;
      const hp = TAB_HANDS.get(c.ch);
      const fp = TAB_FEET.get(c.ch);
      if (hp === undefined && fp === undefined) continue;
      if (!cur || c.time - cur.time > 1e-4) {
        cur = { time: c.time, hands: [], feet: [] };
        cols.push(cur);
      }
      if (hp !== undefined) cur.hands.push({ ch: c.ch, p: hp, chip: c });
      else cur.feet.push({ ch: c.ch, p: fp, chip: c });
    }

    // Beat boundaries = measure starts + beat lines.
    const bounds = [...this.bars.map((b) => b.time), ...this.beats.map((b) => b.time)]
      .sort((a, b) => a - b);
    const beatIdx = (t) => {
      let lo = 0, hi = bounds.length;
      while (lo < hi) {
        const mid = (lo + hi) >> 1;
        if (bounds[mid] <= t + 1e-9) lo = mid + 1;
        else hi = mid;
      }
      return lo - 1;
    };
    const beatDur = (bi) =>
      (bi >= 0 && bi + 1 < bounds.length) ? bounds[bi + 1] - bounds[bi]
        : (bounds.length > 1 ? bounds[bounds.length - 1] - bounds[bounds.length - 2] : 0.5);

    const groups = [];
    for (const voice of ['hands', 'feet']) {
      let g = null;
      for (let i = 0; i < cols.length; i++) {
        if (!cols[i][voice].length) continue;
        const bi = beatIdx(cols[i].time);
        if (g && g.beat === bi) {
          const prev = cols[g.cols[g.cols.length - 1]].time;
          const gap = cols[i].time - prev;
          const D = beatDur(bi);
          if (gap <= 0.751 * D) {
            g.pairBeams.push(gap <= 0.26 * D ? 2 : 1);
            g.cols.push(i);
            continue;
          }
        }
        g = { voice, beat: bi, cols: [i], pairBeams: [], start: cols[i].time };
        groups.push(g);
      }
    }
    groups.sort((a, b) => a.start - b.start);
    this._tab = { cols, groups };
  }

  _resetPointers(t) {
    // The flash pointer tracks the (offset-shifted) display clock.
    this._visIdx = lowerBound(this.notes, t - this.offset);
    this._laneFlash.fill(-Infinity);
    this._fx.length = 0;
  }

  _tick() {
    const now = this.time;
    if (this.loop?.enabled && now >= this.loop.endTime - 0.005) {
      this._restartLoop();
      return;
    }
    if (this._countIn && now >= this._countIn.start) this._countIn = null;
    if (now >= this.duration) {
      this.pause();
      this.pausedAt = this.duration;
      this.onEnded?.();
      return;
    }
    // Lookahead is real time; convert to song time.
    const horizon = now + LOOKAHEAD * this.playSpeed;
    while (this._schedIdx < this.chips.length && this.chips[this._schedIdx].time < horizon) {
      const c = this.chips[this._schedIdx++];
      this._playChip(c, this.ctxStart + (c.time - this.startOffset) / this.playSpeed, 0);
    }
    const ic = this._introOn ? this._intro?.clicks : null;
    while (ic && this._clickIdx < ic.length && ic[this._clickIdx].t < horizon) {
      const c = ic[this._clickIdx++];
      const when = this.ctxStart + (c.t - this.startOffset) / this.playSpeed;
      if (when >= this.ctx.currentTime - 0.02) this._playClick(when, c.accent); // never a late click
    }
    this._horizon = horizon;
  }

  // Back to the loop start for the next pass, with a count-in.
  _restartLoop() {
    this.pause({ keepOutput: true });
    this.pausedAt = Math.max(0, Math.min(this.loop.startTime, this.duration));
    this._tabScroll = 0;
    this._resetPointers(this.pausedAt);
    this.play({ countIn: 'loop' });
  }

  // Per-song count-in: { bars: 1|2|4, entry: null (Auto) | measure number },
  // or null for none. Kept across load() of the same song's charts.
  // cfg.on: { start, resume, loop } — when to count in (all by default).
  setCountIn(cfg) {
    this._ci = cfg?.bars > 0
      ? { bars: cfg.bars, entry: cfg.entry ?? null, on: { start: true, resume: true, loop: true, ...cfg.on } }
      : null;
    this._computeIntro();
    // Changed while playing: carry on from what's already scheduled, so no
    // past clicks fire. Takes full effect from the next Play.
    const ic = this._intro?.clicks || [];
    this._clickIdx = 0;
    while (this._clickIdx < ic.length && ic[this._clickIdx].t < (this.playing ? this._horizon : this.pausedAt) - 1e-6) this._clickIdx++;
  }

  _computeIntro() {
    if (!this._ci || !this.bars.length) { this._intro = null; return; }
    this._entryIdx = entryBarIndex(this.bars, this.chips, this._ci.entry);
    this._intro = introClicks(this.bars, this._entryIdx, this._ci.bars);
  }

  // Measure number (bar.num) of the bar you'd come in at with entry Auto.
  autoEntryNum() {
    return this.bars[entryBarIndex(this.bars, this.chips, null)]?.num ?? 0;
  }

  // Measure number under the playhead.
  barNumAt(t) {
    let i = 0;
    while (i + 1 < this.bars.length && this.bars[i + 1].time <= t + 1e-6) i++;
    return this.bars[i]?.num ?? 0;
  }

  setClickVolume(v) {
    this._clickVol = v;
    this.clickGain.gain.value = v;
  }

  // A short synthesized stick click (higher and louder on beat 1).
  _playClick(when, accent) {
    const at = Math.max(when, this.ctx.currentTime);
    const osc = this.ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.value = accent ? 2000 : 1400;
    const env = this.ctx.createGain();
    env.gain.setValueAtTime(0.0001, at);
    env.gain.exponentialRampToValueAtTime(accent ? 1 : 0.6, at + 0.002);
    env.gain.exponentialRampToValueAtTime(0.0001, at + 0.06);
    osc.connect(env).connect(this.clickGain);
    osc.start(at);
    osc.stop(at + 0.07);
    this._sources.add(osc);
    osc.onended = () => this._sources.delete(osc);
  }

  _playChip(chip, when, offset) {
    if (chip.slice) {
      this._playSlice(chip.slice, when, offset);
      return;
    }
    const s = this.bank.get(chip.wav);
    if (!s) return;
    const at = Math.max(when, this.ctx.currentTime);

    const src = this.ctx.createBufferSource();
    // Long sounds have a pitch-preserving stretched variant at playSpeed != 1;
    // one-shots play unmodified. Both run at playbackRate 1, so pitch never
    // changes with tempo.
    src.buffer = this._stretched.get(chip.wav) || s.buffer;
    let node = src;

    const gain = this.ctx.createGain();
    gain.gain.value = (s.volume ?? 100) / 100;
    node.connect(gain);
    node = gain;

    if (s.pan) {
      const p = this.ctx.createStereoPanner();
      p.pan.value = Math.max(-1, Math.min(1, s.pan / 100));
      node.connect(p);
      node = p;
    }
    const isNote = chip.ch >= 0x11 && chip.ch <= 0x1C;
    node.connect(isNote ? this.noteGain : this.autoGain);

    // Re-triggering the same WAV cuts off the previous instance.
    const prev = this._activeByWav.get(chip.wav);
    if (prev) {
      try { prev.stop(at); } catch { /* already stopped */ }
    }
    this._activeByWav.set(chip.wav, src);

    // Hi-hat choke: close/open/left-pedal silence each other.
    if (HH_GROUP.has(chip.ch)) {
      for (const [wav, other] of this._activeHH) {
        if (wav !== chip.wav) {
          try { other.stop(at); } catch { /* already stopped */ }
        }
      }
      this._activeHH.clear();
      this._activeHH.set(chip.wav, src);
    }

    this._sources.add(src);
    src.onended = () => {
      this._sources.delete(src);
      if (this._activeByWav.get(chip.wav) === src) this._activeByWav.delete(chip.wav);
      if (this._activeHH.get(chip.wav) === src) this._activeHH.delete(chip.wav);
    };
    src.start(at, offset);
  }

  // A hit sliced from a separated stem. Slices end where the stem's next hit
  // starts, so they never overlap and need no cut-off or choke logic; a short
  // ramp at the end avoids a click. Like other one-shots they play at rate 1
  // whatever the play speed.
  _playSlice(slice, when, offset) {
    const buffer = this._stems?.[slice.stem];
    const dur = slice.len - offset;
    if (!buffer || dur <= 0.002) return;
    const at = Math.max(when, this.ctx.currentTime);
    const src = this.ctx.createBufferSource();
    src.buffer = buffer;
    const gain = this.ctx.createGain();
    const fade = Math.min(0.005, dur / 2);
    gain.gain.setValueAtTime(1, at + dur - fade);
    gain.gain.linearRampToValueAtTime(0, at + dur);
    src.connect(gain);
    gain.connect(this.noteGain);
    this._sources.add(src);
    src.onended = () => this._sources.delete(src);
    src.start(at, slice.off + offset, dur);
  }

  // ---- rendering ----

  _render = () => {
    this._raf = requestAnimationFrame(this._render);
    const cv = this.canvas, g = this.g;
    const dpr = window.devicePixelRatio || 1;
    const W = this._cssW, H = this._cssH;
    if (!W || !H) return;
    if (cv.width !== Math.round(W * dpr) || cv.height !== Math.round(H * dpr)) {
      cv.width = Math.round(W * dpr);
      cv.height = Math.round(H * dpr);
    }
    g.setTransform(dpr, 0, 0, dpr, 0, 0);

    const now = Math.min(this.time - this.offset, this.duration);
    const th = this.theme;

    if (th.bgBottom) {
      const bgKey = `${H}|${th.bg}|${th.bgBottom}`;
      if (this._bgGradKey !== bgKey) {
        const bgGrad = g.createLinearGradient(0, 0, 0, H);
        bgGrad.addColorStop(0, th.bg);
        bgGrad.addColorStop(1, th.bgBottom);
        this._bgGrad = bgGrad;
        this._bgGradKey = bgKey;
      }
      g.fillStyle = this._bgGrad;
    } else {
      g.fillStyle = th.bg;
    }
    g.fillRect(0, 0, W, H);
    const bg = this.skin?.bg;
    if (bg) {
      // Cover-fit the skin's play background over the canvas.
      const s = Math.max(W / bg.width, H / bg.height);
      g.drawImage(bg, (W - bg.width * s) / 2, (H - bg.height * s) / 2, bg.width * s, bg.height * s);
    } else if (th.ambientArt && this._ambientCanvas && this._ambientKey) {
      // Modern Music "Now Playing" ambient cover-art wash (zero RAF allocations).
      const isLightOuter = !!th.noteOutline;
      const s = Math.max(W / 64, H / 64) * 1.15;
      g.save();
      g.imageSmoothingEnabled = true;
      g.globalAlpha = isLightOuter ? 0.16 : 0.30;
      g.drawImage(this._ambientCanvas, (W - 64 * s) / 2, (H - 64 * s) / 2, 64 * s, 64 * s);
      g.globalAlpha = 1;
      g.fillStyle = isLightOuter ? 'rgba(248, 247, 245, 0.76)' : 'rgba(12, 12, 16, 0.68)';
      g.fillRect(0, 0, W, H);
      g.restore();
    }

    // Optional tab strip at top, bottom, left, or right; lanes take the rest.
    const region = this._tabRegion();
    let laneX0 = 0, laneW = W, laneTop = 0, laneBot = H;
    if (region) {
      if (region.side === 'top') laneTop = region.top + region.h;
      else if (region.side === 'bottom') laneBot = region.top;
      else if (region.side === 'left') { laneX0 = region.w; laneW = W - region.w; }
      else if (region.side === 'right') { laneW = region.left; }
    }

    this._renderLanes(g, laneX0, laneW, laneTop, laneBot, now);

    if (region) {
      g.save();
      g.beginPath();
      g.rect(region.left, region.top, region.w, region.h);
      g.clip();
      this._renderTab(g, region, now);
      g.restore();
      g.fillStyle = th.tabDivider;
      if (region.side === 'top') g.fillRect(0, region.top + region.h - 1, W, 1);
      else if (region.side === 'bottom') g.fillRect(0, region.top, W, 1);
      else if (region.side === 'left') g.fillRect(region.w - 1, 0, 1, H);
      else g.fillRect(region.left, 0, 1, H);
    }

    if (this._countView && this.playing && this.time < this._countView.end) this._renderCountIn(g, W, H);

    this.onFrame?.(this);
  };

  // Current BPM at song time t (visual telemetry only).
  _bpmAt(t) {
    let bpm = this._bpm0 || 120;
    const list = this._bpmChanges;
    for (let i = 0; i < list.length; i++) {
      if (list[i].time <= t + 1e-6) bpm = list[i].bpm;
      else break;
    }
    return bpm;
  }

  // The count-in beat number ("1 2 3 4"), fading over each beat.
  _renderCountIn(g, W, H) {
    const t = this.time;
    const th = this.theme;
    const { clicks, end } = this._countView;
    let i = -1;
    while (i + 1 < clicks.length && clicks[i + 1].t <= t) i++;
    if (i < 0) return;
    const c = clicks[i];
    const next = clicks[i + 1]?.t ?? end;
    const p = Math.min(1, (t - c.t) / Math.max(0.05, next - c.t));
    const size = Math.round(Math.min(W, H) * 0.2);
    g.save();
    g.globalAlpha = 1 - 0.65 * p;
    g.font = `700 ${size}px -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif`;
    g.textAlign = 'center';
    g.textBaseline = 'middle';
    g.lineWidth = Math.max(3, size / 14);
    g.strokeStyle = th.countInStroke;
    g.strokeText(String(c.beat), W / 2, H * 0.42);
    g.fillStyle = c.accent ? th.countInAccent : th.countInText;
    g.fillText(String(c.beat), W / 2, H * 0.42);
    g.restore();
  }

  // Pre-build normalized (0 -> 1) vertical CanvasGradients for upward-traveling
  // wave-crest lane beams and 64x64 offscreen radial hit-bloom sprites once per
  // color/theme change so _renderLanes allocates zero objects per frame.
  _ensureBeamGradients(g) {
    const key = `${this.theme.stageStyle}|${!!this.theme.noteOutline}|${Object.values(this.colors).join(',')}`;
    if (this._beamCacheKey === key && this._beamCoreGrad) return;
    this._beamCrestGrads.clear();
    this._hitBloomSprites.clear();
    const seen = new Set(Object.values(this.colors));
    for (const hex of seen) {
      const [r, gr, b] = parseHexRgb(hex);
      const rl = Math.min(255, Math.round(r + (255 - r) * 0.58));
      const gl = Math.min(255, Math.round(gr + (255 - gr) * 0.58));
      const bl = Math.min(255, Math.round(b + (255 - b) * 0.58));
      // 0 = trailing base tail, 1 = leading upward-traveling wave crest tip.
      const crest = g.createLinearGradient(0, 0, 0, 1);
      crest.addColorStop(0.00, `rgba(${r},${gr},${b},0.06)`);
      crest.addColorStop(0.22, `rgba(${r},${gr},${b},0.36)`);
      crest.addColorStop(0.60, `rgba(${r},${gr},${b},0.74)`);
      crest.addColorStop(0.84, `rgba(${rl},${gl},${bl},0.98)`);
      crest.addColorStop(0.94, 'rgba(255,255,255,0.86)');
      crest.addColorStop(1.00, `rgba(${r},${gr},${b},0)`);
      this._beamCrestGrads.set(hex, crest);

      // 64x64 offscreen radial starburst bloom sprite (guarded for Node tests).
      if (typeof document !== 'undefined') {
        const sc = document.createElement('canvas');
        sc.width = 64;
        sc.height = 64;
        const sg = sc.getContext('2d');
        if (sg) {
          const rg = sg.createRadialGradient(32, 32, 1, 32, 32, 31);
          rg.addColorStop(0.00, 'rgba(255,255,255,1)');
          rg.addColorStop(0.22, `rgba(${rl},${gl},${bl},0.92)`);
          rg.addColorStop(0.54, `rgba(${r},${gr},${b},0.42)`);
          rg.addColorStop(1.00, `rgba(${r},${gr},${b},0)`);
          sg.fillStyle = rg;
          sg.fillRect(0, 0, 64, 64);
          this._hitBloomSprites.set(hex, sc);
        }
      }
    }
    const core = g.createLinearGradient(0, 0, 0, 1);
    core.addColorStop(0.00, 'rgba(255,255,255,0.92)');
    core.addColorStop(0.30, 'rgba(255,255,255,0.34)');
    core.addColorStop(1.00, 'rgba(255,255,255,0)');
    this._beamCoreGrad = core;
    this._beamCacheKey = key;
  }

  // Original procedural 3D-shaded drum-pad silhouettes for Arcade Stage
  // (tilted metallic cymbals with colored rims & bells, cream-topped 3D drum
  // shells for snare/toms, angled ridged foot-pedal wedges — zero boxy frames).
  _drawPadSilhouette(g, id, cx, cy, lw, maxH, col, hit, isLight) {
    g.save();
    // Subtle hit-impact glow halo behind the struck silhouette.
    if (hit > 0.02) {
      const bloom = this._hitBloomSprites.get(col);
      if (bloom) {
        if (!isLight) g.globalCompositeOperation = 'lighter';
        g.globalAlpha = hit * (isLight ? 0.45 : 0.72);
        const bs = Math.min(lw * 1.45, maxH * 1.65);
        g.drawImage(bloom, cx - bs * 0.5, cy - bs * 0.48, bs, bs * 0.85);
        g.globalAlpha = 1;
        g.globalCompositeOperation = 'source-over';
      }
    }

    if (id === 'LC' || id === 'CY' || id === 'RD') {
      // Tilted 3D metallic silver cymbal with colored rim, sheen arc & center bell
      const rx = Math.min(lw * 0.46, maxH * 0.62, 28);
      const ry = rx * 0.44;
      const tilt = id === 'LC' ? -0.15 : 0.13;
      g.translate(cx, cy);
      g.rotate(tilt);
      // Lower metallic thickness rim
      g.beginPath();
      g.ellipse(0, 3, rx, ry, 0, 0, Math.PI * 2);
      g.fillStyle = col;
      g.globalAlpha = isLight ? 0.75 : 0.65;
      g.fill();
      g.globalAlpha = 1;
      // Top silver disc
      g.beginPath();
      g.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
      g.fillStyle = hit > 0.1 ? '#f4f8ff' : (isLight ? '#d8e2ee' : '#b2c0d4');
      g.fill();
      // Subtle tonal groove & specular wedge
      g.beginPath();
      g.ellipse(0, 0, rx * 0.72, ry * 0.72, 0, Math.PI * 1.05, Math.PI * 1.82);
      g.strokeStyle = 'rgba(255,255,255,0.68)';
      g.lineWidth = 2;
      g.stroke();
      // Colored outer ring
      g.beginPath();
      g.ellipse(0, 0, rx, ry, 0, 0, Math.PI * 2);
      g.strokeStyle = hit > 0.15 ? '#ffffff' : col;
      g.lineWidth = 2 + hit * 1.4;
      g.stroke();
      // Raised center bell dome
      g.beginPath();
      g.ellipse(0, -1, rx * 0.28, ry * 0.34, 0, 0, Math.PI * 2);
      g.fillStyle = hit > 0.1 ? '#ffffff' : '#dce6f2';
      g.fill();
      g.strokeStyle = 'rgba(20,28,42,0.55)';
      g.lineWidth = 1;
      g.stroke();
      g.beginPath();
      g.arc(0, -2, Math.max(1.4, rx * 0.08), 0, Math.PI * 2);
      g.fillStyle = '#252c3d';
      g.fill();
    } else if (id === 'HH') {
      // Stacked dual hi-hat metallic cymbals + center clutch rod
      const rx = Math.min(lw * 0.44, maxH * 0.56, 25);
      const ry = rx * 0.36;
      // Bottom cymbal
      g.beginPath();
      g.ellipse(cx, cy + 4.5, rx, ry, 0, 0, Math.PI * 2);
      g.fillStyle = isLight ? '#9fb1c7' : '#6c7c94';
      g.fill();
      g.strokeStyle = col;
      g.lineWidth = 1.6;
      g.stroke();
      // Top cymbal
      g.beginPath();
      g.ellipse(cx, cy - 1.5, rx, ry, 0, 0, Math.PI * 2);
      g.fillStyle = hit > 0.1 ? '#ffffff' : (isLight ? '#dde6f2' : '#c0cede');
      g.fill();
      g.strokeStyle = hit > 0.15 ? '#ffffff' : col;
      g.lineWidth = 2 + hit * 1.2;
      g.stroke();
      // Specular arc + bell + rod tip
      g.beginPath();
      g.ellipse(cx, cy - 1.5, rx * 0.65, ry * 0.62, 0, Math.PI * 1.1, Math.PI * 1.85);
      g.strokeStyle = 'rgba(255,255,255,0.72)';
      g.lineWidth = 1.8;
      g.stroke();
      g.beginPath();
      g.ellipse(cx, cy - 2.5, rx * 0.26, ry * 0.34, 0, 0, Math.PI * 2);
      g.fillStyle = '#e8eff8';
      g.fill();
      g.fillStyle = '#334155';
      g.fillRect(cx - 1.2, cy - 9, 2.4, 7);
    } else if (id === 'BD' || id === 'LP') {
      // Angled metallic ridged foot-pedal wedge with glowing lane-color trim
      const pw = Math.min(lw * 0.62, maxH * 0.72, 26);
      const ph = Math.min(maxH * 0.86, 40);
      const topW = pw * 0.72;
      const botW = pw * 1.04;
      const yTop = cy - ph * 0.48;
      const yBot = cy + ph * 0.48;
      // Dark underside bevel
      g.beginPath();
      g.moveTo(cx - topW * 0.5, yTop + 3);
      g.lineTo(cx + topW * 0.5, yTop + 3);
      g.lineTo(cx + botW * 0.5, yBot + 3);
      g.lineTo(cx - botW * 0.5, yBot + 3);
      g.closePath();
      g.fillStyle = col;
      g.globalAlpha = 0.62;
      g.fill();
      g.globalAlpha = 1;
      // Metallic silver footboard wedge
      g.beginPath();
      g.moveTo(cx - topW * 0.5, yTop);
      g.lineTo(cx + topW * 0.5, yTop);
      g.lineTo(cx + botW * 0.5, yBot);
      g.lineTo(cx - botW * 0.5, yBot);
      g.closePath();
      g.fillStyle = hit > 0.1 ? '#ffffff' : (isLight ? '#cbd5e1' : '#8d9cb2');
      g.fill();
      g.strokeStyle = hit > 0.15 ? '#ffffff' : col;
      g.lineWidth = 1.8 + hit * 1.2;
      g.stroke();
      // Grip ridges across footboard
      g.strokeStyle = isLight ? 'rgba(15,23,42,0.45)' : 'rgba(15,20,34,0.62)';
      g.lineWidth = 1.5;
      for (let k = 1; k <= 4; k++) {
        const f = k / 5.6;
        const ry = yTop + (yBot - yTop) * f;
        const rw = (topW + (botW - topW) * f) * 0.68;
        g.beginPath();
        g.moveTo(cx - rw * 0.5, ry);
        g.lineTo(cx + rw * 0.5, ry);
        g.stroke();
      }
      // Heel plate hinge line
      const heelY = yTop + (yBot - yTop) * 0.78;
      g.strokeStyle = col;
      g.lineWidth = 1.6;
      g.beginPath();
      g.moveTo(cx - botW * 0.44, heelY);
      g.lineTo(cx + botW * 0.44, heelY);
      g.stroke();
    } else {
      // Snare / Toms (SD, HT, LT, FT): 3D cylindrical colored shell + bright cream drumhead
      const rx = Math.min(lw * 0.43, maxH * 0.56, 25);
      const ry = rx * 0.50;
      const shellH = Math.min(13, maxH * 0.30);
      const headY = cy - shellH * 0.28;
      // Cylindrical colored drum shell
      g.beginPath();
      g.ellipse(cx, headY + shellH, rx, ry * 0.92, 0, 0, Math.PI);
      g.lineTo(cx - rx, headY);
      g.lineTo(cx + rx, headY);
      g.closePath();
      g.fillStyle = col;
      g.fill();
      // Right-side 3D shading on shell
      g.beginPath();
      g.ellipse(cx, headY + shellH, rx, ry * 0.92, 0, 0, Math.PI * 0.48);
      g.lineTo(cx + rx * 0.08, headY + ry * 0.4);
      g.lineTo(cx + rx, headY);
      g.closePath();
      g.fillStyle = 'rgba(0,0,0,0.28)';
      g.fill();
      // Chrome tension lug ticks on shell
      g.fillStyle = 'rgba(255,255,255,0.58)';
      for (const lxOff of [-0.62, 0, 0.62]) {
        g.fillRect(cx + rx * lxOff - 1, headY + ry * 0.55, 2, shellH * 0.68);
      }
      // Bright cream/white top drumhead ellipse
      g.beginPath();
      g.ellipse(cx, headY, rx, ry, 0, 0, Math.PI * 2);
      g.fillStyle = hit > 0.08 ? '#ffffff' : '#f4efe2';
      g.fill();
      // Inner subtle color bounce ring on head
      g.beginPath();
      g.ellipse(cx, headY, rx * 0.78, ry * 0.76, 0, 0, Math.PI * 2);
      g.strokeStyle = col;
      g.globalAlpha = 0.42 + hit * 0.55;
      g.lineWidth = 1.5;
      g.stroke();
      g.globalAlpha = 1;
      // Metallic chrome rim hoop
      g.beginPath();
      g.ellipse(cx, headY, rx, ry, 0, 0, Math.PI * 2);
      g.strokeStyle = hit > 0.12 ? '#ffffff' : (isLight ? '#334155' : '#dce4f0');
      g.lineWidth = 2 + hit * 1.2;
      g.stroke();
    }
    g.restore();
  }

  // Falling-notes lanes, rendered into [bandX, bandX + bandW) x [y0, y1).
  _renderLanes(g, bandX, bandW, y0, y1, now) {
    const RH = y1 - y0;
    if (RH < 40 || bandW < 80) return;
    const th = this.theme;
    const gitadora = th.stageStyle === 'gitadora';
    // Dividing by playSpeed keeps the on-screen scroll velocity constant:
    // at half tempo, notes spread out instead of crawling.
    const pps = (BASE_PPS * this.speed) / this.playSpeed;
    const disp = this.display;
    const dark = disp.dark;
    const dir = disp.reverse ? 1 : -1;      // reverse: notes scroll upward
    const padBand = this._padBand();
    const hitY = this._hitY(y0, y1);
    const span = RH - (padBand - 20);       // px of visible approach distance
    const lanes = this.lanes;

    g.save();
    g.beginPath();
    g.rect(bandX, y0, bandW, RH);
    g.clip();

    const laneWeight = (l) => (gitadora ? (PARET_WIDTHS[l.id] || l.w * 55.8) : l.w);
    const totalUnits = lanes.reduce((a, l) => a + laneWeight(l), 0) || 1;
    const chartW = gitadora
      ? Math.min(bandW - 32, Math.max(540, Math.round(bandW * 0.46)), 780)
      : Math.min(bandW - 36, 680);
    const unit = chartW / totalUnits;
    const x0 = bandX + (bandW - chartW) / 2;
    const yOf = (t) => hitY + dir * (t - now) * pps;
    const songProg = this.duration > 0 ? Math.max(0, Math.min(1, now / this.duration)) : 0;

    // Subtle measure-downbeat pulse (0..1) for current-gen Arcade rails & BPM dot.
    let barPulse = 0;
    if (gitadora && this.bars.length) {
      const bi = lowerBound(this.bars, now + 1e-6) - 1;
      if (bi >= 0) {
        const dtBar = now - this.bars[bi].time;
        if (dtBar >= 0 && dtBar < 0.25) barPulse = Math.exp(-dtBar / 0.09);
      }
    }

    let x = x0;
    const laneX = [];
    const laneW = [];
    for (const lane of lanes) {
      const lw = laneWeight(lane) * unit;
      laneX.push(x);
      laneW.push(lw);
      x += lw;
    }

    // Lane backgrounds and separators. In Dark mode (!th.noteOutline), the
    // procedural highway well is pure pitch-black (#000000) for maximum note
    // contrast; even in Light theme, DTXMania's Dark: Half and Dark: Full
    // modes ALWAYS render a pure #000000 dark lane highway well.
    const skin = this.skin;
    const isLight = !!th.noteOutline;
    const darkHighway = !isLight || dark === 'half' || dark === 'full';
    const modern = !!th.ambientArt && !gitadora;
    const DISP_FONT = '"Barlow Condensed", "DIN Condensed", ui-monospace, Menlo, sans-serif';
    if (lanes.length) {
      const opacity = Math.max(0, Math.min(100, disp.laneOpacity)) / 100;
      let procedural = false;
      if (dark === 'off') {
        for (let i = 0; i < lanes.length; i++) {
          const lw = laneW[i];
          const p = skin?.paret(lanes[i].id, !isLight);
          if (p) {
            g.globalAlpha = opacity;
            g.drawImage(p.bmp, p.sx, 0, p.sw, p.bmp.height, laneX[i], y0, lw, RH);
            g.globalAlpha = 1;
          } else {
            procedural = true;
            if (!isLight) {
              g.fillStyle = th.laneWellBg || '#000000';
              g.globalAlpha = skin?.bg ? Math.max(0.35, opacity) : 1;
              g.fillRect(laneX[i], y0, lw, RH);
              g.globalAlpha = 1;
              // Subtle 7_Paret-inspired lane texture cues on pure #000000 black
              if (gitadora) {
                const id = lanes[i].id;
                if (id === 'LP' || id === 'BD') {
                  g.strokeStyle = this.colors[id];
                  g.globalAlpha = 0.075;
                  g.lineWidth = 1;
                  g.beginPath();
                  const step = Math.max(7, lw / 6);
                  for (let sx = laneX[i] + step; sx < laneX[i] + lw - 2; sx += step) {
                    g.moveTo(Math.round(sx) + 0.5, y0);
                    g.lineTo(Math.round(sx) + 0.5, hitY);
                  }
                  g.stroke();
                  g.globalAlpha = 1;
                } else if (id === 'LC' || id === 'CY') {
                  g.strokeStyle = this.colors[id];
                  g.globalAlpha = 0.085;
                  g.lineWidth = 2;
                  g.beginPath();
                  const cxL = laneX[i] + lw * 0.5;
                  const cwL = lw * 0.34;
                  for (let cyL = y0 + 54; cyL < hitY - 24; cyL += 92) {
                    g.moveTo(cxL - cwL, cyL - 10);
                    g.lineTo(cxL, cyL + 8);
                    g.lineTo(cxL + cwL, cyL - 10);
                  }
                  g.stroke();
                  g.globalAlpha = 1;
                }
              }
            } else {
              g.fillStyle = th.laneWellBg || th.bg;
              g.fillRect(laneX[i], y0, lw, RH);
              if (th.laneFill && th.laneFillAlpha > 0) {
                g.fillStyle = th.laneFill;
                g.globalAlpha = opacity * th.laneFillAlpha;
                g.fillRect(laneX[i] + 1, y0, lw - 2, RH);
                g.globalAlpha = 1;
              }
            }
            if (th.laneAltFill && (i & 1) === 1) {
              g.fillStyle = th.laneAltFill;
              g.fillRect(laneX[i] + 1, y0, lw - 2, RH);
            }
          }
        }
      } else {
        // dark === 'half' or 'full': ALWAYS paint pure pitch-black #000000
        // highway well, even when the outer app theme is Light!
        g.fillStyle = '#000000';
        g.fillRect(x0, y0, chartW, RH);
      }
      // Subtle 1px outer frame separating the Modern highway from ambient flanks.
      if (modern && dark !== 'full') {
        g.strokeStyle = th.railColor;
        g.lineWidth = 1;
        g.beginPath();
        g.moveTo(Math.round(x0) + 0.5, y0);
        g.lineTo(Math.round(x0) + 0.5, y1);
        g.moveTo(Math.round(x0 + chartW) + 0.5, y0);
        g.lineTo(Math.round(x0 + chartW) + 0.5, y1);
        g.stroke();
      }
      // Skin panel art carries its own lane edges; only the procedural
      // fills need separator lines. In Modern, skip i=0 and i=lanes.length so
      // outer edges never double-stroke against the single railColor frame.
      if (dark === 'off' && procedural) {
        g.strokeStyle = th.laneBorder;
        g.lineWidth = 1;
        g.beginPath();
        x = x0;
        for (let i = 0; i <= lanes.length; i++) {
          if (!modern || (i > 0 && i < lanes.length)) {
            g.moveTo(Math.round(x) + 0.5, y0);
            g.lineTo(Math.round(x) + 0.5, y1);
          }
          if (i < lanes.length) x += laneW[i];
        }
        g.stroke();
      }
      // Brushed metallic cabinet side rails (skin 7_BPMbarL/R if present, else procedural).
      if (dark === 'off' && gitadora) {
        const railL = skin?.bpmRail?.('L');
        const railR = skin?.bpmRail?.('R');
        if (railL || railR) {
          const rw = 14;
          g.globalAlpha = 0.55 + barPulse * 0.45;
          if (railL) g.drawImage(railL, x0 - rw, y0, rw, RH);
          if (railR) g.drawImage(railR, x0 + chartW, y0, rw, RH);
          g.globalAlpha = 1;
        } else if (procedural) {
          const railW = 8;
          g.fillStyle = th.railBg;
          g.fillRect(x0 - railW, y0, railW, RH);
          g.fillRect(x0 + chartW, y0, railW, RH);
          // Brushed silver-chrome inner & outer trim
          g.fillStyle = th.railColor;
          g.globalAlpha = 0.65 + barPulse * 0.25;
          g.fillRect(x0 - railW, y0, 2, RH);
          g.fillRect(x0 + chartW + railW - 2, y0, 2, RH);
          g.globalAlpha = 0.32 + barPulse * 0.28;
          g.fillRect(x0 - 1.5, y0, 1.5, RH);
          g.fillRect(x0 + chartW, y0, 1.5, RH);
          g.globalAlpha = 1;
        }
      }
    }

    const tMin = now - 40 / pps;
    const tMax = now + span / pps;

    if (dark !== 'full') {
      // Beat lines (dim), then measure lines + numbers on top.
      if (disp.beatLines) {
        g.strokeStyle = darkHighway && isLight ? 'rgba(255,255,255,0.12)' : th.beatLine;
        g.lineWidth = 1;
        g.beginPath();
        for (let i = lowerBound(this.beats, tMin); i < this.beats.length; i++) {
          if (this.beats[i].time > tMax) break;
          const y = Math.round(yOf(this.beats[i].time)) + 0.5;
          g.moveTo(x0, y);
          g.lineTo(x0 + chartW, y);
        }
        g.stroke();
      }
      if (disp.barLines || disp.measureNumbers) {
        g.font = gitadora ? `600 12px ${DISP_FONT}` : '11px sans-serif';
        for (let i = lowerBound(this.bars, tMin); i < this.bars.length; i++) {
          const bar = this.bars[i];
          if (bar.time > tMax) break;
          const y = yOf(bar.time);
          if (disp.barLines) {
            g.strokeStyle = darkHighway && isLight ? 'rgba(255,255,255,0.34)' : th.barLine;
            g.beginPath();
            g.moveTo(x0, Math.round(y) + 0.5);
            g.lineTo(x0 + chartW, Math.round(y) + 0.5);
            g.stroke();
          }
          if (disp.measureNumbers) {
            g.fillStyle = th.measureText;
            g.textAlign = 'right';
            g.fillText(String(bar.num).padStart(3, '0'), x0 - (gitadora ? 14 : 8), y + 4);
          }
        }
      }
      if (disp.hitLine) {
        const hb = skin?.hitBar;
        // Overhang onto the metallic side rails only exists with Dark: Off;
        // with the rails hidden (Dark: Half) the bar stays flush to the highway.
        const over = dark === 'off' ? 6 : 0;
        const glowOver = dark === 'off' ? 7 : 0;
        const coreOver = dark === 'off' ? 5 : 0;
        if (hb) {
          // The skin hit bar is a small tile; stretch it across the lanes.
          const h = Math.max(4, Math.min(12, hb.height));
          g.drawImage(hb, x0 - over, hitY - h / 2, chartW + over * 2, h);
        } else if (modern) {
          // Modern Apple Music / Hi-Fi hit line: strictly flush inside the
          // highway [x0+1, x0+chartW-1] with a clean 2px core, soft clipped
          // vertical halo, and subtle inner edge notches (zero overhang).
          const hlCore = darkHighway && isLight ? '#fa4d5c' : th.hitLineCore;
          const hlGlow = darkHighway && isLight ? 'rgba(250,77,92,0.22)' : th.hitLineGlow;
          const halfH = 6;
          const gradKey = `m|${hitY}|${halfH}|${hlCore}|${hlGlow}`;
          if (this._hitGradKey !== gradKey) {
            const grad = g.createLinearGradient(0, hitY - halfH, 0, hitY + halfH);
            grad.addColorStop(0, 'rgba(0,0,0,0)');
            grad.addColorStop(0.5, hlGlow);
            grad.addColorStop(1, 'rgba(0,0,0,0)');
            this._hitGrad = grad;
            this._hitGradKey = gradKey;
          }
          g.fillStyle = this._hitGrad;
          g.fillRect(x0 + 1, hitY - halfH, chartW - 2, halfH * 2);
          g.fillStyle = hlCore;
          g.fillRect(x0 + 1, hitY - 1, chartW - 2, 2);
          // Crisp inner edge ticks marking the judgement plane cleanly
          g.fillRect(x0 + 1, hitY - 3, 2.5, 6);
          g.fillRect(x0 + chartW - 3.5, hitY - 3, 2.5, 6);
        } else {
          const halfH = gitadora ? 5.5 : 3;
          const hlCore = darkHighway && isLight ? (gitadora ? '#38e8ff' : '#ff5252') : th.hitLineCore;
          const hlGlow = darkHighway && isLight ? 'rgba(56,232,255,0.24)' : th.hitLineGlow;
          const gradKey = `${hitY}|${halfH}|${hlCore}|${hlGlow}`;
          if (this._hitGradKey !== gradKey) {
            const grad = g.createLinearGradient(0, hitY - halfH, 0, hitY + halfH);
            grad.addColorStop(0, hlGlow);
            grad.addColorStop(0.5, hlCore);
            grad.addColorStop(1, hlGlow);
            this._hitGrad = grad;
            this._hitGradKey = gradKey;
          }
          g.fillStyle = this._hitGrad;
          g.fillRect(x0 - glowOver, hitY - halfH, chartW + glowOver * 2, halfH * 2);
          if (gitadora) {
            g.fillStyle = hlCore;
            g.fillRect(x0 - over, hitY - 1.25, chartW + over * 2, 2.5);
            g.fillStyle = darkHighway ? '#ffffff' : '#141828';
            g.globalAlpha = darkHighway ? 0.88 : 0.42;
            g.fillRect(x0 - coreOver, hitY - 0.5, chartW + coreOver * 2, 1);
            g.globalAlpha = 1;
          }
        }
      }
    }

    // Advance the "hit" pointer for lane beams and hit blooms.
    const beamDur = gitadora ? 0.32 : 0.24;
    while (this._visIdx < this.notes.length && this.notes[this._visIdx].time <= now) {
      const n = this.notes[this._visIdx];
      const key = CH_TYPE.get(n.ch) || lanes[n.lane]?.id;
      this._laneFlash[n.lane] = n.time;
      this._laneFlashColor[n.lane] = key;
      if (disp.laneFlash && dark !== 'full') {
        if (this._fx.length >= 48) this._fx.shift();
        this._fx.push({ lane: n.lane, key, time: n.time });
      }
      this._visIdx++;
    }

    // Compact active hit events once per frame (reused for upward-traveling
    // wave-crest beams, oversized cross-lane hit bursts, wave rings & spark stars).
    const fxMaxAge = Math.max(beamDur, 0.22);
    let fxCount = 0;
    for (const fx of this._fx) {
      if (now >= fx.time && now - fx.time <= fxMaxAge) this._fx[fxCount++] = fx;
    }
    this._fx.length = fxCount;

    // Full-height additive upward-traveling lane beams:
    // 1) Imported ApproveDTX skin.flush() rendered with 'lighter' additive blend
    //    (fixes black-backed 42x128 RGB glow textures from painting dark boxes!).
    // 2) Procedural per-hit luminous wave crests sweeping 65-70% up the highway.
    if (disp.laneFlash && dark !== 'full') {
      const maxBeamH = gitadora ? Math.min(RH * 0.70, 420) : Math.min(RH * 0.44, 210);
      this._ensureBeamGradients(g);

      const skinFlushed = skin ? new Array(lanes.length).fill(false) : null;
      if (skin) {
        g.save();
        // Clip to the highway side of hitY so the flush launches cleanly out of the hit bar.
        g.beginPath();
        if (disp.reverse) g.rect(x0, hitY, chartW, Math.max(0, y1 - hitY));
        else g.rect(x0, y0, chartW, Math.max(0, hitY - y0));
        g.clip();
        if (darkHighway) g.globalCompositeOperation = 'lighter';
        for (let i = 0; i < lanes.length; i++) {
          const fl = skin.flush(lanes[i].id, disp.reverse);
          if (!fl) continue;
          skinFlushed[i] = true;
          const dt = now - this._laneFlash[i];
          if (dt < 0 || dt >= 0.28) continue;
          const lw = laneW[i];
          const u = dt / 0.28;
          // Real DTXManiaNX lane flush sprites have their bright crest at y=0
          // (normal) or y=h (reverse) and fade to alpha=0 at the tail: slide the
          // sprite smoothly upward from hitY so the bright leading wave travels up!
          const ease = 1 - (1 - u) * (1 - u);
          const fh = Math.max(fl.height * (lw / fl.width), Math.min(RH * 0.36, 210));
          const travel = Math.min(RH * 0.56, 320) * ease;
          const fy = disp.reverse ? (hitY - fh * 0.35 + travel) : (hitY - fh * 0.65 - travel);
          g.globalAlpha = Math.pow(1 - u, 1.15);
          g.drawImage(fl, laneX[i], fy, lw, fh);
        }
        g.restore();
      }

      if (fxCount) {
        g.save();
        if (modern) {
          // Clip Modern beams cleanly to the approach side of hitY so they
          // never bleed as pale rectangles over the tactile pad pills.
          g.beginPath();
          if (disp.reverse) g.rect(x0 + 1, hitY, chartW - 2, Math.max(0, y1 - hitY));
          else g.rect(x0 + 1, y0, chartW - 2, Math.max(0, hitY - y0));
          g.clip();
        }
        if (darkHighway) g.globalCompositeOperation = 'lighter';
        for (let fi = 0; fi < fxCount; fi++) {
          const fx = this._fx[fi];
          const dt = now - fx.time;
          if (dt < 0 || dt >= beamDur) continue;
          const lane = lanes[fx.lane];
          if (!lane || skinFlushed?.[fx.lane]) continue;
          const lw = laneW[fx.lane];
          const u = dt / beamDur;
          const topReach = maxBeamH * (0.14 + 0.86 * (1 - (1 - u) * (1 - u)));
          const baseLift = u > 0.36 ? maxBeamH * 0.44 * Math.pow((u - 0.36) / 0.64, 1.45) : 0;
          const spanH = Math.max(14, topReach - baseLift);
          const fade = u < 0.12
            ? 0.76 + 0.24 * (u / 0.12)
            : Math.pow(1 - (u - 0.12) / 0.88, 1.22);
          const wScale = 1 - 0.12 * u;
          const beamW = Math.max(4, (lw - 2) * wScale);
          const padX = (lw - beamW) * 0.5;
          const hex = this.colors[fx.key] || this.colors[lane.id];
          const crestGrad = this._beamCrestGrads.get(hex);

          g.save();
          g.translate(laneX[fx.lane], hitY + dir * baseLift);
          g.scale(1, dir * spanH);
          g.fillStyle = crestGrad || hex;
          g.globalAlpha = fade * (!darkHighway ? 0.42 : gitadora ? 0.86 : 0.60);
          g.fillRect(padX, 0, beamW, 1);
          g.restore();

          if (dt < 0.16) {
            const bu = dt / 0.16;
            const spineH = Math.max(12, topReach * 0.72);
            const coreW = Math.max(2, beamW * (gitadora ? 0.46 : 0.32));
            g.save();
            g.translate(laneX[fx.lane], hitY);
            g.scale(1, dir * spineH);
            g.fillStyle = this._beamCoreGrad;
            g.globalAlpha = (1 - bu) * (!darkHighway ? 0.28 : gitadora ? 0.68 : 0.36);
            g.fillRect((lw - coreW) * 0.5, 0, coreW, 1);
            g.restore();
          }
        }
        g.restore();
      }
    }

    // Notes. Chips merged in from a grouped lane keep their own color/sprite
    // and draw slightly inset so they read as "foreign" on the target lane.
    const noteH = gitadora ? 13 : 11;
    // One global animation frame for all chips, like NX's single counter.
    const chipFrame = skin ? skin.chipFrame(performance.now()) : 0;
    // During a count-in, notes before the start point don't play: dim them.
    const fadeBefore = this.countingIn ? this._countIn.start - 1e-6 : -Infinity;
    const chipOutline = !darkHighway ? th.noteOutline : null;
    for (let i = lowerBound(this.notes, tMin); i < this.notes.length; i++) {
      const n = this.notes[i];
      if (n.time > tMax) break;
      if (n.time > now) {
        const approach = (n.time - now) * pps;
        if (disp.sudden && approach > span * 0.4) continue;
        if (disp.hidden && approach < span * 0.25) continue;
      }
      if (fadeBefore > -Infinity) g.globalAlpha = n.time < fadeBefore ? 0.25 : 1;
      const y = yOf(n.time);
      const lane = lanes[n.lane];
      const fullLw = laneW[n.lane];
      const foreign = !lane.channels.includes(n.ch);
      const inset = foreign ? Math.round(fullLw * 0.12) : 0;
      const lx = laneX[n.lane] + 3 + inset;
      const lw = fullLw - 6 - inset * 2;
      const type = CH_TYPE.get(n.ch);
      const sp = skin?.chipSprite(type, chipFrame);
      if (sp) {
        const scale = lw / sp.sw;
        const dy = y - 32 * scale, dh = 64 * scale;
        if (sp.patternSy !== null) g.drawImage(sp.bmp, sp.sx, sp.patternSy, sp.sw, sp.sh, lx, dy, lw, dh);
        g.drawImage(sp.bmp, sp.sx, sp.sy, sp.sw, sp.sh, lx, dy, lw, dh);
        continue;
      }
      const color = this.colors[type] || this.colors[lane.id];
      if (modern) {
        // Modern Apple Music / Hi-Fi rounded-capsule drum chips
        const ny = y - noteH / 2;
        if (n.ch === 0x18) {
          roundRectPath(g, lx + 1.5, ny + 1, lw - 3, noteH - 2, 4.5);
          if (chipOutline) {
            g.strokeStyle = 'rgba(20, 18, 16, 0.28)';
            g.lineWidth = 3.2;
            g.stroke();
          }
          g.strokeStyle = color;
          g.lineWidth = 2.2;
          g.stroke();
        } else {
          roundRectPath(g, lx + 1, ny, lw - 2, noteH, 4.5);
          g.fillStyle = color;
          g.fill();
          // Soft top specular sheen inside the rounded capsule
          roundRectPath(g, lx + 3, ny + 1.25, Math.max(2, lw - 6), 2.5, 1.5);
          g.fillStyle = 'rgba(255, 255, 255, 0.44)';
          g.fill();
          // Subtle bottom bevel & refined hairline border in Light mode
          if (chipOutline) {
            roundRectPath(g, lx + 1.25, ny + 0.25, lw - 2.5, noteH - 0.5, 4.25);
            g.strokeStyle = 'rgba(20, 18, 16, 0.22)';
            g.lineWidth = 1;
            g.stroke();
          }
        }
      } else if (n.ch === 0x18) {
        if (chipOutline) {
          g.strokeStyle = chipOutline;
          g.lineWidth = 3.5;
          g.strokeRect(lx + 1, y - noteH / 2 + 1, lw - 2, noteH - 2);
        }
        g.strokeStyle = color;
        g.lineWidth = chipOutline ? 2 : 2.5;
        g.strokeRect(lx + 1, y - noteH / 2 + 1, lw - 2, noteH - 2);
      } else {
        g.fillStyle = color;
        g.fillRect(lx, y - noteH / 2, lw, noteH);
        if (gitadora) {
          g.fillStyle = 'rgba(255,255,255,0.68)';
          g.fillRect(lx + 2, y - noteH / 2 + 1, lw - 4, 2.5);
          g.fillStyle = 'rgba(0,0,0,0.30)';
          g.fillRect(lx, y + noteH / 2 - 2.5, lw, 2.5);
          g.fillStyle = 'rgba(255,255,255,0.88)';
          g.fillRect(lx, y - noteH / 2, 2.5, noteH);
          g.fillRect(lx + lw - 2.5, y - noteH / 2, 2.5, noteH);
        } else if (th.noteHighlight) {
          g.fillStyle = th.noteHighlight;
          g.fillRect(lx, y - noteH / 2, lw, 2);
        }
        if (chipOutline) {
          g.strokeStyle = chipOutline;
          g.lineWidth = 1.25;
          g.strokeRect(lx + 0.5, y - noteH / 2 + 0.5, lw - 1, noteH - 1);
        }
      }
    }
    if (fadeBefore > -Infinity) g.globalAlpha = 1;

    // Oversized cross-lane hit bursts (2.2x-2.6x lane width extending across
    // lane dividers): chip fire / bloom + expanding shockwave ring + radial spark stars.
    if (fxCount && disp.laneFlash && dark !== 'full') {
      g.save();
      if (darkHighway) g.globalCompositeOperation = 'lighter';
      const waveImg = skin?.wave?.();
      for (let fi = 0; fi < fxCount; fi++) {
        const fx = this._fx[fi];
        const lane = lanes[fx.lane];
        if (!lane) continue;
        const dt = now - fx.time;
        const lw = laneW[fx.lane];
        const cx = laneX[fx.lane] + lw * 0.5;
        const hex = this.colors[fx.key] || this.colors[lane.id];

        // Layer A: Chip fire sprite (128x128 over ~50px lane = ~2.4x) or radial starburst bloom
        const img = skin?.fire(fx.key);
        if (img) {
          if (dt <= 0.21) {
            const p = dt / 0.21;
            const dw = lw * (2.25 + 0.40 * Math.sin(p * Math.PI * 0.65));
            const dh = dw * (img.height / img.width);
            g.globalAlpha = 1 - p;
            g.drawImage(img, cx - dw / 2, hitY - dh / 2, dw, dh);
          }
        } else {
          const bloomDur = gitadora ? 0.19 : 0.14;
          if (dt <= bloomDur) {
            const p = dt / bloomDur;
            const inv = 1 - p;
            const bloom = this._hitBloomSprites.get(hex);
            if (bloom) {
              const bw = lw * (gitadora ? (2.25 + 0.70 * p) : (1.45 + 0.42 * p));
              const bh = (gitadora ? 44 : 26) + (gitadora ? 36 : 16) * p;
              g.globalAlpha = inv * (!darkHighway ? 0.54 : gitadora ? 0.96 : 0.70);
              g.drawImage(bloom, cx - bw * 0.5, hitY - bh * 0.5, bw, bh);
            }
            if (gitadora) {
              const sx = lw * (0.95 + 0.60 * p);
              g.fillStyle = !darkHighway ? hex : '#ffffff';
              g.globalAlpha = inv * (!darkHighway ? 0.68 : 0.92);
              g.fillRect(cx - sx, hitY - 1.75 * inv, sx * 2, 3.5 * inv);
            }
          }
        }

        // Layer B: Expanding cross-lane shockwave ring (skin.wave() or procedural ellipse)
        if ((waveImg || gitadora) && dt <= 0.19) {
          const p = dt / 0.19;
          const inv = 1 - p;
          if (waveImg) {
            const ws = lw * (0.75 + 1.65 * p);
            g.globalAlpha = inv * 0.85;
            g.drawImage(waveImg, cx - ws * 0.5, hitY - ws * 0.5, ws, ws);
          } else {
            g.strokeStyle = hex;
            g.lineWidth = 2.4 * inv;
            g.globalAlpha = inv * 0.80;
            g.beginPath();
            g.ellipse(cx, hitY, lw * (0.52 + 0.95 * p), 8 + 24 * p, 0, 0, Math.PI * 2);
            g.stroke();
          }
        }

        // Layer C: Radial flying spark stars (skin.star() or deterministic 4-pt diamonds)
        const starImg = skin?.star?.(fx.key);
        if ((starImg || gitadora) && dt <= 0.21) {
          const p = dt / 0.21;
          const inv = 1 - p;
          const count = 5;
          for (let k = 0; k < count; k++) {
            const ang = (fx.lane * 1.7 + k * 1.2566) + (k & 1 ? 0.18 : -0.18);
            const dist = lw * (0.32 + 1.22 * p);
            const sx = cx + Math.cos(ang) * dist;
            const sy = hitY + Math.sin(ang) * (dist * 0.58) + dir * (16 * p);
            const sz = (starImg ? 15 : 5.5) * (0.45 + 0.55 * inv);
            g.globalAlpha = inv * (isLight ? 0.72 : 0.92);
            if (starImg) {
              g.drawImage(starImg, sx - sz * 0.5, sy - sz * 0.5, sz, sz);
            } else {
              g.fillStyle = k === 0 ? '#ffffff' : hex;
              g.beginPath();
              g.moveTo(sx, sy - sz);
              g.lineTo(sx + sz * 0.45, sy);
              g.lineTo(sx, sy + sz);
              g.lineTo(sx - sz * 0.45, sy);
              g.closePath();
              g.fill();
            }
          }
        }
      }
      g.restore();
    }

    // Sudden / Hidden shutters in GITADORA stage (subtle translucent curtain).
    if (gitadora && dark !== 'full' && (disp.sudden || disp.hidden)) {
      const shSkin = skin?.shutter?.();
      if (disp.sudden) {
        const cutH = Math.max(0, span * 0.6);
        const sy = disp.reverse ? hitY + span * 0.4 : y0;
        if (shSkin) {
          g.globalAlpha = 0.82;
          g.drawImage(shSkin, x0, sy, chartW, cutH);
          g.globalAlpha = 1;
        } else {
          g.fillStyle = th.hudBg;
          g.fillRect(x0, sy, chartW, cutH);
          g.fillStyle = th.railColor;
          g.fillRect(x0, disp.reverse ? sy : sy + cutH - 2, chartW, 2);
        }
      }
      if (disp.hidden) {
        const cutH = Math.max(0, span * 0.25);
        const sy = disp.reverse ? hitY : hitY - cutH;
        g.fillStyle = th.hudBg;
        g.fillRect(x0, sy, chartW, cutH);
        g.fillStyle = th.railColor;
        g.fillRect(x0, disp.reverse ? sy + cutH - 2 : sy, chartW, 2);
      }
    }

    // Large flush drum pads just past the hit line (skin 7_pads.png or procedural 3D),
    // with the bottom horizontal Exciting Gauge + left-side [SPEED] box right underneath.
    const gaugeBandH = gitadora ? 34 : 0;
    const padDrawn = new Array(lanes.length).fill(false);
    // Draw the stage pad-shelf background FIRST so skin 7_pads.png sits cleanly on top!
    if (gitadora && dark === 'off') {
      const shelfY = disp.reverse ? y0 : hitY + 3;
      const shelfH = Math.max(0, (disp.reverse ? hitY - y0 : y1 - hitY) - 3);
      if (shelfH >= 28) {
        g.fillStyle = darkHighway ? 'rgba(6,8,14,0.92)' : 'rgba(241,245,252,0.86)';
        g.fillRect(x0, shelfY, chartW, shelfH);
      }
    }
    if (skin && dark !== 'full') {
      const band = (disp.reverse ? hitY - (y0 + gaugeBandH) : (y1 - gaugeBandH) - hitY) - 4;
      for (let i = 0; i < lanes.length; i++) {
        const pd = skin.pad(lanes[i].id);
        if (!pd || band < 24) continue;
        const lw = laneW[i];
        const s = Math.min(lw * 1.12, band);
        const px = laneX[i] + (lw - s) / 2;
        const py = disp.reverse ? hitY - 4 - s : hitY + 4;
        g.drawImage(pd.bmp, pd.sx, pd.sy, pd.s, pd.s, px, py, s, s);
        padDrawn[i] = true;
        const dt = now - this._laneFlash[i];
        if (dt >= 0 && dt < 0.12) {
          const pf = skin.padFlush(lanes[i].id);
          if (pf) {
            const bounce = 4 * Math.sin(Math.PI * (dt / 0.12));
            g.globalAlpha = 1 - dt / 0.12;
            g.drawImage(pf.bmp, pf.sx, pf.sy, pf.s, pf.s, px, py - bounce, s, s);
            g.globalAlpha = 1;
          }
        }
      }
    }

    if (gitadora && dark !== 'full') {
      const padZoneH = (disp.reverse ? hitY - (y0 + gaugeBandH) : (y1 - gaugeBandH) - hitY) - 2;
      if (padZoneH >= 28) {
        const silMaxH = Math.min(58, padZoneH - 14);
        const cyBase = disp.reverse
          ? hitY - Math.min(40, padZoneH * 0.54)
          : hitY + Math.min(38, padZoneH * 0.45);
        const lblY = disp.reverse
          ? y0 + gaugeBandH + 9
          : Math.min(y1 - gaugeBandH - 5, cyBase + silMaxH * 0.52 + 9);
        g.font = `700 10.5px ${DISP_FONT}`;
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        for (let i = 0; i < lanes.length; i++) {
          if (padDrawn[i]) continue;
          const lane = lanes[i];
          const lw = laneW[i];
          const cx = laneX[i] + lw * 0.5;
          const dt = now - this._laneFlash[i];
          const hit = dt >= 0 && dt < 0.15 ? 1 - dt / 0.15 : 0;
          const bounce = hit ? (disp.reverse ? -4 : 4) * Math.sin(Math.PI * (1 - hit)) : 0;
          const col = this.colors[lane.id];
          this._drawPadSilhouette(g, lane.id, cx, cyBase + bounce, lw * 1.04, silMaxH, col, hit, !darkHighway);
          g.fillStyle = darkHighway ? col : (th.labelColor || col);
          g.globalAlpha = 0.88 + hit * 0.12;
          g.fillText(lane.id, cx, lblY);
          g.globalAlpha = 1;
          padDrawn[i] = true;
        }
        g.textBaseline = 'alphabetic';
      }

      // Bottom horizontal Exciting Gauge + LEFT-side [SPEED x.x] badge (NEX+AGE / Konasute layout!)
      const gy = disp.reverse ? y0 + 5 : y1 - 30;
      const gh = 24;
      const speedW = 64;
      const gaugeX = x0 + speedW + 6;
      const gaugeW = Math.max(80, chartW - speedW - 6);
      const gaugeLevel = Math.min(1, 0.56 + 0.34 * songProg + Math.min(0.10, fxCount * 0.02));
      // Left-side chamfered [SPEED x.x] indicator
      g.fillStyle = darkHighway ? '#141822' : '#2a3178';
      g.fillRect(x0, gy, speedW, gh);
      g.strokeStyle = darkHighway ? th.railColor : '#3b4998';
      g.lineWidth = 1;
      g.strokeRect(x0 + 0.5, gy + 0.5, speedW - 1, gh - 1);
      g.font = `700 9px ${DISP_FONT}`;
      g.textAlign = 'left';
      g.fillStyle = darkHighway ? th.hudLabel : '#c7d2fe';
      g.fillText('SPEED', x0 + 6, gy + 10);
      g.font = `700 15px ${DISP_FONT}`;
      g.textAlign = 'right';
      g.fillStyle = '#ffffff';
      g.fillText(this.speed.toFixed(1), x0 + speedW - 6, gy + 20);

      // Horizontal Gold-Yellow Exciting Gauge in brushed silver-chrome casing
      const gFrame = skin?.gaugeFrame;
      const gBar = skin?.gaugeBar;
      if (gFrame && gBar) {
        g.drawImage(gFrame, gaugeX, gy - 2, gaugeW, gh + 4);
        const fillW = Math.round((gaugeW - 10) * gaugeLevel);
        if (fillW > 2) {
          g.drawImage(gBar, 0, 0, Math.round(gBar.width * gaugeLevel), gBar.height, gaugeX + 5, gy + 4, fillW, gh - 8);
        }
      } else {
        g.fillStyle = darkHighway ? '#121620' : '#eef1fa';
        g.fillRect(gaugeX, gy, gaugeW, gh);
        g.strokeStyle = darkHighway ? th.railColor : th.hudBorder;
        g.lineWidth = 1.25;
        g.strokeRect(gaugeX + 0.5, gy + 0.5, gaugeW - 1, gh - 1);
        const innerW = gaugeW - 8;
        const fillW = innerW * gaugeLevel;
        g.fillStyle = darkHighway ? '#f0c929' : th.hudAccent;
        g.globalAlpha = 0.88 + barPulse * 0.12;
        g.fillRect(gaugeX + 4, gy + 4, fillW, gh - 8);
        g.fillStyle = '#ffffff';
        g.globalAlpha = 0.28;
        g.fillRect(gaugeX + 4, gy + 4, fillW, 3);
        g.fillStyle = darkHighway ? 'rgba(0,0,0,0.34)' : 'rgba(255,255,255,0.45)';
        g.globalAlpha = 1;
        for (let t = 1; t < 16; t++) {
          g.fillRect(gaugeX + 4 + (innerW * t) / 16, gy + 4, 1, gh - 8);
        }
      }

      // Right-edge vertical Song Progress Bar hugging the highway (7_Drum_Progress_bg)
      const pTrackX = x0 + chartW + 10;
      const pTrackW = 12;
      const pTop = y0 + 42;
      const pBot = Math.max(pTop + 60, disp.reverse ? y1 - 36 : hitY);
      const pH = pBot - pTop;
      const pBg = skin?.progressBg;
      if (pBg) {
        g.drawImage(pBg, pTrackX, pTop, pTrackW, pH);
      } else {
        g.fillStyle = th.hudBg;
        g.fillRect(pTrackX, pTop, pTrackW, pH);
        g.strokeStyle = th.hudBorder;
        g.lineWidth = 1;
        g.strokeRect(pTrackX + 0.5, pTop + 0.5, pTrackW - 1, pH - 1);
      }
      const pFillH = pH * songProg;
      if (pFillH > 1) {
        g.fillStyle = th.hudAccent;
        g.globalAlpha = 0.88;
        g.fillRect(pTrackX + 2.5, pBot - pFillH, pTrackW - 5, pFillH);
        g.fillStyle = '#ffffff';
        g.globalAlpha = 1;
        g.fillRect(pTrackX + 1, pBot - pFillH - 1.5, pTrackW - 2, 3);
      }
    }

    // Lane pads / labels just past the hit line (Modern tactile keycap pills or fallback).
    if (dark === 'off') {
      if (modern) {
        const pillH = 28;
        const pillYBase = disp.reverse ? hitY - 12 - pillH : hitY + 12;
        g.font = '600 10.5px -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif';
        g.textAlign = 'center';
        g.textBaseline = 'middle';
        for (let i = 0; i < lanes.length; i++) {
          if (padDrawn[i]) continue;
          const lane = lanes[i];
          const lw = laneW[i];
          const px = laneX[i] + 3.5;
          const pw = Math.max(12, lw - 7);
          const col = this.colors[lane.id];
          const dt = now - this._laneFlash[i];
          const hit = dt >= 0 && dt < 0.16 ? 1 - dt / 0.16 : 0;
          const py = pillYBase + (hit ? (disp.reverse ? -1.5 : 1.5) * hit : 0);

          // Frosted tactile pad pill background
          roundRectPath(g, px, py, pw, pillH, 7);
          g.fillStyle = darkHighway ? 'rgba(255, 255, 255, 0.055)' : 'rgba(20, 18, 16, 0.042)';
          g.fill();
          if (hit > 0.02) {
            g.fillStyle = col;
            g.globalAlpha = hit * (darkHighway ? 0.30 : 0.22);
            g.fill();
            g.globalAlpha = 1;
          }
          g.strokeStyle = darkHighway
            ? (hit > 0.05 ? col : 'rgba(255, 255, 255, 0.11)')
            : (hit > 0.05 ? col : 'rgba(20, 18, 16, 0.10)');
          g.lineWidth = 1;
          g.stroke();

          // Crisp 3px lane-colored top accent strip inset along the hit-facing edge
          const barW = Math.max(6, pw - 10);
          const barX = px + (pw - barW) * 0.5;
          const barY = disp.reverse ? py + pillH - 4.5 : py + 2.5;
          roundRectPath(g, barX, barY, barW, 2.5, 1.25);
          g.fillStyle = col;
          g.globalAlpha = 0.72 + hit * 0.28;
          g.fill();
          g.globalAlpha = 1;

          // Clean centered drum-part label
          g.fillStyle = darkHighway
            ? (hit > 0.15 ? '#ffffff' : 'rgba(243, 243, 246, 0.80)')
            : (hit > 0.15 ? '#141418' : 'rgba(20, 20, 24, 0.76)');
          g.fillText(lane.id, px + pw * 0.5, py + pillH * 0.5 + (disp.reverse ? -1 : 1.5));
        }
        g.textBaseline = 'alphabetic';
      } else {
        g.font = 'bold 12px sans-serif';
        g.textAlign = 'center';
        const labelY = disp.reverse ? hitY - 32 : hitY + 32;
        for (let i = 0; i < lanes.length; i++) {
          if (padDrawn[i]) continue;
          const lane = lanes[i];
          g.fillStyle = th.labelColor || this.colors[lane.id];
          g.fillText(lane.id, laneX[i] + laneW[i] / 2, labelY);
        }
      }
    }

    // Subtle, restrained Konasute / NEX+AGE flanking HUD (starts below the 36px
    // floating top overlay; adapts cleanly when 90°-rotated side Tab is docked).
    const leftMargin = x0 - bandX;
    const rightMargin = (bandX + bandW) - (x0 + chartW);
    if (gitadora && dark !== 'full' && RH >= 240) {
      const clipText = (txt, maxW) => {
        if (!txt) return '';
        if (g.measureText(txt).width <= maxW) return txt;
        let s = txt;
        while (s.length > 2 && g.measureText(s + '…').width > maxW) s = s.slice(0, -1);
        return s + '…';
      };
      const cm = this._chartMeta;
      const noteProg = this.notes.length > 0 ? this._visIdx / this.notes.length : 0;

      // LEFT FLANK: Clean condensed SCORE + matte smoked-glass STATUS Panel
      if (leftMargin >= 186) {
        const panelW = Math.min(244, leftMargin - 36);
        const lxHud = bandX + Math.max(14, (leftMargin - panelW) * 0.42);
        let ly = y0 + 48;

        // Top-left metallic SCORE display
        g.font = `700 11px ${DISP_FONT}`;
        g.textAlign = 'left';
        g.fillStyle = th.hudLabel;
        g.fillText('SCORE', lxHud, ly + 10);
        g.font = `700 34px ${DISP_FONT}`;
        g.fillStyle = th.hudValue;
        const scoreStr = String(this._visIdx * 1000).padStart(7, '0');
        if (!isLight) {
          g.lineWidth = 2.5;
          g.strokeStyle = 'rgba(0,0,0,0.72)';
          g.strokeText(scoreStr, lxHud, ly + 42);
        }
        g.fillText(scoreStr, lxHud, ly + 42);
        ly += 56;

        // Matte flat frosted-style STATUS panel (1px steel hairline + thin 3px accent top bar)
        const panelH = Math.min(332, Math.max(210, y1 - ly - 24));
        g.fillStyle = th.hudBg;
        g.fillRect(lxHud, ly, panelW, panelH);
        g.strokeStyle = th.hudBorder;
        g.lineWidth = 1;
        g.strokeRect(lxHud + 0.5, ly + 0.5, panelW - 1, panelH - 1);
        g.fillStyle = th.hudAccent;
        g.fillRect(lxHud, ly, panelW, 3);
        g.font = `700 12px ${DISP_FONT}`;
        g.fillStyle = th.hudLabel;
        g.fillText('DRUMS · AUTOPLAY', lxHud + 12, ly + 22);
        g.strokeStyle = th.laneBorder;
        g.beginPath();
        g.moveTo(lxHud + 10, ly + 30);
        g.lineTo(lxHud + panelW - 10, ly + 30);
        g.stroke();

        // Telemetry rows inside panel
        let ryP = ly + 52;
        const curBpm = Math.round(this._bpmAt(now) * 10) / 10;
        const curBar = this.bars.length ? this.barNumAt(now) : 0;
        const maxBar = this.bars.length ? this.bars[this.bars.length - 1].num : 0;
        const drawStatRow = (lbl, val, accent) => {
          g.font = `600 11.5px ${DISP_FONT}`;
          g.textAlign = 'left';
          g.fillStyle = th.hudLabel;
          g.fillText(lbl, lxHud + 12, ryP);
          g.font = `700 17px ${DISP_FONT}`;
          g.textAlign = 'right';
          g.fillStyle = accent || th.hudValue;
          g.fillText(val, lxHud + panelW - 12, ryP);
          g.strokeStyle = th.laneBorder;
          g.lineWidth = 1;
          g.beginPath();
          g.moveTo(lxHud + 10, ryP + 8);
          g.lineTo(lxHud + panelW - 10, ryP + 8);
          g.stroke();
          ryP += 28;
        };
        drawStatRow('BPM', String(curBpm), th.hudAccent);
        drawStatRow('MEASURE', `${String(curBar).padStart(3, '0')} / ${String(maxBar).padStart(3, '0')}`);
        drawStatRow('NOTES', `${this._visIdx} / ${this.notes.length}`);
        drawStatRow('TEMPO', `${this.playSpeed.toFixed(2)}x`);

        // Oversized Difficulty + Level + Completion % footer inside STATUS panel
        if (ly + panelH - ryP >= 72) {
          const tierCol = cm?.tierColor || th.hudAccent;
          const badgeY = ryP + 6;
          g.fillStyle = tierCol;
          g.fillRect(lxHud + 10, badgeY, Math.min(86, panelW * 0.40), 19);
          g.font = `700 11.5px ${DISP_FONT}`;
          g.textAlign = 'left';
          g.fillStyle = '#ffffff';
          g.fillText((cm?.label || 'DRUMS').toUpperCase().slice(0, 10), lxHud + 16, badgeY + 14);

          const lvStr = String(cm?.level || '—');
          const dot = lvStr.indexOf('.');
          g.fillStyle = th.hudValue;
          const lvY = badgeY + 54;
          if (dot > 0) {
            const intPart = lvStr.slice(0, dot);
            const decPart = lvStr.slice(dot);
            g.font = `700 36px ${DISP_FONT}`;
            g.fillText(intPart, lxHud + 12, lvY);
            const iw = g.measureText(intPart).width;
            g.font = `600 22px ${DISP_FONT}`;
            g.globalAlpha = 0.85;
            g.fillText(decPart, lxHud + 13 + iw, lvY);
            g.globalAlpha = 1;
          } else {
            g.font = `700 32px ${DISP_FONT}`;
            g.fillText(lvStr, lxHud + 12, lvY);
          }

          g.font = `700 24px ${DISP_FONT}`;
          g.textAlign = 'right';
          g.fillStyle = th.hudAccent;
          g.fillText(`${(noteProg * 100).toFixed(1)}%`, lxHud + panelW - 12, lvY);
          g.textAlign = 'left';
        }
      }

      // RIGHT FLANK: Clean Condensed COMBO Counter + Tilted -9° Song Jacket + Title/Artist
      if (rightMargin >= 196) {
        const rxStart = x0 + chartW + 34;
        const availW = (bandX + bandW) - rxStart - 16;
        const rcx = rxStart + availW * 0.5;
        let ry = y0 + 50;

        // Crisp metallic condensed COMBO counter with subtle gold/accent rim
        const comboStr = String(this._visIdx);
        const comboFontSize = availW >= 220 ? 78 : 62;
        g.save();
        g.font = `700 ${comboFontSize}px ${DISP_FONT}`;
        g.textAlign = 'center';
        g.textBaseline = 'top';
        g.lineJoin = 'round';
        g.lineWidth = 5;
        g.strokeStyle = isLight ? 'rgba(255,255,255,0.92)' : 'rgba(6,8,14,0.88)';
        g.strokeText(comboStr, rcx, ry);
        g.fillStyle = isLight ? '#1e2658' : '#f4f7fc';
        g.fillText(comboStr, rcx, ry);
        g.lineWidth = 1.4;
        g.strokeStyle = th.hudAccent;
        g.strokeText(comboStr, rcx, ry);

        g.font = `700 18px ${DISP_FONT}`;
        g.lineWidth = 3;
        g.strokeStyle = isLight ? 'rgba(255,255,255,0.92)' : 'rgba(6,8,14,0.88)';
        g.strokeText('COMBO', rcx, ry + comboFontSize - 2);
        g.fillStyle = th.hudAccent;
        g.fillText('COMBO', rcx, ry + comboFontSize - 2);
        g.restore();

        ry += comboFontSize + 36;

        // Tilted -9° Square Song Jacket (real coverImg if loaded, else matte studio fallback)
        const jSize = Math.min(182, Math.max(120, Math.round(availW * 0.72)));
        if (y1 - ry >= jSize + 72) {
          const jcx = rcx;
          const jcy = ry + jSize * 0.5 + 14;
          const jpBmp = skin?.jacketPanel;
          const cov = cm?.coverImg;
          const hasCover = cov && (cov.complete ? cov.naturalWidth > 0 : cov.width > 0);
          g.save();
          g.translate(jcx, jcy);
          g.rotate(-0.145);
          // Subtle shadow
          g.fillStyle = 'rgba(0,0,0,0.40)';
          g.fillRect(-jSize * 0.5 + 5, -jSize * 0.5 + 7, jSize, jSize);
          if (hasCover) {
            const cw = cov.naturalWidth || cov.width;
            const ch = cov.naturalHeight || cov.height;
            const sc = Math.max(jSize / cw, jSize / ch);
            const dw = cw * sc, dh = ch * sc;
            g.save();
            g.beginPath();
            g.rect(-jSize * 0.5, -jSize * 0.5, jSize, jSize);
            g.clip();
            g.drawImage(cov, -dw * 0.5, -dh * 0.5, dw, dh);
            g.restore();
          } else {
            g.fillStyle = isLight ? '#2a3178' : '#161b26';
            g.fillRect(-jSize * 0.5, -jSize * 0.5, jSize, jSize);
            g.strokeStyle = th.hudBorder;
            g.lineWidth = 1.5;
            g.beginPath();
            g.arc(0, 0, jSize * 0.34, 0, Math.PI * 2);
            g.stroke();
            g.strokeStyle = th.hudAccent;
            g.globalAlpha = 0.6;
            g.beginPath();
            g.arc(0, 0, jSize * 0.28, 0, Math.PI * 2);
            g.stroke();
            g.globalAlpha = 1;
            const mono = cm?.monogram || (cm?.title ? cm.title.slice(0, 3).toUpperCase() : 'DTX');
            g.font = `700 ${Math.round(jSize * 0.28)}px ${DISP_FONT}`;
            g.textAlign = 'center';
            g.textBaseline = 'middle';
            g.fillStyle = 'rgba(244,247,252,0.92)';
            g.fillText(mono, 0, 1);
          }
          if (jpBmp) {
            g.drawImage(jpBmp, -jSize * 0.54, -jSize * 0.54, jSize * 1.08, jSize * 1.08);
          } else {
            g.strokeStyle = th.railColor;
            g.lineWidth = 1.5;
            g.strokeRect(-jSize * 0.5, -jSize * 0.5, jSize, jSize);
          }
          g.restore();

          // Clean Song Title & Artist directly under the tilted jacket
          const textY = jcy + jSize * 0.5 + 30;
          if (cm && textY + 24 < y1 - 8) {
            g.textAlign = 'center';
            g.font = '700 15px -apple-system, BlinkMacSystemFont, sans-serif';
            g.fillStyle = th.hudValue;
            g.fillText(clipText(cm.title || '', availW), rcx, textY);
            g.font = '500 12px -apple-system, BlinkMacSystemFont, sans-serif';
            g.fillStyle = th.hudLabel;
            g.fillText(clipText(cm.artist || '', availW), rcx, textY + 19);
            g.textAlign = 'left';
          }
        }
      }
    }

    g.restore();
  }

  // Drum sheet notation strip (drum-game style): a five-line staff scrolls
  // past a fixed playhead. In 'left'/'right' side mode (r.vertical === true),
  // the staff rotates 90° so staff lines run vertically and notes scroll in
  // lockstep with the drum highway, with playhead aligned pixel-for-pixel to hitY.
  _renderTab(g, r, now) {
    const vertical = !!r.vertical;
    const tabLen = vertical ? r.h : r.w;
    const tabDepth = vertical ? r.w : r.h;
    const ppsH = this._tabPps();
    const playheadX = this._tabPlayheadLocalX(r);

    // Edge auto-scroll while dragging a loop selection past either end.
    const drag = this._tabDrag;
    if ((drag?.mode === 'paint' || drag?.mode === 'resize') && !this.playing) {
      const margin = 44;
      let push = 0;
      if (drag.lastL < margin) push = drag.lastL - margin;
      else if (drag.lastL > tabLen - margin) push = drag.lastL - (tabLen - margin);
      if (push) {
        this._tabScroll += Math.max(-60, Math.min(60, push)) * 0.15 / ppsH;
        this._clampTabScroll();
        this._loopFromTimes(drag.anchorT, this._tabTimeAt(drag.lastL, r), drag.keepEnabled);
      }
    }

    if (this.playing) this._tabScroll = 0;
    const th = this.theme;
    if (th.tabBg) {
      g.fillStyle = th.tabBg;
      g.fillRect(r.left, r.top, r.w, r.h);
    }

    g.save();
    if (vertical) {
      if (!this.display.reverse) {
        g.translate(r.left, r.top + r.h);
        g.rotate(-Math.PI / 2);
      } else {
        g.translate(r.left + r.w, r.top);
        g.rotate(Math.PI / 2);
      }
    } else {
      g.translate(r.left, r.top);
    }

    const viewT = now + this._tabScroll;
    const G = TAB_GAP;
    const staffTop = 60;
    const yOfP = (p) => staffTop + (p * G) / 2;
    const xOf = (t) => playheadX + (t - viewT) * ppsH;
    const tMin = viewT - playheadX / ppsH - 0.5;
    const tMax = viewT + (tabLen - playheadX) / ppsH + 0.5;

    // Practice-loop highlight (grey while temporarily disabled). Edge
    // handles hint that the boundaries are draggable.
    if (this.loop) {
      const on = this.loop.enabled;
      const xa = Math.max(0, xOf(this.loop.startTime));
      const xb = Math.min(tabLen, xOf(this.loop.endTime));
      if (xb > xa) {
        g.fillStyle = on ? th.loopFillOn : th.loopFillOff;
        g.fillRect(xa, 4, xb - xa, tabDepth - 8);
      }
      g.fillStyle = on ? th.loopEdgeOn : th.loopEdgeOff;
      for (const x of [xOf(this.loop.startTime), xOf(this.loop.endTime)]) {
        if (x >= -8 && x <= tabLen + 8) {
          g.fillRect(Math.round(x) - 1, 4, 2, tabDepth - 8);
          g.fillRect(Math.round(x) - 3, staffTop + 2 * G - 12, 6, 24); // grip
        }
      }
    }

    // Staff lines.
    g.strokeStyle = th.tabStaff;
    g.lineWidth = 1;
    g.beginPath();
    for (let i = 0; i < 5; i++) {
      const y = Math.round(yOfP(i * 2)) + 0.5;
      g.moveTo(0, y);
      g.lineTo(tabLen, y);
    }
    g.stroke();

    // Bar lines and measure numbers (counter-rotated upright in vertical mode).
    g.font = '11px sans-serif';
    g.textAlign = 'center';
    const textCounterRot = vertical ? (this.display.reverse ? -Math.PI / 2 : Math.PI / 2) : 0;
    for (let i = lowerBound(this.bars, tMin); i < this.bars.length; i++) {
      const bar = this.bars[i];
      if (bar.time > tMax) break;
      const x = Math.round(xOf(bar.time)) + 0.5;
      g.strokeStyle = th.tabBar;
      g.beginPath();
      g.moveTo(x, yOfP(0));
      g.lineTo(x, yOfP(8));
      g.stroke();
      g.fillStyle = th.tabText;
      const numStr = String(bar.num).padStart(3, '0');
      if (vertical) {
        g.save();
        g.translate(x, yOfP(8) + 2.5 * G);
        g.rotate(textCounterRot);
        g.textBaseline = 'middle';
        g.fillText(numStr, 0, 0);
        g.restore();
      } else {
        g.fillText(numStr, x, yOfP(8) + 2.2 * G);
      }
    }
    // Beat ticks.
    if (this.display.beatLines) {
      g.strokeStyle = th.tabBeat;
      g.beginPath();
      for (let i = lowerBound(this.beats, tMin); i < this.beats.length; i++) {
        if (this.beats[i].time > tMax) break;
        const x = Math.round(xOf(this.beats[i].time)) + 0.5;
        g.moveTo(x, yOfP(0));
        g.lineTo(x, yOfP(8));
      }
      g.stroke();
    }

    // Playhead at its true song position (aligned pixel-for-pixel with hitY in vertical mode).
    const phX = xOf(now);
    if (phX >= -2 && phX <= tabLen + 2) {
      g.fillStyle = th.tabPlayhead;
      g.fillRect(Math.round(phX) - 1, 4, 2, tabDepth - (vertical ? 8 : 28));
    }

    const { cols, groups } = this._tab;

    // Note heads (with ledger lines) per column.
    const headR = 4.6;
    for (let i = lowerBound(cols, tMin); i < cols.length; i++) {
      const col = cols[i];
      if (col.time > tMax) break;
      const x = xOf(col.time);
      for (const list of [col.hands, col.feet]) {
        for (const n of list) {
          const y = yOfP(n.p);
          const color = this.colors[CH_TYPE.get(n.ch)] || th.tabFallbackNote;
          // Ledger lines above the staff for cymbal positions.
          if (n.p <= -2) {
            g.strokeStyle = th.tabLedger;
            g.lineWidth = 1;
            g.beginPath();
            for (let lp = -2; lp >= n.p; lp -= 2) {
              g.moveTo(x - 8, Math.round(yOfP(lp)) + 0.5);
              g.lineTo(x + 8, Math.round(yOfP(lp)) + 0.5);
            }
            g.stroke();
          }
          if (TAB_XHEAD.has(n.ch)) {
            g.strokeStyle = th.noteOutline ? th.tabStem : color;
            g.lineWidth = 2;
            g.beginPath();
            g.moveTo(x - headR, y - headR);
            g.lineTo(x + headR, y + headR);
            g.moveTo(x - headR, y + headR);
            g.lineTo(x + headR, y - headR);
            g.stroke();
            if (n.ch === 0x18) { // open hi-hat: small ring above
              g.beginPath();
              g.arc(x, y - G - 2, 2.6, 0, Math.PI * 2);
              g.stroke();
            }
          } else {
            g.fillStyle = color;
            g.beginPath();
            g.ellipse(x, y, headR + 0.8, headR - 0.6, -0.3, 0, Math.PI * 2);
            g.fill();
            if (th.noteOutline) {
              g.strokeStyle = th.noteOutline;
              g.lineWidth = 1;
              g.stroke();
            }
          }
          // BD and LBD share a staff position; mark the left foot while
          // feet are being edited.
          if (n.ch === 0x1C && this.editFeet) {
            g.font = 'bold 9px sans-serif';
            g.fillStyle = th.editFootBadge;
            if (vertical) {
              g.save();
              g.translate(x - headR - 5, y);
              g.rotate(textCounterRot);
              g.textAlign = 'center';
              g.textBaseline = 'middle';
              g.fillText('L', 0, 0);
              g.restore();
            } else {
              g.textAlign = 'right';
              g.fillText('L', x - headR - 2, y + 3);
            }
          }
        }
      }
    }

    // Stems and beams per group. Groups are sorted by start time and span at
    // most one beat, so start the scan a few seconds early.
    const stemLen = 2.8 * G;
    let gLo = 0, gHi = groups.length;
    while (gLo < gHi) {
      const mid = (gLo + gHi) >> 1;
      if (groups[mid].start < tMin - 8) gLo = mid + 1;
      else gHi = mid;
    }
    for (let gi = gLo; gi < groups.length; gi++) {
      const grp = groups[gi];
      if (grp.start > tMax) break;
      const lastCol = cols[grp.cols[grp.cols.length - 1]];
      if (lastCol.time < tMin) continue;
      const up = grp.voice === 'hands';
      const stemDx = up ? headR + 0.5 : -headR - 0.5;

      // Beam height: past the outermost head of the whole group.
      let extreme = up ? Infinity : -Infinity;
      for (const ci of grp.cols) {
        for (const n of cols[ci][grp.voice]) {
          const y = yOfP(n.p);
          extreme = up ? Math.min(extreme, y) : Math.max(extreme, y);
        }
      }
      const yBeam = up ? extreme - stemLen : extreme + stemLen;

      // Stems: from the innermost head of each column to the beam.
      g.strokeStyle = th.tabStem;
      g.lineWidth = 1.6;
      g.beginPath();
      const stemXs = [];
      for (const ci of grp.cols) {
        const col = cols[ci];
        let inner = up ? -Infinity : Infinity;
        for (const n of col[grp.voice]) {
          const y = yOfP(n.p);
          inner = up ? Math.max(inner, y) : Math.min(inner, y);
        }
        const sx = xOf(col.time) + stemDx;
        stemXs.push(sx);
        g.moveTo(sx, inner);
        g.lineTo(sx, yBeam);
      }
      g.stroke();

      // Beams.
      if (grp.cols.length > 1) {
        g.fillStyle = th.tabStem;
        const dirY = up ? 1 : -1;
        g.fillRect(stemXs[0] - 0.8, up ? yBeam : yBeam - 3, stemXs[stemXs.length - 1] - stemXs[0] + 1.6, 3);
        for (let k = 0; k < grp.pairBeams.length; k++) {
          if (grp.pairBeams[k] >= 2) {
            const y2 = yBeam + dirY * 5;
            g.fillRect(stemXs[k] - 0.8, up ? y2 : y2 - 3, stemXs[k + 1] - stemXs[k] + 1.6, 3);
          }
        }
      }
    }

    g.restore();

    // Draw foot-editing banner upright in screen coordinates.
    if (this.editFeet) {
      g.font = '11px sans-serif';
      g.textAlign = 'left';
      g.fillStyle = th.editHint;
      const msg = vertical
        ? (this.playing ? 'Pause to edit feet' : 'Tap kick / HH to edit')
        : (this.playing ? 'Editing feet: pause to edit'
          : 'Editing feet: tap a kick to switch feet, a hi-hat to toggle the pedal');
      g.fillText(msg, r.left + 8, r.top + 16);
    }
  }
}
