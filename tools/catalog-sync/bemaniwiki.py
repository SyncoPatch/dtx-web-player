"""Artists of official GITADORA / DrumMania songs, from the song lists on BEMANIWiki 2nd.

APPROVED's official packs name their files by title only. https://bemaniwiki.com/ lists title and
artist for every version, so enrich.py --bemaniwiki reads those tables (about 55 pages, one per
second, at most once per REFRESH_S) into enrich-cache.json and looks the missing artists up there.

    rows: [[title, artist, [release, ...], listings], ...]      e.g. ["Vertigo", "Sis Bond Chit", ["v4"], 12]

The lists of older songs are divided by the release a song first appeared in, like APPROVED's packs,
so a pack's titles are matched against that release's own songs first.

Standard library only."""
from __future__ import annotations

import html
import re
import time
import unicodedata
import urllib.parse
import urllib.request
from collections import defaultdict
from difflib import SequenceMatcher

BASE = 'https://bemaniwiki.com/'
INDEX_URL = BASE + 'index.php?cmd=list'
UA = 'Mozilla/5.0 (compatible; DTXCatalogSync/1.0)'
DELAY = 1.0
REFRESH_S = 30 * 86400
MAX_FAILS = 3           # consecutive errors before giving up for this run
MIN_PAGES = 0.8         # share of the lists that must load before they replace the cached ones
VERSION = 1

LIST_PAGE_RE = re.compile(r'^((?:CS )?(?:GITADORA|GuitarFreaks).*?/(?:新曲|旧曲|削除曲|収録曲)リスト)$', re.I)
# Packs of official charts; other games' packs (beatmania IIDX, …) are not in these lists.
OFFICIAL_PACK_RE = re.compile(r"gitadora|drum\s*mania|guitar\s*freaks|gf\s*/?\s*dm|ee' ?mall", re.I)


_GITADORA = ('overdrive', 'triboostreevolve', 'triboost', 'matixx', 'exchain', 'nexage', 'highvoltage', 'fuzzup',
             'galaxywavedelta', 'galaxywave')


def release_key(name):
    """One id for a release however it is written: "DrumMania V4", "GuitarFreaksV4＆DrumManiaV4", "GFV4&DMV4"
    -> 'v4'; "drummania 5thMIX", "GF6th&dm5th" -> 'dm5'; "GITADORA Tri-Boost" -> 'triboost'. '' when it is none."""
    n = unicodedata.normalize('NFKC', name).lower()
    if 'アプリ' in n or n.startswith('cs '):
        return ''
    n = re.sub(r'[^a-z0-9]', '', n)
    if n.startswith('eemall'):
        return 'eemall'
    if n.startswith('gitadora'):
        rest = n[len('gitadora'):]
        return 'gitadora' if not rest else rest if rest in _GITADORA else ''
    m = re.match(r'(?:(?:gf|guitarfreaks).*?)?(?:dm|drummania)(?:(v|xg)(\d?)|(\d+)(?:st|nd|rd|th)|$)', n)
    if m:
        return m.group(1) + m.group(2) if m.group(1) else f"dm{m.group(3) or 1}"
    return 'gf1' if re.match(r'(?:gf|guitarfreaks)1st', n) else ''


def http_text(url, timeout=30):
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 — fixed https host
        return r.read().decode('utf-8', 'replace')


# ---- reading ----

def _text(h):
    h = re.sub(r'(?is)<a\b[^>]*class="note_super"[^>]*>.*?</a>', '', h)    # footnote marks
    t = html.unescape(re.sub(r'<[^>]+>', '', re.sub(r'(?i)<br\s*/?>', ' ', h))).replace('&heart;', '♥')     # not a real entity
    return re.sub(r'\s+', ' ', re.sub(r'\*\d+$', '', t.strip())).strip()


def list_pages(index_html):
    """The wiki's page index -> [(page name, url)] of every GITADORA / GuitarFreaks & DrumMania song list."""
    out = {}
    for href, label in re.findall(r'<a href="([^"]+)"[^>]*>(.*?)</a>', index_html, re.S):
        m = LIST_PAGE_RE.match(_text(label))
        if m:
            out.setdefault(urllib.parse.urljoin(BASE, html.unescape(href)), unicodedata.normalize('NFKC', m.group(1)))
    return [(game, url) for url, game in out.items()]


def _grid(table_html):
    """A table's rows as {column: cell text}, with rowspan / colspan cells repeated in every place
    they cover. Repeated cells are the same (id, text) tuple, so a section row is recognizable."""
    held, cell_id = {}, 0       # column -> [rows left, cell]
    for row in re.findall(r'(?is)<tr\b[^>]*>(.*?)</tr>', table_html):
        cells = {}
        for c in list(held):
            cells[c] = held[c][1]
            held[c][0] -= 1
            if not held[c][0]:
                del held[c]
        col = 0
        for attrs, body in re.findall(r'(?is)<t[dh]\b([^>]*)>(.*?)</t[dh]>', row):
            span = {k.lower(): int(v) for k, v in re.findall(r'(?i)(rowspan|colspan)="(\d+)"', attrs)}
            while col in cells:
                col += 1
            cell_id += 1
            cell = (cell_id, _text(body))
            for c in range(col, col + max(1, span.get('colspan', 1))):
                cells[c] = cell
                if span.get('rowspan', 1) > 1:
                    held[c] = [span['rowspan'] - 1, cell]
        yield cells


def parse_song_lists(page_html, page_name=''):
    """[(title, artist, release)] from every table with 曲名 and アーティスト columns. release: the page's own
    for a new-song list, else the one named by the section row above the song ('' when unknown)."""
    out = []
    is_new = page_name.endswith('/新曲リスト')
    page_release = release_key(page_name.split('/')[0]) if is_new else ''
    for table in re.findall(r'(?is)<table\b.*?</table>', page_html):
        ti = ai = None
        release = page_release
        for cells in _grid(table):
            at = {text: c for c, (_, text) in sorted(cells.items())}    # last column of a colspan
            if '曲名' in at and 'アーティスト' in at:
                ti, ai = at['曲名'], at['アーティスト']
                continue
            if not is_new and len(set(cells.values())) == 1:
                release = release_key(cells[0][1])      # a section row: "GuitarFreaks & DrumMania V4"
            if ti is None or ti not in cells or ai not in cells or cells[ti] == cells[ai]:
                continue        # before the header, or a section row
            title = cells[ti][1]
            # "HIGH and MIGHTY COLOR（版権）": the license note is not part of the name
            artist = re.sub(r'\s*[（(](?:版権|提供|移植)[^）)]*[）)]\s*$', '', cells[ai][1])
            # "(YOASOBI)": an in-game cover, credited to the original artist
            artist = re.sub(r'^[（(]([^（()）]+)[）)]$', r'\1', artist).strip()
            if title and re.search(r'[^\W_]', artist):
                out.append((title, artist, release))
    return out


def fetch_rows(get=None, sleep=time.sleep, log=print, timeout=30):
    """Every song list -> rows, or None when the wiki can't be read (the caller keeps what it has)."""
    get = get or http_text
    try:
        pages = list_pages(get(INDEX_URL, timeout))
    except Exception as e:  # noqa: BLE001 — optional source
        log(f'  bemaniwiki: page index: {e}')
        return None
    songs, ok, fails = {}, 0, 0
    for name, url in pages:
        sleep(DELAY)
        try:
            found = parse_song_lists(get(url, timeout), name)
        except Exception as e:  # noqa: BLE001
            log(f'  bemaniwiki: {name}: {e}')
            fails += 1
            if fails >= MAX_FAILS:
                break
            continue
        fails = 0
        ok += 1
        for title, artist, release in found:
            row = songs.setdefault((title, artist), [title, artist, [], 0])
            row[3] += 1
            if release and release not in row[2]:
                row[2].append(release)
    if not songs or ok < MIN_PAGES * len(pages):
        log(f'  bemaniwiki: only {ok} of {len(pages)} lists loaded, not used')
        return None
    log(f'  bemaniwiki: {len(songs)} title / artist pairs from {ok} lists')
    return list(songs.values())


def is_stale(cached, now):
    return (not isinstance(cached, dict) or cached.get('v') != VERSION or not cached.get('rows')
            or now - float(cached.get('ts') or 0) >= REFRESH_S)


# ---- matching ----

_EDITION = re.compile(r'[\s(（\-~～]*\bGITADORA\s*(?:ver(?:sion|\.)?|edition|style)[\s)）\-~～]*$', re.I)
_FEAT = re.compile(r'\s*[(（]?\b(?:feat|ft)\b.*$', re.I)
_TEAM = re.compile(r'\s*BEMANI\s*Sound\s*Team\s*', re.I)


def _title_forms(title):
    """The title, then without "GITADORA ver." and "feat. …"."""
    t = unicodedata.normalize('NFKC', title).replace('_', ' ')
    short = _EDITION.sub('', t)
    return [f for f in dict.fromkeys((t, short, _FEAT.sub('', short))) if f.strip()]


def loose_romaji(key):
    """One spelling for romanizations of the same reading: "kiseki wo" / "kisekio", "Jouro" / "Joro"."""
    for a, b in (('ou', 'o'), ('ei', 'e'), ('tch', 'cch'), ('dzu', 'zu'), ('wo', 'o'), ('jy', 'j'), ('mp', 'np'), ('mb', 'nb')):
        key = key.replace(a, b)
    return re.sub(r'(.)\1+', r'\1', key)


# "(CLASSIC)", "(GF専用)", "(Long Version)(DM:4th)": the same song listed again
_RELISTED = re.compile(r'\s*\((?:CLASSIC|GF専用|DM専用|チャレンジ|EXTRA|ENCORE|LONG|Long Version|(?:DM|GF)\s*:\s*\w+)\)', re.I)
_PARTS = re.compile(r'[~〜"「。、]|(?<=.)\s*-(?=\S)|(?<=\S)-(?:\s|$)')       # "title ～subtitle～", "title -subtitle-"
_KATAKANA = re.compile('[ァ-ヺ]')
_SOUNDS = (('tch', 't'), ('sch', 's'), ('ck', 'k'), ('ch', 't'), ('sh', 's'), ('ts', 't'), ('th', 's'), ('ph', 'f'),
           ('gh', 'g'), ('qu', 'k'), ('x', 'ks'))


def consonants(key, soft_g=False):
    """What an English word and its katakana share: "bluebird" and "buruubaado" -> 'brbd'."""
    if soft_g:                                  # "angel" / "enjeru"
        key = re.sub('g(?=[eiy])', 'j', key)
    key = re.sub(r'(.)\1+', r'\1', key)
    for a, b in _SOUNDS:
        key = key.replace(a, b)
    key = re.sub('c(?=[eiy])', 's', key)
    key = re.sub('r(?![aeiouy])', '', key)      # "bird" / "baado"
    return re.sub('[^a-z0-9]|[aeiouwy]', '', key.translate(str.maketrans('cqvlzjm', 'kkbrssn')))


# Checked by hand: titles no rule here can match. release -> {the pack's title: the wiki's}
SAME_SONG = {
    'dm7': {'Meilidejiaxiang': '美丽的家乡'},
    'eemall': {'Munagoto no Umi': '空言の海', 'Neji no Hito': '螺子之人'},
    'v2': {'Minamikaze': '南風', 'ShinkofukaTION': '￥真超深TION￥'},
    'v3': {'Arche': 'αρχη'},
    'v5': {'Colorful Pastel': 'からふるぱすてる', 'May Day': 'メーデー'},
    'v6': {'Kimikagesou': '君影草'},
    'xg': {'Kimi o Mamotte Kimi o Aishite': '君を守って 君を愛して'},
    'xg2': {'Joyful': 'じょいふる'},
    'xg3': {'Some Like It Hot': 'サムライハート(Some Like It Hot!!)'},
    'overdrive': {'Uohi ni nobori kagayohite': '魚氷に上り 耀よひて'},
    'triboost': {'Irodori': '彩', 'Kei': '京', 'Kyouki Musamasa': '狂鬼村正', 'Tawamure panda': '遊戯大熊猫',
                 'Yuuzutsu no susukino to kiyu': '夕星の芒野と消ゆ'},
    'triboostreevolve': {'Mizutori': '瑞鳥', 'Oboro': '朧'},
    'matixx': {'Charles': 'シャルル'},
    'exchain': {'Batsubatsu Keikoku': '××警告', 'E minor eleven': '全弦開放(イーマイナーイレブン)',
                'Oh My Lovely Sweety Darling': 'おーまい！らぶりー！すうぃーてぃ！だーりん！'},
    'nexage': {'Gurenge': '紅蓮華', 'Sadame': '運命', 'Soranaki': '天泣'},
    'highvoltage': {'Itetsu no Pride': '鋳鉄の檻', 'Murasakibana': '斑咲花', 'Tokoshie': '永'},
    'fuzzup': {'Fireball Bumble Bee': 'Fireball', 'Zouka no kanbase': '造花の貌'},
    'galaxywave': {'Zanzou ni Tsunagi': '残像ニ繋ガレタ追憶ノHIDEAWAY'},
    'galaxywavedelta': {'Ryuu Ginzureba Kumo Okori': '龍吟雲起 虎嘯風生 feat. Nana Takahashi / 709sec.', 'VENOM': 'VENΦM'},
}

# Artists confirmed by hand where the wiki names two, or lacks the song. release -> {the pack's title: artist}
KNOWN_ARTIST = {
    'dm9': {'SA-DA-ME': 'good-cool feat. すわひでお'},
    'xg2': {'Okuru Kotoba': 'FLOW'},        # 贈る言葉, covered by PON
}


def _alike(a, b):
    return SequenceMatcher(None, a, b, autojunk=False).ratio()


NEAR, NEAR_LEAD = 0.75, 0.1      # how alike a near match is, and how far ahead of the next song
LEFT = 0.7                       # the same among the songs that are left over in a release


class SongArtists:
    """fill(pack, titles) -> {title: artist}. key: enrich.key_of; romaji: text -> romaji or None;
    close: do two keys differ only by a typo? readings: text -> [other romanizations]."""

    def __init__(self, rows, key, romaji, close, readings=None):
        self.key, self.close, self.romaji, self.readings = key, close, romaji, readings
        self.names = [_RELISTED.sub('', unicodedata.normalize('NFKC', row[0])) for row in rows]
        self.rows = [(artist, frozenset(releases), n) for _, artist, releases, n in rows]
        self.titles = [key(_title_forms(row[0])[-1]) for row in rows]
        self.exact, self.roman = defaultdict(list), defaultdict(list)       # form -> [row number]
        self.forms = []                                                     # row number -> loose romaji forms
        for i, row in enumerate(rows):
            forms = _title_forms(row[0])
            for f in forms:
                self._add(self.exact, key(f), i)
            self.forms.append([k for k in dict.fromkeys(loose_romaji(key(romaji(f) or f)) for f in forms) if k])
            for k in self.forms[-1]:
                self._add(self.roman, k, i)

    @staticmethod
    def _add(table, k, i):
        if k and i not in table[k]:
            table[k].append(i)

    def _artist_key(self, a):
        return self.key(_TEAM.sub('', a)) or self.key(a)

    def _same(self, a, b):
        return a == b or (min(len(a), len(b)) >= 3 and (a in b or b in a)) or self.close(a, b)

    def _pick(self, found, release):
        """The one artist these rows agree on, as most lists write it. Songs of the pack's own release
        decide first; two different songs with the same title give None."""
        own = [i for i in found if release in self.rows[i][1]]
        found = sorted(own or found, key=lambda i: -self.rows[i][2])
        artist, _, listings = self.rows[found[0]]
        best = self._artist_key(artist)
        other = [i for i in found if not self._same(self._artist_key(self.rows[i][0]), best)]
        if not other:
            return artist
        # One title in one release is one song, so this is スピッツ / SPITZ: take the usual spelling.
        if own and len({self.titles[i] for i in found}) == 1 and listings >= 2 * self.rows[other[0]][2]:
            return artist
        return None

    def _known(self, name, release):
        """The release's rows for a title in SAME_SONG."""
        return [i for i, r in enumerate(self.rows) if release in r[1] and self.key(self.names[i]) == name] if name else []

    def _find(self, title, release):
        """Rows with this title, by spelling, then by reading (a short reading only within the release)."""
        forms = _title_forms(title)
        for f in forms:
            if self.exact.get(self.key(f)):
                return self.exact[self.key(f)]
        for f in forms:
            k = loose_romaji(self.key(f))
            found = self.roman.get(k) or []
            own = [i for i in found if release in self.rows[i][1]]
            if own or (len(k) >= 4 and found):
                return own or found
        return []

    def _nearest(self, title, rows):
        """The row numbers of the one song in `rows` spelled most like the title, or []."""
        forms = [k for k in (loose_romaji(self.key(f)) for f in _title_forms(title)) if len(k) >= 5]
        scored = defaultdict(list)
        for i in rows:
            score = max((_alike(a, b) for a in forms for b in self.forms[i]), default=0)
            scored[self.forms[i][0] if self.forms[i] else i].append((score, i))
        ranked = sorted(((max(v)[0], [i for _, i in v]) for v in scored.values()), reverse=True)
        if not ranked or ranked[0][0] < NEAR or (len(ranked) > 1 and ranked[0][0] - ranked[1][0] < NEAR_LEAD):
            return []
        return ranked[0][1]

    def _left_forms(self, i):
        """(romanized forms, consonants of the forms with katakana) of a row, subtitles split off."""
        name, roman, sounds = self.names[i], [], []
        for f in dict.fromkeys(_title_forms(name) + [p.strip() for p in _PARTS.split(name) if p.strip()]):
            keys = [self.key(r) for r in [self.romaji(f) or f, *(self.readings(f) if self.readings else [])]]
            roman += [loose_romaji(k) for k in keys]
            if len(_KATAKANA.findall(f)) >= 3:
                sounds.append(consonants(keys[0]))
        return [r for r in roman if len(r) >= 3], [c for c in sounds if c]

    def _left_score(self, title, forms):
        roman, sounds = forms
        best = 0
        for k in (self.key(f) for f in _title_forms(title)):
            a = loose_romaji(k)
            for b in roman:
                best = max(best, _alike(a, b) if len(a) >= 5 else a == b)
                if len(a) >= 10 and len(b) > len(a) + 3:        # the pack often cuts a long title
                    best = max(best, 0.97 * _alike(a, b[:len(a)]))
            for c in {consonants(k), consonants(k, True)}:
                for b in sounds:
                    if c[:1] == b[0] and (len(c) >= 4 or (c == b and len(c) >= 2)):
                        best = max(best, 0.98 * _alike(c, b))
        return best

    def _pair_left(self, titles, rows):
        """{title: row numbers} for the titles and songs of a release that nothing else matched. The surest
        pair goes first and leaves the pool; each side must prefer the other by NEAR_LEAD."""
        songs = defaultdict(list)
        for i in rows:
            songs[self.key(self.names[i])].append(i)
        forms = {i: self._left_forms(i) for i in rows}
        score = {(t, s): max(self._left_score(t, forms[i]) for i in v) for t in titles for s, v in songs.items()}
        out, titles, left = {}, list(titles), list(songs)
        while titles and left:
            sure = []
            for t in titles:
                s = max(left, key=lambda x: score[t, x])
                rival = max([score[t, x] for x in left if x != s] + [score[x, s] for x in titles if x != t], default=0)
                if score[t, s] >= LEFT and score[t, s] - rival >= NEAR_LEAD:
                    sure.append((score[t, s], t, s))
            if not sure:
                break
            _, t, s = max(sure)
            out[t] = songs[s]
            titles.remove(t)
            left.remove(s)
        return out

    def fill(self, pack, titles):
        """titles: every title of the pack, so songs that match by name are out of the way before the
        rest are compared with what is left of the release."""
        release = release_key(pack)
        same = {self.key(t): self.key(name) for t, name in SAME_SONG.get(release, {}).items()}
        found = {t: self._known(same.get(self.key(t)), release) or self._find(t, release) for t in titles}

        def unclaimed():
            taken = {k for rows in found.values() for i in rows for k in (*self.forms[i], self.key(self.names[i]))}
            return [i for i, r in enumerate(self.rows)
                    if release and release in r[1] and not taken & {*self.forms[i], self.key(self.names[i])}]

        left = unclaimed()
        found.update({t: self._nearest(t, left) for t, rows in found.items() if not rows})
        found.update(self._pair_left([t for t, rows in found.items() if not rows], unclaimed()))
        picked = {t: self._pick(rows, release) for t, rows in found.items() if rows}
        known = {self.key(t): artist for t, artist in KNOWN_ARTIST.get(release, {}).items()}
        picked.update({t: known[self.key(t)] for t in titles if self.key(t) in known})
        return {t: artist for t, artist in picked.items() if artist}
