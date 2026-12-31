// DTXManiaNX song-select (5_*) menu art: collected from skin ZIPs alongside
// the gameplay graphics, exposed as blob: URLs by Skin#getMenuUrls().
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MENU_SKIN_FILES, SKIN_FILES, collectSkinFiles, Skin } from '../js/skin.js';

const bytes = (s = 'x') => new TextEncoder().encode(s);

test('MENU_SKIN_FILES lists the song-select images (and no videos)', () => {
  for (const f of ['5_background.jpg', '5_background.png', '5_header panel.png', '5_footer panel.png',
    '5_status panel.png', '5_preimage default.png']) {
    assert.ok(MENU_SKIN_FILES.has(f), `has ${f}`);
    assert.ok(SKIN_FILES.has(f), `${f} is stored with the skin`);
  }
  for (const f of MENU_SKIN_FILES) {
    assert.equal(f, f.toLowerCase(), 'lowercased basenames');
    assert.match(f, /\.(png|jpe?g)$/, `${f} is an image`);
  }
  assert.ok(!MENU_SKIN_FILES.has('5_background.mp4') && !SKIN_FILES.has('5_background.mp4'));
});

test('collectSkinFiles keeps 5_* menu art next to 7_chips_drums.png and drops videos', () => {
  const files = collectSkinFiles([
    { name: 'MySkin/Graphics/7_chips_drums.png', data: bytes('chips') },
    { name: 'MySkin/Graphics/5_background.jpg', data: bytes('bg') },
    { name: 'MySkin/Graphics/5_Status Panel.png', data: bytes('status') },
    { name: 'MySkin\\Graphics\\5_preimage default.png', data: bytes('pre') },
    { name: 'MySkin/Graphics/5_background.mp4', data: bytes('video') },
    { name: 'MySkin/Graphics/readme.txt', data: bytes('txt') },
  ]);
  const names = files.map((f) => f.name).sort();
  assert.deepEqual(names, ['5_background.jpg', '5_preimage default.png', '5_status panel.png', '7_chips_drums.png']);
  for (const f of files) assert.ok(f.blob instanceof Blob);
});

test('Skin#getMenuUrls maps slots to cached blob: URLs; dispose() revokes them', async () => {
  const blobs = new Map([
    ['5_background.png', new Blob([bytes('bg')], { type: 'image/png' })],
    ['5_status panel.png', new Blob([bytes('st')], { type: 'image/png' })],
    ['5_preimage default.png', new Blob([bytes('pi')], { type: 'image/png' })],
  ]);
  const skin = new Skin(new Map(), blobs);
  assert.equal(skin.hasMenu, true);
  const urls = skin.getMenuUrls();
  assert.deepEqual(Object.keys(urls).sort(), ['barBox', 'barBoxSelected', 'barScore', 'barSelected',
    'bg', 'bpmPanel', 'diffPanel', 'footer', 'header', 'historyPanel', 'preimage', 'status']);
  assert.equal(urls.header, null);
  assert.equal(urls.footer, null);
  for (const k of ['bg', 'status', 'preimage']) assert.match(urls[k], /^blob:/, `${k} is a blob: URL`);
  assert.deepEqual(skin.getMenuUrls(), urls, 'URLs are cached, not re-created');
  const res = await fetch(urls.status).catch(() => null);
  if (res) assert.equal(await res.text(), 'st');

  skin.dispose();
  assert.equal(skin.hasMenu, false);
  const after = skin.getMenuUrls();
  for (const v of Object.values(after)) assert.equal(v, null, 'no menu art after dispose()');
});

test('SKIN_FILES / MENU_SKIN_FILES include the ApproveDTX gameplay + song-select art', () => {
  for (const f of ['screenplaydrums chip wave.png', 'screenplaydrums chip star.png', 'screenplaydrums chip star_sd.png',
    '7_bpmbarl.png', '7_bpmbarr.png', '7_gauge.png', '7_gauge_bar.png', '7_gauge_mask.png',
    '7_drum_progress_bg.png', '7_skillpanel.png', '7_jacketpanel.png']) {
    assert.ok(SKIN_FILES.has(f), `SKIN_FILES has ${f}`);
    assert.ok(!MENU_SKIN_FILES.has(f), `${f} is decoded as gameplay art, not menu art`);
  }
  for (const f of ['5_bar score selected.png', '5_difficulty panel.png', '5_play history panel.png',
    '5_bpm.png', '5_graph panel drums.png', '5_preimage panel.png']) {
    assert.ok(MENU_SKIN_FILES.has(f), `MENU_SKIN_FILES has ${f}`);
    assert.ok(SKIN_FILES.has(f), `${f} is stored with the skin`);
  }
  for (const f of SKIN_FILES) assert.equal(f, f.toLowerCase(), 'lowercased basenames');
  assert.ok(!SKIN_FILES.has('7_fillin effect.png'), 'multi-MB fill-in art stays out');
});

test('Skin#getMenuUrls resolves the bar / panel slots and dispose() revokes them', () => {
  const slotFiles = {
    barScore: '5_bar score.png', barSelected: '5_bar score selected.png',
    barBox: '5_bar box.png', barBoxSelected: '5_bar box selected.png',
    diffPanel: '5_difficulty panel.png', historyPanel: '5_play history panel.png', bpmPanel: '5_bpm.png',
  };
  const blobs = new Map(Object.values(slotFiles).map((n) => [n, new Blob([bytes(n)], { type: 'image/png' })]));
  const skin = new Skin(new Map(), blobs);
  const urls = skin.getMenuUrls();
  for (const slot of Object.keys(slotFiles)) assert.match(urls[slot], /^blob:/, `${slot} is a blob: URL`);
  assert.equal(new Set(Object.keys(slotFiles).map((s) => urls[s])).size, 7, 'one URL per file');

  const revoked = [];
  const orig = URL.revokeObjectURL;
  URL.revokeObjectURL = (u) => { revoked.push(u); return orig.call(URL, u); };
  try { skin.dispose(); } finally { URL.revokeObjectURL = orig; }
  for (const slot of Object.keys(slotFiles)) assert.ok(revoked.includes(urls[slot]), `${slot} URL revoked`);
  assert.ok(Object.values(skin.getMenuUrls()).every((v) => v === null));
});

test('Skin gameplay accessors: wave, star (OH -> HH), bpm rails, gauge, panels', () => {
  const fake = (name) => ({ name, close() { this.closed = true; } });
  const names = ['screenplaydrums chip wave.png', 'screenplaydrums chip star.png', 'screenplaydrums chip star_hh.png',
    '7_bpmbarl.png', '7_bpmbarr.png', '7_gauge.png', '7_gauge_bar.png', '7_gauge_mask.png',
    '7_drum_progress_bg.png', '7_skillpanel.png', '7_jacketpanel.png'];
  const skin = new Skin(new Map(names.map((n) => [n, fake(n)])));
  assert.equal(skin.wave().name, 'screenplaydrums chip wave.png');
  assert.equal(skin.star('OH').name, 'screenplaydrums chip star_hh.png', 'OH uses the HH star');
  assert.equal(skin.star('HH').name, 'screenplaydrums chip star_hh.png');
  assert.equal(skin.star('SD').name, 'screenplaydrums chip star.png', 'missing per-lane star -> generic');
  assert.equal(skin.star('LBD').name, 'screenplaydrums chip star.png', 'LBD -> LP -> generic');
  assert.equal(skin.bpmRail('L').name, '7_bpmbarl.png');
  assert.equal(skin.bpmRail('R').name, '7_bpmbarr.png');
  assert.equal(skin.gaugeFrame.name, '7_gauge.png');
  assert.equal(skin.gaugeBar.name, '7_gauge_bar.png');
  assert.equal(skin.gaugeMask.name, '7_gauge_mask.png');
  assert.equal(skin.progressBg.name, '7_drum_progress_bg.png');
  assert.equal(skin.skillPanel.name, '7_skillpanel.png');
  assert.equal(skin.jacketPanel.name, '7_jacketpanel.png');
  skin.dispose();

  const bare = new Skin(new Map());
  assert.equal(bare.wave(), null);
  assert.equal(bare.star('OH'), null);
  assert.equal(bare.bpmRail('L'), null);
  assert.equal(bare.bpmRail('R'), null);
  for (const k of ['gaugeFrame', 'gaugeBar', 'gaugeMask', 'progressBg', 'skillPanel', 'jacketPanel']) {
    assert.equal(bare[k], null, `${k} is null when absent`);
  }
});

test('a skin without menu art reports no URLs', () => {
  const skin = new Skin(new Map());
  assert.equal(skin.hasMenu, false);
  assert.ok(Object.values(skin.getMenuUrls()).every((v) => v === null));
  skin.dispose();
});
