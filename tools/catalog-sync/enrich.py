#!/usr/bin/env python3
"""Build catalog/search-index.json: extra search data for the Community Index.

It reads community.json (written by sync.py) and writes the compact
`searchIndex` that js/search.js reads:

  { version: 1, generatedAt,
    artists: { <foldedArtist>: { al, rm, py, jy } },
    songs:   { <uid>: { ab, ar, gn, al, rm, py, jy } } }

Passes:
  0. Optional --quality quality.json (rate-index.yml): #ARTIST / #GENRE read from
     each package's .dtx headers fill songs that lack them, before anything else.
     Then the artists of official GITADORA / DrumMania songs, from BEMANIWiki's song lists
     (bemaniwiki.py; cached in enrich-cache.json, refreshed monthly with --bemaniwiki).
  1. Cross-catalog backfill: a song without an artist / a real genre takes it
     from other songs with the same title (only when the match is unambiguous).
  2. Readings: Japanese romaji (rm), Mandarin pinyin (py), Cantonese Jyutping (jy)
     for titles and artists. Uses pykakasi / fugashi(+unidic-lite) / pypinyin
     when installed, else js/data/cjk-readings.json + a built-in kana table.
  3. Curated aliases (js/data/aliases.json) and metadata already in the catalog
     (Jumprocks RomanTitle folders, 「franchise」 names in comments).
  4. External lookups, cached in enrich-cache.json: MusicBrainz artist aliases
     and iTunes Search album / genre / localized names. Cached results are
     always applied; at most --max-lookups requests are made per run.

Standard library only (Python 3.10+); the NLP packages are optional.
"""
from __future__ import annotations

import argparse
import json
import os
import re
import sys
import tempfile
import time
import unicodedata
import urllib.parse
import urllib.request
from collections import Counter, defaultdict
from datetime import datetime, timezone
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import bemaniwiki  # noqa: E402

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent

UA = 'DTXPlayerWeb/1.0 (+https://github.com/SyncoPatch/dtx-web-player)'
MB_URL = 'https://musicbrainz.org/ws/2/artist'
ITUNES_URL = 'https://itunes.apple.com/search'
MB_DELAY = 1.1          # MusicBrainz asks for at most 1 request / second
ITUNES_DELAY = 3.0      # iTunes Search allows roughly 20 requests / minute
MAX_FAILS = 3           # consecutive errors before a service is skipped for this run
NEG_TTL = 90 * 86400    # retry a cached miss after 90 days
POS_TTL = 365 * 86400   # refresh a cached hit after a year (it is still applied meanwhile)
TRACK_CACHE_V = 2       # track cache entries written with clean_title / clean_artist query terms
DOMINANT = 0.75
MAX_AL = 12

# ---------------------------------------------------------------------------
# Text folding (mirrors foldText / keyOf in js/phonetics.js + js/search.js)

_APOS = re.compile(r"['’`]")
_DIACRITICS = re.compile('[̀-ͯ]')
_HAN = '⺀-⿕々〇〡-〩〸-〻㐀-䶿一-鿿豈-﫿\U00020000-\U0003FFFF'
RE_HAN = re.compile(f'[{_HAN}]')
RE_HAN_RUN = re.compile(f'[{_HAN}]+')
RE_KANA = re.compile('[぀-ヿ]')
RE_KANA_CH = re.compile('[぀-ゟー]')
RE_HANGUL = re.compile('[가-힣]')
RE_CJK_CH = re.compile(f'[{_HAN}぀-ヿ가-힣]')
RE_ASCII_WORD = re.compile(r'^[a-z0-9]+$')


def _s(v):
    return '' if v is None else str(v).strip()


OGG_PREVIEW_RE = re.compile(r'\.og[ga](?:[?#]|$)', re.I)


def needs_itunes_preview(song):
    """No audio preview Safari / iPadOS can play: none listed, or an .ogg / .oga one
    (docs/AUDIO_CONTRACT.md §7 — tier 2 iTunes .m4a)."""
    pv = _s(song.get('previewUrl'))
    return not pv or bool(OGG_PREVIEW_RE.search(pv))


def to_hiragana(s):
    return ''.join(chr(ord(c) - 0x60) if 'ァ' <= c <= 'ヶ' else c for c in s)


def fold_text(s, t2s=None):
    """NFKC, lowercase, no Latin diacritics, katakana -> hiragana, optional T->S,
    everything except letters / digits / marks -> single spaces."""
    if s is None:
        return ''
    t = unicodedata.normalize('NFKC', str(s)).lower()
    t = unicodedata.normalize('NFC', _DIACRITICS.sub('', unicodedata.normalize('NFD', t)))
    t = to_hiragana(t)
    if t2s:
        t = ''.join(t2s.get(c, c) for c in t)
    out, gap = [], False
    for c in t:
        if unicodedata.category(c)[0] in 'LNM':
            if gap and out:
                out.append(' ')
            out.append(c)
            gap = False
        else:
            gap = True
    return ''.join(out)


def fold(s, t2s=None):
    return fold_text(_APOS.sub('', _s(s)), t2s)


def key_of(s, t2s=None):
    """searchIndex.artists key: js/search.js re-keys with keyOf() on load, so the
    T->S-free folded form matches whether or not the app loaded cjk-readings."""
    return fold(s, t2s).replace(' ', '')


def cjk_count(s):
    return len(RE_CJK_CH.findall(s))


def eligible_title(k):
    """Long enough that a title match is meaningful: >= 4 chars or >= 2 CJK/kana/hangul."""
    return len(k) >= 4 or cjk_count(k) >= 2


def uniq_by_key(names, t2s=None, exclude=()):
    seen = {key_of(x, t2s) for x in exclude}
    out = []
    for n in names:
        n = _s(n)
        k = key_of(n, t2s)
        if n and k and k not in seen:
            seen.add(k)
            out.append(n)
    return out


# ---------------------------------------------------------------------------
# Kana -> Hepburn romaji (port of kanaToRomaji in js/phonetics.js)

KANA = dict(zip(
    'あいうえおかきくけこがぎぐげごさしすせそざじずぜぞたちつてとだぢづでどなにぬねのはひふへほばびぶべぼぱぴぷぺぽまみむめもやゆよらりるれろわゐゑをんゔぁぃぅぇぉゃゅょゎゕゖヷヸヹヺ',
    ['a', 'i', 'u', 'e', 'o', 'ka', 'ki', 'ku', 'ke', 'ko', 'ga', 'gi', 'gu', 'ge', 'go',
     'sa', 'shi', 'su', 'se', 'so', 'za', 'ji', 'zu', 'ze', 'zo', 'ta', 'chi', 'tsu', 'te', 'to',
     'da', 'ji', 'zu', 'de', 'do', 'na', 'ni', 'nu', 'ne', 'no', 'ha', 'hi', 'fu', 'he', 'ho',
     'ba', 'bi', 'bu', 'be', 'bo', 'pa', 'pi', 'pu', 'pe', 'po', 'ma', 'mi', 'mu', 'me', 'mo',
     'ya', 'yu', 'yo', 'ra', 'ri', 'ru', 're', 'ro', 'wa', 'i', 'e', 'o', 'n', 'vu',
     'a', 'i', 'u', 'e', 'o', 'ya', 'yu', 'yo', 'wa', 'ka', 'ke', 'va', 'vi', 've', 'vo']))
KANA2 = {
    'しぇ': 'she', 'ちぇ': 'che', 'じぇ': 'je', 'ぢぇ': 'je', 'いぇ': 'ye',
    'ふぁ': 'fa', 'ふぃ': 'fi', 'ふぇ': 'fe', 'ふぉ': 'fo', 'ふゅ': 'fyu',
    'てぃ': 'ti', 'でぃ': 'di', 'とぅ': 'tu', 'どぅ': 'du', 'てゅ': 'tyu', 'でゅ': 'dyu',
    'うぃ': 'wi', 'うぇ': 'we', 'うぉ': 'wo',
    'ゔぁ': 'va', 'ゔぃ': 'vi', 'ゔぇ': 've', 'ゔぉ': 'vo', 'ゔゅ': 'vyu',
    'つぁ': 'tsa', 'つぃ': 'tsi', 'つぇ': 'tse', 'つぉ': 'tso',
    'くぁ': 'kwa', 'ぐぁ': 'gwa',
}
for _k, _c in {'き': 'ky', 'ぎ': 'gy', 'に': 'ny', 'ひ': 'hy', 'み': 'my', 'り': 'ry', 'び': 'by', 'ぴ': 'py',
               'し': 'sh', 'ち': 'ch', 'じ': 'j', 'ぢ': 'j'}.items():
    KANA2[_k + 'ゃ'] = _c + 'a'
    KANA2[_k + 'ゅ'] = _c + 'u'
    KANA2[_k + 'ょ'] = _c + 'o'
SMALL_VOWEL = {'ぁ': 'a', 'ぃ': 'i', 'ぅ': 'u', 'ぇ': 'e', 'ぉ': 'o'}
_CONS_V = re.compile(r'^([^aeiou]+)[aeiou]$')


def kana_to_romaji(text):
    s = to_hiragana(_s(text))
    out, sokuon, i = '', False, 0
    while i < len(s):
        c = s[i]
        if c == 'っ':
            sokuon, i = True, i + 1
            continue
        if c == 'ー':
            if out and out[-1] in 'aeiou':
                out += out[-1]
            i += 1
            continue
        n, two = 1, s[i:i + 2]
        if two in KANA2:
            r, n = KANA2[two], 2
        elif c in KANA:
            r = KANA[c]
            sv = SMALL_VOWEL.get(s[i + 1]) if i + 1 < len(s) else None
            m = sv and _CONS_V.match(r)
            if m:
                r, n = m.group(1) + sv, 2
        else:
            r = c
        if sokuon:
            if r.startswith('ch'):
                out += 't'
            elif re.match(r'^[bcdfghjklmpqrstvwxz]', r):
                out += r[0]
            sokuon = False
        out += r
        i += n
    return out


# ---------------------------------------------------------------------------
# Readings

def _optional_libs():
    libs = {}
    try:
        import pykakasi  # type: ignore
        libs['kakasi'] = pykakasi.kakasi()
    except Exception:  # noqa: BLE001 — any import/init failure means "not installed"
        pass
    if 'kakasi' not in libs:
        try:
            import fugashi  # type: ignore
            libs['tagger'] = fugashi.Tagger()
        except Exception:  # noqa: BLE001
            pass
    try:
        from pypinyin import Style, lazy_pinyin  # type: ignore
        libs['pinyin'] = lambda run: lazy_pinyin(run, style=Style.NORMAL, errors='ignore')
    except Exception:  # noqa: BLE001
        pass
    return libs


def _words(s):
    return [w for w in fold_text(s).split(' ') if RE_ASCII_WORD.match(w)]


class Readings:
    def __init__(self, cjk=None, libs=None):
        cjk = cjk or {}
        self.t2s = cjk.get('t2s') or {}
        self.py = cjk.get('py') or {}
        self.jy = cjk.get('jy') or {}
        self.jp = cjk.get('jp') or {}
        self.libs = libs or {}

    @property
    def has_jp_lib(self):
        return 'kakasi' in self.libs or 'tagger' in self.libs

    def _table(self, table, ch):
        r = table.get(ch)
        if r is None and ch in self.t2s:
            r = table.get(self.t2s[ch])
        return r

    def _per_char(self, table, text, norm):
        out, prev = [], None
        for run in RE_HAN_RUN.findall(unicodedata.normalize('NFKC', _s(text))):
            for ch in run:
                r = prev if ch == '々' else self._table(table, ch)
                prev = r
                if r:
                    v = norm(str(r).split('|')[0])
                    if v:
                        out.append(v)
        return out

    def pinyin(self, text):
        """Mandarin syllables for every Han character (v = ü), [] if none."""
        if 'pinyin' in self.libs:
            out = []
            for run in RE_HAN_RUN.findall(unicodedata.normalize('NFKC', _s(text))):
                for syl in self.libs['pinyin'](run.replace('々', '')):
                    v = re.sub('[^a-z]', '', str(syl).lower().replace('ü', 'v'))
                    if v:
                        out.append(v)
            if out:
                return out
        return self._per_char(self.py, text, lambda x: re.sub('[^a-z]', '', x.lower().replace('ü', 'v')))

    def jyutping(self, text):
        return self._per_char(self.jy, text, lambda x: re.sub('[^a-z]', '', x.lower()))

    def romaji(self, text):
        """Japanese words: morphological when pykakasi / fugashi is installed,
        else kana -> romaji plus the primary kanji reading from cjk-readings.json."""
        text = unicodedata.normalize('NFKC', _s(text))
        if not text:
            return []
        if 'kakasi' in self.libs:
            out = []
            for item in self.libs['kakasi'].convert(text):
                out += _words(item.get('hepburn') or item.get('orig') or '')
            return out
        if 'tagger' in self.libs:
            out = []
            for w in self.libs['tagger'](text):
                kana = getattr(getattr(w, 'feature', None), 'kana', None)
                src = kana if kana and kana != '*' else w.surface
                out += _words(kana_to_romaji(src))
            return out
        return self._romaji_fallback(text)

    def others(self, text):
        """Less usual romanizations: every kanji in its on reading, and pinyin for a title without kana."""
        nf = unicodedata.normalize('NFKC', _s(text))
        if not RE_HAN_RUN.search(nf):
            return []
        return [self._romaji_fallback(nf)] + ([] if RE_KANA.search(nf) else [self.pinyin(nf)])

    def _romaji_fallback(self, nf):
        out = []
        for chunk in fold_text(nf).split(' '):
            cur, kind = '', None

            def flush(cur, kind):
                if not cur:
                    return
                if kind == 'kana':
                    out.append(kana_to_romaji(cur))
                elif kind == 'han':
                    kana, prev = '', ''
                    for ch in cur:
                        c = prev if ch == '々' else ch
                        r = self._table(self.jp, c)
                        if r:
                            kana += str(r).split('|')[0]
                        prev = c
                    if kana:
                        out.append(kana_to_romaji(kana))
                else:
                    out.append(cur)

            for ch in chunk:
                t = 'kana' if RE_KANA_CH.match(ch) else 'han' if (RE_HAN.match(ch) or ch == '々') else 'other'
                if t != kind:
                    flush(cur, kind)
                    cur, kind = '', t
                cur += ch
            flush(cur, kind)
        return [w for w in out if RE_ASCII_WORD.match(w)]


# ---------------------------------------------------------------------------
# Pass 1: cross-catalog backfill

GENERIC_GENRES = {'drummania', 'gitadora', 'one drive pack', 'rock band', 'dtx', 'dtxmania', 'guitarfreaks',
                  'gfdm', 'other', 'others', 'misc', 'unknown', 'none', 'various'}
PACK_RE = re.compile(r'\b(gitadora|drummania|guitar ?freaks|gf ?dm|dtx ?mania|dtx|rock ?band|c3|one ?drive|pack|packs'
                     r'|vol|volume|backup|archive|folder|charts?|customs?|misc|others?|unknown|none)\b')


# Rhythm-game / BEMANI / Touhou / BMS originals (mirrors RHYTHM_GAME_RE in js/catalog.js).
# Without a listed artist, a title-only iTunes match for these is almost always an unrelated
# pop song ("Qwerty" from GITADORA -> LINKIN PARK), so they wait for a harvested #ARTIST.
RHYTHM_GAME_RE = re.compile(
    r"\bapproved|gitadora|drum\s*mania|guitar\s*freaks|gfdm|gf\s*/\s*dm|dance\s*dance\s*revolution|\bddr\b"
    r"|bemani|beatmania|\biidx\b|sound\s*voltex|\bsdvx\b|jubeat|\bpop['’]?n(?:\b|music)|reflec\s*beat"
    r"|nostalgia|museca|dancerush|maimai|chunithm|ongeki|taiko|touhou|東方|\bbms\b", re.I)


def is_rhythm_game_entry(song):
    if _s(song.get('sourceId')).lower().startswith('approved'):
        return True
    text = ' '.join(_s(song.get(f)) for f in ('genre', 'pack', 'sourceName', 'charter', 'sourceId'))
    return bool(RHYTHM_GAME_RE.search(unicodedata.normalize('NFKC', text)))


def is_real_genre(genre, song=None):
    g = fold(genre)
    if not g or g in GENERIC_GENRES or PACK_RE.search(g):
        return False
    if ' - ' in _s(genre):          # "Artist - Album" pack folders
        return False
    if song is not None:
        k = g.replace(' ', '')
        for f in ('charter', 'sourceName', 'sourceId'):
            if k and k == key_of(song.get(f)):
                return False
    return True


def dominant(counter, share=DOMINANT):
    total = sum(counter.values())
    if not total:
        return None
    top, n = counter.most_common(1)[0]
    return top if n / total >= share else None


def _readable(v):
    """A harvested header value, or '' when it was decoded with the wrong charset (U+FFFD)."""
    v = _s(v)
    return '' if '\ufffd' in v else v


def apply_quality_meta(songs, quality_data):
    """Fill missing artist / genre from quality.json's .dtx-harvested `meta`.

    -> (songs, { uid: {'ar'?, 'gn'?} }). Filled songs are shallow copies (the
    input dicts are never mutated) and existing non-empty values always win."""
    meta = (quality_data or {}).get('meta') if isinstance(quality_data, dict) else None
    if not isinstance(meta, dict) or not meta:
        return songs, {}
    out, recs = [], {}
    for s in songs:
        uid = _s(s.get('uid') or s.get('id'))
        m = meta.get(uid) if uid else None
        if not isinstance(m, dict):
            out.append(s)
            continue
        rec = {}
        ar, gn = _readable(m.get('ar')), _readable(m.get('gn'))
        if not _s(s.get('artist')) and ar:
            rec['ar'] = ar
        if not is_real_genre(s.get('genre'), s) and gn and is_real_genre(gn, s):
            rec['gn'] = gn
        if rec:
            s = dict(s)
            if 'ar' in rec:
                s['artist'] = rec['ar']
            if 'gn' in rec:
                s['genre'] = rec['gn']
            recs[uid] = rec
        out.append(s)
    return out, recs


def apply_wiki_artists(songs, artists):
    """Fill missing artists of official game-pack songs. artists: bemaniwiki.SongArtists.

    A song it can't settle is marked noArtistGuess: the wiki lists these games in full, so an artist
    from another song with the same title would be a worse guess ("SA-DA-ME" is not "Sadame").

    -> (songs, { uid: {'ar'} }), copied like apply_quality_meta."""
    packs = defaultdict(list)
    for s in songs:
        if _s(s.get('packKind')) == 'game' and bemaniwiki.OFFICIAL_PACK_RE.search(_s(s.get('pack'))):
            packs[_s(s['pack'])].append(_s(s.get('title')))
    found = {pack: artists.fill(pack, titles) for pack, titles in packs.items()}
    out, recs = [], {}
    for s in songs:
        uid = _s(s.get('uid') or s.get('id'))
        if uid and not _s(s.get('artist')) and _s(s.get('packKind')) == 'game':
            ar = found.get(_s(s.get('pack')), {}).get(_s(s.get('title')))
            if ar:
                s = {**s, 'artist': ar}
                recs[uid] = {'ar': ar}
            elif _s(s.get('pack')) in packs:
                s = {**s, 'noArtistGuess': True}
        out.append(s)
    return out, recs


def album_pack(song):
    """(artist, album) from a packKind 'album' pack named "Artist - Album", else (None, None)."""
    if _s(song.get('packKind')) != 'album':
        return None, None
    parts = _s(song.get('pack')).split(' - ', 1)
    if len(parts) == 2 and parts[0].strip() and parts[1].strip():
        return parts[0].strip(), parts[1].strip()
    return None, None


def backfill(songs, t2s=None):
    """-> { uid: {'ar': artist, 'gn': genre, 'ab': album} } for songs missing them.

    Titles are indexed by their folded key AND their clean_title key, so "Idol (Full Version)"
    inherits from "Idol". An "Artist - Album" album pack gives its songs ar / ab. An album
    shared by >= 75 % of the songs with the same (clean title, artist) fills the rest.

    A rhythm-game entry without an artist only takes a title-only match that another rhythm-game
    entry also has: elsewhere the same title is usually another song (APPROVED "Vertigo" -> U2)."""
    t_artists = defaultdict(Counter)        # title key -> Counter(artist key)
    game_artists = defaultdict(Counter)     # the same, from rhythm-game entries only
    a_display = defaultdict(Counter)        # artist key -> Counter(raw artist)
    real_g = defaultdict(Counter)           # (title key, artist key) -> Counter(genre key)
    real_gt = defaultdict(Counter)          # title key -> Counter(genre key)
    game_gt = defaultdict(Counter)          # the same, from rhythm-game entries only
    gen_g = defaultdict(Counter)            # generic genre fallback, same keys as real_g
    g_display = defaultdict(Counter)
    albums = defaultdict(Counter)           # (clean title key, artist key) -> Counter(album key)
    ab_display = defaultdict(Counter)
    keyed = []
    for s in songs:
        tk = key_of(s.get('title'), t2s)
        ck = key_of(clean_title(s.get('title')), t2s)
        tks = [k for k in dict.fromkeys((tk, ck)) if k]
        artist = _s(s.get('artist'))
        p_ar, p_ab = album_pack(s)
        pack_ar = None
        if p_ar and not artist:
            artist = pack_ar = p_ar
        ak = key_of(artist, t2s)
        own_ab = _s(s.get('album'))
        pack_ab = None
        if not own_ab and p_ab and (pack_ar or ak == key_of(p_ar, t2s)):
            pack_ab = p_ab
        game = is_rhythm_game_entry(s)
        keyed.append((s, tk, ck, tks, ak, pack_ar, pack_ab, game))
        if not tks:
            continue
        if ak:
            for k in tks:
                t_artists[k][ak] += 1
                if game:
                    game_artists[k][ak] += 1
            a_display[ak][artist] += 1
            album = own_ab or pack_ab
            if album and ck:
                abk = key_of(album, t2s)
                albums[(ck, ak)][abk] += 1
                ab_display[abk][album] += 1
        genre = _s(s.get('genre'))
        gk = fold(genre)
        if gk:
            g_display[gk][genre] += 1
            for k in tks:
                if is_real_genre(genre, s):
                    real_g[(k, ak)][gk] += 1
                    real_gt[k][gk] += 1
                    if game:
                        game_gt[k][gk] += 1
                else:
                    gen_g[(k, ak)][gk] += 1

    def first(table, keys, pick):
        for k in keys:
            v = pick(table.get(k) or Counter())
            if v:
                return v
        return None

    out = {}
    for s, tk, ck, tks, ak, pack_ar, pack_ab, game in keyed:
        uid = _s(s.get('uid') or s.get('id'))
        if not uid or not tks:
            continue
        rec = {}
        game_only = game and not ak
        if pack_ar:
            rec['ar'] = pack_ar
        elif not ak and not s.get('noArtistGuess'):
            for k in tks:
                if eligible_title(k) and t_artists.get(k):
                    top = dominant(t_artists[k])
                    if top and (not game_only or top in game_artists[k]):
                        ak = top
                        rec['ar'] = a_display[top].most_common(1)[0][0]
                        break
        if not is_real_genre(s.get('genre'), s):
            gk = first(real_g, [(k, ak) for k in tks], dominant) if ak else None
            if not gk:
                for k in tks:
                    if not eligible_title(k):
                        continue
                    arts = t_artists.get(k) or Counter()
                    # Title-only genre match only when every charted artist agrees.
                    if len(arts) <= 1 and (not ak or not arts or ak in arts):
                        gk = dominant(real_gt.get(k, Counter()))
                        if game_only and gk not in game_gt[k]:
                            gk = None
                        if gk:
                            break
            if not gk and not _s(s.get('genre')) and ak:
                gk = first(gen_g, [(k, ak) for k in tks], dominant)
            if gk:
                rec['gn'] = g_display[gk].most_common(1)[0][0]
        if not _s(s.get('album')):
            if pack_ab:
                rec['ab'] = pack_ab
            elif ak and ck:
                abk = dominant(albums.get((ck, ak), Counter()))
                if abk:
                    rec['ab'] = ab_display[abk].most_common(1)[0][0]
        if rec:
            out[uid] = rec
    return out


# ---------------------------------------------------------------------------
# Pass 4 helpers: MusicBrainz / iTunes parsing

_PAREN = re.compile(r'\s*[\(\[（【][^\)\]）】]*[\)\]）】]\s*')
_ALBUM_SUFFIX = re.compile(r'\s+-\s+(Single|EP)\s*$', re.I)


def strip_album(name):
    return _ALBUM_SUFFIX.sub('', _s(name)).strip()


# Query / match cleaners. Mirrors cleanItunesTitle / cleanItunesArtist in js/catalog.js:
# keep the patterns identical.
_EDITION_WORDS = (r'full(?:\s*(?:ver(?:sion)?\.?|size))?|tv\s*(?:size|ver(?:sion)?\.?)|short(?:\s*(?:ver(?:sion)?\.?|size))?'
                  r'|game\s*(?:size|ver(?:sion)?\.?)|original(?:\s*ver(?:sion)?\.?)?|dtx(?:mania)?|drum\s*chart|ext|mas|bsc|adv'
                  r'|tvサイズ|フル(?:サイズ|ver\.?)?|ゲームサイズ')
_TITLE_PREFIX = re.compile(r'^(?:0[0-9]{1,2}\s+|[0-9]{1,3}[.)]\s+)')
_TITLE_NOISE = re.compile(rf'[(（]\s*(?:{_EDITION_WORDS})\s*[)）]|[\[［]\s*(?:{_EDITION_WORDS})\s*[\]］]'
                          rf'|【\s*(?:{_EDITION_WORDS})\s*】|[~～〜]\s*(?:{_EDITION_WORDS})\s*[~～〜]', re.I)
_TITLE_SUFFIXES = (
    re.compile(r'\s*[-–—~～]\s*(?:full|short|tv|game|original)\s*(?:ver(?:sion)?\.?|size)?\s*$', re.I),
    re.compile(r'\s+(?:full|short|tv|game)\s+(?:ver(?:sion)?\.?|size)\s*$', re.I),
)
_ARTIST_NOISE = (
    re.compile(r'\s*[(（\[［]\s*(?:feat\.|feat\s|ft\.|featuring\s|with\s|cv[.:：]?\s*)[^)）\]］]*[)）\]］]', re.I),
    re.compile(r'\s+(?:feat\.|feat\s|ft\.|featuring\s|with\s).*$', re.I),
)


def _squash(s):
    return re.sub(r'\s+', ' ', s).strip()


def clean_title(title):
    """An iTunes-friendly title: no track-number prefix, no "(Full Version)" / "[EXT]" / "～TVサイズ～" noise."""
    orig = _squash(_s(title))
    s = _squash(_TITLE_NOISE.sub(' ', _TITLE_PREFIX.sub('', orig, count=1)))
    for rx in _TITLE_SUFFIXES:
        s = rx.sub('', s)
    return _squash(s) or orig


def clean_artist(artist):
    """An iTunes-friendly artist: no "feat. …" / "with …" / "(CV. …)" credits."""
    orig = _squash(_s(artist))
    s = orig
    for rx in _ARTIST_NOISE:
        s = rx.sub('', s)
    return _squash(s) or orig


# Versions a chart is almost never of: rejected unless the song itself names the family.
# Mirrors VARIANT_REJECT in js/catalog.js.
VARIANT_REJECT = [re.compile(p, re.I) for p in (
    r'karaoke|カラオケ',
    r'instrumental|off[\s-]?vocal|minus[\s-]?one|backing[\s-]?track',
    r'\bpiano\b|ピアノ',
    r'music[\s-]?box|\borgel\b|オルゴール',
    r'\b8[\s-]?bit\b|chiptune',
    r'\blo[\s-]?fi\b',
    r'\btribute\b',
    r'\blullaby\b',
    r'sped[\s-]?up|\bslowed\b|nightcore',
    r'\bcover\b|カバー|歌ってみた',
)]
COVER_RE = VARIANT_REJECT[-1]
# Real but secondary versions: kept, sorted after the studio original.
VARIANT_PENALIZE = [re.compile(p, re.I) for p in (r'\blive\b', r'\bacoustic\b', r'\bremix\b', r'\borchestra\b', r'アレンジ')]


def _variant_text(*parts):
    return unicodedata.normalize('NFKC', ' '.join(_s(p) for p in parts))


def variant_rejected(got_text, entry_text):
    return any(rx.search(got_text) and not rx.search(entry_text) for rx in VARIANT_REJECT)


def variant_penalty(got_text, entry_text):
    return sum(1 for rx in VARIANT_PENALIZE if rx.search(got_text) and not rx.search(entry_text))


def damerau(a, b, max_dist=2):
    """Bounded Damerau-Levenshtein (optimal string alignment); max_dist + 1 once exceeded.
    Mirrors damerauDistance in js/phonetics.js."""
    n, m, cap = len(a), len(b), max_dist + 1
    if abs(n - m) > max_dist:
        return cap
    if not n or not m:
        return min(max(n, m), cap)
    prev2, prev = None, list(range(m + 1))
    for i in range(1, n + 1):
        cur = [i] + [0] * m
        for j in range(1, m + 1):
            v = min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] != b[j - 1]))
            if i > 1 and j > 1 and a[i - 1] == b[j - 2] and a[i - 2] == b[j - 1]:
                v = min(v, prev2[j - 2] + 1)
            cur[j] = v
        if min(cur) > max_dist:
            return cap
        prev2, prev = prev, cur
    return min(prev[m], cap)


def _edit_close(a, b):
    """Bounded typo tolerance for keys of >= 5 chars: distance <= 2 and <= 20 % of the length."""
    if len(a) < 5 or len(b) < 5:
        return False
    d = damerau(a, b, 2)
    return d <= 2 and d / max(len(a), len(b)) <= 0.2


def _tokens(folded):
    toks = set()
    for w in folded.split(' '):
        if RE_CJK_CH.search(w):
            toks.update(c for c in w)
        elif w:
            toks.add(w)
    return toks


def title_matches(ours, theirs, t2s=None):
    """Folded exact match (ignoring (…) / […] decorations and clean_title noise), a near-typo
    (_edit_close), or token overlap >= 0.8 for titles long enough to be unambiguous."""
    oa = {key_of(ours, t2s), key_of(_PAREN.sub(' ', _s(ours)), t2s), key_of(clean_title(ours), t2s)} - {''}
    ob = {key_of(theirs, t2s), key_of(_PAREN.sub(' ', _s(theirs)), t2s), key_of(clean_title(theirs), t2s)} - {''}
    if not oa or not ob:
        return False
    if oa & ob:
        return True
    if not any(eligible_title(k) for k in oa):
        return False
    if any(_edit_close(a, b) for a in oa for b in ob):
        return True
    for a in (fold(ours, t2s), fold(_PAREN.sub(' ', _s(ours)), t2s)):
        for b in (fold(theirs, t2s), fold(_PAREN.sub(' ', _s(theirs)), t2s)):
            ta, tb = _tokens(a), _tokens(b)
            if ta and tb and len(ta & tb) / max(len(ta), len(tb)) >= 0.8:
                return True
    return False


def artist_matches(ours, theirs, t2s=None, known=()):
    a, b = key_of(ours, t2s), key_of(theirs, t2s)
    if not a or not b:
        return False
    if a == b or b in known:
        return True
    ca, cb = key_of(clean_artist(ours), t2s), key_of(clean_artist(theirs), t2s)
    if ca and (ca == cb or cb in known):
        return True
    if min(len(a), len(b)) >= 3 and (a in b or b in a):
        return True
    if _edit_close(a, b) or (ca and cb and _edit_close(ca, cb)):
        return True
    ta, tb = _tokens(fold(ours, t2s)), _tokens(fold(theirs, t2s))
    return bool(ta and tb and len(ta & tb) / max(len(ta), len(tb)) >= 0.5)


def parse_musicbrainz(data, artist, t2s=None):
    """MusicBrainz artist search JSON -> list of alias names, or None when no
    confident (score >= 90, name/alias equal to ours) artist is found."""
    k = key_of(artist, t2s)
    for a in (data or {}).get('artists') or []:
        try:
            score = int(a.get('score') or 0)
        except (TypeError, ValueError):
            score = 0
        if score < 90:
            continue
        aliases = a.get('aliases') or []
        names = [a.get('name'), a.get('sort-name')] + [x.get('name') for x in aliases] \
            + [x.get('sort-name') for x in aliases]
        if k not in {key_of(n, t2s) for n in names if n}:
            continue
        out = [a.get('name')]
        sort = _s(a.get('sort-name'))
        if sort:
            out.append(sort)
            parts = [p.strip() for p in sort.split(',')]
            if len(parts) == 2 and all(parts):
                out.append(f'{parts[1]} {parts[0]}')
        for x in aliases:
            loc = _s(x.get('locale')).lower()
            if loc[:2] in ('en', 'ja', 'zh', 'ko') or x.get('primary'):
                out.append(x.get('name'))
                srt = _s(x.get('sort-name'))
                if srt and srt.isascii() and ',' not in srt:
                    out.append(srt)
        return uniq_by_key(out, t2s, exclude=[artist])[:MAX_AL]
    return None


def parse_itunes(results, title, artist='', t2s=None, known_artists=(), song_context=''):
    """iTunes Search results -> {ar, ab, gn, al, aal, pv} or None (pv: the 30 s .m4a preview).

    With an artist: only results whose title AND artist match.
    Without: the title must be long enough, and >= 75 % of title-matching
    results must agree on one artist; otherwise no artist is guessed.
    Karaoke / piano / music-box / cover … versions (VARIANT_REJECT) are dropped unless the song
    (title, artist, song_context: its comment / album) names that version; live / acoustic / remix
    ones (VARIANT_PENALIZE) sort after the studio original. A cover chart without an artist never
    guesses the original artist."""
    entry_text = _variant_text(title, artist, song_context)
    if not _s(artist) and COVER_RE.search(entry_text):
        return None
    songs = [r for r in results or [] if isinstance(r, dict) and r.get('trackName')
             and r.get('wrapperType', 'track') == 'track' and r.get('kind', 'song') == 'song']
    matches = []
    for r in songs:
        if not title_matches(title, r['trackName'], t2s):
            continue
        got_text = _variant_text(r.get('trackName'), r.get('collectionName'), r.get('artistName'))
        if variant_rejected(got_text, entry_text):
            continue
        exact = key_of(r['trackName'], t2s) == key_of(title, t2s)
        matches.append(((variant_penalty(got_text, entry_text), not exact), r))
    matches = [r for _k, r in sorted(matches, key=lambda kr: kr[0])]     # stable: studio, exact title first
    if not matches:
        return None
    rec = {}
    if _s(artist):
        matches = [r for r in matches if artist_matches(artist, r.get('artistName'), t2s, known_artists)]
        if not matches:
            return None
    else:
        if not eligible_title(key_of(title, t2s)):
            return None
        top = dominant(Counter(key_of(r.get('artistName'), t2s) for r in matches))
        if not top:
            return None
        matches = [r for r in matches if key_of(r.get('artistName'), t2s) == top]
        rec['ar'] = _s(matches[0].get('artistName'))
    best = matches[0]
    ab = strip_album(best.get('collectionName'))
    if ab and key_of(ab, t2s) != key_of(title, t2s):
        rec['ab'] = ab
    if _s(best.get('primaryGenreName')):
        rec['gn'] = _s(best['primaryGenreName'])
    pv = next((_s(r.get('previewUrl')) for r in matches if _s(r.get('previewUrl')).startswith('https://')), '')
    if pv:
        rec['pv'] = pv
    al = uniq_by_key([r['trackName'] for r in matches] + [_PAREN.sub(' ', r['trackName']).strip() for r in matches],
                     t2s, exclude=[title])
    if al:
        rec['al'] = al[:MAX_AL]
    aal = uniq_by_key([r.get('artistName') for r in matches], t2s, exclude=[artist or rec.get('ar')])
    if aal:
        rec['aal'] = aal[:MAX_AL]
    return rec


# ---------------------------------------------------------------------------
# Enricher

JP_HINT = re.compile(r'anime|アニメ|あにめ|\bj ?pop\b|\bj ?rock\b|vocaloid|ボカロ|ぼかろ|ボーカロイド|ぼーかろいど|東方|touhou'
                     r'|邦楽|アイドル|あいどる|\bidol\b|japanese|\bjpn\b|\bjp\b|ゲーム|げーむ|ニコニコ|にこにこ|utaite|歌い手')
SKIP_ARTISTS = {'variousartists', 'various', 'unknown', 'unknownartist', 'traditional', 'anonymous', 'na', 'none',
                'other', 'others', 'va'}


def track_key(title, artist, t2s=None):
    return f'{key_of(title, t2s)}|{key_of(artist, t2s)}'


def http_json(url, timeout):
    req = urllib.request.Request(url, headers={'User-Agent': UA, 'Accept': 'application/json'})
    with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 — fixed https endpoints
        return json.loads(r.read().decode('utf-8'))


def load_json(path, default=None):
    if not path:
        return default
    try:
        with open(path, encoding='utf-8') as f:
            return json.load(f)
    except (OSError, ValueError):
        return default


def write_json_atomic(path, data, pretty=False):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    fd, tmp = tempfile.mkstemp(dir=path.parent, prefix=path.name + '.', suffix='.tmp')
    try:
        with os.fdopen(fd, 'w', encoding='utf-8') as f:
            if pretty:
                json.dump(data, f, ensure_ascii=False, indent=1, sort_keys=True)
            else:
                json.dump(data, f, ensure_ascii=False, separators=(',', ':'))
        os.replace(tmp, path)
    except BaseException:
        try:
            os.unlink(tmp)
        except OSError:
            pass
        raise


def k_rank(kn, new_keys):
    """Sort key for (key, count): keys in new_keys first, then by count."""
    k, n = kn
    return (0 if k in new_keys else 1, -n)


def empty_cache():
    return {'version': 1, 'artists': {}, 'tracks': {}}


class Enricher:
    def __init__(self, cjk=None, aliases=None, cache=None, use_libs=True, libs=None,
                 fetch=None, sleep=time.sleep, now=time.time, log=None, timeout=15, fetch_wiki=None):
        self.readings = Readings(cjk, libs if libs is not None else (_optional_libs() if use_libs else {}))
        self.t2s = self.readings.t2s
        self.aliases = aliases or {}
        cache = cache if isinstance(cache, dict) else {}
        self.cache = empty_cache()
        self.cache['artists'].update(cache.get('artists') or {})
        self.cache['tracks'].update(cache.get('tracks') or {})
        if isinstance(cache.get('bemaniwiki'), dict):
            self.cache['bemaniwiki'] = cache['bemaniwiki']
        self.fetch_wiki = fetch_wiki
        self.fetch = fetch or http_json
        self.sleep = sleep
        self.now = now
        self.log = log or (lambda msg: print(msg, file=sys.stderr))
        self.timeout = timeout
        self.calls = 0
        self.stats = Counter()
        self._alias_art = self._alias_map(self.aliases.get('artists'), 'canonical')
        self._alias_song = self._alias_map(self.aliases.get('songs'), 'title')

    # ---- helpers ----

    def key(self, s):
        return key_of(s, self.t2s)

    def _alias_map(self, groups, name_key):
        m = defaultdict(list)
        for g in groups or []:
            names = uniq_by_key([g.get(name_key)] + list(g.get('aliases') or []))
            for n in names:
                k = key_of(n, self.t2s)
                if k and names not in m[k]:
                    m[k].append(names)
        return m

    def alias_names(self, amap, name):
        return [n for g in amap.get(self.key(name), []) for n in g]

    def _fresh(self, entry, title=None, artist=None):
        """title / artist (track entries only): a miss cached before the v2 query cleaning, for a
        title or artist clean_title / clean_artist would change, is stale (retried now)."""
        if not isinstance(entry, dict):
            return False
        age = self.now() - float(entry.get('ts') or 0)
        positive = any(entry.get(f) for f in ('al', 'ab', 'ar', 'gn', 'aal', 'pv'))
        if not positive and title is not None and (entry.get('v') or 1) < TRACK_CACHE_V:
            t, a = _s(title), _s(artist)
            if clean_title(t) != t or clean_artist(a) != a:
                return False
        return age < (POS_TTL if positive else NEG_TTL)

    def _get(self, service, url):
        """One counted request; returns parsed JSON or raises."""
        self.calls += 1
        self.stats[f'{service}_calls'] += 1
        return self.fetch(url, self.timeout)

    # ---- main ----

    def _wiki_artists(self, refresh):
        """bemaniwiki.SongArtists from the cache (refreshed when due), or None."""
        if refresh and bemaniwiki.is_stale(self.cache.get('bemaniwiki'), self.now()):
            rows = bemaniwiki.fetch_rows(self.fetch_wiki, self.sleep, self.log)
            if rows:
                self.cache['bemaniwiki'] = {'v': bemaniwiki.VERSION, 'ts': int(self.now()), 'rows': rows}
        rows = (self.cache.get('bemaniwiki') or {}).get('rows')
        return bemaniwiki.SongArtists(rows, self.key, self.readings.romaji, _edit_close, self.readings.others) if rows else None

    def run(self, catalog, max_lookups=0, new_uids=None, quality=None, refresh_wiki=False):
        """new_uids: songs added since the previous catalog; looked up first.
        quality: parsed quality.json; its .dtx-harvested artist / genre fill gaps first."""
        songs = [s for s in (catalog or {}).get('songs') or [] if isinstance(s, dict) and _s(s.get('title'))]
        t2s = self.t2s
        recs = {}       # uid -> song record being built
        eff = {}        # uid -> (title, effective artist)

        # Pass 0: .dtx header metadata, so backfill and lookups see the artist.
        songs, qrecs = apply_quality_meta(songs, quality)
        for uid, q in qrecs.items():
            recs[uid] = dict(q)
            self.stats['quality_ar'] += 'ar' in q
            self.stats['quality_gn'] += 'gn' in q
        wiki = self._wiki_artists(refresh_wiki)
        if wiki:
            songs, wrecs = apply_wiki_artists(songs, wiki)
            for uid, w in wrecs.items():
                recs.setdefault(uid, {}).update(w)
            self.stats['wiki_ar'] = len(wrecs)

        # Pass 1
        bf = backfill(songs, t2s)
        for s in songs:
            uid = _s(s.get('uid') or s.get('id'))
            if not uid:
                continue
            r = recs.setdefault(uid, {})
            b = bf.get(uid, {})
            r.update(b)
            self.stats['inferred_ar'] += 'ar' in b
            self.stats['inferred_gn'] += 'gn' in b
            self.stats['inferred_ab'] += 'ab' in b

        def artist_of(s, r):
            return _s(s.get('artist')) or _s(r.get('ar'))

        def apply_track(s, r, hit):
            if not hit:
                return
            if hit.get('ab') and not r.get('ab'):
                r['ab'] = hit['ab']
            if hit.get('ar') and not _s(s.get('artist')) and not r.get('ar'):
                r['ar'] = hit['ar']
                self.stats['cache_ar'] += 1
            if hit.get('gn') and not is_real_genre(s.get('genre'), s) and not r.get('gn'):
                r['gn'] = hit['gn']
                self.stats['cache_gn'] += 1
            if hit.get('pv') and needs_itunes_preview(s) and not r.get('pv'):
                r['pv'] = hit['pv']
            if hit.get('al'):
                r.setdefault('al', []).extend(hit['al'])
            if hit.get('aal'):
                r.setdefault('_aal', []).extend(hit['aal'])

        def track_cache_key(s, r):
            return track_key(s.get('title'), _s(s.get('artist')), t2s)

        # Pass 4a: every cached track hit
        by_uid = {}
        for s in songs:
            uid = _s(s.get('uid') or s.get('id'))
            if uid:
                by_uid[uid] = s
                r = recs[uid]
                if not artist_of(s, r) and is_rhythm_game_entry(s):
                    continue    # never trust a title-only hit for a rhythm-game original
                apply_track(s, r, self.cache['tracks'].get(track_cache_key(s, r)))

        # Pass 4b: network lookups
        if max_lookups > 0:
            self._lookups(songs, recs, by_uid, artist_of, apply_track, track_cache_key, max_lookups,
                          new_uids=new_uids)

        # Artist table
        artist_songs = defaultdict(list)
        artist_raw = {}
        for uid, s in by_uid.items():
            r = recs[uid]
            a = artist_of(s, r)
            if a:
                k = self.key(a)
                artist_songs[k].append((s, r))
                artist_raw.setdefault(k, Counter())[a] += 1
            eff[uid] = (_s(s.get('title')), a)

        jp_artists = set()
        for k, items in artist_songs.items():
            for s, r in items:
                if self._japanese_hint(s, r):
                    jp_artists.add(k)
                    break

        # Artists
        artists = {}
        for k, items in artist_songs.items():
            for raw, _n in artist_raw[k].most_common():
                out_key = key_of(raw)        # T->S-free: js/search.js re-keys with its own keyOf()
                if out_key in artists:
                    continue
                al = []
                cached = self.cache['artists'].get(k)
                if cached and cached.get('al'):
                    al += cached['al']
                al += self.alias_names(self._alias_art, raw)
                for _s2, r in items:
                    al += r.get('_aal', [])
                rec = {'al': uniq_by_key(al, t2s, exclude=[raw])[:MAX_AL]}
                rec.update(self._readings_for(raw, k in jp_artists))
                rec = {f: v for f, v in rec.items() if v}
                if rec:
                    artists[out_key] = rec

        # Songs
        out_songs = {}
        for uid, s in by_uid.items():
            r = recs[uid]
            title = _s(s.get('title'))
            al = list(r.get('al', []))
            al += self.alias_names(self._alias_song, title)
            if _s(s.get('sourceId')) == 'jumprocks' and _s(s.get('folder')):
                al.append(_s(s['folder']))
            for m in re.findall(r'[「『]([^」』]{2,40})[」』]', _s(s.get('comment'))):
                al.append(m)
            rec = {
                'ab': r.get('ab'),
                'ar': r.get('ar'),
                'gn': r.get('gn'),
                'pv': r.get('pv') if needs_itunes_preview(s) else None,
                'al': uniq_by_key(al, t2s, exclude=[title])[:MAX_AL],
            }
            rec.update(self._readings_for(title, self._japanese_hint(s, r)))
            rec = {f: v for f, v in rec.items() if v}
            if rec:
                out_songs[uid] = rec

        self.stats['songs'] = len(out_songs)
        self.stats['artists'] = len(artists)
        return {
            'version': 1,
            'generatedAt': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
            'artists': artists,
            'songs': out_songs,
        }

    def _japanese_hint(self, s, r):
        if any(RE_KANA.search(_s(x)) for x in (s.get('title'), s.get('artist'), r.get('ar'))):
            return True
        if JP_HINT.search(fold(' '.join(_s(s.get(f)) for f in ('genre', 'comment', 'sourceName', 'charter'))
                               + ' ' + _s(r.get('gn')))):
            return True
        artist = _s(s.get('artist')) or _s(r.get('ar'))
        return any(RE_KANA.search(n) for n in self.alias_names(self._alias_art, artist))

    def _readings_for(self, text, japanese):
        out = {}
        nf = unicodedata.normalize('NFKC', text)
        has_kana, has_han = bool(RE_KANA.search(nf)), bool(RE_HAN.search(nf))
        if has_kana or (has_han and (japanese or self.readings.has_jp_lib)):
            out['rm'] = self.readings.romaji(nf)
        if has_han:
            out['py'] = self.readings.pinyin(nf)
            out['jy'] = self.readings.jyutping(nf)
        return out

    # ---- external lookups ----

    def _lookups(self, songs, recs, by_uid, artist_of, apply_track, track_cache_key, max_lookups, new_uids=None):
        t2s = self.t2s
        new_uids = set(new_uids or ())
        # Artist candidates: those of newly added songs first, then by song count.
        counts, raw, new_art = Counter(), {}, set()
        for uid, s in by_uid.items():
            a = artist_of(s, recs[uid])
            k = self.key(a)
            if k and k not in SKIP_ARTISTS and len(k) >= 2:
                counts[k] += 1
                raw.setdefault(k, a)
                if uid in new_uids:
                    new_art.add(k)
        art_q = [k for k, _n in sorted(counts.most_common(), key=lambda kn: k_rank(kn, new_art))
                 if not self._fresh(self.cache['artists'].get(k))]

        # Track candidates: missing artist, then missing genre, then YouTube-only songs (no
        # playable audio preview yet: an iTunes .m4a beats the YouTube dock), then album only.
        groups = {}
        for uid, s in by_uid.items():
            r = recs[uid]
            ck = track_cache_key(s, r)
            if self._fresh(self.cache['tracks'].get(ck), s.get('title'), s.get('artist')):
                continue
            no_artist = not artist_of(s, r)
            if no_artist and not eligible_title(self.key(s.get('title'))):
                continue        # never guess an artist for a short title
            if no_artist and is_rhythm_game_entry(s):
                continue        # wait for the .dtx #ARTIST (--quality) instead of a title-only guess
            if no_artist:
                prio = 0
            elif not (is_real_genre(s.get('genre'), s) or r.get('gn')):
                prio = 1
            elif _s(s.get('youtube')) and needs_itunes_preview(s) and not r.get('pv'):
                prio = 1.5
            else:
                prio = 2
            g = groups.setdefault(ck, {'prio': prio, 'n': 0, 'uids': [], 'song': s, 'existing': 1})
            g['prio'] = min(g['prio'], prio)
            g['n'] += 1
            g['uids'].append(uid)
            if uid in new_uids:
                g['existing'] = 0
        # Songs new since the previous sync jump the backlog, so they're enriched the run they appear.
        trk_q = sorted(groups.values(), key=lambda g: (g['existing'], g['prio'], -g['n']))

        art_budget = max_lookups - min(max_lookups // 2, len(trk_q))
        fails = Counter()

        for i, k in enumerate(art_q):
            if self.calls >= min(art_budget, max_lookups) or fails['mb'] >= MAX_FAILS:
                break
            name = raw[k]
            q = name.replace('\\', ' ').replace('"', ' ')
            url = MB_URL + '?' + urllib.parse.urlencode(
                {'query': f'artist:"{q}" OR alias:"{q}"', 'fmt': 'json', 'limit': 5})
            if i:
                self.sleep(MB_DELAY)
            try:
                data = self._get('mb', url)
            except Exception as e:  # noqa: BLE001 — network errors are not cached
                fails['mb'] += 1
                self.log(f'  musicbrainz: {name}: {e}')
                continue
            fails['mb'] = 0
            al = parse_musicbrainz(data, name, t2s)
            entry = {'ts': int(self.now())}
            if al:
                entry['al'] = al
                self.stats['mb_hits'] += 1
            self.cache['artists'][k] = entry

        first = True
        for g in trk_q:
            if self.calls >= max_lookups or fails['itunes'] >= MAX_FAILS:
                break
            s = g['song']
            title, artist = _s(s.get('title')), _s(s.get('artist'))
            term = f'{clean_artist(artist)} {clean_title(title)}' if artist else clean_title(title)
            countries = ['jp', 'us'] if RE_CJK_CH.search(title + artist) else ['us']
            results, ok = [], False
            for c in countries:
                if self.calls >= max_lookups:
                    break
                if not first:
                    self.sleep(ITUNES_DELAY)
                first = False
                url = ITUNES_URL + '?' + urllib.parse.urlencode(
                    {'term': term, 'entity': 'song', 'limit': 10, 'country': c})
                try:
                    data = self._get('itunes', url)
                except Exception as e:  # noqa: BLE001
                    fails['itunes'] += 1
                    self.log(f'  itunes: {term}: {e}')
                    continue
                fails['itunes'] = 0
                ok = True
                results += (data or {}).get('results') or []
            if not ok:
                continue
            known = {self.key(n) for n in self.alias_names(self._alias_art, artist)}
            known |= {self.key(n) for n in (self.cache['artists'].get(self.key(artist)) or {}).get('al', [])}
            hit = parse_itunes(results, title, artist, t2s, known, song_context=_s(s.get('comment')))
            entry = {'ts': int(self.now()), 'v': TRACK_CACHE_V}
            if hit:
                entry.update(hit)
                self.stats['itunes_hits'] += 1
            self.cache['tracks'][track_key(title, artist, t2s)] = entry
            for uid in g['uids']:
                apply_track(by_uid[uid], recs[uid], hit)


# ---------------------------------------------------------------------------
# CLI

def _uids(catalog):
    return {_s(s.get('uid') or s.get('id')) for s in (catalog or {}).get('songs') or [] if isinstance(s, dict)} - {''}


def new_song_uids(catalog, prev_catalog):
    """UIDs in catalog that prev_catalog doesn't list."""
    return _uids(catalog) - _uids(prev_catalog)


def main(argv=None):
    ap = argparse.ArgumentParser(description=__doc__.split('\n')[0])
    ap.add_argument('--catalog', default='catalog/community.json')
    ap.add_argument('--out', default='catalog/search-index.json')
    ap.add_argument('--cache', default=None, help='enrich-cache.json (read, then rewritten)')
    ap.add_argument('--aliases', default=str(REPO / 'js/data/aliases.json'))
    ap.add_argument('--cjk', default=str(REPO / 'js/data/cjk-readings.json'))
    ap.add_argument('--max-lookups', type=int, default=0, help='network requests allowed this run (0 = cache only)')
    ap.add_argument('--timeout', type=float, default=15)
    ap.add_argument('--prev-catalog', default=None,
                    help='the previous community.json: songs not in it are looked up first')
    ap.add_argument('--no-libs', action='store_true', help='ignore pykakasi / fugashi / pypinyin even if installed')
    ap.add_argument('--quality', default=None,
                    help='quality.json from rate.mjs: .dtx #ARTIST / #GENRE fill songs missing them')
    ap.add_argument('--bemaniwiki', action='store_true',
                    help="refresh BEMANIWiki's song lists when the cached ones are over a month old")
    a = ap.parse_args(argv)

    catalog = load_json(a.catalog)
    if not isinstance(catalog, dict) or not isinstance(catalog.get('songs'), list):
        print(f'enrich: {a.catalog} has no songs', file=sys.stderr)
        return 1
    cjk = load_json(a.cjk, {}) or {}
    if not cjk:
        print(f'enrich: warning: no CJK readings at {a.cjk}', file=sys.stderr)
    aliases = load_json(a.aliases, {}) or {}
    cache = load_json(a.cache, None) if a.cache else None

    new_uids = None
    prev = load_json(a.prev_catalog, None) if a.prev_catalog else None
    if isinstance(prev, dict) and isinstance(prev.get('songs'), list):
        new_uids = new_song_uids(catalog, prev)
        print(f'enrich: {len(new_uids)} songs new since {a.prev_catalog}', file=sys.stderr)

    quality = load_json(a.quality, None) if a.quality else None
    if a.quality and not isinstance(quality, dict):
        print(f'enrich: warning: no usable quality index at {a.quality}', file=sys.stderr)
        quality = None

    t0 = time.time()
    en = Enricher(cjk=cjk, aliases=aliases, cache=cache, use_libs=not a.no_libs, timeout=a.timeout)
    libs = ', '.join(sorted(en.readings.libs)) or 'none (cjk-readings.json fallback)'
    print(f'enrich: optional libs: {libs}', file=sys.stderr)
    index = en.run(catalog, max_lookups=max(0, a.max_lookups), new_uids=new_uids, quality=quality,
                   refresh_wiki=a.bemaniwiki)
    write_json_atomic(a.out, index)
    if a.cache:
        write_json_atomic(a.cache, en.cache)
    st = en.stats
    print(f"enrich: {st['songs']} song entries, {st['artists']} artist entries "
          f"({Path(a.out).stat().st_size} bytes) in {time.time() - t0:.1f}s; "
          f"dtx ar={st['quality_ar']} gn={st['quality_gn']}; bemaniwiki ar={st['wiki_ar']}; "
          f"backfilled ar={st['inferred_ar']} gn={st['inferred_gn']} ab={st['inferred_ab']},cached ar={st['cache_ar']} gn={st['cache_gn']}; "
          f"requests mb={st['mb_calls']} (hits {st['mb_hits']}) itunes={st['itunes_calls']} (hits {st['itunes_hits']}); "
          f"cache {len(en.cache['artists'])} artists / {len(en.cache['tracks'])} tracks", file=sys.stderr)
    return 0


if __name__ == '__main__':
    sys.exit(main())
