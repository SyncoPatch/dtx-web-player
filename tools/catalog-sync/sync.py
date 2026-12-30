#!/usr/bin/env python3
"""Build the DTX Web Player community catalog (catalog/community.json).

Zero-mirror static indexer: reads public community sources (Google Sheets,
Blogger feeds, public Google Drive / OneDrive / MEGA / MediaFire folders,
archive.org items, Hapadona, Jumprocks, FC2 blogs, static link pages) and
writes one compact JSON index that js/catalog.js `parseJsonCatalog` reads.
Nothing is downloaded or re-hosted; every song keeps its original link.

Python 3.10+, standard library only.

    python3 tools/catalog-sync/sync.py --out build-catalog/community.json \
        --prev prev-community.json [--only furukon,azd] [--timeout 30] [--full-blogs]

Schema note: the per-source status list is written as "sourceStatus", not
"sources" -- a top-level "sources" array makes parseJsonCatalog treat the
file as a meta-index and ignore "songs".
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import html
import io
import json
import re
import sys
import time
import unicodedata
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile
from datetime import datetime, timezone
from pathlib import Path

UA = 'Mozilla/5.0 (compatible; DTXCatalogSync/1.0)'
DEFAULT_TIMEOUT = 30
DRIVE_DELAY = 0.25
DRIVE_MAX_DEPTH = 4
BLOG_PAGE = 150

# ---- sources ----

def _with_pack(s, pack, pack_kind):
    """A single-pack source (one game release / one album): every song is in `pack`."""
    if pack:
        s['pack'] = pack
        s['packKind'] = pack_kind or 'pack'
    return s


def _drive(id_, folder, charter, genre='', name=None, pack=None, packKind=None):  # noqa: N803 — source key name
    return _with_pack({'id': id_, 'name': name or charter, 'type': 'gdrive-folder', 'folderId': folder,
                       'charter': charter, 'genre': genre}, pack, packKind)


def _onedrive(id_, url, charter, genre='', name=None, songFolders=False, pack=None, packKind=None):  # noqa: N803
    s = {'id': id_, 'name': name or charter, 'type': 'onedrive-folder', 'url': url, 'charter': charter,
         'genre': genre}
    if songFolders:
        s['songFolders'] = True  # every root sub-folder is one loose song folder
    return _with_pack(s, pack, packKind)


def _mega(id_, url, charter, genre='', name=None):
    return {'id': id_, 'name': name or f'{charter} (MEGA)', 'type': 'mega-folder', 'url': url, 'charter': charter,
            'genre': genre}


def _mediafire(id_, folder_key, charter, name=None, genre=''):
    return {'id': id_, 'name': name or charter, 'type': 'mediafire-folder', 'folderKey': folder_key,
            'charter': charter, 'genre': genre}


def _fc2(id_, base_url, charter, name=None):
    return {'id': id_, 'name': name or f'{charter} (FC2 Blog)', 'type': 'fc2-blog', 'baseUrl': base_url,
            'charter': charter}


SOURCES = [
    {'id': 'furukon', 'name': 'Furukon Simfiles', 'type': 'google-sheet',
     'spreadsheetId': '1YVuBrIXrRFgKbXQ1uz95bMiQCka-sbmuVNcudELhC3A', 'homepage': 'https://dtx.furukon.com/',
     'assetBaseUrl': 'https://dtx.furukon.com/uploads/', 'charter': 'Furukon', 'reverseOrder': True},
    {'id': 'azd', 'name': 'AZD-', 'type': 'google-sheet',
     'spreadsheetId': '191Qg4-03aUwPPFuoYKkK0hRa01n6-_Y3rJpbPy-TrZ4', 'charter': 'AZD-'},
    {'id': 'yuunagi', 'name': 'yuunagi', 'type': 'google-sheet', 'mode': 'xlsx',
     'spreadsheetId': '1vAyOOncjKoWLU3cySvN2IrRfv9XAtiGvxt0NOh0Hzr8', 'charter': 'yuunagi'},
    {'id': 'subpardtx', 'name': 'OKTO (subparDTX)', 'type': 'google-sheet', 'mode': 'xlsx',
     'spreadsheetId': '1VWcidDURlr5Xqrzii_MQOWsem7tntNp0ypRdZGp7WZ8', 'charter': 'subparDTX'},
    {'id': 'noisymaker22', 'name': 'noisymaker22', 'type': 'google-sheet', 'mode': 'xlsx',
     'spreadsheetId': '1uQOcgFekyeYn72PGI65PSfFjatKL1JZ44dPVkEhM0dA', 'charter': 'noisymaker22'},

    {'id': 'approved', 'name': 'APPROVED', 'type': 'blogspot', 'host': 'approvedtx.blogspot.com',
     'charter': 'APPROVED', 'titleFormat': 'title/artist'},
    {'id': 'dulcedemamon', 'name': 'Dulce de Mamon.', 'type': 'blogspot', 'host': 'dulcedemamon.blogspot.com',
     'charter': 'Dulce de Mamon.', 'titleFormat': 'artist-title'},
    {'id': 'bvg', 'name': 'BlindedVanguard573', 'type': 'blogspot', 'host': 'bvgdtxshowcase.blogspot.com',
     'charter': 'BlindedVanguard573', 'titleFormat': 'artist-title', 'bareLevel': 'ext'},
    {'id': 'favor', 'name': 'Favor', 'type': 'blogspot', 'host': 'favordtx.blogspot.com',
     'charter': 'Favor', 'titleFormat': 'artist-title'},

    _drive('approved-fuzzup', '1qVmYLw_klpGRwTKSTgN50Ki-aQ6rzpW8', 'APPROVED', 'GITADORA FUZZ-UP', 'APPROVED — GITADORA FUZZ-UP',
           pack='GITADORA FUZZ-UP', packKind='game'),
    _drive('approved-gw', '1gwawpeT8o6peiVu2O_3VjW8B4aGhMJdm', 'APPROVED', 'GITADORA GALAXY WAVE', 'APPROVED — GITADORA GALAXY WAVE',
           pack='GITADORA GALAXY WAVE', packKind='game'),
    _drive('approved-gwd', '1wmJtoNqpuBl1JqHG47CIP0rEOy_jjz3e', 'APPROVED', 'GITADORA GALAXY WAVE DELTA', 'APPROVED — GITADORA GALAXY WAVE DELTA',
           pack='GITADORA GALAXY WAVE DELTA', packKind='game'),
    _drive('raelin30', '1ZX6LMH-Irih6EGRyATWgtBaB6o0BodiE', 'Raelin30'),
    _drive('ishiinu', '12GGDSc3P5188RbP-nU12mMHYwbiSHP6B', 'いしいぬ'),
    _drive('hskuraki', '1NQ5gpRsQnku1_MbbxbM-W363q7l6gZHj', 'hskuraki'),
    _drive('bon', '144sLarEa6uOqnByjOJtq_Pm2D811D-aL', 'ぼん'),
    _drive('octopuscalvin', '13hn5x50EYxp2D_CebNWv-ZhAaWCtJ2gn', 'octopuscalvin'),
    _drive('subpardtx-drive', '12Shewp6QoQ4Yt0NPvq7h6gmV_M3PTwCq', 'subparDTX', name='OKTO (subparDTX) Drive'),
    _drive('favor-drive', '1VTun8b0nmw4Fv3DegWZvv788x5oV_Ol8', 'Favor', name='Favor Drive'),
    _drive('nero', '1gSsPRJm2R4AT6GiuaMntlld96gimndTA', 'nero'),
    _drive('sumbuddy', '1zjQd-q5sctZv_-7-X0LFZ0LvxoIAF0og', 'Sumbuddy'),
    _drive('sumbuddy-somewhere', '1A9AZ5QzjC3f3E8FGn04EJijH83MIremE', 'Sumbuddy', 'Origami Angel - Somewhere City', 'Sumbuddy — Somewhere City',
           pack='Origami Angel - Somewhere City', packKind='album'),
    _drive('sumbuddy-okc', '1xBysvocyhsFyoP5wMw3svXBQWBLrxTsC', 'Sumbuddy', 'Radiohead - OK Computer', 'Sumbuddy — OK Computer',
           pack='Radiohead - OK Computer', packKind='album'),
    _drive('yal', '1CDcahUcOLjGB69Cnz7yf3oiuVQImHtd_', 'yal'),
    _drive('ryokucha', '1slDn9ThvEJfNpnFCAHkZYyu4U3S-jqDu', '緑茶シンドローム'),
    _drive('itsxosm', '1jkxxWprEr0hwMPsSJ04rVSTV63hDBFkw', 'itsxosm', 'Rock Band / C3'),
    _drive('theawkwardtofu', '1etGXzcNoS_IohjMlep9I59fvPnR4x3ve', 'TheAwkwardTofu'),
    _drive('dsct', '11GhiD-lzDWRYE3Okya4EgcgnEZBzv0jy', 'DSCT'),
    _drive('johnsmith', '1e7v_6y3unMYXa3kUVHVUow_BxFj4jBgO', 'John Smith'),
    _drive('kenny01', '1Ju1zFSZ_mlreSJ3Dv7uFy1Kqg5yyIwyw', 'kenny01'),
    _drive('titoregan', '1nRAt8pCLUnqRCBdf5UuoLGQge7ELQ4es', 'Tito Regan'),
    _drive('ayanokoji', '1z5ZHJwvpB0bqgs-Ce9C239ahF58QO0HJ', 'ayanokoji kiyotaka'),
    _drive('moongeunho', '1bjj1h6l708tVRbmmoyeEKpNbJaYAu5u6', '문근호'),
    _drive('orca-1', '1Vv6rw3qP-t4eJOoi0_8RfRIUeys5fpAt', 'Orca', name='Orca 1'),
    _drive('orca-2', '1Lh87YM6UjOfCsFCY4UmvjgBDqxmelkWo', 'Orca', name='Orca 2'),
    _drive('orca-3', '1oTW6r5txIgzaEZToN8s1Ozxet4D1Z8Si', 'Orca', name='Orca 3'),
    _drive('orca-4', '1-0m8dYkXtPgnSMO5eHQFFV1brw0uvRza', 'Orca', name='Orca 4'),
    _drive('orca-5', '1EPX1F6Gyn5vue7go7ZX_1TRbco2FXkes', 'Orca', name='Orca 5'),

    {'id': 'djlain-1', 'name': 'djlain Archive (raredtxgda)', 'type': 'archive-org', 'item': 'raredtxgda', 'charter': 'djlain Archive'},
    {'id': 'djlain-2', 'name': 'djlain Archive (raredtxgda2)', 'type': 'archive-org', 'item': 'raredtxgda2', 'charter': 'djlain Archive'},

    {'id': 'hapadona', 'name': 'Hapadona', 'type': 'hapadona', 'apiBase': 'https://api.dtx.hapadona.com',
     'homepage': 'https://dtx.hapadona.com/', 'charter': 'Hapadona'},
    {'id': 'jumprocks', 'name': 'Jumprocks (Drum Game DTX)', 'type': 'jumprocks',
     'url': 'https://jumprocks1.github.io/drum-game/dtx-maps.json',
     'homepage': 'https://jumprocks1.github.io/drum-game/dtx/', 'charter': 'Jumprocks'},

    _onedrive('rb-fnf', 'https://1drv.ms/f/c/d1ad294828a88a5e/IgBeiqgoSCmtIIDRSgEAAAAAAbP7mzy3PcsbUEEHqjIkZ9A?e=Je5tVK',
              '00010002 (RB/FnF)', name='Rock Band & Fortnite Festival (00010002)'),
    {'id': 'approved-official-od', 'name': 'APPROVED — GITADORA / DrumMania Official (OneDrive)', 'type': 'onedrive-page',
     'url': 'https://approvedtx.blogspot.com/p/gitadora-drummania.html', 'charter': 'APPROVED'},
    _onedrive('approved-classic-od', 'https://1drv.ms/f/s!AkFLx6UquiX2hjqz4g7U9429wHAD', 'APPROVED', 'GFDM Classic',
              'APPROVED — GFDM Classic (OneDrive)', pack='GFDM Classic', packKind='game'),
    _onedrive('ishiinu-od', 'https://1drv.ms/f/c/262467b6adb423c9/IgDJI7SttmckIIAmagAAAAAAARc2EzQP7vZeLrNjLd3ZRxM?e=P6MLcM',
              'いしいぬ', name='いしいぬ (OneDrive)'),
    _onedrive('keiiitttt-od', 'https://1drv.ms/u/s!AsWxl5wJ5LnQhw8ZamX1rT6zKzj3?e=ADpaBB', 'keiiitttt',
              name='keiiitttt (Letmewinpls / OneDrive)', songFolders=True),

    _mega('mega-chronon', 'https://mega.nz/folder/ntkynI4T#lQqyYxVFap5bs1itkNgvZg', 'chronon'),
    _mega('mega-fung', 'https://mega.co.nz/#F!5x4BiDgQ!EfjomwvurQZMVau2K3OxYg', 'Fung'),
    _mega('mega-maoke', 'https://mega.nz/folder/NZtjERxB#x4RlJvddFMh7_do-aB_zjw', 'Maoke Jackson'),

    _mediafire('mf-gdamania', '6t77lz17wacvl', 'GDAmania Backup', 'GDAmania Backup (MediaFire)'),
    _mediafire('mf-oe', 'lr85jlnnez2mw', 'o-E', 'o-E 6-Lane (MediaFire)'),
    _mediafire('mf-arkhamg', 'ai31961fqjpft', 'ArkhamG', 'ArkhamG (MediaFire)'),
    _mediafire('mf-valencia', 'e8j15jsncvc0g', 'valencia.01', 'valencia.01 (MediaFire)'),
    _mediafire('mf-dmcomplete', 'a1dzfetqrwhko', 'DM Complete', 'DM Complete Simfiles (MediaFire)'),

    _fc2('fc2-qudamnet', 'http://qudamnet.blog41.fc2.com', 'くだむ'),
    _fc2('fc2-katakuken', 'http://katakuken.blog.fc2blog.us', 'カタクケン'),
    _fc2('fc2-ninatsu', 'https://ninatsu.blog.fc2.com', '二夏'),
    _fc2('fc2-sleepgoat', 'https://sleepgoat.fc2.net', 'SleepGoat'),

    # dtx.html is the index; the songs are on its sub-pages (dtx3.html, dtxxg.html …).
    {'id': 'html-mametang', 'name': 'Mametang', 'type': 'html-links', 'url': 'http://jackalope.web.fc2.com/dtx.html',
     'charter': 'Mametang', 'follow': True},
]

# Which source kinds carry the richest metadata (dedupe keeps the best).
TYPE_RANK = {'google-sheet': 3, 'blogspot': 3, 'fc2-blog': 3, 'hapadona': 2, 'jumprocks': 2, 'archive-org': 2,
             'html-links': 2, 'gdrive-folder': 1, 'onedrive-folder': 1, 'onedrive-page': 1, 'mega-folder': 1,
             'mediafire-folder': 1}

# ---- HTTP ----

class HTTPStatusError(RuntimeError):
    def __init__(self, msg, code=None):
        super().__init__(msg)
        self.code = code


def http_request(url, timeout=DEFAULT_TIMEOUT, retries=2, data=None, headers=None, method=None):
    """Bytes of a GET (or a POST with `data`); HTTPStatusError carries the HTTP code."""
    last = None
    hdrs = {'User-Agent': UA, 'Accept-Language': 'en', **(headers or {})}
    for attempt in range(retries + 1):
        try:
            req = urllib.request.Request(url, data=data, headers=hdrs, method=method)
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                return resp.read()
        except urllib.error.HTTPError as e:
            last = e
            if e.code in (400, 401, 403, 404, 410):
                break
        except (urllib.error.URLError, TimeoutError, OSError) as e:
            last = e
        if attempt < retries:
            time.sleep(1.5 * (attempt + 1))
    raise HTTPStatusError(f"{method or ('POST' if data is not None else 'GET')} {url}: {last}",
                          getattr(last, 'code', None))


def http_get(url, timeout=DEFAULT_TIMEOUT, retries=2):
    return http_request(url, timeout, retries)


def http_text(url, timeout=DEFAULT_TIMEOUT):
    return http_get(url, timeout).decode('utf-8', 'replace')


CHARSET_RE = re.compile(rb'<meta\b[^>]*?charset\s*=\s*["\']?\s*([\w.:-]+)', re.I)
CHARSET_ALIASES = {'shift_jis': 'cp932', 'shift-jis': 'cp932', 'sjis': 'cp932', 'x-sjis': 'cp932',
                   'windows-31j': 'cp932', 'euc-jp': 'euc_jp', 'x-euc-jp': 'euc_jp'}


def decode_html(data):
    """Page bytes -> text: the <meta charset> if it decodes, else UTF-8, CP932 (Shift-JIS), EUC-JP."""
    m = CHARSET_RE.search(data[:4096])
    tries = []
    if m:
        cs = m.group(1).decode('ascii', 'ignore').lower()
        tries.append(CHARSET_ALIASES.get(cs, cs))
    for enc in tries + ['utf-8']:
        try:
            return data.decode(enc)
        except (UnicodeDecodeError, LookupError):
            continue
    # No usable charset: EUC-JP bytes often also "decode" as CP932, into half-width
    # katakana soup -- keep the decoding with the fewest of those.
    found = []
    for enc in ('cp932', 'euc_jp'):
        try:
            text = data.decode(enc)
        except UnicodeDecodeError:
            continue
        found.append((sum(1 for ch in text if '｡' <= ch <= 'ﾟ'), text))
    return min(found, key=lambda x: x[0])[1] if found else data.decode('utf-8', 'replace')


def http_text_auto(url, timeout=DEFAULT_TIMEOUT):
    return decode_html(http_get(url, timeout))


def http_json(url, timeout=DEFAULT_TIMEOUT):
    text = http_text(url, timeout)
    if re.match(r'\s*<', text):
        raise RuntimeError(f'{url} sent a web page instead of JSON')
    return json.loads(text)

# ---- small helpers (ports of js/catalog.js) ----

URL_RE = re.compile(r'https?://[^\s"\'<>]+')
YT_RE = re.compile(r'(?:youtu\.be/|[?&]v=|youtube\.com/(?:embed|shorts|live)/)([\w-]{11})')
ARCHIVE_EXT_RE = re.compile(r'\.(zip|rar|7z)$', re.I)
DRIVE_HOST_RE = re.compile(r'drive\.google\.com|drive\.usercontent\.google\.com')
ZIP_URL_RE = re.compile(r'\.zip(?:[?#]|$)', re.I)
FILE_HOST_RE = re.compile(r'mega\.(?:nz|co\.nz)|mediafire\.com|dropbox\.com|1drv\.ms|onedrive\.live\.com|'
                          r'archive\.org/download|getuploader\.com|rakuten-drive\.com')


def all_urls(text):
    return [u.rstrip('.,;') for u in URL_RE.findall(str(text or ''))]


def short_hash(s):
    return hashlib.sha1(str(s).encode('utf-8')).hexdigest()[:10]


def encode_component(s):
    """JS encodeURIComponent."""
    return urllib.parse.quote(str(s), safe="-_.!~*'()")


def youtube_id(value):
    s = str(value if value is not None else '').strip()
    if not s:
        return None
    if re.fullmatch(r'[\w-]{11}', s):
        return s
    m = YT_RE.search(s)
    return m.group(1) if m else None


def _num(x):
    x = round(float(x), 4)
    return int(x) if x == int(x) else x


def parse_number(v):
    if isinstance(v, bool) or v is None:
        return None
    if isinstance(v, (int, float)):
        return _num(v) if v == v and abs(v) != float('inf') else None
    m = re.search(r'\d+(?:\.\d+)?', str(v))
    return _num(m.group(0)) if m else None


LEVEL_CELL_RE = re.compile(r'^\s*(?:lv\.?\s*)?(\d{1,3}(?:\.\d+)?)\s*(?:[\s(（/].*)?$', re.I)


def parse_level(v):
    """A level cell: 65, "7.20", "Lv.5", "6.5 (EXT)" -> number in (0, 100]."""
    if isinstance(v, bool) or v is None:
        return None
    if isinstance(v, (int, float)):
        n = float(v)
    else:
        m = LEVEL_CELL_RE.match(str(v))
        if not m:
            return None
        n = float(m.group(1))
    return _num(n) if 0 < n <= 100 else None


norm_level = parse_level  # level as written (1–100 or 1.00–9.99), or None


def parse_date(v):
    """ms since epoch from gviz "Date(2024,0,15)", ISO, "2024/01/15", or a number."""
    if v is None or v == '' or isinstance(v, bool):
        return None
    if isinstance(v, (int, float)):
        return int(v) if v > 1e11 else int(v * 1000) if v > 1e9 else None
    s = str(v).strip()
    m = re.match(r'^Date\((\d+),(\d+),(\d+)(?:,(\d+),(\d+),(\d+))?', s)
    if m:
        g = [int(x or 0) for x in m.groups()]
        return int(datetime(g[0], g[1] + 1, g[2], g[3], g[4], g[5], tzinfo=timezone.utc).timestamp() * 1000)
    m = re.match(r'^(\d{4})[/\-.年](\d{1,2})[/\-.月](\d{1,2})(?![\d:T])', s)
    if m:
        return int(datetime(int(m[1]), int(m[2]), int(m[3]), tzinfo=timezone.utc).timestamp() * 1000)
    try:
        d = datetime.fromisoformat(s.replace('Z', '+00:00'))
        if d.tzinfo is None:
            d = d.replace(tzinfo=timezone.utc)
        return int(d.timestamp() * 1000)
    except ValueError:
        return None


def drive_file_id(url):
    """Google Drive file id of a download link, or None (folders: None)."""
    try:
        u = urllib.parse.urlparse(str(url or '').strip())
    except ValueError:
        return None
    host = (u.hostname or '').lower()
    if host not in ('drive.google.com', 'drive.usercontent.google.com', 'docs.google.com'):
        return None
    if host == 'docs.google.com' and u.path.startswith('/spreadsheets/'):
        return None
    if '/folders/' in u.path or re.match(r'^/(?:drive/)?(?:embedded)?folderview', u.path):
        return None
    m = re.search(r'/file/d/([\w-]+)', u.path)
    if m:
        return m.group(1)
    q = urllib.parse.parse_qs(u.query).get('id')
    return q[0] if q else None


def drive_view_url(file_id):
    return f'https://drive.google.com/file/d/{file_id}/view?usp=sharing'

# ---- songs ----

LEVEL_KEYS = ['bsc', 'adv', 'ext', 'mas', 'real', 'lv']
LEVEL_WORDS = {'bsc': 'bsc', 'basic': 'bsc', 'nov': 'bsc', 'novice': 'bsc', 'adv': 'adv', 'advanced': 'adv',
               'ext': 'ext', 'extreme': 'ext', 'mas': 'mas', 'mstr': 'mas', 'master': 'mas', 'real': 'real',
               'rl': 'real'}
LX = {'1': 'bsc', '2': 'adv', '3': 'ext', '4': 'mas', '5': 'real'}

# Output field order (names exactly as js/catalog.js jsonSong reads them).
SONG_FIELDS = ['uid', 'id', 'sourceId', 'sourceName', 'title', 'artist', 'charter', 'bpm', 'levels', 'genre',
               'pack', 'packKind', 'comment', 'url', 'bannerUrl', 'previewUrl', 'youtube', 'folder', 'filename',
               'size', 'addedAt', 'homepage']

# ---- packs (a game release, an album, a charter's folder, a pack post) ----

PACK_KINDS = ('game', 'album', 'folder', 'pack')
PACK_GAME_RE = re.compile(r'gitadora|drum\s*mania|guitar\s*freaks|gf\s*[&/]?\s*dm|rock\s*band|fortnite\s*festival', re.I)
PACK_ALBUM_RE = re.compile(r'^[^/]*\S\s+[-–—]\s+\S[^/]*$')  # "Artist - Album"
PACK_MAX_LEVELS = 2


def pack_kind_of(label):
    """'game' for GITADORA / DrumMania / Rock Band / Fortnite Festival / GFDM folders,
    'album' for "Artist - Album", else 'folder'."""
    label = str(label or '')
    if PACK_GAME_RE.search(label):
        return 'game'
    last = label.split(' / ')[-1].strip()
    if PACK_ALBUM_RE.match(last):
        return 'album'
    return 'folder'


def folder_pack(path, source):
    """A song's sub-folder path inside a source -> {'pack', 'packKind'}.
    Up to PACK_MAX_LEVELS folders, joined with ' / ', after the source's own pack if it has one;
    at the root, the source's own pack (a per-folder source, e.g. one OneDrive page link) or {}."""
    parts = [p for p in (clean_od_genre(x) for x in path or ()) if p][:PACK_MAX_LEVELS]
    base = str(source.get('pack') or '').strip()
    if not parts:
        if not base:
            return {}
        kind = source.get('packKind')
        return {'pack': base, 'packKind': kind if kind in PACK_KINDS else pack_kind_of(base)}
    sub = ' / '.join(parts)
    label = f'{base} / {sub}' if base else sub
    kind = pack_kind_of(label)
    if kind == 'folder' and source.get('packKind') in PACK_KINDS:
        kind = source['packKind']
    return {'pack': label, 'packKind': kind}


def song_key(f):
    fid = drive_file_id(f.get('url'))
    if fid:
        return fid
    return short_hash(f.get('url') or f"{f.get('title', '')}|{f.get('artist', '')}|{f.get('filename', '')}")


def make_song(f, source):
    """Raw fields -> a catalog song dict (empty fields dropped)."""
    levels = {}
    for k in LEVEL_KEYS:
        n = parse_level((f.get('levels') or {}).get(k))
        if n is not None:
            levels[k] = n
    uid = f"{source['id']}:{f.get('id') or song_key(f)}"
    size = parse_number(f.get('size'))
    filename = f.get('filename') or None
    folder = str(f.get('folder') or '').strip() or (ARCHIVE_EXT_RE.sub('', filename).strip() if filename else '')
    youtube = youtube_id(f.get('youtube'))
    preview = f.get('previewUrl') or None
    if preview and youtube_id(preview):  # a YouTube link in a Preview column: <audio> can't play it
        youtube = youtube or youtube_id(preview)
        preview = None
    pack = str(f.get('pack') or '').strip()
    pack_kind = f.get('packKind') if pack else None
    if not pack:  # a single-pack source: every song is in it
        pack = str(source.get('pack') or '').strip()
        pack_kind = source.get('packKind') if pack else None
    if pack and pack_kind not in PACK_KINDS:
        pack_kind = pack_kind_of(pack)
    s = {
        'uid': uid,
        'id': uid,  # parseJsonCatalog builds its uid from `id`
        'sourceId': source['id'],
        'sourceName': source.get('name') or source['id'],
        'title': str(f.get('title') or '').strip(),
        'artist': str(f.get('artist') or '').strip(),
        'charter': str(f.get('charter') or source.get('charter') or '').strip(),
        'bpm': parse_number(f.get('bpm')),
        'levels': levels,
        'genre': str(f.get('genre') or source.get('genre') or '').strip(),
        'pack': pack or None,
        'packKind': pack_kind or None,
        'comment': str(f.get('comment') or '').strip(),
        'url': str(f.get('url') or '').strip() or None,
        'bannerUrl': f.get('bannerUrl') or None,
        'previewUrl': preview,
        'youtube': youtube,
        'folder': folder or None,
        'filename': filename,
        'size': size if size and size > 0 else None,
        'addedAt': parse_date(f.get('addedAt')),
        'homepage': f.get('homepage') or source.get('homepage') or None,
    }
    return {k: v for k, v in s.items() if v not in (None, '', {})}


def archive_key(s):
    """The archive a song downloads from: its Drive fileId, else a direct file link, else None."""
    url = s.get('url')
    fid = drive_file_id(url)
    if fid:
        return fid
    return url if url and is_file_link(url) else None


def tag_shared_archive_packs(songs):
    """Songs of one source that share one archive (one ZIP holding several distinct songs, e.g. a
    sheet with 9 rows all linking to "Tsukuyomi collection.zip") -> each gets that archive as its
    pack (unless it already has one). Mutates and returns `songs`."""
    groups = {}
    for s in songs:
        key = archive_key(s)
        if key:
            groups.setdefault(key, []).append(s)
    for key, group in groups.items():
        if len(group) < 2 or len({norm_text(s.get('title')) for s in group}) < 2:
            continue
        name = ''
        for s in group:
            fn = s.get('filename') or link_filename(str(s.get('url') or '')) or ''
            name = ARCHIVE_EXT_RE.sub('', fn).strip()
            if name:
                break
        if not name:
            name = next((str(s.get(k) or '').strip() for k in ('folder', 'genre') for s in group
                         if str(s.get(k) or '').strip()), '')
        if not name:
            continue
        kind = pack_kind_of(name)
        kind = kind if kind in ('game', 'album') else 'pack'
        for s in group:
            if not s.get('pack'):
                s['pack'] = name
                s['packKind'] = kind
    return songs


def unique_uids(songs):
    seen = {}
    for s in songs:
        n = seen.get(s['uid'], 0)
        seen[s['uid']] = n + 1
        if n:
            s['uid'] = s['id'] = f"{s['uid']}~{n + 1}"
    return songs

# ---- tables (gviz + xlsx share one parser) ----
# A cell is {'v': value, 'f': formatted text or None, 'links': [urls]} or None.

INST_RE = re.compile(r'drum|ドラム|\bdm\b|guitar|ギター|\bgf\b|\bgt\b|bass|ベース')


def instrument_of(t):
    if re.search(r'drum|ドラム|\bdm\b', t):
        return 'drum'
    if re.search(r'guitar|ギター|\bgf\b|\bgt\b', t):
        return 'guitar'
    if re.search(r'bass|ベース', t):
        return 'bass'
    return None


def norm_text(raw):
    return re.sub(r'\s+', ' ', unicodedata.normalize('NFKC', str(raw if raw is not None else '')).lower()).strip()


LEVEL_WORD_RE = re.compile(r'\b(bsc|basic|nov|novice|adv|advanced|ext|extreme|mas|mstr|master|real)\b')


def classify_header(raw):
    """What a header cell names: {'role', 'key'?, 'inst'?, 'slot'?} or None."""
    t = norm_text(raw)
    if not t:
        return None
    inst = instrument_of(t)
    m = re.match(r'^l([1-5])(?: ?d?(?:level|lv))?$', t)
    if m:
        return {'role': 'level', 'key': LX[m[1]], 'inst': inst, 'slot': m[1]}
    m = re.match(r'^l([1-5]) ?label$', t)
    if m:
        return {'role': 'slotLabel', 'slot': m[1]}
    if re.search(r'youtube|^yt$|動画|^video', t):
        return {'role': 'youtube'}
    if re.search(r'preview|試聴', t):
        return {'role': 'preview'}
    if re.search(r'banner|preimage|jacket|画像|^image$', t):
        return {'role': 'banner'}
    if re.match(r'^(?:dir|directory|folder|フォルダ)', t):
        return {'role': 'directory'}
    if re.search(r'download|^dl\b|ダウンロード|^links?$|^url$|リンク', t):
        return {'role': 'download'}
    if re.search(r'bpm|tempo', t):
        return {'role': 'bpm'}
    m = LEVEL_WORD_RE.search(t)
    if m:
        return {'role': 'level', 'key': LEVEL_WORDS[m[1]], 'inst': inst}
    if re.search(r'\b(?:level|lv)\b|難易度|レベル|difficulty', t):
        return {'role': 'level', 'key': 'lv', 'inst': inst}
    if re.search(r'title|曲名|タイトル|^song(?: name)?$|^name$|楽曲', t):
        return {'role': 'title'}
    if re.search(r'artist|アーティスト|歌手|^band$', t):
        return {'role': 'artist'}
    if re.search(r'charter|creator|author|made by|作者|制作|製作', t):
        return {'role': 'charter'}
    if re.search(r'genre|ジャンル|category|^origin$', t):
        return {'role': 'genre'}
    if re.search(r'comment|remark|note|備考|コメント|memo|メモ', t):
        return {'role': 'comment'}
    if re.search(r'date|added|updated|upload|日付|更新|公開|投稿', t):
        return {'role': 'date'}
    return None


def cell_val(c):
    if not c:
        return ''
    v = c.get('v')
    return v if v is not None else (c.get('f') if c.get('f') is not None else '')


def cell_text(c):
    return str(cell_val(c)).strip()


def cell_strings(c):
    if not c:
        return []
    return [x for x in (c.get('v'), c.get('f')) if isinstance(x, str)] + list(c.get('links') or [])


def group_prefixes(row, width):
    out, cur = [], ''
    for j in range(width):
        t = cell_text(row[j]) if row and j < len(row) else ''
        if t:
            cur = t if INST_RE.search(norm_text(t)) else ''
        out.append(cur)
    return out


def map_columns(heads):
    """Column index per role; levels per key, Drum columns first, never Guitar/Bass."""
    roles, slot_labels, level_cols = {}, {}, {}
    carry = None
    for j, h in enumerate(heads):
        if not h or h['role'] != 'level':
            carry = None
        if not h:
            continue
        if h['role'] == 'level':
            inst = h.get('inst') or carry
            carry = inst
            level_cols.setdefault(h['key'], []).append({'j': j, 'inst': inst, 'slot': h.get('slot')})
        elif h['role'] == 'slotLabel':
            slot_labels.setdefault(h['slot'], j)
        else:
            roles.setdefault(h['role'], j)
    has_drum = any(c['inst'] == 'drum' for cols in level_cols.values() for c in cols)
    levels, level_slots = {}, {}
    for key, cols in level_cols.items():
        pick = next((c for c in cols if (c['inst'] == 'drum' if has_drum else not c['inst'])), None)
        if not pick:
            continue
        levels[key] = pick['j']
        if pick['slot']:
            level_slots[key] = pick['slot']
    return {'roles': roles, 'levels': levels, 'levelSlots': level_slots, 'slotLabels': slot_labels}


def label_key(text):
    m = LEVEL_WORD_RE.search(norm_text(text))
    return LEVEL_WORDS[m[1]] if m else None


def asset_url(source, directory, file):
    if not file:
        return None
    if re.match(r'^https?://', file, re.I):
        return file
    if not source.get('assetBaseUrl') or not directory:
        return None
    return source['assetBaseUrl'] + encode_component(directory) + '/' + encode_component(file)


def row_download(row, col, source, directory):
    j = col['roles'].get('download')
    dl = row[j] if j is not None else None
    for s in cell_strings(dl):
        u = all_urls(s)
        if u:
            return u[0]
    file = cell_text(dl)
    if re.search(r'\.zip$', file, re.I):
        u = asset_url(source, directory, file)
        if u:
            return u
    urls = [u for c in row for s in cell_strings(c) for u in all_urls(s) if not YT_RE.search(u)]
    for test in (DRIVE_HOST_RE, ZIP_URL_RE, FILE_HOST_RE):
        for u in urls:
            if test.search(u):
                return u
    return None


class HeaderNotFound(ValueError):
    pass


def parse_table(rows, source, label_row=None, genre_default=''):
    """Rows of cells -> raw song dicts. The header is found among the column
    labels and the first 10 rows; an instrument group row above it is honoured."""
    width = max([len(label_row or [])] + [len(r) for r in rows] + [0])
    rows = [list(r) + [None] * (width - len(r)) for r in rows]
    label_row = list(label_row or []) + [None] * (width - len(label_row or []))
    best = None
    candidates = [(-1, label_row)] + list(enumerate(rows[:10]))
    for idx, cells in candidates:
        roles = [classify_header(cell_text(c)) for c in cells]
        if not any(r and r['role'] == 'title' for r in roles):
            continue
        distinct = len({('level:' + r['key']) if r['role'] == 'level' else r['role'] for r in roles if r})
        if distinct >= 2 and (best is None or distinct > best[2]):
            best = (idx, cells, distinct)
    if best is None:
        raise HeaderNotFound('Could not find the header row (Title, Artist …)')
    idx, cells, _ = best
    group_row = rows[idx - 1] if idx > 0 else label_row if idx == 0 else None
    groups = group_prefixes(group_row, width)
    head_texts = [cell_text(c) for c in cells]
    heads = [classify_header(f'{groups[j]} {t}' if t and groups[j] else t) for j, t in enumerate(head_texts)]
    col = map_columns(heads)
    roles = col['roles']
    header_title = norm_text(head_texts[roles['title']])

    body = rows[idx + 1:]
    if source.get('reverseOrder'):
        body = body[::-1]
    out = []
    for row in body:
        def get(role):
            j = roles.get(role)
            return row[j] if j is not None else None
        title = cell_text(get('title'))
        if not title or norm_text(title) == header_title:
            continue
        directory = cell_text(get('directory'))
        levels = {}
        for key, j in col['levels'].items():
            slot = col['levelSlots'].get(key)
            lc = col['slotLabels'].get(slot) if slot else None
            k = (lc is not None and label_key(cell_text(row[lc]))) or key
            if parse_level(levels.get(k)) is None:
                levels[k] = cell_val(row[j])
        youtube = None
        yt_cell = get('youtube')
        for s in cell_strings(yt_cell) + [x for c in row for x in cell_strings(c)]:
            y = youtube_id(s)
            if y and (s == cell_text(yt_cell) or YT_RE.search(s)):
                youtube = y
                break
        dl_text = cell_text(get('download'))
        out.append({
            'title': title,
            'artist': cell_text(get('artist')),
            'charter': cell_text(get('charter')),
            'bpm': cell_val(get('bpm')),
            'levels': levels,
            'genre': cell_text(get('genre')) or genre_default,
            'comment': cell_text(get('comment')),
            'url': row_download(row, col, source, directory),
            'filename': dl_text if re.fullmatch(r'[^/\\]+\.(?:zip|rar|7z)', dl_text, re.I) else None,
            'folder': directory,
            'youtube': youtube,
            'bannerUrl': asset_url(source, directory, cell_text(get('banner'))),
            'previewUrl': asset_url(source, directory, cell_text(get('preview'))),
            'addedAt': cell_val(get('date')) or None,
        })
    return out

# ---- Google Sheets: gviz ----

def gviz_url(source):
    url = f"https://docs.google.com/spreadsheets/d/{source['spreadsheetId']}/gviz/tq?tqx=out:json"
    if source.get('gid'):
        url += '&gid=' + encode_component(source['gid'])
    if source.get('sheet'):
        url += '&sheet=' + encode_component(source['sheet'])
    return url


def unwrap_gviz(text):
    s = str(text or '')
    if re.match(r'\s*<', s):
        raise RuntimeError('Google Sheets sent a web page — the sheet is probably not shared publicly')
    at = s.find('setResponse(')
    body = s[at + len('setResponse('):s.rfind(')')] if at >= 0 else s
    try:
        return json.loads(body)
    except json.JSONDecodeError as e:
        raise RuntimeError('Not a Google Sheets response') from e


def parse_gviz(text, source):
    data = unwrap_gviz(text)
    if data.get('status') == 'error':
        msgs = '; '.join(e.get('detailed_message') or e.get('message') or '' for e in data.get('errors') or [])
        raise RuntimeError('Google Sheets: ' + (msgs or 'error'))
    table = data.get('table') or {}
    rows = [[c or None for c in ((r or {}).get('c') or [])] for r in table.get('rows') or []]
    label_row = [{'v': (c or {}).get('label') or ''} for c in table.get('cols') or []]
    return parse_table(rows, source, label_row)

# ---- Google Sheets: xlsx (all tabs, cell hyperlinks) ----

NS_M = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
NS_R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
NS_PR = 'http://schemas.openxmlformats.org/package/2006/relationships'
HYPERLINK_F_RE = re.compile(r'HYPERLINK\(\s*"((?:[^"]|"")+)"', re.I)


def _rels(z, path):
    try:
        root = ET.fromstring(z.read(path))
    except KeyError:
        return {}
    return {r.get('Id'): r.get('Target') for r in root.iter(f'{{{NS_PR}}}Relationship')}


def _resolve(base_dir, target):
    if target.startswith('/'):
        return target.lstrip('/')
    parts = (base_dir.rstrip('/') + '/' + target).split('/')
    out = []
    for p in parts:
        if p == '..':
            if out:
                out.pop()
        elif p and p != '.':
            out.append(p)
    return '/'.join(out)


def _col_index(ref):
    n = 0
    for ch in re.match(r'[A-Z]+', ref).group(0):
        n = n * 26 + ord(ch) - 64
    return n - 1


def _ref_cells(ref):
    """"A2" or "A2:B3" -> [(row, col)] (0-based)."""
    ends = []
    for part in ref.split(':')[:2]:
        m = re.match(r'([A-Z]+)(\d+)', part)
        if not m:
            return []
        ends.append((int(m[2]) - 1, _col_index(m[1])))
    (r0, c0), (r1, c1) = ends[0], ends[-1]
    if (r1 - r0 + 1) * (c1 - c0 + 1) > 10000:
        return [(r0, c0)]
    return [(r, c) for r in range(r0, r1 + 1) for c in range(c0, c1 + 1)]


def _text_of(el):
    """Text of <si> / <is>: plain <t> plus rich-text runs, skipping phonetic <rPh>."""
    parts = []
    for child in el:
        tag = child.tag.split('}')[-1]
        if tag == 't':
            parts.append(child.text or '')
        elif tag == 'r':
            parts.extend(t.text or '' for t in child.iter(f'{{{NS_M}}}t'))
    return ''.join(parts)


def read_xlsx(data):
    """xlsx bytes -> [(sheet name, rows of cells)]."""
    z = zipfile.ZipFile(io.BytesIO(data))
    names = set(z.namelist())
    shared = []
    if 'xl/sharedStrings.xml' in names:
        shared = [_text_of(si) for si in ET.fromstring(z.read('xl/sharedStrings.xml')).iter(f'{{{NS_M}}}si')]
    wb_rels = _rels(z, 'xl/_rels/workbook.xml.rels')
    wb = ET.fromstring(z.read('xl/workbook.xml'))
    sheets = []
    for sh in wb.iter(f'{{{NS_M}}}sheet'):
        target = wb_rels.get(sh.get(f'{{{NS_R}}}id'))
        if not target:
            continue
        path = _resolve('xl', target)
        if path not in names:
            continue
        d, base = path.rsplit('/', 1) if '/' in path else ('', path)
        links = _rels(z, f'{d}/_rels/{base}.rels')
        root = ET.fromstring(z.read(path))
        grid = {}
        for c in root.iter(f'{{{NS_M}}}c'):
            ref = c.get('r') or ''
            m = re.match(r'([A-Z]+)(\d+)', ref)
            if not m:
                continue
            r, col = int(m[2]) - 1, _col_index(m[1])
            t = c.get('t')
            v_el, f_el, is_el = c.find(f'{{{NS_M}}}v'), c.find(f'{{{NS_M}}}f'), c.find(f'{{{NS_M}}}is')
            raw = v_el.text if v_el is not None else None
            if t == 's' and raw is not None:
                val = shared[int(raw)] if int(raw) < len(shared) else ''
            elif t == 'inlineStr' and is_el is not None:
                val = _text_of(is_el)
            elif t in ('str', 'e'):
                val = raw or ''
            elif t == 'b':
                val = raw == '1'
            elif raw is not None:
                try:
                    val = _num(raw)
                except ValueError:
                    val = raw
            else:
                val = None
            cell = {'v': val, 'f': None, 'links': []}
            if f_el is not None and f_el.text:
                cell['links'] += [u.replace('""', '"') for u in HYPERLINK_F_RE.findall(f_el.text)]
            if val is not None or cell['links']:
                grid[(r, col)] = cell
        for hl in root.iter(f'{{{NS_M}}}hyperlink'):
            url = links.get(hl.get(f'{{{NS_R}}}id'))
            if not url or not re.match(r'https?://', url):
                continue
            for pos in _ref_cells(hl.get('ref') or ''):
                grid.setdefault(pos, {'v': None, 'f': None, 'links': []})['links'].append(url)
        if grid:
            nrows = max(r for r, _ in grid) + 1
            ncols = max(c for _, c in grid) + 1
            rows = [[grid.get((r, c)) for c in range(ncols)] for r in range(nrows)]
        else:
            rows = []
        sheets.append((sh.get('name') or '', rows))
    return sheets


GENERIC_TAB_RE = re.compile(r'^(?:sheet|シート|tab|list|songs?|dtx|main|index|all|data|一覧|リスト|曲一覧|新規)?\s*\d*$', re.I)


def parse_xlsx(data, source):
    """Every tab with a recognisable header; with several tabs, the tab name is the genre
    and (unless generic, "Sheet2") the pack."""
    parsed = []
    for name, rows in read_xlsx(data):
        try:
            parsed.append((name, parse_table(rows, source)))
        except HeaderNotFound:
            continue
    if not parsed:
        raise RuntimeError('No tab with a header row (Title, Artist …) found in the workbook')
    out = []
    multi = len(parsed) > 1
    for name, songs in parsed:
        tab = name.strip()
        tab_pack = multi and tab and not GENERIC_TAB_RE.match(tab)
        for s in songs:
            if multi and not s.get('genre'):
                s['genre'] = tab
            if tab_pack and not s.get('pack'):
                s['pack'], s['packKind'] = tab, 'pack'
            out.append(s)
    return out


def fetch_sheet(source, timeout):
    if source.get('mode') == 'xlsx':
        url = f"https://docs.google.com/spreadsheets/d/{source['spreadsheetId']}/export?format=xlsx"
        data = http_get(url, timeout)
        if not data.startswith(b'PK'):
            raise RuntimeError('Google Sheets sent a web page — the sheet is probably not shared publicly')
        return parse_xlsx(data, source)
    return parse_gviz(http_text(gviz_url(source), timeout), source)

# ---- Blogger feeds ----

DL_PRIORITY = [
    re.compile(r'drive\.google\.com/(?:file/d/|open\?id=|uc\?)|drive\.usercontent\.google\.com|docs\.google\.com/uc\?'),
    re.compile(r'\.(?:zip|rar|7z)(?:[?#]|$)', re.I),
    FILE_HOST_RE,
    re.compile(r'drive\.google\.com/drive/(?:u/\d+/)?folders/'),
]


def html_lines(h):
    h = re.sub(r'(?is)<(script|style)\b[^>]*>.*?</\1>', ' ', h or '')
    h = re.sub(r'(?i)<br\s*/?>|</(?:p|div|h\d|li|tr|td|table|blockquote)>', '\n', h)
    t = html.unescape(re.sub(r'<[^>]+>', ' ', h))
    lines = (re.sub(r'[ \t 　]+', ' ', ln).strip() for ln in t.split('\n'))
    return [ln for ln in lines if ln]


def html_links(h):
    return [html.unescape(m) for m in re.findall(r'<a\b[^>]*?\bhref\s*=\s*["\']([^"\']+)["\']', h or '', re.I)]


def html_images(h):
    return [html.unescape(m) for m in re.findall(r'<img\b[^>]*?\bsrc\s*=\s*["\']([^"\']+)["\']', h or '', re.I)]


def pick_download(urls):
    for test in DL_PRIORITY:
        for u in urls:
            if test.search(u) and not YT_RE.search(u):
                return u
    return None


BVG_TAG_RE = re.compile(r'\[\s*([BAEMR])\s*(\d{1,3}(?:\.\d+)?)\s*\]', re.I)
BVG_KEYS = {'b': 'bsc', 'a': 'adv', 'e': 'ext', 'm': 'mas', 'r': 'real'}
PAIR_RE = re.compile(r'\b(RL|REAL|MSTR|MAS|MASTER|EXT|EXTREME|ADV|ADVANCED|BSC|BASIC|NOV)\s*[|:：]\s*(\d{1,3}(?:\.\d+)?)', re.I)
BPM_SLASH_RE = re.compile(
    r'(\d{2,3}(?:\.\d+)?)\s*BPM\s*[:：]?\s*((?:\d{1,3}(?:\.\d+)?|-+)(?:\s*/\s*(?:\d{1,3}(?:\.\d+)?|-+)){1,4})', re.I)
BPM_RE = re.compile(r'\bBPM\s*[:：]?\s*(\d{2,3}(?:\.\d+)?)|(\d{2,3}(?:\.\d+)?)\s*BPM\b', re.I)
FIELD_RE = {
    'artist': re.compile(r'^(?:Artista|Artist|アーティスト|うた|歌)\s*[:：]\s*(.+)$', re.I),
    'title': re.compile(r'^(?:T[ií]tulo|Title|曲名)\s*[:：]\s*(.+)$', re.I),
    'genre': re.compile(r'^(?:G[ée]nero|Genre|ジャンル)\s*[:：]\s*(.+)$', re.I),
}
DASH_RE = re.compile(r'\s+[-–—]\s+')
BARE_LEVEL_RE = re.compile(r'\[\s*(\d{1,3}(?:\.\d+)?)\s*\]')
POST_NUM_RE = re.compile(r'^#\s*\d+\s*[.:)]\s*')
TA_STRICT_RE = re.compile(r'^(.+?)\s+/\s+(.+)$')
TA_LOOSE_RE = re.compile(r'^(.+?)(?:\s+[/／]\s*|\s*[/／]\s+|\s*／\s*)(.+)$')


def split_title_artist(s, loose=True):
    """'Title / Artist' -> (title, artist), or None (links, BPM / level lines)."""
    if not s or 'http' in s or BPM_RE.search(s) or len(s) >= 200:
        return None
    m = (TA_LOOSE_RE if loose else TA_STRICT_RE).match(s.strip())
    if not m:
        return None
    t, a = m.group(1).strip(), m.group(2).strip()
    if not t or not a or not re.search(r'[^\d\s./\-]', t) or not re.search(r'[^\d\s./\-]', a):
        return None
    return t, a


def scan_levels_bpm(lines, levels):
    """Fill `levels` (unless already set) from "EXT: 6.5" pairs or "180BPM : 3/5/7/8"; return the BPM."""
    bpm = None
    for ln in lines:
        if levels:
            break
        if re.search(r'dificultad|difficulty|難易度', ln, re.I) or len(PAIR_RE.findall(ln)) >= 2:
            for k, v in PAIR_RE.findall(ln):
                levels.setdefault(LEVEL_WORDS[k.lower()], v)
    for ln in lines:
        m = BPM_SLASH_RE.search(ln)
        if m:
            bpm = m.group(1)
            if not levels:
                for i, v in enumerate(re.split(r'\s*/\s*', m.group(2))[:4]):
                    if not v.startswith('-'):
                        levels[LX[str(i + 1)]] = v
            break
    if bpm is None:
        for ln in lines:
            m = BPM_RE.search(ln)
            if m:
                bpm = m.group(1) or m.group(2)
                break
    return bpm


def parse_blog_post(entry, source):
    """One Blogger feed entry -> a raw song dict, or None (no download link / not a song)."""
    body = ((entry.get('content') or entry.get('summary') or {}).get('$t')) or ''
    post_title = html.unescape((entry.get('title') or {}).get('$t') or '').strip()
    url = pick_download(html_links(body) + all_urls(body))
    if not url:
        return None
    lines = html_lines(body)
    levels = {}

    tags = BVG_TAG_RE.findall(post_title)
    for k, v in tags:
        levels.setdefault(BVG_KEYS[k.lower()], v)
    title_text = BVG_TAG_RE.sub('', post_title).strip()
    bare_level = None
    if source.get('bareLevel'):  # "Artist - Title [71]": one unlabeled rating
        m = BARE_LEVEL_RE.search(title_text)
        if m:
            bare_level = norm_level(m.group(1))
            title_text = BARE_LEVEL_RE.sub('', title_text).strip()

    bpm = scan_levels_bpm(lines, levels)
    if not levels and bare_level is not None:
        levels[source['bareLevel']] = bare_level

    fields = {}
    for ln in lines:
        for key, rx in FIELD_RE.items():
            m = rx.match(ln)
            if m and key not in fields:
                fields[key] = m.group(1).strip()

    title = artist = ''
    if source.get('titleFormat') == 'title/artist':
        # Post title "Title / Artist", or "#1322. Title" with "Title / Artist" in the body.
        title = POST_NUM_RE.sub('', title_text).strip()
        pair = split_title_artist(title, loose=False)
        if pair:
            title, artist = pair
        else:
            for ln in lines[:8]:
                pair = split_title_artist(ln)
                if pair:
                    title, artist = pair
                    break
    else:
        parts = DASH_RE.split(title_text, 1)
        if len(parts) == 2:
            artist, title = parts[0].strip(), parts[1].strip()
        else:
            title = title_text
    title = fields.get('title') or title
    artist = fields.get('artist') or artist
    if not title:
        return None

    labels = [c.get('term') for c in entry.get('category') or [] if c.get('term')]
    homepage = next((ln.get('href') for ln in entry.get('link') or [] if ln.get('rel') == 'alternate'), None)
    images = [u for u in html_images(body) if not re.search(r'\.gif(?:$|\?)', u, re.I)]
    raw_id = ((entry.get('id') or {}).get('$t')) or homepage or post_title
    return {
        'id': drive_file_id(url) or short_hash(raw_id),
        'title': title,
        'artist': artist,
        'bpm': bpm,
        'levels': levels,
        'genre': fields.get('genre') or '',
        'comment': ', '.join(labels),
        'url': url,
        'bannerUrl': images[0] if images else None,
        'youtube': next((youtube_id(u) for u in html_links(body) + all_urls(body) if YT_RE.search(u)), None)
        or next((m.group(1) for m in re.finditer(r'youtube(?:-nocookie)?\.com/embed/([\w-]{11})', body)), None),
        'homepage': homepage,
        'addedAt': ((entry.get('published') or {}).get('$t')) or None,
    }


def parse_blog_feed(data, source):
    """A Blogger JSON feed page -> (raw songs, number of entries on the page)."""
    entries = (data.get('feed') or {}).get('entry') or []
    return [s for s in (parse_blog_post(e, source) for e in entries) if s], len(entries)


def fetch_blog(source, timeout):
    out, start = [], 1
    for _ in range(60):
        url = f"https://{source['host']}/feeds/posts/default?alt=json&max-results={BLOG_PAGE}&start-index={start}"
        songs, n = parse_blog_feed(http_json(url, timeout), source)
        out += songs
        if n < BLOG_PAGE:
            break
        start += n
    return out

# ---- public Google Drive folders ----

DRIVE_ENTRY_RE = re.compile(
    r'<a\b[^>]*?href="(https://drive\.google\.com/(file/d|drive/folders)/([\w-]+)[^"]*)"[^>]*>(.*?)</a>', re.S)
FLIP_TITLE_RE = re.compile(r'<div class="flip-entry-title">(.*?)</div>', re.S)


def parse_drive_folder_html(text):
    """embeddedfolderview HTML -> [{'kind': 'file'|'folder', 'id', 'name'}]."""
    out, seen = [], set()
    for m in DRIVE_ENTRY_RE.finditer(text or ''):
        kind = 'file' if m.group(2) == 'file/d' else 'folder'
        tm = FLIP_TITLE_RE.search(m.group(4))
        if not tm:
            continue
        name = html.unescape(re.sub(r'<[^>]+>', '', tm.group(1))).strip()
        if m.group(3) in seen or not name:
            continue
        seen.add(m.group(3))
        out.append({'kind': kind, 'id': m.group(3), 'name': name})
    return out


def title_from_filename(name, order='artist-title'):
    base = ARCHIVE_EXT_RE.sub('', name).strip()
    if ' ' not in base and '_' in base:
        base = base.replace('_', ' ')
    base = re.sub(r'^\.?\d{1,4}[.)]\s+', '', base)  # "001. " / ".508. " track numbers
    parts = DASH_RE.split(base, 1)
    if len(parts) == 2 and parts[0].strip() and parts[1].strip():
        a, t = parts[0].strip(), parts[1].strip()
        return (t, a) if order == 'artist-title' else (a, t)
    return base, ''


def drive_file_song(f, path, source):
    title, artist = title_from_filename(f['name'], source.get('filenameOrder', 'artist-title'))
    return {
        'id': f['id'],
        'title': title,
        'artist': artist,
        'genre': source.get('genre') or (path[0] if path else ''),
        'comment': ' / '.join(path),
        'url': drive_view_url(f['id']),
        'filename': f['name'],
        'homepage': f"https://drive.google.com/drive/folders/{source['folderId']}",
        **folder_pack(path, source),
    }


DRIVE_TITLE_RE = re.compile(r'<title>(.*?)</title>', re.S | re.I)
CHART_FILE_RE = re.compile(r'(?:\.(?:dtx|gda|g2d|bms)|(?:^|/)set\.def)$', re.I)
VIDEO_EXT_RE = re.compile(r'\.(?:avi|mp4|m4v|mov|wmv|mpg|mpeg|webm|mkv|flv|ogv|asf)$', re.I)


def parse_drive_folder_title(text):
    """The folder's own name from embeddedfolderview HTML (<title>), or ''."""
    m = DRIVE_TITLE_RE.search(text or '')
    if not m:
        return ''
    t = html.unescape(re.sub(r'<[^>]+>', '', m.group(1))).strip()
    return re.sub(r'\s*-\s*Google Drive$', '', t).strip()


def drive_song_folder(fid, name, parent_path, source):
    """A folder of loose chart + audio files (no archive) -> one song."""
    title, artist = title_from_filename(name, source.get('filenameOrder', 'artist-title'))
    return {
        'id': fid,
        'title': title,
        'artist': artist,
        'genre': source.get('genre') or (parent_path[0] if parent_path else ''),
        'comment': ' / '.join(parent_path),
        'url': f'https://drive.google.com/drive/folders/{fid}#songfolder=1',
        'folder': name,
        'homepage': f'https://drive.google.com/drive/folders/{fid}',
        **folder_pack(parent_path, source),
    }


def walk_drive_folder(folder_id, source, fetch, max_depth=DRIVE_MAX_DEPTH, delay=DRIVE_DELAY):
    """Recursively list a public folder: .zip / .rar / .7z files become songs,
    and so does a folder holding loose charts (.dtx …) but no archive."""
    out, seen = [], set()

    def walk(fid, path, depth):
        if fid in seen:
            return
        seen.add(fid)
        text = fetch(f'https://drive.google.com/embeddedfolderview?id={fid}')
        items = parse_drive_folder_html(text)
        files = [it for it in items if it['kind'] == 'file']
        archives = [it for it in files if ARCHIVE_EXT_RE.search(it['name'])]
        for it in archives:
            out.append(drive_file_song(it, path, source))
        if not archives and any(CHART_FILE_RE.search(it['name']) for it in files):
            name = path[-1] if path else (parse_drive_folder_title(text) or source.get('name') or fid)
            out.append(drive_song_folder(fid, name, path[:-1], source))
            return  # its sub-folders (BGA, keysounds …) belong to the song
        for it in items:
            if it['kind'] == 'folder' and depth < max_depth:
                if delay:
                    time.sleep(delay)
                walk(it['id'], path + [it['name']], depth + 1)

    walk(folder_id, [], 0)
    return out


def fetch_drive(source, timeout):
    return walk_drive_folder(source['folderId'], source, lambda u: http_text(u, timeout))

# ---- archive.org ----

def parse_archive_metadata(meta, source):
    md = meta.get('metadata') or {}
    item = md.get('identifier') or source.get('item')
    if not item:
        raise RuntimeError('Not an archive.org item')
    creator = md.get('creator')
    if isinstance(creator, list):
        creator = creator[0] if creator else None
    out = []
    for f in meta.get('files') or []:
        name = str(f.get('name') or '')
        if not ARCHIVE_EXT_RE.search(name):
            continue
        parts = [p for p in name.split('/') if p]
        base = ARCHIVE_EXT_RE.sub('', parts[-1])
        folder = parts[-2] if len(parts) > 1 else ''
        m = re.match(r'^(.+?)\s+-\s+(.+)$', base)
        mtime = parse_number(f.get('mtime'))
        out.append({
            'id': short_hash(name),
            'title': m.group(2) if m else base,
            'artist': m.group(1) if m else '',
            'charter': folder or creator or source.get('charter') or '',
            'url': f'https://archive.org/download/{encode_component(item)}/' + '/'.join(encode_component(p) for p in parts),
            'filename': parts[-1],
            'homepage': f'https://archive.org/details/{encode_component(item)}',
            'addedAt': int(mtime * 1000) if mtime else None,
            'size': f.get('size'),
            **folder_pack(parts[:-1], source),
        })
    return out


def fetch_archive(source, timeout):
    return parse_archive_metadata(http_json(f"https://archive.org/metadata/{encode_component(source['item'])}", timeout), source)

# ---- Hapadona (GraphQL API) ----

HAPADONA_QUERY = '''query ListSimfiles($scope: SimfileScope!, $page: Int, $pageSize: Int) {
  simfiles(scope: $scope, page: $page, pageSize: $pageSize) {
    count
    data {
      id title artist bpm displayId googleDriveFileId downloadUrl previewUrl videoPreviewUrl publishDate
      dtxFiles { label level }
    }
  }
}'''
HAPADONA_PAGE = 100
# Cloudflare answers urllib's default UA with 403.
BROWSER_UA = ('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) '
              'Chrome/131.0.0.0 Safari/537.36')
HAPADONA_LEVELS = {'BASIC': 'bsc', 'ADVANCED': 'adv', 'EXTREME': 'ext', 'MASTER': 'mas', 'FULL': 'real'}


def parse_hapadona_graphql(data, source):
    """One GraphQL page -> (raw songs, total count)."""
    if data.get('errors'):
        raise RuntimeError('Hapadona API: ' + '; '.join(str(e.get('message')) for e in data['errors'])[:300])
    page = ((data.get('data') or {}).get('simfiles')) or {}
    out = []
    for s in page.get('data') or []:
        if not isinstance(s, dict) or not s.get('title'):
            continue
        sid = s.get('id')
        levels = {}
        for f in s.get('dtxFiles') or []:
            key = HAPADONA_LEVELS.get(str(f.get('label') or '').upper())
            n = norm_level(f.get('level'))
            if key and n is not None:
                levels.setdefault(key, n)
        gid = s.get('googleDriveFileId')
        out.append({
            'id': str(sid) if sid not in (None, '') else None,
            'title': s.get('title'),
            'artist': s.get('artist') or '',
            'charter': 'Hapadona',
            'bpm': s.get('bpm'),
            'levels': levels,
            'url': s.get('downloadUrl') or (f'https://drive.google.com/file/d/{gid}/view' if gid else None),
            'previewUrl': s.get('previewUrl') or (f'https://chart.hapadona.com/{sid}/preview.mp3' if sid else None),
            'bannerUrl': f'https://chart.hapadona.com/{sid}/preview.jpg' if sid else None,
            'youtube': s.get('videoPreviewUrl') or None,
            'addedAt': s.get('publishDate'),
        })
    return out, int(page.get('count') or 0)


def fetch_hapadona(source, timeout, post=None):
    endpoint = source['apiBase'].rstrip('/') + '/graphql'
    post = post or (lambda body: json.loads(http_request(
        endpoint, timeout, data=json.dumps(body).encode('utf-8'),
        headers={'User-Agent': BROWSER_UA, 'Content-Type': 'application/json', 'Origin': 'https://dtx.hapadona.com'},
    ).decode('utf-8')))
    out, page = [], 1
    while page <= 200:
        songs, count = parse_hapadona_graphql(post({'query': HAPADONA_QUERY, 'variables': {
            'scope': 'PUBLISHED', 'page': page, 'pageSize': HAPADONA_PAGE}}), source)
        out += songs
        if not songs or len(out) >= count:
            break
        page += 1
    return out

# ---- Jumprocks (Drum Game dtx-maps.json) ----

def parse_jumprocks(data, source):
    out = []
    for key, m in (data.get('Maps') or {}).items():
        if not isinstance(m, dict) or not m.get('Title'):
            continue
        n = norm_level(m.get('DifficultyString'))
        tags = m.get('Tags') or ''
        out.append({
            'id': str(m.get('Id') or key),
            'title': m.get('Title'),
            'artist': m.get('Artist') or '',
            'charter': m.get('Mapper') or source.get('charter') or 'Jumprocks',
            'folder': m.get('RomanTitle') or '',
            'bpm': m.get('MedianBPM'),
            'levels': {'ext': n} if n is not None else {},
            'addedAt': m.get('Date'),
            'bannerUrl': m.get('ImageUrl'),
            'youtube': f"https://www.youtube.com/watch?v={m['YouTubeId']}" if m.get('YouTubeId') else None,
            'url': m.get('DownloadUrl'),
            'genre': ' '.join(tags) if isinstance(tags, list) else tags,
        })
    return out


def fetch_jumprocks(source, timeout):
    return parse_jumprocks(http_json(source['url'], timeout), source)

# ---- OneDrive (anonymous Badger token; public share links) ----

OD_BADGER_URL = 'https://api-badgerp.svc.ms/v1.0/token'
OD_APP_ID = '5cbed6ac-a083-4e14-b191-b4ba07653de2'
OD_API = 'https://api.onedrive.com/v1.0'
OD_DELAY = 0.05
_od_token = {'token': None}


def onedrive_share_id(url):
    return 'u!' + base64.urlsafe_b64encode(str(url).encode('utf-8')).decode('ascii').rstrip('=')


def _badger_token(timeout, force=False):
    if force or not _od_token['token']:
        data = json.loads(http_request(OD_BADGER_URL, timeout, data=json.dumps({'appId': OD_APP_ID}).encode('utf-8'),
                                       headers={'Content-Type': 'application/json'}).decode('utf-8'))
        if not data.get('token'):
            raise RuntimeError('OneDrive: no Badger token')
        _od_token['token'] = data['token']
    return _od_token['token']


def onedrive_api(url, timeout=DEFAULT_TIMEOUT, redeem=False):
    """GET an api.onedrive.com URL as JSON; one token refresh on 401/403."""
    for attempt in (0, 1):
        headers = {'Authorization': 'Badger ' + _badger_token(timeout, force=attempt == 1)}
        if redeem:
            headers['Prefer'] = 'autoredeem'
        try:
            return json.loads(http_request(url, timeout, headers=headers).decode('utf-8'))
        except HTTPStatusError as e:
            if attempt == 0 and e.code in (401, 403):
                continue
            raise
    raise RuntimeError('unreachable')


def onedrive_child_url(drive_id, item_id, sid):
    return f'https://onedrive.live.com/?cid={drive_id}&id={item_id}#odshare={sid}'


def clean_od_genre(name):
    return re.sub(r'^DTXFiles\.\s*', '', str(name or '')).strip()


def onedrive_file_song(item, path, source, url):
    name = item.get('name') or ''
    title, artist = title_from_filename(name, source.get('filenameOrder', 'artist-title'))
    m = ARCHIVE_EXT_RE.search(name)
    return {
        'id': item.get('id'),
        'title': title,
        'artist': artist,
        'genre': source.get('genre') or (clean_od_genre(path[0]) if path else ''),
        'comment': ' / '.join(clean_od_genre(p) for p in path),
        'url': url,
        'filename': name,
        'archive': m.group(1).lower() if m else None,
        'size': item.get('size'),
        'homepage': source.get('shareUrl') or source.get('url'),
        **folder_pack(path, source),
    }


def walk_onedrive(root, sid, source, list_children, max_depth=DRIVE_MAX_DEPTH, delay=OD_DELAY):
    """root: the share's driveItem; list_children(drive_id, item_id) -> [items].
    Every .zip / .rar / .7z becomes a song with a folder-child link."""
    out, seen = [], set()
    share_url = source.get('shareUrl') or source.get('url')
    if 'folder' not in root:
        if ARCHIVE_EXT_RE.search(root.get('name') or ''):
            out.append(onedrive_file_song(root, [], source, share_url))
        return out

    if source.get('songFolders'):
        # One listing: root archives as usual, each non-empty sub-folder is a
        # loose song folder (the browser lists and fetches its files).
        drive_id = (root.get('parentReference') or {}).get('driveId') or root['id'].split('!')[0].lower()
        for c in list_children(drive_id, root['id']):
            cdrive = (c.get('parentReference') or {}).get('driveId') or drive_id
            if 'folder' not in c:
                if ARCHIVE_EXT_RE.search(c.get('name') or ''):
                    out.append(onedrive_file_song(c, [], source, onedrive_child_url(cdrive, c['id'], sid)))
            elif (c.get('folder') or {}).get('childCount', 1) > 0 and c.get('name'):
                title, artist = title_from_filename(c['name'], source.get('filenameOrder', 'artist-title'))
                out.append({
                    'id': c['id'],
                    'title': title,
                    'artist': artist,
                    'url': onedrive_child_url(cdrive, c['id'], sid) + '&folder=1',
                    'folder': c['name'],
                    'size': c.get('size'),
                    'homepage': share_url,
                })
        return out

    def walk(item, path, depth):
        drive_id = (item.get('parentReference') or {}).get('driveId') or item['id'].split('!')[0].lower()
        if item['id'] in seen:
            return
        seen.add(item['id'])
        children = list_children(drive_id, item['id'])
        for c in children:
            if 'folder' not in c and ARCHIVE_EXT_RE.search(c.get('name') or ''):
                cdrive = (c.get('parentReference') or {}).get('driveId') or drive_id
                out.append(onedrive_file_song(c, path, source, onedrive_child_url(cdrive, c['id'], sid)))
        for c in children:
            if 'folder' in c and depth < max_depth:
                if delay:
                    time.sleep(delay)
                walk(c, path + [c.get('name') or ''], depth + 1)

    walk(root, [], 0)
    return out


def _od_children(timeout):
    def list_children(drive_id, item_id):
        url = (f'{OD_API}/drives/{urllib.parse.quote(drive_id, safe="")}/items/{urllib.parse.quote(item_id, safe="")}'
               '/children?$top=1000&$select=id,name,size,folder,file,parentReference')
        items = []
        while url:
            data = onedrive_api(url, timeout)
            items += data.get('value') or []
            url = data.get('@odata.nextLink')
            if url:
                time.sleep(OD_DELAY)
        return items
    return list_children


def fetch_onedrive_folder(source, timeout):
    sid = onedrive_share_id(source['url'])
    root = onedrive_api(f'{OD_API}/shares/{sid}/driveItem?$select=id,name,folder,file,size,parentReference',
                        timeout, redeem=True)
    return walk_onedrive(root, sid, source, _od_children(timeout))


OD_PAGE_LINK_RE = re.compile(r'<a\b[^>]*?\bhref\s*=\s*["\'](https?://1drv\.ms/[^"\']+)["\'][^>]*>(.*?)</a>', re.I | re.S)
OD_PAGE_SKIP_RE = re.compile(r'template', re.I)


def parse_onedrive_page(text):
    """HTML page -> [(1drv.ms url, label)], song folders only, deduplicated."""
    out, seen = [], set()
    for m in OD_PAGE_LINK_RE.finditer(text or ''):
        url = html.unescape(m.group(1)).strip()
        label = re.sub(r'\s+', ' ', html.unescape(re.sub(r'<[^>]+>', '', m.group(2)))).strip()
        if not label or OD_PAGE_SKIP_RE.search(label) or url in seen:
            continue
        seen.add(url)
        out.append((url, label))
    return out


def fetch_onedrive_page(source, timeout):
    out, errors = [], []
    links = parse_onedrive_page(http_text(source['url'], timeout))
    if not links:
        raise RuntimeError('No OneDrive links found on the page')
    for url, label in links:
        try:
            out += fetch_onedrive_folder({**source, 'url': url, 'shareUrl': url, 'genre': label,
                                          'pack': label, 'packKind': 'game'}, timeout)
        except Exception as e:  # noqa: BLE001 — one folder never breaks the page
            errors.append(f'{label}: {e}')
    if not out and errors:
        raise RuntimeError('; '.join(errors)[:300])
    return out

# ---- AES-128 (pure Python, for MEGA folder keys / attributes) ----

def _aes_tables():
    exp, log = [0] * 510, [0] * 256
    x = 1
    for i in range(255):  # powers of the generator 3 in GF(2^8)
        exp[i] = exp[i + 255] = x
        log[x] = i
        x ^= ((x << 1) ^ (0x11b if x & 0x80 else 0)) & 0x1ff
    sbox = [0] * 256
    for a in range(256):
        b = exp[255 - log[a]] if a else 0  # multiplicative inverse
        s = b
        for _ in range(4):
            b = ((b << 1) | (b >> 7)) & 0xff
            s ^= b
        sbox[a] = s ^ 0x63
    inv = [0] * 256
    for a, s in enumerate(sbox):
        inv[s] = a

    def mul(a, b):
        return exp[log[a] + log[b]] if a and b else 0
    return sbox, inv, {k: [mul(a, k) for a in range(256)] for k in (2, 3, 9, 11, 13, 14)}


_SBOX, _INV_SBOX, _MUL = _aes_tables()


def aes128_expand_key(key):
    """16-byte key -> 11 round keys of 16 bytes."""
    if len(key) != 16:
        raise ValueError('AES-128 needs a 16-byte key')
    w = list(key)
    rcon = 1
    for i in range(4, 44):
        t = w[4 * i - 4:4 * i]
        if i % 4 == 0:
            t = [_SBOX[t[1]] ^ rcon, _SBOX[t[2]], _SBOX[t[3]], _SBOX[t[0]]]
            rcon = _MUL[2][rcon]
        w += [w[4 * i - 16 + j] ^ t[j] for j in range(4)]
    return [w[16 * r:16 * r + 16] for r in range(11)]


def _shift(s, sign):  # state is column-major: byte i = row i % 4, column i // 4
    return [s[(i + sign * 4 * (i % 4)) % 16] for i in range(16)]


def aes128_encrypt_block(key, block, rk=None):
    rk = rk or aes128_expand_key(key)
    s = [b ^ k for b, k in zip(block, rk[0])]
    m2, m3 = _MUL[2], _MUL[3]
    for r in range(1, 11):
        s = _shift([_SBOX[b] for b in s], 1)
        if r < 10:
            t = []
            for c in range(0, 16, 4):
                a0, a1, a2, a3 = s[c:c + 4]
                t += [m2[a0] ^ m3[a1] ^ a2 ^ a3, a0 ^ m2[a1] ^ m3[a2] ^ a3,
                      a0 ^ a1 ^ m2[a2] ^ m3[a3], m3[a0] ^ a1 ^ a2 ^ m2[a3]]
            s = t
        s = [b ^ k for b, k in zip(s, rk[r])]
    return bytes(s)


def aes128_decrypt_block(key, block, rk=None):
    rk = rk or aes128_expand_key(key)
    s = [b ^ k for b, k in zip(block, rk[10])]
    m9, m11, m13, m14 = _MUL[9], _MUL[11], _MUL[13], _MUL[14]
    for r in range(9, -1, -1):
        s = [_INV_SBOX[b] for b in _shift(s, -1)]
        s = [b ^ k for b, k in zip(s, rk[r])]
        if r:
            t = []
            for c in range(0, 16, 4):
                a0, a1, a2, a3 = s[c:c + 4]
                t += [m14[a0] ^ m11[a1] ^ m13[a2] ^ m9[a3], m9[a0] ^ m14[a1] ^ m11[a2] ^ m13[a3],
                      m13[a0] ^ m9[a1] ^ m14[a2] ^ m11[a3], m11[a0] ^ m13[a1] ^ m9[a2] ^ m14[a3]]
            s = t
    return bytes(s)


def aes128_ecb_decrypt(key, data):
    rk = aes128_expand_key(key)
    return b''.join(aes128_decrypt_block(key, data[i:i + 16], rk) for i in range(0, len(data) - 15, 16))


def aes128_cbc_decrypt_zero_iv(key, data):
    rk = aes128_expand_key(key)
    out, prev = [], bytes(16)
    for i in range(0, len(data) - 15, 16):
        blk = data[i:i + 16]
        out.append(bytes(a ^ b for a, b in zip(aes128_decrypt_block(key, blk, rk), prev)))
        prev = blk
    return b''.join(out)

# ---- MEGA public folders ----

MEGA_API = 'https://g.api.mega.co.nz/cs'


def b64url_decode(s):
    s = str(s or '').replace('-', '+').replace('_', '/').replace(',', '')
    return base64.b64decode(s + '=' * (-len(s) % 4))


def parse_mega_folder_url(url):
    """mega.nz/folder/<id>#<key> or legacy mega(.co).nz/#F!<id>!<key> -> (folder_id, folder_key_b64)."""
    u = urllib.parse.urlparse(str(url or '').strip())
    if not re.fullmatch(r'(?:www\.)?mega\.(?:nz|co\.nz)', (u.hostname or '').lower()):
        raise ValueError(f'Not a MEGA link: {url}')
    m = re.match(r'^/folder/([\w-]+)/?$', u.path)
    if m:
        k = re.match(r'^([\w-]+)', u.fragment)
        if k:
            return m.group(1), k.group(1)
    m = re.match(r'^F!([\w-]+)!([\w-]+)', u.fragment)
    if m and u.path in ('', '/'):
        return m.group(1), m.group(2)
    raise ValueError(f'Not a MEGA folder link: {url}')


def _mega_node_name(node, folder_key):
    """(aes key, name) of a folder-shared node, or (None, None) if it can't be decrypted."""
    want = 32 if node.get('t') == 0 else 16
    for part in str(node.get('k') or '').split('/'):
        enc = part.split(':', 1)[-1]
        try:
            raw = b64url_decode(enc)
        except ValueError:
            continue
        if len(raw) != want:
            continue
        k = aes128_ecb_decrypt(folder_key, raw)
        aes_key = bytes(k[i] ^ k[i + 16] for i in range(16)) if want == 32 else k
        try:
            attr = aes128_cbc_decrypt_zero_iv(aes_key, b64url_decode(node.get('a') or '')).rstrip(b'\0')
        except ValueError:
            continue
        if attr.startswith(b'MEGA{'):
            try:
                return aes_key, json.loads(attr[4:].decode('utf-8', 'replace')).get('n')
            except json.JSONDecodeError:
                continue
    return None, None


def parse_mega_folder_nodes(nodes, folder_id, folder_key_b64, source):
    """The `f` node list of a public folder -> raw songs (.zip / .rar / .7z files)."""
    folder_key = b64url_decode(folder_key_b64)
    if len(folder_key) != 16:
        raise RuntimeError('MEGA: bad folder key')
    info = {}
    for n in nodes:
        if n.get('t') in (0, 1) and n.get('h'):
            info[n['h']] = (n, _mega_node_name(n, folder_key)[1])

    def path_of(n):
        out, p, seen = [], n.get('p'), set()
        while p in info and p not in seen:
            seen.add(p)
            parent, name = info[p]
            if parent.get('p') not in info:  # the shared root itself
                break
            out.append(name or '?')
            p = parent.get('p')
        return out[::-1]

    out = []
    # Loose song folders: direct files include a chart and no archive.
    direct = {}
    for n, name in info.values():
        if n.get('t') == 0 and name:
            direct.setdefault(n.get('p'), []).append((n, name))
    song_dirs = set()
    for h, (n, name) in info.items():
        kids = direct.get(h) or []
        if (n.get('t') == 1 and name and any(CHART_FILE_RE.search(fn) for _, fn in kids)
                and not any(ARCHIVE_EXT_RE.search(fn) for _, fn in kids)):
            song_dirs.add(h)

    def inside_song_dir(n):
        p, seen = n.get('p'), set()
        while p in info and p not in seen:
            if p in song_dirs:
                return True
            seen.add(p)
            p = info[p][0].get('p')
        return False

    for h, (n, name) in info.items():
        if h not in song_dirs or inside_song_dir(n):
            continue  # a sub-folder of a song folder downloads with it
        parent_path = path_of(n)
        title, artist = title_from_filename(name, source.get('filenameOrder', 'artist-title'))
        out.append({
            'id': h,
            'title': title,
            'artist': artist,
            'genre': source.get('genre') or (clean_od_genre(parent_path[0]) if parent_path else ''),
            'comment': ' / '.join(parent_path),
            'url': f'https://mega.nz/folder/{folder_id}#{folder_key_b64}/folder/{h}',
            'folder': name,
            'size': sum(f.get('s') or 0 for f, fn in direct[h] if not VIDEO_EXT_RE.search(fn)) or None,
            'addedAt': n['ts'] * 1000 if isinstance(n.get('ts'), (int, float)) else None,
            'homepage': source['url'],
            **folder_pack(parent_path, source),
        })

    for h, (n, name) in info.items():
        if n.get('t') != 0 or not name or not ARCHIVE_EXT_RE.search(name):
            continue
        path = path_of(n)
        title, artist = title_from_filename(name, source.get('filenameOrder', 'artist-title'))
        out.append({
            'id': h,
            'title': title,
            'artist': artist,
            'genre': source.get('genre') or (clean_od_genre(path[0]) if path else ''),
            'comment': ' / '.join(path),
            'url': f'https://mega.nz/folder/{folder_id}#{folder_key_b64}/file/{h}',
            'filename': name,
            'size': n.get('s'),
            'addedAt': n['ts'] * 1000 if isinstance(n.get('ts'), (int, float)) else None,
            'homepage': source['url'],
            **folder_pack(path, source),
        })
    return out


def fetch_mega_folder(source, timeout, post=None):
    folder_id, key = parse_mega_folder_url(source['url'])
    url = f'{MEGA_API}?id=1&n={folder_id}'
    post = post or (lambda: json.loads(http_request(url, timeout, data=b'[{"a":"f","c":1,"r":1}]',
                                                    headers={'Content-Type': 'text/plain'}).decode('utf-8')))
    data = post()
    res = data[0] if isinstance(data, list) and data else data
    if isinstance(res, int):
        raise RuntimeError(f'MEGA API error {res} (folder deleted, taken down or link expired)')
    if not isinstance(res, dict) or not isinstance(res.get('f'), list):
        raise RuntimeError('MEGA: unexpected folder listing')
    return parse_mega_folder_nodes(res['f'], folder_id, key, source)

# ---- MediaFire public folders ----

MF_API = 'https://www.mediafire.com/api/1.5/folder/get_content.php'
MF_DELAY = 0.15
MF_MAX_DEPTH = 3
MF_MAX_REQUESTS = 80


def walk_mediafire(source, get_json, max_depth=MF_MAX_DEPTH, max_requests=MF_MAX_REQUESTS, delay=MF_DELAY):
    """get_json(url) -> parsed API JSON. Every .zip / .rar / .7z becomes a song."""
    out, seen, budget = [], set(), {'n': max_requests}
    homepage = source.get('homepage') or f"https://www.mediafire.com/folder/{source['folderKey']}/"

    def listing(key, kind):
        items, chunk = [], 1
        while budget['n'] > 0:
            if delay and budget['n'] < max_requests:
                time.sleep(delay)
            budget['n'] -= 1
            data = get_json(f'{MF_API}?folder_key={key}&content_type={kind}&response_format=json&chunk={chunk}')
            resp = data.get('response') or {}
            if resp.get('result') != 'Success':
                raise RuntimeError(f"MediaFire: {resp.get('message') or resp.get('result') or 'bad response'}")
            fc = resp.get('folder_content') or {}
            items += fc.get(kind) or []
            if fc.get('more_chunks') != 'yes':
                break
            chunk += 1
        return items

    def walk(key, path, depth):
        if key in seen:
            return
        seen.add(key)
        for f in listing(key, 'files'):
            name = str(f.get('filename') or '')
            if not f.get('quickkey') or not ARCHIVE_EXT_RE.search(name):
                continue
            title, artist = title_from_filename(name, source.get('filenameOrder', 'artist-title'))
            size = str(f.get('size') or '')
            out.append({
                'id': f['quickkey'],
                'title': title,
                'artist': artist,
                'genre': source.get('genre') or (path[0] if path else ''),
                'comment': ' / '.join(path),
                'url': f"https://www.mediafire.com/file/{f['quickkey']}/{urllib.parse.quote(name)}/file",
                'filename': name,
                'size': int(size) if size.isdigit() else None,
                'addedAt': f.get('created_utc') or f.get('created'),
                'homepage': homepage,
                **folder_pack(path, source),
            })
        if depth >= max_depth:
            return
        for d in listing(key, 'folders'):
            if d.get('folderkey'):
                walk(d['folderkey'], path + [str(d.get('name') or '')], depth + 1)

    walk(source['folderKey'], [], 0)
    return out


def fetch_mediafire_folder(source, timeout):
    return walk_mediafire(source, lambda u: http_json(u, timeout))

# ---- FC2 blogs & static link pages ----

FC2_DELAY = 0.2
FC2_MAX_POSTS = 40
FC2_ENTRY_RE = re.compile(r'<a\b[^>]*?\bhref\s*=\s*["\']([^"\']*?blog-entry-(\d+)\.html)[^"\']*["\'][^>]*>(.*?)</a>',
                          re.I | re.S)
FC2_BODY_RE = re.compile(r'<(?:div|section|article)\b[^>]*\bclass\s*=\s*["\'][^"\']*(?:entry[_-]?(?:body|text|content)'
                         r'|inner-contents|post-body|article-body)', re.I)
FC2_BODY_END_RE = re.compile(r'entry[_-]footer|<footer\b|id=["\']comment|class=["\'][^"\']*comment|fc2button-clap', re.I)
FC2_TAG_RE = re.compile(r'^\s*[「『\[【(（]?\s*DTX\w*\s*[」』\]】)）]\s*|^\s*【[^】]{0,24}】\s*', re.I)
FC2_NUMBERED_RE = re.compile(r'^\s*(?:No\.?\s*)?\d+\s*(?:曲目|th|\.)?\s*[「『](.+?)[」』]\s*(.*)$'
                             r'|^\s*\d+\s*曲目\s*[:：]\s*(.+)$')
FC2_NO_RE = re.compile(r'^\s*No\.?\s*\d+\s+')
FC2_TIEIN_RE = re.compile(r'^(?:OP|ED|IN|挿入歌|主題歌)\d*\s*[:：]\s*[「『]?(.+?)[」』]?$', re.I)  # "ED：Song"
FC2_NOTICE_RE = re.compile(r'お知らせ|告知|更新終了|閉鎖|移転のご案内')
# Anchor texts that name a host or an action, not a song.
GENERIC_LABEL_RE = re.compile(r'^(?:download|dl|ダウンロード|ここ|こちら|コチラ|here|click.*|link|リンク.*|mirror\d*|mega|'
                              r'mediafire|google ?drive|drive|onedrive|dropbox|uploader|譜面|dtx|zip|rar|7z|'
                              r'(?:\S+\.(?:zip|rar|7z)))$', re.I)


def clean_text(h):
    return re.sub(r'\s+', ' ', html.unescape(re.sub(r'<[^>]+>', ' ', h or ''))).strip()


def is_file_link(url):
    """A download link (file host, Drive file, or a direct .zip / .rar / .7z) — not a folder or a page."""
    return bool(pick_download([url])) and not DL_PRIORITY[3].search(url)


def link_filename(url):
    """The archive name in a link path (…/x.zip, mediafire.com/file/<key>/x.zip/file), or None."""
    segs = [urllib.parse.unquote(s) for s in urllib.parse.urlparse(url).path.split('/') if s]
    return next((s for s in reversed(segs) if ARCHIVE_EXT_RE.search(s)), None)


def parse_fc2_archives(text, base_url):
    """archives.html -> [(post url, title)], newest entry first, deduplicated."""
    posts = {}
    for m in FC2_ENTRY_RE.finditer(text or ''):
        n = int(m.group(2))
        url = urllib.parse.urljoin(base_url.rstrip('/') + '/', html.unescape(m.group(1)))
        title = clean_text(m.group(3))
        if n not in posts or (title and not posts[n][1]):
            posts[n] = (url, title)
    return [posts[n] for n in sorted(posts, reverse=True)]


def fc2_title_artist(raw):
    """'「DTXMANIA」 Song｜Artist', '1279曲目「Song」', 'Song / Artist' -> (title, artist)."""
    t = html.unescape(str(raw or '')).strip()
    for _ in range(3):
        t2 = FC2_TAG_RE.sub('', t).strip()
        if t2 == t:
            break
        t = t2
    m = FC2_NUMBERED_RE.match(t)
    if m and m.group(3):
        t = m.group(3).strip()
    elif m:
        return m.group(1).strip(), re.sub(r'^[/／｜|\s-]+', '', m.group(2)).strip()
    t = FC2_NO_RE.sub('', t)
    parts = re.split(r'\s*[｜]\s*|\s+\|\s+', t, maxsplit=1)
    if len(parts) == 2 and parts[0] and parts[1]:
        return parts[0], parts[1]
    return split_title_artist(t) or (t, '')


def fc2_entry_body(page):
    m = FC2_BODY_RE.search(page or '')
    if not m:
        return page or ''
    end = FC2_BODY_END_RE.search(page, m.end())
    return page[m.start():end.start() if end else m.start() + 40000]


def _anchors(h, base):
    """[(absolute url, label text)] of every <a href> in `h`."""
    out = []
    for m in re.finditer(r'<a\b([^>]*)>(.*?)</a>', h or '', re.I | re.S):
        hm = re.search(r'\bhref\s*=\s*["\']([^"\']+)["\']', m.group(1), re.I)
        if hm:
            out.append((urllib.parse.urljoin(base, html.unescape(hm.group(1)).strip()), clean_text(m.group(2)), m))
    return out


def parse_fc2_post(page, post_url, post_title, source):
    """One blog post page -> raw songs (none without a download link)."""
    body = fc2_entry_body(page)
    links, seen = [], set()
    for url, label, _ in _anchors(body, post_url):
        if url not in seen and pick_download([url]):
            seen.add(url)
            links.append((url, label))
    for url in all_urls(body):
        if url not in seen and pick_download([url]):
            seen.add(url)
            links.append((url, ''))
    if not links:
        return []
    lines = html_lines(body)
    levels = {}
    bpm = scan_levels_bpm(lines, levels)
    fields = {}
    for ln in lines:
        for key, rx in FIELD_RE.items():
            m = rx.match(ln)
            if m and key not in fields:
                fields[key] = m.group(1).strip()
    raw_title = post_title
    if not raw_title:
        m = re.search(r'<h[12]\b[^>]*>(.*?)</h[12]>', page, re.S | re.I) or re.search(r'<title>(.*?)</title>', page, re.S | re.I)
        raw_title = re.split(r'\s+\|\s+', clean_text(m.group(1)))[0] if m else ''
    if FC2_NOTICE_RE.search(raw_title):
        return []  # "【重要】…のお知らせ": a notice that links somewhere, not a song
    title, artist = fc2_title_artist(raw_title)
    comment = ''
    m = FC2_TIEIN_RE.match(artist)
    if m:  # "Anime ｜ ED：Song": the song is the title, the anime the comment
        comment, title, artist = title, m.group(1).strip(), ''
    title, artist = fields.get('title') or title, fields.get('artist') or artist
    entry = re.search(r'blog-entry-(\d+)', post_url)
    dm = re.search(r'\bdatetime\s*=\s*["\']([^"\']+)["\']', page) or re.search(r'(\d{4})年(\d{1,2})月(\d{1,2})日', page)
    added = (dm.group(1) if dm.lastindex == 1 else '{}/{}/{}'.format(*dm.groups())) if dm else None
    images = [urllib.parse.urljoin(post_url, u) for u in html_images(body) if not re.search(r'\.gif(?:$|\?)', u, re.I)]
    youtube = next((youtube_id(u) for u in html_links(body) + all_urls(body) if YT_RE.search(u)), None)
    base = {'bpm': bpm, 'levels': levels, 'genre': fields.get('genre') or '', 'comment': comment, 'youtube': youtube,
            'bannerUrl': images[0] if images else None, 'homepage': post_url, 'addedAt': added}
    eid = f"e{entry.group(1)}" if entry else short_hash(post_url)
    files = [(u, lb) for u, lb in links if is_file_link(u)]
    labels = [lb for _, lb in files]
    if len(files) >= 2 and all(lb and not GENERIC_LABEL_RE.match(lb) for lb in labels) and len(set(labels)) == len(labels):
        out = []  # a pack / song-list post: one song per labelled link
        pack = re.sub(r'\s+', ' ', raw_title or '').strip() or (f'{artist} - {title}' if artist and title else title)
        for u, lb in files:
            t, a = split_title_artist(lb) or (lb, '')
            out.append({**base, 'levels': {}, 'bpm': None, 'id': f'{eid}-{short_hash(u)[:6]}', 'title': t,
                        'artist': a, 'url': u, 'filename': link_filename(u),
                        **({'pack': pack, 'packKind': 'pack'} if pack else {})})
        return out
    if not title:
        return []
    url = pick_download([u for u, _ in links])
    return [{**base, 'id': eid, 'title': title, 'artist': artist, 'url': url, 'filename': link_filename(url)}]


def _reuse(song, source):
    """A previous catalog song -> a raw dict that make_song turns back into the same song."""
    raw = dict(song)
    prefix = f"{source['id']}:"
    if str(raw.get('id') or '').startswith(prefix):
        raw['id'] = raw['id'][len(prefix):]
    return raw


def fetch_fc2_blog(source, timeout, prev_songs=(), get=None, delay=FC2_DELAY):
    """Newest posts first; posts already in --prev are reused without a request."""
    get = get or (lambda u: http_text_auto(u, timeout))
    base = source['baseUrl'].rstrip('/')
    posts = parse_fc2_archives(get(base + '/archives.html'), base)
    if not posts:
        raise RuntimeError('FC2: no blog-entry links in archives.html')
    cached = {}
    for s in prev_songs:
        if s.get('homepage'):
            cached.setdefault(s['homepage'], []).append(s)
    limit = source.get('maxPosts', FC2_MAX_POSTS)
    out, fetched = [], 0
    for url, title in posts:
        if url in cached:
            out += [_reuse(s, source) for s in cached[url]]
            continue
        if limit is not None and fetched >= limit:
            continue
        if fetched and delay:
            time.sleep(delay)
        fetched += 1
        try:
            out += parse_fc2_post(get(url), url, title, source)
        except HTTPStatusError:
            continue  # one deleted post never breaks the blog
    return out


fetch_fc2_blog.uses_prev = True


def _enclosing(h, pos, tag, limit=4000):
    """(html of the <tag> element around `pos`, offset of pos in it), or (None, 0)."""
    start = h.rfind(f'<{tag}', 0, pos)
    if start < 0 or h.rfind(f'</{tag}', start, pos) >= 0:
        return None, 0
    end = h.find(f'</{tag}', pos)
    return h[start:end if end >= 0 else pos + limit], pos - start


def parse_html_links(text, page_url, source):
    """A static page -> raw songs, one per download link; the link text (or its
    table row) gives title / artist / levels."""
    out, seen = [], set()
    for url, label, m in _anchors(text, page_url):
        if url in seen or not is_file_link(url):
            continue
        seen.add(url)
        row, at_in_row = _enclosing(text, m.start(), 'tr')
        title, artist, levels, bpm, banner = label, '', {}, None, None
        if row:
            row_lines = html_lines(row)
            # artist: the first line after the link in its cell ("Title</a><br>Artist"), skipping "※ notes"
            after = row[at_in_row + len(m.group(0)):]
            after = after[:after.find('</td')] if '</td' in after else after
            artist = next((ln for ln in html_lines(after) if not re.match(r'[※＊]', ln)), '')
            for ln in row_lines:
                for k, v in PAIR_RE.findall(ln):
                    levels.setdefault(LEVEL_WORDS[k.lower()], v)
            if not levels:  # one unlabeled "LEVEL" cell: 6.20
                cells = [clean_text(c) for c in re.findall(r'<td\b[^>]*>(.*?)</td>', row + '</td>', re.I | re.S)]
                lv = next((c for c in reversed(cells) if re.fullmatch(r'\d{1,2}\.\d{1,2}', c)), None)
                if lv:
                    levels['lv'] = lv
            bpm = scan_levels_bpm(row_lines, levels)
            imgs = html_images(row)
            banner = urllib.parse.urljoin(page_url, imgs[0]) if imgs else None
        if not title or GENERIC_LABEL_RE.match(title):
            fname = link_filename(url)
            title = ARCHIVE_EXT_RE.sub('', fname) if fname else ''
        if title and not artist:
            title, artist = split_title_artist(title) or (title, '')
        if not title:
            continue
        out.append({'title': title, 'artist': artist, 'levels': levels, 'bpm': bpm, 'url': url,
                    'filename': link_filename(url), 'bannerUrl': banner, 'homepage': page_url})
    return out


def fetch_html_links(source, timeout, get=None, delay=FC2_DELAY, max_pages=20):
    get = get or (lambda u: http_text_auto(u, timeout))
    root = source['url']
    text = get(root)
    out = parse_html_links(text, root, source)
    if source.get('follow'):
        rp = urllib.parse.urlparse(root)
        base_dir = rp.path.rsplit('/', 1)[0] + '/'
        pages = []
        for url, _, _ in _anchors(text, root):
            u = urllib.parse.urlparse(url)
            url = url.split('#')[0]
            if (u.netloc == rp.netloc and u.path.startswith(base_dir) and re.search(r'\.html?$', u.path, re.I)
                    and url != root and url not in pages):
                pages.append(url)
        for url in pages[:max_pages]:
            if delay:
                time.sleep(delay)
            try:
                out += parse_html_links(get(url), url, source)
            except HTTPStatusError:
                continue
    return out

# ---- pasted links ----

LINK_PATTERNS = [
    ('gdrive-folder', re.compile(r'drive\.google\.com/(?:drive/(?:u/\d+/)?folders/|(?:embedded)?folderview\?id=|open\?id=)([\w-]{20,})')),
    ('google-sheet', re.compile(r'docs\.google\.com/spreadsheets/d/([\w-]{20,})')),
    ('archive-org', re.compile(r'archive\.org/details/([^/?#\s"\'<>]+)')),
    ('blogspot', re.compile(r'https?://([\w-]+\.blogspot\.com)')),
]


def import_links(text, known):
    """Sources from pasted text (Drive folders, Sheets, archive.org items, blogs) not in `known`."""
    seen_keys = {s.get('folderId') or s.get('spreadsheetId') or s.get('item') or s.get('host') for s in known}
    out = []
    for kind, rx in LINK_PATTERNS:
        for m in rx.finditer(text or ''):
            key = m.group(1).rstrip('.,;)')
            if key in seen_keys:
                continue
            seen_keys.add(key)
            short = re.sub(r'[^\w-]', '', key)[:10]
            if kind == 'gdrive-folder':
                out.append({'id': f'link-drive-{short}', 'name': f'Drive folder {short}', 'type': kind, 'folderId': key})
            elif kind == 'google-sheet':
                out.append({'id': f'link-sheet-{short}', 'name': f'Google Sheet {short}', 'type': kind,
                            'spreadsheetId': key, 'mode': 'xlsx'})
            elif kind == 'archive-org':
                item = urllib.parse.unquote(key)
                out.append({'id': f'link-ia-{short}', 'name': item, 'type': kind, 'item': item})
            else:
                out.append({'id': f"link-blog-{key.split('.')[0][:20]}", 'name': key, 'type': kind, 'host': key,
                            'titleFormat': 'artist-title'})
    return out

# ---- dedupe & assembly ----

def richness(song, stype):
    lv = len(song.get('levels') or {})
    extra = sum(1 for k in ('artist', 'bpm', 'bannerUrl', 'previewUrl', 'youtube', 'addedAt') if song.get(k))
    return TYPE_RANK.get(stype, 0) * 100 + lv * 3 + extra


def dedupe(songs_with_type):
    """[(song, source type)] -> songs; one per Google Drive fileId, keeping the
    richest metadata (Sheet / Blogger over a raw Drive folder listing) and filling
    its missing filename / size / banner etc. from the others.
    A packed archive (one fileId that some source lists under >= 2 distinct titles) keeps one
    song per (fileId, title) instead, so every song inside it survives."""
    titles = {}
    for song, _ in songs_with_type:
        fid = drive_file_id(song.get('url'))
        if fid:
            titles.setdefault((song.get('sourceId'), fid), set()).add(norm_text(song.get('title')))
    packed = {fid for (_, fid), t in titles.items() if len(t) >= 2}
    out, by_fid = [], {}
    for song, stype in songs_with_type:
        fid = drive_file_id(song.get('url'))
        if not fid:
            out.append([song, stype])
            continue
        if fid in packed:
            fid = (fid, norm_text(song.get('title')))
        if fid not in by_fid:
            by_fid[fid] = len(out)
            out.append([song, stype])
            continue
        slot = out[by_fid[fid]]
        keep, drop = (song, slot[0]) if richness(song, stype) > richness(slot[0], slot[1]) else (slot[0], song)
        for k in ('filename', 'size', 'bannerUrl', 'previewUrl', 'youtube', 'bpm', 'artist', 'genre', 'addedAt', 'folder'):
            if not keep.get(k) and drop.get(k):
                keep[k] = drop[k]
        if not keep.get('pack') and drop.get('pack'):  # pack and its kind travel together
            keep['pack'] = drop['pack']
            if drop.get('packKind'):
                keep['packKind'] = drop['packKind']
        slot[0] = keep
        if keep is song:
            slot[1] = stype
    return [s for s, _ in out]


FETCHERS = {
    'google-sheet': fetch_sheet,
    'blogspot': fetch_blog,
    'gdrive-folder': fetch_drive,
    'archive-org': fetch_archive,
    'hapadona': fetch_hapadona,
    'jumprocks': fetch_jumprocks,
    'onedrive-folder': fetch_onedrive_folder,
    'onedrive-page': fetch_onedrive_page,
    'mega-folder': fetch_mega_folder,
    'mediafire-folder': fetch_mediafire_folder,
    'fc2-blog': fetch_fc2_blog,
    'html-links': fetch_html_links,
}


def load_prev(path):
    if not path:
        return [], {}
    try:
        data = json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, json.JSONDecodeError):
        return [], {}
    songs = [s for s in data.get('songs') or [] if isinstance(s, dict) and s.get('sourceId')]
    status = {s.get('id'): s for s in data.get('sourceStatus') or [] if isinstance(s, dict)}
    return songs, status


def build_catalog(sources, fetchers=FETCHERS, timeout=DEFAULT_TIMEOUT, prev_songs=(), prev_status=None,
                  only=None, log=print):
    prev_by = {}
    for s in prev_songs:
        prev_by.setdefault(s['sourceId'], []).append(s)
    prev_status = prev_status or {}
    status, collected = [], []
    for src in sources:
        stype = src['type']
        if only and src['id'] not in only:
            kept = prev_by.get(src['id'], [])
            if kept:
                collected += [(s, stype) for s in kept]
                st = dict(prev_status.get(src['id']) or {'id': src['id'], 'name': src['name'], 'type': stype,
                                                         'ok': True, 'error': None})
                st['count'] = len(kept)
                status.append(st)
            continue
        t0 = time.time()
        try:
            fetcher = fetchers[stype]
            if getattr(fetcher, 'uses_prev', False):  # incremental: reuses this source's previous songs
                raw = fetcher(src, timeout, prev_songs=prev_by.get(src['id'], []))
            else:
                raw = fetcher(src, timeout)
            songs = unique_uids(tag_shared_archive_packs([make_song(f, src) for f in raw if f.get('title')]))
            collected += [(s, stype) for s in songs]
            status.append({'id': src['id'], 'name': src['name'], 'type': stype, 'count': len(songs), 'ok': True,
                           'error': None})
            log(f"  ok    {src['id']:<20} {len(songs):>6} songs  ({time.time() - t0:.1f}s)")
        except Exception as e:  # noqa: BLE001 — one source never breaks the build
            kept = prev_by.get(src['id'], [])
            collected += [(s, stype) for s in kept]
            msg = str(e)[:300] or type(e).__name__
            st = {'id': src['id'], 'name': src['name'], 'type': stype, 'count': len(kept), 'ok': False, 'error': msg}
            if kept:
                st['stale'] = True
            status.append(st)
            log(f"  FAIL  {src['id']:<20} {msg}" + (f'  (kept {len(kept)} previous)' if kept else ''))
    songs = dedupe(collected)
    counts = {}
    for s in songs:
        counts[s['sourceId']] = counts.get(s['sourceId'], 0) + 1
    for st in status:
        st['count'] = counts.get(st['id'], 0)
    return {
        'version': 1,
        'name': 'DTX Community Index',
        'generatedAt': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
        'sourceStatus': status,
        'songs': [{k: s[k] for k in SONG_FIELDS if k in s} for s in songs],
    }


def main(argv=None):
    ap = argparse.ArgumentParser(description='Build the DTX Web Player community catalog JSON.')
    ap.add_argument('--out', default='catalog/community.json', help='output JSON path')
    ap.add_argument('--prev', help="previous community.json; a failing source keeps its previous songs")
    ap.add_argument('--only', help='comma-separated source ids to fetch (others are kept from --prev)')
    ap.add_argument('--timeout', type=float, default=DEFAULT_TIMEOUT, help='per-request timeout in seconds')
    ap.add_argument('--import-links', help='text file of pasted links; Drive folders / Sheets / archive.org / '
                                           'blogspot links become extra sources')
    ap.add_argument('--list', action='store_true', help='list the configured sources and exit')
    ap.add_argument('--full-blogs', action='store_true',
                    help=f'FC2 blogs: fetch every post not in --prev (default: at most {FC2_MAX_POSTS} per run)')
    args = ap.parse_args(argv)

    sources = list(SOURCES)
    if args.full_blogs:
        sources = [{**s, 'maxPosts': None} if s['type'] == 'fc2-blog' else s for s in sources]
    if args.import_links:
        extra = import_links(Path(args.import_links).read_text(encoding='utf-8', errors='replace'), sources)
        print(f'Imported {len(extra)} extra source(s) from {args.import_links}')
        sources += extra
    if args.list:
        for s in sources:
            print(f"{s['id']:<22} {s['type']:<16} {s['name']}")
        return 0
    only = {x.strip() for x in args.only.split(',') if x.strip()} if args.only else None
    if only:
        unknown = only - {s['id'] for s in sources}
        if unknown:
            print('Unknown source id(s): ' + ', '.join(sorted(unknown)), file=sys.stderr)
            return 2

    prev_songs, prev_status = load_prev(args.prev)
    print(f'Fetching {len(only) if only else len(sources)} source(s)…')
    cat = build_catalog(sources, timeout=args.timeout, prev_songs=prev_songs, prev_status=prev_status, only=only)
    failed = [s for s in cat['sourceStatus'] if not s['ok']]
    print(f"\n{len(cat['songs'])} songs from {len(cat['sourceStatus'])} source(s); {len(failed)} failed"
          + (': ' + ', '.join(s['id'] for s in failed) if failed else ''))
    out = Path(args.out)
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(cat, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
    print(f'Wrote {out} ({out.stat().st_size:,} bytes)')
    return 0 if cat['songs'] else 1


if __name__ == '__main__':
    sys.exit(main())
