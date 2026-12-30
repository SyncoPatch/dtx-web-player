// Offline acoustic + symbolic DTX chart quality scoring engine.
// Pure ES module (zero DOM, zero Node-only APIs) used by tools/catalog-sync/rate.mjs
// and unit tests. Reuses js/align-core.js 3-band onset features (SR = 22050, HOP = 128).
// See docs/AUDIO_CONTRACT.md §9.

import { SR, HOP, onsetFeatures } from './align-core.js';
import { DRUM_CH_MIN, DRUM_CH_MAX } from './dtx.js';
import { normLevel, makeResolver, dirname, basename, stripExt, normPath } from './library.js';

export const ALGO_VERSION = 1;

// Composite weights for full-mix audio-verified charts:
// Fidelity & human playability dominate; sync is lighter because offset/drift
// are easily fixed post-hoc (e.g. with DTXPlayerWeb Auto-Align).
export const QUALITY_WEIGHTS = Object.freeze({
  fidelity: 0.45,
  craft: 0.30,
  sync: 0.15,
  integrity: 0.10,
});

// Per-channel 3-band weights [low (kick), mid (snare/toms), high (hats/cymbals)].
const BAND_WEIGHTS = new Map([
  [0x13, [1, 0.2, 0]],     // BD
  [0x1C, [1, 0.2, 0]],     // LBD
  [0x12, [0.2, 1, 0.6]],   // SD
  [0x14, [0.4, 0.8, 0]],   // HT
  [0x15, [0.6, 0.7, 0]],   // LT
  [0x17, [0.8, 0.5, 0]],   // FT
  [0x11, [0, 0.1, 0.8]],   // HHC
  [0x18, [0, 0.2, 1]],     // HHO
  [0x1B, [0, 0.1, 0.5]],   // LP (pedal HH)
  [0x16, [0.2, 0.5, 1]],   // CY (right crash)
  [0x1A, [0.2, 0.5, 1]],   // LC (left crash)
  [0x19, [0, 0.2, 0.6]],   // RD
]);

const LOW_CHS = new Set([0x13, 0x1C]);
const MID_CHS = new Set([0x12, 0x14, 0x15, 0x17]);
const HIGH_CHS = new Set([0x11, 0x18, 0x16, 0x1A, 0x19]);
const HAND_CHS = new Set([0x11, 0x12, 0x14, 0x15, 0x16, 0x17, 0x18, 0x19, 0x1A]);
const FOOT_CHS = new Set([0x13, 0x1B, 0x1C]);

const GENERIC_GENRES = new Set([
  '', '-', '--', 'none', 'n/a', 'unknown', 'other', 'default', 'music', 'dtx', 'gda', 'drum', 'drums', 'dtxmania',
]);

const GRID_DENOMS = [4, 8, 12, 16, 24, 32, 48, 64];

const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
const clamp01 = (v) => clamp(v, 0, 1);
const round2 = (v) => Math.round(v * 100) / 100;

function gaussianSmooth(x, sigma) {
  const r = Math.ceil(sigma * 3);
  const k = new Float64Array(2 * r + 1);
  let ks = 0;
  for (let i = -r; i <= r; i++) {
    const v = Math.exp(-(i * i) / (2 * sigma * sigma));
    k[i + r] = v;
    ks += v;
  }
  const out = new Float32Array(x.length);
  for (let i = 0; i < x.length; i++) {
    let s = 0;
    for (let j = -r; j <= r; j++) {
      const idx = i + j;
      if (idx >= 0 && idx < x.length) s += x[idx] * k[j + r];
    }
    out[i] = s / ks;
  }
  return out;
}

function visibleDrumChips(dtx) {
  const out = [];
  for (const c of dtx?.chips || []) {
    if (c.visible && c.ch >= DRUM_CH_MIN && c.ch <= DRUM_CH_MAX) out.push(c);
  }
  return out;
}

function countUniqueDrumWavs(dtx) {
  const wavs = dtx?.wavs;
  if (!wavs || !wavs.size) return 0;
  const used = new Set();
  for (const c of dtx.chips || []) {
    if (c.ch < DRUM_CH_MIN || c.ch > DRUM_CH_MAX) continue;
    const w = wavs.get(c.wav);
    if (w?.file && w.file.trim()) used.add(c.wav);
  }
  return used.size;
}

function labelKeyFromHint(label, path) {
  const s = `${label || ''} ${stripExt(basename(String(path || '')))}`.toLowerCase();
  if (/\breal\b|r\.dtx$|_r$|\(real\)/.test(s)) return 'real';
  if (/\b(?:mas|mst|mstr|master)\b|mas\.dtx$|mst\.dtx$|_m$/.test(s)) return 'mas';
  if (/\b(?:ext|extreme)\b|ext\.dtx$|_e$/.test(s)) return 'ext';
  if (/\b(?:adv|advanced)\b|adv\.dtx$|_a$/.test(s)) return 'adv';
  if (/\b(?:bsc|bas|basic|nov|novice)\b|bas\.dtx$|bsc\.dtx$|_b$/.test(s)) return 'bsc';
  return null;
}

const DIFF_RANK = { real: 5, mas: 4, ext: 3, adv: 2, bsc: 1 };

// ---- 1. Chart selection & package metadata ----

// Pick the single hardest playable .dtx chart in a package.
// charts: [{ path, label?, dtx }]
export function pickHardestChart(charts) {
  if (!Array.isArray(charts) || !charts.length) return null;
  const scored = charts
    .filter((c) => c && c.dtx)
    .map((c) => {
      const notes = visibleDrumChips(c.dtx).length;
      const rawLv = c.dtx.level;
      const lv = Number.isFinite(rawLv) && rawLv > 0 ? normLevel(rawLv) : -1;
      const key = labelKeyFromHint(c.label, c.path);
      return { item: c, notes, lv, rank: DIFF_RANK[key] || 0 };
    });
  if (!scored.length) return null;
  let pool = scored.filter((s) => s.notes >= 10);
  if (!pool.length) pool = scored.filter((s) => s.notes > 0);
  if (!pool.length) return null;
  pool.sort((a, b) => (b.lv - a.lv) || (b.notes - a.notes) || (b.rank - a.rank));
  return pool[0].item;
}

// Harvest free catalog metadata (#ARTIST, #GENRE, #BPM, #DLEVELs, noAudio)
// from all parsed .dtx files in a package.
export function extractPackageMeta(charts, { setDefSongs = [], hasPlayableBgm = null, audioFileCount = null } = {}) {
  const meta = {};
  if (!Array.isArray(charts) || !charts.length) return meta;

  const hardest = pickHardestChart(charts);
  const ordered = hardest ? [hardest, ...charts.filter((c) => c !== hardest)] : charts;

  for (const c of ordered) {
    const ar = String(c?.dtx?.artist || '').trim();
    if (ar && ar !== '-' && ar.toLowerCase() !== 'unknown') { meta.ar = ar; break; }
  }

  for (const c of ordered) {
    const gn = String(c?.dtx?.genre || '').trim();
    if (gn && !GENERIC_GENRES.has(gn.toLowerCase())) { meta.gn = gn; break; }
  }
  if (!meta.gn && Array.isArray(setDefSongs)) {
    for (const s of setDefSongs) {
      const gn = String(s?.genre || '').trim();
      if (gn && !GENERIC_GENRES.has(gn.toLowerCase())) { meta.gn = gn; break; }
    }
  }

  for (const c of ordered) {
    const b = Number(c?.dtx?.bpm);
    if (Number.isFinite(b) && b >= 20 && b <= 400) {
      const r = Math.round(b * 10) / 10;
      meta.bpm = Math.abs(r - Math.round(r)) < 0.05 ? Math.round(r) : r;
      break;
    }
  }

  // Build label lookup from set.def when available.
  const setLabels = new Map();
  if (Array.isArray(setDefSongs)) {
    for (const s of setDefSongs) {
      for (const ch of s?.charts || []) {
        if (ch?.file && ch?.label) setLabels.set(basename(normPath(ch.file)), ch.label);
      }
    }
  }

  const levels = {};
  const unlabeled = [];
  for (const c of charts) {
    const rawLv = Number(c?.dtx?.level);
    if (!Number.isFinite(rawLv) || rawLv <= 0 || rawLv > 100) continue;
    const lv = round2(normLevel(rawLv));
    const lbl = c.label || setLabels.get(basename(normPath(c.path || ''))) || '';
    const key = labelKeyFromHint(lbl, c.path);
    if (key) {
      if (levels[key] == null || lv > levels[key]) levels[key] = lv;
    } else {
      unlabeled.push(lv);
    }
  }
  if (!Object.keys(levels).length && unlabeled.length) {
    unlabeled.sort((a, b) => a - b);
    if (unlabeled.length === 1) levels.lv = unlabeled[0];
    else {
      const keys = unlabeled.length === 2 ? ['bsc', 'ext']
        : unlabeled.length === 3 ? ['bsc', 'adv', 'ext']
        : ['bsc', 'adv', 'ext', 'mas'];
      unlabeled.slice(-keys.length).forEach((v, i) => { levels[keys[i]] = v; });
    }
  }
  if (Object.keys(levels).length) meta.lv = levels;

  if (hasPlayableBgm === false && (audioFileCount == null || audioFileCount < 5)) {
    meta.na = true;
  }
  return meta;
}

// Find the primary BGM chip (channel 0x01) and its resolved archive path.
// fileSizes: optional Map<normPath, byteSize> used to pick the real song BGM
// when multiple 0x01 chips exist (e.g. short intro SFX + full song track).
export function findBgmChip(dtx, resolveFile, fileSizes = null) {
  if (!dtx?.chips?.length || !dtx?.wavs?.size) return null;
  const cands = [];
  for (const c of dtx.chips) {
    if (c.ch !== 0x01) continue;
    const w = dtx.wavs.get(c.wav);
    if (!w?.file || !w.file.trim()) continue;
    const resolved = resolveFile ? resolveFile(w.file) : w.file;
    const sz = resolved && fileSizes ? (fileSizes.get(resolved) || 0) : 0;
    cands.push({ chip: c, wavId: c.wav, file: w.file.trim(), resolved: resolved || null, startS: c.time, size: sz });
  }
  if (!cands.length) return null;
  // Prefer resolved chips; among them prefer largest file when size differs meaningfully, else earliest.
  const resolvedCands = cands.filter((c) => c.resolved);
  const pool = resolvedCands.length ? resolvedCands : cands;
  if (fileSizes) {
    let best = pool[0];
    for (const c of pool) {
      if (c.size > best.size * 1.25) best = c;
    }
    return best;
  }
  return pool[0];
}

// Map 0–100 composite score to 0.5–5.0 stars in 0.1 increments.
export function scoreToStars(score) {
  const s = Number(score);
  if (!Number.isFinite(s)) return 0.5;
  return clamp(Math.round(s / 2) / 10, 0.5, 5.0);
}

// ---- 2. Audio mode detection ----

const EXPLICIT_DRUM_STEM_RE = /(?:^|\/)(?:drums\d*|drum[-_ ]?(?:stem|track|only|part)\d*)\.(?:ogg|wav|mp3|flac|m4a|opus|xa)$/i;
const BROAD_DRUM_STEM_RE = /(?:^|\/)(?:drums?\d*|!?(?:snare|kick|cymbal|tom)s?)\.(?:ogg|wav|mp3|flac|m4a|opus|xa)$/i;
const MIN_STEM_BYTES = 500 * 1024; // >= 500 KB distinguishes full-song stem tracks from short one-shot WAVs

function hasSeparateDrumStem(archiveFiles, bgmResolved, chartPath, fileSizes = null) {
  if (!Array.isArray(archiveFiles) || !archiveFiles.length) return false;
  const chartDir = dirname(normPath(chartPath || ''));
  const bgmNorm = bgmResolved ? normPath(bgmResolved) : '';
  for (const raw of archiveFiles) {
    const p = normPath(raw);
    if (!p || p === bgmNorm) continue;
    if (chartDir && !p.startsWith(chartDir + '/')) continue;
    if (fileSizes && fileSizes.has(p)) {
      const sz = Number(fileSizes.get(p)) || 0;
      if (sz >= MIN_STEM_BYTES && BROAD_DRUM_STEM_RE.test(p)) return true;
    } else if (EXPLICIT_DRUM_STEM_RE.test(p)) {
      return true;
    }
  }
  return false;
}

export function detectAudioMode({
  dtx,
  bgmSamples = null,
  bgmStartS = 0,
  bgmDurationS = null,
  syncStats = null,
  uniqueDrumWavs = null,
  separateDrumStem = false,
} = {}) {
  const drumWavs = uniqueDrumWavs ?? countUniqueDrumWavs(dtx);
  const bgmDur = bgmDurationS != null ? bgmDurationS : (bgmSamples ? bgmSamples.length / SR : 0);
  const notes = visibleDrumChips(dtx);
  const firstT = notes.length ? notes[0].time : 0;
  const chartDur = Math.max(0, (dtx?.chartEnd || 0) - firstT);

  if ((!bgmSamples || bgmDur < 20) && drumWavs < 25 && !separateDrumStem) return 'static';
  if (separateDrumStem) return 'stem';
  if (drumWavs >= 35) return 'stem';
  // Multi-sample keysound kit (15..34 WAVs, e.g. official GITADORA FUZZ-UP / GALAXY WAVE)
  // paired with a drumless BGM shows weak correlation or chaotic lag/drift against BGM.
  const noBgmDrumLock = Boolean(
    syncStats && (
      syncStats.peakZ < 2.2
      || (syncStats.peakZ < 2.85 && (syncStats.score < 20 || Math.abs(syncStats.lagMs) > 180 || syncStats.driftMs > 150))
    ),
  );
  if (drumWavs >= 15 && bgmDur >= 20 && noBgmDrumLock) return 'stem';
  if (bgmSamples && bgmDur >= 20 && (chartDur <= 0 || bgmDur >= 0.45 * chartDur)) return 'full-mix';
  if (drumWavs >= 25) return 'stem';
  return 'static';
}

// ---- 3. Pillar 1: Sync (15% weight) ----

// Cross-correlate charted drum impulses against 3-band onset features over ±500 ms.
// By Gaussian symmetry, smoothing the audio bands once and summing over notes
// is mathematically identical to smoothing the chart impulse train, and ~100× faster.
export function scoreSync(dtx, features, bgmStartS = 0) {
  const notes = visibleDrumChips(dtx);
  const dt = features?.frame || (HOP / SR);
  const t0 = features?.t0 ?? 0;
  const bands = features?.bands;
  const nAudio = bands?.[0]?.length || 0;
  if (!notes.length || !nAudio) {
    return { score: 0, lagMs: 0, driftMs: 0, peakZ: 0, lagS: 0, quartileAnchors: [] };
  }

  const smooth = bands.map((b) => gaussianSmooth(b, 1.5));

  // Precompute frame index & band weights for notes inside the audio span.
  const audioDur = t0 + nAudio * dt;
  const items = [];
  for (const c of notes) {
    const w = BAND_WEIGHTS.get(c.ch);
    if (!w) continue;
    const tRel = c.time - bgmStartS;
    if (tRel < -0.5 || tRel > audioDur + 0.5) continue;
    items.push({
      tRel,
      f: Math.round((tRel - t0) / dt),
      w0: w[0],
      w1: w[1],
      w2: w[2],
      wSum: w[0] + w[1] + w[2],
    });
  }
  if (items.length < 5) {
    return { score: 0, lagMs: 0, driftMs: 0, peakZ: 0, lagS: 0, quartileAnchors: [] };
  }

  const evalLags = (subset, minL, maxL) => {
    const len = maxL - minL + 1;
    const vals = new Float64Array(len);
    let wTotal = 0;
    for (const it of subset) wTotal += it.wSum;
    const invW = 1 / Math.max(1e-6, wTotal);
    const s0 = smooth[0], s1 = smooth[1], s2 = smooth[2];
    let bestIdx = 0;
    let bestVal = -Infinity;

    for (let li = 0; li < len; li++) {
      const L = minL + li;
      let acc = 0;
      for (let i = 0; i < subset.length; i++) {
        const it = subset[i];
        const idx = it.f + L;
        if (idx >= 0 && idx < nAudio) {
          acc += it.w0 * s0[idx] + it.w1 * s1[idx] + it.w2 * s2[idx];
        }
      }
      const v = acc * invW;
      vals[li] = v;
      if (v > bestVal) { bestVal = v; bestIdx = li; }
    }

    const bestL = minL + bestIdx;
    const excl = Math.round(0.06 / dt); // ignore ±60 ms around peak for off-peak baseline
    let sum = 0, sum2 = 0, cnt = 0;
    for (let li = 0; li < len; li++) {
      if (Math.abs((minL + li) - bestL) < excl) continue;
      const v = vals[li];
      sum += v;
      sum2 += v * v;
      cnt++;
    }
    const mean = cnt ? sum / cnt : 0;
    const variance = cnt > 1 ? Math.max(0, sum2 / cnt - mean * mean) : 0;
    const std = Math.sqrt(variance) || 1e-6;
    const peakZ = (bestVal - mean) / std;
    return { bestL, bestVal, peakZ };
  };

  const maxLagF = Math.round(0.5 / dt); // ±500 ms
  const global = evalLags(items, -maxLagF, maxLagF);
  const lagS = global.bestL * dt;
  const lagMs = Math.round(lagS * 1000);
  const absLagMs = Math.abs(lagMs);

  // Sharpness gate: random noise near lag=0 must not score high, while dense
  // metal/rock mixes with clean peakZ >= 2.6 receive full credit.
  const zGate = clamp01((global.peakZ - 1.3) / 1.3);
  const baseOffset = absLagMs <= 25 ? 100 : absLagMs >= 180 ? 0 : 100 * (1 - (absLagMs - 25) / 155);
  const offsetScore = baseOffset * zGate;

  // 4-quartile local alignment for tempo drift & piecewise fidelity lag.
  const quartileAnchors = [];
  if (items.length >= 40 && global.peakZ >= 1.8) {
    const qRad = Math.round(0.25 / dt);
    const loL = Math.max(-maxLagF, global.bestL - qRad);
    const hiL = Math.min(maxLagF, global.bestL + qRad);
    for (let q = 0; q < 4; q++) {
      const a = Math.floor((q * items.length) / 4);
      const b = Math.floor(((q + 1) * items.length) / 4);
      const sub = items.slice(a, b);
      if (sub.length < 8) continue;
      const qr = evalLags(sub, loL, hiL);
      if (qr.peakZ >= 1.8) {
        const midT = sub[Math.floor(sub.length / 2)].tRel;
        quartileAnchors.push({ t: midT, lagS: qr.bestL * dt, peakZ: round2(qr.peakZ) });
      }
    }
  }

  let driftMs = 0;
  let driftScore = 60 * zGate;
  if (quartileAnchors.length >= 2) {
    let minLag = Infinity, maxLag = -Infinity;
    for (const q of quartileAnchors) {
      if (q.lagS < minLag) minLag = q.lagS;
      if (q.lagS > maxLag) maxLag = q.lagS;
    }
    driftMs = Math.round((maxLag - minLag) * 1000);
    const baseDrift = driftMs <= 20 ? 100 : driftMs >= 140 ? 0 : 100 * (1 - (driftMs - 20) / 120);
    driftScore = baseDrift * zGate;
  }

  const score = Math.round(clamp(0.60 * offsetScore + 0.40 * driftScore, 0, 100));
  return {
    score,
    lagMs,
    driftMs,
    peakZ: round2(global.peakZ),
    lagS,
    quartileAnchors,
  };
}

// ---- 4. Pillar 2: Drum Fidelity (45% weight, full-mix only) ----

function makeLagInterpolator(syncStats) {
  if (!syncStats || !(syncStats.peakZ >= 2.2)) return () => 0;
  const anchors = syncStats.quartileAnchors;
  if (Array.isArray(anchors) && anchors.length >= 2) {
    return (tRel) => {
      if (tRel <= anchors[0].t) return clamp(anchors[0].lagS, -0.5, 0.5);
      const last = anchors[anchors.length - 1];
      if (tRel >= last.t) return clamp(last.lagS, -0.5, 0.5);
      for (let i = 0; i < anchors.length - 1; i++) {
        const a = anchors[i], b = anchors[i + 1];
        if (tRel >= a.t && tRel <= b.t) {
          const frac = (tRel - a.t) / Math.max(1e-6, b.t - a.t);
          return clamp(a.lagS + frac * (b.lagS - a.lagS), -0.5, 0.5);
        }
      }
      return clamp(syncStats.lagS || 0, -0.5, 0.5);
    };
  }
  const fixed = clamp(syncStats.lagS || 0, -0.5, 0.5);
  return () => fixed;
}

export function scoreFidelity(dtx, features, bgmStartS = 0, syncStats = null) {
  const notes = visibleDrumChips(dtx);
  const dt = features?.frame || (HOP / SR);
  const t0 = features?.t0 ?? 0;
  const bands = features?.bands;
  const nAudio = bands?.[0]?.length || 0;
  if (!notes.length || !nAudio) {
    return { score: 0, precision: 0, recall: 0, specificity: 0, gapWindows: 0 };
  }

  const audioDur = t0 + nAudio * dt;
  const lagAt = makeLagInterpolator(syncStats);

  const bandMax = (b, tAudio, halfWinS) => {
    const arr = bands[b];
    const lo = Math.max(0, Math.floor((tAudio - halfWinS - t0) / dt));
    const hi = Math.min(nAudio - 1, Math.ceil((tAudio + halfWinS - t0) / dt));
    if (lo > hi) return -1;
    let m = -Infinity;
    for (let i = lo; i <= hi; i++) if (arr[i] > m) m = arr[i];
    return m;
  };

  // Map every visible drum note to its lag-compensated audio timestamp.
  const aligned = [];
  for (const c of notes) {
    const tRel = c.time - bgmStartS;
    if (tRel < -0.5) continue; // ignore pre-BGM count-in hits
    const tAudio = tRel + lagAt(tRel);
    const band = LOW_CHS.has(c.ch) ? 0 : MID_CHS.has(c.ch) ? 1 : HIGH_CHS.has(c.ch) ? 2 : -1;
    if (band < 0) continue;
    aligned.push({ tAudio, band, ch: c.ch });
  }
  if (!aligned.length) {
    return { score: 0, precision: 0, recall: 0, specificity: 0, gapWindows: 0 };
  }
  aligned.sort((a, b) => a.tAudio - b.tAudio);

  // A. Band-Matched Hit Precision & Shifted-Baseline Lift (45%)
  // Compare onset hit rate at aligned timestamps (±25 ms) against an off-beat
  // shifted baseline (±210 ms) on the same song so noisy wall-of-sound mixes
  // don't inflate spam/random charts.
  const precThresh = [1.05, 1.05, 0.85];
  const evalPrecisionAtShift = (shiftS) => {
    const hits = [0, 0, 0];
    const totals = [0, 0, 0];
    const lastT = [-Infinity, -Infinity, -Infinity];
    for (const n of aligned) {
      if (n.tAudio - lastT[n.band] < 0.025) continue;
      lastT[n.band] = n.tAudio;
      totals[n.band]++;
      const t = n.tAudio + shiftS;
      if (t >= -0.05 && t <= audioDur + 0.05) {
        if (bandMax(n.band, t, 0.025) >= precThresh[n.band]) hits[n.band]++;
      }
    }
    const bandW = [0.35, 0.40, 0.25];
    let wSum = 0, acc = 0;
    for (let b = 0; b < 3; b++) {
      if (totals[b] >= 5) {
        wSum += bandW[b];
        acc += bandW[b] * (hits[b] / totals[b]);
      }
    }
    return wSum > 0
      ? acc / wSum
      : (hits[0] + hits[1] + hits[2]) / Math.max(1, totals[0] + totals[1] + totals[2]);
  };

  const rawPrecision = evalPrecisionAtShift(0);
  const basePrecision = 0.5 * (evalPrecisionAtShift(0.21) + evalPrecisionAtShift(-0.21));
  const precLift = Math.max(0, rawPrecision - basePrecision);
  const absPrecScore = clamp01((rawPrecision - 0.35) / 0.50) * 100;
  const liftScore = clamp01(precLift / 0.28) * 100;
  const precision = Math.round(0.55 * absPrecScore + 0.45 * liftScore);

  // B. Percussive Peak Recall & Uncharted-Gap Penalty (35%)
  const percRaw = new Float32Array(nAudio);
  const b0 = bands[0], b1 = bands[1];
  for (let i = 0; i < nAudio; i++) percRaw[i] = 0.5 * b0[i] + 0.5 * b1[i];
  const perc = gaussianSmooth(percRaw, 1.0);

  const minSepF = Math.max(1, Math.round(0.14 / dt)); // 140 ms minimum separation
  const peakCandidates = [];
  for (let i = 1; i < nAudio - 1; i++) {
    const v = perc[i];
    if (v >= 2.4 && Math.max(b0[i], b1[i]) >= 2.2 && v >= perc[i - 1] && v >= perc[i + 1]) {
      peakCandidates.push({ i, v });
    }
  }
  // Greedy non-maximum suppression so strongest hits keep their exact center.
  peakCandidates.sort((a, b) => b.v - a.v);
  const taken = new Uint8Array(nAudio);
  const peaks = [];
  for (const p of peakCandidates) {
    if (taken[p.i]) continue;
    peaks.push(t0 + p.i * dt);
    const lo = Math.max(0, p.i - minSepF);
    const hi = Math.min(nAudio - 1, p.i + minSepF);
    for (let j = lo; j <= hi; j++) taken[j] = 1;
  }
  peaks.sort((a, b) => a - b);

  // Recall over strong percussive peaks from the chart's first note to the end
  // of the song (excluding the last 6 s fade-out): avoids penalizing drumless
  // intros while catching unfinished charts that stop halfway through a song.
  const firstNoteT = aligned[0].tAudio;
  const activeEndT = Math.max(aligned[aligned.length - 1].tAudio + 1.0, audioDur - 6.0);
  const lowMidTimes = aligned.filter((n) => n.band === 0 || n.band === 1).map((n) => n.tAudio);
  const allTimes = aligned.map((n) => n.tAudio);

  const hasHitNear = (sortedTimes, target, tol) => {
    let lo = 0, hi = sortedTimes.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const d = sortedTimes[mid] - target;
      if (Math.abs(d) <= tol) return true;
      if (d < 0) lo = mid + 1; else hi = mid - 1;
    }
    return false;
  };

  let activePeaks = 0, covered = 0;
  for (const pt of peaks) {
    if (pt < firstNoteT - 1.0 || pt > activeEndT) continue;
    activePeaks++;
    if (hasHitNear(lowMidTimes, pt, 0.050) || hasHitNear(allTimes, pt, 0.035)) covered++;
  }
  const rawRecall = activePeaks >= 5 ? covered / activePeaks : 0.75;
  // Spam guard: dense random notes that show near-zero lift over a shifted
  // baseline shouldn't earn free recall credit by blanketing the timeline.
  const liftGuard = clamp01((precLift + 0.02) / 0.10);
  const baseRecall = clamp01((rawRecall - 0.25) / 0.52) * 100 * (0.25 + 0.75 * liftGuard);

  // Uncharted-gap penalty: 8 s windows (after first note, before last 8 s outro)
  // with >= 7 strong percussive peaks and 0 charted notes (catches unfinished charts).
  let gapWindows = 0;
  const winSec = 8;
  const scanStart = Math.min(Math.max(12, firstNoteT), Math.max(2, audioDur - winSec - 2));
  const scanEnd = Math.max(scanStart, audioDur - 8);
  for (let ws = scanStart; ws + winSec <= scanEnd; ws += winSec) {
    const we = ws + winSec;
    let pCnt = 0;
    for (const pt of peaks) {
      if (pt >= ws && pt < we) pCnt++;
      else if (pt >= we) break;
    }
    if (pCnt < 7) continue;
    let nCnt = 0;
    for (const nt of allTimes) {
      if (nt >= ws && nt < we) { nCnt++; break; }
      if (nt >= we) break;
    }
    if (nCnt === 0) gapWindows++;
  }
  const recall = Math.round(clamp(baseRecall, 0, 100));

  // C. Lane-to-Band Specificity via 2x2 Contrast (20%)
  // Compare mean low-band energy on isolated kicks vs isolated hats/cymbals,
  // and mean high-band energy on isolated hats/cymbals vs isolated kicks.
  // Subtracting the cross-lane baseline cancels per-band z-score offsets and
  // dense guitar/bass background energy.
  let loOnKick = 0, hiOnKick = 0, nKick = 0;
  let loOnHigh = 0, hiOnHigh = 0, nHigh = 0;
  for (let i = 0; i < aligned.length; i++) {
    const n = aligned[i];
    if (n.band !== 0 && n.band !== 2) continue;
    if (n.tAudio < 0 || n.tAudio > audioDur) continue;
    let isolated = true;
    for (let j = i - 1; j >= 0 && n.tAudio - aligned[j].tAudio <= 0.040; j--) {
      if (aligned[j].band !== n.band) { isolated = false; break; }
    }
    if (isolated) {
      for (let j = i + 1; j < aligned.length && aligned[j].tAudio - n.tAudio <= 0.040; j++) {
        if (aligned[j].band !== n.band) { isolated = false; break; }
      }
    }
    if (!isolated) continue;
    const loV = bandMax(0, n.tAudio, 0.025);
    const hiV = bandMax(2, n.tAudio, 0.025);
    if (n.band === 0) {
      loOnKick += loV;
      hiOnKick += hiV;
      nKick++;
    } else {
      loOnHigh += loV;
      hiOnHigh += hiV;
      nHigh++;
    }
  }
  let specificity = Math.round(75 * (0.25 + 0.75 * liftGuard));
  if (nKick >= 5 && nHigh >= 5) {
    const kickContrast = (loOnKick / nKick) - (loOnHigh / nHigh);
    const highContrast = (hiOnHigh / nHigh) - (hiOnKick / nKick);
    const avgContrast = 0.5 * (kickContrast + highContrast);
    // avgContrast >= 0.90 -> 100, <= -0.10 -> 0 (baseline-neutral at ~0.35 -> 45)
    specificity = Math.round(clamp01((avgContrast + 0.10) / 1.00) * 100);
  } else if (nKick >= 5) {
    const meanLo = loOnKick / nKick;
    specificity = Math.round(clamp01((meanLo - 0.5) / 1.8) * 100);
  } else if (nHigh >= 5) {
    const meanHi = hiOnHigh / nHigh;
    specificity = Math.round(clamp01((meanHi - 0.4) / 1.6) * 100);
  }

  const gapPenalty = Math.min(35, gapWindows * 9);
  const score = Math.round(clamp(0.45 * precision + 0.35 * recall + 0.20 * specificity - gapPenalty, 0, 100));
  return { score, precision, recall, specificity, gapWindows };
}

// ---- 5. Pillar 3: Chart Craft / Human Playability (30% weight, symbolic) ----

export function scoreCraft(dtx) {
  const notes = visibleDrumChips(dtx);
  if (!notes.length) {
    return { score: 0, limb: 0, grid: 0, vocab: 0, levelPlausibility: 0, triHandChords: 0, hhConflicts: 0, triFootChords: 0 };
  }

  // A. Human Limb & Kit Playability (45%)
  // Group simultaneous notes within 15 ms into chord clusters.
  let totalChords = 0;
  let triHandChords = 0;
  let hhConflicts = 0;
  let triFootChords = 0;

  let i = 0;
  while (i < notes.length) {
    const t0 = notes[i].time;
    const hands = new Set();
    const feet = new Set();
    let hasHHC = false, hasHHO = false;
    while (i < notes.length && notes[i].time - t0 <= 0.015) {
      const ch = notes[i].ch;
      if (HAND_CHS.has(ch)) hands.add(ch);
      if (FOOT_CHS.has(ch)) feet.add(ch);
      if (ch === 0x11) hasHHC = true;
      if (ch === 0x18) hasHHO = true;
      i++;
    }
    totalChords++;
    if (hands.size >= 3) triHandChords++;
    if (hasHHC && hasHHO) hhConflicts++;
    if (feet.size >= 3) triFootChords++;
  }

  // Single-lane sustained jackhammers & duplicate same-lane collisions (< 5 ms).
  const byLane = new Map();
  let duplicateHits = 0;
  for (const n of notes) {
    let arr = byLane.get(n.ch);
    if (!arr) { arr = []; byLane.set(n.ch, arr); }
    if (arr.length && n.time - arr[arr.length - 1] < 0.005) {
      duplicateHits++;
      continue;
    }
    arr.push(n.time);
  }

  let jackHits = 0;
  for (const [ch, times] of byLane) {
    if (!HAND_CHS.has(ch) || times.length < 4) continue;
    const maxNps = ch === 0x12 ? 28 : 24;
    const minDt = 1 / maxNps;
    let run = 0;
    for (let k = 1; k < times.length; k++) {
      if (times[k] - times[k - 1] < minDt) {
        run++;
        if (run >= 3) jackHits++;
      } else {
        run = 0;
      }
    }
  }

  // Sustained total hand density (> 32 hand strokes/sec over any 0.5 s window).
  const handTimes = [];
  for (const n of notes) {
    if (HAND_CHS.has(n.ch)) handTimes.push(n.time);
  }
  let overSpeedWindows = 0;
  let lastOverT = -Infinity;
  let left = 0;
  for (let right = 0; right < handTimes.length; right++) {
    while (handTimes[right] - handTimes[left] > 0.5) left++;
    if (right - left + 1 > 16 && handTimes[right] - lastOverT >= 0.25) {
      overSpeedWindows++;
      lastOverT = handTimes[right];
    }
  }

  const triHandRate = triHandChords / Math.max(1, totalChords);
  const hhRate = hhConflicts / Math.max(1, totalChords);
  const triHandPen = Math.min(80, triHandRate * 600 + Math.max(0, triHandChords - 1) * 2.5);
  const hhPen = Math.min(45, hhRate * 250 + hhConflicts * 3);
  const triFootPen = Math.min(25, triFootChords * 4);
  const jackPen = Math.min(45, jackHits * 2.5);
  const speedPen = Math.min(40, overSpeedWindows * 5);
  const limb = Math.round(clamp(100 - triHandPen - hhPen - triFootPen - jackPen - speedPen, 0, 100));

  // B. Grid Coherence (20%)
  let gridEligible = 0, onGrid = 0;
  for (const n of notes) {
    if (!Number.isFinite(n.pos)) continue;
    gridEligible++;
    let minErr = Infinity;
    for (let d = 0; d < GRID_DENOMS.length; d++) {
      const denom = GRID_DENOMS[d];
      const err = Math.abs(n.pos - Math.round(n.pos * denom) / denom);
      if (err < minErr) minErr = err;
    }
    if (minErr <= 0.008) onGrid++;
  }
  const grid = gridEligible
    ? Math.round(clamp01((onGrid / gridEligible - 0.60) / 0.35) * 100)
    : 85;

  // C. Kit Vocabulary & Completeness (20%)
  const span = Math.max(0, notes[notes.length - 1].time - notes[0].time);
  const durScore = clamp01((span - 10) / 35) * 45;
  let hasKick = false, hasSnare = false, hasCymbal = false;
  for (const n of notes) {
    if (LOW_CHS.has(n.ch)) hasKick = true;
    else if (n.ch === 0x12) hasSnare = true;
    else if (HIGH_CHS.has(n.ch)) hasCymbal = true;
  }
  const kitScore = (hasKick ? 12 : 0) + (hasSnare ? 12 : 0) + (hasCymbal ? 11 : 0);
  const dupRate = duplicateHits / Math.max(1, notes.length);
  const dupScore = 20 * clamp01(1 - dupRate * 15);
  const vocab = Math.round(clamp(durScore + kitScore + dupScore, 0, 100));

  // D. Level Plausibility (15%)
  let levelPlausibility = 100;
  if (Number.isFinite(dtx.level) && dtx.level > 0 && span >= 15) {
    const lv = normLevel(dtx.level);
    // Peak 4 s NPS across chart.
    let peak4 = 0;
    let l = 0;
    for (let r = 0; r < notes.length; r++) {
      while (notes[r].time - notes[l].time > 4.0) l++;
      if (r - l + 1 > peak4) peak4 = r - l + 1;
    }
    const peakNps = peak4 / 4;
    const minExp = Math.max(0.4, (lv - 4.0) * 1.0);
    const maxExp = Math.max(7.0, lv * 2.8 + 4.5);
    if (peakNps < minExp) {
      levelPlausibility = Math.round(clamp(100 - ((minExp - peakNps) / Math.max(1, minExp)) * 80, 15, 100));
    } else if (peakNps > maxExp) {
      levelPlausibility = Math.round(clamp(100 - ((peakNps - maxExp) / Math.max(2, maxExp)) * 80, 15, 100));
    }
  }

  const rawCraft = 0.45 * limb + 0.20 * grid + 0.20 * vocab + 0.15 * levelPlausibility;
  // Unplayable charts cannot earn a high Craft score via grid/level alone.
  const score = Math.round(clamp(Math.min(rawCraft, limb + 25), 0, 100));
  return { score, limb, grid, vocab, levelPlausibility, triHandChords, hhConflicts, triFootChords };
}

// ---- 6. Pillar 4: File Integrity (10% weight, all modes) ----

export function scoreIntegrity(dtx, archiveFiles = [], { chartPath = '', bgmFound = null, bgmDurationS = null, bgmStartS = 0 } = {}) {
  const fileMap = new Map();
  for (const p of archiveFiles || []) {
    const n = normPath(String(p || ''));
    if (n) fileMap.set(n, n);
  }
  const baseDir = dirname(normPath(chartPath || ''));
  const resolve = makeResolver(fileMap, baseDir, { anywhere: true });

  // Only grade WAVs actually triggered by chips in this chart.
  const usedIds = new Set();
  for (const c of dtx?.chips || []) usedIds.add(c.wav);

  let usedWavCount = 0;
  let missingCount = 0;
  let wmaCount = 0;
  let hasBgmRef = false;
  let bgmResolved = false;

  for (const id of usedIds) {
    const w = dtx?.wavs?.get(id);
    if (!w?.file || !w.file.trim()) continue;
    usedWavCount++;
    const hit = fileMap.size ? resolve(w.file) : null;
    if (!hit) {
      missingCount++;
      if (/\.wma$/i.test(w.file.trim())) wmaCount++;
    } else if (/\.wma$/i.test(hit)) {
      wmaCount++;
    }
  }

  const bgmChip = dtx?.chips?.find((c) => c.ch === 0x01 && dtx.wavs?.get(c.wav)?.file?.trim());
  if (bgmChip) {
    hasBgmRef = true;
    const f = dtx.wavs.get(bgmChip.wav).file;
    bgmResolved = fileMap.size ? Boolean(resolve(f)) : Boolean(bgmFound);
  }

  const missingRatio = usedWavCount ? missingCount / usedWavCount : 0;
  const wmaRatio = usedWavCount ? wmaCount / usedWavCount : 0;

  let penalty = 0;
  if (fileMap.size) {
    penalty += Math.min(65, missingRatio * 100);
    penalty += Math.min(25, wmaRatio * 50);
  }
  const effectiveBgmFound = bgmFound != null ? bgmFound : bgmResolved;
  if (hasBgmRef && !effectiveBgmFound) {
    penalty = Math.max(penalty, 35);
  } else if (!hasBgmRef && !effectiveBgmFound && usedWavCount < 5) {
    penalty = Math.max(penalty, 40);
  }

  const chartSpan = Math.max(0, (dtx?.chartEnd || 0) - bgmStartS);
  if (effectiveBgmFound && bgmDurationS > 0 && chartSpan > 15) {
    if (bgmDurationS < 0.5 * chartSpan) penalty += 20;
    else if (chartSpan < 0.35 * bgmDurationS) penalty += 15;
  }

  const score = Math.round(clamp(100 - penalty, 0, 100));
  return { score, missingRatio: round2(missingRatio), wmaRatio: round2(wmaRatio), usedWavCount };
}

// ---- 7. End-to-end chart evaluator ----

export function evaluateChartQuality({
  dtx,
  bgmSamples = null,
  bgmStartS = 0,
  bgmDurationS = null,
  bgmFound = null,
  archiveFiles = [],
  fileSizes = null,
  chartPath = '',
  features = null,
} = {}) {
  const notes = visibleDrumChips(dtx);
  const uniqueDrumWavs = countUniqueDrumWavs(dtx);
  const bgmDur = bgmDurationS != null ? bgmDurationS : (bgmSamples ? bgmSamples.length / SR : 0);
  const chartLevel = Number.isFinite(dtx?.level) && dtx.level > 0 ? round2(normLevel(dtx.level)) : null;

  const craftRes = scoreCraft(dtx);
  const integrityRes = scoreIntegrity(dtx, archiveFiles, {
    chartPath,
    bgmFound: bgmFound != null ? bgmFound : bgmDur > 0,
    bgmDurationS: bgmDur,
    bgmStartS,
  });

  let feat = features || null;
  let syncRes = null;
  if (bgmSamples && bgmSamples.length >= SR * 2) {
    feat ||= onsetFeatures(bgmSamples);
    syncRes = scoreSync(dtx, feat, bgmStartS);
  }

  const bgmChip = findBgmChip(dtx);
  const separateDrumStem = hasSeparateDrumStem(archiveFiles, bgmChip?.file, chartPath, fileSizes);

  const mode = detectAudioMode({
    dtx,
    bgmSamples,
    bgmStartS,
    bgmDurationS: bgmDur,
    syncStats: syncRes,
    uniqueDrumWavs,
    separateDrumStem,
  });

  if (mode === 'full-mix' && feat && syncRes) {
    const fidelityRes = scoreFidelity(dtx, feat, bgmStartS, syncRes);
    const score = Math.round(clamp(
      QUALITY_WEIGHTS.fidelity * fidelityRes.score +
      QUALITY_WEIGHTS.craft * craftRes.score +
      QUALITY_WEIGHTS.sync * syncRes.score +
      QUALITY_WEIGHTS.integrity * integrityRes.score,
      0,
      100,
    ));
    return {
      mode,
      score,
      stars: scoreToStars(score),
      sync: syncRes.score,
      fidelity: fidelityRes.score,
      craft: craftRes.score,
      integrity: integrityRes.score,
      lagMs: syncRes.lagMs,
      driftMs: syncRes.driftMs,
      peakZ: syncRes.peakZ,
      chartLevel,
      noteCount: notes.length,
      uniqueDrumWavs,
      algoVersion: ALGO_VERSION,
      details: { sync: syncRes, fidelity: fidelityRes, craft: craftRes, integrity: integrityRes },
    };
  }

  return {
    mode,
    score: null,
    stars: null,
    sync: null,
    fidelity: null,
    craft: craftRes.score,
    integrity: integrityRes.score,
    lagMs: null,
    driftMs: null,
    peakZ: syncRes?.peakZ ?? null,
    chartLevel,
    noteCount: notes.length,
    uniqueDrumWavs,
    algoVersion: ALGO_VERSION,
    details: { sync: syncRes, fidelity: null, craft: craftRes, integrity: integrityRes },
  };
}
