// Automatic alignment of a Guitar Pro or DTX chart to its recording: prepares
// the audio and the chart's notes, runs align-core.js in a Worker, and returns
// the audio time of every measure start (see gpsync.js and AUDIO_CONTRACT §8).

import { barSegments, scoreBarTimes } from './gpsync.js';

// How strongly each drum shows up in the low / mid / high onset bands.
const BAND_WEIGHTS = new Map([
  [0x13, [1, 0.2, 0]],     // kick
  [0x1C, [1, 0.2, 0]],     // left bass drum
  [0x12, [0.2, 1, 0.6]],   // snare
  [0x14, [0.4, 0.8, 0]],   // high tom
  [0x15, [0.6, 0.7, 0]],   // low tom
  [0x17, [0.8, 0.5, 0]],   // floor tom
  [0x11, [0, 0.1, 0.8]],   // closed hi-hat
  [0x18, [0, 0.2, 1]],     // open hi-hat
  [0x1B, [0, 0.1, 0.5]],   // pedal hi-hat
  [0x16, [0.2, 0.5, 1]],   // crash
  [0x1A, [0.2, 0.5, 1]],   // left crash
  [0x19, [0, 0.2, 0.6]],   // ride
]);

// The chart's notes as { bar, frac, w }: frac is the note's position in its
// measure as a fraction of the measure's score duration.
export function alignNotes(model) {
  const segs = barSegments(model);
  const notes = [];
  model.bars.forEach((bar, b) => {
    const s = segs[b];
    const secAt = (tick) => {
      let t = 0;
      for (let j = 0; j < s.length; j++) {
        const end = j + 1 < s.length ? s[j + 1].tick : bar.ticks;
        if (tick <= s[j].tick) break;
        t += ((Math.min(tick, end) - s[j].tick) / model.division) * 60 / s[j].bpm;
      }
      return t;
    };
    const len = secAt(bar.ticks);
    const seen = new Set();
    for (const n of bar.notes) {
      const w = BAND_WEIGHTS.get(n.ch);
      if (!w || seen.has(n.ch + ':' + n.tick)) continue;
      seen.add(n.ch + ':' + n.tick);
      notes.push({ bar: b, frac: secAt(n.tick) / len, w });
    }
  });
  return notes;
}

// Measure-start times (length = bars.length + 1) of a parsed DTX chart, ending
// cleanly after the final measure.
export function dtxScoreBarTimes(dtx) {
  const bars = dtx?.bars || [];
  if (!bars.length) return [];
  const times = bars.map((b) => b.time);
  const last = bars[bars.length - 1];
  const prevLen = bars.length >= 2 ? bars[bars.length - 1].time - bars[bars.length - 2].time : 0;
  const lastBpm = dtx.bpmChanges?.length ? dtx.bpmChanges[dtx.bpmChanges.length - 1].bpm : (dtx.bpm > 0 ? dtx.bpm : 120);
  const tailLen = (last.beats || 4) * (60 / (lastBpm > 0 ? lastBpm : 120));
  const end = Math.max(last.time + (tailLen > 0 ? tailLen : prevLen || 2), (dtx.chartEnd || 0) + 0.05);
  times.push(end);
  return times;
}

// Visible drum chips of a parsed DTX chart -> alignBars() note array.
export function alignDtxNotes(dtx) {
  const times = dtxScoreBarTimes(dtx);
  const B = times.length - 1;
  if (B < 1) return [];
  const notes = [];
  const seen = new Set();
  let b = 0;
  for (const c of dtx.chips || []) {
    if (!c.visible) continue;
    const w = BAND_WEIGHTS.get(c.ch);
    if (!w) continue;
    while (b + 1 < B && times[b + 1] <= c.time + 1e-6) b++;
    while (b > 0 && times[b] > c.time + 1e-6) b--;
    const dur = times[b + 1] - times[b];
    if (!(dur > 1e-6)) continue;
    const frac = Math.max(0, Math.min(1, (c.time - times[b]) / dur));
    const key = `${b}:${c.ch}:${Math.round(frac * 192)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    notes.push({ bar: b, frac, w });
  }
  return notes;
}

// Non-destructive timing transform for an attached local recording on a DTX
// chart. Maps score times through optional piecewise-linear `barTimes` plus
// `shiftMs` (positive = chart notes later relative to the recording), shifts
// the timeline so both BGM and all chart events are >= 0, and binds/inserts
// the ch 0x01 BGM chip when bgmWavId & bgmFile are supplied.
export function applyDtxTiming(dtx, { barTimes = null, shiftMs = 0, bgmWavId = null, bgmFile = null, bgmDuration = 0 } = {}) {
  const srcTimes = dtxScoreBarTimes(dtx);
  const B = srcTimes.length - 1;
  const hasWarp = Array.isArray(barTimes) && barTimes.length === B + 1 && B >= 1;
  const shift = (Number(shiftMs) || 0) / 1000;

  // Map a score time (seconds in original DTX) -> audio-relative time (where 0 = start of recording).
  const origBgm = dtx.chips?.find((c) => c.ch === 0x01)?.time ?? 0;
  const mapTime = (t) => {
    if (!hasWarp) return (t - origBgm) + shift;
    if (t <= srcTimes[0]) {
      const s0 = (barTimes[1] - barTimes[0]) / Math.max(1e-6, srcTimes[1] - srcTimes[0]);
      return barTimes[0] + (t - srcTimes[0]) * s0 + shift;
    }
    if (t >= srcTimes[B]) {
      const sN = (barTimes[B] - barTimes[B - 1]) / Math.max(1e-6, srcTimes[B] - srcTimes[B - 1]);
      return barTimes[B] + (t - srcTimes[B]) * sN + shift;
    }
    let lo = 0, hi = B - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (srcTimes[mid] <= t) lo = mid; else hi = mid - 1;
    }
    const frac = (t - srcTimes[lo]) / Math.max(1e-6, srcTimes[lo + 1] - srcTimes[lo]);
    return barTimes[lo] + frac * (barTimes[lo + 1] - barTimes[lo]) + shift;
  };

  const bars0 = (dtx.bars || []).map((b) => ({ ...b, time: mapTime(b.time) }));
  const beats0 = (dtx.beats || []).map((b) => ({ ...b, time: mapTime(b.time) }));
  const bpmChanges0 = (dtx.bpmChanges || []).map((b) => ({ ...b, time: mapTime(b.time) }));
  const chips0 = (dtx.chips || [])
    .filter((c) => !(bgmWavId != null && c.ch === 0x01))
    .map((c) => ({ ...c, time: mapTime(c.time) }));

  // Ensure every event and the recording start (audio time 0) are >= 0.
  let minT = 0;
  for (const b of bars0) if (b.time < minT) minT = b.time;
  for (const c of chips0) if (c.time < minT) minT = c.time;
  const pad = minT < 0 ? -minT : 0;

  const bars = bars0.map((b) => ({ ...b, time: b.time + pad }));
  const beats = beats0.map((b) => ({ ...b, time: b.time + pad }));
  const bpmChanges = bpmChanges0.map((b) => ({ ...b, time: b.time + pad }));
  const chips = chips0.map((c) => ({ ...c, time: c.time + pad }));

  const wavs = new Map(dtx.wavs || []);
  if (bgmWavId != null && bgmFile) {
    wavs.set(bgmWavId, { file: bgmFile, volume: 100, pan: 0 });
    chips.push({ time: pad, ch: 0x01, wav: bgmWavId, visible: false, m: 0, pos: 0 });
    chips.sort((a, b) => a.time - b.time);
  }

  let chartEnd = 0;
  for (const c of chips) if (c.time > chartEnd) chartEnd = c.time;
  if (bgmDuration > 0) chartEnd = Math.max(chartEnd, pad + bgmDuration);

  return { ...dtx, wavs, chips, bars, beats, bpmChanges, chartEnd };
}

// Mono, resampled to the analysis rate.
async function prepareAudio(buffer, sr) {
  const OAC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
  const ctx = new OAC(1, Math.max(1, Math.ceil(buffer.duration * sr)), sr);
  const src = ctx.createBufferSource();
  src.buffer = buffer;
  src.connect(ctx.destination);
  src.start(0);
  return (await ctx.startRendering()).getChannelData(0);
}

async function runAlignJob(buffer, notes, scoreTimes, { pins = [], onProgress, signal } = {}) {
  const { SR } = await import('./align-core.js');
  onProgress?.(0);
  const samples = await prepareAudio(buffer, SR);
  if (signal?.aborted) throw new DOMException('Alignment cancelled', 'AbortError');
  const job = { samples, notes, scoreTimes, pins };

  let worker = null;
  try {
    worker = new Worker(new URL('./align-worker.js', import.meta.url), { type: 'module' });
  } catch { /* no module workers: run here */ }
  if (!worker) {
    const { onsetFeatures, alignBars } = await import('./align-core.js');
    const features = onsetFeatures(job.samples, (p) => onProgress?.(0.4 * p));
    return alignBars(features, job.notes, job.scoreTimes, { pins, onProgress: (p) => onProgress?.(0.4 + 0.6 * p) });
  }

  return new Promise((resolve, reject) => {
    const stop = () => {
      worker.terminate();
      reject(new DOMException('Alignment cancelled', 'AbortError'));
    };
    signal?.addEventListener('abort', stop, { once: true });
    worker.onmessage = (e) => {
      const { progress, result, error } = e.data;
      if (progress !== undefined) { onProgress?.(progress); return; }
      signal?.removeEventListener('abort', stop);
      worker.terminate();
      if (error) reject(new Error(error));
      else resolve(result);
    };
    worker.onerror = (e) => {
      signal?.removeEventListener('abort', stop);
      worker.terminate();
      reject(new Error(e.message || 'The alignment worker failed.'));
    };
    worker.postMessage(job, [job.samples.buffer]);
  });
}

// buffer: the decoded recording. pins: [{ bar, time }]. signal: AbortSignal.
// Resolves to alignBars' result (barTimes, confidence, overall, method, …).
export async function alignRecording(buffer, model, opts = {}) {
  return runAlignJob(buffer, alignNotes(model), scoreBarTimes(model), opts);
}

// Same Worker-backed alignment pipeline for a parsed DTX chart (AUDIO_CONTRACT §8).
export async function alignDtxRecording(buffer, dtx, opts = {}) {
  return runAlignJob(buffer, alignDtxNotes(dtx), dtxScoreBarTimes(dtx), opts);
}
