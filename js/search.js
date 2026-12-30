// Multilingual fuzzy search over catalog entries and library songs.
// Pure (no DOM, no IndexedDB), so it runs under `node --test`.
//
// Data (all optional, loaded lazily by callers and handed in via setters):
//   aliases     js/data/aliases.json       { artists: [{ canonical, aliases }], songs: [{ title, aliases }] }
//   cjkReadings js/data/cjk-readings.json  { t2s, py, jy, jp } (py: 'v' = ü, '|' separates alternates)
//   searchIndex catalog/search-index.json  { artists: { <foldedArtist>: { al, rm, py, jy } },
//                                            songs: { <uid>: { ab, ar, gn, al, rm, py, jy } } }
//
// Each entry compiles once (WeakMap cache) into:
//   hay    '\x01'-separated folded strings (title / aliases / readings / album / meta …), each with a
//          bucket weight, a kind (raw / alias / phonetic) and a human-readable label for match hints
//   rhay   the same idea for foldRomaji()-collapsed romaji, scanned only with the romaji query variant
//   ihay   initials / acronyms from every writing system (latin, romaji, pinyin, Wade-Giles,
//          Jyutping + HK, Bopomofo, Korean romanisation, Choseong)
//   tok/tm ASCII tokens + 26-bit letter masks for bounded Damerau-Levenshtein fuzzy matching

import {
  foldText, kanaToRomaji, foldRomaji, normalizePinyinSyllable, pinyinToBopomofo, bopomofoToPinyin,
  pinyinToWadeGiles, normalizeWadeGilesQuery, jyutpingToHkVariants, normalizeCantoneseQuery,
  hangulToRoman, damerauDistance,
} from './phonetics.js';

export {
  foldText, kanaToRomaji, foldRomaji, normalizePinyinSyllable, pinyinToBopomofo, bopomofoToPinyin,
  pinyinToWadeGiles, normalizeWadeGilesQuery, jyutpingToHkVariants, normalizeCantoneseQuery,
  hangulToRoman, damerauDistance,
};

export const BUCKET_WEIGHTS = Object.freeze({ primary: 1.3, artist: 1.2, album: 1.0, meta: 0.8 });

// String kinds: index into each tier's score triple.
const RAW = 0, ALIAS = 1, PHON = 2;
// Match classes found while scanning a hay: 5 exact field, 4 exact token, 3 field prefix, 2 token prefix, 1 substring.
const TIERS = [
  null,
  [76, 72, 70],   // substring
  [86, 85, 82],   // token prefix
  [90, 88, 84],   // field prefix
  [97, 95, 94],   // exact token
  [100, 98, 96],  // exact field
];
const INIT_EXACT = 68, INIT_PREFIX = 56;
const FUZZY = [null, [52, 50, 48], [44, 42, 40]];
const PHRASE_BONUS = 5;
const MAX_SCORE = 100 * BUCKET_WEIGHTS.primary;

const SEP = '\u0001';
const APOS = /['’`]/g;
const TONE_MARKS = /[ˊˇˋ˙ˉ]/g;
const RE_KANA = /[぀-ヿ]/;
const RE_KANA_CH = /[぀-ゟー]/;
const RE_HAN = /\p{Script=Han}/u;
const RE_HAN_CH = /[\p{Script=Han}々]/u;
const RE_HANGUL = /[가-힣]/;
const RE_HANGUL_RUNS = /[가-힣]+/g;
const RE_BPMF = /[ㄅ-ㄯ]/;
const RE_ASCII_WORD = /^[a-z0-9]+$/;
const RE_HAS_LETTER = /[a-z]/;
const ARTICLES = new Set(['a', 'an', 'the']);

const str = (v) => (v == null ? '' : String(v).trim());
const uniq = (a) => [...new Set(a)];

export function letterMask(s) {
  let m = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i) - 97;
    if (c >= 0 && c < 26) m |= 1 << c;
  }
  return m;
}

export function popcount(x) {
  x -= (x >>> 1) & 0x55555555;
  x = (x & 0x33333333) + ((x >>> 2) & 0x33333333);
  return (((x + (x >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

function cartesian(choices, cap) {
  let out = [[]];
  for (const ch of choices) {
    const next = [];
    for (const p of out) for (const c of ch) { if (next.length < cap) next.push([...p, c]); }
    out = next;
  }
  return out;
}

/** si.rm / si.py / si.jy → array of word/syllable sequences. Accepts a string, a flat array
 *  (one sequence, or one sequence per element when elements contain spaces) or nested arrays. */
function seqsOf(x) {
  if (!x) return [];
  const words = (s) => String(s).trim().split(/\s+/).filter(Boolean);
  if (typeof x === 'string') return [words(x)];
  if (!Array.isArray(x)) return [];
  if (x.some(Array.isArray)) return x.map((e) => (Array.isArray(e) ? e.flatMap(words) : words(e))).filter((s) => s.length);
  if (x.some((s) => /\s/.test(String(s).trim()))) return x.map(words).filter((s) => s.length);
  const flat = x.flatMap(words);
  return flat.length ? [flat] : [];
}

// Syllable conversions are pure and highly repetitive: memoise across engines.
const pyMemo = new Map();
function pyInfo(s) {
  let r = pyMemo.get(s);
  if (!r) {
    const b = pinyinToBopomofo(s);
    r = { s, u: s.includes('v') ? s.replace(/v/g, 'u') : s, wg: pinyinToWadeGiles(s) ?? s, bp: b?.full ?? null, bi: b?.initial ?? null };
    pyMemo.set(s, r);
  }
  return r;
}
const jyMemo = new Map();
function jyVariants(s) {
  let r = jyMemo.get(s);
  if (!r) { r = jyutpingToHkVariants(s); if (!r.length) r = [s]; jyMemo.set(s, r); }
  return r;
}

function findIdx(offs, pos) {
  let lo = 0, hi = offs.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (offs[mid] <= pos) lo = mid; else hi = mid - 1;
  }
  return lo;
}

// ---------------------------------------------------------------------------
// Entry builder

class Builder {
  constructor() {
    this.strs = new Map();   // folded string → { w, k, label }
    this.rstrs = new Map();  // foldRomaji string → { w, k, label }
    this.inits = new Map();  // initials → { weight, origin, label }
    this.readings = { rm: [], py: [], jy: [], ko: [] };
  }

  static put(map, s, w, k, label) {
    if (!s) return;
    const prev = map.get(s);
    if (!prev || TIERS[5][k] * w > TIERS[5][prev.k] * prev.w) map.set(s, { w, k, label });
  }

  str(s, w, k, label) { Builder.put(this.strs, s, w, k, label); }
  rstr(s, w, k, label) { Builder.put(this.rstrs, s, w, k, label); }

  init(key, w, origin, label) {
    if (!key || key.length < 2) return;
    const prev = this.inits.get(key);
    if (!prev || w > prev.weight) this.inits.set(key, { weight: w, origin, label });
  }

  static pack(map) {
    const n = map.size;
    const offs = new Int32Array(n), sw = new Float32Array(n), sk = new Uint8Array(n), labels = new Array(n);
    const parts = [];
    let pos = 1, i = 0;
    for (const [s, v] of map) {
      offs[i] = pos; sw[i] = v.w; sk[i] = v.k; labels[i] = v.label;
      parts.push(s);
      pos += s.length + 1;
      i++;
    }
    const hay = n ? SEP + parts.join(SEP) + SEP : '';
    return { hay, offs, sw, sk, labels, mask: letterMask(hay) };
  }

  finish() {
    const main = Builder.pack(this.strs);
    const rom = Builder.pack(this.rstrs);
    const ini = Builder.pack(new Map([...this.inits].map(([k, v]) => [k, { w: v.weight, k: RAW, label: v.label }])));

    // Flat de-duplicated ASCII tokens (best weight wins) + letter masks for the fuzzy pass.
    const toks = new Map();
    for (const [s, v] of this.strs) {
      for (const t of s.split(' ')) {
        if (t.length < 2 || !RE_ASCII_WORD.test(t) || !RE_HAS_LETTER.test(t)) continue;
        const prev = toks.get(t);
        if (!prev || FUZZY[1][v.k] * v.w > FUZZY[1][prev.k] * prev.w) toks.set(t, v);
      }
    }
    const tokens = [...toks.keys()];
    const n = tokens.length;
    const tm = new Uint32Array(n), tw = new Float32Array(n), tk = new Uint8Array(n), tl = new Array(n);
    tokens.forEach((t, i) => { const v = toks.get(t); tm[i] = letterMask(t); tw[i] = v.w; tk[i] = v.k; tl[i] = v.label; });

    return {
      hay: main.hay, offs: main.offs, sw: main.sw, sk: main.sk, labels: main.labels,
      rhay: rom.hay, roffs: rom.offs, rsw: rom.sw, rsk: rom.sk, rlabels: rom.labels, rmask: rom.mask,
      ihay: ini.hay, ioffs: ini.offs, isw: ini.sw, ilabels: ini.labels,
      mask: main.mask | ini.mask,
      initials: this.inits,
      tokens, tm, tw, tk, tl,
      readings: this.readings,
      visible: '',
    };
  }
}

// ---------------------------------------------------------------------------
// Engine

export function createSearchEngine({ aliases = null, cjkReadings = null, searchIndex = null } = {}) {
  let t2s = null, pyTable = null, jyTable = null, jpTable = null;
  let aliasArtists = null, aliasSongs = null;    // key → array of name groups
  let siArtists = null, siSongs = null;
  let caches = { catalog: new WeakMap(), library: new WeakMap() };
  const resetCache = () => { caches = { catalog: new WeakMap(), library: new WeakMap() }; };

  const fold = (s) => foldText(String(s ?? '').replace(APOS, ''), t2s);
  const keyOf = (s) => fold(s).replace(/ /g, '');
  const reading = (table, ch) => {
    if (!table) return undefined;
    let r = table.get(ch);
    if (r == null && t2s) { const s = t2s.get(ch); if (s) r = table.get(s); }
    return r;
  };

  // ---- dictionaries ----

  function buildAliasMap(groups, nameKey) {
    const map = new Map();
    for (const g of groups || []) {
      const names = uniq([g?.[nameKey], ...(g?.aliases || [])].map(str).filter(Boolean));
      for (const n of names) {
        const k = keyOf(n);
        if (!k) continue;
        const list = map.get(k);
        if (list) { if (!list.includes(names)) list.push(names); } else map.set(k, [names]);
      }
    }
    return map;
  }

  function setAliases(data) {
    aliases = data || null;
    aliasArtists = buildAliasMap(aliases?.artists, 'canonical');
    aliasSongs = buildAliasMap(aliases?.songs, 'title');
    resetCache();
  }

  function setCjkReadings(data) {
    cjkReadings = data || null;
    const toMap = (o) => (o ? new Map(Object.entries(o)) : null);
    t2s = toMap(cjkReadings?.t2s);
    pyTable = toMap(cjkReadings?.py);
    jyTable = toMap(cjkReadings?.jy);
    jpTable = toMap(cjkReadings?.jp);
    // Folding depends on t2s, so alias keys must be rebuilt.
    aliasArtists = buildAliasMap(aliases?.artists, 'canonical');
    aliasSongs = buildAliasMap(aliases?.songs, 'title');
    if (searchIndex) indexSearch(searchIndex);
    resetCache();
  }

  function indexSearch(data) {
    siArtists = new Map();
    for (const [k, v] of Object.entries(data?.artists || {})) { const kk = keyOf(k); if (kk && v) siArtists.set(kk, v); }
    siSongs = new Map(Object.entries(data?.songs || {}));
  }

  // search-index.json keys community.json songs by bare id ('furukon:1AbC'); catalog entry
  // uids carry the source prefix ('community:furukon:1AbC').
  const siLookup = (uid) => siSongs.get(uid) ?? siSongs.get(uid.replace(/^community:/, '')) ?? null;

  function setSearchIndex(data) {
    searchIndex = data || null;
    if (searchIndex) indexSearch(searchIndex); else { siArtists = null; siSongs = null; }
    resetCache();
  }

  const expandAliases = (map, name) => {
    const k = keyOf(name);
    const groups = k && map?.get(k);
    if (!groups) return [];
    return uniq(groups.flat()).filter((n) => keyOf(n) !== k);
  };

  // ---- phonetic generators ----

  function japaneseWords(nf) {
    const out = [];
    for (const chunk of foldText(nf).split(' ')) {
      let cur = '', type = null;
      const flush = () => {
        if (!cur) return;
        if (type === 'kana') out.push(kanaToRomaji(cur));
        else if (type === 'han') {
          let kana = '', prev = '';
          for (const ch of cur) {
            const c = ch === '々' ? prev : ch;
            const r = reading(jpTable, c);
            if (r) kana += String(r).split('|')[0];
            prev = c;
          }
          if (kana) out.push(kanaToRomaji(kana));
        } else out.push(cur);
        cur = '';
      };
      for (const ch of chunk) {
        const t = RE_KANA_CH.test(ch) ? 'kana' : RE_HAN_CH.test(ch) ? 'han' : 'other';
        if (t !== type) { flush(); type = t; }
        cur += ch;
      }
      flush();
    }
    return out.filter((w) => RE_ASCII_WORD.test(w));
  }

  function hanPositions(nf, table, normalize) {
    const out = [];
    if (!table) return out;
    for (const ch of nf) {
      if (!RE_HAN.test(ch)) continue;
      const r = reading(table, ch);
      if (r == null) continue;
      const choices = uniq(String(r).split('|').map(normalize).filter(Boolean));
      if (choices.length) out.push(choices);
    }
    return out;
  }

  const labeler = (prefix) => (s) => (prefix ? `${prefix}: ${s}` : s);

  function addRomaji(b, words, w, lab) {
    words = words.map((x) => fold(x).replace(/ /g, '')).filter((x) => RE_ASCII_WORD.test(x));
    if (!words.length) return;
    const spaced = words.join(' '), L = lab(spaced);
    b.readings.rm.push(words);
    b.str(spaced, w, PHON, L);
    b.str(words.join(''), w, PHON, L);
    const fr = words.map(foldRomaji);
    b.rstr(fr.join(' '), w, PHON, L);
    b.rstr(fr.join(''), w, PHON, L);
    if (words.length > 1) b.init(words.map((x) => x[0]).join(''), w, 'romaji', L);
  }

  function addPinyin(b, positions, w, lab) {
    positions = positions.filter((p) => p.length);
    if (!positions.length) return;
    const seqs = cartesian(positions, 4);
    b.readings.py.push(seqs[0]);
    for (const seq of seqs) {
      const info = seq.map(pyInfo);
      const L = lab(seq.join(' '));
      for (const forms of [seq, info.map((i) => i.u), info.map((i) => i.wg)]) {
        b.str(forms.join(' '), w, PHON, L);
        b.str(forms.join(''), w, PHON, L);
      }
      const hasBp = info.every((i) => i.bp);
      if (hasBp) {
        b.str(info.map((i) => i.bp).join(' '), w, PHON, L);
        b.str(info.map((i) => i.bp).join(''), w, PHON, L);
      }
      if (seq.length > 1) {
        b.init(seq.map((s) => s[0]).join(''), w, 'pinyin', L);
        b.init(info.map((i) => i.wg[0]).join(''), w, 'wade-giles', L);
        if (hasBp) b.init(info.map((i) => i.bi).join(''), w, 'bopomofo', L);
      }
    }
    // Alternate readings beyond the capped sequences still count as tokens.
    const alts = positions.flatMap((p) => p.slice(1));
    if (alts.length) b.str(uniq(alts.flatMap((s) => [s, pyInfo(s).u, pyInfo(s).wg])).join(' '), w, PHON, lab(seqs[0].join(' ')));
  }

  function addJyutping(b, positions, w, lab) {
    positions = positions.filter((p) => p.length);
    if (!positions.length) return;
    const vars = positions.map((ch) => uniq(ch.flatMap(jyVariants)));
    const canon = positions.map((ch) => jyVariants(ch[0])[0]);
    const hk = positions.map((ch) => { const v = jyVariants(ch[0]); return v[1] ?? v[0]; });
    const L = lab(canon.join(' '));
    b.readings.jy.push(canon);
    for (const seq of [canon, hk]) {
      b.str(seq.join(' '), w, PHON, L);
      b.str(seq.join(''), w, PHON, L);
    }
    const extra = uniq(vars.flat()).filter((v) => !canon.includes(v) && !hk.includes(v));
    if (extra.length) b.str(extra.join(' '), w, PHON, L);
    if (positions.length > 1) {
      for (const seq of cartesian(vars.map((v) => uniq(v.map((x) => x[0]))), 8)) b.init(seq.join(''), w, 'jyutping', L);
    }
  }

  function addKorean(b, nf, w, lab) {
    const runs = nf.match(RE_HANGUL_RUNS);
    if (!runs) return;
    const parts = runs.map(hangulToRoman);
    const syl = parts.flatMap((p) => p.syllables);
    const words = parts.map((p) => p.roman);
    const L = lab(syl.join(' '));
    b.readings.ko.push(syl);
    b.str(words.join(' '), w, PHON, L);
    b.str(words.join(''), w, PHON, L);
    b.str(syl.join(' '), w, PHON, L);
    if (syl.length > 1) {
      b.init(parts.map((p) => p.initials).join(''), w, 'korean', L);
      b.init(fold(parts.map((p) => p.choseong).join('')), w, 'choseong', L);
    }
  }

  /** Add one visible/curated string: folded text, latin initials, romaji fold, runtime readings. */
  function addText(b, raw, w, kind, label, prefix, phon) {
    const s = str(raw);
    const f = fold(s);
    if (!f) return;
    b.str(f, w, kind, label);
    if (!phon) return;
    const words = f.split(' ');
    if (words.length > 1 && words.every((x) => RE_ASCII_WORD.test(x))) {
      b.init(words.map((x) => x[0]).join(''), w, 'latin', label);
      if (ARTICLES.has(words[0]) && words.length > 2) b.init(words.slice(1).map((x) => x[0]).join(''), w, 'latin', label);
    }
    if (RE_HAS_LETTER.test(f)) b.rstr(foldRomaji(f), w, kind, label);
    const nf = s.normalize('NFKC');
    const lab = labeler(prefix);
    if (RE_KANA.test(nf)) addRomaji(b, japaneseWords(nf), w, lab);
    if (RE_HAN.test(nf)) {
      addPinyin(b, hanPositions(nf, pyTable, normalizePinyinSyllable), w, lab);
      addJyutping(b, hanPositions(nf, jyTable, (x) => x.trim().toLowerCase().replace(/[^a-z]/g, '')), w, lab);
    }
    if (RE_HANGUL.test(nf)) addKorean(b, nf, w, lab);
  }

  function addEnriched(b, rec, w, lab) {
    if (!rec) return;
    for (const seq of seqsOf(rec.rm)) addRomaji(b, seq, w, lab);
    for (const seq of seqsOf(rec.py)) {
      addPinyin(b, seq.map((s) => uniq(String(s).split('|').map(normalizePinyinSyllable).filter(Boolean))), w, lab);
    }
    for (const seq of seqsOf(rec.jy)) {
      addJyutping(b, seq.map((s) => uniq(String(s).toLowerCase().split('|').map((x) => x.replace(/[^a-z]/g, '')).filter(Boolean))), w, lab);
    }
  }

  // ---- compile ----

  function compileEntry(item, kind = 'catalog') {
    if (!item || typeof item !== 'object') return null;
    const cache = caches[kind === 'library' ? 'library' : 'catalog'];
    const hit = cache.get(item);
    if (hit) return hit;

    const W = BUCKET_WEIGHTS;
    const b = new Builder();
    const si = kind !== 'library' && siSongs && item.uid != null ? siLookup(String(item.uid)) : null;

    const title = str(item.title);
    const visArtist = str(item.artist);
    const artist = visArtist || str(si?.ar);
    const album = str(item.album) || str(si?.ab);
    const genre = str(item.genre) || str(si?.gn);

    // primary: title + song aliases / i18n + title readings
    addText(b, title, W.primary, RAW, title, '', true);
    const songAliases = uniq([...(Array.isArray(si?.al) ? si.al : []), ...expandAliases(aliasSongs, title)].map(str).filter(Boolean));
    for (const a of songAliases) addText(b, a, W.primary, ALIAS, a, '', true);
    addEnriched(b, si, W.primary, labeler(''));

    // artist: artist + artist aliases + artist readings
    if (artist) {
      const ap = visArtist ? '' : 'artist';
      addText(b, artist, W.artist, RAW, visArtist ? artist : `artist: ${artist}`, ap, true);
      const ai = siArtists?.get(keyOf(artist)) ?? null;
      const artistAliases = uniq([...(Array.isArray(ai?.al) ? ai.al : []), ...expandAliases(aliasArtists, artist)].map(str).filter(Boolean));
      for (const a of artistAliases) addText(b, a, W.artist, ALIAS, a, '', true);
      addEnriched(b, ai, W.artist, labeler(ap));
    }

    // album / genre / franchise
    if (album) addText(b, album, W.album, RAW, `album: ${album}`, 'album', true);
    if (genre) addText(b, genre, W.album, RAW, `genre: ${genre}`, 'genre', true);

    // meta
    const meta = (v, name, withPhonetics = false) => { const s = str(v); if (s) addText(b, s, W.meta, RAW, `${name}: ${s}`, name, withPhonetics); };
    if (kind === 'library') {
      meta(item.folder, 'folder');
      for (const d of item.dtxs || []) { meta(d?.title, 'chart'); meta(d?.label, 'chart'); }
      for (const bx of item.boxPath || []) { meta(bx?.title, 'box'); meta(bx?.genre, 'box'); }
    } else {
      meta(item.charter, 'charter', true);
      meta(item.comment, 'comment');
      meta(item.folder, 'folder');
      meta(item.sourceName, 'source');
    }

    const e = b.finish();
    e.visible = fold(title) + SEP + fold(visArtist);
    cache.set(item, e);
    return e;
  }

  // ---- query ----

  function makeTerm(w, spaced = null) {
    const bases = spaced ? [w, spaced] : [w];
    const vs = new Set(bases), rvs = new Set();
    const isAscii = RE_ASCII_WORD.test(w);
    const isKana = /^[぀-ゟー]+$/.test(w);
    let romajiFolded = null, pyNorm = null, wgNorm = null, cantoNorm = null, zhuyin = null, hangul = null;
    if (isAscii || isKana) {
      romajiFolded = foldRomaji(kanaToRomaji(w));
      rvs.add(romajiFolded);
      if (spaced) rvs.add(foldRomaji(kanaToRomaji(spaced)));
    }
    if (RE_HAS_LETTER.test(w)) {
      pyNorm = w.replace(/([a-z])[1-5](?=[a-z]|$)/g, '$1');
      wgNorm = normalizeWadeGilesQuery(w);
      cantoNorm = normalizeCantoneseQuery(w).replace(/ /g, '');
      for (const base of bases) {
        vs.add(base.replace(/([a-z])[1-5](?=[a-z ]|$)/g, '$1'));
        vs.add(normalizeWadeGilesQuery(base));
        vs.add(normalizeCantoneseQuery(base));
      }
      vs.add(pyNorm); vs.add(cantoNorm);
    }
    if (RE_BPMF.test(w)) {
      const r = bopomofoToPinyin(spaced ?? w);
      zhuyin = r.pinyin ? r.pinyin.replace(/ /g, '') : null;
      if (zhuyin) { vs.add(zhuyin); if (spaced) vs.add(r.pinyin); }
    }
    if (RE_HANGUL.test(w)) {
      hangul = hangulToRoman(w).roman;
      vs.add(hangul);
    }
    const pack = (set) => [...set].filter(Boolean).map((v) => ({ v, m: letterMask(v) }));
    // foldRomaji collapses repeats ('zzzz' → 'z'); a too-short romaji key would match anything.
    for (const v of rvs) if (v.replace(/ /g, '').length < 3 && v !== w) rvs.delete(v);
    return {
      folded: w, spaced, romajiFolded, pyNorm, wgNorm, cantoNorm, zhuyin, hangul,
      asciiMask: letterMask(w), isAscii,
      fuzzy: !spaced && isAscii && RE_HAS_LETTER.test(w) && w.length >= 4,
      variants: pack(vs), rvariants: pack(rvs),
    };
  }

  function parseQuery(rawQuery) {
    const raw = String(rawQuery ?? '');
    const folded = fold(raw.replace(TONE_MARKS, ' '));
    if (!folded) return { raw, folded: '', terms: [], phrase: null };
    const words = folded.split(' ');
    return {
      raw, folded,
      terms: words.map((w) => makeTerm(w)),
      phrase: words.length > 1 ? makeTerm(words.join(''), folded) : null,
    };
  }

  // ---- scoring ----

  function scanHay(hay, offs, sw, sk, labels, v, acc) {
    const L = v.length;
    let i = hay.indexOf(v);
    while (i !== -1) {
      const p = hay.charCodeAt(i - 1), n = hay.charCodeAt(i + L);
      const ps = p === 1, ns = n === 1;
      const cls = ps && ns ? 5 : (ps || p === 32) && (ns || n === 32) ? 4 : ps ? 3 : p === 32 ? 2 : 1;
      const si = findIdx(offs, i);
      const sc = TIERS[cls][sk[si]] * sw[si];
      if (sc > acc.score) { acc.score = sc; acc.label = labels[si]; if (sc >= MAX_SCORE) return; }
      i = hay.indexOf(v, i + 1);
    }
  }

  function scanInitials(e, v, acc) {
    const needle = SEP + v;
    let i = e.ihay.indexOf(needle);
    while (i !== -1) {
      const si = findIdx(e.ioffs, i + 1);
      const sc = (e.ihay.charCodeAt(i + needle.length) === 1 ? INIT_EXACT : INIT_PREFIX) * e.isw[si];
      if (sc > acc.score) { acc.score = sc; acc.label = e.ilabels[si]; }
      i = e.ihay.indexOf(needle, i + 1);
    }
  }

  function matchTerm(e, term) {
    const acc = { score: 0, label: null };
    for (const { v, m } of term.variants) {
      if (m & ~e.mask) continue;
      if (e.hay) scanHay(e.hay, e.offs, e.sw, e.sk, e.labels, v, acc);
      if (acc.score >= MAX_SCORE) return acc;
      if (e.ihay && v.length >= 2) scanInitials(e, v, acc);
    }
    if (e.rhay) {
      for (const { v, m } of term.rvariants) {
        if (!(m & ~e.rmask)) scanHay(e.rhay, e.roffs, e.rsw, e.rsk, e.rlabels, v, acc);
      }
    }
    if (!acc.score && term.fuzzy) {
      const w = term.folded, L = w.length, md = L >= 6 ? 2 : 1, vm = term.asciiMask;
      const { tokens, tm } = e;
      for (let j = 0; j < tokens.length; j++) {
        const t = tokens[j];
        const dl = t.length - L;
        if (dl > md || dl < -md) continue;
        if (popcount(tm[j] ^ vm) > md * 2) continue;
        const d = damerauDistance(w, t, md);
        if (d > md || d === 0) continue;
        const sc = FUZZY[d][e.tk[j]] * e.tw[j];
        if (sc > acc.score) { acc.score = sc; acc.label = e.tl[j]; }
      }
    }
    return acc.score ? acc : null;
  }

  function scoreEntry(item, parsedQuery, kind = 'catalog') {
    const pq = typeof parsedQuery === 'string' ? parseQuery(parsedQuery) : parsedQuery;
    if (!pq || !pq.terms || !pq.terms.length) return { score: 1, matchHint: null };
    const e = compileEntry(item, kind);
    if (!e) return { score: 0, matchHint: null };
    const res = [];
    let sum = 0;
    for (const t of pq.terms) {
      const r = matchTerm(e, t);
      if (!r) return { score: 0, matchHint: null };
      res.push(r);
      sum += r.score;
    }
    let score = sum / res.length;
    let phraseLabel = null;
    if (pq.phrase) {
      const r = matchTerm(e, pq.phrase);
      if (r) {
        phraseLabel = r.label; // the whole phrase is the most specific explanation
        score = Math.max(score, r.score) + PHRASE_BONUS;
      }
    }
    let matchHint = null;
    const hidden = pq.terms.findIndex((t) => !e.visible.includes(t.folded));
    if (hidden !== -1) matchHint = phraseLabel ?? res[hidden].label ?? null;
    return { score, matchHint };
  }

  function searchEntries(items, rawQuery, { kind = 'catalog', filter = null } = {}) {
    const pq = typeof rawQuery === 'string' || rawQuery == null ? parseQuery(rawQuery) : rawQuery;
    const out = [];
    let order = 0;
    for (const item of items || []) {
      if (filter && !filter(item)) continue;
      const { score, matchHint } = scoreEntry(item, pq, kind);
      if (score > 0) out.push({ item, score, matchHint, order: order++ });
    }
    out.sort((a, b) => b.score - a.score || a.order - b.order);
    return out.map(({ item, score, matchHint }) => ({ item, score, matchHint }));
  }

  // ---- init ----
  setAliases(aliases);
  setCjkReadings(cjkReadings);
  setSearchIndex(searchIndex);

  return {
    setAliases, setCjkReadings, setSearchIndex,
    compileEntry, parseQuery, scoreEntry, searchEntries,
    fold,
  };
}
