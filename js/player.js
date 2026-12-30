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
    this.hiddenLanes = new Set();
    this.lanes = [];
    this.chToLane = new Map();
    this.beats = [];

    this._schedIdx = 0;
    this._schedTimer = null;
    this._visIdx = 0;
    this._laneFlash = [];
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
      return r && e.offsetY >= r.top && e.offsetY <= r.top + r.h ? r : null;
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
      if (!inStrip(e) || !this.bars.length) return;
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

      const edge = this._loopEdgeAt(e.offsetX, touch ? 16 : 7);
      const base = { lastX: e.offsetX, startX: e.offsetX, touch, timer: 0 };
      if (edge && !this.playing) {
        this._tabDrag = { ...base, ...startResize(edge) };
      } else {
        const d = {
          ...base,
          mode: 'pending',
          anchorT: this._tabTimeAt(e.offsetX),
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
      if (!d) {
        if (e.pointerType !== 'touch') {
          canvas.style.cursor = inStrip(e)
            ? (this._loopEdgeAt(e.offsetX) ? 'ew-resize'
              : this._editChipAt(e.offsetX, e.offsetY) ? 'crosshair' : 'pointer')
            : '';
        }
        return;
      }
      d.lastX = e.offsetX;
      if (d.mode === 'pending' && Math.abs(e.offsetX - d.startX) > (d.touch ? 8 : 5)) {
        clearTimeout(d.timer);
        if (!this.playing) d.mode = d.touch ? 'pan' : 'paint';
      }
      if (d.mode === 'pan') {
        this._tabScroll = d.startScroll - (e.offsetX - d.startX) / this._tabPps();
        this._clampTabScroll();
      } else if (d.mode === 'paint' || d.mode === 'resize') {
        this._loopFromTimes(d.anchorT, this._tabTimeAt(e.offsetX), d.keepEnabled);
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
      const chip = this._editChipAt(e.offsetX, e.offsetY);
      if (chip) {
        this.onChipEdit?.(chip);
        return;
      }
      // Plain click/tap: inside the loop region toggles it; elsewhere seeks
      // to the start of the clicked measure.
      const t = this._tabTimeAt(e.offsetX);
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
      if (!inStrip(e)) return;
      e.preventDefault();
      if (e.ctrlKey || e.metaKey) { // pinch gestures arrive as ctrl+wheel
        this.setTabZoom(this.tabZoom * Math.exp(-e.deltaY * 0.0015));
        this.onTabZoom?.(this.tabZoom);
      } else if (!this.playing) {
        const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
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
  }

  // Display options (see defaultDisplay); read live by the renderer.
  setDisplay(display) {
    this.display = { ...defaultDisplay(), ...display };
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
    this.tabPos = pos === 'top' || pos === 'bottom' ? pos : 'off';
    if (this.tabPos === 'off') this.canvas.style.cursor = '';
  }

  setTabZoom(z) {
    this.tabZoom = Math.max(0.25, Math.min(4, z));
  }

  _tabPps() {
    return TAB_PPS * this.tabZoom;
  }

  // Song time under canvas x, honoring the paused-view scroll offset.
  _tabTimeAt(x) {
    const now = Math.min(this.time - this.offset, this.duration);
    const viewT = now + this._tabScroll;
    return viewT + (x - this._cssW * 0.25) / this._tabPps();
  }

  // In foot-edit mode: the editable note (kick, hi-hat or pedal) drawn
  // nearest to (x, y) in the tab strip, or null.
  _editChipAt(x, y) {
    const r = this._tabRegion();
    if (!this.editFeet || this.playing || !r) return null;
    const staffTop = Math.round(r.top + 60);
    const t = this._tabTimeAt(x);
    const cols = this._tab.cols;
    const reach = 9 / this._tabPps();
    let best = null, bestD = Infinity;
    for (let i = Math.max(0, lowerBound(cols, t - reach)); i < cols.length && cols[i].time <= t + reach; i++) {
      const dx = this._tabXOf(cols[i].time) - x;
      for (const n of [...cols[i].hands, ...cols[i].feet]) {
        if (!EDITABLE_CH.has(n.ch)) continue;
        const dy = staffTop + (n.p * TAB_GAP) / 2 - y;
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

  // Canvas x of a song time in the tab strip's current view.
  _tabXOf(t) {
    const now = Math.min(this.time - this.offset, this.duration);
    return this._cssW * 0.25 + (t - (now + this._tabScroll)) * this._tabPps();
  }

  // 'start' | 'end' when x is within grabbing range of a loop edge.
  _loopEdgeAt(x, range = 7) {
    if (!this.loop || this.playing) return null;
    if (Math.abs(x - this._tabXOf(this.loop.startTime)) <= range) return 'start';
    if (Math.abs(x - this._tabXOf(this.loop.endTime)) <= range) return 'end';
    return null;
  }

  // Tab strip rectangle in CSS px, or null when hidden / canvas too short.
  _tabRegion() {
    if (this.tabPos === 'off') return null;
    const H = this._cssH;
    if (!H || H < TAB_STRIP_H + 160) return null;
    return { top: this.tabPos === 'top' ? 0 : H - TAB_STRIP_H, h: TAB_STRIP_H };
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

    g.fillStyle = '#101018';
    g.fillRect(0, 0, W, H);
    const bg = this.skin?.bg;
    if (bg) {
      // Cover-fit the skin's play background over the canvas.
      const s = Math.max(W / bg.width, H / bg.height);
      g.drawImage(bg, (W - bg.width * s) / 2, (H - bg.height * s) / 2, bg.width * s, bg.height * s);
    }

    // Optional tab strip at the top or bottom; the lanes take the rest.
    const region = this._tabRegion();
    let laneTop = 0, laneBot = H;
    if (region) {
      if (this.tabPos === 'top') laneTop = region.h;
      else laneBot = region.top;
    }

    this._renderLanes(g, W, laneTop, laneBot, now);

    if (region) {
      g.save();
      g.beginPath();
      g.rect(0, region.top, W, region.h);
      g.clip();
      this._renderTab(g, W, region.top, region.h, now);
      g.restore();
      g.fillStyle = 'rgba(255,255,255,0.18)';
      g.fillRect(0, this.tabPos === 'top' ? region.h - 1 : region.top, W, 1);
    }

    if (this._countView && this.playing && this.time < this._countView.end) this._renderCountIn(g, W, H);

    this.onFrame?.(this);
  };

  // The count-in beat number ("1 2 3 4"), fading over each beat.
  _renderCountIn(g, W, H) {
    const t = this.time;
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
    g.strokeStyle = 'rgba(0,0,0,0.75)';
    g.strokeText(String(c.beat), W / 2, H * 0.42);
    g.fillStyle = c.accent ? '#ffd24d' : '#ffffff';
    g.fillText(String(c.beat), W / 2, H * 0.42);
    g.restore();
  }

  // Falling-notes lanes, rendered into the [y0, y1) band.
  _renderLanes(g, W, y0, y1, now) {
    const RH = y1 - y0;
    if (RH < 40) return;
    // Dividing by playSpeed keeps the on-screen scroll velocity constant:
    // at half tempo, notes spread out instead of crawling.
    const pps = (BASE_PPS * this.speed) / this.playSpeed;
    const disp = this.display;
    const dark = disp.dark;
    const dir = disp.reverse ? 1 : -1;      // reverse: notes scroll upward
    const hitY = disp.reverse ? y0 + 78 : y1 - 78;
    const span = RH - 58;                   // px of visible approach distance
    const lanes = this.lanes;

    g.save();
    g.beginPath();
    g.rect(0, y0, W, RH);
    g.clip();

    const totalUnits = lanes.reduce((a, l) => a + l.w, 0) || 1;
    const chartW = Math.min(W - 40, 680);
    const unit = chartW / totalUnits;
    const x0 = (W - chartW) / 2;
    const yOf = (t) => hitY + dir * (t - now) * pps;

    let x = x0;
    const laneX = [];
    for (const lane of lanes) {
      laneX.push(x);
      x += lane.w * unit;
    }

    // Lane backgrounds and separators (hidden in dark half/full). With a
    // skin, each lane draws its 7_Paret.png column instead; the lane opacity
    // slider ("Lane Trans") drives the panel alpha in both modes.
    const skin = this.skin;
    if (dark === 'off' && lanes.length) {
      const opacity = Math.max(0, Math.min(100, disp.laneOpacity)) / 100;
      const bgAlpha = opacity * 0.12;
      let procedural = false;
      for (let i = 0; i < lanes.length; i++) {
        const p = skin?.paret(lanes[i].id);
        if (p) {
          g.globalAlpha = opacity;
          g.drawImage(p.bmp, p.sx, 0, p.sw, p.bmp.height, laneX[i], y0, lanes[i].w * unit, RH);
          g.globalAlpha = 1;
        } else {
          procedural = true;
          g.fillStyle = `rgba(255,255,255,${bgAlpha.toFixed(4)})`;
          g.fillRect(laneX[i] + 1, y0, lanes[i].w * unit - 2, RH);
        }
      }
      // Skin panel art carries its own lane edges; only the procedural
      // fills need separator lines.
      if (procedural) {
        g.strokeStyle = 'rgba(255,255,255,0.10)';
        g.lineWidth = 1;
        g.beginPath();
        x = x0;
        for (let i = 0; i <= lanes.length; i++) {
          g.moveTo(Math.round(x) + 0.5, y0);
          g.lineTo(Math.round(x) + 0.5, y1);
          if (i < lanes.length) x += lanes[i].w * unit;
        }
        g.stroke();
      }
    }

    const tMin = now - 40 / pps;
    const tMax = now + span / pps;

    if (dark !== 'full') {
      // Beat lines (dim), then measure lines + numbers on top.
      if (disp.beatLines) {
        g.strokeStyle = 'rgba(255,255,255,0.12)';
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
        g.font = '11px sans-serif';
        for (let i = lowerBound(this.bars, tMin); i < this.bars.length; i++) {
          const bar = this.bars[i];
          if (bar.time > tMax) break;
          const y = yOf(bar.time);
          if (disp.barLines) {
            g.strokeStyle = 'rgba(255,255,255,0.35)';
            g.beginPath();
            g.moveTo(x0, Math.round(y) + 0.5);
            g.lineTo(x0 + chartW, Math.round(y) + 0.5);
            g.stroke();
          }
          if (disp.measureNumbers) {
            g.fillStyle = 'rgba(255,255,255,0.45)';
            g.textAlign = 'right';
            g.fillText(String(bar.num).padStart(3, '0'), x0 - 8, y + 4);
          }
        }
      }
      if (disp.hitLine) {
        const hb = skin?.hitBar;
        if (hb) {
          // The skin hit bar is a small tile; stretch it across the lanes.
          const h = Math.max(4, Math.min(12, hb.height));
          g.drawImage(hb, x0 - 6, hitY - h / 2, chartW + 12, h);
        } else {
          const grad = g.createLinearGradient(0, hitY - 3, 0, hitY + 3);
          grad.addColorStop(0, 'rgba(255,80,80,0.15)');
          grad.addColorStop(0.5, '#ff4d4d');
          grad.addColorStop(1, 'rgba(255,80,80,0.15)');
          g.fillStyle = grad;
          g.fillRect(x0 - 6, hitY - 3, chartW + 12, 6);
        }
      }
    }

    // Advance the "hit" pointer for lane flashes (and skin hit explosions).
    while (this._visIdx < this.notes.length && this.notes[this._visIdx].time <= now) {
      const n = this.notes[this._visIdx];
      this._laneFlash[n.lane] = n.time;
      if (skin) this._fx.push({ lane: n.lane, key: CH_TYPE.get(n.ch), time: n.time });
      this._visIdx++;
    }

    // Lane hit flashes: the skin's per-lane flush image when available,
    // otherwise the colored fill.
    if (disp.laneFlash && dark !== 'full') {
      for (let i = 0; i < lanes.length; i++) {
        const dt = now - this._laneFlash[i];
        if (dt < 0 || dt >= 0.25) continue;
        const lw = lanes[i].w * unit;
        const fl = skin?.flush(lanes[i].id, disp.reverse);
        if (fl) {
          // Rises from the hit line (NX anchors it there), fading ~0.25s.
          const fh = fl.height * (lw / fl.width);
          g.globalAlpha = 1 - dt / 0.25;
          g.drawImage(fl, laneX[i], disp.reverse ? hitY : hitY - fh, lw, fh);
          g.globalAlpha = 1;
        } else if (dt < 0.15) {
          g.fillStyle = this.colors[lanes[i].id];
          g.globalAlpha = (1 - dt / 0.15) * 0.55;
          g.fillRect(laneX[i] + 2, hitY - 26, lw - 4, 52);
          g.globalAlpha = 1;
        }
      }
    }

    // Notes. Chips merged in from a grouped lane keep their own color/sprite
    // and draw slightly inset so they read as "foreign" on the target lane.
    const noteH = 11;
    // One global animation frame for all chips, like NX's single counter.
    const chipFrame = skin ? skin.chipFrame(performance.now()) : 0;
    // During a count-in, notes before the start point don't play: dim them.
    const fadeBefore = this.countingIn ? this._countIn.start - 1e-6 : -Infinity;
    for (let i = lowerBound(this.notes, tMin); i < this.notes.length; i++) {
      const n = this.notes[i];
      if (n.time > tMax) break;
      if (n.time > now) {
        // Sudden: appear only near the line; Hidden: vanish near the line.
        const approach = (n.time - now) * pps; // px from the hit line
        if (disp.sudden && approach > span * 0.4) continue;
        if (disp.hidden && approach < span * 0.25) continue;
      }
      if (fadeBefore > -Infinity) g.globalAlpha = n.time < fadeBefore ? 0.25 : 1;
      const y = yOf(n.time);
      const lane = lanes[n.lane];
      const foreign = !lane.channels.includes(n.ch);
      const inset = foreign ? Math.round(lane.w * unit * 0.12) : 0;
      const lx = laneX[n.lane] + 3 + inset;
      const lw = lane.w * unit - 6 - inset * 2;
      const type = CH_TYPE.get(n.ch);
      const sp = skin?.chipSprite(type, chipFrame);
      if (sp) {
        // Scale the 64px-tall cell by lane width; the art inside is mostly
        // transparent glow, so the visible chip stays chip-sized.
        const scale = lw / sp.sw;
        const dy = y - 32 * scale, dh = 64 * scale;
        if (sp.patternSy !== null) g.drawImage(sp.bmp, sp.sx, sp.patternSy, sp.sw, sp.sh, lx, dy, lw, dh);
        g.drawImage(sp.bmp, sp.sx, sp.sy, sp.sw, sp.sh, lx, dy, lw, dh);
        continue;
      }
      const color = this.colors[type] || this.colors[lane.id];
      if (n.ch === 0x18) {
        // Open hi-hat: hollow note.
        g.strokeStyle = color;
        g.lineWidth = 2.5;
        g.strokeRect(lx + 1, y - noteH / 2 + 1, lw - 2, noteH - 2);
      } else {
        g.fillStyle = color;
        g.fillRect(lx, y - noteH / 2, lw, noteH);
        g.fillStyle = 'rgba(255,255,255,0.45)';
        g.fillRect(lx, y - noteH / 2, lw, 2);
      }
    }
    if (fadeBefore > -Infinity) g.globalAlpha = 1;

    // Skin hit explosions ("chip fire"), additive like NX, ~0.21s lifetime.
    if (skin) {
      let w = 0;
      for (const fx of this._fx) {
        if (now >= fx.time && now - fx.time <= 0.21) this._fx[w++] = fx;
      }
      this._fx.length = w;
      if (w && disp.laneFlash) {
        g.save();
        g.globalCompositeOperation = 'lighter';
        for (const fx of this._fx) {
          const img = skin.fire(fx.key);
          const lane = lanes[fx.lane];
          if (!img || !lane) continue;
          const p = (now - fx.time) / 0.21;
          const lw = lane.w * unit;
          const dw = lw * 1.6 * (1.2 - 0.8 * p); // expand-then-shrink ease
          const dh = dw * (img.height / img.width);
          g.globalAlpha = 1 - p;
          g.drawImage(img, laneX[fx.lane] + lw / 2 - dw / 2, hitY - dh / 2, dw, dh);
        }
        g.restore();
      }
    }

    // Skin drum pads just past the hit line, with a short lit flash + bounce
    // on hit. Suppresses the text label for lanes that show a pad.
    const padDrawn = new Array(lanes.length).fill(false);
    if (skin && dark !== 'full') {
      const band = (disp.reverse ? hitY - y0 : y1 - hitY) - 12;
      for (let i = 0; i < lanes.length; i++) {
        const pd = skin.pad(lanes[i].id);
        if (!pd || band < 24) continue;
        const lw = lanes[i].w * unit;
        const s = Math.min(lw, band);
        const px = laneX[i] + (lw - s) / 2;
        const py = disp.reverse ? hitY - 10 - s : hitY + 10;
        g.drawImage(pd.bmp, pd.sx, pd.sy, pd.s, pd.s, px, py, s, s);
        padDrawn[i] = true;
        const dt = now - this._laneFlash[i];
        if (dt >= 0 && dt < 0.11) {
          const pf = skin.padFlush(lanes[i].id);
          if (pf) {
            const bounce = 4 * Math.sin(Math.PI * (dt / 0.11));
            g.globalAlpha = 1 - dt / 0.11;
            g.drawImage(pf.bmp, pf.sx, pf.sy, pf.s, pf.s, px, py - bounce, s, s);
            g.globalAlpha = 1;
          }
        }
      }
    }

    // Lane labels sit just past the hit line.
    if (dark === 'off') {
      g.font = 'bold 12px sans-serif';
      g.textAlign = 'center';
      const labelY = disp.reverse ? hitY - 32 : hitY + 32;
      for (let i = 0; i < lanes.length; i++) {
        if (padDrawn[i]) continue; // the pad graphic identifies the lane
        const lane = lanes[i];
        g.fillStyle = this.colors[lane.id];
        g.fillText(lane.id, laneX[i] + lane.w * unit / 2, labelY);
      }
    }

    g.restore();
  }

  // Drum sheet notation strip (drum-game style): a five-line staff scrolls
  // right-to-left past a fixed playhead. Rendered into [yTop, yTop+tabH).
  _renderTab(g, W, yTop, tabH, now) {
    const ppsH = this._tabPps();
    const playheadX = Math.round(W * 0.25);

    // Edge auto-scroll while dragging a loop selection past either side.
    const drag = this._tabDrag;
    if ((drag?.mode === 'paint' || drag?.mode === 'resize') && !this.playing) {
      const margin = 44;
      let push = 0;
      if (drag.lastX < margin) push = drag.lastX - margin;
      else if (drag.lastX > W - margin) push = drag.lastX - (W - margin);
      if (push) {
        this._tabScroll += Math.max(-60, Math.min(60, push)) * 0.15 / ppsH;
        this._clampTabScroll();
        this._loopFromTimes(drag.anchorT, this._tabTimeAt(drag.lastX), drag.keepEnabled);
      }
    }

    if (this.playing) this._tabScroll = 0;
    const viewT = now + this._tabScroll;
    const G = TAB_GAP;
    const staffTop = Math.round(yTop + 60);
    const yOfP = (p) => staffTop + (p * G) / 2;
    const xOf = (t) => playheadX + (t - viewT) * ppsH;
    const tMin = viewT - playheadX / ppsH - 0.5;
    const tMax = viewT + (W - playheadX) / ppsH + 0.5;

    // Practice-loop highlight (grey while temporarily disabled). Edge
    // handles hint that the boundaries are draggable.
    if (this.loop) {
      const on = this.loop.enabled;
      const xa = Math.max(0, xOf(this.loop.startTime));
      const xb = Math.min(W, xOf(this.loop.endTime));
      if (xb > xa) {
        g.fillStyle = on ? 'rgba(77,163,255,0.10)' : 'rgba(165,165,180,0.08)';
        g.fillRect(xa, yTop + 4, xb - xa, tabH - 8);
      }
      g.fillStyle = on ? 'rgba(77,163,255,0.55)' : 'rgba(165,165,180,0.45)';
      for (const x of [xOf(this.loop.startTime), xOf(this.loop.endTime)]) {
        if (x >= -8 && x <= W + 8) {
          g.fillRect(Math.round(x) - 1, yTop + 4, 2, tabH - 8);
          g.fillRect(Math.round(x) - 3, yTop + tabH / 2 - 12, 6, 24); // grip
        }
      }
    }

    // Staff lines.
    g.strokeStyle = 'rgba(255,255,255,0.45)';
    g.lineWidth = 1;
    g.beginPath();
    for (let i = 0; i < 5; i++) {
      const y = Math.round(yOfP(i * 2)) + 0.5;
      g.moveTo(0, y);
      g.lineTo(W, y);
    }
    g.stroke();

    // Bar lines and measure numbers.
    g.font = '11px sans-serif';
    g.textAlign = 'center';
    for (let i = lowerBound(this.bars, tMin); i < this.bars.length; i++) {
      const bar = this.bars[i];
      if (bar.time > tMax) break;
      const x = Math.round(xOf(bar.time)) + 0.5;
      g.strokeStyle = 'rgba(255,255,255,0.5)';
      g.beginPath();
      g.moveTo(x, yOfP(0));
      g.lineTo(x, yOfP(8));
      g.stroke();
      g.fillStyle = 'rgba(255,255,255,0.45)';
      g.fillText(String(bar.num).padStart(3, '0'), x, yOfP(8) + 2.2 * G);
    }
    // Beat ticks.
    if (this.display.beatLines) {
      g.strokeStyle = 'rgba(255,255,255,0.15)';
      g.beginPath();
      for (let i = lowerBound(this.beats, tMin); i < this.beats.length; i++) {
        if (this.beats[i].time > tMax) break;
        const x = Math.round(xOf(this.beats[i].time)) + 0.5;
        g.moveTo(x, yOfP(0));
        g.lineTo(x, yOfP(8));
      }
      g.stroke();
    }

    // Playhead at its true song position (off-center while scrolled).
    const phX = xOf(now);
    if (phX >= -2 && phX <= W + 2) {
      g.fillStyle = '#ff4d4d';
      g.fillRect(Math.round(phX) - 1, yTop + 4, 2, tabH - 28);
    }

    if (this.editFeet) {
      g.font = '11px sans-serif';
      g.textAlign = 'left';
      g.fillStyle = 'rgba(255,200,90,0.85)';
      g.fillText(this.playing ? 'Editing feet: pause to edit'
        : 'Editing feet: tap a kick to switch feet, a hi-hat to toggle the pedal', 8, yTop + 16);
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
          const color = this.colors[CH_TYPE.get(n.ch)] || '#fff';
          // Ledger lines above the staff for cymbal positions.
          if (n.p <= -2) {
            g.strokeStyle = 'rgba(255,255,255,0.4)';
            g.lineWidth = 1;
            g.beginPath();
            for (let lp = -2; lp >= n.p; lp -= 2) {
              g.moveTo(x - 8, Math.round(yOfP(lp)) + 0.5);
              g.lineTo(x + 8, Math.round(yOfP(lp)) + 0.5);
            }
            g.stroke();
          }
          if (TAB_XHEAD.has(n.ch)) {
            g.strokeStyle = color;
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
          }
          // BD and LBD share a staff position; mark the left foot while
          // feet are being edited.
          if (n.ch === 0x1C && this.editFeet) {
            g.font = 'bold 9px sans-serif';
            g.textAlign = 'right';
            g.fillStyle = 'rgba(255,200,90,0.95)';
            g.fillText('L', x - headR - 2, y + 3);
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
      g.strokeStyle = 'rgba(235,235,245,0.9)';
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
        g.fillStyle = 'rgba(235,235,245,0.9)';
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
  }
}
