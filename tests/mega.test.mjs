// MEGA links, crypto helpers and the decrypting fetch, against a mock API/CDN
// that encrypts like MEGA does (Web Crypto, no network).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseMegaUrl, base64UrlToBytes, aesCbcDecryptRaw, aesEcbDecryptRaw, unpackFileKey, decryptMegaAttr,
  makeCtrCounter, resolveMegaDownload, resetMegaCache, downloadMegaFolder,
} from '../js/mega.js';
import { extractRemoteZip } from '../js/zip.js';
import { createZip } from '../js/zipwrite.js';

const subtle = globalThis.crypto.subtle;
const rand = (n) => {
  const out = new Uint8Array(n);
  for (let i = 0; i < n; i += 65536) globalThis.crypto.getRandomValues(out.subarray(i, Math.min(n, i + 65536)));
  return out;
};
const b64url = (bytes) => Buffer.from(bytes).toString('base64').replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');

// Raw (no padding) AES-CBC encryption with a zero IV: Web Crypto appends one
// PKCS#7 block, which is dropped.
async function cbcEncryptRaw(keyBytes, plain) {
  const key = await subtle.importKey('raw', keyBytes, 'AES-CBC', false, ['encrypt']);
  return new Uint8Array(await subtle.encrypt({ name: 'AES-CBC', iv: new Uint8Array(16) }, key, plain)).slice(0, plain.length);
}
async function ecbEncryptRaw(keyBytes, plain) {
  const out = new Uint8Array(plain.length);
  for (let i = 0; i < plain.length; i += 16) out.set(await cbcEncryptRaw(keyBytes, plain.subarray(i, i + 16)), i);
  return out;
}
async function encryptAttr(obj, aesKey) {
  const text = new TextEncoder().encode('MEGA' + JSON.stringify(obj));
  const padded = new Uint8Array(Math.ceil(text.length / 16) * 16);
  padded.set(text);
  return b64url(await cbcEncryptRaw(aesKey, padded));
}
async function ctrEncrypt(aesKey, nonce, plain) {
  const key = await subtle.importKey('raw', aesKey, 'AES-CTR', false, ['encrypt']);
  return new Uint8Array(await subtle.encrypt({ name: 'AES-CTR', counter: makeCtrCounter(nonce, 0), length: 64 }, key, plain));
}

// ---- parseMegaUrl ----

test('parseMegaUrl: files, folder files, folders, legacy forms', () => {
  assert.deepEqual(parseMegaUrl('https://mega.nz/file/py0VEAjK#AEyYqqtBwYaKQWseOyM9oYF_jEADgaQaF60LGjXimDs'),
    { kind: 'file', fileId: 'py0VEAjK', keyStr: 'AEyYqqtBwYaKQWseOyM9oYF_jEADgaQaF60LGjXimDs' });
  assert.deepEqual(parseMegaUrl('https://mega.nz/#!abc!KEY-_1'), { kind: 'file', fileId: 'abc', keyStr: 'KEY-_1' });
  assert.deepEqual(parseMegaUrl('https://mega.co.nz/#!abc!KEY'), { kind: 'file', fileId: 'abc', keyStr: 'KEY' });
  assert.deepEqual(parseMegaUrl('https://mega.nz/folder/kR1BlIQR#Zs6pVnMFjx8sC_VFqX30AA/file/H4ndle-_'),
    { kind: 'folder-file', folderId: 'kR1BlIQR', folderKeyStr: 'Zs6pVnMFjx8sC_VFqX30AA', fileHandle: 'H4ndle-_' });
  assert.deepEqual(parseMegaUrl('https://mega.nz/#F!QAJXkLxY!-gnFJPS_I-8SacbGqUrdxA?Hndl'),
    { kind: 'folder-file', folderId: 'QAJXkLxY', folderKeyStr: '-gnFJPS_I-8SacbGqUrdxA', fileHandle: 'Hndl' });
  assert.deepEqual(parseMegaUrl('https://mega.nz/folder/kR1BlIQR#Zs6pVnMFjx8sC_VFqX30AA'),
    { kind: 'folder', folderId: 'kR1BlIQR', folderKeyStr: 'Zs6pVnMFjx8sC_VFqX30AA' });
  assert.deepEqual(parseMegaUrl('https://mega.co.nz/#F!5x4BiDgQ!EfjomwvurQZMVau2K3OxYg'),
    { kind: 'folder', folderId: '5x4BiDgQ', folderKeyStr: 'EfjomwvurQZMVau2K3OxYg' });
  assert.deepEqual(parseMegaUrl('https://mega.nz/folder/a#b/folder/sub'), { kind: 'folder-dir', folderId: 'a', folderKeyStr: 'b', dirHandle: 'sub' });
  for (const bad of ['https://mega.nz/file/abc', 'https://mega.nz/#!abc', 'https://mega.nz/', 'https://example.com/file/a#b', 'nope', null]) {
    assert.equal(parseMegaUrl(bad), null, String(bad));
  }
});

// ---- crypto helpers ----

test('base64UrlToBytes handles unpadded URL-safe base64', () => {
  const bytes = Uint8Array.from([0xfb, 0xff, 0xfe, 0x00, 0x01]);
  assert.deepEqual(base64UrlToBytes(b64url(bytes)), bytes);
  assert.deepEqual(base64UrlToBytes('-_8'), Uint8Array.from([0xfb, 0xff]));
});

test('aesCbcDecryptRaw / aesEcbDecryptRaw invert raw zero-IV encryption', async () => {
  const key = rand(16);
  for (const n of [16, 32, 48, 160]) {
    const plain = rand(n);
    assert.deepEqual(await aesCbcDecryptRaw(key, await cbcEncryptRaw(key, plain)), plain, `cbc ${n}`);
    assert.deepEqual(await aesEcbDecryptRaw(key, await ecbEncryptRaw(key, plain)), plain, `ecb ${n}`);
  }
  // Zero padding (not PKCS#7) — the trailing block is all zeros.
  const zeros = new Uint8Array(32);
  assert.deepEqual(await aesCbcDecryptRaw(key, await cbcEncryptRaw(key, zeros)), zeros);
  assert.deepEqual(await aesCbcDecryptRaw(key, new Uint8Array(0)), new Uint8Array(0));
  await assert.rejects(aesCbcDecryptRaw(key, new Uint8Array(15)), /multiple of 16/);
});

test('unpackFileKey, decryptMegaAttr, makeCtrCounter', async () => {
  const k32 = rand(32);
  const { aesKey, nonce } = unpackFileKey(k32);
  assert.equal(aesKey.length, 16);
  for (let i = 0; i < 16; i++) assert.equal(aesKey[i], k32[i] ^ k32[i + 16]);
  assert.deepEqual(nonce, k32.slice(16, 24));

  const at = await encryptAttr({ n: 'ドラム Pack.zip', c: 'x' }, aesKey);
  assert.deepEqual(await decryptMegaAttr(at, aesKey), { n: 'ドラム Pack.zip', c: 'x' });
  await assert.rejects(decryptMegaAttr(at, rand(16)), /wrong decryption key|JSON/);

  const c = makeCtrCounter(Uint8Array.from([1, 2, 3, 4, 5, 6, 7, 8]), 0x0102030405);
  assert.deepEqual([...c], [1, 2, 3, 4, 5, 6, 7, 8, 0, 0, 0, 1, 2, 3, 4, 5]);
});

// ---- resolveMegaDownload ----

const CDN = 'https://gfs270n001.userstorage.mega.co.nz/dl/TOKEN';

// A mock MEGA: API (g / f) + CDN serving ciphertext by /<start>-<end> paths.
async function megaMock({ plain, name = 'Song Pack.zip', apiError = null, cdnStatus = 200 }) {
  const k32 = rand(32);
  const { aesKey, nonce } = unpackFileKey(k32);
  const cipher = await ctrEncrypt(aesKey, nonce, plain);
  const at = await encryptAttr({ n: name }, aesKey);
  const folderKey = rand(16);
  const encK = b64url(await ecbEncryptRaw(folderKey, k32));
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url, init });
    if (url.startsWith('https://g.api.mega.co.nz/cs?')) {
      const q = new URL(url).searchParams;
      const [req] = JSON.parse(init.body);
      assert.equal(init.method, 'POST');
      assert.equal(init.headers['Content-Type'], 'text/plain');
      if (apiError != null) return Response.json([apiError]);
      if (req.a === 'g' && req.p === 'FILEID') return Response.json([{ s: plain.length, at, g: CDN }]);
      if (req.a === 'f' && q.get('n') === 'FOLDER1') {
        return Response.json([{ f: [
          { h: 'FOLDER1', t: 1, k: 'FOLDER1:' + b64url(await ecbEncryptRaw(folderKey, rand(16))), a: 'x' },
          { h: 'OTHER', t: 0, k: 'FOLDER1:' + b64url(rand(32)), a: at },
          { h: 'HANDLE1', t: 0, k: 'FOLDER1:' + encK, a: at, s: plain.length },
        ] }]);
      }
      if (req.a === 'g' && req.n === 'HANDLE1' && q.get('n') === 'FOLDER1') return Response.json([{ s: plain.length, g: CDN }]);
      return Response.json([-9]);
    }
    if (url.startsWith(CDN + '/')) {
      assert.equal(init.headers, undefined); // byte range is in the path, never a Range header
      if (cdnStatus !== 200) return new Response('', { status: cdnStatus });
      const [, a, b] = /\/(\d+)-(\d+)$/.exec(url);
      return new Response(cipher.slice(Number(a), Number(b) + 1));
    }
    throw new Error('unexpected fetch ' + url);
  };
  return { fetchFn, calls, k32, folderKey, cipher };
}

const fileUrl = (k32) => `https://mega.nz/file/FILEID#${b64url(k32)}`;
const bytesOf = async (resp) => new Uint8Array(await resp.arrayBuffer());

test('resolveMegaDownload: standalone file -> name, size, decrypting HEAD / Range / full GET', async () => {
  const plain = rand(100_003);
  const m = await megaMock({ plain });
  const r = await resolveMegaDownload(fileUrl(m.k32), { fetchFn: m.fetchFn });
  assert.deepEqual([r.url, r.name, r.size], [CDN, 'Song Pack.zip', plain.length]);
  const apiCall = m.calls.find((c) => c.url.startsWith('https://g.api'));
  assert.equal(apiCall.url, 'https://g.api.mega.co.nz/cs?id=1');
  assert.deepEqual(JSON.parse(apiCall.init.body), [{ a: 'g', g: 1, ssl: 2, p: 'FILEID' }]);

  const head = await r.fetchFn(r.url, { method: 'HEAD' });
  assert.deepEqual([head.status, head.headers.get('Content-Length')], [200, String(plain.length)]);

  // Unaligned ranges decrypt exactly like the whole file.
  for (const [s, e] of [[0, 15], [1, 1], [7, 40], [16, 31], [4095, 70_001], [99_990, 100_002], [99_990, 200_000]]) {
    const resp = await r.fetchFn(r.url, { headers: { Range: `bytes=${s}-${e}` } });
    const end = Math.min(e, plain.length - 1);
    assert.equal(resp.status, 206);
    assert.equal(resp.headers.get('Content-Range'), `bytes ${s}-${end}/${plain.length}`);
    assert.deepEqual(await bytesOf(resp), plain.slice(s, end + 1), `${s}-${e}`);
  }
  const viaHeaders = await r.fetchFn(r.url, { headers: new Headers({ range: 'bytes=33-' }) });
  assert.deepEqual(await bytesOf(viaHeaders), plain.slice(33));
  const cdnCall = m.calls.filter((c) => c.url.startsWith(CDN)).at(-1);
  assert.equal(cdnCall.url, `${CDN}/32-${plain.length - 1}`); // aligned down to 16

  const full = await r.fetchFn(r.url);
  assert.equal(full.headers.get('Content-Length'), String(plain.length));
  assert.deepEqual(await bytesOf(full), plain);
});

test('resolveMegaDownload: full download streams 4 MB chunks', async () => {
  const plain = rand(9 * 1024 * 1024 + 5);
  const m = await megaMock({ plain });
  const r = await resolveMegaDownload(fileUrl(m.k32), { fetchFn: m.fetchFn });
  const before = m.calls.length;
  const reader = (await r.fetchFn(r.url)).body.getReader();
  const pieces = [];
  for (;;) { const { done, value } = await reader.read(); if (done) break; pieces.push(value); }
  assert.deepEqual(pieces.map((p) => p.length), [4194304, 4194304, 1048581]);
  assert.deepEqual(m.calls.slice(before).map((c) => c.url), [
    `${CDN}/0-4194303`, `${CDN}/4194304-8388607`, `${CDN}/8388608-${plain.length - 1}`,
  ]);
  assert.deepEqual(Buffer.concat(pieces), Buffer.from(plain));
});

test('resolveMegaDownload: file inside a shared folder (cached node list)', async () => {
  resetMegaCache();
  const plain = rand(5000);
  const m = await megaMock({ plain, name: 'Inner.rar' });
  const url = `https://mega.nz/folder/FOLDER1#${b64url(m.folderKey)}/file/HANDLE1`;
  const r = await resolveMegaDownload(url, { fetchFn: m.fetchFn });
  assert.deepEqual([r.name, r.size, r.url], ['Inner.rar', 5000, CDN]);
  assert.deepEqual(await bytesOf(await r.fetchFn(r.url)), plain);
  const api = m.calls.filter((c) => c.url.startsWith('https://g.api')).map((c) => [c.url, JSON.parse(c.init.body)[0]]);
  assert.deepEqual(api, [
    ['https://g.api.mega.co.nz/cs?id=1&n=FOLDER1', { a: 'f', c: 1, r: 1 }],
    ['https://g.api.mega.co.nz/cs?id=2&n=FOLDER1', { a: 'g', g: 1, ssl: 2, n: 'HANDLE1' }],
  ]);
  await resolveMegaDownload(`https://mega.nz/#F!FOLDER1!${b64url(m.folderKey)}?HANDLE1`, { fetchFn: m.fetchFn });
  assert.equal(m.calls.filter((c) => /a":"f"/.test(c.init.body || '')).length, 1); // folder list cached
  await assert.rejects(resolveMegaDownload(`https://mega.nz/folder/FOLDER1#${b64url(m.folderKey)}/file/MISSING`, { fetchFn: m.fetchFn }), /not found/);
  resetMegaCache();
});

test('resolveMegaDownload + extractRemoteZip: Range mode and whole-file mode', async () => {
  const chart = new Blob(['#TITLE: mega\n'.repeat(500)]);
  const audio = new Blob([rand(1_500_000)]);
  const video = new Blob([rand(2_500_000)]);
  const zip = new Uint8Array(await (await createZip([
    { name: 'song/chart.dtx', blob: chart }, { name: 'song/bgm.ogg', blob: audio }, { name: 'song/movie.mp4', blob: video },
  ])).arrayBuffer());
  const m = await megaMock({ plain: zip });
  const r = await resolveMegaDownload(fileUrl(m.k32), { fetchFn: m.fetchFn });
  const ranged = await extractRemoteZip(r.url, { fetchFn: r.fetchFn, size: r.size, skip: (n) => n.endsWith('.mp4') });
  assert.equal(ranged.stats.usedRange, true);
  assert.ok(ranged.stats.downloadedBytes < zip.length - 2_000_000);
  assert.deepEqual(ranged.map((f) => f.name), ['song/chart.dtx', 'song/bgm.ogg']);
  assert.equal(await ranged[0].blob.text(), await chart.text());
  assert.deepEqual(new Uint8Array(await ranged[1].blob.arrayBuffer()), new Uint8Array(await audio.arrayBuffer()));
  assert.deepEqual(ranged.skipped.map((s) => s.name), ['song/movie.mp4']);

  const whole = await extractRemoteZip(r.url, { fetchFn: r.fetchFn, size: r.size });
  assert.equal(whole.stats.usedRange, false);
  assert.equal(whole.length, 3);
});

test('resolveMegaDownload: MEGA errors and bad links', async () => {
  const plain = rand(64);
  for (const [code, re] of [
    [-9, /not found or removed/], [-16, /blocked/], [-11, /access denied/], [-3, /temporarily unavailable/],
    [-18, /temporarily unavailable/], [-17, /quota exceeded/], [-99, /MEGA error -99/],
  ]) {
    const m = await megaMock({ plain, apiError: code });
    await assert.rejects(resolveMegaDownload(fileUrl(m.k32), { fetchFn: m.fetchFn }), (e) => re.test(e.message) && e.megaCode === code, String(code));
  }
  const m = await megaMock({ plain });
  await assert.rejects(resolveMegaDownload('https://mega.nz/folder/abc#def', { fetchFn: m.fetchFn }), /folder/);
  await assert.rejects(resolveMegaDownload('https://example.com/x', { fetchFn: m.fetchFn }), /Not a MEGA link/);
  await assert.rejects(resolveMegaDownload('https://mega.nz/file/FILEID#short', { fetchFn: m.fetchFn }), /decryption key/);

  // CDN bandwidth limit on a streamed download.
  const q = await megaMock({ plain, cdnStatus: 509 });
  const r = await resolveMegaDownload(fileUrl(q.k32), { fetchFn: q.fetchFn });
  await assert.rejects((await r.fetchFn(r.url)).arrayBuffer(), /quota exceeded/);
  assert.equal((await r.fetchFn(r.url, { headers: { Range: 'bytes=0-9' } })).status, 509);
});

// ---- downloadMegaFolder ----

// A shared folder ROOT > SONGDIR (chart.dtx, bgm.ogg, movie.mp4, sub/ > key.wav
// and sub/deep/ > deeper/ > too-deep.wav) with real MEGA encryption.
async function megaFolderMock({ apiError = null } = {}) {
  const folderKey = rand(16);
  const nodes = [];
  const plain = {};
  const keys = {};
  const addDir = async (h, p, name) => {
    const k16 = rand(16);
    nodes.push({ h, p, t: 1, k: `ROOT:${b64url(await ecbEncryptRaw(folderKey, k16))}`, a: await encryptAttr({ n: name }, k16) });
  };
  const addFile = async (h, p, name, size) => {
    const k32 = rand(32);
    const { aesKey, nonce } = unpackFileKey(k32);
    plain[h] = rand(size);
    keys[h] = await ctrEncrypt(aesKey, nonce, plain[h]);
    nodes.push({ h, p, t: 0, s: size, k: `ROOT:${b64url(await ecbEncryptRaw(folderKey, k32))}`, a: await encryptAttr({ n: name }, aesKey) });
  };
  await addDir('ROOT', 'OWNER', 'chronon');
  await addDir('SONGDIR', 'ROOT', 'Artist - Song');
  await addFile('DTX', 'SONGDIR', 'chart.dtx', 3000);
  await addFile('OGG', 'SONGDIR', 'bgm.ogg', 5_000_000);
  await addFile('MP4', 'SONGDIR', 'movie.mp4', 70_000);
  await addDir('SUB', 'SONGDIR', 'sub');
  await addFile('WAV', 'SUB', 'key.wav', 1234);
  await addDir('DEEP', 'SUB', 'deep');
  await addDir('DEEPER', 'DEEP', 'deeper');
  await addFile('TOODEEP', 'DEEPER', 'too-deep.wav', 10);
  await addFile('OTHER', 'ROOT', 'Other.zip', 10);
  const calls = [];
  const fetchFn = async (url, init = {}) => {
    calls.push({ url, body: init.body });
    if (init.signal?.aborted) throw init.signal.reason;
    if (url.startsWith('https://g.api.mega.co.nz/cs?')) {
      const [req] = JSON.parse(init.body);
      if (apiError != null) return Response.json([apiError]);
      if (req.a === 'f') return Response.json([{ f: nodes }]);
      if (req.a === 'g') return Response.json([{ s: plain[req.n].length, g: `${CDN}/${req.n}` }]);
    }
    const m = /\/dl\/TOKEN\/(\w+)\/(\d+)-(\d+)$/.exec(url);
    if (m) return new Response(keys[m[1]].slice(Number(m[2]), Number(m[3]) + 1));
    throw new Error('unexpected fetch ' + url);
  };
  return { fetchFn, calls, folderKey, plain };
}

test('downloadMegaFolder: decrypts a song sub-tree, skips videos before asking for CDN URLs', async () => {
  resetMegaCache();
  const m = await megaFolderMock();
  const url = `https://mega.nz/folder/FOLDER2#${b64url(m.folderKey)}/folder/SONGDIR`;
  const progress = [];
  const out = await downloadMegaFolder(url, { fetchFn: m.fetchFn, skip: (n) => n.endsWith('.mp4'), onProgress: (p) => progress.push(p) });
  assert.deepEqual(out.map((f) => f.name).sort(), ['bgm.ogg', 'chart.dtx', 'sub/key.wav']); // depth 3 not walked
  for (const f of out) {
    const h = { 'bgm.ogg': 'OGG', 'chart.dtx': 'DTX', 'sub/key.wav': 'WAV' }[f.name];
    assert.deepEqual(new Uint8Array(await f.blob.arrayBuffer()), m.plain[h], f.name);
  }
  assert.deepEqual(out.skipped, [{ name: 'movie.mp4', size: 70_000 }]);
  assert.deepEqual(out.stats, { downloadedBytes: 5_004_234, fullBytes: 5_074_234, usedRange: false });
  const gets = m.calls.filter((c) => /"a":"g"/.test(c.body || '')).map((c) => JSON.parse(c.body)[0].n).sort();
  assert.deepEqual(gets, ['DTX', 'OGG', 'WAV']); // never MP4
  assert.ok(m.calls.some((c) => c.url === 'https://g.api.mega.co.nz/cs?id=2&n=FOLDER2'));
  const last = progress.at(-1);
  assert.deepEqual([last.phase, last.loaded, last.total, last.skippedBytes], ['download', 5_004_234, 5_004_234, 70_000]);
  assert.ok(progress.length > 3);
  resetMegaCache();
});

test('downloadMegaFolder: abort, missing folder, bad links', async () => {
  resetMegaCache();
  const m = await megaFolderMock();
  const key = b64url(m.folderKey);
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(downloadMegaFolder(`https://mega.nz/folder/FOLDER2#${key}/folder/SONGDIR`, { fetchFn: m.fetchFn, signal: ac.signal }),
    (e) => e.name === 'AbortError');
  const ac2 = new AbortController();
  const p = downloadMegaFolder(`https://mega.nz/folder/FOLDER2#${key}/folder/SONGDIR`, {
    fetchFn: m.fetchFn, signal: ac2.signal, onProgress: (x) => { if (x.loaded > 0) ac2.abort(); },
  });
  await assert.rejects(p, (e) => e.name === 'AbortError');
  await assert.rejects(downloadMegaFolder(`https://mega.nz/folder/FOLDER2#${key}/folder/NOPE`, { fetchFn: m.fetchFn }), /not found/);
  await assert.rejects(downloadMegaFolder(`https://mega.nz/folder/FOLDER2#${key}`, { fetchFn: m.fetchFn }), /song-folder/);
  await assert.rejects(downloadMegaFolder('https://mega.nz/folder/FOLDER2#short/folder/SONGDIR', { fetchFn: m.fetchFn }), /decryption key/);
  resetMegaCache();
});
