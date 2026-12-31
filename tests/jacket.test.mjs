// Song jackets: iTunes album-cover lookup and #PREIMAGE paths from the library scan.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { lookupItunesArtwork } from '../js/catalog.js';
import { scanTree } from '../js/library.js';
import { setSongJacket } from '../js/ui/library-views.js';

function itunesFetch(byCountry) {
  const urls = [];
  const fn = async (url) => {
    urls.push(url);
    const c = new URL(url).searchParams.get('country');
    return { ok: true, json: async () => ({ results: byCountry[c] || [] }) };
  };
  return { fn, urls };
}
const art = (name, size = '100x100') => `https://is1-ssl.mzstatic.com/image/thumb/Music/${name}/${size}bb.jpg`;
const tr = (trackName, artistName, extra = {}) => ({ trackName, artistName, artworkUrl100: art(trackName), ...extra });

test('lookupItunesArtwork returns the matching track’s cover at 600x600', async () => {
  const { fn } = itunesFetch({ us: [tr('Other Song', 'Band'), tr('Numb', 'Linkin Park')] });
  assert.equal(await lookupItunesArtwork({ title: 'Numb', artist: 'Linkin Park' }, { fetchFn: fn }), art('Numb', '600x600'));
});

test('lookupItunesArtwork falls back to artworkUrl60 and needs no previewUrl', async () => {
  const { fn } = itunesFetch({ us: [{ trackName: 'Numb', artistName: 'Linkin Park', artworkUrl60: art('n', '60x60') }] });
  assert.equal(await lookupItunesArtwork({ title: 'Numb', artist: 'Linkin Park' }, { fetchFn: fn }), art('n', '600x600'));
  const none = itunesFetch({ us: [{ trackName: 'Numb', artistName: 'Linkin Park', previewUrl: 'https://a/x.m4a' }] });
  assert.equal(await lookupItunesArtwork({ title: 'Numb', artist: 'Linkin Park' }, { fetchFn: none.fn }), null);
});

test('lookupItunesArtwork gives null on a mismatch or another artist', async () => {
  const { fn } = itunesFetch({ us: [tr('Totally Different', 'Somebody'), tr('Gurenge', 'Cover Band')] });
  assert.equal(await lookupItunesArtwork({ title: 'Gurenge', artist: 'LiSA' }, { fetchFn: fn }), null);
});

test('lookupItunesArtwork never guesses artist-less rhythm-game originals', async () => {
  const { fn, urls } = itunesFetch({ us: [tr('Qwerty', 'LINKIN PARK')] });
  assert.equal(await lookupItunesArtwork({ title: 'Qwerty', genre: 'GITADORA' }, { fetchFn: fn }), null);
  assert.equal(await lookupItunesArtwork({ title: 'Qwerty', sourceId: 'approved-dtx' }, { fetchFn: fn }), null);
  assert.equal(urls.length, 0);
});

test('lookupItunesArtwork swallows network / JSON errors and aborts', async () => {
  const throws = async () => { throw new TypeError('Failed to fetch'); };
  assert.equal(await lookupItunesArtwork({ title: 'Numb', artist: 'Linkin Park' }, { fetchFn: throws }), null);
  const badJson = async () => ({ ok: true, json: async () => { throw new SyntaxError('bad'); } });
  assert.equal(await lookupItunesArtwork({ title: 'Numb', artist: 'Linkin Park' }, { fetchFn: badJson }), null);
  const notOk = async () => ({ ok: false, json: async () => ({}) });
  assert.equal(await lookupItunesArtwork({ title: 'Numb', artist: 'Linkin Park' }, { fetchFn: notOk }), null);
  const ac = new AbortController();
  const abortFn = async () => { ac.abort(); throw new DOMException('aborted', 'AbortError'); };
  assert.equal(await lookupItunesArtwork({ title: 'Numb', artist: 'Linkin Park' }, { fetchFn: abortFn, signal: ac.signal }), null);
  let called = false;
  assert.equal(await lookupItunesArtwork({ title: 'Numb', artist: 'Linkin Park' },
    { fetchFn: async () => { called = true; }, signal: ac.signal }), null);
  assert.equal(called, false);
});

const readText = (b) => b.text();
const tree = (files) => Object.entries(files).map(([path, text]) => ({ path, blob: new Blob([text]) }));

test('scanTree records the #PREIMAGE file of a song', async () => {
  const { songs } = await scanTree(tree({
    'Pack/Song/song.dtx': '#TITLE: Song\n#PREIMAGE: Jacket.PNG\n#00111: 01\n',
    'Pack/Song/jacket.png': 'png',
  }), readText);
  assert.equal(songs.length, 1);
  assert.equal(songs[0].preimagePath, 'pack/song/jacket.png');
  assert.ok(songs[0].files.some((f) => f.path === songs[0].preimagePath));
});

test('scanTree: preimagePath is relative to the box and null when the file is missing', async () => {
  const { songs } = await scanTree(tree({
    'dtxfiles.Rock/A/a.dtx': '#TITLE: A\n#PREIMAGE: img/cover.jpg\n',
    'dtxfiles.Rock/A/img/cover.jpg': 'jpg',
    'dtxfiles.Rock/B/b.dtx': '#TITLE: B\n#PREIMAGE: missing.png\n',
    'dtxfiles.Rock/B/missing.ogg': 'ogg', // the resolver's audio-extension swap is not a jacket
    'dtxfiles.Rock/C/c.dtx': '#TITLE: C\n',
  }), readText);
  const by = Object.fromEntries(songs.map((s) => [s.title, s]));
  assert.equal(by.A.preimagePath, 'a/img/cover.jpg');
  assert.ok(by.A.files.some((f) => f.path === 'a/img/cover.jpg'));
  assert.equal(by.B.preimagePath, null);
  assert.equal(by.C.preimagePath, null);
});

test('setSongJacket swaps a late cover into the jacket box', () => {
  const classes = (...init) => {
    const set = new Set(init);
    return { add: (c) => set.add(c), remove: (c) => set.delete(c), contains: (c) => set.has(c) };
  };
  const img = { hidden: true, src: 'assets/default-jacket.webp', classList: classes('jacket-img', 'is-default') };
  // data-song-jacket sits on the box around the <img>, not on the <img> itself.
  const box = { classList: classes('art-jacket'), querySelector: () => img };
  const root = { querySelectorAll: (sel) => (sel === '[data-song-jacket="s1"]' ? [box] : []) };
  assert.equal(setSongJacket(root, 's1', 'blob:cover'), 1);
  assert.equal(img.src, 'blob:cover');
  assert.equal(img.hidden, false);
  assert.ok(!img.classList.contains('is-default') && box.classList.contains('has-jacket'));
  assert.equal(setSongJacket(root, 's2', 'blob:cover'), 0);
});

test('main.js paints late covers through setSongJacket', () => {
  const main = readFileSync(new URL('../js/main.js', import.meta.url), 'utf8');
  assert.match(main, /function paintSongJacket\(id, url\) \{[^}]*setSongJacket\(document, id, url\)/);
  assert.ok(!main.includes('img[data-song-jacket'));
});
