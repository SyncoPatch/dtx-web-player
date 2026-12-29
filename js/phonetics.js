// Phonetic folding helpers for multilingual library/catalog search.
// Pure functions, zero dependencies. Large reading tables (kanji/hanzi → readings,
// Traditional → Simplified) live in js/data/ and are passed in by callers.

// ---------------------------------------------------------------------------
// Generic text folding

const toHiragana = (s) => s.replace(/[\u30a1-\u30f6]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0x60));

/** Fold text for matching: NFKC, lowercase, drop Latin diacritics, katakana → hiragana,
 *  optional Traditional → Simplified, punctuation/separators → single spaces. */
export function foldText(s, t2sMap = null) {
  if (s == null) return '';
  let t = String(s).normalize('NFKC').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC');
  t = toHiragana(t);
  if (t2sMap) {
    const get = typeof t2sMap.get === 'function'
      ? (c) => t2sMap.get(c)
      : (c) => (Object.hasOwn(t2sMap, c) ? t2sMap[c] : undefined);
    t = Array.from(t, (c) => get(c) ?? c).join('');
  }
  // Letters (Latin, Kana, CJK, Hangul, Bopomofo, …), digits and combining marks survive.
  return t.replace(/[^\p{L}\p{N}\p{M}]+/gu, ' ').trim();
}

// ---------------------------------------------------------------------------
// Japanese

const KANA = {
  'あ': 'a', 'い': 'i', 'う': 'u', 'え': 'e', 'お': 'o',
  'か': 'ka', 'き': 'ki', 'く': 'ku', 'け': 'ke', 'こ': 'ko',
  'が': 'ga', 'ぎ': 'gi', 'ぐ': 'gu', 'げ': 'ge', 'ご': 'go',
  'さ': 'sa', 'し': 'shi', 'す': 'su', 'せ': 'se', 'そ': 'so',
  'ざ': 'za', 'じ': 'ji', 'ず': 'zu', 'ぜ': 'ze', 'ぞ': 'zo',
  'た': 'ta', 'ち': 'chi', 'つ': 'tsu', 'て': 'te', 'と': 'to',
  'だ': 'da', 'ぢ': 'ji', 'づ': 'zu', 'で': 'de', 'ど': 'do',
  'な': 'na', 'に': 'ni', 'ぬ': 'nu', 'ね': 'ne', 'の': 'no',
  'は': 'ha', 'ひ': 'hi', 'ふ': 'fu', 'へ': 'he', 'ほ': 'ho',
  'ば': 'ba', 'び': 'bi', 'ぶ': 'bu', 'べ': 'be', 'ぼ': 'bo',
  'ぱ': 'pa', 'ぴ': 'pi', 'ぷ': 'pu', 'ぺ': 'pe', 'ぽ': 'po',
  'ま': 'ma', 'み': 'mi', 'む': 'mu', 'め': 'me', 'も': 'mo',
  'や': 'ya', 'ゆ': 'yu', 'よ': 'yo',
  'ら': 'ra', 'り': 'ri', 'る': 'ru', 'れ': 're', 'ろ': 'ro',
  'わ': 'wa', 'ゐ': 'i', 'ゑ': 'e', 'を': 'o', 'ん': 'n', 'ゔ': 'vu',
  'ぁ': 'a', 'ぃ': 'i', 'ぅ': 'u', 'ぇ': 'e', 'ぉ': 'o',
  'ゃ': 'ya', 'ゅ': 'yu', 'ょ': 'yo', 'ゎ': 'wa', 'ゕ': 'ka', 'ゖ': 'ke',
  'ヷ': 'va', 'ヸ': 'vi', 'ヹ': 've', 'ヺ': 'vo',
};

const KANA2 = {
  'しぇ': 'she', 'ちぇ': 'che', 'じぇ': 'je', 'ぢぇ': 'je', 'いぇ': 'ye',
  'ふぁ': 'fa', 'ふぃ': 'fi', 'ふぇ': 'fe', 'ふぉ': 'fo', 'ふゅ': 'fyu',
  'てぃ': 'ti', 'でぃ': 'di', 'とぅ': 'tu', 'どぅ': 'du', 'てゅ': 'tyu', 'でゅ': 'dyu',
  'うぃ': 'wi', 'うぇ': 'we', 'うぉ': 'wo',
  'ゔぁ': 'va', 'ゔぃ': 'vi', 'ゔぇ': 've', 'ゔぉ': 'vo', 'ゔゅ': 'vyu',
  'つぁ': 'tsa', 'つぃ': 'tsi', 'つぇ': 'tse', 'つぉ': 'tso',
  'くぁ': 'kwa', 'ぐぁ': 'gwa',
};
for (const [k, c] of Object.entries({
  'き': 'ky', 'ぎ': 'gy', 'に': 'ny', 'ひ': 'hy', 'み': 'my', 'り': 'ry', 'び': 'by', 'ぴ': 'py',
  'し': 'sh', 'ち': 'ch', 'じ': 'j', 'ぢ': 'j',
})) {
  KANA2[k + 'ゃ'] = c + 'a'; KANA2[k + 'ゅ'] = c + 'u'; KANA2[k + 'ょ'] = c + 'o';
}
const SMALL_VOWEL = { 'ぁ': 'a', 'ぃ': 'i', 'ぅ': 'u', 'ぇ': 'e', 'ぉ': 'o' };

/** Hiragana/Katakana → Hepburn romaji. Non-kana characters pass through unchanged. */
export function kanaToRomaji(str) {
  const s = toHiragana(String(str ?? ''));
  let out = '';
  let sokuon = false;
  for (let i = 0; i < s.length;) {
    const c = s[i];
    if (c === 'っ') { sokuon = true; i++; continue; }
    if (c === 'ー') {
      const m = out.match(/[aeiou]$/);
      if (m) out += m[0];
      i++; continue;
    }
    let r, n = 1;
    const two = s.slice(i, i + 2);
    if (KANA2[two]) { r = KANA2[two]; n = 2; }
    else if (KANA[c] !== undefined) {
      r = KANA[c];
      const sv = SMALL_VOWEL[s[i + 1]];
      const m = sv && r.match(/^([^aeiou]+)[aeiou]$/);
      if (m) { r = m[1] + sv; n = 2; } // generic consonant + small vowel (e.g. ずぃ → zi)
    } else {
      r = c;
    }
    if (sokuon) {
      if (r.startsWith('ch')) out += 't';
      else if (/^[bcdfghjklmpqrstvwxz]/.test(r)) out += r[0];
      sokuon = false;
    }
    out += r;
    i += n;
  }
  return out;
}

/** Collapse Hepburn / Kunrei / Nihon-shiki / wapuro spellings to one comparable key. */
export function foldRomaji(str) {
  let s = String(str ?? '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC');
  s = s.replace(/n'/g, 'n')
    .replace(/c(?=ch)/g, '')            // maccha → macha
    .replace(/shi/g, 'si').replace(/sh(?=[aueo])/g, 'sy')
    .replace(/chi/g, 'ti').replace(/ch(?=[aueo])/g, 'ty').replace(/cy/g, 'ty')
    .replace(/tsu/g, 'tu')
    .replace(/jy/g, 'zy').replace(/ji/g, 'zi').replace(/j(?=[aueo])/g, 'zy')
    .replace(/di/g, 'zi').replace(/du/g, 'zu')
    .replace(/fu/g, 'hu')
    .replace(/wo/g, 'o')
    .replace(/ou/g, 'o').replace(/oh(?![aeiouy])/g, 'o')
    .replace(/ei/g, 'e')
    .replace(/([aeiou])\1+/g, '$1')
    .replace(/m(?=[bpm])/g, 'n')
    .replace(/([bcdfghjklmnpqrstvwxyz])\1+/g, '$1');
  return s;
}

// ---------------------------------------------------------------------------
// Mandarin: Pinyin ⇄ Zhuyin (Bopomofo) ⇄ Wade-Giles

const PY_INITS = ['zh', 'ch', 'sh', 'b', 'p', 'm', 'f', 'd', 't', 'n', 'l', 'g', 'k', 'h', 'j', 'q', 'x', 'r', 'z', 'c', 's'];
const INIT_BPMF = {
  b: 'ㄅ', p: 'ㄆ', m: 'ㄇ', f: 'ㄈ', d: 'ㄉ', t: 'ㄊ', n: 'ㄋ', l: 'ㄌ', g: 'ㄍ', k: 'ㄎ', h: 'ㄏ',
  j: 'ㄐ', q: 'ㄑ', x: 'ㄒ', zh: 'ㄓ', ch: 'ㄔ', sh: 'ㄕ', r: 'ㄖ', z: 'ㄗ', c: 'ㄘ', s: 'ㄙ',
};
const BPMF_INIT = Object.fromEntries(Object.entries(INIT_BPMF).map(([k, v]) => [v, k]));
const SIBILANT = new Set(['zh', 'ch', 'sh', 'r', 'z', 'c', 's']);
const JQX = new Set(['j', 'q', 'x']);
const GKH = new Set(['g', 'k', 'h']);

// Pinyin final (after an initial, or canonicalised zero-initial form) → Zhuyin rhyme.
const PY_FINAL = {
  a: 'ㄚ', o: 'ㄛ', e: 'ㄜ', ai: 'ㄞ', ei: 'ㄟ', ao: 'ㄠ', ou: 'ㄡ', an: 'ㄢ', en: 'ㄣ', ang: 'ㄤ', eng: 'ㄥ', er: 'ㄦ', ong: 'ㄨㄥ',
  i: 'ㄧ', ia: 'ㄧㄚ', io: 'ㄧㄛ', ie: 'ㄧㄝ', iai: 'ㄧㄞ', iao: 'ㄧㄠ', iu: 'ㄧㄡ', iou: 'ㄧㄡ', ian: 'ㄧㄢ', in: 'ㄧㄣ',
  iang: 'ㄧㄤ', ing: 'ㄧㄥ', iong: 'ㄩㄥ',
  u: 'ㄨ', ua: 'ㄨㄚ', uo: 'ㄨㄛ', uai: 'ㄨㄞ', ui: 'ㄨㄟ', uei: 'ㄨㄟ', uan: 'ㄨㄢ', un: 'ㄨㄣ', uen: 'ㄨㄣ', uang: 'ㄨㄤ', ueng: 'ㄨㄥ',
  v: 'ㄩ', ve: 'ㄩㄝ', van: 'ㄩㄢ', vn: 'ㄩㄣ',
};
// Zhuyin rhyme → Pinyin final (with an initial).
const RHYME_PY = {
  'ㄚ': 'a', 'ㄛ': 'o', 'ㄜ': 'e', 'ㄝ': 'e', 'ㄞ': 'ai', 'ㄟ': 'ei', 'ㄠ': 'ao', 'ㄡ': 'ou', 'ㄢ': 'an', 'ㄣ': 'en',
  'ㄤ': 'ang', 'ㄥ': 'eng', 'ㄦ': 'er',
  'ㄧ': 'i', 'ㄧㄚ': 'ia', 'ㄧㄛ': 'io', 'ㄧㄝ': 'ie', 'ㄧㄞ': 'iai', 'ㄧㄠ': 'iao', 'ㄧㄡ': 'iu', 'ㄧㄢ': 'ian', 'ㄧㄣ': 'in',
  'ㄧㄤ': 'iang', 'ㄧㄥ': 'ing',
  'ㄨ': 'u', 'ㄨㄚ': 'ua', 'ㄨㄛ': 'uo', 'ㄨㄞ': 'uai', 'ㄨㄟ': 'ui', 'ㄨㄢ': 'uan', 'ㄨㄣ': 'un', 'ㄨㄤ': 'uang', 'ㄨㄥ': 'ong',
  'ㄩ': 'v', 'ㄩㄝ': 've', 'ㄩㄢ': 'van', 'ㄩㄣ': 'vn', 'ㄩㄥ': 'iong',
};
// Zhuyin rhyme → Pinyin syllable when there is no initial (y-/w- spelling).
const RHYME_ZERO = {
  'ㄧ': 'yi', 'ㄧㄚ': 'ya', 'ㄧㄛ': 'yo', 'ㄧㄝ': 'ye', 'ㄧㄞ': 'yai', 'ㄧㄠ': 'yao', 'ㄧㄡ': 'you', 'ㄧㄢ': 'yan', 'ㄧㄣ': 'yin',
  'ㄧㄤ': 'yang', 'ㄧㄥ': 'ying',
  'ㄨ': 'wu', 'ㄨㄚ': 'wa', 'ㄨㄛ': 'wo', 'ㄨㄞ': 'wai', 'ㄨㄟ': 'wei', 'ㄨㄢ': 'wan', 'ㄨㄣ': 'wen', 'ㄨㄤ': 'wang', 'ㄨㄥ': 'weng',
  'ㄩ': 'yu', 'ㄩㄝ': 'yue', 'ㄩㄢ': 'yuan', 'ㄩㄣ': 'yun', 'ㄩㄥ': 'yong',
};

/** Lowercase, ü/u: → v, drop tone marks and trailing tone digit. */
export function normalizePinyinSyllable(s) {
  return String(s ?? '').normalize('NFC').toLowerCase()
    .replace(/u:/g, 'v').replace(/[ǖǘǚǜü]/g, 'v')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[1-5]$/, '')
    .replace(/[^a-z]/g, '');
}

function splitPinyin(s) {
  for (const i of PY_INITS) if (s.startsWith(i)) return [i, s.slice(i.length)];
  return ['', s];
}

/** Pinyin syllable → { full, initial } Zhuyin, or null if not a Mandarin syllable. */
export function pinyinToBopomofo(syllable) {
  const s = normalizePinyinSyllable(syllable);
  if (!s) return null;
  let [ini, fin] = splitPinyin(s);
  let full;
  if (!ini) {
    let f = fin;
    if (f[0] === 'y') f = f.startsWith('yu') ? 'v' + f.slice(2) : f.startsWith('yi') ? 'i' + f.slice(2) : 'i' + f.slice(1);
    else if (f[0] === 'w') f = f.startsWith('wu') ? 'u' + f.slice(2) : 'u' + f.slice(1);
    else if (!/^(a|o|e|ai|ei|ao|ou|an|en|ang|eng|er)$/.test(f)) return null;
    full = PY_FINAL[f];
  } else if (SIBILANT.has(ini) && fin === 'i') {
    full = INIT_BPMF[ini];
  } else {
    if (!fin || fin === 'er') return null;
    if (JQX.has(ini)) {
      if (fin[0] === 'u') fin = 'v' + fin.slice(1);
      if (!/^[iv]/.test(fin)) return null;
    } else if ((SIBILANT.has(ini) || GKH.has(ini) || ini === 'f') && /^[iv]/.test(fin)) {
      return null;
    } else if (fin[0] === 'v' && ini !== 'n' && ini !== 'l') {
      return null; // ü only follows n/l/j/q/x
    }
    if ((ini === 'n' || ini === 'l') && fin === 'ue') fin = 've';
    const r = PY_FINAL[fin];
    if (r == null) return null;
    full = INIT_BPMF[ini] + r;
  }
  return full ? { full, initial: full[0] } : null;
}

const isBpmfInitial = (c) => c >= '\u3105' && c <= '\u3119';

function bpmfSyllable(ini, rhyme) {
  if (!ini) return RHYME_ZERO[rhyme] ?? RHYME_PY[rhyme];
  const p = BPMF_INIT[ini];
  if (!rhyme) return SIBILANT.has(p) ? p + 'i' : p; // bare non-sibilant initial: keep as prefix
  let r = RHYME_PY[rhyme];
  if (JQX.has(p) && r[0] === 'v') r = 'u' + r.slice(1);
  return p + r;
}

/** Zhuyin string → { pinyin: space-separated syllables, initialsOnly: consonant-only query or '' }.
 *  A consonant-only string made purely of ㄓㄔㄕㄖㄗㄘㄙ is also a valid syllable run (zhi, chi, …),
 *  so it gets both fields; any other consonant-only string has pinyin ''. */
export function bopomofoToPinyin(str) {
  const s = String(str ?? '').replace(/[ˊˇˋ˙ˉ]/g, ' ');
  const compact = s.replace(/\s+/g, '');
  const chars = Array.from(compact);
  const initialsOnly = chars.length && chars.every(isBpmfInitial) ? compact : '';
  if (initialsOnly && !chars.every((c) => SIBILANT.has(BPMF_INIT[c]))) return { pinyin: '', initialsOnly };
  const out = [];
  // Tone marks, spaces and any non-Zhuyin character act as syllable boundaries.
  for (const chunk of s.split(/[^\u3105-\u3129]+/)) {
    let i = 0;
    while (i < chunk.length) {
      const start = i;
      let ini = '';
      if (isBpmfInitial(chunk[i])) ini = chunk[i++];
      let rhyme = '';
      const two = chunk.slice(i, i + 2);
      if (two.length === 2 && RHYME_PY[two] !== undefined) { rhyme = two; i += 2; }
      else if (i < chunk.length && RHYME_PY[chunk[i]] !== undefined) { rhyme = chunk[i]; i += 1; }
      if (i === start) { i++; continue; }
      out.push(bpmfSyllable(ini, rhyme));
    }
  }
  return { pinyin: out.join(' '), initialsOnly };
}

const INIT_WG = {
  b: 'p', p: 'p', m: 'm', f: 'f', d: 't', t: 't', n: 'n', l: 'l', g: 'k', k: 'k', h: 'h',
  j: 'ch', q: 'ch', x: 'hs', zh: 'ch', ch: 'ch', sh: 'sh', r: 'j', z: 'ts', c: 'ts', s: 's',
};
const FINAL_WG = {
  a: 'a', o: 'o', e: 'e', ai: 'ai', ei: 'ei', ao: 'ao', ou: 'ou', an: 'an', en: 'en', ang: 'ang', eng: 'eng', ong: 'ung',
  i: 'i', ia: 'ia', io: 'io', ie: 'ieh', iai: 'iai', iao: 'iao', iu: 'iu', ian: 'ien', in: 'in', iang: 'iang', ing: 'ing', iong: 'iung',
  u: 'u', ua: 'ua', uo: 'uo', uai: 'uai', ui: 'ui', uan: 'uan', un: 'un', uang: 'uang',
  v: 'u', ve: 'ueh', ue: 'ueh', van: 'uan', vn: 'un',
};
const ZERO_WG = {
  yi: 'i', ya: 'ya', yo: 'yo', ye: 'yeh', yai: 'yai', yao: 'yao', you: 'yu', yan: 'yen', yin: 'yin', yang: 'yang', ying: 'ying',
  yong: 'yung', yu: 'yu', yue: 'yueh', yuan: 'yuan', yun: 'yun',
  wu: 'wu', wa: 'wa', wo: 'wo', wai: 'wai', wei: 'wei', wan: 'wan', wen: 'wen', wang: 'wang', weng: 'weng',
  a: 'a', o: 'o', e: 'e', ai: 'ai', ei: 'ei', ao: 'ao', ou: 'ou', an: 'an', en: 'en', ang: 'ang', eng: 'eng', er: 'erh',
};
const WG_APICAL = { zh: 'chih', ch: 'chih', sh: 'shih', r: 'jih', z: 'tzu', c: 'tzu', s: 'ssu' };

/** Pinyin syllable → apostrophe/diacritic-free Wade-Giles, or null if invalid. */
export function pinyinToWadeGiles(syllable) {
  if (!pinyinToBopomofo(syllable)) return null;
  const s = normalizePinyinSyllable(syllable);
  let [ini, fin] = splitPinyin(s);
  if (!ini) return ZERO_WG[fin] ?? null;
  if (SIBILANT.has(ini) && fin === 'i') return WG_APICAL[ini];
  if (JQX.has(ini) && fin[0] === 'u') fin = 'v' + fin.slice(1);
  let f = FINAL_WG[fin];
  if (f == null) return null;
  if (fin === 'e' && GKH.has(ini)) f = 'o';                                   // ge → ko, he → ho
  else if (fin === 'uo' && !GKH.has(ini) && ini !== 'sh') f = 'o';           // duo → to, zhuo → cho
  else if (fin === 'ui' && (ini === 'g' || ini === 'k')) f = 'uei';          // gui → kuei
  return INIT_WG[ini] + f;
}

/** Normalise a typed Wade-Giles query: drop apostrophes/hyphens, ü → u, other diacritics off. */
export function normalizeWadeGilesQuery(s) {
  return String(s ?? '').toLowerCase()
    .replace(/['’`\-]/g, '')
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC');
}

// ---------------------------------------------------------------------------
// Cantonese: Jyutping → Yale / Hong Kong Government romanisation

const JP_INITS = ['gw', 'kw', 'ng', 'b', 'p', 'm', 'f', 'd', 't', 'n', 'l', 'g', 'k', 'h', 'z', 'c', 's', 'j', 'w'];
const JP_FINAL_ALIAS = { eung: 'oeng', euk: 'oek' };
// First entry = primary spelling (paired with every initial variant); the rest only with the first initial.
const JP_INIT_ALT = {
  b: ['b', 'p'], d: ['d', 't'], g: ['g', 'k'], gw: ['gw', 'kw'],
  z: ['ch', 'j', 'ts'], c: ['ch'], s: ['s', 'sh'], j: ['y'],
};
const JP_FINAL_ALT = {
  aa: ['a', 'aa'], aai: ['ai', 'aai'], aau: ['au', 'aau'], aam: ['am', 'aam'], aan: ['an', 'aan'], aang: ['ang', 'aang'],
  aap: ['ap', 'aap'], aat: ['at', 'aat'], aak: ['ak', 'aak'],
  a: ['a'], ai: ['ai'], au: ['au'], am: ['am'], an: ['an'], ang: ['ang'], ap: ['ap'], at: ['at'], ak: ['ak'],
  e: ['e'], ei: ['ei'], eng: ['eng'], ek: ['ek'],
  i: ['i'], iu: ['iu'], im: ['im'], in: ['in'], ing: ['ing'], ip: ['ip'], it: ['it'], ik: ['ik'],
  o: ['o', 'oh'], oi: ['oi'], ou: ['o', 'ou'], on: ['on'], ong: ['ong'], ot: ['ot'], ok: ['ok'],
  u: ['u'], ui: ['ui'], un: ['un'], ut: ['ut'], ung: ['ung'], uk: ['uk'],
  oe: ['oe', 'eu'], oeng: ['eung'], oek: ['euk'], eoi: ['ui', 'eui'], eon: ['un', 'eun'], eot: ['ut', 'eut'],
  yu: ['u', 'yu'], yun: ['un', 'yun'], yut: ['uet', 'yut'],
};
// j + yu… : the glide merges into Yale/HK "y".
const JP_J_YU = { yu: ['u'], yun: ['uen', 'un'], yut: ['uet', 'ut'] };

/** Jyutping syllable → [canonical Jyutping, …common Yale / HK spellings]. */
export function jyutpingToHkVariants(syllable) {
  const s = String(syllable ?? '').toLowerCase().replace(/[1-6]/g, '').replace(/[^a-z]/g, '');
  if (!s) return [];
  const ini = JP_INITS.find((i) => s.startsWith(i) && s.length > i.length) ?? '';
  let fin = s.slice(ini.length);
  fin = JP_FINAL_ALIAS[fin] ?? fin;
  const canon = ini + fin;
  let inits, fins;
  if (ini === 'j' && JP_J_YU[fin]) { inits = ['y']; fins = JP_J_YU[fin]; }
  else { inits = JP_INIT_ALT[ini] ?? [ini]; fins = JP_FINAL_ALT[fin]; }
  if (!fins) return [canon];
  const out = [canon];
  fins.forEach((f, fi) => {
    for (const i of fi === 0 ? inits : inits.slice(0, 1)) if (!out.includes(i + f)) out.push(i + f);
  });
  return out;
}

/** Strip Jyutping tone digits, Yale tone diacritics and the Yale low-tone "h". */
export function normalizeCantoneseQuery(str) {
  return String(str ?? '').toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '').normalize('NFC')
    .replace(/[1-6]/g, '')
    .replace(/([aeiou])h(ng|[mnptk])?(?![a-z])/g, '$1$2')
    .replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// Korean: Hangul syllable decomposition → Revised Romanization

const KO_INIT_R = ['g', 'kk', 'n', 'd', 'tt', 'r', 'm', 'b', 'pp', 's', 'ss', '', 'j', 'jj', 'ch', 'k', 't', 'p', 'h'];
const KO_INIT_J = 'ㄱㄲㄴㄷㄸㄹㅁㅂㅃㅅㅆㅇㅈㅉㅊㅋㅌㅍㅎ';
const KO_VOWEL_R = ['a', 'ae', 'ya', 'yae', 'eo', 'e', 'yeo', 'ye', 'o', 'wa', 'wae', 'oe', 'yo', 'u', 'wo', 'we', 'wi', 'yu', 'eu', 'ui', 'i'];
const KO_FINAL_R = ['', 'k', 'k', 'k', 'n', 'n', 'n', 't', 'l', 'k', 'm', 'l', 'l', 'l', 'p', 'l', 'm', 'p', 'p', 't', 't', 'ng', 't', 't', 'k', 't', 'p', 't'];

/** Hangul → { syllables, roman, initials, choseong }. Non-Hangul characters pass through in `roman`. */
export function hangulToRoman(str) {
  const syllables = [];
  let roman = '', initials = '', choseong = '';
  for (const ch of String(str ?? '')) {
    const code = ch.codePointAt(0) - 0xac00;
    if (code < 0 || code > 0xd7a3 - 0xac00) { roman += ch; continue; }
    const ini = Math.floor(code / 588), vow = Math.floor((code % 588) / 28), fin = code % 28;
    const syl = KO_INIT_R[ini] + KO_VOWEL_R[vow] + KO_FINAL_R[fin];
    syllables.push(syl);
    roman += syl;
    initials += syl[0];
    choseong += KO_INIT_J[ini];
  }
  return { syllables, roman, initials, choseong };
}

// ---------------------------------------------------------------------------
// Fuzzy matching

/** Bounded Damerau-Levenshtein (optimal string alignment). Returns maxDist + 1 once exceeded. */
export function damerauDistance(a, b, maxDist = 2) {
  const s = Array.from(String(a ?? '')), t = Array.from(String(b ?? ''));
  const n = s.length, m = t.length;
  const cap = maxDist + 1;
  if (Math.abs(n - m) > maxDist) return cap;
  if (!n || !m) return Math.min(Math.max(n, m), cap);
  let prev2 = null;
  let prev = Array.from({ length: m + 1 }, (_, j) => j);
  for (let i = 1; i <= n; i++) {
    const cur = new Array(m + 1);
    cur[0] = i;
    let rowMin = cur[0];
    for (let j = 1; j <= m; j++) {
      const cost = s[i - 1] === t[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (i > 1 && j > 1 && s[i - 1] === t[j - 2] && s[i - 2] === t[j - 1]) v = Math.min(v, prev2[j - 2] + 1);
      cur[j] = v;
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > maxDist) return cap;
    prev2 = prev; prev = cur;
  }
  return Math.min(prev[m], cap);
}
