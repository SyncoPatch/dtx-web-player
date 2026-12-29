// Phonetic folding for multilingual search: kana, pinyin/zhuyin/Wade-Giles, Jyutping, Hangul, fuzzy distance.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  foldText, kanaToRomaji, foldRomaji,
  normalizePinyinSyllable, pinyinToBopomofo, bopomofoToPinyin, pinyinToWadeGiles, normalizeWadeGilesQuery,
  jyutpingToHkVariants, normalizeCantoneseQuery, hangulToRoman, damerauDistance,
} from '../js/phonetics.js';

test('foldText: width, case, diacritics, kana, punctuation', () => {
  assert.equal(foldText('Ｂｅｙｏｎｃé — Halo!'), 'beyonce halo');
  assert.equal(foldText('カタカナ・ひらがな'), 'かたかな ひらがな');
  assert.equal(foldText('ガンダム'), 'がんだむ'); // dakuten survive
  assert.equal(foldText('ｶﾞﾝﾀﾞﾑ'), 'がんだむ'); // half-width katakana
  assert.equal(foldText('ラブライブ！サンシャイン!!'), 'らぶらいぶ さんしゃいん');
  assert.equal(foldText('방탄소년단 (BTS)'), '방탄소년단 bts');
  assert.equal(foldText('ㄓㄡ_ㄐㄧㄝ'), 'ㄓㄡ ㄐㄧㄝ');
  assert.equal(foldText(null), '');
});

test('foldText: Traditional → Simplified via Map or object', () => {
  const map = new Map([['傑', '杰'], ['倫', '伦']]);
  assert.equal(foldText('周傑倫', map), '周杰伦');
  assert.equal(foldText('周傑倫', { '傑': '杰', '倫': '伦' }), '周杰伦');
  assert.equal(foldText('周傑倫'), '周傑倫');
});

test('kanaToRomaji: basics, digraphs, small vowels, sokuon, long vowel', () => {
  const cases = {
    'とうきょう': 'toukyou', 'シンジュク': 'shinjuku', 'がっこう': 'gakkou', 'まっちゃ': 'matcha',
    'きゃりーぱみゅぱみゅ': 'kyariipamyupamyu', 'しゃしゅしょ': 'shashusho', 'ちゃちゅちょ': 'chachucho',
    'にゃひゃみゃりゃ': 'nyahyamyarya', 'ぎゃじゃびゃぴゃ': 'gyajabyapya',
    'ファイナルファンタジー': 'fainarufantajii', 'ティー': 'tii', 'ヴァイオリン': 'vaiorin',
    'ウィ': 'wi', 'シェフ': 'shefu', 'チェ': 'che', 'ジェット': 'jetto', 'ふじさん': 'fujisan',
    'Lv.1 ドラム': 'Lv.1 doramu',
  };
  for (const [k, v] of Object.entries(cases)) assert.equal(kanaToRomaji(k), v, k);
});

test('foldRomaji: Hepburn / Kunrei / wapuro converge', () => {
  const groups = [
    ['Tōkyō', 'toukyou', 'tokyo', 'Tôkyô', 'tookyoo'],
    ['shinjuku', 'sinzyuku', 'sinjuku', 'shinjyuku'],
    ['chiba', 'tiba'], ['tsunami', 'tunami'], ['fuji', 'huzi', 'hudi', 'fuzi'],
    ['matcha', 'mattya', 'maccha', 'macha'], ['shimbun', 'sinbun', "shin'bun"],
    ['gakkou', 'gakko', 'gako'], ['Ohno', 'Ono', 'Oono'], ['kyou', 'kyo'],
    ['ja', 'zya', 'jya'], ['cho', 'tyo', 'cyo'], ['sho', 'syo'], ['wo', 'o'],
    ['sensei', 'sensee', 'sense'], ['obaasan', 'obasan'], ['oniisan', 'onisan'], ['yuuki', 'yuki'],
  ];
  for (const g of groups) {
    const key = foldRomaji(g[0]);
    for (const v of g) assert.equal(foldRomaji(v), key, `${v} vs ${g[0]}`);
  }
  assert.equal(foldRomaji('ohayou'), 'ohayo'); // "oh" before a vowel is not a long vowel
  assert.equal(foldRomaji(kanaToRomaji('とうきょう')), foldRomaji('Tokyo'));
});

test('normalizePinyinSyllable', () => {
  assert.equal(normalizePinyinSyllable('Zhōu'), 'zhou');
  assert.equal(normalizePinyinSyllable('lǜ'), 'lv');
  assert.equal(normalizePinyinSyllable('nu:3'), 'nv');
  assert.equal(normalizePinyinSyllable('lüe4'), 'lve');
  assert.equal(normalizePinyinSyllable('jie2'), 'jie');
});

test('pinyinToBopomofo: spec examples and edge syllables', () => {
  const cases = {
    zhou: ['ㄓㄡ', 'ㄓ'], jie: ['ㄐㄧㄝ', 'ㄐ'], lun: ['ㄌㄨㄣ', 'ㄌ'], zhi: ['ㄓ', 'ㄓ'], lv: ['ㄌㄩ', 'ㄌ'],
    yi: ['ㄧ', 'ㄧ'], wu: ['ㄨ', 'ㄨ'], yu: ['ㄩ', 'ㄩ'], an: ['ㄢ', 'ㄢ'],
    ju: ['ㄐㄩ', 'ㄐ'], xuan: ['ㄒㄩㄢ', 'ㄒ'], yong: ['ㄩㄥ', 'ㄩ'], you: ['ㄧㄡ', 'ㄧ'], wei: ['ㄨㄟ', 'ㄨ'],
    zhong: ['ㄓㄨㄥ', 'ㄓ'], xiong: ['ㄒㄩㄥ', 'ㄒ'], er: ['ㄦ', 'ㄦ'], si: ['ㄙ', 'ㄙ'], lüe: ['ㄌㄩㄝ', 'ㄌ'],
  };
  for (const [py, [full, initial]] of Object.entries(cases)) assert.deepEqual(pinyinToBopomofo(py), { full, initial }, py);
  for (const bad of ['', 'xa', 'gi', 'zhv', 'bv', 'ong', 'ber', 'qqq']) assert.equal(pinyinToBopomofo(bad), null, bad);
});

test('bopomofoToPinyin: full Zhuyin, tones, initials-only', () => {
  assert.deepEqual(bopomofoToPinyin('ㄓㄡㄐㄧㄝㄌㄨㄣ'), { pinyin: 'zhou jie lun', initialsOnly: '' });
  assert.deepEqual(bopomofoToPinyin('ㄓㄡˋ ㄐㄧㄝˊ ㄌㄨㄣˊ'), { pinyin: 'zhou jie lun', initialsOnly: '' });
  assert.deepEqual(bopomofoToPinyin('ㄓㄐㄌ'), { pinyin: '', initialsOnly: 'ㄓㄐㄌ' });
  assert.deepEqual(bopomofoToPinyin('ㄓㄕ'), { pinyin: 'zhi shi', initialsOnly: 'ㄓㄕ' });
  assert.equal(bopomofoToPinyin('ㄒㄧ ㄢ').pinyin, 'xi an');
  assert.equal(bopomofoToPinyin('ㄐㄩㄝˊ ㄌㄩˋ').pinyin, 'jue lv');
  assert.equal(bopomofoToPinyin('ㄗˋㄧㄡˊ').pinyin, 'zi you');
});

test('pinyin ⇄ bopomofo round-trip over representative syllables', () => {
  const syls = ('a o e ai ei ao ou an en ang eng er yi ya ye yao you yan yin yang ying yong wu wa wo wai wei wan wen wang weng ' +
    'yu yue yuan yun ba pi mo fei de tuo nv lve gu kua huai zhi chi shi ri zi ci si zhuang chuan shui rou zong cang suo ' +
    'ji qiu xue jun qiong xian niang liang diu gei kao hen meng bing').split(' ');
  for (const s of syls) {
    const b = pinyinToBopomofo(s);
    assert.ok(b, s);
    assert.equal(bopomofoToPinyin(b.full).pinyin, s, `${s} → ${b.full}`);
  }
});

test('pinyinToWadeGiles', () => {
  const cases = {
    zhou: 'chou', jie: 'chieh', lun: 'lun', zhang: 'chang', xu: 'hsu', qi: 'chi', tai: 'tai', zhi: 'chih',
    chi: 'chih', shi: 'shih', ri: 'jih', zi: 'tzu', ci: 'tzu', si: 'ssu', yi: 'i', xun: 'hsun', chen: 'chen', lv: 'lu',
    guo: 'kuo', duo: 'to', gui: 'kuei', he: 'ho', zhong: 'chung', xiong: 'hsiung', lian: 'lien', yue: 'yueh',
    cong: 'tsung', zuo: 'tso', bei: 'pei', jing: 'ching', er: 'erh', you: 'yu', yan: 'yen', shuo: 'shuo',
  };
  for (const [py, wg] of Object.entries(cases)) assert.equal(pinyinToWadeGiles(py), wg, py);
  assert.equal(pinyinToWadeGiles('xa'), null);
});

test('normalizeWadeGilesQuery', () => {
  assert.equal(normalizeWadeGilesQuery("Ch'ing-hai"), 'chinghai');
  assert.equal(normalizeWadeGilesQuery('Hsü’s'), 'hsus');
  assert.equal(normalizeWadeGilesQuery('T`ai-pei'), 'taipei');
});

test('jyutpingToHkVariants', () => {
  const cases = {
    can: ['can', 'chan'], jik: ['jik', 'yik'], seon: ['seon', 'sun', 'shun', 'seun'], zau: ['zau', 'chau', 'jau', 'tsau'],
    git: ['git', 'kit'], leon: ['leon', 'lun', 'leun'], hoi: ['hoi'], fut: ['fut'], tin: ['tin'], hung: ['hung'],
    jyut: ['jyut', 'yuet', 'yut'], gwong: ['gwong', 'kwong'], can4: ['can', 'chan'],
  };
  for (const [jp, v] of Object.entries(cases)) assert.deepEqual(jyutpingToHkVariants(jp), v, jp);
  assert.ok(jyutpingToHkVariants('ceung').includes('cheung'));
  assert.ok(jyutpingToHkVariants('zoeng').includes('cheung'));
  assert.ok(jyutpingToHkVariants('daai6').includes('tai'));
  assert.deepEqual(jyutpingToHkVariants('ng4'), ['ng']);
  assert.deepEqual(jyutpingToHkVariants(''), []);
});

test('normalizeCantoneseQuery', () => {
  assert.equal(normalizeCantoneseQuery('chàhn'), 'chan');
  assert.equal(normalizeCantoneseQuery('yihk'), 'yik');
  assert.equal(normalizeCantoneseQuery('hói'), 'hoi');
  assert.equal(normalizeCantoneseQuery('tīn'), 'tin');
  assert.equal(normalizeCantoneseQuery('hūng'), 'hung');
  assert.equal(normalizeCantoneseQuery('Can4 Jik6  Seon3'), 'can jik seon');
  assert.equal(normalizeCantoneseQuery('Hèung Góng'), 'heung gong');
});

test('hangulToRoman', () => {
  assert.deepEqual(hangulToRoman('방탄소년단'),
    { syllables: ['bang', 'tan', 'so', 'nyeon', 'dan'], roman: 'bangtansonyeondan', initials: 'btsnd', choseong: 'ㅂㅌㅅㄴㄷ' });
  assert.deepEqual(hangulToRoman('문근호'),
    { syllables: ['mun', 'geun', 'ho'], roman: 'mungeunho', initials: 'mgh', choseong: 'ㅁㄱㅎ' });
  const r = hangulToRoman('아이유 IU');
  assert.deepEqual(r.syllables, ['a', 'i', 'yu']);
  assert.equal(r.roman, 'aiyu IU');
  assert.equal(r.choseong, 'ㅇㅇㅇ');
});

test('damerauDistance', () => {
  assert.equal(damerauDistance('drum', 'drum'), 0);
  assert.equal(damerauDistance('drum', 'durm'), 1); // transposition
  assert.equal(damerauDistance('drum', 'drums'), 1);
  assert.equal(damerauDistance('kitten', 'sitting'), 3); // capped at maxDist + 1
  assert.equal(damerauDistance('kitten', 'sitting', 5), 3);
  assert.equal(damerauDistance('a', 'abcdef'), 3); // length gap early exit
  assert.equal(damerauDistance('', 'ab'), 2);
  assert.equal(damerauDistance('ca', 'abc', 3), 3); // OSA, not unrestricted DL
  assert.equal(damerauDistance('방탄', '방탄소'), 1);
});
