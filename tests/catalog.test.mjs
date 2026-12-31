// Song catalog: link resolution, source parsing, filtering, download queue.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  BUILTIN_SOURCES, COMMUNITY_DIRECTORY, resolveDownloadUrl, parseSourceInput, gvizUrl, parseGvizResponse,
  parseJsonCatalog, parseArchiveOrgMetadata, fetchCatalogSource, distinctCharters, buildInstalledMatcher,
  isEntryInstalled, isOtherCatalogChart, filterCatalog, createDownloadQueue, resolveOneDriveDownloadUrl, resetOneDriveAuthCache,
  resolveGoogleDriveDownloadUrl, applyRelayAvailability, resolveRelayDownloadUrl,
  downloadOneDriveFolder, downloadGoogleDriveFolder, applySearchIndex, applyQualityIndex, lookupItunesPreview,
  packKeyOf, buildPacks, groupCatalogEntries, difficultyTier, difficultyHalfStep, defaultSortDir, CATALOG_SORT_KEYS, CATALOG_GROUPS,
  dedupeDownloadList, filterPacks, cleanItunesTitle, cleanItunesArtist, previewArtistAliasesFor,
} from '../js/catalog.js';
import fs from 'node:fs';
import { createSearchEngine } from '../js/search.js';

// A gviz response as Google Sheets sends it. Cells: plain values, null, or { v, f }.
const gviz = (labels, rows) => '/*O_o*/\ngoogle.visualization.Query.setResponse(' + JSON.stringify({
  version: '0.6', reqId: '0', status: 'ok', sig: '1',
  table: {
    cols: labels.map((label, i) => ({ id: String.fromCharCode(65 + i), label, type: 'string' })),
    rows: rows.map((r) => ({ c: r.map((v) => (v == null ? null : typeof v === 'object' ? v : { v })) })),
  },
}) + ');';

const src = (id, extra = {}) => ({ id, name: id, ...extra });

// ---- built-ins ----

test('built-in sources and the community directory', () => {
  assert.deepEqual(BUILTIN_SOURCES.map((s) => s.id), ['community', 'furukon', 'azd', 'subpardtx', 'yuunagi']);
  assert.ok(BUILTIN_SOURCES.every((s) => s.builtin && s.enabled));
  assert.equal(BUILTIN_SOURCES.find((s) => s.id === 'furukon').assetBaseUrl, 'https://dtx.furukon.com/uploads/');
  const by = (st) => COMMUNITY_DIRECTORY.filter((d) => d.status === st);
  assert.equal(by('featured').length, 20);
  assert.equal(by('active').length, 43);
  assert.equal(by('inactive').length, 23);
  for (const d of COMMUNITY_DIRECTORY) {
    assert.ok(d.name && /^https?:\/\//.test(d.url) && d.kind, d.name);
  }
  const nue = COMMUNITY_DIRECTORY.find((d) => d.name === 'Nue Tora');
  assert.deepEqual([nue.status, nue.url, nue.kind], ['inactive', 'http://mashi227.blog.fc2.com/', 'blog']);
  assert.equal(COMMUNITY_DIRECTORY.find((d) => d.name === 'ふたべ ゆる').url, 'http://futabe.yokochou.com/dtx_menu.html');
  assert.equal(new Set(COMMUNITY_DIRECTORY.map((d) => d.name)).size, COMMUNITY_DIRECTORY.length);
});

test('community directory: YouTube, Bilibili and Niconico charters', () => {
  const find = (name) => COMMUNITY_DIRECTORY.find((d) => d.name === name);
  assert.deepEqual({ ...find('Tako Rice Drum DTX') },
    { name: 'Tako Rice Drum DTX', url: 'https://www.youtube.com/@takoricedrumdtx2199', kind: 'youtube', status: 'active' });
  const hyena = find('爱打鼓的鬣狗 (Bilibili)');
  assert.deepEqual([hyena.status, hyena.kind, hyena.note], ['active', 'web', 'Bilibili DTX/GITADORA customs']);
  assert.equal(new URL(hyena.url).searchParams.get('keyword'), '爱打鼓的鬣狗 DTXMania');
  const shark = find('小鲨鱼万事屋Official (Bilibili)');
  assert.deepEqual([shark.status, shark.kind, shark.note], ['active', 'web', 'Bilibili DTX customs']);
  assert.equal(new URL(shark.url).searchParams.get('keyword'), '小鲨鱼万事屋Official DTXMania');
  const appendix = find('appendix');
  assert.deepEqual([appendix.status, appendix.url, appendix.kind, appendix.note],
    ['inactive', 'https://www.nicovideo.jp/mylist/9083181', 'niconico', 'Classic ear-copied DTX customs']);
  const nico = find('音ゲー創作譜面 (Niconico)');
  assert.deepEqual([nico.status, nico.url, nico.kind, nico.note],
    ['inactive', 'https://www.nicovideo.jp/mylist/33914416', 'niconico', undefined]);
});

test('parseJsonCatalog: noAudio ("chart only") flag', () => {
  const { entries } = parseJsonCatalog({ songs: [
    { id: 'a', title: 'Chart Only', url: 'https://example.com/a.zip', noAudio: true, youtube: 'dQw4w9WgXcQ' },
    { id: 'b', title: 'Full', url: 'https://example.com/b.zip' },
    { id: 'c', title: 'Odd value', url: 'https://example.com/c.zip', noAudio: 0 },
  ] }, src('community'));
  assert.deepEqual(entries.map((e) => [e.title, e.noAudio]), [['Chart Only', true], ['Full', false], ['Odd value', false]]);
  assert.equal(entries[0].youtube, 'dQw4w9WgXcQ');
});

// ---- resolveDownloadUrl ----

test('resolveDownloadUrl: Google Drive files, folders and RAR/7z', () => {
  const direct = 'https://drive.usercontent.google.com/download?id=1AbC_d-9&export=download&confirm=t';
  for (const u of [
    'https://drive.google.com/file/d/1AbC_d-9/view?usp=sharing',
    'https://drive.google.com/open?id=1AbC_d-9',
    'https://drive.google.com/uc?export=download&id=1AbC_d-9',
  ]) {
    assert.deepEqual(resolveDownloadUrl(u), { url: direct, direct: true, host: 'gdrive', fileId: '1AbC_d-9' }, u);
  }
  const rar = resolveDownloadUrl('https://drive.google.com/file/d/XYZ/view', 'Pack.RAR');
  assert.equal(rar.direct, true);
  assert.equal(rar.format, 'rar');
  assert.equal(rar.fileId, 'XYZ');
  assert.equal(rar.reason, undefined);
  assert.equal(resolveDownloadUrl('https://drive.google.com/file/d/XYZ/view', 'a.7z').format, '7z');
  for (const u of [
    'https://drive.google.com/drive/folders/1g0CQ36K8wMS2y65kogde4eHLAtqYrsb8?usp=sharing',
    'https://drive.google.com/drive/u/2/folders/1CDcahUcOLjGB69Cnz7yf3oiuVQImHtd_',
    'https://drive.google.com/folderview?id=1gSsPRJm2R4AT6GiuaMntlld96gimndTA',
  ]) {
    const r = resolveDownloadUrl(u);
    assert.equal(r.host, 'gdrive-folder', u);
    assert.equal(r.direct, false);
    assert.equal(r.url, u);
  }
});

test('resolveDownloadUrl: archive.org, GitHub, non-CORS hosts, plain links', () => {
  const iaZip = 'https://archive.org/download/raredtxgda/Some%20Pack.zip';
  assert.deepEqual(resolveDownloadUrl(iaZip), {
    url: iaZip, direct: false, host: 'archive-org', needsRelay: true,
    reason: 'archive.org needs a CORS relay — set Relay URL in Sources… or open in browser',
  });
  assert.deepEqual(resolveDownloadUrl(iaZip, '', { hasRelay: true }), { url: iaZip, direct: true, host: 'archive-org', needsRelay: true });
  const ia7z = resolveDownloadUrl('https://archive.org/download/raredtxgda/pack.7z', '', { hasRelay: true });
  assert.deepEqual([ia7z.direct, ia7z.format, ia7z.needsRelay], [true, '7z', true]);
  assert.equal(resolveDownloadUrl('https://archive.org/download/raredtxgda/meta.xml', '', { hasRelay: true }).direct, false);
  assert.equal(resolveDownloadUrl('https://archive.org/details/raredtxgda').direct, false);

  assert.deepEqual(resolveDownloadUrl('https://github.com/user/repo/blob/main/songs/a%20b.zip'),
    { url: 'https://raw.githubusercontent.com/user/repo/main/songs/a%20b.zip', direct: true, host: 'github' });
  assert.deepEqual(resolveDownloadUrl('https://github.com/user/repo/raw/main/p.rar'),
    { url: 'https://raw.githubusercontent.com/user/repo/main/p.rar', direct: true, host: 'github', format: 'rar' });

  // Relay-capable hosts: blocked without a relay, downloadable with one.
  for (const [u, host, fmt] of [
    ['https://f005.backblazeb2.com/file/DrumGameDTX/LADYBABY%20-%20Doradora%20Busters.zip', 'backblaze', undefined],
    ['https://www.mediafire.com/file/abc123/Pack.rar/file', 'mediafire', undefined],
    ['https://www.dropbox.com/s/3v98d1gmmort7ww/English.zip?dl=0', 'dropbox', undefined],
    ['https://www.dropbox.com/s/x/Pack.7z?dl=0', 'dropbox', '7z'],
    ['https://ux.getuploader.com/dtx/download/1', 'getuploader', undefined],
    ['http://dtx0.blog.fc2.com/files/pack.rar', 'fc2', 'rar'],
    ['http://shaoppp.com/dl/guitar.zip', 'web', undefined],
  ]) {
    const off = resolveDownloadUrl(u);
    assert.deepEqual([off.host, off.direct, off.needsRelay, off.url, off.format], [host, false, true, u, fmt], u);
    assert.match(off.reason, /needs a CORS relay/, u);
    const on = resolveDownloadUrl(u, '', { hasRelay: true });
    assert.deepEqual([on.host, on.direct, on.needsRelay, on.reason], [host, true, true, undefined], u);
  }
  // Folders never become downloadable.
  for (const [u, host] of [
    ['https://www.mediafire.com/folder/6t77lz17wacvl/GDAmania', 'mediafire-folder'],
    ['https://www.dropbox.com/sh/ro3urqz4ceil5d9/AABioeKG2Kg03fj8zAqWyhyua?dl=0', 'dropbox-folder'],
    ['https://www.dropbox.com/scl/fo/abc/def?rlkey=x', 'dropbox-folder'],
    ['https://www.rakuten-drive.com/link/abc', 'rakuten-drive'],
  ]) {
    const r = resolveDownloadUrl(u, '', { hasRelay: true });
    assert.deepEqual([r.host, r.direct, r.url], [host, false, u], u);
    assert.ok(r.reason, u);
  }
  // Blog pages (not archive links) are left as plain links.
  assert.equal(resolveDownloadUrl('http://qudamnet.blog41.fc2.com/').host, 'direct');

  assert.deepEqual(resolveDownloadUrl('https://example.com/dtx/song.zip'), { url: 'https://example.com/dtx/song.zip', direct: true, host: 'direct' });
  assert.deepEqual(resolveDownloadUrl('https://example.com/dtx/song.rar'), { url: 'https://example.com/dtx/song.rar', direct: true, host: 'direct', format: 'rar' });
  assert.equal(resolveDownloadUrl('https://example.com/get?id=3', 'x.7z').format, '7z');
  assert.equal(resolveDownloadUrl('not a url').direct, false);
  assert.equal(resolveDownloadUrl('ftp://example.com/a.zip').direct, false);
});

const OD_CHILD = 'https://onedrive.live.com/?cid=d1ad294828a88a5e&id=D1AD294828A88A5E!s123#odshare=u!aHR0cHM6Ly8xZHJ2Lm1zL2YvYy9hYmM';
const OD_FILE = 'https://1drv.ms/u/s!AkFLx6UquiX202f8mtiUgra7TMmn?e=SrgCVN';

test('resolveDownloadUrl: OneDrive files, folder children, folders and RAR/7z', () => {
  for (const u of [OD_CHILD, OD_FILE, 'https://onedrive.live.com/?id=x', 'https://1drv.ms/b/s!abc']) {
    assert.deepEqual(resolveDownloadUrl(u), { url: u, direct: true, host: 'onedrive', needsAsyncResolve: true }, u);
  }
  for (const u of [
    'https://1drv.ms/f/c/d1ad294828a88a5e/IgBeiqgoSCmtIIDRSgEAAAAAAbP7mzy3PcsbUEEHqjIkZ9A?e=Je5tVK',
    'https://1drv.ms/f/s!AkFLx6UquiX2hjqz4g7U9429wHAD',
    'https://onedrive.live.com/?id=x&ithint=folder%2c&authkey=y',
  ]) {
    const r = resolveDownloadUrl(u);
    assert.equal(r.host, 'onedrive-folder', u);
    assert.equal(r.direct, false, u);
    assert.ok(r.reason, u);
  }
  for (const [u, hint, fmt] of [[OD_CHILD, 'Pack.rar', 'rar'], [OD_FILE, 'pack.7z', '7z']]) {
    assert.deepEqual(resolveDownloadUrl(u, hint), { url: u, direct: true, host: 'onedrive', format: fmt, needsAsyncResolve: true });
  }
});

test('resolveDownloadUrl: MEGA files, folder files and folders', () => {
  for (const u of [
    'https://mega.nz/file/py0VEAjK#AEyYqqtBwYaKQWseOyM9oYF_jEADgaQaF60LGjXimDs',
    'https://mega.co.nz/#!abc!def',
    'https://mega.nz/folder/kR1BlIQR#Zs6pVnMFjx8sC_VFqX30AA/file/AbCdEfGh',
  ]) {
    assert.deepEqual(resolveDownloadUrl(u), { url: u, direct: true, host: 'mega', format: null, needsAsyncResolve: true }, u);
  }
  assert.equal(resolveDownloadUrl('https://mega.nz/file/abc#def', 'Pack.7z').format, '7z');
  for (const u of ['https://mega.nz/folder/kR1BlIQR#Zs6pVnMFjx8sC_VFqX30AA', 'https://mega.nz/#F!QAJXkLxY!-gnFJPS_I-8SacbGqUrdxA']) {
    const r = resolveDownloadUrl(u);
    assert.deepEqual([r.host, r.direct], ['mega-folder', false], u);
    assert.match(r.reason, /MEGA folder/);
  }
  assert.equal(resolveDownloadUrl('https://mega.nz/#!abc').direct, false); // no key
});

test('applyRelayAvailability: cached entries flip with the relay', () => {
  const { entries } = parseJsonCatalog([
    { title: 'B2', url: 'https://f005.backblazeb2.com/file/DrumGameDTX/a.zip' },
    { title: 'GH', url: 'https://github.com/u/r/blob/main/a.zip' },
    { title: 'None' },
  ], src('mine'));
  assert.deepEqual(entries.map((e) => [e.direct, e.needsRelay]), [[false, true], [true, false], [false, false]]);
  assert.equal(applyRelayAvailability(entries, true), 1);
  assert.deepEqual([entries[0].direct, entries[0].reason, entries[0].needsRelay], [true, null, true]);
  assert.equal(entries[2].reason, 'No download link listed');
  assert.equal(applyRelayAvailability(entries, true), 0);
  assert.equal(applyRelayAvailability(entries, false), 1);
  assert.match(entries[0].reason, /needs a CORS relay/);
  // Stale caches written before needsRelay existed are re-resolved too.
  const stale = [{ url: 'https://mega.nz/file/abc#def', direct: false, host: 'mega', reason: 'old' }];
  applyRelayAvailability(stale, false);
  assert.deepEqual([stale[0].direct, stale[0].reason, stale[0].needsRelay], [true, null, false]);
  const relayed = parseJsonCatalog([{ title: 'B2', url: 'https://f005.backblazeb2.com/file/x/a.zip' }], src('m'), { hasRelay: true });
  assert.equal(relayed.entries[0].direct, true);
});

test('resolveRelayDownloadUrl: proxy and resolve endpoints', async () => {
  const B2 = 'https://f005.backblazeb2.com/file/x/a b.zip';
  assert.deepEqual(await resolveRelayDownloadUrl(B2, 'backblaze', 'https://relay.example.dev/'),
    { url: `https://relay.example.dev/proxy?url=${encodeURIComponent(B2)}` });
  await assert.rejects(resolveRelayDownloadUrl(B2, 'backblaze', ''), /CORS relay/);

  const calls = [];
  const ok = async (url) => { calls.push(url); return new Response(JSON.stringify({ url: 'https://download123.mediafire.com/k/Pack.rar', direct: true }), { status: 200 }); };
  const MF = 'https://www.mediafire.com/file/abc/Pack.rar/file';
  const r = await resolveRelayDownloadUrl(MF, 'mediafire', 'https://relay.example.dev', { fetchFn: ok });
  assert.equal(calls[0], `https://relay.example.dev/resolve?url=${encodeURIComponent(MF)}`);
  assert.equal(r.url, `https://relay.example.dev/proxy?url=${encodeURIComponent('https://download123.mediafire.com/k/Pack.rar')}`);
  const bad = async () => new Response(JSON.stringify({ error: 'MediaFire: download link not found' }), { status: 404 });
  await assert.rejects(resolveRelayDownloadUrl(MF, 'mediafire', 'https://relay.example.dev', { fetchFn: bad }), /Relay: MediaFire: download link not found/);
});

// ---- resolveOneDriveDownloadUrl ----

function odFetch(routes) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url, opts });
    const route = routes.find(([re]) => re.test(url));
    if (!route) throw new Error('unexpected fetch ' + url);
    const [status, body] = typeof route[1] === 'function' ? route[1](url, opts, calls) : route[1];
    return { ok: status >= 200 && status < 300, status, json: async () => body, headers: new Headers() };
  };
  return { fn, calls };
}
const BADGER = /api-badgerp\.svc\.ms\/v1\.0\/token$/;
let tokenN = 0;
const badgerRoute = [BADGER, () => [200, { token: 'tok' + (++tokenN) }]];

test('resolveOneDriveDownloadUrl: folder child, token and share redemption cached', async () => {
  resetOneDriveAuthCache();
  const { fn, calls } = odFetch([
    badgerRoute,
    [/\/shares\/u!aHR0cHM6Ly8xZHJ2Lm1zL2YvYy9hYmM\/driveItem\?\$select=id$/, [200, { id: 'root' }]],
    [/\/drives\/d1ad294828a88a5e\/items\/D1AD294828A88A5E!s123$/, [200, { '@content.downloadUrl': 'https://dl.example/a.zip', name: 'A - B.zip', size: 42 }]],
  ]);
  const r = await resolveOneDriveDownloadUrl(OD_CHILD, { fetchFn: fn });
  assert.deepEqual(r, { url: 'https://dl.example/a.zip', name: 'A - B.zip', size: 42 });
  await resolveOneDriveDownloadUrl(OD_CHILD, { fetchFn: fn });
  assert.equal(calls.filter((c) => BADGER.test(c.url)).length, 1);
  assert.equal(calls.filter((c) => /\/shares\//.test(c.url)).length, 1);
  assert.equal(calls.filter((c) => /\/drives\//.test(c.url)).length, 2);
  const badger = calls.find((c) => BADGER.test(c.url));
  assert.equal(badger.opts.method, 'POST');
  assert.deepEqual(JSON.parse(badger.opts.body), { appId: '5cbed6ac-a083-4e14-b191-b4ba07653de2' });
  const redeem = calls.find((c) => /\/shares\//.test(c.url));
  assert.equal(redeem.opts.headers.Prefer, 'autoredeem');
  assert.match(redeem.opts.headers.Authorization, /^Badger tok\d+$/);
  assert.equal(calls.find((c) => /\/drives\//.test(c.url)).opts.headers.Prefer, undefined);
});

test('resolveOneDriveDownloadUrl: plain share link', async () => {
  resetOneDriveAuthCache();
  // base64url of the UTF-8 URL, unpadded, with a non-ASCII character
  const url = 'https://1drv.ms/u/s!abc?name=曲';
  const sid = 'u!' + Buffer.from(url, 'utf8').toString('base64url');
  const { fn, calls } = odFetch([
    badgerRoute,
    [/\/shares\/[^/]+\/driveItem$/, (u) => (u.includes(`/shares/${sid}/`) ? [200, { '@content.downloadUrl': 'https://dl.example/b.zip', name: 'b.zip', size: '7' }] : [404, {}])],
  ]);
  assert.deepEqual(await resolveOneDriveDownloadUrl(url, { fetchFn: fn }), { url: 'https://dl.example/b.zip', name: 'b.zip', size: 7 });
  assert.equal(calls.at(-1).opts.headers.Prefer, 'autoredeem');
});

test('resolveOneDriveDownloadUrl: 401 retries once with a fresh token', async () => {
  resetOneDriveAuthCache();
  let first = true;
  const { fn, calls } = odFetch([
    badgerRoute,
    [/\/shares\//, (u, opts) => {
      if (first) { first = false; return [401, {}]; }
      return [200, { '@content.downloadUrl': 'https://dl.example/c.zip', name: 'c.zip' }];
    }],
  ]);
  const r = await resolveOneDriveDownloadUrl(OD_FILE, { fetchFn: fn });
  assert.equal(r.url, 'https://dl.example/c.zip');
  const auths = calls.filter((c) => /\/shares\//.test(c.url)).map((c) => c.opts.headers.Authorization);
  assert.equal(auths.length, 2);
  assert.notEqual(auths[0], auths[1]);
  assert.equal(calls.filter((c) => BADGER.test(c.url)).length, 2);

  resetOneDriveAuthCache();
  const always = odFetch([badgerRoute, [/\/shares\//, [403, {}]]]);
  await assert.rejects(resolveOneDriveDownloadUrl(OD_FILE, { fetchFn: always.fn }), /HTTP 403/);
  assert.equal(always.calls.filter((c) => /\/shares\//.test(c.url)).length, 2); // only one retry
});

test('resolveOneDriveDownloadUrl: folders are rejected, RAR/7z items resolve', async () => {
  for (const [body, re] of [
    [{ name: 'Pack', folder: { childCount: 3 } }, /folder, not a single ZIP/],
    [{ name: 'x.zip' }, /did not return a download URL/],
  ]) {
    resetOneDriveAuthCache();
    const { fn } = odFetch([badgerRoute, [/\/shares\//, [200, body]]]);
    await assert.rejects(resolveOneDriveDownloadUrl(OD_FILE, { fetchFn: fn }), re);
  }
  resetOneDriveAuthCache();
  const { fn } = odFetch([badgerRoute, [/\/shares\//, [200, { name: 'Pack.rar', size: 9, '@content.downloadUrl': 'https://dl.example/p.rar' }]]]);
  assert.deepEqual(await resolveOneDriveDownloadUrl(OD_FILE, { fetchFn: fn }), { url: 'https://dl.example/p.rar', name: 'Pack.rar', size: 9 });
});

// ---- parseSourceInput ----

// ---- resolveGoogleDriveDownloadUrl ----

function gdMock(status, body) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url, opts });
    return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
  };
  return { fn, calls };
}

test('resolveGoogleDriveDownloadUrl: requires an API key', async () => {
  const m = gdMock(200, {});
  for (const key of ['', '   ', null, undefined]) {
    await assert.rejects(resolveGoogleDriveDownloadUrl('abc123', key, { fetchFn: m.fn }), (e) => e.code === 'NO_GDRIVE_KEY' && /API key/.test(e.message));
  }
  assert.equal(m.calls.length, 0);
  await assert.rejects(resolveGoogleDriveDownloadUrl('', 'KEY', { fetchFn: m.fn }), /Not a Google Drive file/);
});

test('resolveGoogleDriveDownloadUrl: metadata -> alt=media URL, name, size', async () => {
  const m = gdMock(200, { name: 'Song.zip', size: '3145728', mimeType: 'application/zip' });
  const r = await resolveGoogleDriveDownloadUrl('https://drive.google.com/file/d/AbC-12_x/view?usp=sharing', ' K+Y ', { fetchFn: m.fn });
  assert.deepEqual(r, {
    url: 'https://www.googleapis.com/drive/v3/files/AbC-12_x?alt=media&supportsAllDrives=true&key=K%2BY',
    name: 'Song.zip', size: 3145728,
  });
  assert.equal(m.calls[0].url, 'https://www.googleapis.com/drive/v3/files/AbC-12_x?fields=size,name,mimeType&supportsAllDrives=true&key=K%2BY');
  const bare = await resolveGoogleDriveDownloadUrl('AbC-12_x', 'KEY', { fetchFn: gdMock(200, { name: 'a.zip', size: '7' }).fn });
  assert.equal(bare.url, 'https://www.googleapis.com/drive/v3/files/AbC-12_x?alt=media&supportsAllDrives=true&key=KEY');
  assert.equal(bare.size, 7);
});

test('resolveGoogleDriveDownloadUrl: folders are rejected, RAR/7z files resolve', async () => {
  await assert.rejects(resolveGoogleDriveDownloadUrl('id', 'KEY', { fetchFn: gdMock(200, { name: 'Pack', mimeType: 'application/vnd.google-apps.folder' }).fn }), /folder/);
  for (const name of ['a.rar', 'b.7z']) {
    const r = await resolveGoogleDriveDownloadUrl('id', 'KEY', { fetchFn: gdMock(200, { name, size: '1' }).fn });
    assert.deepEqual([r.name, r.size], [name, 1]);
  }
});

test('resolveGoogleDriveDownloadUrl: HTTP errors map to clear messages', async () => {
  const cases = [
    [404, { error: { message: 'File not found: id.' } }, /not found or not shared publicly/],
    [403, { error: { message: 'The download quota for this file has been exceeded.', errors: [{ reason: 'downloadQuotaExceeded' }] } }, /quota exceeded/],
    [403, { error: { message: 'Requests from referer https://x.test/ are blocked.', errors: [{ reason: 'forbidden' }] } }, /API key rejected/],
    [400, { error: { message: 'API key not valid. Please pass a valid API key.', errors: [{ reason: 'badRequest' }] } }, /API key rejected/],
    [500, { error: { message: 'Backend Error' } }, /^Google Drive: HTTP 500 — Backend Error$/],
  ];
  for (const [status, body, re] of cases) {
    await assert.rejects(resolveGoogleDriveDownloadUrl('id', 'KEY', { fetchFn: gdMock(status, body).fn }), (e) => re.test(e.message));
  }
});

test('makeEntry keeps the Google Drive fileId', () => {
  const r = parseJsonCatalog([
    { title: 'GD', url: 'https://drive.google.com/file/d/FILE_1/view' },
    { title: 'GH', url: 'https://github.com/u/r/blob/main/a.zip' },
  ], src('mine'));
  assert.equal(r.entries[0].fileId, 'FILE_1');
  assert.equal(r.entries[0].host, 'gdrive');
  assert.equal(r.entries[1].fileId, null);
});

test('parseSourceInput: Google Sheets (with gid), archive.org items, JSON catalogs', () => {
  const s = parseSourceInput('https://docs.google.com/spreadsheets/d/191Qg4-03aUwPPFuoYKkK0hRa01n6-_Y3rJpbPy-TrZ4/edit#gid=123', { name: 'AZD' });
  assert.equal(s.type, 'google-sheet');
  assert.equal(s.spreadsheetId, '191Qg4-03aUwPPFuoYKkK0hRa01n6-_Y3rJpbPy-TrZ4');
  assert.equal(s.gid, '123');
  assert.equal(s.name, 'AZD');
  assert.equal(gvizUrl(s), 'https://docs.google.com/spreadsheets/d/191Qg4-03aUwPPFuoYKkK0hRa01n6-_Y3rJpbPy-TrZ4/gviz/tq?tqx=out:json&gid=123');
  assert.equal(parseSourceInput('https://docs.google.com/spreadsheets/d/ABC/edit?gid=7').gid, '7');
  assert.equal(parseSourceInput('https://docs.google.com/spreadsheets/d/ABC').gid, undefined);

  const ia = parseSourceInput('https://archive.org/details/raredtxgda2');
  assert.deepEqual([ia.type, ia.item, ia.id], ['archive-org', 'raredtxgda2', 'ia-raredtxgda2']);

  const j = parseSourceInput('https://example.com/dtx/index.json', { id: 'mine' });
  assert.deepEqual([j.type, j.url, j.id], ['json', 'https://example.com/dtx/index.json', 'mine']);
  assert.equal(parseSourceInput('https://example.com/a.json').id, parseSourceInput('https://example.com/a.json').id);
  assert.throws(() => parseSourceInput('hello'), /https/);
});

// ---- parseGvizResponse ----

test('parseGvizResponse: Furukon L1..L5 schema, asset URLs, newest first', () => {
  const furukon = BUILTIN_SOURCES.find((s) => s.id === 'furukon');
  const text = gviz(
    ['Date', 'Title', 'Artist', 'Directory', 'BPM', 'L1', 'L2', 'L3', 'L4', 'L5', 'Banner', 'Preview', 'Download', 'YouTube'],
    [
      ['Date(2023,4,1)', 'Old Song', 'Band A', 'Old Song', 120, 2.5, 4.8, 6.9, null, null, 'banner.png', 'pre.ogg',
        'https://drive.google.com/file/d/OLDID123/view', 'https://youtu.be/abcdefghijk'],
      ['Date(2024,0,15)', 'New ソング', 'Band B', 'New Song/Dir', 150, 30, 50, 72, 85, null, 'b 1.png', 'p.mp3',
        'https://drive.google.com/open?id=NEWID456', ''],
      [null, null, null, null, null, null, null, null, null, null, null, null, null, null], // blank row
    ]);
  const entries = parseGvizResponse(text, furukon);
  assert.deepEqual(entries.map((e) => e.title), ['New ソング', 'Old Song']); // reverseOrder
  const [n, o] = entries;
  assert.equal(n.charter, 'Furukon');
  assert.equal(n.artist, 'Band B');
  assert.equal(n.bpm, 150);
  assert.deepEqual(n.levels, { bsc: 3, adv: 5, ext: 7.2, mas: 8.5 });
  assert.equal(n.level, 8.5);
  assert.equal(n.bannerUrl, 'https://dtx.furukon.com/uploads/New%20Song%2FDir/b%201.png');
  assert.equal(n.previewUrl, 'https://dtx.furukon.com/uploads/New%20Song%2FDir/p.mp3');
  assert.equal(n.downloadUrl, 'https://drive.usercontent.google.com/download?id=NEWID456&export=download&confirm=t');
  assert.equal(n.direct, true);
  assert.equal(n.addedAt, Date.UTC(2024, 0, 15));
  assert.equal(n.homepage, 'https://dtx.furukon.com/');
  assert.equal(n.youtube, null);
  assert.equal(o.youtube, 'abcdefghijk');
  assert.equal(o.level, 6.9);
  assert.equal(n.order, 0);
  assert.equal(n.sourceId, 'furukon');
  assert.notEqual(n.uid, o.uid);
  assert.ok(n.uid.startsWith('furukon:'));
  // uids are stable across refreshes.
  assert.equal(parseGvizResponse(text, furukon)[0].uid, n.uid);
});

test('parseGvizResponse: live Furukon schema (L1Label/L1Dlevel slots, Directory, Youtube, Link)', () => {
  const furukon = BUILTIN_SOURCES.find((s) => s.id === 'furukon');
  const slot = (n) => [`L${n}Label`, `L${n}Title`, `L${n}Artist`, `L${n}Comment`, `L${n}Preview`, `L${n}Banner`, `L${n}Dlevel`];
  const labels = ['Title', 'Directory', ...[1, 2, 3, 4, 5].flatMap(slot), 'Youtube', 'Link'];
  const cells = (title, dir, slots, yt, link) => [title, dir,
    ...[0, 1, 2, 3, 4].flatMap((i) => (slots[i] ? [slots[i][0], title, slots[i][1] || '', '', slots[i][2] || '', slots[i][3] || '', slots[i][4]] : Array(7).fill(null))),
    yt, link];
  const text = gviz(labels, [
    cells('Older', '599 - Band - Older', [['Basic', 'Band', 'pre.ogg', 'ban.png', 30]], '', 'https://drive.google.com/file/d/OLDER1/view'),
    cells('Daybreak', '600 - Yohei Kimura - Daybreak', [
      ['Basic', 'Yohei Kimura', 'daybreak.mp3', 'daybreak.png', 25],
      ['Advanced', '', '', '', 48],
      ['Extreme', '', '', '', 71],
      ['Master', '', '', '', 89],
      ['Real', '', '', '', 15],
    ], 'https://www.youtube.com/watch?v=DAYBREAK001', 'https://drive.google.com/file/d/DAYBREAKID/view?usp=sharing'),
    // Slots are named by their label, not their position.
    cells('Only Extreme', '601 - X - Only Extreme', [['Extreme', 'X', '', '', 77]], '', 'https://example.com/oe.zip'),
  ]);
  const [oe, d, old] = parseGvizResponse(text, furukon); // reverseOrder: newest (last row) first
  assert.deepEqual([oe.title, d.title, old.title], ['Only Extreme', 'Daybreak', 'Older']);
  assert.deepEqual(d.levels, { bsc: 2.5, adv: 4.8, ext: 7.1, mas: 8.9, real: 1.5 });
  assert.equal(d.level, 8.9);
  assert.equal(d.artist, 'Yohei Kimura');
  assert.equal(d.folder, '600 - Yohei Kimura - Daybreak');
  assert.equal(d.previewUrl, 'https://dtx.furukon.com/uploads/600%20-%20Yohei%20Kimura%20-%20Daybreak/daybreak.mp3');
  assert.equal(d.bannerUrl, 'https://dtx.furukon.com/uploads/600%20-%20Yohei%20Kimura%20-%20Daybreak/daybreak.png');
  assert.equal(d.youtube, 'DAYBREAK001');
  assert.equal(d.downloadUrl, 'https://drive.usercontent.google.com/download?id=DAYBREAKID&export=download&confirm=t');
  assert.equal(d.direct, true);
  assert.deepEqual(oe.levels, { ext: 7.7 });
  assert.equal(oe.level, 7.7);
  assert.equal(oe.folder, '601 - X - Only Extreme');
  assert.deepEqual(old.levels, { bsc: 3 });

  // L1Level..L5Level headers work the same way.
  const t2 = gviz(['Title', 'Directory', 'L1Label', 'L1Level', 'L2Label', 'L2Level'], [['S', 'Dir S', 'Extreme', 65, 'Master', '80']]);
  const [s] = parseGvizResponse(t2, furukon);
  assert.deepEqual(s.levels, { ext: 6.5, mas: 8 });
  assert.equal(s.folder, 'Dir S');
});

test('parseGvizResponse: repeated ADV/EXT/MSTR after Drum/Guitar/Bass BSC keep the Drum columns (noisymaker22)', () => {
  const labels = ['Title', 'Artist', 'BPM', 'Download Link', 'Drum BSC', 'ADV', 'EXT', 'MSTR',
    'Guitar BSC', 'ADV', 'EXT', 'MSTR', 'Bass BSC', 'ADV', 'EXT', 'MSTR', 'Remarks ', 'Video '];
  const text = gviz(labels, [
    ['Song N', 'Band N', 172, 'https://www.mediafire.com/file/abc/SongN.zip/file', 2.1, 4.2, 6.3, 8.4, 1.5, 3.5, 5.5, 7.5, 1.1, 3.1, 5.1, 9.9,
      'fixed offset', 'https://youtu.be/NOISYMAKER1'],
    ['Drumless', 'Band D', 120, '', '', '', '', '', 1, 2, 3, 4, 1, 2, 3, 9.5, '', ''],
  ]);
  const [n, dl] = parseGvizResponse(text, src('noisy', { defaultCharter: 'noisymaker22' }));
  assert.deepEqual(n.levels, { bsc: 2.1, adv: 4.2, ext: 6.3, mas: 8.4 });
  assert.equal(n.level, 8.4);
  assert.equal(n.bpm, 172);
  assert.equal(n.comment, 'fixed offset');
  assert.equal(n.youtube, 'NOISYMAKER1');
  assert.equal(n.host, 'mediafire');
  assert.equal(n.direct, false);
  assert.equal(n.charter, 'noisymaker22');
  assert.equal(n.folder, null);
  // Guitar/Bass levels never stand in for missing Drum ones.
  assert.deepEqual(dl.levels, {});
  assert.equal(dl.level, null);
});

test('parseGvizResponse: AZD- style row-2 header, Drum over Guitar, "Click Here" links', () => {
  const azd = BUILTIN_SOURCES.find((s) => s.id === 'azd');
  const blank = Array(13).fill('');
  const text = gviz(blank, [
    ['', '', '', 'Drum', '', '', '', 'Guitar', '', '', '', '', ''],
    ['Title', 'Artist', 'BPM', 'BSC', 'ADV', 'EXT', 'MAS/Other', 'BSC', 'ADV', 'EXT', 'MAS', 'Remarks', 'Download'],
    ['Song One', 'Artist One', '180', '2.30', '4.50', '6.70', '8.90', '1.1', '2.2', '3.3', '4.4',
      'Sync fixed — https://drive.google.com/file/d/AZDFILE1/view?usp=sharing', 'Click Here'],
    ['Song Two', 'Artist Two', 140, 3, 5, 7, '-', 1, 2, 3, 4, '', { v: 'https://example.com/two.zip', f: 'two' }],
    ['Song Three', 'Artist Three', '', '', '', '', '', '', '', '', '', 'no link yet', 'Click Here'],
  ]);
  const entries = parseGvizResponse(text, azd);
  assert.deepEqual(entries.map((e) => e.title), ['Song One', 'Song Two', 'Song Three']);
  const [a, b, c] = entries;
  assert.deepEqual(a.levels, { bsc: 2.3, adv: 4.5, ext: 6.7, mas: 8.9 }); // Drum columns, not Guitar
  assert.equal(a.bpm, 180);
  assert.equal(a.charter, 'AZD-');
  assert.match(a.comment, /Sync fixed/);
  assert.equal(a.url, 'https://drive.google.com/file/d/AZDFILE1/view?usp=sharing'); // found beside "Click Here"
  assert.equal(a.direct, true);
  assert.equal(a.filename, null);
  assert.deepEqual(b.levels, { bsc: 3, adv: 5, ext: 7 });
  assert.equal(b.downloadUrl, 'https://example.com/two.zip');
  assert.equal(c.url, null);
  assert.equal(c.direct, false);
  assert.equal(c.level, null);
});

test('parseGvizResponse: header in column labels, generic level and charter columns', () => {
  const text = gviz(['曲名', 'アーティスト', '譜面制作', 'Level', 'ダウンロード', 'Video'], [
    ['曲A', '歌手A', 'Someone', 'Lv.7.5', 'https://example.com/a.zip', 'https://www.youtube.com/watch?v=ZZZZZZZZZZ1&t=3'],
    ['曲名', 'アーティスト', '', '', '', ''], // header repeated mid-sheet
  ]);
  const [e, ...rest] = parseGvizResponse(text, src('jp', { defaultCharter: 'Fallback' }));
  assert.equal(rest.length, 0);
  assert.equal(e.title, '曲A');
  assert.equal(e.artist, '歌手A');
  assert.equal(e.charter, 'Someone');
  assert.deepEqual(e.levels, { lv: 7.5 });
  assert.equal(e.youtube, 'ZZZZZZZZZZ1');
});

test('parseGvizResponse: errors', () => {
  assert.throws(() => parseGvizResponse('<!DOCTYPE html><html>sign in</html>', src('x')), (e) => e.code === 'HTML_RESPONSE');
  assert.throws(() => parseGvizResponse('google.visualization.Query.setResponse({"status":"error","errors":[{"message":"Access denied"}]});', src('x')), /Access denied/);
  assert.throws(() => parseGvizResponse(gviz(['a', 'b'], [['1', '2']]), src('x')), /header row/);
});

// ---- parseJsonCatalog ----

test('parseJsonCatalog: a bare array of songs', () => {
  const r = parseJsonCatalog([
    { title: 'Song', artist: 'Band', url: 'https://github.com/u/r/blob/main/a.zip', levels: { bsc: 30, ext: 75, 'guitar bsc': 99 }, bpm: '128', addedAt: '2025-03-01T00:00:00Z' },
    { name: 'No link', level: 5.5 },
    { artist: 'untitled is dropped' },
  ], src('mine', { defaultCharter: 'Me' }));
  assert.equal(r.kind, 'songs');
  assert.equal(r.entries.length, 2);
  const [a, b] = r.entries;
  assert.equal(a.charter, 'Me');
  assert.equal(a.downloadUrl, 'https://raw.githubusercontent.com/u/r/main/a.zip');
  assert.deepEqual(a.levels, { bsc: 3, ext: 7.5 });
  assert.equal(a.level, 7.5);
  assert.equal(a.bpm, 128);
  assert.equal(a.addedAt, Date.UTC(2025, 2, 1));
  assert.deepEqual(b.levels, { lv: 5.5 });
  assert.equal(b.direct, false);
});

test('parseJsonCatalog: multi-charter community.json', () => {
  const r = parseJsonCatalog({
    name: 'Community',
    songs: [{ id: 'x1', title: 'Top Song', charter: 'Alice', url: 'https://example.com/top.zip', youtube: 'https://youtu.be/AAAAAAAAAA1' }],
    charters: [
      { name: 'Bob', homepage: 'https://bob.example/', songs: [
        { title: 'Bob Song', url: 'https://drive.google.com/file/d/BOBID/view', levels: [{ label: 'BASIC', level: 2 }, { label: 'MASTER', level: 9.1 }] },
        { title: 'Bob Song 2', url: 'https://mega.nz/file/abc', levels: [1, 2, 3] },
      ] },
    ],
  }, BUILTIN_SOURCES[0]);
  assert.equal(r.kind, 'songs');
  assert.deepEqual(r.entries.map((e) => [e.title, e.charter]), [['Top Song', 'Alice'], ['Bob Song', 'Bob'], ['Bob Song 2', 'Bob']]);
  assert.equal(r.entries[0].uid, 'community:x1');
  assert.equal(r.entries[0].youtube, 'AAAAAAAAAA1');
  assert.equal(r.entries[1].homepage, 'https://bob.example/');
  assert.deepEqual(r.entries[1].levels, { bsc: 2, mas: 9.1 });
  assert.equal(r.entries[1].direct, true);
  assert.deepEqual(r.entries[2].levels, { bsc: 1, adv: 2, ext: 3 });
  assert.equal(r.entries[2].direct, false);
});

test('parseJsonCatalog: meta-index of sources', () => {
  const r = parseJsonCatalog({ sources: [
    { url: 'https://docs.google.com/spreadsheets/d/SHEETID/edit#gid=5', name: 'A sheet', defaultCharter: 'A' },
    { id: 'j', type: 'json', url: 'https://example.com/b.json' },
    { url: 'https://archive.org/details/raredtxgda' },
    { name: 'nothing usable' },
  ] }, src('meta'));
  assert.equal(r.kind, 'meta-index');
  assert.deepEqual(r.sources.map((s) => s.type), ['google-sheet', 'json', 'archive-org']);
  assert.equal(r.sources[0].spreadsheetId, 'SHEETID');
  assert.equal(r.sources[0].gid, '5');
  assert.equal(r.sources[0].defaultCharter, 'A');
  assert.equal(r.sources[1].id, 'j');
  assert.equal(r.sources[2].item, 'raredtxgda');
  assert.ok(r.sources.every((s) => s.id && s.enabled));
});

// ---- archive.org ----

test('parseArchiveOrgMetadata: archive files, creator from folder', () => {
  const entries = parseArchiveOrgMetadata({
    metadata: { identifier: 'raredtxgda', creator: ['djlain'] },
    files: [
      { name: 'Creator1/Artist - Song.zip', size: '12345', mtime: '1700000000' },
      { name: 'Solo Pack.rar', size: '5' },
      { name: 'raredtxgda_meta.xml' },
      { name: 'Creator2/x/Name.7z' },
    ],
  }, src('ia-raredtxgda', { item: 'raredtxgda' }));
  assert.equal(entries.length, 3);
  const [a, b, c] = entries;
  assert.deepEqual([a.title, a.artist, a.charter], ['Song', 'Artist', 'Creator1']);
  assert.equal(a.url, 'https://archive.org/download/raredtxgda/Creator1/Artist%20-%20Song.zip');
  assert.deepEqual([a.direct, a.needsRelay], [false, true]); // archive.org: relay only
  assert.equal(a.size, 12345);
  assert.equal(a.addedAt, 1700000000000);
  assert.equal(a.filename, 'Artist - Song.zip');
  assert.deepEqual([b.title, b.charter, b.direct, b.format], ['Solo Pack', 'djlain', false, 'rar']);
  assert.deepEqual([c.title, c.charter, c.format], ['Name', 'x', '7z']);
  const relayed = parseArchiveOrgMetadata({ metadata: { identifier: 'i' }, files: [{ name: 'p.rar' }] }, src('ia-i'), { hasRelay: true });
  assert.deepEqual([relayed[0].direct, relayed[0].format, relayed[0].reason], [true, 'rar', null]);
  assert.throws(() => parseArchiveOrgMetadata({}, {}), /archive\.org/);
});

// ---- fetchCatalogSource ----

function mockFetch(routes) {
  const calls = [];
  const fetchFn = async (url) => {
    calls.push(url);
    const r = routes[url];
    if (!r) return new Response('not found', { status: 404 });
    const body = typeof r === 'string' ? r : JSON.stringify(r);
    return new Response(body, { status: 200, headers: { 'Content-Type': typeof r === 'string' ? 'text/plain' : 'application/json' } });
  };
  return { fetchFn, calls };
}

test('fetchCatalogSource: sheets, optional JSON, meta-index and archive.org', async () => {
  const sheet = { id: 's', name: 'S', type: 'google-sheet', spreadsheetId: 'SID' };
  const m = mockFetch({
    'https://docs.google.com/spreadsheets/d/SID/gviz/tq?tqx=out:json': gviz(['Title', 'Artist'], [['T', 'A']]),
    'https://example.com/meta.json': { sources: [sheet, { id: 'b', type: 'json', url: 'https://example.com/b.json' }, { id: 'gone', type: 'json', url: 'https://example.com/gone.json' }] },
    'https://example.com/b.json': [{ title: 'B1' }, { title: 'B2' }],
    'https://archive.org/metadata/item1': { metadata: { identifier: 'item1' }, files: [{ name: 'a.zip' }] },
  });
  const r1 = await fetchCatalogSource(sheet, { fetchFn: m.fetchFn });
  assert.deepEqual(r1.entries.map((e) => e.title), ['T']);
  assert.ok(Number.isFinite(r1.fetchedAt));

  const missing = await fetchCatalogSource(BUILTIN_SOURCES[0], { fetchFn: m.fetchFn });
  assert.deepEqual(missing.entries, []);
  assert.equal(missing.missing, true);
  await assert.rejects(fetchCatalogSource({ id: 'x', type: 'json', url: 'https://example.com/nope.json' }, { fetchFn: m.fetchFn }), /HTTP 404/);

  const meta = await fetchCatalogSource({ id: 'meta', type: 'json', url: 'https://example.com/meta.json' }, { fetchFn: m.fetchFn });
  assert.deepEqual(meta.entries.map((e) => [e.sourceId, e.title]), [['s', 'T'], ['b', 'B1'], ['b', 'B2']]);
  assert.equal(meta.sourceCount, 2);
  assert.equal(meta.metaSources.length, 3);
  assert.deepEqual(meta.errors.map((e) => e.sourceId), ['gone']);

  const ia = await fetchCatalogSource({ id: 'ia', type: 'archive-org', item: 'item1' }, { fetchFn: m.fetchFn });
  assert.equal(ia.entries[0].title, 'a');

  const html = async () => new Response('<html></html>', { status: 200, headers: { 'Content-Type': 'text/html' } });
  await assert.rejects(fetchCatalogSource(sheet, { fetchFn: html }), (e) => e.code === 'HTML_RESPONSE');
  await assert.rejects(fetchCatalogSource({ id: 'q', type: 'ftp' }, { fetchFn: html }), /Unknown/);
});

// ---- filtering ----

function sampleEntries() {
  return parseJsonCatalog({ songs: [
    { id: 'a', title: 'ドラムソング', artist: 'ＢＡＮＤ', charter: 'Alice', levels: { bsc: 20, ext: 65 }, url: 'https://example.com/a.zip', addedAt: 3000e9 },
    { id: 'b', title: 'Beta', artist: 'Zed', charter: 'bob', levels: { mas: 9.2 }, url: 'https://mega.nz/file/x', addedAt: 1000e9 },
    { id: 'c', title: 'Installed Song', artist: 'Band', charter: 'Bob', levels: { adv: 4.0 }, url: 'https://drive.google.com/file/d/CID/view', addedAt: 2000e9 },
    { id: 'd', title: 'Alpha', artist: 'Yann', charter: 'Carol', url: 'https://example.com/d.zip' },
  ] }, src('src1')).entries;
}

test('filterCatalog: query folds width and kana; charter, source and direct filters', () => {
  const entries = sampleEntries();
  const titles = (opts, matcher) => filterCatalog(entries, opts, matcher).map((e) => e.title);
  assert.deepEqual(titles({ query: 'どらむ band' }), ['ドラムソング']);
  assert.deepEqual(titles({ query: 'ﾄﾞﾗﾑ' }), ['ドラムソング']);
  assert.deepEqual(titles({ query: 'alice' }), ['ドラムソング']); // charter is searchable
  assert.deepEqual(titles({ charter: 'BOB', sort: 'title' }), ['Beta', 'Installed Song']);
  assert.deepEqual(titles({ sourceId: 'other' }), []);
  assert.deepEqual(titles({ directOnly: true, sort: 'title' }), ['Alpha', 'Installed Song', 'ドラムソング']);
  assert.deepEqual(distinctCharters(entries), [{ name: 'Alice', count: 1 }, { name: 'bob', count: 2 }, { name: 'Carol', count: 1 }]);
});

// ---- multilingual search (search.js engine + search-index.json) ----

const readData = (rel) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));

const SEARCH_INDEX = {
  artists: { '高橋洋子': { al: ['Yoko Takahashi'], rm: ['takahashi', 'youko'] } },
  songs: {
    's:kaiju': { ab: 'strobo', al: ['Kaijuu no Hanauta'], rm: ['kaijuu', 'no', 'hanauta'] },
    's:odoriko': { ar: 'Vaundy', gn: 'J-Rock', ab: 'replica' },
    's:keep': { ar: 'Wrong Artist', gn: 'Wrong Genre', ab: 'Wrong Album' },
  },
};

function searchCatalog() {
  const entries = parseJsonCatalog({ songs: [
    { id: 'kaiju', title: '怪獣の花唄', artist: 'Vaundy', charter: 'someone', addedAt: 1000e9 },
    { id: 'eva', title: '残酷な天使のテーゼ', artist: '高橋洋子', addedAt: 2000e9 },
    { id: 'jay', title: '晴天', artist: '周杰倫', addedAt: 3000e9 },
    { id: 'beyond', title: '海闊天空', artist: 'Beyond', addedAt: 4000e9 },
    { id: 'eason', title: '十年', artist: '陳奕迅', addedAt: 5000e9 },
    { id: 'bts', title: 'Dynamite', artist: '방탄소년단', addedAt: 6000e9 },
    { id: 'higedan', title: 'Pretender', artist: 'Official髭男dism', addedAt: 7000e9 },
    { id: 'rad', title: '前前前世', artist: 'RADWIMPS', addedAt: 8000e9 },
    { id: 'gurenge', title: '紅蓮華', artist: 'LiSA', addedAt: 9000e9 },
    { id: 'odoriko', title: '踊り子', addedAt: 10000e9 },
    { id: 'keep', title: 'Kept', artist: 'Real Artist', genre: 'Real Genre', album: 'Real Album', addedAt: 11000e9 },
    { id: 'sora', title: 'Sora', artist: 'X', addedAt: 12000e9 },
    { id: 'sore', title: 'Sore', artist: 'Y', addedAt: 13000e9 },
  ] }, src('s')).entries;
  applySearchIndex(entries, SEARCH_INDEX);
  const engine = createSearchEngine({
    aliases: readData('../js/data/aliases.json'),
    cjkReadings: readData('../js/data/cjk-readings.json'),
    searchIndex: SEARCH_INDEX,
  });
  return { entries, engine };
}

test('applySearchIndex fills missing album / artist / genre without overwriting', () => {
  const { entries } = searchCatalog();
  const by = (id) => entries.find((e) => e.uid === `s:${id}`);
  assert.equal(by('kaiju').album, 'strobo');
  assert.equal(by('kaiju').artist, 'Vaundy');
  assert.equal(by('kaiju').artistInferred, undefined);
  const o = by('odoriko');
  assert.deepEqual([o.artist, o.genre, o.album, o.artistInferred, o.genreInferred], ['Vaundy', 'J-Rock', 'replica', true, true]);
  const k = by('keep');
  assert.deepEqual([k.artist, k.genre, k.album, k.artistInferred, k.genreInferred], ['Real Artist', 'Real Genre', 'Real Album', undefined, undefined]);
  assert.equal(by('eva').album, ''); // no record: album stays empty
  assert.equal(applySearchIndex(entries, null), entries); // no index: no-op
});

test('applySearchIndex matches community: entry uids against bare search-index keys', () => {
  const entries = parseJsonCatalog({ songs: [
    { id: 'furukon:1AbC', title: 'T' },
    { id: 'other:9', title: 'U' },
  ] }, src('community')).entries;
  assert.equal(entries[0].uid, 'community:furukon:1AbC');
  applySearchIndex(entries, { songs: {
    'furukon:1AbC': { ab: 'Alb', ar: 'Art', gn: 'Gen', pv: 'https://x/p.m4a' },
    'community:other:9': { ab: 'Exact' }, // exact uid key still wins
  } });
  const [a, b] = entries;
  assert.deepEqual([a.album, a.artist, a.genre, a.artistInferred, a.itunesPreviewUrl, a.previewUrl],
    ['Alb', 'Art', 'Gen', true, 'https://x/p.m4a', 'https://x/p.m4a']);
  assert.equal(b.album, 'Exact');
});

test('catalog entries keep the album from JSON sources', () => {
  const [e] = parseJsonCatalog({ songs: [{ title: 'T', album: '  Strobo ' }] }, src('j')).entries;
  assert.equal(e.album, 'Strobo');
});

test('filterCatalog + search engine: aliases, album, romaji, pinyin, zhuyin, Wade-Giles, Cantonese, Korean, initials, typos', () => {
  const { entries, engine } = searchCatalog();
  const ids = (query, opts = {}) => filterCatalog(entries, { query, ...opts }, null, engine).map((e) => e.uid.slice(2));
  const has = (query, id) => assert.ok(ids(query).includes(id), `"${query}" should find ${id}; got ${ids(query)}`);
  has('kaiju no hanauta', 'kaiju');       // search-index alias
  has('strobo', 'kaiju');                 // album
  has('kaijuu', 'kaiju');                 // romaji
  has('zankoku', 'eva');                  // runtime romaji from kanji readings
  has('yoko takahashi', 'eva');           // artist alias from the index
  has('zhou jie lun', 'jay');             // pinyin
  has('ㄓㄡㄐㄧㄝㄌㄨㄣ', 'jay');           // bopomofo
  has('chou chieh lun', 'jay');           // Wade-Giles
  has('zjl', 'jay');                      // initials
  has('hoi fut tin hung', 'beyond');      // Cantonese (Jyutping)
  has('chan yik sun', 'eason');           // Cantonese (Yale/HK)
  has('eason chan', 'eason');             // aliases.json
  has('bangtan', 'bts');                  // Korean romanization
  has('ㅂㅌㅅㄴㄷ', 'bts');                 // Choseong
  has('higedan', 'higedan');              // aliases.json
  has('radwips', 'rad');                  // fuzzy typo
  has('gurnege', 'gurenge');              // fuzzy typo
  has('vaundy', 'odoriko');               // backfilled artist
  has('replica', 'odoriko');              // backfilled album
  assert.deepEqual(ids('kaiju xylophone'), []);
  // Non-query filters still apply alongside the engine.
  assert.deepEqual(ids('zjl', { sourceId: 'other' }), []);
});

test('filterCatalog + search engine: match hints and relevance ranking', () => {
  const { entries, engine } = searchCatalog();
  const hints = new Map();
  filterCatalog(entries, { query: 'strobo', hints }, null, engine);
  assert.equal(hints.get('s:kaiju'), 'album: strobo');
  hints.clear();
  filterCatalog(entries, { query: 'zjl', hints }, null, engine);
  assert.equal(hints.get('s:jay'), 'zhou jie lun');
  hints.clear();
  filterCatalog(entries, { query: 'pretender', hints }, null, engine);
  assert.equal(hints.has('s:higedan'), false, 'visible-title matches carry no hint');

  const ids = (opts) => filterCatalog(entries, opts, null, engine).map((e) => e.uid.slice(2));
  // Exact beats fuzzy under relevance (and under the default newest sort, which auto-ranks)…
  assert.deepEqual(ids({ query: 'sora', sort: 'relevance' }), ['sora', 'sore']); // exact, then fuzzy
  assert.equal(ids({ query: 'sora' })[0], 'sora');
  assert.equal(ids({ query: 'sora', sort: 'newest' })[0], 'sora');
  // … but an explicit sort, or autoRelevance: false, keeps the user's order.
  const title = ids({ query: 'sora', sort: 'title' });
  assert.deepEqual(title, [...title].sort());
  const newest = ids({ query: 'sora', autoRelevance: false });
  assert.ok(newest.indexOf('sore') < newest.indexOf('sora'), 'newest first when auto-relevance is off');
  // Without a query, relevance falls back to newest.
  assert.deepEqual(ids({ sort: 'relevance' }), ids({}));
  assert.equal(ids({})[0], 'sore');
});

test('filterCatalog: level range on the 0–10 scale', () => {
  const entries = sampleEntries();
  const titles = (opts) => filterCatalog(entries, { sort: 'title', ...opts }).map((e) => e.title);
  assert.deepEqual(titles({ levelMin: 6, levelMax: 7 }), ['ドラムソング']); // 65 -> 6.5
  assert.deepEqual(titles({ levelMin: 9 }), ['Beta']);
  assert.deepEqual(titles({ levelMax: 2 }), ['ドラムソング']); // its BSC 20 -> 2.0
  assert.deepEqual(titles({ levelMin: '', levelMax: '' }).length, 4); // empty inputs are no bound
});

test('filterCatalog: installed status and sorts', () => {
  const entries = sampleEntries();
  const matcher = buildInstalledMatcher([
    { title: 'Ｉｎｓｔａｌｌｅｄ Song', artist: 'band', dtxs: [{ title: 'Installed Song (EXTREME)' }] },
  ]);
  const titles = (opts) => filterCatalog(entries, opts, matcher).map((e) => e.title);
  assert.deepEqual(titles({ status: 'installed' }), ['Installed Song']);
  assert.deepEqual(titles({ status: 'new', sort: 'title' }), ['Alpha', 'Beta', 'ドラムソング']);
  assert.deepEqual(titles({}), ['ドラムソング', 'Installed Song', 'Beta', 'Alpha']); // newest first
  assert.deepEqual(titles({ sort: 'title' }), ['Alpha', 'Beta', 'Installed Song', 'ドラムソング']);
  // ＢＡＮＤ and Band collate equal (then by title), then Yann, Zed.
  assert.deepEqual(titles({ sort: 'artist' }), ['Installed Song', 'ドラムソング', 'Alpha', 'Beta']);
  assert.deepEqual(titles({ sort: 'charter' }), ['ドラムソング', 'Beta', 'Installed Song', 'Alpha']);
  assert.deepEqual(titles({ sort: 'level' }), ['Beta', 'ドラムソング', 'Installed Song', 'Alpha']);
  assert.ok(entries.every((e) => !isEntryInstalled(e, null)));
});

test('buildInstalledMatcher: catalog uid, download link, title + artist', () => {
  const [a, b, c, d] = sampleEntries();
  const m = buildInstalledMatcher([
    { title: 'Something else', catalog: { uid: a.uid } },
    { title: 'x', catalog: { url: 'https://drive.google.com/open?id=CID' } }, // same Drive file as c, other URL form
    { title: 'alpha', artist: '' },                                          // no artist: title alone
  ]);
  assert.ok(isEntryInstalled(a, m));
  assert.ok(isEntryInstalled(c, m));
  assert.ok(isEntryInstalled(d, m));
  assert.ok(!isEntryInstalled(b, m));
  // A different artist with the same title is not the same song.
  const m2 = buildInstalledMatcher([{ title: 'Beta', artist: 'Someone' }]);
  assert.ok(!isEntryInstalled(b, m2));
  assert.ok(isEntryInstalled({ title: 'beta', artist: '' }, m2));
});

test('two charts of one song: downloading one leaves the other available', () => {
  const a = { uid: 's:1', url: 'https://example.com/a.zip', title: 'Aerials', artist: 'System of a Down' };
  const b = { ...a, uid: 's:2', url: 'https://example.com/b.zip' };
  const m = buildInstalledMatcher([{ title: a.title, artist: a.artist, catalog: { uid: a.uid, url: a.url } }]);
  assert.ok(isEntryInstalled(a, m));
  assert.ok(!isEntryInstalled(b, m));
  assert.ok(isOtherCatalogChart(a, b));
  assert.ok(!isOtherCatalogChart(a, { ...a }));
  assert.ok(!isOtherCatalogChart(a, { uid: 's:3', url: a.url })); // one archive listed twice
  assert.ok(!isOtherCatalogChart(undefined, b));                  // a file import
});

// ---- download queue ----

const tick = () => new Promise((r) => setTimeout(r, 0));
const E = (uid) => ({ uid, title: uid });

test('createDownloadQueue: one at a time, in order, with progress', async () => {
  let active = 0, maxActive = 0;
  const order = [];
  const changes = [];
  const q = createDownloadQueue({
    runItem: async (entry, { onProgress }) => {
      active++; maxActive = Math.max(maxActive, active);
      order.push(entry.uid);
      onProgress({ phase: 'download', loaded: 5, total: 10, fullBytes: 100, skippedBytes: 90, junk: 1 });
      await tick();
      active--;
    },
    onChange: (s) => changes.push(s),
  });
  assert.deepEqual(q.enqueue([E('a'), E('b')]), ['a', 'b']);
  q.enqueue(E('c'));
  await q.whenIdle();
  assert.deepEqual(order, ['a', 'b', 'c']);
  assert.equal(maxActive, 1);
  const st = q.getState();
  assert.deepEqual(st.items.map((i) => i.status), ['done', 'done', 'done']);
  assert.equal(st.items[0].skippedBytes, 90);
  assert.equal(st.items[0].phase, 'download');
  assert.equal('junk' in st.items[0], false);
  assert.equal('controller' in st.items[0], false);
  assert.equal(st.active, false);
  assert.ok(changes.some((s) => s.running === 'b'));
  q.clearFinished();
  assert.equal(q.getState().items.length, 0);
});

test('createDownloadQueue: duplicates and installed songs are skipped', async () => {
  const ran = [];
  const q = createDownloadQueue({
    runItem: async (e) => { ran.push(e.uid); await tick(); },
    isInstalled: (e) => e.uid === 'have',
  });
  q.enqueue([E('a'), E('a'), E('have')]);
  assert.deepEqual(q.enqueue(E('a')), []); // running
  await q.whenIdle();
  assert.deepEqual(q.enqueue(E('a')), []); // done
  await q.whenIdle();
  assert.deepEqual(ran, ['a']);
  assert.deepEqual(q.getState().items.map((i) => [i.uid, i.status]), [['a', 'done'], ['have', 'skipped']]);
  assert.equal(q.getState().counts.skipped, 1);
});

test('createDownloadQueue: a song an earlier item installed (packed ZIP) is skipped when its turn comes', async () => {
  const installed = new Set();
  const ran = [];
  const q = createDownloadQueue({
    runItem: async (e) => { ran.push(e.uid); await tick(); installed.add('a').add('b'); }, // the ZIP held both
    isInstalled: (e) => installed.has(e.uid),
  });
  q.enqueue([E('a'), E('b'), E('c')]);
  await q.whenIdle();
  assert.deepEqual(ran, ['a', 'c']);
  assert.deepEqual(q.getState().items.map((i) => [i.uid, i.status]), [['a', 'done'], ['b', 'skipped'], ['c', 'done']]);
  assert.equal(q.getState().running, null);
});

test('createDownloadQueue: cancel a queued item, the running one, or all', async () => {
  const ran = [];
  const q = createDownloadQueue({
    runItem: (e, { signal }) => new Promise((resolve, reject) => {
      ran.push(e.uid);
      signal.addEventListener('abort', () => reject(new DOMException('cancelled', 'AbortError')));
    }),
  });
  q.enqueue([E('a'), E('b'), E('c'), E('d')]);
  await tick();
  assert.equal(q.getState().running, 'a');
  assert.ok(q.cancelItem('b'));        // queued
  assert.ok(q.cancelItem('a'));        // running -> aborted
  await tick();
  assert.equal(q.getState().running, 'c');
  q.cancelAll();
  await q.whenIdle();
  assert.deepEqual(ran, ['a', 'c']);
  assert.deepEqual(q.getState().items.map((i) => i.status), ['cancelled', 'cancelled', 'cancelled', 'cancelled']);
  assert.equal(q.cancelItem('zzz'), false);
  // Cancelled items can be queued again.
  assert.deepEqual(q.enqueue(E('b')), ['b']);
  q.cancelAll();
  await q.whenIdle();
});

test('createDownloadQueue: errors, retryFailed', async () => {
  let fails = 1;
  const q = createDownloadQueue({
    runItem: async (e) => {
      await tick();
      if (e.uid === 'bad' && fails-- > 0) throw new Error('HTTP 500');
    },
  });
  q.enqueue([E('bad'), E('ok')]);
  await q.whenIdle();
  let st = q.getState();
  assert.deepEqual(st.items.map((i) => [i.uid, i.status, i.error]), [['bad', 'error', 'HTTP 500'], ['ok', 'done', null]]);
  assert.equal(q.retryFailed(), 1);
  await q.whenIdle();
  st = q.getState();
  assert.deepEqual(st.items.map((i) => i.status), ['done', 'done']);
});

test('createDownloadQueue: running out of storage stops the rest (retryable)', async () => {
  const ran = [];
  let full = true;
  const q = createDownloadQueue({
    runItem: async (e) => {
      ran.push(e.uid);
      await tick();
      if (e.uid === 'b' && full) throw new DOMException('The quota has been exceeded.', 'QuotaExceededError');
    },
  });
  q.enqueue([E('a'), E('b'), E('c'), E('d')]);
  await q.whenIdle();
  assert.deepEqual(ran, ['a', 'b']);
  const st = q.getState();
  assert.deepEqual(st.items.map((i) => i.status), ['done', 'error', 'error', 'error']);
  assert.match(st.items[2].error, /storage space/);
  // Same for an app error that says so.
  const q2 = createDownloadQueue({ runItem: async (e) => { if (e.uid === 'x') throw new Error('Not enough storage space for this song'); } });
  q2.enqueue([E('x'), E('y')]);
  await q2.whenIdle();
  assert.deepEqual(q2.getState().items.map((i) => i.status), ['error', 'error']);
  // After freeing space, retry picks them all up.
  full = false;
  assert.equal(q.retryFailed(), 3);
  await q.whenIdle();
  assert.deepEqual(ran, ['a', 'b', 'b', 'c', 'd']);
});

// ---- loose song folders ----

const OD_SONG = 'https://onedrive.live.com/?cid=c5b1&id=C5B1!100#odshare=u!c2hhcmU&folder=1';
const GD_SONG = 'https://drive.google.com/drive/folders/1SongFolder_-x#songfolder=1';
const MEGA_SONG = 'https://mega.nz/folder/ntkynI4T#lQqyYxVFap5bs1itkNgvZg/folder/AbCdEfGh';

test('resolveDownloadUrl: loose song folders on OneDrive, Google Drive and MEGA are direct', () => {
  assert.deepEqual(resolveDownloadUrl(OD_SONG), { url: OD_SONG, direct: true, host: 'onedrive', format: 'folder', needsAsyncResolve: true });
  assert.deepEqual(resolveDownloadUrl(GD_SONG),
    { url: GD_SONG, direct: true, host: 'gdrive', fileId: '1SongFolder_-x', format: 'folder', needsAsyncResolve: true });
  assert.deepEqual(resolveDownloadUrl(MEGA_SONG), { url: MEGA_SONG, direct: true, host: 'mega', format: 'folder', needsAsyncResolve: true });
  // Plain folders still aren't downloadable.
  assert.deepEqual(resolveDownloadUrl('https://drive.google.com/drive/folders/1SongFolder_-x').direct, false);
  assert.equal(resolveDownloadUrl('https://drive.google.com/drive/folders/1SongFolder_-x#songfolder=10').host, 'gdrive-folder');
  assert.equal(resolveDownloadUrl('https://mega.nz/folder/ntkynI4T#lQqyYxVFap5bs1itkNgvZg').host, 'mega-folder');
  assert.equal(resolveDownloadUrl('https://1drv.ms/f/s!AkFLx6UquiX2hjqz4g7U9429wHAD').host, 'onedrive-folder');
  assert.equal(resolveDownloadUrl(OD_SONG.replace('&folder=1', '')).format, undefined); // a folder child file
  // Catalog entries keep the folder format and the Drive folder id.
  const { entries } = parseJsonCatalog([{ title: 'S', url: GD_SONG, folder: 'A - S' }, { title: 'O', url: OD_SONG }], src('c'));
  assert.deepEqual(entries.map((e) => [e.direct, e.host, e.format, e.fileId]), [[true, 'gdrive', 'folder', '1SongFolder_-x'], [true, 'onedrive', 'folder', null]]);
  applyRelayAvailability(entries, true);
  assert.deepEqual(entries.map((e) => e.format), ['folder', 'folder']);
});

const isVideo = (n) => /\.(?:mp4|avi|mkv)$/i.test(n);
const fileResp = (bytes) => new Response(new Blob([bytes]).stream());

function songFolderFetch(routes) {
  const calls = [];
  const fn = async (url, opts = {}) => {
    calls.push({ url, opts });
    if (opts.signal?.aborted) throw opts.signal.reason;
    const route = routes.find(([re]) => re.test(url));
    if (!route) throw new Error('unexpected fetch ' + url);
    return route[1](url, opts, calls);
  };
  return { fn, calls };
}

test('downloadOneDriveFolder: walks sub-folders (depth 2), pages, skips videos, reports progress', async () => {
  resetOneDriveAuthCache();
  const bytes = { dtx: new Uint8Array(3000).fill(1), ogg: new Uint8Array(200_000).fill(2), wav: new Uint8Array(77).fill(3) };
  const children = {
    'C5B1!100': [{ value: [
      { id: 'f1', name: 'song.dtx', size: 3000, file: {}, '@content.downloadUrl': 'https://dl.od/song.dtx' },
      { id: 'f2', name: 'bga.mp4', size: 9_000_000, file: {}, '@content.downloadUrl': 'https://dl.od/bga.mp4' },
    ], '@odata.nextLink': 'https://api.onedrive.com/v1.0/drives/c5b1/items/C5B1!100/children?page=2' },
    { value: [
      { id: 'f3', name: '01_LC.ogg', size: 200_000, file: {} }, // no download URL in the listing
      { id: 'd1', name: 'sub', folder: { childCount: 1 }, parentReference: { driveId: 'c5b1' } },
    ] }],
    d1: [{ value: [{ id: 'f4', name: 'k.wav', size: 77, file: {}, '@content.downloadUrl': 'https://dl.od/k.wav' },
      { id: 'd2', name: 'deep', folder: {} }] }],
    d2: [{ value: [{ id: 'd3', name: 'deeper', folder: {} }] }],
  };
  const { fn, calls } = songFolderFetch([
    [BADGER, () => Response.json({ token: 'tok' })],
    [/\/shares\/u!c2hhcmU\/driveItem/, () => Response.json({ id: 'x' })],
    [/\/children/, (url) => {
      const id = decodeURIComponent(/items\/([^/]+)\/children/.exec(url)[1]);
      return Response.json(children[id][/page=2/.test(url) ? 1 : 0]);
    }],
    [/\/items\/f3$/, () => Response.json({ '@content.downloadUrl': 'https://dl.od/01_LC.ogg' })],
    [/^https:\/\/dl\.od\//, (url) => fileResp(bytes[{ 'song.dtx': 'dtx', '01_LC.ogg': 'ogg', 'k.wav': 'wav' }[url.split('/').pop()]])],
  ]);
  const progress = [];
  const out = await downloadOneDriveFolder(OD_SONG, { fetchFn: fn, skip: isVideo, onProgress: (p) => progress.push(p) });
  assert.deepEqual(out.map((f) => [f.name, f.blob.size]), [['song.dtx', 3000], ['01_LC.ogg', 200_000], ['sub/k.wav', 77]]);
  assert.deepEqual(out.skipped, [{ name: 'bga.mp4', size: 9_000_000 }]);
  assert.deepEqual(out.stats, { downloadedBytes: 203_077, fullBytes: 9_203_077, usedRange: false });
  assert.ok(!calls.some((c) => c.url.includes('bga.mp4'))); // never downloaded
  assert.ok(!calls.some((c) => c.url.includes('/items/d3/'))); // depth 3 not listed
  assert.ok(calls.some((c) => c.url.includes('/drives/c5b1/items/C5B1!100/children?$top=1000')));
  assert.equal(calls.filter((c) => /\/shares\//.test(c.url)).length, 1); // redeemed once
  const apiCall = calls.find((c) => /\/children/.test(c.url));
  assert.equal(apiCall.opts.headers.Authorization, 'Badger tok');
  assert.equal(calls.find((c) => c.url.startsWith('https://dl.od/')).opts.headers, undefined); // pre-authenticated
  const last = progress.at(-1);
  assert.deepEqual([last.phase, last.loaded, last.total, last.fullBytes, last.skippedBytes], ['download', 203_077, 203_077, 9_203_077, 9_000_000]);
  assert.equal(progress[0].loaded, 0);
});

test('downloadOneDriveFolder: abort, HTTP errors, file cap, bad links', async () => {
  resetOneDriveAuthCache();
  const listing = (n) => Response.json({ value: Array.from({ length: n }, (_, i) => ({ id: 'f' + i, name: `${i}.wav`, size: 10, file: {}, '@content.downloadUrl': `https://dl.od/${i}` })) });
  const ac = new AbortController();
  const ok = songFolderFetch([
    [BADGER, () => Response.json({ token: 't' })],
    [/\/shares\//, () => Response.json({})],
    [/\/children/, () => listing(8)],
    [/^https:\/\/dl\.od\//, () => { ac.abort(); return fileResp(new Uint8Array(10)); }],
  ]);
  await assert.rejects(downloadOneDriveFolder(OD_SONG, { fetchFn: ok.fn, signal: ac.signal }), (e) => e.name === 'AbortError');
  assert.ok(ok.calls.filter((c) => c.url.startsWith('https://dl.od/')).length <= 4); // stopped early

  const pre = new AbortController();
  pre.abort();
  await assert.rejects(downloadOneDriveFolder(OD_SONG, { fetchFn: ok.fn, signal: pre.signal }), (e) => e.name === 'AbortError');

  resetOneDriveAuthCache();
  const big = songFolderFetch([[BADGER, () => Response.json({ token: 't' })], [/\/shares\//, () => Response.json({})], [/\/children/, () => listing(251)]]);
  await assert.rejects(downloadOneDriveFolder(OD_SONG, { fetchFn: big.fn }), /more than 250 files/);

  resetOneDriveAuthCache();
  const gone = songFolderFetch([
    [BADGER, () => Response.json({ token: 't' })], [/\/shares\//, () => Response.json({})], [/\/children/, () => listing(2)],
    [/^https:\/\/dl\.od\//, () => new Response('', { status: 410 })],
  ]);
  await assert.rejects(downloadOneDriveFolder(OD_SONG, { fetchFn: gone.fn }), /HTTP 410/);

  resetOneDriveAuthCache();
  const denied = songFolderFetch([[BADGER, () => Response.json({ token: 't' })], [/\/shares\//, () => new Response('', { status: 403 })]]);
  await assert.rejects(downloadOneDriveFolder(OD_SONG, { fetchFn: denied.fn }), /OneDrive: HTTP 403/);
  assert.equal(denied.calls.filter((c) => BADGER.test(c.url)).length, 2); // one token refresh

  await assert.rejects(downloadOneDriveFolder('https://1drv.ms/f/s!abc', { fetchFn: ok.fn }), /song-folder/);
  resetOneDriveAuthCache();
});

test('downloadGoogleDriveFolder: v3 listing, pages, sub-folders, skips Docs and videos', async () => {
  const lists = {
    ROOT: [{ files: [
      { id: 'g1', name: 'chart.dtx', size: '1500', mimeType: 'text/plain' },
      { id: 'g2', name: 'movie.avi', size: '5000000', mimeType: 'video/x-msvideo' },
      { id: 'doc', name: 'Notes', mimeType: 'application/vnd.google-apps.document' },
    ], nextPageToken: 'P2' },
    { files: [
      { id: 'g3', name: 'bgm.ogg', size: '40000', mimeType: 'audio/ogg' },
      { id: 'SUB', name: 'snd', mimeType: 'application/vnd.google-apps.folder' },
    ] }],
    SUB: [{ files: [{ id: 'g4', name: 'hh.wav', size: '12', mimeType: 'audio/wav' }] }],
  };
  const sizes = { g1: 1500, g3: 40000, g4: 12 };
  const { fn, calls } = songFolderFetch([
    [/\/drive\/v3\/files\?q=/, (url) => {
      const q = new URL(url).searchParams;
      const id = /^'([\w-]+)' in parents and trashed = false$/.exec(q.get('q'))[1];
      assert.equal(q.get('key'), 'KEY');
      assert.equal(q.get('supportsAllDrives'), 'true');
      assert.equal(q.get('fields'), 'nextPageToken,files(id,name,size,mimeType)');
      return Response.json(lists[id][q.get('pageToken') === 'P2' ? 1 : 0]);
    }],
    [/\/drive\/v3\/files\/(\w+)\?alt=media/, (url) => fileResp(new Uint8Array(sizes[/files\/(\w+)\?/.exec(url)[1]]))],
  ]);
  const progress = [];
  const out = await downloadGoogleDriveFolder('https://drive.google.com/drive/folders/ROOT#songfolder=1', 'KEY',
    { fetchFn: fn, skip: isVideo, onProgress: (p) => progress.push(p) });
  assert.deepEqual(out.map((f) => [f.name, f.blob.size]), [['chart.dtx', 1500], ['bgm.ogg', 40000], ['snd/hh.wav', 12]]);
  assert.deepEqual(out.skipped, [{ name: 'movie.avi', size: 5_000_000 }]);
  assert.equal(out.stats.downloadedBytes, 41_512);
  assert.ok(!calls.some((c) => /g2|doc/.test(c.url) && /alt=media/.test(c.url)));
  assert.ok(calls.some((c) => c.url === 'https://www.googleapis.com/drive/v3/files/g1?alt=media&supportsAllDrives=true&key=KEY'));
  assert.deepEqual([progress.at(-1).loaded, progress.at(-1).total, progress.at(-1).skippedBytes], [41_512, 41_512, 5_000_000]);

  // A bare folder id works too.
  assert.equal((await downloadGoogleDriveFolder('SUB', 'KEY', { fetchFn: fn })).length, 1);
});

test('downloadGoogleDriveFolder: key required, error mapping, abort', async () => {
  await assert.rejects(downloadGoogleDriveFolder('ROOT', ''), (e) => e.code === 'NO_GDRIVE_KEY');
  await assert.rejects(downloadGoogleDriveFolder("x' or '1", 'KEY'), /Not a Google Drive folder/);
  const err = (status, body) => songFolderFetch([[/googleapis/, () => Response.json(body, { status })]]).fn;
  await assert.rejects(downloadGoogleDriveFolder('ROOT', 'KEY', { fetchFn: err(404, {}) }), (e) => e.code === 'GDRIVE_NOT_FOUND' && /folder not found/.test(e.message));
  await assert.rejects(downloadGoogleDriveFolder('ROOT', 'KEY', { fetchFn: err(403, { error: { message: 'Rate Limit Exceeded' } }) }), (e) => e.code === 'GDRIVE_QUOTA');
  await assert.rejects(downloadGoogleDriveFolder('ROOT', 'KEY', { fetchFn: err(403, { error: { message: 'Requests from referer are blocked.', status: 'PERMISSION_DENIED' } }) }),
    (e) => e.code === 'GDRIVE_KEY_REJECTED');
  const ac = new AbortController();
  ac.abort();
  await assert.rejects(downloadGoogleDriveFolder('ROOT', 'KEY', { fetchFn: err(200, { files: [] }), signal: ac.signal }), (e) => e.name === 'AbortError');
  const empty = await downloadGoogleDriveFolder('ROOT', 'KEY', { fetchFn: err(200, { files: [] }) });
  assert.deepEqual([empty.length, empty.skipped, empty.stats], [0, [], { downloadedBytes: 0, fullBytes: 0, usedRange: false }]);
});

// ---- previews ----

test('a YouTube link in a Preview column moves to youtube, never previewUrl', () => {
  const r = parseGvizResponse(gviz(['Title', 'Artist', 'Preview', 'Download'], [
    ['Yuunagi Song', 'Band', 'https://youtu.be/abcdefghijk', 'https://example.com/a.zip'],
    ['Audio Song', 'Band', 'https://example.com/pre.mp3', 'https://example.com/b.zip'],
  ]), src('yuunagi'));
  assert.equal(r[0].youtube, 'abcdefghijk');
  assert.equal(r[0].previewUrl, null);
  assert.equal(r[1].previewUrl, 'https://example.com/pre.mp3');
  assert.equal(r[1].youtube, null);
  const { entries } = parseJsonCatalog([
    { title: 'A', previewUrl: 'https://www.youtube.com/watch?v=zyxwvutsrqp' },
    { title: 'B', previewUrl: 'https://youtu.be/zyxwvutsrqp', youtube: 'abcdefghijk' },
  ], src('j'));
  assert.deepEqual(entries.map((e) => [e.youtube, e.previewUrl]), [['zyxwvutsrqp', null], ['abcdefghijk', null]]);
});

test('applySearchIndex hydrates an iTunes preview (pv) without overwriting', () => {
  const { entries } = parseJsonCatalog([
    { id: '1', title: 'A' }, { id: '2', title: 'B', previewUrl: 'https://example.com/own.ogg' },
  ], src('p'));
  const pv = 'https://audio-ssl.itunes.apple.com/a.m4a';
  applySearchIndex(entries, { songs: { 'p:1': { pv }, 'p:2': { pv } } });
  assert.equal(entries[0].previewUrl, pv);
  assert.equal(entries[1].previewUrl, 'https://example.com/own.ogg');
});

function itunesFetch(byCountry) {
  const urls = [];
  const fn = async (url) => {
    urls.push(url);
    const c = new URL(url).searchParams.get('country');
    return { ok: true, json: async () => ({ results: byCountry[c] || [] }) };
  };
  return { fn, urls };
}
const tr = (trackName, artistName, previewUrl = `https://audio.itunes.apple.com/${encodeURIComponent(trackName)}.m4a`) =>
  ({ trackName, artistName, previewUrl });

test('lookupItunesPreview picks the matching track', async () => {
  const { fn, urls } = itunesFetch({ us: [tr('Other Song', 'Band'), tr('Hikaru Nara (TV Size)', 'Goose house')] });
  const url = await lookupItunesPreview({ title: 'Hikaru Nara', artist: 'Goose house' }, { fetchFn: fn });
  assert.equal(url, 'https://audio.itunes.apple.com/Hikaru%20Nara%20(TV%20Size).m4a');
  assert.equal(urls.length, 1);
  const q = new URL(urls[0]).searchParams;
  assert.equal(q.get('term'), 'Goose house Hikaru Nara');
  assert.equal(q.get('entity'), 'song');
  assert.equal(q.get('country'), 'us');
});

test('lookupItunesPreview rejects unrelated tracks and wrong artists', async () => {
  const { fn } = itunesFetch({ us: [tr('Totally Different', 'Somebody'), tr('Lemonade', 'Cover Band')] });
  assert.equal(await lookupItunesPreview({ title: 'Gurenge', artist: 'LiSA' }, { fetchFn: fn }), null);
  // Same title, other artist: substring titles aren't enough...
  const f2 = itunesFetch({ us: [tr('Gurenge (Cover)', 'Cover Girl')] });
  assert.equal(await lookupItunesPreview({ title: 'Gurenge', artist: 'LiSA' }, { fetchFn: f2.fn }), null);
  // ...and a result without a preview is skipped.
  const f3 = itunesFetch({ us: [{ trackName: 'Gurenge', artistName: 'LiSA' }] });
  assert.equal(await lookupItunesPreview({ title: 'Gurenge', artist: 'LiSA' }, { fetchFn: f3.fn }), null);
});

test('lookupItunesPreview skips artist-less rhythm-game originals', async () => {
  const { fn, urls } = itunesFetch({ us: [tr('QWERTY', 'LINKIN PARK')] });
  for (const entry of [
    { title: 'Qwerty', genre: 'GITADORA GALAXY WAVE' },
    { title: 'Qwerty', pack: 'DanceDanceRevolution A3' },
    { title: 'Qwerty', artist: 'Various Artists', sourceName: 'GFDM pack' },
    { title: 'Qwerty', sourceId: 'approved-2' },
  ]) {
    assert.equal(await lookupItunesPreview(entry, { fetchFn: fn }), null, JSON.stringify(entry));
  }
  assert.equal(urls.length, 0);
  // With an explicit artist the lookup proceeds as usual.
  const url = await lookupItunesPreview({ title: 'Qwerty', artist: 'Linkin Park', genre: 'GITADORA GALAXY WAVE' }, { fetchFn: fn });
  assert.equal(url, 'https://audio.itunes.apple.com/QWERTY.m4a');
  assert.equal(urls.length, 1);
  // Non-game entries without an artist still search by title.
  const f2 = itunesFetch({ us: [tr('Qwerty', 'Someone')] });
  assert.equal(await lookupItunesPreview({ title: 'Qwerty', genre: 'Rock' }, { fetchFn: f2.fn }), 'https://audio.itunes.apple.com/Qwerty.m4a');
});

test('lookupItunesPreview asks the JP store for CJK titles, then falls back to US', async () => {
  const { fn, urls } = itunesFetch({ jp: [tr('別の曲', '誰か')], us: [tr('怪獣の花唄', 'Vaundy')] });
  const url = await lookupItunesPreview({ title: '怪獣の花唄', artist: 'Vaundy' }, { fetchFn: fn });
  assert.match(url, /\.m4a$/);
  assert.deepEqual(urls.map((u) => new URL(u).searchParams.get('country')), ['jp', 'us']);
  const ac = new AbortController();
  ac.abort();
  const abortFetch = async () => { throw Object.assign(new Error('aborted'), { name: 'AbortError' }); };
  await assert.rejects(lookupItunesPreview({ title: 'X Song' }, { fetchFn: abortFetch, signal: ac.signal }), { name: 'AbortError' });
});

// ---- Phase 1: iTunes-first previews, packs, sorting & grouping ----

test('applySearchIndex keeps an .ogg previewUrl and adds itunesPreviewUrl (Safari tier 2)', () => {
  const { entries } = parseJsonCatalog([
    { id: '1', title: 'A' },
    { id: '2', title: 'B', previewUrl: 'https://dtx.furukon.com/uploads/B/pre.ogg' },
    { id: '3', title: 'C', previewUrl: 'https://example.com/c.mp3' },
  ], src('p'));
  const pv = 'https://audio-ssl.itunes.apple.com/a.m4a';
  applySearchIndex(entries, { songs: { 'p:1': { pv }, 'p:2': { pv }, 'p:3': { ab: 'Album' } } });
  assert.equal(entries[0].previewUrl, pv);
  assert.equal(entries[0].itunesPreviewUrl, pv);
  assert.equal(entries[1].previewUrl, 'https://dtx.furukon.com/uploads/B/pre.ogg');
  assert.equal(entries[1].itunesPreviewUrl, pv);
  assert.equal(entries[2].itunesPreviewUrl, undefined);
});

function itunesByTerm(byTerm) {
  const terms = [];
  const fn = async (url) => {
    const term = new URL(url).searchParams.get('term');
    terms.push(term);
    return { ok: true, json: async () => ({ results: byTerm[term] || [] }) };
  };
  return { fn, terms };
}

test('lookupItunesPreview tries the first distinct alias once when artist + title miss', async () => {
  const { fn, terms } = itunesByTerm({ 'Goose house Shine Bright': [tr('Shine Bright', 'Goose house')] });
  const url = await lookupItunesPreview({ title: '光るなら', artist: 'Goose house' },
    { fetchFn: fn, aliases: ['光るなら', 'goose house', 'Shine Bright', 'Third Alias'] });
  assert.equal(url, 'https://audio.itunes.apple.com/Shine%20Bright.m4a');
  // title first (JP then US store for CJK), then one alias term; never the third alias
  assert.deepEqual(terms, ['Goose house 光るなら', 'Goose house 光るなら', 'Goose house Shine Bright']);
  // the alias result goes through the same artist guard (a non-exact title by someone else is out)
  const wrong = itunesByTerm({ 'Goose house Shine Bright': [tr('Shine Bright (Cover)', 'Someone Else')] });
  assert.equal(await lookupItunesPreview({ title: '光るなら', artist: 'Goose house' }, { fetchFn: wrong.fn, aliases: ['Shine Bright'] }), null);
  // no aliases / no distinct alias: no second lookup
  const none = itunesByTerm({});
  assert.equal(await lookupItunesPreview({ title: 'Song', artist: 'Band' }, { fetchFn: none.fn }), null);
  assert.equal(await lookupItunesPreview({ title: 'Song', artist: 'Band' }, { fetchFn: none.fn, aliases: ['song', ' ', null] }), null);
  assert.deepEqual(none.terms, ['Band Song', 'Band Song']);
  // aborting during the alias lookup rejects
  const abortFn = async (url) => {
    if (new URL(url).searchParams.get('term').includes('Alias')) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
    return { ok: true, json: async () => ({ results: [] }) };
  };
  await assert.rejects(lookupItunesPreview({ title: 'Song', artist: 'Band' }, { fetchFn: abortFn, aliases: ['Alias'] }), { name: 'AbortError' });
});

// ---- iTunes query cleaning, fuzzy matching, cover / variant guard ----

test('cleanItunesTitle strips track numbers and edition / chart noise', () => {
  const cases = [
    ['Idol (Full Version)', 'Idol'], ['01 Gurenge', 'Gurenge'], ['3. Song Name', 'Song Name'], ['12) Track', 'Track'],
    ['Hikaru Nara (TV Size)', 'Hikaru Nara'], ['Song (Full Ver.)', 'Song'], ['Song (Full)', 'Song'],
    ['Song (TV Ver.)', 'Song'], ['Song (Short Ver.)', 'Song'], ['Song (Game Size)', 'Song'], ['Song (Original)', 'Song'],
    ['Song (DTX)', 'Song'], ['Song (DTXMania)', 'Song'], ['Song (Drum Chart)', 'Song'], ['Song [EXT]', 'Song'],
    ['Song [MAS] [BSC]', 'Song'], ['Song [ADV]', 'Song'], ['紅蓮華【Full】', '紅蓮華'], ['曲【DTXMania】', '曲'],
    ['Song ~Full Ver.~', 'Song'], ['残酷な天使のテーゼ ～TVサイズ～', '残酷な天使のテーゼ'], ['曲〜フル〜', '曲'],
    ['Song - Full Version', 'Song'], ['Song – TV Size', 'Song'], ['Song Full Ver.', 'Song'], ['Song short size', 'Song'],
  ];
  for (const [raw, want] of cases) assert.equal(cleanItunesTitle(raw), want, raw);
  // real title words survive; stripping to nothing keeps the original
  assert.equal(cleanItunesTitle('99 Luftballons'), '99 Luftballons');
  assert.equal(cleanItunesTitle('Full Moon'), 'Full Moon');
  assert.equal(cleanItunesTitle('Song (Remastered 2011)'), 'Song (Remastered 2011)');
  assert.equal(cleanItunesTitle('(Full Version)'), '(Full Version)');
  assert.equal(cleanItunesTitle('  '), '');
  assert.equal(cleanItunesTitle(null), '');
});

test('cleanItunesArtist strips featuring / with / CV credits', () => {
  assert.equal(cleanItunesArtist('Ado feat. Hatsune Miku'), 'Ado');
  assert.equal(cleanItunesArtist('LiSA ft. Uru'), 'LiSA');
  assert.equal(cleanItunesArtist('Mark Ronson featuring Bruno Mars'), 'Mark Ronson');
  assert.equal(cleanItunesArtist('YOASOBI with Someone'), 'YOASOBI');
  assert.equal(cleanItunesArtist('Band (feat. Guest)'), 'Band');
  assert.equal(cleanItunesArtist('放課後ティータイム (CV. 豊崎愛生)'), '放課後ティータイム');
  assert.equal(cleanItunesArtist('結束バンド（cv. 青山吉能）'), '結束バンド');
  assert.equal(cleanItunesArtist('feat. Someone'), 'feat. Someone');
  assert.equal(cleanItunesArtist('Within Temptation'), 'Within Temptation');
});

test('lookupItunesPreview searches the cleaned title and artist', async () => {
  const { fn, terms } = itunesByTerm({ 'YOASOBI Idol': [tr('アイドル', 'YOASOBI'), tr('Idol', 'YOASOBI')] });
  const url = await lookupItunesPreview({ title: '01 Idol (Full Version)', artist: 'YOASOBI feat. Nobody' }, { fetchFn: fn });
  assert.equal(url, 'https://audio.itunes.apple.com/Idol.m4a');
  assert.deepEqual(terms, ['YOASOBI Idol']);
  const { fn: f2, urls } = itunesFetch({ us: [] });
  await lookupItunesPreview({ title: 'X' }, { fetchFn: f2 });
  assert.equal(new URL(urls[0]).searchParams.get('limit'), '10');
});

test('lookupItunesPreview tolerates small typos in long names only', async () => {
  const { fn } = itunesFetch({ us: [tr('Bohemian Rapsody', 'Queen')] });
  assert.match(await lookupItunesPreview({ title: 'Bohemian Rhapsody', artist: 'Queen' }, { fetchFn: fn }), /Rapsody/);
  const art = itunesFetch({ us: [tr('Smells Like Teen Spirit', 'Nirvanna')] });
  assert.match(await lookupItunesPreview({ title: 'Smells Like Teen Spirit', artist: 'Nirvana' }, { fetchFn: art.fn }), /Spirit/);
  const short = itunesFetch({ us: [tr('Cat', 'Band')] });
  assert.equal(await lookupItunesPreview({ title: 'Car', artist: 'Band' }, { fetchFn: short.fn }), null);
  const far = itunesFetch({ us: [tr('Bohemian Melody', 'Queen')] });
  assert.equal(await lookupItunesPreview({ title: 'Bohemian Rhapsody', artist: 'Queen' }, { fetchFn: far.fn }), null);
});

test('lookupItunesPreview never takes an exact title by another artist (a cover)', async () => {
  const { fn } = itunesFetch({ us: [tr('Gurenge', 'Cover Girl')] });
  assert.equal(await lookupItunesPreview({ title: 'Gurenge', artist: 'LiSA' }, { fetchFn: fn }), null);
  const ok = itunesFetch({ us: [tr('Gurenge', 'Cover Girl'), tr('Gurenge', 'LiSA', 'https://audio.itunes.apple.com/lisa.m4a')] });
  assert.equal(await lookupItunesPreview({ title: 'Gurenge', artist: 'LiSA' }, { fetchFn: ok.fn }), 'https://audio.itunes.apple.com/lisa.m4a');
  // a generic artist is no artist: the title alone decides
  const va = itunesFetch({ us: [tr('Gurenge', 'LiSA')] });
  assert.match(await lookupItunesPreview({ title: 'Gurenge', artist: 'Various Artists' }, { fetchFn: va.fn }), /Gurenge/);
});

test('lookupItunesPreview rejects karaoke / piano / music box / cover versions', async () => {
  const pv = (n) => `https://audio.itunes.apple.com/${n}.m4a`;
  const junk = [
    { trackName: 'Gurenge (Karaoke Version)', artistName: 'LiSA', previewUrl: pv('k') },
    { trackName: 'Gurenge', artistName: 'LiSA', collectionName: 'Anime Piano Covers', previewUrl: pv('p') },
    { trackName: 'Gurenge (Piano Ver.)', artistName: 'LiSA', previewUrl: pv('p2') },
    { trackName: 'Gurenge', artistName: 'LiSA', collectionName: 'オルゴール作品集', previewUrl: pv('o') },
    { trackName: 'Gurenge (Music Box)', artistName: 'LiSA', previewUrl: pv('m') },
    { trackName: 'Gurenge (Cover)', artistName: 'LiSA', previewUrl: pv('c') },
    { trackName: 'Gurenge (Instrumental)', artistName: 'LiSA', previewUrl: pv('i') },
    { trackName: 'Gurenge (Sped Up)', artistName: 'LiSA', previewUrl: pv('s') },
  ];
  const { fn } = itunesFetch({ us: junk });
  assert.equal(await lookupItunesPreview({ title: 'Gurenge', artist: 'LiSA' }, { fetchFn: fn }), null);
  // ...unless the chart itself is of that version
  const inst = itunesFetch({ us: junk });
  assert.equal(await lookupItunesPreview({ title: 'Gurenge (Instrumental)', artist: 'LiSA' }, { fetchFn: inst.fn }), pv('i'));
  const piano = itunesFetch({ us: junk.slice(1, 3) });
  assert.match(await lookupItunesPreview({ title: 'Gurenge', artist: 'LiSA', comment: 'piano arrange' }, { fetchFn: piano.fn }), /p2?\.m4a$/);
  // a cover chart without an artist: no iTunes guess (YouTube fallback)
  const cov = itunesFetch({ us: [tr('Gurenge', 'LiSA')] });
  assert.equal(await lookupItunesPreview({ title: 'Gurenge (Cover)' }, { fetchFn: cov.fn }), null);
  assert.equal(await lookupItunesPreview({ title: 'Gurenge', comment: '歌ってみた' }, { fetchFn: cov.fn }), null);
});

test('lookupItunesPreview prefers the studio original over live / acoustic / remix', async () => {
  const live = tr('Numb (Live)', 'Linkin Park', 'https://audio.itunes.apple.com/live.m4a');
  const remix = { trackName: 'Numb', artistName: 'Linkin Park', collectionName: 'Reanimation (Remix)', previewUrl: 'https://audio.itunes.apple.com/remix.m4a' };
  const studio = tr('Numb', 'Linkin Park', 'https://audio.itunes.apple.com/studio.m4a');
  const { fn } = itunesFetch({ us: [live, remix, studio] });
  assert.equal(await lookupItunesPreview({ title: 'Numb', artist: 'Linkin Park' }, { fetchFn: fn }), 'https://audio.itunes.apple.com/studio.m4a');
  // only a live version: still better than nothing
  const only = itunesFetch({ us: [live] });
  assert.equal(await lookupItunesPreview({ title: 'Numb', artist: 'Linkin Park' }, { fetchFn: only.fn }), 'https://audio.itunes.apple.com/live.m4a');
  // a live chart picks the live recording
  const both = itunesFetch({ us: [studio, live] });
  assert.equal(await lookupItunesPreview({ title: 'Numb (Live)', artist: 'Linkin Park' }, { fetchFn: both.fn }), 'https://audio.itunes.apple.com/live.m4a');
});

test('lookupItunesPreview matches and searches artist aliases', async () => {
  const zutomayo = tr('秒針を噛む', 'ZUTOMAYO');
  const { fn } = itunesFetch({ jp: [zutomayo] });
  const e = { title: '秒針を噛む', artist: 'ずっと真夜中でいいのに。' };
  assert.equal(await lookupItunesPreview(e, { fetchFn: fn }), null);
  assert.match(await lookupItunesPreview(e, { fetchFn: fn, artistAliases: ['ZUTOMAYO'] }), /\.m4a$/);
  // the alias also gets its own query when artist + title miss
  const { fn: f2, terms } = itunesByTerm({ 'ZUTOMAYO 秒針を噛む': [zutomayo] });
  assert.match(await lookupItunesPreview(e, { fetchFn: f2, artistAliases: ['ずっと真夜中でいいのに', 'ZUTOMAYO'] }), /\.m4a$/);
  assert.deepEqual(terms, ['ずっと真夜中でいいのに。 秒針を噛む', 'ずっと真夜中でいいのに。 秒針を噛む', 'ZUTOMAYO 秒針を噛む']);
});

test('previewArtistAliasesFor merges search-index and curated artist aliases', () => {
  // search-index keys are enrich.py key_of(): folded, punctuation and spaces dropped
  const si = { artists: { ずっと真夜中でいいのに: { al: ['ZUTOMAYO', 'Zutto Mayonaka'] }, bandb: { al: ['B&B'] } } };
  const cur = { artists: [{ canonical: 'ずっと真夜中でいいのに。', aliases: ['ZTMY', 'zutomayo'] }, { canonical: 'Other', aliases: [] }] };
  assert.deepEqual(previewArtistAliasesFor('ずっと真夜中でいいのに。', si, cur), ['ZUTOMAYO', 'Zutto Mayonaka', 'ZTMY']);
  assert.deepEqual(previewArtistAliasesFor('Band B', si, null), ['B&B']);
  assert.deepEqual(previewArtistAliasesFor('', si, cur), []);
  assert.deepEqual(previewArtistAliasesFor('Nobody', null, null), []);
});

test('pack and packKind are read from JSON catalogs', () => {
  const { entries } = parseJsonCatalog({ songs: [
    { id: '1', title: 'A', pack: 'GITADORA FUZZ-UP', packKind: 'game' },
    { id: '2', title: 'B', pack: '  Misc  ', packKind: 'bogus' },
    { id: '3', title: 'C', packKind: 'game' },
  ] }, src('s'));
  assert.deepEqual(entries.map((e) => [e.pack, e.packKind]), [['GITADORA FUZZ-UP', 'game'], ['Misc', 'folder'], [null, null]]);
});

const pe = (uid, extra = {}) => ({
  uid, sourceId: 'src1', title: uid, artist: '', charter: 'C', direct: true, downloadUrl: `https://x/${uid}.zip`, levels: {}, ...extra,
});

test('packKeyOf: explicit packs are scoped by source, albums group across sources', () => {
  const a = packKeyOf(pe('a', { pack: 'Anime', packKind: 'folder' }));
  const b = packKeyOf(pe('b', { pack: 'anime', packKind: 'folder' }));
  const c = packKeyOf(pe('c', { pack: 'Anime', packKind: 'folder', sourceId: 'src2' }));
  assert.equal(a.id, b.id); // same source, same folder (case-folded)
  assert.notEqual(a.id, c.id); // another charter's "Anime" folder
  assert.deepEqual([a.label, a.kind], ['Anime', 'folder']);
  assert.equal(packKeyOf(pe('d', { pack: 'X', packKind: 'nope' })).kind, 'folder');
  const al1 = packKeyOf(pe('e', { album: 'OK Computer', artist: 'Radiohead' }));
  const al2 = packKeyOf(pe('f', { album: 'ok computer', artist: 'RADIOHEAD', sourceId: 'src2' }));
  assert.equal(al1.id, al2.id);
  assert.deepEqual([al1.label, al1.kind], ['Radiohead — OK Computer', 'album']);
  assert.equal(packKeyOf(pe('g', { album: 'Solo' })).label, 'Solo');
  assert.equal(packKeyOf(pe('h', { pack: 'P', album: 'Album' })).label, 'P'); // pack wins
  assert.equal(packKeyOf(pe('i')), null);
  assert.equal(packKeyOf(null), null);
});

test('buildPacks keeps multi-song packs with counts and sizes', () => {
  const entries = [
    pe('1', { pack: 'GW', packKind: 'game', size: 100 }),
    pe('2', { pack: 'GW', packKind: 'game', size: 50, direct: false }),
    pe('3', { pack: 'GW', packKind: 'game', charter: 'Other' }),
    pe('4', { pack: 'Lonely', packKind: 'folder' }),
    pe('5', { album: 'Album', artist: 'Band', sourceId: 'a' }),
    pe('6', { album: 'Album', artist: 'Band', sourceId: 'b' }),
    pe('7'),
  ];
  const packs = buildPacks(entries);
  assert.equal(packs.size, 2);
  const gw = packs.get(packKeyOf(entries[0]).id);
  assert.deepEqual([gw.label, gw.kind, gw.totalCount, gw.directCount, gw.totalBytes, gw.sourceId, gw.charter],
    ['GW', 'game', 3, 2, 150, 'src1', '']);
  assert.deepEqual(gw.entries.map((e) => e.uid), ['1', '2', '3']);
  const album = packs.get(packKeyOf(entries[4]).id);
  assert.deepEqual([album.kind, album.totalCount, album.sourceId, album.charter], ['album', 2, '', 'C']);
  assert.equal(buildPacks([]).size, 0);
  // two charters' charts of one single are versions, not an album pack …
  const single = [pe('s1', { title: 'Gurenge', album: 'Gurenge - Single', artist: 'LiSA' }),
    pe('s2', { title: 'Gurenge (EXTREME)', album: 'Gurenge - Single', artist: 'LiSA', sourceId: 'b' })];
  assert.equal(buildPacks(single).size, 0);
  // … but one source's explicit pack of the same song twice still is a pack
  assert.equal(buildPacks(single.map((e) => ({ ...e, pack: 'Pk', sourceId: 'x' }))).size, 1);
});

// yuunagi pattern: several sheet rows (songs) all linking to one packed ZIP.
const TSUKU = 'https://drive.google.com/file/d/1TSUKUzzzzzzzzzzzzzzzzzzzzzzzzzzz/view?usp=sharing';
const packEntries = () => [
  ...['光の中へ', '青い春と西の空', '月並みに輝け', 'Four', 'Five'].map((t, i) => pe(`t${i}`, {
    title: t, artist: 'Tsukuyomi', pack: 'Tsukuyomi collection', packKind: 'pack', url: TSUKU, downloadUrl: TSUKU,
    size: 180 << 20, charter: 'yuunagi', sourceId: 'yuunagi',
  })),
  pe('g1', { title: 'Game One', pack: 'GITADORA GALAXY WAVE', packKind: 'game', size: 10, charter: 'A' }),
  pe('g2', { title: 'Game Two', pack: 'GITADORA GALAXY WAVE', packKind: 'game', size: 20, charter: 'B' }),
  pe('g3', { title: 'Game Three', pack: 'GITADORA GALAXY WAVE', packKind: 'game', direct: false, downloadUrl: null }),
  pe('a1', { title: 'Paranoid Android', album: 'OK Computer', artist: 'Radiohead', charter: '' }),
  pe('a2', { title: 'Karma Police', album: 'OK Computer', artist: 'Radiohead', charter: '' }),
];

test('buildPacks: archiveCount, sharedArchive, sampleTitles, shared ZIP size counted once', () => {
  const packs = buildPacks(packEntries());
  const tsuku = [...packs.values()].find((p) => p.label === 'Tsukuyomi collection');
  assert.deepEqual([tsuku.totalCount, tsuku.directCount, tsuku.archiveCount, tsuku.sharedArchive],
    [5, 5, 1, true]);
  assert.equal(tsuku.totalBytes, 180 << 20); // one ZIP, not 5 × 180 MB
  assert.deepEqual(tsuku.sampleTitles, ['光の中へ', '青い春と西の空', '月並みに輝け']);
  const game = [...packs.values()].find((p) => p.kind === 'game');
  assert.deepEqual([game.totalCount, game.directCount, game.archiveCount, game.sharedArchive, game.totalBytes],
    [3, 2, 2, false, 30]);
  assert.deepEqual(game.sampleTitles, ['Game One', 'Game Two', 'Game Three']);
  // duplicate titles are sampled once
  const dup = buildPacks([pe('x', { pack: 'P', title: 'Same' }), pe('y', { pack: 'P', title: 'same' }), pe('z', { pack: 'P', title: 'Other' })]);
  assert.deepEqual([...dup.values()][0].sampleTitles, ['Same', 'Other']);
});

test('dedupeDownloadList: one entry per archive, order kept', () => {
  const list = packEntries();
  const out = dedupeDownloadList(list);
  assert.deepEqual(out.map((e) => e.uid), ['t0', 'g1', 'g2', 'g3', 'a1', 'a2']);
  // a Drive view link and its download link are the same archive
  const viaFile = dedupeDownloadList([pe('p', { downloadUrl: TSUKU }),
    pe('q', { downloadUrl: 'https://drive.usercontent.google.com/download?id=1TSUKUzzzzzzzzzzzzzzzzzzzzzzzzzzz&export=download' })]);
  assert.deepEqual(viaFile.map((e) => e.uid), ['p']);
  assert.deepEqual(dedupeDownloadList([]), []);
  assert.deepEqual(dedupeDownloadList(null), []);
});

test('filterPacks: kind / query filters, live library status, sorts', () => {
  const packs = buildPacks(packEntries());
  const labels = (opts) => filterPacks(packs, opts).map((p) => p.label);
  assert.deepEqual(labels(), ['Tsukuyomi collection', 'GITADORA GALAXY WAVE', 'Radiohead — OK Computer']); // most songs
  assert.deepEqual(labels({ sort: 'name' }), ['GITADORA GALAXY WAVE', 'Radiohead — OK Computer', 'Tsukuyomi collection']);
  // charter: single-charter packs by name, mixed / none last
  assert.deepEqual(labels({ sort: 'charter' }), ['Tsukuyomi collection', 'GITADORA GALAXY WAVE', 'Radiohead — OK Computer']);
  // size: biggest first, unknown size last
  assert.deepEqual(labels({ sort: 'size' }), ['Tsukuyomi collection', 'GITADORA GALAXY WAVE', 'Radiohead — OK Computer']);
  assert.deepEqual(labels({ sort: 'bogus' }), labels({ sort: 'songs' }));
  assert.deepEqual(labels({ kind: 'game' }), ['GITADORA GALAXY WAVE']);
  assert.deepEqual(labels({ kind: 'album' }), ['Radiohead — OK Computer']);
  assert.deepEqual(labels({ kind: 'folder' }), []);
  assert.deepEqual(labels({ query: 'tsukuyomi' }), ['Tsukuyomi collection']);  // pack label
  assert.deepEqual(labels({ query: '月並み' }), ['Tsukuyomi collection']);      // a song inside
  assert.deepEqual(labels({ query: 'karma' }), ['Radiohead — OK Computer']);
  assert.deepEqual(labels({ query: 'YUUNAGI' }), ['Tsukuyomi collection']);    // charter
  assert.deepEqual(labels({ query: 'radiohead', kind: 'game' }), []);
  assert.deepEqual(labels({ query: 'nothing like this' }), []);
  // iterables work as well as the Map
  assert.equal(filterPacks([...packs.values()]).length, 3);

  const fresh = filterPacks(packs).find((p) => p.label === 'Tsukuyomi collection');
  assert.deepEqual([fresh.installedCount, fresh.remainingCount, fresh.remainingArchives], [0, 5, 1]);
  const matcher = buildInstalledMatcher([{ title: '光の中へ', artist: 'Tsukuyomi' }, { title: 'Game One', artist: '' }]);
  const live = filterPacks(packs, { matcher });
  const t = live.find((p) => p.label === 'Tsukuyomi collection');
  assert.deepEqual([t.installedCount, t.remainingCount, t.remainingArchives], [1, 4, 1]);
  assert.deepEqual(t.remainingEntries.map((e) => e.uid), ['t1', 't2', 't3', 't4']);
  const g = live.find((p) => p.kind === 'game');
  assert.deepEqual([g.installedCount, g.remainingCount, g.remainingArchives], [1, 1, 1]); // g3 is external
  // the whole ZIP imported: every song links to it
  const all = buildInstalledMatcher([{ title: 'x', catalog: { uid: 'other', url: TSUKU } }]);
  const done = filterPacks(packs, { matcher: all }).find((p) => p.label === 'Tsukuyomi collection');
  assert.deepEqual([done.installedCount, done.remainingCount, done.remainingArchives], [5, 0, 0]);
});

test('filterCatalog: pack filter, sortDir, bpm / pack sorts and missing values last', () => {
  const entries = [
    pe('a', { title: 'Alpha', bpm: 180, level: 7, pack: 'P2', addedAt: 3 }),
    pe('b', { title: 'Bravo', bpm: null, level: null, addedAt: null }),
    pe('c', { title: 'Charlie', bpm: 120, level: 3, pack: 'P1', addedAt: 1 }),
    pe('d', { title: 'Delta', bpm: 150, level: 9, pack: 'P2', addedAt: 2 }),
  ].map((e, i) => ({ ...e, order: i }));
  const ids = (opts) => filterCatalog(entries, opts).map((e) => e.uid).join('');
  assert.deepEqual(CATALOG_SORT_KEYS, ['newest', 'relevance', 'title', 'artist', 'charter', 'level', 'bpm', 'rating', 'pack']);
  assert.equal(defaultSortDir('newest'), 'desc');
  assert.equal(defaultSortDir('level'), 'desc');
  for (const s of ['title', 'artist', 'charter', 'pack', 'bpm']) assert.equal(defaultSortDir(s), 'asc', s);
  // bpm: asc by default, desc on request, null last both ways
  assert.equal(ids({ sort: 'bpm' }), 'cdab');
  assert.equal(ids({ sort: 'bpm', sortDir: 'desc' }), 'adcb');
  // level: desc by default
  assert.equal(ids({ sort: 'level' }), 'dacb');
  assert.equal(ids({ sort: 'level', sortDir: 'asc' }), 'cadb');
  // newest: missing dates last either way
  assert.equal(ids({ sort: 'newest' }), 'adcb');
  assert.equal(ids({ sort: 'newest', sortDir: 'asc' }), 'cdab');
  // title
  assert.equal(ids({ sort: 'title' }), 'abcd');
  assert.equal(ids({ sort: 'title', sortDir: 'desc' }), 'dcba');
  // pack: by label, songs of a pack together in source order, no pack last
  assert.equal(ids({ sort: 'pack' }), 'cadb');
  assert.equal(ids({ sort: 'pack', sortDir: 'desc' }), 'adcb');
  // pack filter
  const p2 = packKeyOf(entries[0]).id;
  assert.equal(ids({ pack: p2 }), 'ad');
  assert.equal(ids({ pack: p2, sort: 'bpm', sortDir: 'desc' }), 'ad');
  assert.equal(ids({ pack: 'p:nope:x' }), '');
  // unknown sort: newest
  assert.equal(ids({ sort: 'bogus' }), 'adcb');
});

test('difficultyTier buckets 0–10 levels', () => {
  assert.equal(difficultyTier(0).key, 'beginner');
  assert.equal(difficultyTier(2.99).key, 'beginner');
  assert.equal(difficultyTier(3).key, 'intermediate');
  assert.equal(difficultyTier(5).key, 'advanced');
  assert.equal(difficultyTier(7).key, 'expert');
  assert.equal(difficultyTier(8.49).key, 'expert');
  assert.equal(difficultyTier(8.5).key, 'master');
  assert.equal(difficultyTier(10).key, 'master');
  assert.equal(difficultyTier(null).key, 'unrated');
  assert.equal(difficultyTier(undefined).key, 'unrated');
});

test('groupCatalogEntries: every mode, counts, order and the empty bucket', () => {
  const entries = [
    pe('1', { title: 'Song A', artist: 'Band', charter: 'X', genre: 'Rock', album: 'LP', level: 9, size: 10, pack: 'Pk', packKind: 'pack' }),
    pe('2', { title: 'Song B', artist: '', charter: '', genre: '', level: null, direct: false }),
    pe('3', { title: 'Song A (EXTREME)', artist: 'band', charter: 'Y', genre: 'rock', album: 'lp', level: 2, size: 5, sourceId: 'src2' }),
    pe('4', { title: 'Song C', artist: 'Band', charter: 'X', genre: 'Pop', level: 6, pack: 'Pk', packKind: 'pack' }),
  ];
  assert.deepEqual(CATALOG_GROUPS, ['', 'pack', 'album', 'artist', 'song', 'charter', 'genre', 'level05', 'difficulty']);
  const view = (by, m = null, o) => groupCatalogEntries(entries, by, m, o).map((g) => [g.label, g.entries.map((e) => e.uid).join('')]);

  // flat
  const flat = groupCatalogEntries(entries, '');
  assert.equal(flat.length, 1);
  assert.deepEqual([flat[0].key, flat[0].entries.length], ['', 4]);

  assert.deepEqual(view('pack'), [['Pk', '14'], ['band — lp', '3'], ['No pack / folder', '2']]);
  assert.deepEqual(view('album'), [['LP — Band', '13'], ['No album', '24']]);
  assert.deepEqual(view('artist'), [['Band', '134'], ['Unknown artist', '2']]);
  // song: different charters' charts of one song, difficulty suffix ignored
  assert.deepEqual(view('song'), [['Song A — Band', '13'], ['Song B', '2'], ['Song C — Band', '4']]);
  assert.deepEqual(view('charter'), [['X', '14'], ['Y', '3'], ['Unknown charter', '2']]);
  assert.deepEqual(view('genre'), [['Rock', '13'], ['Pop', '4'], ['No genre / game', '2']]);
  // difficulty: canonical tier order, reversed for desc, Unrated last
  assert.deepEqual(view('difficulty').map(([l]) => l), ['Beginner (0–3)', 'Advanced (5–7)', 'Master (8.5+)', 'Unrated']);
  assert.deepEqual(view('difficulty', null, { sortDir: 'desc' }).map(([l]) => l), ['Master (8.5+)', 'Advanced (5–7)', 'Beginner (0–3)', 'Unrated']);

  // counts: installed songs are not downloadable; non-direct ones neither
  const matcher = buildInstalledMatcher([{ title: 'Song C', artist: 'Band' }]);
  const [pk] = groupCatalogEntries(entries, 'pack', matcher);
  assert.deepEqual([pk.key, pk.kind, pk.downloadableCount, pk.installedCount, pk.totalBytes], [packKeyOf(entries[0]).id, 'pack', 1, 1, 10]);
  const none = groupCatalogEntries(entries, 'pack', matcher).at(-1);
  assert.deepEqual([none.key, none.downloadableCount, none.installedCount], ['', 0, 0]);
  // groups follow the incoming (sorted) order
  const rev = groupCatalogEntries([...entries].reverse(), 'charter').map((g) => g.label);
  assert.deepEqual(rev, ['X', 'Y', 'Unknown charter']);
  assert.deepEqual(groupCatalogEntries([], 'pack'), []);
});

test('difficultyHalfStep buckets levels in 0.5 steps', () => {
  const b = (lv) => { const t = difficultyHalfStep(lv); return [t.key, t.label]; };
  assert.deepEqual(b(0), ['lv-0', 'Lv 0.00–0.49']);
  assert.deepEqual(b(0.49), ['lv-0', 'Lv 0.00–0.49']);
  assert.deepEqual(b(0.5), ['lv-1', 'Lv 0.50–0.99']);
  assert.deepEqual(b(6.99), ['lv-13', 'Lv 6.50–6.99']);
  assert.deepEqual(b(7.0), ['lv-14', 'Lv 7.00–7.49']);
  assert.deepEqual(b(9.5), ['lv-19', 'Lv 9.50–10.00']);
  assert.deepEqual(b(10.0), ['lv-19', 'Lv 9.50–10.00']);
  assert.deepEqual(b(null), ['unrated', 'Unrated']);
});

test('groupCatalogEntries level05: ordered by value, reversed for desc, Unrated last', () => {
  const entries = [
    pe('1', { title: 'A', level: 7.2 }),
    pe('2', { title: 'B', level: null }),
    pe('3', { title: 'C', level: 0.3 }),
    pe('4', { title: 'D', level: 9.8 }),
    pe('5', { title: 'E', level: 7.4 }),
    pe('6', { title: 'F', level: 6.99 }),
  ];
  const view = (o) => groupCatalogEntries(entries, 'level05', null, o).map((g) => [g.label, g.entries.map((e) => e.uid).join('')]);
  assert.deepEqual(view({ sortDir: 'asc' }), [
    ['Lv 0.00–0.49', '3'], ['Lv 6.50–6.99', '6'], ['Lv 7.00–7.49', '15'], ['Lv 9.50–10.00', '4'], ['Unrated', '2'],
  ]);
  assert.deepEqual(view({ sortDir: 'desc' }), [
    ['Lv 9.50–10.00', '4'], ['Lv 7.00–7.49', '15'], ['Lv 6.50–6.99', '6'], ['Lv 0.00–0.49', '3'], ['Unrated', '2'],
  ]);
  assert.equal(groupCatalogEntries(entries, 'level05')[0].kind, 'difficulty');
});

// ---- chart quality index (catalog/quality.json) ----

const QUALITY_INDEX = {
  version: 1,
  algoVersion: 1,
  ratings: {
    fm1: { m: 'fm', s: 92, st: 4.6, sy: 96, fi: 89, cr: 94, in: 100, lv: 9.1 },
    fm2: { m: 'fm', s: 81, st: 4.1, sy: 70, fi: 84, cr: 85, in: 90 },
    fm3: { m: 'fm', s: 66, st: 3.3, sy: 50, fi: 60, cr: 80, in: 80 },
    stem1: { m: 'sm', s: 99, st: 5, cr: 90, in: 100 },
    stem2: { m: 'sm', cr: 80, in: 100 },
    stem3: { m: 'sm', cr: 85, in: 85 },
    st1: { m: 'no', cr: 70, in: 60 },
  },
  meta: {
    fm1: { ar: ' Harvested Artist ', gn: 'J-Rock', bpm: 166, lv: { ext: 7.4, mas: 9.1 } },
    keep: { ar: 'Header Artist', gn: 'Header Genre', bpm: 200, lv: { mas: 9.9 }, na: true },
    st1: { na: true },
  },
};

test('applyQualityIndex attaches ratings for bare and community:-prefixed uids', () => {
  const entries = [
    pe('fm1'),
    pe('community:fm2', { sourceId: 'community' }),
    pe('stem1'),
    pe('community:st1', { sourceId: 'community' }),
    pe('none'),
  ];
  assert.equal(applyQualityIndex(entries, QUALITY_INDEX), entries);
  const [fm1, fm2, stem1, st1, none] = entries;
  assert.deepEqual(fm1.quality, {
    mode: 'full-mix', score: 92, stars: 4.6, sync: 96, fidelity: 89, craft: 94, integrity: 100, chartLevel: 9.1,
  });
  assert.equal(fm2.quality.stars, 4.1);
  assert.equal(fm2.quality.chartLevel, null);
  // Stem charts are never star-graded, even if a stray score is present.
  assert.deepEqual([stem1.quality.mode, stem1.quality.score, stem1.quality.stars, stem1.quality.craft], ['stem', null, null, 90]);
  assert.deepEqual([st1.quality.mode, st1.quality.stars, st1.quality.integrity, st1.noAudio], ['static', null, 60, true]);
  assert.equal(none.quality, undefined);
  assert.equal(applyQualityIndex(entries, null), entries); // no index: no-op
});

test('applyQualityIndex backfills .dtx metadata without overwriting source values', () => {
  const blank = pe('fm1', { bpm: null, genre: '', level: null });
  const keep = pe('community:keep', {
    artist: 'Source Artist', genre: 'Source Genre', bpm: 150, levels: { ext: 6.5 }, level: 6.5, noAudio: false,
  });
  applyQualityIndex([blank, keep], QUALITY_INDEX);
  assert.deepEqual(
    [blank.artist, blank.artistInferred, blank.genre, blank.genreInferred, blank.bpm, blank.levels, blank.level],
    ['Harvested Artist', true, 'J-Rock', true, 166, { ext: 7.4, mas: 9.1 }, 9.1],
  );
  assert.deepEqual(
    [keep.artist, keep.artistInferred, keep.genre, keep.genreInferred, keep.bpm, keep.levels, keep.level],
    ['Source Artist', undefined, 'Source Genre', undefined, 150, { ext: 6.5 }, 6.5],
  );
  assert.equal(keep.noAudio, true); // na: true flags a chart-only package
});

test('filterCatalog: rating sort ranks stem first (desc), full-mix first (asc), unrated last; minRating filter', () => {
  const entries = [
    pe('fm1', { title: 'A' }),
    pe('stem1', { title: 'B' }), // craft 90 / integrity 100 -> 92.5
    pe('fm3', { title: 'C' }),
    pe('none', { title: 'D' }),
    pe('fm2', { title: 'E' }),
    pe('st1', { title: 'F' }),
    pe('none2', { title: 'G', quality: { mode: 'full-mix', score: null, stars: null } }),
    pe('stem3', { title: 'H' }), // 85 / 85 -> 85 (ties stem2; byTitle breaks it)
    pe('stem2', { title: 'I' }), // 80 / 100 -> 85
  ];
  applyQualityIndex(entries, QUALITY_INDEX);
  const ids = (opts) => filterCatalog(entries, opts).map((e) => e.uid).join(',');
  assert.equal(defaultSortDir('rating'), 'desc');
  const desc = 'stem1,stem3,stem2,fm1,fm2,fm3,none,st1,none2';
  assert.equal(ids({ sort: 'rating' }), desc);
  assert.equal(ids({ sort: 'rating', sortDir: 'desc' }), desc);
  assert.equal(ids({ sort: 'rating', sortDir: 'asc' }), 'fm3,fm2,fm1,stem3,stem2,stem1,none,st1,none2');
  assert.equal(ids({ minRating: '4.5', sort: 'title' }), 'fm1');
  assert.equal(ids({ minRating: 4.0, sort: 'title' }), 'fm1,fm2');
  assert.equal(ids({ minRating: '3.0', sort: 'rating' }), 'fm1,fm2,fm3');
  assert.equal(ids({ minRating: 'stem', sort: 'title' }), 'stem1,stem3,stem2');
  assert.equal(ids({ minRating: '', sort: 'title' }).split(',').length, entries.length);
});
