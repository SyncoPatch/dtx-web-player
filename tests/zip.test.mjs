// node --test tests/*.test.mjs   (Node 20+; fixtures are built with python3's zipfile)
import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { extractZip, extractRemoteZip, coalesceByteRanges } from '../js/zip.js';

let dir;
const PY = String.raw`
import sys, zipfile, os
out = sys.argv[1]
audio = os.urandom(50_000)           # incompressible, like real audio
text = ('#TITLE: test\n#BPM: 120\n' * 400).encode()
video = os.urandom(300_000)
with zipfile.ZipFile(f'{out}/basic.zip', 'w') as z:
    z.writestr(zipfile.ZipInfo('song/'), b'')                                   # directory entry
    z.writestr('song/chart.dtx', text, compress_type=zipfile.ZIP_DEFLATED)
    z.writestr('song/bgm.ogg', audio, compress_type=zipfile.ZIP_STORED)
    z.writestr('song/movie.avi', video, compress_type=zipfile.ZIP_STORED)
    z.writestr('song/abcdef.wav', b'RIFFsjis', compress_type=zipfile.ZIP_STORED)  # renamed to Shift-JIS below
    z.comment = b'x' * 1000
for name, data in [('chart.dtx', text), ('bgm.ogg', audio), ('movie.avi', video)]:
    open(f'{out}/{name}', 'wb').write(data)
# Zip64: more than 65535 entries forces the Zip64 end records.
with zipfile.ZipFile(f'{out}/many.zip', 'w', allowZip64=True) as z:
    for i in range(70000):
        z.writestr(f'f/{i}.txt', str(i))
    z.writestr('f/big.bin', b'z' * 100_000, compress_type=zipfile.ZIP_DEFLATED)
# Over 2 MiB so extractRemoteZip uses Range requests; the tail is a kept file.
bga = os.urandom(2_500_000)
tailfile = os.urandom(80_000)
with zipfile.ZipFile(f'{out}/remote.zip', 'w') as z:
    z.writestr('song/chart.dtx', text, compress_type=zipfile.ZIP_DEFLATED)
    z.writestr('song/bgm.ogg', audio, compress_type=zipfile.ZIP_STORED)
    z.writestr('song/movie.avi', video, compress_type=zipfile.ZIP_STORED)
    z.writestr('song/se1.wav', b'RIFF1' * 200, compress_type=zipfile.ZIP_STORED)
    z.writestr('song/se2.wav', b'RIFF2' * 200, compress_type=zipfile.ZIP_DEFLATED)
    z.writestr('song/bga.mp4', bga, compress_type=zipfile.ZIP_STORED)
    z.writestr('song/zz.ogg', tailfile, compress_type=zipfile.ZIP_STORED)
for name, data in [('bga.mp4', bga), ('zz.ogg', tailfile)]:
    open(f'{out}/{name}', 'wb').write(data)
`;

before(() => {
  dir = mkdtempSync(join(tmpdir(), 'ziptest-'));
  execFileSync('python3', ['-I', '-c', PY, dir]);
  // Give one entry a Shift-JIS name without the UTF-8 flag, as Japanese
  // Windows zips do: same byte length as the placeholder.
  const zip = readFileSync(join(dir, 'basic.zip'));
  const from = Buffer.from('abcdef');
  const to = Buffer.from([0x83, 0x68, 0x83, 0x89, 0x83, 0x80]); // ドラム
  let i = 0, n = 0;
  while ((i = zip.indexOf(from, i)) >= 0) { to.copy(zip, i); i += 6; n++; }
  assert.equal(n, 2); // local + central header
  writeFileSync(join(dir, 'basic.zip'), zip);
});

const bytes = async (b) => new Uint8Array(await b.arrayBuffer());

test('stored, deflated and Shift-JIS entries match the originals', async () => {
  const entries = await extractZip(new Blob([readFileSync(join(dir, 'basic.zip'))]));
  const by = new Map(entries.map((e) => [e.name, e.blob]));
  assert.deepEqual([...by.keys()].sort(), ['song/bgm.ogg', 'song/chart.dtx', 'song/movie.avi', 'song/ドラム.wav']);
  for (const f of ['chart.dtx', 'bgm.ogg', 'movie.avi']) {
    assert.deepEqual(await bytes(by.get('song/' + f)), new Uint8Array(readFileSync(join(dir, f))), f);
  }
  assert.equal(new TextDecoder().decode(await bytes(by.get('song/ドラム.wav'))), 'RIFFsjis');
  assert.deepEqual(entries.skipped, []);
});

test('ArrayBuffer input still works', async () => {
  const buf = readFileSync(join(dir, 'basic.zip'));
  const entries = await extractZip(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.length));
  assert.equal(entries.length, 4);
});

test('skipped entries are never read', async () => {
  const ranges = [];
  class SpyBlob extends Blob {
    slice(start, end) { ranges.push([start, end]); return super.slice(start, end); }
  }
  const raw = readFileSync(join(dir, 'basic.zip'));
  const entries = await extractZip(new SpyBlob([raw]), { skip: (n) => n.endsWith('.avi') });
  assert.deepEqual(entries.map((e) => e.name).sort(), ['song/bgm.ogg', 'song/chart.dtx', 'song/ドラム.wav']);
  assert.deepEqual(entries.skipped, [{ name: 'song/movie.avi', size: 300_000 }]);
  // The video's data (300 KB) must not fall inside any range we sliced.
  const at = raw.indexOf(readFileSync(join(dir, 'movie.avi')).subarray(0, 64));
  assert.ok(at > 0);
  // The fixed-size tail read (end record search, up to 64 KB of comment) is
  // allowed to overlap; nothing else may.
  const tail = ranges.filter(([, e]) => e === raw.length);
  assert.equal(tail.length, 1);
  assert.ok(raw.length - tail[0][0] <= 22 + 65535 + 20);
  for (const [s, e] of ranges.filter((r) => r !== tail[0])) {
    assert.ok(e <= at || s >= at + 300_000, `read ${s}-${e} overlaps the video`);
  }
});

test('Zip64 archive with more than 65535 entries', async () => {
  const entries = await extractZip(new Blob([readFileSync(join(dir, 'many.zip'))]));
  assert.equal(entries.length, 70001);
  const by = new Map(entries.map((e) => [e.name, e.blob]));
  assert.equal(await by.get('f/69999.txt').text(), '69999');
  assert.equal((await bytes(by.get('f/big.bin'))).length, 100_000);
});

test('rejects a non-ZIP', async () => {
  await assert.rejects(extractZip(new Blob(['hello'])), /Not a ZIP/);
});

// ---- coalesceByteRanges ----

test('coalesceByteRanges merges near spans, keeps big gaps and caps chunk size', () => {
  const spans = [
    { start: 1000, end: 2000, id: 'b' },
    { start: 0, end: 1000, id: 'a' },          // unsorted input
    { start: 2100, end: 2500, id: 'c' },       // 100-byte gap: merged
    { start: 302_500, end: 302_600, id: 'd' }, // 300 KB gap: new chunk
    { start: 302_600 + 262_144, end: 302_700 + 262_144, id: 'e' }, // gap == maxGap: merged
  ];
  const chunks = coalesceByteRanges(spans);
  assert.deepEqual(chunks.map((c) => [c.start, c.end, c.items.map((i) => i.id)]), [
    [0, 2500, ['a', 'b', 'c']],
    [302_500, 302_700 + 262_144, ['d', 'e']],
  ]);
  assert.equal(chunks[0].items[0], spans[1]); // the original span objects
  // maxSpan splits a run of adjacent spans; maxGap 0 still joins touching ones.
  const run = Array.from({ length: 5 }, (_, i) => ({ start: i * 100, end: (i + 1) * 100 }));
  assert.deepEqual(coalesceByteRanges(run, { maxSpan: 250 }).map((c) => [c.start, c.end]), [[0, 200], [200, 400], [400, 500]]);
  assert.deepEqual(coalesceByteRanges(run, { maxGap: 0 }).map((c) => [c.start, c.end]), [[0, 500]]);
  assert.equal(coalesceByteRanges([{ start: 0, end: 10 }, { start: 11, end: 20 }], { maxGap: 0 }).length, 2);
  // Overlapping spans stay one chunk; an oversized single span is its own chunk.
  assert.deepEqual(coalesceByteRanges([{ start: 0, end: 50 }, { start: 10, end: 20 }]).map((c) => [c.start, c.end]), [[0, 50]]);
  assert.equal(coalesceByteRanges([{ start: 0, end: 10 }, { start: 10, end: 1e9 }], { maxSpan: 100 }).length, 2);
  assert.deepEqual(coalesceByteRanges([]), []);
});

// ---- extractRemoteZip (mock HTTP) ----

// A fake server for one file. range: answer Range with 206 (else ignore it: 200).
// head: 'ok' | 405 | 'throw'. html: send text/html (a quota / sign-in page).
function mockServer(buf, { range = true, head = 'ok', html = false } = {}) {
  const log = [];
  const ct = { 'Content-Type': html ? 'text/html; charset=utf-8' : 'application/octet-stream' };
  const fetchFn = async (url, opts = {}) => {
    if (opts.signal?.aborted) throw opts.signal.reason;
    const method = opts.method || 'GET';
    const r = opts.headers?.Range;
    log.push({ url, method, range: r });
    if (method === 'HEAD') {
      if (head === 'throw') throw new TypeError('Failed to fetch');
      if (head === 405) return new Response(null, { status: 405 });
      return new Response(null, { status: 200, headers: { ...ct, 'Content-Length': String(buf.length) } });
    }
    if (r && range) {
      const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(r);
      return new Response(buf.subarray(+a, +b + 1), { status: 206, headers: ct });
    }
    return new Response(buf, { status: 200, headers: { ...ct, 'Content-Length': String(buf.length) } });
  };
  const ranges = () => log.filter((l) => l.range).map((l) => {
    const [, a, b] = /^bytes=(\d+)-(\d+)$/.exec(l.range);
    return [+a, +b + 1];
  });
  return { fetchFn, log, ranges };
}

const isVideo = (n) => /\.(avi|mp4)$/.test(n);

async function checkRemoteContents(entries) {
  const by = new Map(entries.map((e) => [e.name, e.blob]));
  assert.deepEqual([...by.keys()].sort(), ['song/bgm.ogg', 'song/chart.dtx', 'song/se1.wav', 'song/se2.wav', 'song/zz.ogg']);
  for (const f of ['chart.dtx', 'bgm.ogg', 'zz.ogg']) {
    assert.deepEqual(await bytes(by.get('song/' + f)), new Uint8Array(readFileSync(join(dir, f))), f);
  }
  assert.equal(await by.get('song/se1.wav').text(), 'RIFF1'.repeat(200));
  assert.equal(await by.get('song/se2.wav').text(), 'RIFF2'.repeat(200));
  assert.deepEqual(entries.skipped.map((s) => [s.name, s.size]).sort(),
    [['song/bga.mp4', 2_500_000], ['song/movie.avi', 300_000]]);
}

test('extractRemoteZip: 206 Range mode never requests skipped video bytes', async () => {
  const raw = readFileSync(join(dir, 'remote.zip'));
  const srv = mockServer(raw);
  const progress = [];
  const entries = await extractRemoteZip('https://example.test/remote.zip', {
    skip: isVideo, fetchFn: srv.fetchFn, onProgress: (p) => progress.push(p),
  });
  await checkRemoteContents(entries);

  // HEAD, the tail, then the kept entries in three coalesced chunks:
  // chart+bgm, se1+se2 (after the 300 KB avi), zz (after the 2.5 MB mp4).
  assert.equal(srv.log[0].method, 'HEAD');
  assert.ok(srv.log.slice(1).every((l) => l.method === 'GET' && l.range));
  const ranges = srv.ranges();
  assert.equal(ranges.length, 4);
  assert.deepEqual(ranges[0], [raw.length - (22 + 65535 + 20), raw.length]);
  for (const f of ['movie.avi', 'bga.mp4']) {
    const data = readFileSync(join(dir, f));
    const at = raw.indexOf(data.subarray(0, 64));
    assert.ok(at > 0);
    for (const [s, e] of ranges) assert.ok(e <= at || s >= at + data.length, `requested ${s}-${e} overlaps ${f}`);
  }
  const requested = ranges.reduce((n, [s, e]) => n + e - s, 0);
  assert.equal(entries.stats.usedRange, true);
  assert.equal(entries.stats.fullBytes, raw.length);
  assert.equal(entries.stats.downloadedBytes, requested);
  // ~65 KB tail + ~135 KB of kept files out of ~2.9 MB.
  assert.ok(requested < 250_000, `downloaded ${requested} of ${raw.length}`);

  const dl = progress.filter((p) => p.phase === 'download');
  const last = dl[dl.length - 1];
  assert.equal(last.loaded, last.total);
  assert.equal(last.fullBytes, raw.length);
  assert.ok(last.skippedBytes >= 2_800_000);
  const ex = progress.filter((p) => p.phase === 'extract');
  assert.deepEqual(ex.map((p) => p.loaded), [1, 2, 3, 4, 5]);
});

test('extractRemoteZip: Zip64 and a central directory outside the tail via Range', async () => {
  const raw = readFileSync(join(dir, 'many.zip'));
  assert.ok(raw.length > 2 * 1024 * 1024);
  const srv = mockServer(raw);
  const keep = new Set(['f/5.txt', 'f/big.bin']);
  const entries = await extractRemoteZip('https://example.test/many.zip', { skip: (n) => !keep.has(n), fetchFn: srv.fetchFn });
  assert.deepEqual(entries.map((e) => e.name), ['f/5.txt', 'f/big.bin']);
  assert.equal(await entries[0].blob.text(), '5');
  assert.equal((await bytes(entries[1].blob)).length, 100_000);
  assert.equal(entries.skipped.length, 69_999);
  assert.equal(entries.stats.usedRange, true);
  assert.equal(srv.ranges().length, 4); // tail, central directory, two far-apart entries
});

test('extractRemoteZip: a server ignoring Range (200) is extracted from that response', async () => {
  const raw = readFileSync(join(dir, 'remote.zip'));
  const srv = mockServer(raw, { range: false });
  const entries = await extractRemoteZip('https://example.test/remote.zip', { skip: isVideo, fetchFn: srv.fetchFn });
  await checkRemoteContents(entries);
  assert.deepEqual(entries.stats, { downloadedBytes: raw.length, fullBytes: raw.length, usedRange: false });
  assert.equal(srv.log.length, 2); // HEAD + the ranged GET answered in full; no second download
});

test('extractRemoteZip: HEAD 405 or a failing HEAD falls back to one plain GET', async () => {
  const raw = readFileSync(join(dir, 'remote.zip'));
  for (const head of [405, 'throw']) {
    const srv = mockServer(raw, { head });
    const progress = [];
    const entries = await extractRemoteZip('https://example.test/remote.zip', {
      skip: isVideo, fetchFn: srv.fetchFn, onProgress: (p) => progress.push(p),
    });
    await checkRemoteContents(entries);
    assert.deepEqual(srv.log.map((l) => [l.method, l.range]), [['HEAD', undefined], ['GET', undefined]]);
    assert.deepEqual(entries.stats, { downloadedBytes: raw.length, fullBytes: raw.length, usedRange: false });
    assert.equal(progress.at(-1).loaded, raw.length);
  }
});

test('extractRemoteZip: a known size skips HEAD and goes straight to 206 Range', async () => {
  const raw = readFileSync(join(dir, 'remote.zip'));
  const srv = mockServer(raw, { head: 'throw' });
  const entries = await extractRemoteZip('https://example.test/remote.zip', { skip: isVideo, fetchFn: srv.fetchFn, size: raw.length });
  await checkRemoteContents(entries);
  assert.ok(srv.log.every((l) => l.method === 'GET' && l.range));
  assert.deepEqual(srv.ranges()[0], [raw.length - (22 + 65535 + 20), raw.length]);
  assert.equal(entries.stats.usedRange, true);
  assert.equal(entries.stats.fullBytes, raw.length);
});

test('extractRemoteZip: a refused Range request falls back to a plain GET', async () => {
  const raw = readFileSync(join(dir, 'remote.zip'));
  const srv = mockServer(raw);
  const fetchFn = async (url, opts = {}) => {
    if (opts.headers?.Range) throw new TypeError('Failed to fetch');
    return srv.fetchFn(url, opts);
  };
  const entries = await extractRemoteZip('https://example.test/remote.zip', { skip: isVideo, fetchFn, size: raw.length });
  await checkRemoteContents(entries);
  assert.deepEqual(entries.stats, { downloadedBytes: raw.length, fullBytes: raw.length, usedRange: false });
});

test('extractRemoteZip: small files and no skip use a plain GET', async () => {
  const srv = mockServer(readFileSync(join(dir, 'basic.zip'))); // under 2 MiB
  const entries = await extractRemoteZip('https://example.test/basic.zip', { skip: isVideo, fetchFn: srv.fetchFn });
  assert.equal(entries.length, 3);
  assert.deepEqual(entries.skipped, [{ name: 'song/movie.avi', size: 300_000 }]);
  assert.equal(srv.ranges().length, 0);
  const big = mockServer(readFileSync(join(dir, 'remote.zip')));
  const all = await extractRemoteZip('https://example.test/remote.zip', { fetchFn: big.fetchFn });
  assert.equal(all.length, 7);
  assert.equal(big.ranges().length, 0);
  assert.equal(all.stats.usedRange, false);
});

test('extractRemoteZip: an HTML page (quota / private file) is HTML_RESPONSE', async () => {
  const raw = readFileSync(join(dir, 'remote.zip'));
  await assert.rejects(
    extractRemoteZip('https://example.test/x', { skip: isVideo, fetchFn: mockServer(raw, { html: true }).fetchFn }),
    (e) => e.code === 'HTML_RESPONSE');
  // Also when only the GET (after a refused HEAD) returns the page.
  await assert.rejects(
    extractRemoteZip('https://example.test/x', { fetchFn: mockServer(raw, { html: true, head: 405 }).fetchFn }),
    (e) => e.code === 'HTML_RESPONSE');
});

test('extractRemoteZip: HTTP errors reject', async () => {
  const fetchFn = async () => new Response('nope', { status: 404 });
  await assert.rejects(extractRemoteZip('https://example.test/x', { fetchFn }), /HTTP 404/);
});

test('extractRemoteZip: AbortSignal cancels Range and plain downloads', async () => {
  const raw = readFileSync(join(dir, 'remote.zip'));
  for (const opts of [{}, { head: 405 }]) {
    const ac = new AbortController();
    const srv = mockServer(raw, opts);
    await assert.rejects(extractRemoteZip('https://example.test/remote.zip', {
      skip: isVideo, fetchFn: srv.fetchFn, signal: ac.signal,
      onProgress: (p) => { if (p.phase === 'download' && p.loaded > 0) ac.abort(); },
    }), (e) => e.name === 'AbortError');
  }
  // Already aborted: nothing gets past the HEAD.
  const ac = new AbortController();
  ac.abort();
  const srv = mockServer(raw);
  await assert.rejects(
    extractRemoteZip('https://example.test/remote.zip', { skip: isVideo, fetchFn: srv.fetchFn, signal: ac.signal }),
    (e) => e.name === 'AbortError');
  assert.equal(srv.log.length, 0);
});
