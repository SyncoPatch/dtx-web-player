// Offline chart quality scoring (js/quality-core.js, AUDIO_CONTRACT §9):
// chart selection, .dtx metadata harvest, stars, and end-to-end scoring on
// synthesized SR = 22050 drum recordings.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SR } from '../js/align-core.js';
import { parseDTX } from '../js/dtx.js';
import { pickHardestChart, extractPackageMeta, scoreToStars, evaluateChartQuality, detectAudioMode } from '../js/quality-core.js';

// ---- fixtures ----

const B36 = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const id36 = (n) => B36[Math.floor(n / 36)] + B36[n % 36];
const SLOTS = 240; // per bar: divisible by 8, 12, 16, 20, 48

const BAR_S = 2; // 4/4 at 120 BPM
const BD = 0x13, SD = 0x12, HHC = 0x11, HHO = 0x18, HT = 0x14, CY = 0x16;
const KIND = { [BD]: 'kick', [SD]: 'snare', [HT]: 'snare', [HHC]: 'hh', [HHO]: 'hh', [CY]: 'hh' };

// notes: [{ bar, pos (0..1), ch, wav? }]. Default wav ids: one per channel.
// The BGM (#WAV01) starts at bar 0, so chart time == recording time.
function dtxText(notes, { level = 50, bgm = 'bgm.ogg', wavFile = (id) => `drum${id}.wav`, header = '' } = {}) {
  const lines = ['#TITLE: Fixture', '#BPM: 120', `#DLEVEL: ${level}`];
  if (header) lines.push(header);
  if (bgm) lines.push(`#WAV01: ${bgm}`, '#00001: 01');
  const wavIds = new Set();
  const rows = new Map(); // "bar|ch" -> slot array
  for (const n of notes) {
    const wav = n.wav ?? n.ch; // channel-numbered default wav ids (0x11..0x1C)
    wavIds.add(wav);
    const key = `${n.bar}|${n.ch}`;
    if (!rows.has(key)) rows.set(key, new Array(SLOTS).fill('00'));
    rows.get(key)[Math.round(n.pos * SLOTS) % SLOTS] = id36(wav);
  }
  for (const id of [...wavIds].sort((a, b) => a - b)) lines.push(`#WAV${id36(id)}: ${wavFile(id)}`);
  for (const [key, slots] of rows) {
    const [bar, ch] = key.split('|').map(Number);
    lines.push(`#${String(bar).padStart(3, '0')}${ch.toString(16).toUpperCase().padStart(2, '0')}: ${slots.join('')}`);
  }
  return lines.join('\n');
}

// Kick on 1 / 3 (+ the "and" of 2), snare on 2 / 4, eighth closed hats,
// open hat on the last eighth of every 4th bar, crash every 8 bars.
function groove(firstBar, lastBar) {
  const notes = [];
  for (let bar = firstBar; bar <= lastBar; bar++) {
    for (let e = 0; e < 8; e++) {
      const open = bar % 4 === 3 && e === 7;
      if (!(bar % 8 === 1 && e === 0)) notes.push({ bar, pos: e / 8, ch: open ? HHO : HHC });
    }
    if (bar % 8 === 1) notes.push({ bar, pos: 0, ch: CY });
    notes.push({ bar, pos: 0, ch: BD }, { bar, pos: 0.375, ch: BD }, { bar, pos: 0.5, ch: BD });
    notes.push({ bar, pos: 0.25, ch: SD }, { bar, pos: 0.75, ch: SD });
  }
  return notes;
}

// Synthesize a drum recording: low sine kicks, noisy snares, high-passed noise hats,
// over a quiet noise floor. hits: [{ t, kind }].
function render(hits, seconds) {
  const out = new Float32Array(Math.round(seconds * SR));
  let seed = 11;
  const noise = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 31) - 1;
  for (let i = 0; i < out.length; i++) out[i] = 0.003 * noise();
  for (const h of hits) {
    const s0 = Math.round(h.t * SR);
    if (s0 < 0) continue;
    let prev = 0;
    for (let i = 0; i < 0.15 * SR && s0 + i < out.length; i++) {
      const t = i / SR;
      let v;
      if (h.kind === 'kick') v = Math.sin(2 * Math.PI * 60 * t) * Math.exp(-t / 0.06);
      else if (h.kind === 'snare') v = (0.6 * noise() + 0.4 * Math.sin(2 * Math.PI * 220 * t)) * Math.exp(-t / 0.04);
      else { const x = noise(); v = (x - prev) * 0.5 * Math.exp(-t / 0.015); prev = x; }
      out[s0 + i] += 0.5 * v;
    }
  }
  return out;
}

const hitsOf = (notes, shiftS = 0) => notes.map((n) => ({ t: (n.bar + n.pos) * BAR_S + shiftS, kind: KIND[n.ch] }));
const SONG_S = 60;
const FULL = groove(1, 28);                    // notes 2 s .. 58 s
const AUDIO = render(hitsOf(FULL), SONG_S);    // the "real" song every chart is checked against
const files = (dtx, extra = []) => [...[...dtx.wavs.values()].map((w) => w.file), ...extra];

function evaluate(notes, { audio = AUDIO, opts = {}, ...rest } = {}) {
  const dtx = parseDTX(dtxText(notes, opts));
  return evaluateChartQuality({
    dtx,
    bgmSamples: audio,
    bgmStartS: 0,
    bgmDurationS: audio ? audio.length / SR : null,
    archiveFiles: files(dtx),
    chartPath: 'song/mas.dtx',
    ...rest,
  });
}

// Small hand-made dtx objects for selection / metadata tests.
const chipsOf = (n) => Array.from({ length: n }, (_, i) => ({ time: i * 0.25, ch: i % 2 ? SD : BD, visible: true }));
const fakeDtx = (extra) => ({ chips: chipsOf(40), wavs: new Map(), level: null, ...extra });

// ---- chart selection & metadata ----

test('pickHardestChart: highest level wins, ties go to the busier chart, empty charts are skipped', () => {
  const bsc = { path: 'bas.dtx', dtx: fakeDtx({ level: 35 }) };
  const adv = { path: 'adv.dtx', dtx: fakeDtx({ level: 58 }) };
  const mas = { path: 'mas.dtx', dtx: fakeDtx({ level: 8.6 }) }; // 0–10 scale is normalized too
  assert.equal(pickHardestChart([bsc, mas, adv]), mas);

  const sparse = { path: 'a.dtx', dtx: fakeDtx({ level: 70, chips: chipsOf(20) }) };
  const busy = { path: 'b.dtx', dtx: fakeDtx({ level: 70, chips: chipsOf(60) }) };
  assert.equal(pickHardestChart([sparse, busy]), busy);

  const empty = { path: 'real.dtx', dtx: fakeDtx({ level: 99, chips: [] }) };
  const hidden = { path: 'x.dtx', dtx: fakeDtx({ level: 95, chips: chipsOf(30).map((c) => ({ ...c, visible: false })) }) };
  assert.equal(pickHardestChart([empty, hidden, bsc, { path: 'none.dtx', dtx: null }]), bsc);
  assert.equal(pickHardestChart([empty]), null);
  assert.equal(pickHardestChart([]), null);
});

test('extractPackageMeta: #ARTIST / #GENRE / #BPM / #DLEVEL harvest, generic genres skipped', () => {
  const charts = [
    { path: 'song/bas.dtx', dtx: fakeDtx({ level: 32, artist: '', genre: 'DTX', bpm: 165.98 }) },
    { path: 'song/adv.dtx', dtx: fakeDtx({ level: 55, artist: 'unknown', genre: 'drums', bpm: 166 }) },
    { path: 'song/ext.dtx', dtx: fakeDtx({ level: 74, artist: 'Band X', genre: 'J-Rock', bpm: 166 }) },
    { path: 'song/mas.dtx', dtx: fakeDtx({ level: 91, artist: 'Band X', genre: 'other', bpm: 166 }) },
  ];
  const meta = extractPackageMeta(charts, { hasPlayableBgm: true, audioFileCount: 1 });
  assert.equal(meta.ar, 'Band X');
  assert.equal(meta.gn, 'J-Rock');
  assert.equal(meta.bpm, 166);
  assert.deepEqual(meta.lv, { bsc: 3.2, adv: 5.5, ext: 7.4, mas: 9.1 });
  assert.equal(meta.na, undefined);

  // set.def labels map neutral file names; no playable BGM and few files = chart only.
  const setDefSongs = [{ genre: 'Anime', charts: [{ file: 'song/1.dtx', label: 'BASIC' }, { file: 'song/2.dtx', label: 'MASTER' }] }];
  const unlabeled = [
    { path: 'song/1.dtx', dtx: fakeDtx({ level: 30, genre: 'none' }) },
    { path: 'song/2.dtx', dtx: fakeDtx({ level: 88, genre: '' }) },
  ];
  const m2 = extractPackageMeta(unlabeled, { setDefSongs, hasPlayableBgm: false, audioFileCount: 2 });
  assert.equal(m2.gn, 'Anime');
  assert.deepEqual(m2.lv, { bsc: 3, mas: 8.8 });
  assert.equal(m2.na, true);
  assert.equal(m2.ar, undefined);

  // A keysound package (lots of WAVs) is never flagged chart-only.
  assert.equal(extractPackageMeta(unlabeled, { hasPlayableBgm: false, audioFileCount: 40 }).na, undefined);
  assert.deepEqual(extractPackageMeta([]), {});
});

test('scoreToStars maps 0–100 to 0.5–5.0 stars', () => {
  assert.equal(scoreToStars(100), 5.0);
  assert.equal(scoreToStars(92), 4.6);
  assert.equal(scoreToStars(80), 4.0);
  assert.equal(scoreToStars(0), 0.5);
  assert.equal(scoreToStars(NaN), 0.5);
});

// ---- end-to-end scoring on synthesized audio ----

test('a tightly synced chart rates as a high-star full-mix chart', () => {
  const q = evaluate(FULL);
  const msg = JSON.stringify({ ...q, details: undefined });
  assert.equal(q.mode, 'full-mix', msg);
  assert.ok(q.stars >= 4.4, msg);
  assert.ok(q.sync >= 90, msg);
  assert.ok(q.fidelity >= 85, msg);
  assert.ok(q.craft >= 90, msg);
  assert.equal(q.integrity, 100, msg);
  assert.equal(q.chartLevel, 5);
});

test('a global +120 ms offset costs Sync but not Fidelity', () => {
  const tight = evaluate(FULL);
  const late = render(hitsOf(FULL, -0.12), SONG_S); // the chart is 120 ms behind the audio
  const q = evaluate(FULL, { audio: late });
  const msg = JSON.stringify({ ...q, details: undefined });
  assert.equal(q.mode, 'full-mix', msg);
  assert.ok(q.sync < tight.sync, msg);
  assert.ok(Math.abs(Math.abs(q.lagMs) - 120) <= 15, msg);
  assert.ok(q.fidelity >= 85, msg);
  assert.ok(q.stars >= 4.2, msg);
});

test('an unfinished chart (stops at 22 s of a 60 s song) loses Fidelity via gap windows', () => {
  const tight = evaluate(FULL);
  const q = evaluate(groove(1, 10)); // last bar ends at 22 s
  const msg = JSON.stringify({ ...q, details: { fidelity: q.details.fidelity } });
  assert.equal(q.mode, 'full-mix', msg);
  assert.ok(q.details.fidelity.gapWindows >= 1, msg);
  assert.ok(q.fidelity < tight.fidelity, msg);
});

test('an unplayable spam chart rates low on Craft and stars', () => {
  const notes = [];
  for (let bar = 1; bar <= 28; bar++) {
    for (let k = 0; k < 20; k++) { // 20 slots per bar: off the audio's eighth-note grid
      const pos = (k + 0.5) / 20;
      notes.push({ bar, pos, ch: SD }, { bar, pos, ch: HT }, { bar, pos, ch: CY }); // 3 hands
      notes.push({ bar, pos, ch: HHC }, { bar, pos, ch: HHO });                    // open + closed hat at once
      if (k % 2) notes.push({ bar, pos, ch: BD });
    }
  }
  const q = evaluate(notes);
  const msg = JSON.stringify({ ...q, details: { craft: q.details.craft } });
  assert.ok(q.craft <= 30, msg);
  assert.ok(q.stars == null || q.stars <= 2.5, msg);
  assert.equal(q.mode, 'full-mix', msg);
  assert.ok(q.details.craft.triHandChords > 0, msg);
  assert.ok(q.details.craft.hhConflicts > 0, msg);
});

test('a keysounded stem chart is not star-graded', () => {
  // Every hit plays its own sample: >= 35 unique drum WAVs; the BGM is drumless.
  let next = 0x30;
  const notes = FULL.map((n) => ({ ...n, wav: 0x30 + ((next++ - 0x30) % 48) }));
  const dtx = parseDTX(dtxText(notes));
  const q = evaluateChartQuality({
    dtx,
    bgmDurationS: SONG_S,
    bgmFound: true,
    archiveFiles: files(dtx),
    chartPath: 'song/mas.dtx',
  });
  const msg = JSON.stringify({ ...q, details: undefined });
  assert.ok(q.uniqueDrumWavs >= 35, msg);
  assert.equal(q.mode, 'stem', msg);
  assert.equal(q.stars, null);
  assert.equal(q.score, null);
  assert.ok(q.craft >= 85, msg);
  assert.equal(q.integrity, 100, msg);
});

test('a separate full-length drum stem file marks the chart as stem; one-shot WAVs do not', () => {
  const inSong = (dtx, extra = []) => files(dtx, extra).map((f) => `song/${f}`);
  const dtx = parseDTX(dtxText(FULL));
  const base = { dtx, bgmSamples: AUDIO, bgmStartS: 0, bgmDurationS: SONG_S, chartPath: 'song/mas.dtx' };

  const stem = evaluateChartQuality({
    ...base,
    archiveFiles: inSong(dtx, ['drums.ogg']),
    fileSizes: new Map([['song/bgm.ogg', 4 * 1024 * 1024], ['song/drums.ogg', 3 * 1024 * 1024]]),
  });
  const msg = JSON.stringify({ ...stem, details: undefined });
  assert.equal(stem.mode, 'stem', msg);
  assert.equal(stem.stars, null, msg);
  assert.equal(stem.score, null, msg);

  // A 30 KB snare one-shot matches the broad name pattern but is far below the stem size floor.
  const oneShot = evaluateChartQuality({
    ...base,
    archiveFiles: inSong(dtx, ['snare.wav']),
    fileSizes: new Map([['song/bgm.ogg', 4 * 1024 * 1024], ['song/snare.wav', 30 * 1024]]),
  });
  const msg2 = JSON.stringify({ ...oneShot, details: undefined });
  assert.equal(oneShot.mode, 'full-mix', msg2);
  assert.equal(typeof oneShot.stars, 'number', msg2);
});

test('a 20-WAV keysound kit over a drumless / uncorrelated BGM is stem', () => {
  // 20 unique drum samples cycled across the groove: below the >= 35 auto-stem cutoff.
  let next = 0;
  const notes = FULL.map((n) => ({ ...n, wav: 0x30 + (next++ % 20) }));
  const dtx = parseDTX(dtxText(notes));
  const base = { dtx, bgmSamples: AUDIO, bgmStartS: 0, bgmDurationS: SONG_S };

  // peakZ 2.5 clears the plain < 2.2 gate; low score + chaotic lag/drift mark no drum lock.
  const weak = { peakZ: 2.5, score: 0, lagMs: 320, driftMs: 180 };
  assert.equal(detectAudioMode({ ...base, syncStats: weak }), 'stem');

  // Same kit, but the BGM is clearly drum-locked: stays a gradable full mix.
  const locked = { peakZ: 6, score: 92, lagMs: 4, driftMs: 8 };
  assert.equal(detectAudioMode({ ...base, syncStats: locked }), 'full-mix');
});

test('a chart-only package (no BGM, few WAVs) is static and not star-graded', () => {
  // Hats and cymbals share one sample: 3 drum WAVs in all.
  const notes = FULL.map((n) => ({ ...n, wav: KIND[n.ch] === 'hh' ? HHC : n.ch }));
  const dtx = parseDTX(dtxText(notes, { bgm: null }));
  const q = evaluateChartQuality({ dtx, archiveFiles: files(dtx), chartPath: 'song/mas.dtx' });
  const msg = JSON.stringify({ ...q, details: undefined });
  assert.ok(q.uniqueDrumWavs < 5, msg);
  assert.equal(q.mode, 'static', msg);
  assert.equal(q.stars, null);
  assert.equal(q.score, null);
  assert.equal(q.sync, null);
  assert.equal(q.fidelity, null);
  assert.equal(typeof q.craft, 'number');
});
