// archive.js: format detection, ZIP delegation, remote RAR/7z download path.
// (libarchive itself needs a browser Worker; it isn't loaded here.)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { archiveKind, extractArchive, extractRemoteArchive } from '../js/archive.js';
import { createZip } from '../js/zipwrite.js';

const zipOf = (files) => createZip(files.map(([name, text]) => ({ name, blob: new Blob([text]) })));

test('archiveKind: extensions and magic bytes', () => {
  assert.equal(archiveKind('Pack.ZIP'), 'zip');
  assert.equal(archiveKind('a/b/Pack.rar'), 'rar');
  assert.equal(archiveKind(' songs.7z '), '7z');
  assert.equal(archiveKind('song.dtx'), null);
  assert.equal(archiveKind(''), null);
  assert.equal(archiveKind(null), null);
  assert.equal(archiveKind(Uint8Array.from([0x50, 0x4b, 0x03, 0x04, 0, 0])), 'zip');
  assert.equal(archiveKind(Uint8Array.from([0x50, 0x4b, 0x05, 0x06])), 'zip');
  assert.equal(archiveKind(new TextEncoder().encode('Rar!\x1a\x07\x01\x00')), 'rar');
  assert.equal(archiveKind(Uint8Array.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c, 0, 4]).buffer), '7z');
  assert.equal(archiveKind(Uint8Array.from([0x37, 0x7a, 0xbc])), null);
  assert.equal(archiveKind(new Uint8Array(8)), null);
});

test('extractArchive: ZIPs (and unknown data) go through extractZip with skip', async () => {
  const zip = await zipOf([['s/chart.dtx', '#TITLE: x'], ['s/movie.mp4', 'video']]);
  for (const src of [zip, new Uint8Array(await zip.arrayBuffer()), await zip.arrayBuffer()]) {
    const out = await extractArchive(src, { name: 'pack.zip', skip: (n) => n.endsWith('.mp4') });
    assert.deepEqual(out.map((f) => f.name), ['s/chart.dtx']);
    assert.equal(await out[0].blob.text(), '#TITLE: x');
    assert.deepEqual(out.skipped, [{ name: 's/movie.mp4', size: 5 }]);
  }
  // A ZIP misnamed .rar is still a ZIP (magic bytes win).
  assert.equal((await extractArchive(zip, { name: 'wrong.rar' })).length, 2);
  await assert.rejects(extractArchive(new Blob(['not an archive']), { name: 'x.bin' }), /Not a ZIP/);
});

function mockFetch(resp) {
  const calls = [];
  const fn = async (url, init = {}) => { calls.push({ url, init }); return typeof resp === 'function' ? resp(url, init) : resp; };
  return { fn, calls };
}

test('extractRemoteArchive: ZIPs delegate to extractRemoteZip', async () => {
  const zip = new Uint8Array(await (await zipOf([['a.dtx', 'A'], ['b.ogg', 'B']])).arrayBuffer());
  const { fn, calls } = mockFetch((url, init) => (init.method === 'HEAD'
    ? new Response(null, { headers: { 'Content-Length': String(zip.length) } })
    : new Response(zip, { headers: { 'Content-Length': String(zip.length) } })));
  const progress = [];
  const out = await extractRemoteArchive('https://x.test/p.zip', { name: 'p.zip', fetchFn: fn, onProgress: (p) => progress.push(p.phase) });
  assert.deepEqual(out.map((f) => f.name), ['a.dtx', 'b.ogg']);
  assert.equal(out.stats.usedRange, false);
  assert.equal(calls[0].init.method, 'HEAD'); // extractRemoteZip's probe
  assert.ok(progress.includes('download'));
  // No name or format: treated as ZIP too.
  assert.equal((await extractRemoteArchive('https://x.test/get?id=1', { fetchFn: fn, size: zip.length })).length, 2);
});

test('extractRemoteArchive: RAR/7z downloads whole, rejects web pages and HTTP errors', async () => {
  const html = mockFetch(new Response('<html>quota</html>', { headers: { 'Content-Type': 'text/html; charset=utf-8' } }));
  await assert.rejects(extractRemoteArchive('https://x.test/p', { format: 'rar', fetchFn: html.fn }), (e) => e.code === 'HTML_RESPONSE');
  assert.equal(html.calls.length, 1);
  assert.equal(html.calls[0].init.method, undefined); // one plain GET, no HEAD / Range
  assert.equal(html.calls[0].init.headers, undefined);

  const notFound = mockFetch(new Response('', { status: 404 }));
  await assert.rejects(extractRemoteArchive('https://x.test/p.7z', { name: 'p.7z', fetchFn: notFound.fn }), /HTTP 404/);

  // The download itself (progress), then extraction; a ZIP body labelled
  // rar exercises the whole path without the libarchive Worker.
  const zip = new Uint8Array(await (await zipOf([['c.dtx', 'C']])).arrayBuffer());
  const ok = mockFetch(new Response(zip));
  const progress = [];
  const out = await extractRemoteArchive('https://x.test/p.rar', { name: 'p.rar', size: zip.length, fetchFn: ok.fn, onProgress: (p) => progress.push(p) });
  assert.deepEqual(out.map((f) => f.name), ['c.dtx']);
  assert.deepEqual(out.stats, { downloadedBytes: zip.length, fullBytes: zip.length, usedRange: false });
  assert.deepEqual(progress.at(-1), { phase: 'download', loaded: zip.length, total: zip.length, fullBytes: zip.length, skippedBytes: 0 });

  const ac = new AbortController();
  ac.abort();
  await assert.rejects(extractRemoteArchive('https://x.test/p.rar', { name: 'p.rar', fetchFn: mockFetch(new Response(zip)).fn, signal: ac.signal }), (e) => e.name === 'AbortError');
});
