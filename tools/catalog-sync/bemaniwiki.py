"""Artists of official GITADORA / DrumMania songs, from the song lists on BEMANIWiki 2nd.

APPROVED's official packs name their files by title only. https://bemaniwiki.com/ lists title and
artist for every version, so enrich.py --bemaniwiki reads those tables (about 55 pages, one per
second, at most once per REFRESH_S) into enrich-cache.json and looks the missing artists up there.

    rows: [[title, artist, [game, ...]], ...]      e.g. ["Vertigo", "Sis Bond Chit", ["GuitarFreaksV4&DrumManiaV4"]]

Standard library only."""
from __future__ import annotations

import html
import re
import time
import unicodedata
import urllib.parse
import urllib.request
from collections import defaultdict

BASE = 'https://bemaniwiki.com/'
INDEX_URL = BASE + 'index.php?cmd=list'
UA = 'Mozilla/5.0 (compatible; DTXCatalogSync/1.0)'
DELAY = 1.0
REFRESH_S = 30 * 86400
MAX_FAILS = 3           # consecutive errors before giving up for this run
MIN_PAGES = 0.8         # share of the lists that must load before they replace the cached ones
VERSION = 1

LIST_PAGE_RE = re.compile(r'^((?:CS )?(?:GITADORA|GuitarFreaks).*?)/(?:新曲|旧曲|削除曲|収録曲)リスト$', re.I)
# Packs of official charts; other games' packs (beatmania IIDX, …) are not in these lists.
OFFICIAL_PACK_RE = re.compile(r"gitadora|drum\s*mania|guitar\s*freaks|gf\s*/?\s*dm|ee' ?mall", re.I)


def http_text(url, timeout=30):
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    with urllib.request.urlopen(req, timeout=timeout) as r:  # noqa: S310 — fixed https host
        return r.read().decode('utf-8', 'replace')


# ---- reading ----

def _text(h):
    h = re.sub(r'(?is)<a\b[^>]*class="note_super"[^>]*>.*?</a>', '', h)    # footnote marks
    t = html.unescape(re.sub(r'<[^>]+>', '', re.sub(r'(?i)<br\s*/?>', ' ', h)))
    return re.sub(r'\s+', ' ', re.sub(r'\*\d+$', '', t.strip())).strip()


def list_pages(index_html):
    """The wiki's page index -> [(game, url)] of every GITADORA / GuitarFreaks & DrumMania song list."""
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


def parse_song_lists(page_html):
    """[(title, artist)] from every table with 曲名 and アーティスト columns."""
    out = []
    for table in re.findall(r'(?is)<table\b.*?</table>', page_html):
        ti = ai = None
        for cells in _grid(table):
            at = {text: c for c, (_, text) in sorted(cells.items())}    # last column of a colspan
            if '曲名' in at and 'アーティスト' in at:
                ti, ai = at['曲名'], at['アーティスト']
                continue
            if ti is None or ti not in cells or ai not in cells or cells[ti] == cells[ai]:
                continue        # before the header, or a section row ("2026/04/22配信")
            title = cells[ti][1]
            # "HIGH and MIGHTY COLOR（版権）": the license note is not part of the name
            artist = re.sub(r'\s*[（(](?:版権|提供|移植)[^）)]*[）)]\s*$', '', cells[ai][1])
            # "(YOASOBI)": an in-game cover, credited to the original artist
            artist = re.sub(r'^[（(]([^（()）]+)[）)]$', r'\1', artist).strip()
            if title and re.search(r'[^\W_]', artist):
                out.append((title, artist))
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
    for game, url in pages:
        sleep(DELAY)
        try:
            found = parse_song_lists(get(url, timeout))
        except Exception as e:  # noqa: BLE001
            log(f'  bemaniwiki: {game}: {e}')
            fails += 1
            if fails >= MAX_FAILS:
                break
            continue
        fails = 0
        ok += 1
        for title, artist in found:
            games = songs.setdefault((title, artist), [])
            if game not in games:
                games.append(game)
    if not songs or ok < MIN_PAGES * len(pages):
        log(f'  bemaniwiki: only {ok} of {len(pages)} lists loaded, not used')
        return None
    log(f'  bemaniwiki: {len(songs)} title / artist pairs from {ok} lists')
    return [[t, a, g] for (t, a), g in songs.items()]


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
    for a, b in (('ou', 'o'), ('ei', 'e'), ('tch', 'cch'), ('dzu', 'zu'), ('wo', 'o')):
        key = key.replace(a, b)
    return re.sub(r'(.)\1+', r'\1', key)


class SongArtists:
    """lookup(title, pack) -> artist or None. key: enrich.key_of; romaji: text -> romaji or None;
    close: do two keys differ only by a typo?"""

    def __init__(self, rows, key, romaji, close):
        self.key, self.close = key, close
        self.exact, self.roman = defaultdict(list), defaultdict(list)
        for title, artist, games in rows:
            row = (artist, frozenset(key(g) for g in games))
            for f in _title_forms(title):
                self._add(self.exact, key(f), row)
                self._add(self.roman, loose_romaji(key(romaji(f) or f)), row)

    @staticmethod
    def _add(table, k, row):
        if k and row not in table[k]:
            table[k].append(row)

    def _artist_key(self, a):
        return self.key(_TEAM.sub('', a)) or self.key(a)

    def _same(self, a, b):
        return a == b or (min(len(a), len(b)) >= 3 and (a in b or b in a)) or self.close(a, b)

    def _pick(self, rows, pack_key):
        """The one artist these rows agree on. The pack's own game decides first; two different
        songs with the same title give None."""
        own = [r for r in rows if any(g.endswith(pack_key) for g in r[1])]
        rows = sorted(own or rows, key=lambda r: -len(r[1]))
        best = self._artist_key(rows[0][0])
        return rows[0][0] if all(self._same(self._artist_key(a), best) for a, _ in rows[1:]) else None

    def lookup(self, title, pack):
        pack_key = self.key(pack)
        for f in _title_forms(title):
            k = self.key(f)
            if self.exact.get(k):
                return self._pick(self.exact[k], pack_key)
        for f in _title_forms(title):
            k = loose_romaji(self.key(f))
            if len(k) >= 4 and self.roman.get(k):
                return self._pick(self.roman[k], pack_key)
        return None
