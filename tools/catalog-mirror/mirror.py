#!/usr/bin/env python3
"""Mirror DTX songs into your own Google Drive and write a catalog for DTX Web Player.

Many community packs live where a browser can't download them (OneDrive,
MEGA, MediaFire, Dropbox) or come as .rar / .7z. This tool takes them from a
local folder, an rclone remote, a MediaFire folder or a list of URLs; repacks
every song folder as a clean UTF-8 .zip (videos stripped by default); uploads
the zips to a Google Drive folder with rclone; and writes mirror-catalog.json,
which the player's Sources… dialog can load.

Python 3.10+ standard library, plus `rclone` (upload / rclone sources) and
optionally `7z` or `unrar` (for .rar / .7z).

    python3 tools/catalog-mirror/mirror.py --input ~/Downloads/packs --remote gdrive:DTX-Mirror \
        --charter "Some Charter" --upload-catalog
"""
from __future__ import annotations

import argparse
import base64
import hashlib
import html
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import time
import unicodedata
import urllib.parse
import urllib.request
import zipfile
from datetime import datetime, timezone
from pathlib import Path

UA = 'Mozilla/5.0 (compatible; DTXCatalogMirror/1.0)'
ARCHIVE_EXTS = {'.zip', '.rar', '.7z'}
CHART_EXTS = {'.dtx', '.gda', '.g2d'}
VIDEO_EXTS = {'.avi', '.mp4', '.m4v', '.mov', '.wmv', '.mpg', '.mpeg', '.webm', '.mkv', '.flv', '.ogv', '.asf'}
JUNK_NAMES = {'.ds_store', 'thumbs.db', 'desktop.ini'}
STORED_EXTS = {'.ogg', '.mp3', '.m4a', '.flac', '.opus', '.png', '.jpg', '.jpeg', '.gif', '.webp', '.xa'}
CATALOG_NAME = 'mirror-catalog.json'


class MirrorError(RuntimeError):
    pass


def log(*a):
    print(*a, flush=True)

# ---- text & DTX metadata ----

def decode_text(b):
    """Shift-JIS / UTF-8 / UTF-16 (with or without BOM) -> str."""
    if b.startswith(b'\xef\xbb\xbf'):
        return b[3:].decode('utf-8', 'replace')
    if b.startswith((b'\xff\xfe', b'\xfe\xff')):
        return b.decode('utf-16', 'replace')
    sample = b[:4000]
    if len(sample) >= 4:
        if sample[1::2].count(0) > len(sample) // 4:
            return b.decode('utf-16-le', 'replace')
        if sample[0::2].count(0) > len(sample) // 4:
            return b.decode('utf-16-be', 'replace')
    try:
        return b.decode('utf-8')
    except UnicodeDecodeError:
        return b.decode('cp932', 'replace')


HEADER_RE = re.compile(r'^\s*#([A-Za-z][A-Za-z0-9]*)(?:\s*:\s*|\s+)(.*?)\s*$')


def parse_headers(text):
    """'#KEY: value' / '#KEY value' lines -> {KEY: first value}."""
    out = {}
    for line in text.splitlines():
        m = HEADER_RE.match(line)
        if m:
            out.setdefault(m.group(1).upper(), m.group(2))
    return out


def _float(v):
    m = re.search(r'\d+(?:\.\d+)?', str(v or ''))
    return float(m.group(0)) if m else None


def dtx_level(h):
    """#DLEVEL (0–100, plus #DLVDEC hundredths) -> 0–10 scale, or None."""
    lv = _float(h.get('DLEVEL'))
    if not lv:
        return None
    if lv > 100:  # 3-digit style (765 = 7.65)
        lv = lv / 100
    elif float(lv).is_integer():  # classic 1–100 (65 = 6.5), DLVDEC adds hundredths (65 + 3 = 6.53)
        lv = lv / 10 + (_float(h.get('DLVDEC')) or 0) / 100
    elif lv > 10:
        lv = lv / 10
    lv = round(lv, 2)
    return lv if 0 < lv <= 10 else None


LEVEL_WORDS = {'bsc': 'bsc', 'basic': 'bsc', 'nov': 'bsc', 'novice': 'bsc', 'adv': 'adv', 'advanced': 'adv',
               'ext': 'ext', 'extreme': 'ext', 'mas': 'mas', 'mstr': 'mas', 'master': 'mas', 'real': 'real'}
LX = ['bsc', 'adv', 'ext', 'mas', 'real']
LEVEL_WORD_RE = re.compile(r'(?<![a-z])(bsc|basic|nov|novice|adv|advanced|ext|extreme|mas|mstr|master|real)(?![a-z])')


def label_key(text):
    m = LEVEL_WORD_RE.search(str(text or '').lower())
    return LEVEL_WORDS[m.group(1)] if m else None


def _num(x):
    return int(x) if float(x).is_integer() else x


def song_metadata(folder):
    """A song folder -> {title, artist, bpm, genre, levels, charts}."""
    folder = Path(folder)
    charts = sorted(p for p in folder.iterdir() if p.is_file() and p.suffix.lower() in CHART_EXTS)
    heads = {p.name: parse_headers(decode_text(p.read_bytes())) for p in charts}
    setdef = next((p for p in folder.iterdir() if p.is_file() and p.name.lower() == 'set.def'), None)
    sd = {}
    slots = []
    if setdef:
        sd = parse_headers(decode_text(setdef.read_bytes()))
        for i in range(1, 6):
            f = sd.get(f'L{i}FILE')
            if f:
                slots.append((i, sd.get(f'L{i}LABEL', ''), Path(f.replace('\\', '/')).name))

    by_lower = {k.lower(): v for k, v in heads.items()}
    levels = {}
    if slots:
        for i, label, fname in slots:
            h = by_lower.get(fname.lower())
            lv = dtx_level(h) if h else None
            key = label_key(label) or LX[i - 1]
            if lv is not None and key not in levels:
                levels[key] = lv
    if not levels:
        rated = [(name, dtx_level(h)) for name, h in heads.items()]
        rated = [(n, lv) for n, lv in rated if lv is not None]
        hinted = {label_key(Path(n).stem): lv for n, lv in rated if label_key(Path(n).stem)}
        if hinted and len(hinted) == len(rated):
            levels = hinted
        elif len(rated) == 1:
            levels = {'lv': rated[0][1]}
        else:
            for key, (_, lv) in zip(LX, sorted(rated, key=lambda x: x[1])):
                levels[key] = lv

    ordered = [heads[n] for _, _, n in slots if n in heads] + list(heads.values())
    pick = lambda k: next((h[k].strip() for h in ordered if h.get(k, '').strip()), '')  # noqa: E731
    title = (sd.get('TITLE') or '').strip() or pick('TITLE') or folder.name
    bpm = _float(pick('BPM'))
    return {
        'title': title,
        'artist': pick('ARTIST'),
        'bpm': _num(round(bpm, 2)) if bpm else None,
        'genre': pick('GENRE'),
        'levels': {k: _num(v) for k, v in levels.items()},
        'charts': len(charts),
    }

# ---- archives ----

def zip_member_name(info):
    """A zip member's real name: UTF-8 flag, else UTF-8 or Shift-JIS bytes read as cp437."""
    name = info.filename
    if info.flag_bits & 0x800:
        return name
    try:
        raw = name.encode('cp437')
    except UnicodeEncodeError:
        return name
    for enc in ('utf-8', 'cp932'):
        try:
            return raw.decode(enc)
        except UnicodeDecodeError:
            continue
    return name


def safe_join(dest, name):
    parts = [p for p in re.split(r'[\\/]+', name) if p not in ('', '.', '..')]
    if not parts:
        return None
    parts = [re.sub(r'[<>:"|?*\x00-\x1f]', '_', p) for p in parts]
    return Path(dest).joinpath(*parts)


def extract_zip(path, dest, password=None):
    with zipfile.ZipFile(path) as z:
        for info in z.infolist():
            target = safe_join(dest, zip_member_name(info))
            if target is None or info.is_dir():
                if target is not None:
                    target.mkdir(parents=True, exist_ok=True)
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            with z.open(info, pwd=password.encode() if password else None) as src, open(target, 'wb') as dst:
                shutil.copyfileobj(src, dst)


SEVENZIP_HINT = ('needs 7-Zip or unrar to extract .rar / .7z — install one: `brew install p7zip` '
                 '(or `brew install sevenzip`, or `brew install --cask rar` for unrar)')


def extract_with_tool(path, dest, password=None):
    seven = shutil.which('7z') or shutil.which('7zz') or shutil.which('7za')
    unrar = shutil.which('unrar')
    path, dest = str(path), str(dest)
    if seven:
        cmd = [seven, 'x', '-y', f'-o{dest}', f'-p{password or ""}', path]
    elif unrar and path.lower().endswith('.rar'):
        cmd = [unrar, 'x', '-o+', f'-p{password}' if password else '-p-', path, dest + os.sep]
    else:
        raise MirrorError(f'{Path(path).name} {SEVENZIP_HINT}')
    res = subprocess.run(cmd, stdin=subprocess.DEVNULL, capture_output=True, text=True)
    if res.returncode != 0:
        raise MirrorError(f'{Path(path).name}: extract failed ({(res.stderr or res.stdout).strip()[-300:]})')


def extract_archive(path, dest, password=None):
    Path(dest).mkdir(parents=True, exist_ok=True)
    if Path(path).suffix.lower() == '.zip':
        try:
            extract_zip(path, dest, password)
            return
        except (zipfile.BadZipFile, NotImplementedError, RuntimeError):
            if not (shutil.which('7z') or shutil.which('7zz') or shutil.which('7za')):
                raise
    extract_with_tool(path, dest, password)


def is_song_folder(d):
    try:
        return any(p.is_file() and (p.suffix.lower() in CHART_EXTS or p.name.lower() == 'set.def')
                   for p in Path(d).iterdir())
    except OSError:
        return False


def scan(root):
    """A folder -> (song folders, archive files); song folders are not descended into."""
    songs, archives = [], []
    root = Path(root)
    if root.is_file():
        return ([], [root]) if root.suffix.lower() in ARCHIVE_EXTS else ([], [])
    for dirpath, dirnames, filenames in os.walk(root):
        dirnames[:] = sorted(d for d in dirnames if d != '__MACOSX' and not d.startswith('.'))
        d = Path(dirpath)
        if is_song_folder(d):
            songs.append(d)
            dirnames[:] = []
            continue
        archives += [d / f for f in sorted(filenames) if Path(f).suffix.lower() in ARCHIVE_EXTS]
    return songs, archives

# ---- repacking ----

def unicodedata_nfc(s):
    return unicodedata.normalize('NFC', s)


def safe_filename(name):
    name = re.sub(r'[\\/:*?"<>|\x00-\x1f]', '_', unicodedata_nfc(name)).strip(' .')
    return name[:150] or 'song'


def repack(folder, out_zip, strip_videos=True):
    """A song folder -> a UTF-8 .zip with the folder as its root. Returns (files kept, videos dropped)."""
    folder = Path(folder)
    root = safe_filename(folder.name)
    kept = dropped = 0
    out_zip = Path(out_zip)
    out_zip.parent.mkdir(parents=True, exist_ok=True)
    tmp = out_zip.with_suffix('.zip.part')
    with zipfile.ZipFile(tmp, 'w', zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        for p in sorted(folder.rglob('*')):
            if not p.is_file() or p.name.lower() in JUNK_NAMES or '__MACOSX' in p.parts:
                continue
            ext = p.suffix.lower()
            if strip_videos and ext in VIDEO_EXTS:
                dropped += 1
                continue
            arc = root + '/' + unicodedata_nfc(p.relative_to(folder).as_posix())
            z.write(p, arc, compress_type=zipfile.ZIP_STORED if ext in STORED_EXTS else zipfile.ZIP_DEFLATED)
            kept += 1
    tmp.replace(out_zip)
    return kept, dropped

# ---- MediaFire ----

def mediafire_folder_key(value):
    s = str(value).strip()
    m = re.search(r'mediafire\.com/(?:folder/|\?|#)([A-Za-z0-9]+)', s)
    if m:
        return m.group(1)
    if re.fullmatch(r'[A-Za-z0-9]{8,20}', s):
        return s
    raise MirrorError(f'Not a MediaFire folder link: {value}')


def mediafire_api_url(key, content_type, chunk=1):
    return ('https://www.mediafire.com/api/1.4/folder/get_content.php?'
            + urllib.parse.urlencode({'folder_key': key, 'content_type': content_type, 'chunk': chunk,
                                      'response_format': 'json'}))


def parse_mediafire_content(data):
    """get_content.php JSON -> (folders [(key, name)], files [{name, url, size, quickkey}], more_chunks)."""
    resp = (data or {}).get('response') or {}
    if resp.get('result') != 'Success':
        raise MirrorError(f"MediaFire API: {resp.get('message') or resp.get('result') or 'bad response'}")
    fc = resp.get('folder_content') or {}
    folders = [(f.get('folderkey'), f.get('name') or f.get('folderkey')) for f in fc.get('folders') or []
               if f.get('folderkey')]
    files = []
    for f in fc.get('files') or []:
        qk = f.get('quickkey')
        name = f.get('filename') or qk
        url = ((f.get('links') or {}).get('normal_download')
               or (f'https://www.mediafire.com/file/{qk}/{urllib.parse.quote(name)}/file' if qk else None))
        if url:
            files.append({'name': name, 'url': url, 'size': int(f.get('size') or 0) or None, 'quickkey': qk})
    return folders, files, str(fc.get('more_chunks', 'no')).lower() == 'yes'


def walk_mediafire(key, get_json, path=(), depth=0, max_depth=8, seen=None):
    """-> [{name, url, size, path: [folder names]}] for every file under the folder."""
    seen = set() if seen is None else seen
    if key in seen or depth > max_depth:
        return []
    seen.add(key)
    out, subfolders = [], []
    for ctype in ('folders', 'files'):
        chunk = 1
        while True:
            folders, files, more = parse_mediafire_content(get_json(mediafire_api_url(key, ctype, chunk)))
            if ctype == 'folders':
                subfolders += folders
            else:
                out += [{**f, 'path': list(path)} for f in files]
            if not more:
                break
            chunk += 1
    for k, name in subfolders:
        out += walk_mediafire(k, get_json, (*path, name), depth + 1, max_depth, seen)
    return out


def mediafire_direct_link(page):
    """A MediaFire file page -> the direct download URL (the Download button)."""
    m = re.search(r'id="downloadButton"[^>]*?data-scrambled-url="([^"]+)"', page) or \
        re.search(r'data-scrambled-url="([^"]+)"[^>]*?id="downloadButton"', page)
    if m:
        try:
            return base64.b64decode(m.group(1)).decode('utf-8')
        except ValueError:
            pass
    m = re.search(r'href="(https?://download\d*\.mediafire\.com/[^"]+)"', page)
    if m:
        return html.unescape(m.group(1))
    raise MirrorError('MediaFire: download button not found (the file may be removed or need a captcha)')

# ---- HTTP downloads ----

def http_get(url, timeout=60):
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read()


def filename_from_response(resp, url):
    cd = resp.headers.get('Content-Disposition') or ''
    m = re.search(r"filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)", cd) or re.search(r'filename\s*=\s*"([^"]+)"', cd) \
        or re.search(r'filename\s*=\s*([^;]+)', cd)
    if m:
        return safe_filename(urllib.parse.unquote(m.group(1).strip()))
    seg = urllib.parse.urlparse(resp.geturl() or url).path.rstrip('/').split('/')[-1]
    return safe_filename(urllib.parse.unquote(seg) or 'download')


def download(url, dest_dir, name=None, size=None, resume=False):
    dest_dir = Path(dest_dir)
    dest_dir.mkdir(parents=True, exist_ok=True)
    if name and resume:
        p = dest_dir / safe_filename(name)
        if p.exists() and (not size or p.stat().st_size == size):
            log(f'  have  {p.name}')
            return p
    req = urllib.request.Request(url, headers={'User-Agent': UA})
    with urllib.request.urlopen(req, timeout=120) as r:
        if 'text/html' in (r.headers.get('Content-Type') or ''):
            raise MirrorError(f'{url} sent a web page, not a file')
        p = dest_dir / (safe_filename(name) if name else filename_from_response(r, url))
        if resume and p.exists() and (not size or p.stat().st_size == size):
            log(f'  have  {p.name}')
            return p
        tmp = p.with_name(p.name + '.part')
        with open(tmp, 'wb') as f:
            shutil.copyfileobj(r, f, 1 << 20)
    tmp.replace(p)
    log(f'  got   {p.name} ({p.stat().st_size:,} bytes)')
    return p


def resolve_url(url):
    """A listed link -> a direct download URL (MediaFire file pages, Drive file links)."""
    if re.search(r'mediafire\.com/(?:file|view|download)/', url):
        return mediafire_direct_link(http_get(url).decode('utf-8', 'replace'))
    m = re.search(r'drive\.google\.com/(?:file/d/|open\?id=|uc\?(?:.*&)?id=)([\w-]+)', url)
    if m:
        return f'https://drive.usercontent.google.com/download?id={m.group(1)}&export=download&confirm=t'
    return url

# ---- rclone ----

def rclone_exe():
    exe = shutil.which('rclone')
    if not exe:
        raise MirrorError('rclone not found — `brew install rclone`, then `rclone config` to add your Google Drive')
    return exe


def rclone(*args, capture=False):
    cmd = [rclone_exe(), *args]
    res = subprocess.run(cmd, capture_output=capture, text=True)
    if res.returncode != 0:
        raise MirrorError(f"rclone {' '.join(args[:2])} failed" + (f": {res.stderr.strip()[-400:]}" if capture else ''))
    return res.stdout if capture else ''


def remote_join(remote, name):
    return remote + name if remote.endswith((':', '/')) else f'{remote}/{name}'


def rclone_list(remote):
    """-> {name: {'id', 'size'}} for files directly in the remote folder (missing folder: {})."""
    try:
        out = rclone('lsjson', '--files-only', remote, capture=True)
    except MirrorError as e:
        if 'directory not found' in str(e).lower():
            return {}
        raise
    return {f['Name']: {'id': f.get('ID'), 'size': f.get('Size')} for f in json.loads(out or '[]')}

# ---- catalog ----

def drive_view_url(file_id):
    return f'https://drive.google.com/file/d/{file_id}/view?usp=sharing'


def drive_download_url(file_id):
    return f'https://drive.usercontent.google.com/download?id={file_id}&export=download&confirm=t'


def catalog_entry(meta, filename, file_id, size, charter='', genre='', origin='', source_name='My DTX Mirror'):
    """Fields named exactly as js/catalog.js parseJsonCatalog reads them."""
    uid = f'mirror:{file_id}'
    e = {
        'uid': uid,
        'id': file_id,  # parseJsonCatalog builds its uid from `id`
        'sourceId': 'mirror',
        'sourceName': source_name,
        'title': meta['title'],
        'artist': meta.get('artist') or '',
        'charter': charter or '',
        'bpm': meta.get('bpm'),
        'levels': meta.get('levels') or {},
        'genre': genre or meta.get('genre') or '',
        'comment': origin or '',
        'url': drive_view_url(file_id),
        'folder': Path(filename).stem,
        'filename': filename,
        'size': size or None,
        'addedAt': int(time.time() * 1000),
    }
    return {k: v for k, v in e.items() if v not in (None, '', {})}


def merge_catalog(existing, entries, name='My DTX Mirror'):
    """Merge new entries into an existing catalog (same filename or id: replaced)."""
    songs = [s for s in (existing or {}).get('songs') or [] if isinstance(s, dict)]
    fresh_keys = {e.get('filename') for e in entries} | {e.get('id') for e in entries}
    merged = [s for s in songs if s.get('filename') not in fresh_keys and s.get('id') not in fresh_keys]
    for e in entries:
        old = next((s for s in songs if s.get('filename') == e.get('filename')), None)
        if old and old.get('addedAt'):
            e = {**e, 'addedAt': old['addedAt']}
        merged.append(e)
    return {
        'version': 1,
        'name': (existing or {}).get('name') or name,
        'generatedAt': datetime.now(timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ'),
        'songs': merged,
    }


def load_json(path):
    try:
        return json.loads(Path(path).read_text(encoding='utf-8'))
    except (OSError, json.JSONDecodeError):
        return None

# ---- pipeline ----

def slug(s):
    return hashlib.sha1(str(s).encode('utf-8')).hexdigest()[:12]


def unique_name(name, taken):
    base, ext = os.path.splitext(name)
    n, out = 2, name
    while out.lower() in taken:
        out = f'{base} ({n}){ext}'
        n += 1
    taken.add(out.lower())
    return out


class Mirror:
    def __init__(self, args):
        self.a = args
        self.work = Path(args.work_dir).expanduser() if args.work_dir else Path(tempfile.mkdtemp(prefix='dtx-mirror-'))
        self.out = self.work / 'out'
        self.state_path = self.work / 'state.json'
        self.state = (load_json(self.state_path) or {}) if args.resume else {}
        self.taken = set()
        self.songs = []  # (meta, zip name, origin)
        self.errors = []

    def save_state(self):
        if not self.a.dry_run:
            self.work.mkdir(parents=True, exist_ok=True)
            self.state_path.write_text(json.dumps(self.state, ensure_ascii=False, indent=1), encoding='utf-8')

    # inputs -> local archive files / song folders
    def gather(self):
        items = []
        for p in self.a.input or []:
            p = Path(p).expanduser()
            if not p.exists():
                raise MirrorError(f'--input not found: {p}')
            songs, archives = scan(p)
            items += [('folder', s) for s in songs] + [('archive', x) for x in archives]
        for src in self.a.rclone_src or []:
            dest = self.work / 'rclone' / slug(src)
            if self.a.dry_run:
                log(f'[dry-run] would copy {src} -> {dest}')
                log(rclone('lsf', '-R', '--files-only', src, capture=True))
                continue
            log(f'Copying {src} …')
            rclone('copy', src, str(dest), '--progress')
            songs, archives = scan(dest)
            items += [('folder', s) for s in songs] + [('archive', x) for x in archives]
        for key in self.a.mediafire_folder or []:
            items += self.from_mediafire(mediafire_folder_key(key))
        if self.a.urls_file:
            items += self.from_urls(Path(self.a.urls_file).expanduser())
        return items

    def from_mediafire(self, key):
        files = walk_mediafire(key, lambda u: json.loads(http_get(u)))
        log(f'MediaFire folder {key}: {len(files)} file(s)')
        items = []
        for f in files:
            if Path(f['name']).suffix.lower() not in ARCHIVE_EXTS:
                continue
            if self.a.dry_run:
                log(f"[dry-run] would download {'/'.join(f['path'] + [f['name']])} ({f['size'] or '?'} bytes)")
                continue
            try:
                dest = self.work / 'downloads' / 'mediafire' / key / Path(*[safe_filename(x) for x in f['path']])
                existing = dest / safe_filename(f['name'])
                if self.a.resume and existing.exists() and (not f['size'] or existing.stat().st_size == f['size']):
                    items.append(('archive', existing))
                    continue
                link = mediafire_direct_link(http_get(f['url']).decode('utf-8', 'replace'))
                items.append(('archive', download(link, dest, f['name'], f['size'], self.a.resume)))
                time.sleep(0.5)
            except Exception as e:  # noqa: BLE001
                self.fail(f['name'], e)
        return items

    def from_urls(self, path):
        items = []
        for line in path.read_text(encoding='utf-8', errors='replace').splitlines():
            url = line.strip()
            if not url or url.startswith('#'):
                continue
            if re.search(r'mediafire\.com/folder/', url):
                items += self.from_mediafire(mediafire_folder_key(url))
                continue
            if self.a.dry_run:
                log(f'[dry-run] would download {url}')
                continue
            try:
                items.append(('archive', download(resolve_url(url), self.work / 'downloads' / 'urls', resume=self.a.resume)))
            except Exception as e:  # noqa: BLE001
                self.fail(url, e)
        return items

    def fail(self, what, err):
        self.errors.append((str(what), str(err)))
        log(f'  FAIL  {what}: {err}')

    def add_song(self, folder, origin):
        meta = song_metadata(folder)
        name = unique_name(safe_filename(Path(folder).name) + '.zip', self.taken)
        lv = ' '.join(f'{k}:{v}' for k, v in meta['levels'].items())
        log(f"  song  {name}  — {meta['title']} / {meta['artist'] or '?'}  {meta['bpm'] or ''}BPM  {lv}")
        if not self.a.dry_run:
            kept, dropped = repack(folder, self.out / name, strip_videos=not self.a.keep_videos)
            if dropped:
                log(f'        dropped {dropped} video file(s)')
        rec = {'meta': meta, 'zip': name, 'origin': origin}
        self.songs.append(rec)
        return rec

    def process(self, items):
        for kind, path in items:
            key = str(Path(path).resolve())
            if self.a.resume and key in self.state and all((self.out / r['zip']).exists() for r in self.state[key]):
                for r in self.state[key]:
                    self.taken.add(r['zip'].lower())
                    self.songs.append(r)
                log(f'  done  {Path(path).name} ({len(self.state[key])} song(s), resumed)')
                continue
            try:
                if kind == 'folder':
                    recs = [self.add_song(path, Path(path).parent.name)]
                else:
                    recs = self.process_archive(Path(path))
                self.state[key] = recs
                self.save_state()
            except Exception as e:  # noqa: BLE001 — one bad archive never stops the run
                self.fail(Path(path).name, e)

    def process_archive(self, path, depth=0):
        log(f'Extracting {path.name} …')
        dest = self.work / 'extract' / slug(str(path))
        shutil.rmtree(dest, ignore_errors=True)
        try:
            extract_archive(path, dest, self.a.password)
            songs, nested = scan(dest)
            recs = [self.add_song(s, path.name) for s in songs]
            if depth < 1:
                for n in nested:
                    recs += self.process_archive(n, depth + 1)
            if not recs and depth == 0:
                log(f'  (no .dtx found in {path.name})')
            return recs
        finally:
            shutil.rmtree(dest, ignore_errors=True)

    def upload(self):
        remote = self.a.remote
        if self.a.dry_run:
            log(f'[dry-run] would upload {len(self.songs)} zip(s) to {remote}')
            return {}
        log(f'Uploading to {remote} …')
        args = ['copy', str(self.out), remote, '--progress', '--include', '*.zip']
        if self.a.resume:
            args.append('--ignore-existing')
        rclone(*args)
        return rclone_list(remote)

    def write_catalog(self, listing):
        entries = []
        for rec in self.songs:
            f = listing.get(rec['zip'])
            if not f or not f.get('id'):
                self.fail(rec['zip'], 'not found on the remote after upload (no Drive ID)')
                continue
            entries.append(catalog_entry(rec['meta'], rec['zip'], f['id'], f.get('size'), self.a.charter,
                                         self.a.genre, rec['origin'], self.a.name))
        path = Path(self.a.catalog_out).expanduser()
        cat = merge_catalog(load_json(path), entries, self.a.name)
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(json.dumps(cat, ensure_ascii=False, separators=(',', ':')), encoding='utf-8')
        log(f"Wrote {path} ({len(cat['songs'])} songs, {len(entries)} from this run)")
        return path

    def upload_catalog(self, path):
        target = remote_join(self.a.remote, CATALOG_NAME)
        rclone('copyto', str(path), target)
        f = rclone_list(self.a.remote).get(CATALOG_NAME)
        if not f or not f.get('id'):
            raise MirrorError('uploaded the catalog but could not read its Drive ID')
        log('\nCatalog uploaded. In DTX Web Player open Catalog → Sources… and add:')
        log(f"  {drive_download_url(f['id'])}")
        log(f"(Drive page: {drive_view_url(f['id'])} — the folder must be shared as 'Anyone with the link')")

    def run(self):
        log(f'Work dir: {self.work}')
        items = self.gather()
        log(f'{len(items)} input(s)')
        self.process(items)
        if not self.songs:
            log('No songs found.')
            return 1 if self.errors else 0
        listing = self.upload()
        if self.a.dry_run:
            log(f'[dry-run] {len(self.songs)} song(s); nothing written')
        else:
            path = self.write_catalog(listing)
            if self.a.share_folder:
                log('Sharing folder: ' + rclone('link', self.a.remote, capture=True).strip())
            if self.a.upload_catalog:
                self.upload_catalog(path)
        if self.errors:
            log(f'\n{len(self.errors)} problem(s):')
            for what, err in self.errors:
                log(f'  {what}: {err}')
        if not self.a.work_dir and not self.a.dry_run:
            shutil.rmtree(self.work, ignore_errors=True)
        return 1 if self.errors else 0


def build_parser():
    ap = argparse.ArgumentParser(description='Repack DTX songs into your Google Drive and write a DTX Web Player catalog.')
    ap.add_argument('--input', action='append', help='local folder or .zip/.rar/.7z file (repeatable)')
    ap.add_argument('--rclone-src', action='append', help='rclone source, e.g. onedrive:Packs/RB (repeatable)')
    ap.add_argument('--mediafire-folder', action='append', help='MediaFire folder link or key (repeatable)')
    ap.add_argument('--urls-file', help='text file of download links, one per line (MediaFire, Drive, direct)')
    ap.add_argument('--remote', help='rclone Google Drive folder to upload to, e.g. gdrive:DTX-Mirror')
    ap.add_argument('--catalog-out', default=CATALOG_NAME, help=f'catalog JSON to write / merge (default {CATALOG_NAME})')
    ap.add_argument('--upload-catalog', action='store_true', help='also upload the catalog to --remote and print its link')
    ap.add_argument('--share-folder', action='store_true',
                    help="make --remote 'Anyone with the link' (rclone link); otherwise share it in Drive yourself")
    ap.add_argument('--charter', default='', help='charter name for every song')
    ap.add_argument('--genre', default='', help='genre for every song (default: #GENRE from the charts)')
    ap.add_argument('--name', default='My DTX Mirror', help='catalog name')
    ap.add_argument('--password', help='archive password (e.g. dtxmania)')
    vid = ap.add_mutually_exclusive_group()
    vid.add_argument('--strip-videos', dest='keep_videos', action='store_false', help='drop video files (default)')
    vid.add_argument('--keep-videos', dest='keep_videos', action='store_true', help='keep video files')
    ap.set_defaults(keep_videos=False)
    ap.add_argument('--resume', action='store_true', help='skip downloads, archives and uploads already done '
                                                          '(use with --work-dir)')
    ap.add_argument('--work-dir', help='keep downloads, zips and progress here (default: a temp dir, removed)')
    ap.add_argument('--dry-run', action='store_true', help='scan and show what would happen; no download/upload/write')
    return ap


def main(argv=None):
    ap = build_parser()
    a = ap.parse_args(argv)
    if not (a.input or a.rclone_src or a.mediafire_folder or a.urls_file):
        ap.error('give at least one of --input, --rclone-src, --mediafire-folder, --urls-file')
    if not a.remote and not a.dry_run:
        ap.error('--remote is required (e.g. --remote gdrive:DTX-Mirror), or use --dry-run')
    if a.resume and not a.work_dir:
        log('note: --resume works best with --work-dir (a temp dir starts empty)')
    try:
        if a.remote and not a.dry_run:
            rclone_exe()
        return Mirror(a).run()
    except MirrorError as e:
        print(f'error: {e}', file=sys.stderr)
        return 2
    except KeyboardInterrupt:
        return 130


if __name__ == '__main__':
    sys.exit(main())
