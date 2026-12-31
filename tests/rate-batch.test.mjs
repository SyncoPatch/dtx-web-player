// rate.mjs selectBatch: which charts a rating run reads.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectBatch } from '../tools/catalog-sync/rate.mjs';

const song = (sourceId, n, extra = {}) => ({
  uid: `${sourceId}:${n}`, sourceId, title: `${sourceId} ${n}`, url: `https://example.com/${sourceId}-${n}.zip`, ...extra,
});
const many = (sourceId, count, extra) => Array.from({ length: count }, (_, i) => song(sourceId, i, extra));
const uids = (batch) => batch.map((s) => s.uid);
const game = { packKind: 'game', pack: 'GITADORA' };

test('selectBatch: half of a run goes to game songs without an artist, the rest round-robin', () => {
  const songs = [...many('a', 5), ...many('od', 10, game), ...many('b', 5)];
  assert.deepEqual(uids(selectBatch(songs, {}, { maxCharts: 8 }, 0, {})),
    ['od:0', 'od:1', 'od:2', 'od:3', 'a:0', 'od:4', 'b:0', 'a:1']);
  // no search index: plain round-robin, as before
  assert.deepEqual(uids(selectBatch(songs, {}, { maxCharts: 4 }, 0)), ['a:0', 'od:0', 'b:0', 'a:1']);
});

test('selectBatch: songs with an artist (listed or in the index) or already read get no priority', () => {
  const songs = [...many('a', 4), song('od', 1, { ...game, artist: 'X' }), song('od', 2, game), song('od', 3, game), song('od', 4, game)];
  const cache = { 'od:3': { ok: false, ts: 0, perm: true } };
  const batch = uids(selectBatch(songs, cache, { maxCharts: 6 }, 10, { 'od:2': { ar: 'Y' } }));
  assert.equal(batch[0], 'od:4');
  assert.deepEqual(batch.slice(1), ['a:0', 'od:1', 'a:1', 'od:2', 'a:2']);
});
