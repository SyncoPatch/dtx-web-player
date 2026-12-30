// Chart-only DTX backing audio (AUDIO_CONTRACT §8): DTX alignment inputs,
// the non-destructive timing transform, a synthetic align round trip, and
// the YouTube backing's pure helpers.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDTX } from '../js/dtx.js';
import { dtxScoreBarTimes, alignDtxNotes, applyDtxTiming } from '../js/align.js';
import { SR, onsetFeatures, alignBars } from '../js/align-core.js';
import { parseYouTubeId, closestYouTubeRate, computeDriftAction } from '../js/ytback.js';

const BARS = 16, BAR_S = 2; // 4/4 at 120 BPM
const near = (a, b, eps = 1e-6) => Math.abs(a - b) <= eps;

// Groove in every measure: kicks on 1 and 3, snares on 2 and 4, eighth hi-hats.
// The BGM chip (WAV01, a file the song doesn't have) sits at measure bgmBar.
function chartText({ bgmBar = 0, firstBar = 0 } = {}) {
  const m = (n) => String(n).padStart(3, '0');
  const lines = ['#TITLE: Test', '#BPM: 120', '#WAV01: missing-bgm.ogg', '#WAV02: hh.wav', '#WAV03: kick.wav', '#WAV04: snare.wav'];
  lines.push(`#${m(bgmBar)}01: 01`);
  for (let b = firstBar; b < BARS; b++) {
    lines.push(`#${m(b)}11: ${'02'.repeat(8)}`);
    lines.push(`#${m(b)}13: 0300000003000000`);
    lines.push(`#${m(b)}12: 0000040000000400`);
  }
  return lines.join('\n');
}

const KIND = { 0x11: 'hh', 0x13: 'kick', 0x12: 'snare' };

test('dtxScoreBarTimes: one start per measure plus the end of the last', () => {
  const dtx = parseDTX(chartText());
  const times = dtxScoreBarTimes(dtx);
  // The parser closes the chart with one more measure line after the last.
  assert.equal(dtx.bars.length, BARS + 1);
  assert.equal(times.length, dtx.bars.length + 1);
  times.forEach((t, b) => assert.ok(near(t, b * BAR_S), `bar ${b}: ${t}`));
  assert.deepEqual(dtxScoreBarTimes({ bars: [] }), []);
});

test('alignDtxNotes: every visible drum chip, placed in its measure with band weights', () => {
  const dtx = parseDTX(chartText());
  const notes = alignDtxNotes(dtx);
  assert.equal(notes.length, BARS * 12); // 8 hi-hats + 2 kicks + 2 snares
  for (const n of notes) {
    assert.ok(n.bar >= 0 && n.bar < BARS); // never the empty closing measure
    assert.ok(n.frac >= 0 && n.frac < 1);
    assert.equal(n.w.length, 3);
  }
  const kicks = notes.filter((n) => n.w[0] === 1 && n.w[1] === 0.2);
  assert.equal(kicks.length, BARS * 2);
  assert.deepEqual([...new Set(kicks.map((n) => n.frac))].sort(), [0, 0.5]);
  // BGM and other non-drum chips are left out.
  assert.equal(alignDtxNotes({ ...dtx, chips: dtx.chips.filter((c) => c.ch === 0x01) }).length, 0);
});

const BGM = { bgmWavId: 1295, bgmFile: 'audio/song.mp3' };
const bgmChips = (d) => d.chips.filter((c) => c.ch === 0x01);
const drumTimes = (d) => d.chips.filter((c) => c.visible).map((c) => c.time);

test('applyDtxTiming: positive shift puts notes later against the recording, all times >= 0', () => {
  // The chart's BGM starts at measure 1 (2 s); drums from measure 1.
  const dtx = parseDTX(chartText({ bgmBar: 1, firstBar: 1 }));
  const out = applyDtxTiming(dtx, { shiftMs: 500, ...BGM, bgmDuration: 30 });
  const bgm = bgmChips(out);
  assert.equal(bgm.length, 1);
  assert.equal(bgm[0].wav, 1295);
  assert.equal(out.wavs.get(1295).file, 'audio/song.mp3');
  // Measure 0 maps to -1.5 s, so the timeline is padded by 1.5 s and the
  // recording starts there.
  assert.ok(near(bgm[0].time, 1.5));
  assert.ok(near(Math.min(...drumTimes(out)) - bgm[0].time, 0.5));
  assert.ok(out.bars.every((b) => b.time >= 0) && out.chips.every((c) => c.time >= 0));
  assert.ok(near(out.bars[0].time, 0));
  assert.ok(out.chartEnd >= bgm[0].time + 30 - 1e-9);
});

test('applyDtxTiming: negative shift pads so the earliest note stays at >= 0', () => {
  const dtx = parseDTX(chartText({ bgmBar: 1, firstBar: 1 }));
  const out = applyDtxTiming(dtx, { shiftMs: -500, ...BGM });
  const [bgm] = bgmChips(out);
  assert.ok(near(bgm.time, 2.5)); // measure 0 at -2.5 s before padding
  assert.ok(near(Math.min(...drumTimes(out)) - bgm.time, -0.5));
  assert.ok(out.bars.every((b) => b.time >= -1e-9) && out.chips.every((c) => c.time >= -1e-9));
  // Spacing between notes is untouched by a plain shift.
  const a = drumTimes(dtx), b = drumTimes(out);
  assert.ok(near(b[b.length - 1] - b[0], a[a.length - 1] - a[0]));
});

test('applyDtxTiming: barTimes warp + shift, replacing the missing BGM, without touching the input', () => {
  const dtx = parseDTX(chartText({ bgmBar: 0 }));
  const before = structuredClone(dtx);
  // The recording reaches measure b at 3 + 1.9 b seconds (a little faster).
  const barTimes = Array.from({ length: dtx.bars.length + 1 }, (_, b) => 3 + 1.9 * b);
  const out = applyDtxTiming(dtx, { barTimes, shiftMs: 100, ...BGM, bgmDuration: 40 });

  assert.deepEqual(dtx, before, 'input dtx was modified');
  assert.equal(out.wavs.get(1).file, 'missing-bgm.ogg'); // definitions kept, just unused
  const bgm = bgmChips(out);
  assert.equal(bgm.length, 1);
  assert.equal(bgm[0].wav, 1295);
  assert.ok(near(bgm[0].time, 0)); // nothing maps below 0: no padding
  out.bars.forEach((bar, b) => assert.ok(near(bar.time, 3 + 1.9 * b + 0.1), `bar ${b}: ${bar.time}`));
  // A snare on beat 2 of measure 5 lands a quarter of the way through it.
  const snare = out.chips.filter((c) => c.ch === 0x12 && c.m === 5).sort((x, y) => x.time - y.time)[0];
  assert.ok(near(snare.time, 3 + 1.9 * 5.25 + 0.1), `snare at ${snare.time}`);
  assert.ok(out.chartEnd >= 40);
  for (let i = 1; i < out.chips.length; i++) assert.ok(out.chips[i].time >= out.chips[i - 1].time);
});

// Synthesized drum recording of a chart's visible chips at audio times audioOf(score time).
function render(dtx, audioOf, seconds) {
  const out = new Float32Array(Math.round(seconds * SR));
  let seed = 11;
  const noise = () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 2 ** 31) - 1;
  for (const c of dtx.chips) {
    const kind = KIND[c.ch];
    if (!c.visible || !kind) continue;
    const s0 = Math.round(audioOf(c.time) * SR);
    let prev = 0;
    for (let i = 0; i < 0.15 * SR && s0 + i < out.length; i++) {
      const t = i / SR;
      let v;
      if (kind === 'kick') v = Math.sin(2 * Math.PI * 60 * t) * Math.exp(-t / 0.06);
      else if (kind === 'snare') v = (0.6 * noise() + 0.4 * Math.sin(2 * Math.PI * 220 * t)) * Math.exp(-t / 0.04);
      else { const x = noise(); v = (x - prev) * 0.5 * Math.exp(-t / 0.015); prev = x; }
      out[s0 + i] += 0.5 * v;
    }
  }
  return out;
}

test('round trip: aligning a synthetic recording recovers its offset, and the timed chart hits it', () => {
  const dtx = parseDTX(chartText());
  // The recording starts the chart 1.7 s in and plays 2% slower.
  const audioOf = (t) => 1.7 + 1.02 * t;
  const samples = render(dtx, audioOf, audioOf(BARS * BAR_S) + 1);
  const scoreTimes = dtxScoreBarTimes(dtx);
  const res = alignBars(onsetFeatures(samples), alignDtxNotes(dtx), scoreTimes);
  const errMs = res.barTimes.map((t, b) => Math.abs(t - audioOf(scoreTimes[b])) * 1000);
  assert.ok(Math.max(...errMs.slice(0, BARS)) < 15, `errors ${errMs.map((e) => e.toFixed(1))}`);

  // With those barTimes, every drum chip sounds where the recording has it,
  // counted from the attached BGM chip.
  const out = applyDtxTiming(dtx, { barTimes: res.barTimes, ...BGM });
  const [bgm] = bgmChips(out);
  const src = dtx.chips.filter((c) => c.visible);
  const dst = out.chips.filter((c) => c.visible);
  assert.equal(dst.length, src.length);
  let worst = 0;
  for (let i = 0; i < src.length; i++) worst = Math.max(worst, Math.abs(dst[i].time - bgm.time - audioOf(src[i].time)));
  assert.ok(worst < 0.02, `worst chip error ${(worst * 1000).toFixed(1)} ms`);
});

test('parseYouTubeId: bare ids and every common URL form', () => {
  const id = 'dQw4w9WgXcQ';
  for (const s of [
    id, ` ${id} `,
    `https://www.youtube.com/watch?v=${id}`,
    `https://youtube.com/watch?feature=share&v=${id}&t=42s`,
    `https://m.youtube.com/watch?v=${id}`,
    `https://music.youtube.com/watch?v=${id}&list=RD`,
    `youtube.com/watch?v=${id}`,
    `https://youtu.be/${id}`,
    `https://youtu.be/${id}?t=10`,
    `https://www.youtube.com/embed/${id}?start=5`,
    `https://www.youtube-nocookie.com/embed/${id}`,
    `https://www.youtube.com/shorts/${id}`,
    `https://www.youtube.com/live/${id}?si=abc`,
  ]) assert.equal(parseYouTubeId(s), id, s);
  for (const s of ['', null, undefined, 'short', 'https://vimeo.com/123456789', `https://example.com/watch?v=${id}`,
    'https://www.youtube.com/watch?v=tooShort', 'https://www.youtube.com/channel/UCabc', 'not a url at all'
  ]) assert.equal(parseYouTubeId(s), null, String(s));
});

test('closestYouTubeRate: nearest supported rate', () => {
  assert.equal(closestYouTubeRate(1), 1);
  assert.equal(closestYouTubeRate(0.95), 1);
  assert.equal(closestYouTubeRate(0.8), 0.75);
  assert.equal(closestYouTubeRate(1.1), 1);
  assert.equal(closestYouTubeRate(1.2), 1.25);
  assert.equal(closestYouTubeRate(1.4), 1.5);
  assert.equal(closestYouTubeRate(1.9), 2);
  assert.equal(closestYouTubeRate(0.3), 0.25);
  assert.equal(closestYouTubeRate(0.1), 0.25);
  assert.equal(closestYouTubeRate(3), 2);
  assert.equal(closestYouTubeRate(NaN), 1);
  assert.equal(closestYouTubeRate(0), 1);
});

test('computeDriftAction: none within 80 ms, 50% nudge up to 600 ms, seek beyond, hold before 0', () => {
  assert.deepEqual(computeDriftAction(10.05, 10, 0), { action: 'none', deltaSec: 0 });
  assert.deepEqual(computeDriftAction(9.95, 10, 0), { action: 'none', deltaSec: 0 });
  assert.deepEqual(computeDriftAction(0.08, 0, 0), { action: 'none', deltaSec: 0 });

  let a = computeDriftAction(10.3, 10, 0); // video ahead: advance the chart
  assert.equal(a.action, 'nudge');
  assert.ok(near(a.deltaSec, 0.15));
  a = computeDriftAction(9.8, 10, 0);      // video behind: hold the chart back
  assert.equal(a.action, 'nudge');
  assert.ok(near(a.deltaSec, -0.1));
  a = computeDriftAction(12.5, 10, 2000);  // offset counted in
  assert.equal(a.action, 'nudge');
  assert.ok(near(a.deltaSec, 0.25));

  assert.deepEqual(computeDriftAction(11, 10, 0), { action: 'seek', deltaSec: 10 });
  assert.deepEqual(computeDriftAction(5, 10, 1500), { action: 'seek', deltaSec: 11.5 });
  assert.deepEqual(computeDriftAction(0, 1, -3000), { action: 'hold', deltaSec: 2 });
  a = computeDriftAction(0, 0.5, -1000);
  assert.equal(a.action, 'hold');
  assert.ok(near(a.deltaSec, 0.5));
  assert.deepEqual(computeDriftAction(20, 10, undefined), { action: 'seek', deltaSec: 10 });
});
