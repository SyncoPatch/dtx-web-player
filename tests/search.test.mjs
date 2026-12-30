// Multilingual fuzzy search engine: Japanese / Mandarin / Cantonese / Korean readings, aliases,
// search-index backfill, match hints, fuzzy typos, ranking tiers, offline data and performance.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createSearchEngine, letterMask, popcount, foldRomaji } from '../js/search.js';

const readJson = (rel) => JSON.parse(fs.readFileSync(new URL(rel, import.meta.url), 'utf8'));
const CJK = readJson('../js/data/cjk-readings.json');
const ALIASES = readJson('../js/data/aliases.json');

const SEARCH_INDEX = {
  artists: {
    vaundy: { al: ['バウンディ'] },
    '高橋洋子': { al: ['Yoko Takahashi'], rm: ['takahashi', 'youko'] },
  },
  songs: {
    'c:kaiju': { ab: 'strobo', al: ['Kaijuu no Hanauta'], rm: ['kaijuu', 'no', 'hanauta'] },
    'c:odoriko': { ar: 'Vaundy', gn: 'J-Rock', ab: 'replica' },
    'c:hoshizora': { rm: ['hoshisora', 'no', 'uta'] },
  },
};

const ITEMS = {
  kaiju: { uid: 'c:kaiju', title: '怪獣の花唄', artist: 'Vaundy', charter: 'someone' },
  eva: { uid: 'c:eva', title: '残酷な天使のテーゼ', artist: '高橋洋子' },
  gurenge: { uid: 'c:gurenge', title: '紅蓮華', artist: 'LiSA' },
  jay: { uid: 'c:jay', title: '晴天', artist: '周杰倫' },
  beyond: { uid: 'c:beyond', title: '海闊天空', artist: 'Beyond' },
  eason: { uid: 'c:eason', title: '十年', artist: '陳奕迅' },
  caodong: { uid: 'c:caodong', title: '大風吹', artist: '草東沒有派對' },
  greentea: { uid: 'c:greentea', title: '綠茶', artist: '' },
  bts: { uid: 'c:bts', title: 'Dynamite', artist: '방탄소년단' },
  mgh: { uid: 'c:mgh', title: 'Song', artist: '문근호' },
  higedan: { uid: 'c:higedan', title: 'Pretender', artist: 'Official髭男dism' },
  rad: { uid: 'c:rad', title: '前前前世', artist: 'RADWIMPS' },
  yoasobi: { uid: 'c:yoasobi', title: '夜に駆ける', artist: 'YOASOBI' },
  odoriko: { uid: 'c:odoriko', title: '踊り子', artist: '' },
  ztmy: { uid: 'c:ztmy', title: '秒針を噛む', artist: 'ずっと真夜中でいいのに。' },
  chMgh: { uid: 'c:chmgh', title: 'x', artist: 'y', charter: '문근호' },
  chIshiinu: { uid: 'c:chishiinu', title: 'x', artist: 'y', charter: 'いしいぬ' },
};

const engine = createSearchEngine({ aliases: ALIASES, cjkReadings: CJK, searchIndex: SEARCH_INDEX });
const score = (key, q, eng = engine) => eng.scoreEntry(ITEMS[key], eng.parseQuery(q)).score;
const hint = (key, q, eng = engine) => eng.scoreEntry(ITEMS[key], eng.parseQuery(q)).matchHint;
const assertHits = (key, queries, eng = engine) => {
  for (const q of queries) assert.ok(score(key, q, eng) > 0, `${key} should match "${q}"`);
};

test('Japanese: 怪獣の花唄 by kanji, kana, romaji, initials, typo and album', () => {
  assertHits('kaiju', ['怪獣', 'かいじゅう', 'カイジュウ', 'kaiju no hanauta', 'kaijuu', 'kaiju', 'knh', 'kaiju no hanata', 'strobo']);
  assert.equal(score('kaiju', 'zzzz'), 0);
  assert.equal(score('kaiju', 'kaiju xylophone'), 0, 'AND semantics: every term must match');
});

test('search-index song records match community: uids by their bare key', () => {
  const eng = createSearchEngine({ searchIndex: { songs: {
    'furukon:1AbC': { ab: 'strobo', al: ['Kaijuu no Hanauta'], ar: 'Vaundy' },
  } } });
  const item = { uid: 'community:furukon:1AbC', title: '怪獣の花唄', artist: '' };
  for (const q of ['strobo', 'kaijuu no hanauta', 'vaundy']) {
    assert.ok(eng.scoreEntry(item, eng.parseQuery(q)).score > 0, `should match "${q}"`);
  }
  assert.equal(eng.scoreEntry({ uid: 'community:nope', title: 'x' }, eng.parseQuery('strobo')).score, 0);
});

test('Japanese: 残酷な天使のテーゼ by romaji, long-vowel folding, alias and acronym', () => {
  assertHits('eva', ['zankoku', 'teeze', 'teze', 'zntnt', "cruel angel's thesis", 'cruel angels thesis', 'cat', 'eva', 'テーゼ']);
  // runtime reading without enrichment: 残酷 → zankoku, 天使 → tenshi
  const bare = createSearchEngine({ cjkReadings: CJK });
  assert.ok(bare.scoreEntry({ title: '残酷な天使のテーゼ' }, bare.parseQuery('zankoku na tenshi')).score > 0);
});

test('Mandarin + T↔S + Zhuyin + Wade-Giles: 周杰倫', () => {
  assertHits('jay', [
    '周杰倫', '周杰伦', 'zhou jie lun', 'zhoujielun', 'zhou1 jie2 lun2', 'zhōu jié lún', 'zjl',
    'ㄓㄡㄐㄧㄝㄌㄨㄣ', 'ㄓㄡ ㄐㄧㄝˊ ㄌㄨㄣˊ', 'ㄓㄐㄌ', 'chou chieh lun', 'chou chieh-lun', 'ccl', 'jay chou', 'jc',
  ]);
  const e = engine.compileEntry(ITEMS.jay);
  for (const k of ['zjl', 'ccl', 'ㄓㄐㄌ', 'jc']) assert.ok(e.initials.has(k), `initials ${k}`);
  assert.equal(e.initials.get('zjl').origin, 'pinyin');
  assert.equal(e.initials.get('ccl').origin, 'wade-giles');
  assert.equal(e.initials.get('ㄓㄐㄌ').origin, 'bopomofo');
});

test('Cantonese Jyutping / Yale / HK + Mandarin: 海闊天空', () => {
  assertHits('beyond', ['海闊天空', '海阔天空', 'hoi2 fut3 tin1 hung1', 'hoi fut tin hung', 'hfth', 'hai kuo tian kong', 'hktk']);
});

test('Cantonese + Mandarin + alias: 陳奕迅', () => {
  assertHits('eason', ['陈奕迅', 'can4 jik6 seon3', 'chahn yihk seun', 'chan yik sun', 'cjs', 'cys', 'eason chan', 'chen yi xun', 'cyx']);
  const e = engine.compileEntry(ITEMS.eason);
  assert.equal(e.initials.get('cjs').origin, 'jyutping');
  assert.ok(e.initials.has('cys'));
});

test('草東沒有派對: T↔S, alias acronym, pinyin and Bopomofo initials', () => {
  // 草東沒有派對 has six syllables (cao dong mei you pai dui) → cdmypd / ㄘㄉㄇㄧㄆㄉ.
  assertHits('caodong', ['草东没有派对', 'no party for cao dong', 'npfcd', 'cdmypd', 'ㄘㄉㄇㄧㄆㄉ']);
});

test('ü: 綠茶 via lv / lu / lǜ / ㄌㄩ', () => {
  assertHits('greentea', ['lv', 'lu', 'lǜ', 'ㄌㄩ', 'lv cha', 'lu cha', 'lc']);
});

test('Korean: Revised Romanization, initials and Choseong', () => {
  assertHits('bts', ['bts', 'bangtan', 'bangtan sonyeondan', 'ㅂㅌㅅㄴㄷ', 'btsnd', '방탄']);
  assertHits('mgh', ['mun geun ho', 'mungeunho', 'mgh', 'ㅁㄱㅎ', '문근호']);
  const e = engine.compileEntry(ITEMS.mgh);
  assert.equal(e.initials.get('mgh').origin, 'korean');
  assert.deepEqual(e.readings.ko[0], ['mun', 'geun', 'ho']);
});

test('aliases expand bidirectionally from any sibling name', () => {
  assertHits('higedan', ['higedan', 'official hige dandism', 'ohd', 'ヒゲダン', '髭男']);
  assertHits('rad', ['rad', 'radwimps']);
  // A song whose *artist field* is an alias still expands to the canonical name and siblings.
  const it = { title: 'x', artist: 'Jay Chou' };
  assert.ok(engine.scoreEntry(it, engine.parseQuery('周杰倫')).score > 0);
  assert.ok(engine.scoreEntry(it, engine.parseQuery('zjl')).score > 0);
});

test('artist acronym aliases: ZTMY → ずっと真夜中でいいのに。', () => {
  assertHits('ztmy', ['ztmy', 'ZTMY', 'zutomayo']);
});

test('charter field gets phonetic indexing (Korean / kana romanization)', () => {
  assertHits('chMgh', ['ㅁㄱㅎ', 'mgh', 'mungeunho']);
  assertHits('chIshiinu', ['ishiinu', 'いしいぬ']);
  assert.equal(hint('chIshiinu', 'ishiinu'), 'charter: ishiinu');
});

test('searchIndex backfills missing artist / genre / album and artist readings', () => {
  assertHits('odoriko', ['vaundy', 'j rock', 'replica', 'バウンディ']);
  assert.equal(hint('odoriko', 'vaundy'), 'artist: Vaundy');
  assert.equal(hint('odoriko', 'replica'), 'album: replica');
  assert.equal(hint('odoriko', 'j-rock'), 'genre: J-Rock');
  assertHits('eva', ['takahashi', 'yoko takahashi']);
  assertHits('kaiju', ['バウンディ']);
});

test('matchHint only for indirect matches', () => {
  assert.equal(hint('kaiju', '怪獣'), null);
  assert.equal(hint('kaiju', 'vaundy'), null);
  assert.equal(hint('jay', '周杰伦'), null, 'T↔S of the visible artist is a direct match');
  assert.equal(hint('higedan', 'official'), null);
  assert.equal(hint('kaiju', 'strobo'), 'album: strobo');
  assert.equal(hint('higedan', 'higedan'), 'Higedan');
  assert.equal(hint('jay', 'jay chou'), 'Jay Chou');
  assert.match(hint('kaiju', 'kaijuu no hanauta'), /^kaijuu no hanauta$/i);
  assert.equal(hint('jay', 'zjl'), 'zhou jie lun');
  assert.equal(hint('kaiju', 'someone'), 'charter: someone');
});

test('fuzzy typos on Latin tokens', () => {
  assertHits('rad', ['radwips', 'radwmips']);
  assertHits('yoasobi', ['yoasbi', 'yoasob']);
  assertHits('gurenge', ['gurnege', 'gurenga']);
  assert.ok(hint('gurenge', 'gurnege'));
});

test('no fuzzy false positives on 2–3 character queries', () => {
  const eng = createSearchEngine();
  const items = [{ title: 'abc' }, { title: 'RADWIMPS' }, { title: 'YOASOBI' }];
  for (const q of ['abx', 'xbc', 'rdw', 'ysb', 'yas']) {
    assert.deepEqual(eng.searchEntries(items, q), [], q);
  }
  assert.equal(eng.scoreEntry({ title: 'abcd' }, eng.parseQuery('abce')).score > 0, true, 'length 4 allows one edit');
  assert.equal(eng.scoreEntry({ title: 'abcd' }, eng.parseQuery('abef')).score, 0, 'length 4 allows only one edit');
});

test('ranking: exact > prefix > romanization substring > initials > fuzzy', () => {
  const items = [
    { uid: 'r:fuzzy', title: 'Sore' },
    { uid: 'r:init', title: 'Song Of Rising Arrows' },
    { uid: 'c:hoshizora', title: '星空の歌' },
    { uid: 'r:prefix', title: 'Sorairo Days' },
    { uid: 'r:exact', title: 'Sora' },
    { uid: 'r:none', title: 'Unrelated' },
  ];
  const res = engine.searchEntries(items, 'sora');
  assert.deepEqual(res.map((r) => r.item.uid), ['r:exact', 'r:prefix', 'c:hoshizora', 'r:init', 'r:fuzzy']);
  for (let i = 1; i < res.length; i++) assert.ok(res[i - 1].score > res[i].score);
  // Bucket weights: a title hit outranks the same hit on the artist, which outranks meta.
  const w = engine.searchEntries([
    { uid: 'w:meta', title: 'a', artist: 'b', charter: 'Nova' },
    { uid: 'w:artist', title: 'a', artist: 'Nova' },
    { uid: 'w:title', title: 'Nova', artist: 'b' },
  ], 'nova');
  assert.deepEqual(w.map((r) => r.item.uid), ['w:title', 'w:artist', 'w:meta']);
});

test('empty query, filter and library kind', () => {
  assert.deepEqual(engine.scoreEntry(ITEMS.kaiju, engine.parseQuery('  ')), { score: 1, matchHint: null });
  const all = Object.values(ITEMS);
  assert.equal(engine.searchEntries(all, '').length, all.length);
  const filtered = engine.searchEntries(all, '', { filter: (it) => it.artist === 'Vaundy' });
  assert.deepEqual(filtered.map((r) => r.item), [ITEMS.kaiju]);
  const lib = { title: 'Song A', artist: 'X', folder: 'song_a', dtxs: [{ title: 'Song A', label: 'MASTER' }], boxPath: [{ title: 'Anime', genre: 'Anisong' }] };
  assert.equal(engine.scoreEntry(lib, engine.parseQuery('anisong'), 'library').matchHint, 'box: Anisong');
  assert.equal(engine.scoreEntry(lib, engine.parseQuery('master'), 'library').matchHint, 'chart: MASTER');
});

test('setters reset the compiled-entry cache', () => {
  const eng = createSearchEngine();
  const it = { uid: 'z:1', title: '晴天', artist: '周杰倫' };
  assert.equal(eng.scoreEntry(it, eng.parseQuery('zjl')).score, 0);
  eng.setCjkReadings(CJK);
  assert.ok(eng.scoreEntry(it, eng.parseQuery('zjl')).score > 0);
  assert.equal(eng.scoreEntry(it, eng.parseQuery('jay chou')).score, 0);
  eng.setAliases(ALIASES);
  assert.ok(eng.scoreEntry(it, eng.parseQuery('jay chou')).score > 0);
  eng.setSearchIndex({ songs: { 'z:1': { al: ['Cloudless Testword'] } } });
  assert.ok(eng.scoreEntry(it, eng.parseQuery('cloudless testword')).score > 0);
  eng.setSearchIndex(null);
  assert.equal(eng.scoreEntry(it, eng.parseQuery('cloudless testword')).score, 0);
});

test('parseQuery exposes per-term variants', () => {
  const q = engine.parseQuery('Zhōu1 ㄐㄧㄝˊ 방탄 かいじゅう');
  assert.deepEqual(q.terms.map((t) => t.folded), ['zhou1', 'ㄐㄧㄝ', '방탄', 'かいじゅう']);
  assert.equal(q.terms[0].pyNorm, 'zhou');
  assert.equal(q.terms[1].zhuyin, 'jie');
  assert.equal(q.terms[2].hangul, 'bangtan');
  assert.equal(q.terms[3].romajiFolded, foldRomaji('kaijuu'));
  assert.equal(q.terms[0].asciiMask, letterMask('zhou'));
  assert.equal(engine.parseQuery('周傑倫').terms[0].folded, '周杰伦');
  assert.equal(popcount(0b1011), 3);
});

test('offline local library with real cjk-readings + aliases (no searchIndex)', () => {
  const eng = createSearchEngine({ aliases: ALIASES, cjkReadings: CJK });
  const lib = [
    { title: '晴天', artist: '周杰倫', folder: 'qingtian', dtxs: [{ title: '晴天', label: 'EXTREME' }], boxPath: [{ title: 'C-Pop', genre: 'Mandopop' }] },
    { title: '十年', artist: '陳奕迅', folder: 'shinian', dtxs: [], boxPath: [] },
    { title: '海闊天空', artist: 'Beyond', folder: 'hfth', dtxs: [], boxPath: [] },
    { title: 'Pretender', artist: 'Official髭男dism', folder: 'pretender', dtxs: [], boxPath: [] },
    { title: 'Dynamite', artist: '방탄소년단', folder: 'dynamite', dtxs: [], boxPath: [] },
  ];
  const top = (q) => eng.searchEntries(lib, q, { kind: 'library' })[0]?.item.title;
  for (const q of ['zjl', 'zhou jie lun', 'jay chou', 'ㄓㄐㄌ', 'chou chieh lun', 'qing tian', '周杰伦']) assert.equal(top(q), '晴天', q);
  for (const q of ['chan yik sun', 'cjs', 'eason', 'chen yi xun', '陈奕迅', 'shi nian']) assert.equal(top(q), '十年', q);
  for (const q of ['hfth', 'hoi fut tin hung', 'hai kuo tian kong', '海阔天空']) assert.equal(top(q), '海闊天空', q);
  for (const q of ['higedan', 'ohd', 'ヒゲダン', '髭男', 'official hige dandism']) assert.equal(top(q), 'Pretender', q);
  for (const q of ['bts', 'bangtan', 'btsnd', 'ㅂㅌㅅㄴㄷ', '방탄소년단']) assert.equal(top(q), 'Dynamite', q);
});

test('performance: 15,000 synthetic songs, query < 100 ms', () => {
  let seed = 12345;
  const rnd = () => ((seed = (seed * 1103515245 + 12345) >>> 0) / 4294967296);
  const pick = (a) => a[Math.floor(rnd() * a.length)];
  const en = ['love', 'night', 'dream', 'fire', 'star', 'heart', 'blue', 'sky', 'rain', 'world', 'light', 'shadow', 'drive', 'rock', 'angel', 'storm'];
  const kana = ['あ', 'か', 'さ', 'た', 'な', 'は', 'ま', 'や', 'ら', 'わ', 'ン', 'キ', 'ミ', 'ソ', 'ラ'];
  const han = Array.from('夜空花月風雪海星愛心光影天地雨雲山川夢歌戀時代青春東京上海香港紅白黑');
  const hangul = Array.from('사랑하늘별바다꿈노래밤빛');
  const items = [];
  for (let i = 0; i < 15000; i++) {
    const r = rnd();
    let title;
    if (r < 0.4) title = `${pick(en)} ${pick(en)} ${pick(en)}`;
    else if (r < 0.65) title = pick(han) + pick(han) + 'の' + pick(kana) + pick(kana) + pick(kana);
    else if (r < 0.9) title = pick(han) + pick(han) + pick(han) + pick(han);
    else title = pick(hangul) + pick(hangul) + pick(hangul);
    items.push({ uid: `p:${i}`, title, artist: `${pick(en)} ${pick(['band', 'project', 'unit'])}`, charter: `charter${i % 97}`, genre: pick(['J-Pop', 'Anime', 'Rock', 'C-Pop', 'K-Pop']), folder: `song_${i}` });
  }
  items.push(ITEMS.jay, ITEMS.rad);
  const eng = createSearchEngine({ aliases: ALIASES, cjkReadings: CJK });

  let t0 = performance.now();
  for (const it of items) eng.compileEntry(it);
  const compileMs = performance.now() - t0;

  const queries = ['love', 'zjl', 'kaiju', 'radwips', '周杰伦', 'ㄓㄐㄌ', 'ye kong', 'sarang', 'blue sky', 'xyzzyq'];
  const timings = {};
  for (const q of queries) {
    eng.searchEntries(items, q); // warm-up
    t0 = performance.now();
    const res = eng.searchEntries(items, q);
    timings[q] = { ms: +(performance.now() - t0).toFixed(2), hits: res.length };
  }
  console.log(`[search bench] compile 15,002 entries: ${compileMs.toFixed(1)} ms`);
  for (const [q, t] of Object.entries(timings)) console.log(`[search bench] "${q}": ${t.ms} ms (${t.hits} hits)`);
  assert.equal(eng.searchEntries(items, 'zjl')[0].item, ITEMS.jay);
  assert.equal(eng.searchEntries(items, 'radwips')[0].item, ITEMS.rad);
  for (const [q, t] of Object.entries(timings)) assert.ok(t.ms < 100, `"${q}" took ${t.ms} ms`);
});
