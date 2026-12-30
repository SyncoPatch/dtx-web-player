import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chartForTier } from '../js/ui/library-views.js';

const songFull = {
  dtxs: [
    { path: 'bsc.dtx', label: 'BASIC', level: 24 },
    { path: 'adv.dtx', label: 'ADVANCED', level: 43 },
    { path: 'ext.dtx', label: 'EXTREME', level: 52 },
    { path: 'mas.dtx', label: 'MASTER', level: 63 },
  ],
};

const songNoExt = {
  dtxs: [
    { path: 'bsc.dtx', label: 'BASIC', level: 30 },
    { path: 'adv.dtx', label: 'ADVANCED', level: 55 },
    { path: 'mas.dtx', label: 'MASTER', level: 82 },
  ],
};

test('chartForTier returns exact tier match when present', () => {
  assert.equal(chartForTier(songFull, 'bsc').d.path, 'bsc.dtx');
  assert.equal(chartForTier(songFull, 'adv').d.path, 'adv.dtx');
  assert.equal(chartForTier(songFull, 'ext').d.path, 'ext.dtx');
  assert.equal(chartForTier(songFull, 'mas').d.path, 'mas.dtx');
});

test('chartForTier falls back to closest tier (ties break toward harder)', () => {
  // Missing 'ext' between 'adv' (dist 1) and 'mas' (dist 1) -> picks 'mas'.
  assert.equal(chartForTier(songNoExt, 'ext').d.path, 'mas.dtx');
  // Missing 'real' -> closest is 'mas'.
  assert.equal(chartForTier(songFull, 'real').d.path, 'mas.dtx');
});

test('chartForTier defaults to hardest chart when preferredTier is null', () => {
  assert.equal(chartForTier(songFull, null).d.path, 'mas.dtx');
  assert.equal(chartForTier({ dtxs: [] }, 'ext'), null);
});
