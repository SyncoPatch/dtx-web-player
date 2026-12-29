#!/usr/bin/env python3
"""Unit tests for sync.py (no network). Run: python3 -m unittest tools/catalog-sync/test_sync.py"""
import io
import json
import shutil
import subprocess
import sys
import unittest
import zipfile
from pathlib import Path

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
sys.path.insert(0, str(HERE))
import sync  # noqa: E402

DRIVE_A = 'https://drive.google.com/file/d/1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/view?usp=sharing'
DRIVE_B = 'https://drive.google.com/file/d/1BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB/view?usp=sharing'


def src(id_):
    return next(s for s in sync.SOURCES if s['id'] == id_)


def gviz(cols, rows):
    table = {'cols': [{'id': chr(65 + i), 'label': c, 'type': 'string'} for i, c in enumerate(cols)],
             'rows': [{'c': [None if v is None else (v if isinstance(v, dict) else {'v': v}) for v in r]} for r in rows]}
    return '/*O_o*/\ngoogle.visualization.Query.setResponse(' + json.dumps({'status': 'ok', 'table': table}) + ');'


def finish(raw, source):
    return sync.unique_uids([sync.make_song(f, source) for f in raw])


class TestGviz(unittest.TestCase):
    def test_furukon(self):
        cols = ['Title', 'Artist', 'BPM', 'L1Dlevel', 'L1Label', 'L2Dlevel', 'L2Label', 'Directory', 'Link',
                'Youtube', 'L1Banner', 'L1Preview', 'L1Comment']
        rows = [
            ['Old Song', 'Band A', 150, 2.3, 'Basic', 7.4, 'Extreme', 'old song', DRIVE_A, 'dQw4w9WgXcQ',
             'banner.png', 'pre.ogg', 'first'],
            ['New Song', 'Band B', 180, 3.1, 'Advanced', 9.1, 'Master', 'new song', DRIVE_B,
             'https://youtu.be/abcdefghijk', 'b.jpg', '', ''],
        ]
        songs = finish(sync.parse_gviz(gviz(cols, rows), src('furukon')), src('furukon'))
        self.assertEqual([s['title'] for s in songs], ['New Song', 'Old Song'])  # reverseOrder
        new, old = songs
        self.assertEqual(old['levels'], {'bsc': 2.3, 'ext': 7.4})
        self.assertEqual(new['levels'], {'adv': 3.1, 'mas': 9.1})
        self.assertEqual(old['bpm'], 150)
        self.assertEqual(old['youtube'], 'dQw4w9WgXcQ')
        self.assertEqual(new['youtube'], 'abcdefghijk')
        self.assertEqual(old['bannerUrl'], 'https://dtx.furukon.com/uploads/old%20song/banner.png')
        self.assertEqual(old['previewUrl'], 'https://dtx.furukon.com/uploads/old%20song/pre.ogg')
        self.assertNotIn('previewUrl', new)
        self.assertEqual(old['folder'], 'old song')
        self.assertEqual(old['comment'], 'first')
        self.assertEqual(old['charter'], 'Furukon')
        self.assertEqual(old['uid'], 'furukon:1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')
        self.assertEqual(old['id'], old['uid'])
        self.assertEqual(old['sourceName'], 'Furukon Simfiles')

    def test_azd_row2_header(self):
        cols = [''] * 8
        rows = [
            ['AZD- DTX list (updated 2026)', None, None, None, None, None, None, None],
            ['Song', 'Artist', 'Origin', 'BSC', 'ADV', 'EXT', 'MAS/other', 'DL (googledrive)'],
            ['Cool Tune', 'Someone', 'jubeat', '2.50', '4.80', '6.90', '8.75', DRIVE_A],
            ['Rich Link', 'Other', 'IIDX', 30, 50, 70, None, 'Click Here'],
            ['Song', 'Artist', '', '', '', '', '', ''],  # repeated header row
        ]
        songs = finish(sync.parse_gviz(gviz(cols, rows), src('azd')), src('azd'))
        self.assertEqual(len(songs), 2)
        a, b = songs
        self.assertEqual(a['title'], 'Cool Tune')
        self.assertEqual(a['genre'], 'jubeat')
        self.assertEqual(a['levels'], {'bsc': 2.5, 'adv': 4.8, 'ext': 6.9, 'mas': 8.75})
        self.assertEqual(a['url'], DRIVE_A)
        self.assertEqual(a['charter'], 'AZD-')
        self.assertEqual(b['levels'], {'bsc': 30, 'adv': 50, 'ext': 70})
        self.assertNotIn('url', b)  # gviz lost the rich-text link

    def test_html_response_is_an_error(self):
        with self.assertRaises(RuntimeError):
            sync.parse_gviz('<!DOCTYPE html><html>sign in</html>', src('azd'))


# ---- a real (synthetic) .xlsx built in memory ----

M = 'http://schemas.openxmlformats.org/spreadsheetml/2006/main'
R = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships'
PR = 'http://schemas.openxmlformats.org/package/2006/relationships'
HL = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink'
WS = 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet'


def _cell(ref, value, shared):
    if value is None:
        return ''
    if isinstance(value, tuple) and value[0] == 'f':  # ('f', formula, cached text)
        return f'<c r="{ref}" t="str"><f>{value[1]}</f><v>{value[2]}</v></c>'
    if isinstance(value, (int, float)):
        return f'<c r="{ref}"><v>{value}</v></c>'
    if value not in shared:
        shared.append(value)
    return f'<c r="{ref}" t="s"><v>{shared.index(value)}</v></c>'


def _esc(s):
    return s.replace('&', '&amp;').replace('<', '&lt;').replace('>', '&gt;').replace('"', '&quot;')


def build_xlsx(sheets):
    """sheets: [(name, rows, {ref: url})] -> xlsx bytes."""
    shared = ['__rich__']  # index 0: a rich-text string with a phonetic run
    buf = io.BytesIO()
    z = zipfile.ZipFile(buf, 'w')
    wb_sheets, wb_rels = [], []
    for i, (name, rows, links) in enumerate(sheets, 1):
        xml_rows = []
        for r, row in enumerate(rows, 1):
            cells = ''.join(_cell(f'{chr(64 + c)}{r}', v, shared) for c, v in enumerate(row, 1))
            xml_rows.append(f'<row r="{r}">{cells}</row>')
        hl = ''.join(f'<hyperlink ref="{ref}" r:id="rIdL{k}"/>' for k, ref in enumerate(links))
        z.writestr(f'xl/worksheets/sheet{i}.xml',
                   f'<worksheet xmlns="{M}" xmlns:r="{R}"><sheetData>{"".join(xml_rows)}</sheetData>'
                   + (f'<hyperlinks>{hl}</hyperlinks>' if hl else '') + '</worksheet>')
        if links:
            rels = ''.join(f'<Relationship Id="rIdL{k}" Type="{HL}" Target="{_esc(u)}" TargetMode="External"/>'
                           for k, u in enumerate(links.values()))
            z.writestr(f'xl/worksheets/_rels/sheet{i}.xml.rels', f'<Relationships xmlns="{PR}">{rels}</Relationships>')
        wb_sheets.append(f'<sheet name="{_esc(name)}" sheetId="{i}" r:id="rId{i}"/>')
        wb_rels.append(f'<Relationship Id="rId{i}" Type="{WS}" Target="worksheets/sheet{i}.xml"/>')
    z.writestr('xl/workbook.xml', f'<workbook xmlns="{M}" xmlns:r="{R}"><sheets>{"".join(wb_sheets)}</sheets></workbook>')
    z.writestr('xl/_rels/workbook.xml.rels', f'<Relationships xmlns="{PR}">{"".join(wb_rels)}</Relationships>')
    si = ['<si><r><t>Rich </t></r><r><rPr><b/></rPr><t>Title</t></r><rPh><t>ルビ</t></rPh></si>']
    si += [f'<si><t>{_esc(s)}</t></si>' for s in shared[1:]]
    z.writestr('xl/sharedStrings.xml', f'<sst xmlns="{M}">{"".join(si)}</sst>')
    z.close()
    return buf.getvalue()


class TestXlsx(unittest.TestCase):
    def test_multi_tab_hyperlinks(self):
        anime = [
            ['Title', 'Artist', 'BPM', 'BSC', 'EXT', 'Download', 'YouTube'],
            ['Anime Song', 'Singer', 175, 3.2, 7.6, 'Click Here', 'Watch'],
            ['__rich__', 'Rich Artist', 140, None, 5.5, 'DL', None],
        ]
        rock = [
            ['Song', 'Artist', 'Link'],
            ['Rock Song', 'Band', ('f', 'HYPERLINK("https://www.mediafire.com/file/abc/rock.zip/file","DL")', 'DL')],
        ]
        notes = [['Read me'], ['This tab has no header row']]
        data = build_xlsx([
            ('Anime', anime, {'F2': DRIVE_A, 'G2': 'https://www.youtube.com/watch?v=abcdefghijk', 'F3': DRIVE_B}),
            ('Rock', rock, {}),
            ('Notes', notes, {}),
        ])
        source = src('yuunagi')
        songs = finish(sync.parse_xlsx(data, source), source)
        self.assertEqual([s['title'] for s in songs], ['Anime Song', 'Rich Title', 'Rock Song'])
        a, rich, rock_s = songs
        self.assertEqual(a['url'], DRIVE_A)
        self.assertEqual(a['youtube'], 'abcdefghijk')
        self.assertEqual(a['levels'], {'bsc': 3.2, 'ext': 7.6})
        self.assertEqual(a['bpm'], 175)
        self.assertEqual(a['genre'], 'Anime')  # tab name as genre
        self.assertEqual(rich['url'], DRIVE_B)
        self.assertEqual(rock_s['url'], 'https://www.mediafire.com/file/abc/rock.zip/file')
        self.assertEqual(rock_s['genre'], 'Rock')
        self.assertEqual(a['charter'], 'yuunagi')

    def test_noisymaker_drum_columns_win(self):
        rows = [
            [None, None, 'Drum', None, None, None, 'Guitar', None, None, None, None],
            ['Title', 'Artist', 'BSC', 'ADV', 'EXT', 'MSTR', 'BSC', 'ADV', 'EXT', 'MSTR', 'Download'],
            ['Noisy', 'Maker', 2.1, 4.2, 6.3, 8.4, 1.0, 1.5, 9.9, 9.95, 'MediaFire'],
        ]
        data = build_xlsx([('List', rows, {'K3': 'https://www.mediafire.com/file/xyz/noisy.zip/file'})])
        source = src('noisymaker22')
        (song,) = finish(sync.parse_xlsx(data, source), source)
        self.assertEqual(song['levels'], {'bsc': 2.1, 'adv': 4.2, 'ext': 6.3, 'mas': 8.4})
        self.assertEqual(song['url'], 'https://www.mediafire.com/file/xyz/noisy.zip/file')
        self.assertNotIn('genre', song)  # single tab: no tab-name genre

    def test_no_header_anywhere(self):
        with self.assertRaises(RuntimeError):
            sync.parse_xlsx(build_xlsx([('x', [['a', 'b']], {})]), src('yuunagi'))


def feed(*entries):
    return {'feed': {'entry': list(entries)}}


def post(title, body, published='2025-03-01T10:00:00.000-08:00', labels=(), href='https://x.blogspot.com/p.html'):
    return {'id': {'$t': 'tag:blogger.com,1999:post-' + str(abs(hash(title)))}, 'title': {'$t': title},
            'content': {'$t': body}, 'published': {'$t': published},
            'category': [{'term': t} for t in labels], 'link': [{'rel': 'alternate', 'href': href}]}


class TestBlogger(unittest.TestCase):
    def test_approved(self):
        body = ('<div><img src="https://blogger.googleusercontent.com/img/banner.png"></div>'
                '<div>Brain Power / NOMA</div><div>173BPM : 3.40/5.40/6.80/8.00</div>'
                f'<a href="{DRIVE_A}">Download</a>')
        announce = post('Site update', '<p>We are on hiatus!</p><a href="https://twitter.com/x">twitter</a>')
        songs, n = sync.parse_blog_feed(feed(post('Brain Power', body, labels=['GITADORA']), announce), src('approved'))
        self.assertEqual(n, 2)
        self.assertEqual(len(songs), 1)
        (s,) = finish(songs, src('approved'))
        self.assertEqual((s['title'], s['artist'], s['bpm']), ('Brain Power', 'NOMA', 173))
        self.assertEqual(s['levels'], {'bsc': 3.4, 'adv': 5.4, 'ext': 6.8, 'mas': 8})
        self.assertEqual(s['bannerUrl'], 'https://blogger.googleusercontent.com/img/banner.png')
        self.assertEqual(s['url'], DRIVE_A)
        self.assertEqual(s['charter'], 'APPROVED')
        self.assertEqual(s['comment'], 'GITADORA')
        self.assertEqual(s['addedAt'], 1740852000000)
        self.assertEqual(s['homepage'], 'https://x.blogspot.com/p.html')

    def test_approved_missing_difficulty(self):
        body = f'<p>Song X / Artist Y<br>200BPM : -/5.00/7.10/8.90</p><a href="{DRIVE_B}">DL</a>'
        (s,) = finish(sync.parse_blog_feed(feed(post('Song X', body)), src('approved'))[0], src('approved'))
        self.assertEqual(s['levels'], {'adv': 5, 'ext': 7.1, 'mas': 8.9})

    def test_dulce_de_mamon(self):
        body = ('<img src="https://blogger.googleusercontent.com/img/dulce.jpg">'
                '<p>Artista: Los Prisioneros</p><p>BPM: 168</p>'
                '<p>Dificultad: RL | 9.79 // MSTR | 8.45 // EXT | 6.25 // ADV | 4.45 // BSC | 3.25</p>'
                f'<p><a href="{DRIVE_A}">Descargar</a></p>')
        (s,) = finish(sync.parse_blog_feed(feed(post('Los Prisioneros - Tren al Sur', body)),
                                           src('dulcedemamon'))[0], src('dulcedemamon'))
        self.assertEqual((s['title'], s['artist'], s['bpm']), ('Tren al Sur', 'Los Prisioneros', 168))
        self.assertEqual(s['levels'], {'real': 9.79, 'mas': 8.45, 'ext': 6.25, 'adv': 4.45, 'bsc': 3.25})
        self.assertEqual(s['charter'], 'Dulce de Mamon.')
        self.assertEqual(s['bannerUrl'], 'https://blogger.googleusercontent.com/img/dulce.jpg')

    def test_bvg(self):
        body = ('<iframe src="https://www.youtube.com/embed/abcdefghijk"></iframe>'
                f'<a href="{DRIVE_B}">Google Drive</a>')
        (s,) = finish(sync.parse_blog_feed(feed(post('Dream Theater - Pull Me Under [M75] [E67]', body)),
                                           src('bvg'))[0], src('bvg'))
        self.assertEqual((s['title'], s['artist']), ('Pull Me Under', 'Dream Theater'))
        self.assertEqual(s['levels'], {'mas': 75, 'ext': 67})
        self.assertEqual(s['youtube'], 'abcdefghijk')
        self.assertEqual(s['uid'], 'bvg:1BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB')

    def test_bvg_bare_rating(self):
        body = f'<a href="{DRIVE_B}">Google Drive</a>'
        (s,) = finish(sync.parse_blog_feed(feed(post('Rush - YYZ [71]', body)), src('bvg'))[0], src('bvg'))
        self.assertEqual((s['title'], s['artist'], s['levels']), ('YYZ', 'Rush', {'ext': 71}))
        # a labelled tag wins; other sources keep "[71]" in the title
        (t,) = finish(sync.parse_blog_feed(feed(post('Rush - YYZ [M80] [71]', body)), src('bvg'))[0], src('bvg'))
        self.assertEqual((t['title'], t['levels']), ('YYZ', {'mas': 80}))
        (f,) = finish(sync.parse_blog_feed(feed(post('Rush - YYZ [71]', body)), src('favor'))[0], src('favor'))
        self.assertEqual((f['title'], f.get('levels')), ('YYZ [71]', None))

    def test_approved_numbered_post_title(self):
        body = ('<div>Bloom Again /Artist Z</div><div>180BPM : 3.00/5.00/7.00/8.50</div>'
                f'<a href="{DRIVE_A}">Download</a>')
        (s,) = finish(sync.parse_blog_feed(feed(post('#1322. Bloom Again', body)), src('approved'))[0], src('approved'))
        self.assertEqual((s['title'], s['artist'], s['bpm']), ('Bloom Again', 'Artist Z', 180))
        self.assertEqual(s['levels'], {'bsc': 3, 'adv': 5, 'ext': 7, 'mas': 8.5})
        # no "Title / Artist" anywhere: the post title minus its number
        (t,) = finish(sync.parse_blog_feed(feed(post('#1323. Lonely', f'<a href="{DRIVE_B}">DL</a>')),
                                           src('approved'))[0], src('approved'))
        self.assertEqual((t['title'], t.get('artist')), ('Lonely', None))


DRIVE_HTML = '''<html><head><title>Charter</title></head><body><div class="flip-entries">
<div class="flip-entry" id="entry-1FILEAAAAAAAAAAAAAAAAAAAAAAAAAAAA"><div class="flip-entry-info">
<a href="https://drive.google.com/file/d/1FILEAAAAAAAAAAAAAAAAAAAAAAAAAAAA/view?usp=drive_web" target="_blank">
<div class="flip-entry-thumb"><img src="x.png"></div><div class="flip-entry-title">Queen - Don&#39;t Stop Me Now.zip</div></a></div></div>
<div class="flip-entry"><div class="flip-entry-info">
<a href="https://drive.google.com/file/d/1FILEBBBBBBBBBBBBBBBBBBBBBBBBBBBB/view?usp=drive_web"><div class="flip-entry-title">readme.txt</div></a></div></div>
<div class="flip-entry"><div class="flip-entry-info">
<a href="https://drive.google.com/drive/folders/1SUBFOLDERAAAAAAAAAAAAAAAAAAAAAAA"><div class="flip-entry-title">Anime &amp; Games</div></a></div></div>
</div></body></html>'''
SUB_HTML = '''<div class="flip-entry"><a href="https://drive.google.com/file/d/1FILECCCCCCCCCCCCCCCCCCCCCCCCCCCC/view?usp=drive_web">
<div class="flip-entry-title">001. 緑茶 - 曲名.rar</div></a></div>
<div class="flip-entry"><a href="https://drive.google.com/drive/folders/1DEEPAAAAAAAAAAAAAAAAAAAAAAAAAAAA"><div class="flip-entry-title">deeper</div></a></div>'''


class TestDrive(unittest.TestCase):
    def test_parse_html(self):
        items = sync.parse_drive_folder_html(DRIVE_HTML)
        self.assertEqual([(i['kind'], i['name']) for i in items],
                         [('file', "Queen - Don't Stop Me Now.zip"), ('file', 'readme.txt'), ('folder', 'Anime & Games')])

    def test_walk(self):
        pages = {'ROOT': DRIVE_HTML, '1SUBFOLDERAAAAAAAAAAAAAAAAAAAAAAA': SUB_HTML,
                 '1DEEPAAAAAAAAAAAAAAAAAAAAAAAAAAAA': ''}
        fetched = []

        def fetch(url):
            fid = url.split('id=')[1]
            fetched.append(fid)
            return pages[fid]
        source = {'id': 'test', 'name': 'Test', 'type': 'gdrive-folder', 'folderId': 'ROOT', 'charter': 'Tester'}
        songs = finish(sync.walk_drive_folder('ROOT', source, fetch, max_depth=1, delay=0), source)
        self.assertNotIn('1DEEPAAAAAAAAAAAAAAAAAAAAAAAAAAAA', fetched)  # max_depth
        self.assertEqual(len(songs), 2)  # readme.txt skipped
        q, r = songs
        self.assertEqual((q['title'], q['artist'], q['filename']), ("Don't Stop Me Now", 'Queen', "Queen - Don't Stop Me Now.zip"))
        self.assertEqual(q['url'], 'https://drive.google.com/file/d/1FILEAAAAAAAAAAAAAAAAAAAAAAAAAAAA/view?usp=sharing')
        self.assertEqual(q['folder'], "Queen - Don't Stop Me Now")
        self.assertNotIn('genre', q)
        self.assertEqual((r['title'], r['artist']), ('曲名', '緑茶'))
        self.assertEqual((r['genre'], r['comment']), ('Anime & Games', 'Anime & Games'))
        self.assertEqual(r['charter'], 'Tester')

    def test_source_genre_wins(self):
        songs = sync.walk_drive_folder('1SUBFOLDERAAAAAAAAAAAAAAAAAAAAAAA', src('approved-gw'),
                                       lambda u: SUB_HTML if 'SUBFOLDER' in u else '', delay=0)
        self.assertEqual(songs[0]['genre'], 'GITADORA GALAXY WAVE')


class TestArchiveOrg(unittest.TestCase):
    def test_metadata(self):
        meta = {'metadata': {'identifier': 'raredtxgda', 'creator': 'djlain'},
                'files': [
                    {'name': 'Some Charter/Artist A - Song #1.zip', 'size': '1234567', 'mtime': '1700000000'},
                    {'name': 'Loose Song.7z', 'size': '99'},
                    {'name': 'raredtxgda_meta.xml', 'size': '10'},
                ]}
        source = src('djlain-1')
        songs = finish(sync.parse_archive_metadata(meta, source), source)
        self.assertEqual(len(songs), 2)
        a, b = songs
        self.assertEqual((a['title'], a['artist'], a['charter']), ('Song #1', 'Artist A', 'Some Charter'))
        self.assertEqual(a['url'], 'https://archive.org/download/raredtxgda/Some%20Charter/Artist%20A%20-%20Song%20%231.zip')
        self.assertEqual((a['size'], a['addedAt'], a['filename']), (1234567, 1700000000000, 'Artist A - Song #1.zip'))
        self.assertEqual(b['charter'], 'djlain')
        self.assertEqual(b['filename'], 'Loose Song.7z')


class TestAssembly(unittest.TestCase):
    def test_dedupe_prefers_rich_metadata(self):
        sheet = sync.make_song({'title': 'Real Title', 'artist': 'Real Artist', 'url': DRIVE_A,
                                'levels': {'ext': 7.1}, 'bpm': 180}, src('yuunagi'))
        folder = sync.make_song({'title': 'real title v2', 'url': DRIVE_A.replace('?usp=sharing', '?usp=drive_web'),
                                 'filename': 'Real Artist - real title v2.rar'}, src('raelin30'))
        other = sync.make_song({'title': 'Other', 'url': DRIVE_B}, src('raelin30'))
        out = sync.dedupe([(folder, 'gdrive-folder'), (other, 'gdrive-folder'), (sheet, 'google-sheet')])
        self.assertEqual(len(out), 2)
        self.assertEqual(out[0]['title'], 'Real Title')
        self.assertEqual(out[0]['sourceId'], 'yuunagi')
        self.assertEqual(out[0]['filename'], 'Real Artist - real title v2.rar')  # filled in from the folder copy
        self.assertEqual(out[1]['title'], 'Other')

    def test_build_with_failures_and_prev(self):
        sources = [{'id': 'good', 'name': 'Good', 'type': 'fake'}, {'id': 'bad', 'name': 'Bad', 'type': 'fake'},
                   {'id': 'skip', 'name': 'Skipped', 'type': 'fake'}]

        def fake(source, timeout):
            if source['id'] == 'bad':
                raise RuntimeError('HTTP 500')
            return [{'title': 'Fresh', 'url': DRIVE_A}]
        prev = [sync.make_song({'title': 'Old Bad', 'url': DRIVE_B}, sources[1]),
                sync.make_song({'title': 'Old Skip', 'url': 'https://example.com/a.zip'}, sources[2])]
        cat = sync.build_catalog(sources, fetchers={'fake': fake}, prev_songs=prev, only={'good', 'bad'},
                                 log=lambda *_: None)
        self.assertEqual(sorted(s['title'] for s in cat['songs']), ['Fresh', 'Old Bad', 'Old Skip'])
        st = {s['id']: s for s in cat['sourceStatus']}
        self.assertTrue(st['good']['ok'])
        self.assertFalse(st['bad']['ok'])
        self.assertTrue(st['bad']['stale'])
        self.assertEqual(st['bad']['error'], 'HTTP 500')
        self.assertEqual(st['skip']['count'], 1)
        self.assertNotIn('sources', cat)  # would turn the file into a meta-index
        for s in cat['songs']:
            self.assertLessEqual(set(s), set(sync.SONG_FIELDS))

    def test_import_links(self):
        text = ('see https://drive.google.com/drive/folders/1ZX6LMH-Irih6EGRyATWgtBaB6o0BodiE (known) and '
                'https://drive.google.com/drive/u/0/folders/1NEWFOLDERxxxxxxxxxxxxxxxxxxxxxxx?usp=sharing, '
                'https://docs.google.com/spreadsheets/d/1NEWSHEETyyyyyyyyyyyyyyyyyyyyyyyyy/edit#gid=0 and '
                'https://archive.org/details/somedtxitem, https://newcharter.blogspot.com/2024/01/x.html')
        extra = sync.import_links(text, sync.SOURCES)
        self.assertEqual([s['type'] for s in extra], ['gdrive-folder', 'google-sheet', 'archive-org', 'blogspot'])
        self.assertEqual(extra[0]['folderId'], '1NEWFOLDERxxxxxxxxxxxxxxxxxxxxxxx')
        self.assertEqual(extra[2]['item'], 'somedtxitem')

    def test_sources(self):
        ids = [s['id'] for s in sync.SOURCES]
        self.assertEqual(len(ids), len(set(ids)))
        self.assertNotIn('chadimacoy-grst', ids)
        for s in sync.SOURCES:
            self.assertIn(s['type'], sync.FETCHERS, s['id'])
        self.assertEqual(src('approved-official-od')['type'], 'onedrive-page')
        self.assertEqual(src('rb-fnf')['charter'], '00010002 (RB/FnF)')


HAPA_PAGE1 = {'data': {'simfiles': {'count': 3, 'data': [
    {'id': '400', 'title': '約束の園', 'artist': 'Dragon Guardian', 'bpm': 160, 'displayId': 413,
     'googleDriveFileId': None, 'downloadUrl': DRIVE_A, 'previewUrl': 'https://chart.hapadona.com/400/preview.mp3',
     'videoPreviewUrl': '', 'publishDate': '2026-12-22',
     'dtxFiles': [{'label': 'ADVANCED', 'level': 60}, {'label': 'BASIC', 'level': 36}, {'label': 'EXTREME', 'level': 74},
                  {'label': 'FULL', 'level': 86}, {'label': 'MASTER', 'level': 84}]},
    {'id': '12', 'title': 'Drive Only', 'artist': 'X', 'bpm': 120, 'googleDriveFileId': '1BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB',
     'downloadUrl': None, 'previewUrl': None, 'videoPreviewUrl': 'https://youtu.be/abcdefghijk', 'publishDate': None,
     'dtxFiles': [{'label': 'MASTER', 'level': 85}]},
]}}}
HAPA_PAGE2 = {'data': {'simfiles': {'count': 3, 'data': [
    {'id': '1', 'title': 'Last', 'artist': 'Y', 'downloadUrl': 'https://example.com/l.zip', 'dtxFiles': []}]}}}


class TestHapadona(unittest.TestCase):
    def test_parse_graphql(self):
        raw, count = sync.parse_hapadona_graphql(HAPA_PAGE1, src('hapadona'))
        self.assertEqual(count, 3)
        a, b = finish(raw, src('hapadona'))
        self.assertEqual(a['uid'], 'hapadona:400')
        self.assertEqual((a['title'], a['artist'], a['bpm'], a['charter']), ('約束の園', 'Dragon Guardian', 160, 'Hapadona'))
        self.assertEqual(a['levels'], {'bsc': 36, 'adv': 60, 'ext': 74, 'mas': 84, 'real': 86})
        self.assertEqual(a['url'], DRIVE_A)
        self.assertEqual(a['previewUrl'], 'https://chart.hapadona.com/400/preview.mp3')
        self.assertEqual(a['bannerUrl'], 'https://chart.hapadona.com/400/preview.jpg')
        self.assertEqual(a['addedAt'], 1797897600000)
        self.assertNotIn('youtube', a)
        self.assertEqual(b['url'], 'https://drive.google.com/file/d/1BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB/view')
        self.assertEqual(b['previewUrl'], 'https://chart.hapadona.com/12/preview.mp3')
        self.assertEqual(b['youtube'], 'abcdefghijk')

    def test_paginates(self):
        bodies = []

        def post(body):
            bodies.append(body)
            return HAPA_PAGE1 if body['variables']['page'] == 1 else HAPA_PAGE2
        songs = sync.fetch_hapadona(src('hapadona'), 5, post=post)
        self.assertEqual([s['title'] for s in songs], ['約束の園', 'Drive Only', 'Last'])
        self.assertEqual([b['variables'] for b in bodies],
                         [{'scope': 'PUBLISHED', 'page': 1, 'pageSize': 100}, {'scope': 'PUBLISHED', 'page': 2, 'pageSize': 100}])
        self.assertIn('simfiles(scope: $scope', bodies[0]['query'])

    def test_errors(self):
        with self.assertRaises(RuntimeError):
            sync.parse_hapadona_graphql({'errors': [{'message': 'bad scope'}]}, src('hapadona'))


JUMPROCKS = {'Version': 1, 'Maps': {
    'doradora-busters.bjson': {
        'Id': '9623459e-43f7-43c3-881e-737367afd4d5', 'Title': 'ドラドラバスターズ', 'Artist': 'LADYBABY',
        'Mapper': 'Jumprocks', 'Difficulty': 4, 'DifficultyString': '8.00', 'Tags': 'n.i.c.k nick dtx-level-80',
        'RomanTitle': 'Doradora Busters', 'ImageUrl': 'https://i.scdn.co/image/abc',
        'DownloadUrl': 'https://f005.backblazeb2.com/file/DrumGameDTX/LADYBABY%20-%20Doradora%20Busters.zip',
        'YouTubeId': 'w2osuiNKte0', 'Date': '2026-12-24', 'MedianBPM': 190},
    'no-mapper.bjson': {'Title': 'Plain', 'Artist': 'B', 'DifficultyString': '', 'DownloadUrl': 'https://x/p.zip'},
    'broken.bjson': {'Artist': 'no title'},
}}


class TestJumprocks(unittest.TestCase):
    def test_parse(self):
        a, b = finish(sync.parse_jumprocks(JUMPROCKS, src('jumprocks')), src('jumprocks'))
        self.assertEqual(a['uid'], 'jumprocks:9623459e-43f7-43c3-881e-737367afd4d5')
        self.assertEqual((a['title'], a['artist'], a['charter'], a['folder']),
                         ('ドラドラバスターズ', 'LADYBABY', 'Jumprocks', 'Doradora Busters'))
        self.assertEqual((a['bpm'], a['levels'], a['genre']), (190, {'ext': 8}, 'n.i.c.k nick dtx-level-80'))
        self.assertEqual((a['youtube'], a['bannerUrl']), ('w2osuiNKte0', 'https://i.scdn.co/image/abc'))
        self.assertEqual(a['addedAt'], 1798070400000)
        self.assertTrue(a['url'].startswith('https://f005.backblazeb2.com/'))
        self.assertEqual((b['uid'], b['charter'], b.get('levels')), ('jumprocks:no-mapper.bjson', 'Jumprocks', None))


SID = 'u!aHR0cHM6Ly8xZHJ2Lm1zL2Yvcy9hYmM'


class TestOneDrive(unittest.TestCase):
    def test_share_id(self):
        self.assertEqual(sync.onedrive_share_id('https://1drv.ms/f/s/abc'), SID)
        self.assertNotIn('=', sync.onedrive_share_id('https://1drv.ms/u/s!AsWxl5wJ5LnQhw8ZamX1rT6zKzj3?e=ADpaBB'))

    def test_walk(self):
        drive = 'abcd1234'
        ref = {'driveId': drive}
        root = {'id': 'ABCD1234!100', 'name': 'Root', 'folder': {'childCount': 2}, 'parentReference': ref}
        tree = {
            'ABCD1234!100': [
                {'id': 'ABCD1234!1', 'name': '.508. Queen - Bohemian Rhapsody.zip', 'size': 1000, 'file': {}, 'parentReference': ref},
                {'id': 'ABCD1234!2', 'name': 'readme.txt', 'file': {}, 'parentReference': ref},
                {'id': 'ABCD1234!200', 'name': 'DTXFiles.GITADORA', 'folder': {}, 'parentReference': ref},
            ],
            'ABCD1234!200': [
                {'id': 'ABCD1234!3', 'name': '001. 緑茶 - 曲名.rar', 'size': 55, 'file': {}, 'parentReference': ref},
                {'id': 'ABCD1234!300', 'name': 'deeper', 'folder': {}, 'parentReference': ref},
            ],
            'ABCD1234!300': [{'id': 'ABCD1234!4', 'name': 'Deep.7z', 'file': {}, 'parentReference': ref}],
        }
        calls = []

        def children(drive_id, item_id):
            calls.append((drive_id, item_id))
            return tree[item_id]
        source = {'id': 'od', 'name': 'OD', 'type': 'onedrive-folder', 'url': 'https://1drv.ms/f/s/abc', 'charter': 'C'}
        songs = finish(sync.walk_onedrive(root, SID, source, children, max_depth=1, delay=0), source)
        self.assertNotIn((drive, 'ABCD1234!300'), calls)  # max_depth
        self.assertEqual(len(songs), 2)
        q, r = songs
        self.assertEqual((q['title'], q['artist'], q['size']), ('Bohemian Rhapsody', 'Queen', 1000))
        self.assertEqual(q['url'], f'https://onedrive.live.com/?cid={drive}&id=ABCD1234!1#odshare={SID}')
        self.assertEqual(q['uid'], 'od:ABCD1234!1')
        self.assertNotIn('genre', q)
        self.assertEqual((r['title'], r['artist'], r['genre'], r['filename']), ('曲名', '緑茶', 'GITADORA', '001. 緑茶 - 曲名.rar'))
        self.assertEqual(r['homepage'], 'https://1drv.ms/f/s/abc')

        genre_src = dict(source, genre='GFDM Classic')
        (g, *_rest) = sync.walk_onedrive(root, SID, genre_src, children, max_depth=0, delay=0)
        self.assertEqual(g['genre'], 'GFDM Classic')

    def test_single_file_share(self):
        root = {'id': 'X!1', 'name': 'Pack.zip', 'size': 9, 'file': {}}
        source = sync._onedrive('od-single', 'https://1drv.ms/u/s!SingleFileExample', 'Charter', 'OneDrive Pack')
        (s,) = finish(sync.walk_onedrive(root, 'u!x', source, lambda *_: self.fail('no listing')), source)
        self.assertEqual((s['url'], s['genre'], s['title']), (source['url'], 'OneDrive Pack', 'Pack'))

    def test_page_links(self):
        page = ('<a href="https://1drv.ms/f/s!AAA">DrumMania V6</a> <a href="https://1drv.ms/f/s!BBB"><b>GITADORA</b> '
                'HIGH-VOLTAGE</a> <a href="https://1drv.ms/u/s!CCC">DTX Template</a> '
                '<a href="https://1drv.ms/f/s!AAA">DrumMania V6 (again)</a> <a href="https://drive.google.com/x">Drive</a>')
        self.assertEqual(sync.parse_onedrive_page(page),
                         [('https://1drv.ms/f/s!AAA', 'DrumMania V6'), ('https://1drv.ms/f/s!BBB', 'GITADORA HIGH-VOLTAGE')])

    def test_api_retries_once_on_401(self):
        tokens, gets = [], []
        orig = sync.http_request

        def fake(url, timeout=None, retries=2, data=None, headers=None, method=None):
            if url == sync.OD_BADGER_URL:
                tokens.append(1)
                return json.dumps({'token': f't{len(tokens)}'}).encode()
            gets.append(headers['Authorization'])
            if len(gets) == 1:
                raise sync.HTTPStatusError('401', 401)
            return b'{"ok": true}'
        sync.http_request = fake
        sync._od_token['token'] = None
        try:
            self.assertEqual(sync.onedrive_api('https://api.onedrive.com/v1.0/x', redeem=True), {'ok': True})
        finally:
            sync.http_request = orig
            sync._od_token['token'] = None
        self.assertEqual(gets, ['Badger t1', 'Badger t2'])


@unittest.skipUnless(shutil.which('node'), 'node not installed')
class TestBrowserParser(unittest.TestCase):
    """Round-trip the output through js/catalog.js parseJsonCatalog."""

    def test_parse_json_catalog(self):
        songs = [
            sync.make_song({'title': 'Zip', 'artist': 'A', 'url': DRIVE_A, 'levels': {'bsc': 2.3, 'mas': 9.1},
                            'bpm': 180, 'youtube': 'dQw4w9WgXcQ', 'genre': 'G', 'comment': 'C',
                            'bannerUrl': 'https://x/b.png', 'previewUrl': 'https://x/p.ogg', 'folder': 'zip song',
                            'addedAt': '2025-01-02T00:00:00Z', 'size': 123}, src('furukon')),
            sync.make_song({'title': 'Rar', 'url': DRIVE_B, 'filename': 'Rar.rar'}, src('ryokucha')),
        ]
        od_url = f'https://onedrive.live.com/?cid=abcd1234&id=ABCD1234!1#odshare={SID}'
        songs += [
            sync.make_song({'id': 'ABCD1234!1', 'title': 'OD Zip', 'url': od_url, 'filename': 'A - OD Zip.zip'}, src('rb-fnf')),
            sync.make_song({'id': 'ABCD1234!2', 'title': 'OD Rar', 'url': od_url.replace('!1#', '!2#'),
                            'filename': 'A - OD Rar.rar'}, src('rb-fnf')),
            sync.make_song({'title': 'OD Pack', 'url': 'https://1drv.ms/u/s!SingleFileExample'},
                           sync._onedrive('od-single', 'https://1drv.ms/u/s!SingleFileExample', 'Charter', 'OneDrive Pack')),
            *[sync.make_song(f, src('hapadona')) for f in sync.parse_hapadona_graphql(HAPA_PAGE1, src('hapadona'))[0]],
            *[sync.make_song(f, src('jumprocks')) for f in sync.parse_jumprocks(JUMPROCKS, src('jumprocks'))],
        ]
        cat = {'version': 1, 'name': 'x', 'generatedAt': 'now', 'sourceStatus': [{'id': 'furukon', 'ok': True}],
               'songs': songs}
        js = ("import(process.argv[1]).then((m) => { let s = ''; process.stdin.on('data', (d) => s += d);"
              "process.stdin.on('end', () => { const r = m.parseJsonCatalog(JSON.parse(s), { id: 'community', name: 'Community Index' });"
              "process.stdout.write(JSON.stringify(r)); }); });")
        res = subprocess.run(['node', '--input-type=module', '-e', js, (REPO / 'js' / 'catalog.js').as_uri()],
                             input=json.dumps(cat), capture_output=True, text=True, timeout=60)
        self.assertEqual(res.returncode, 0, res.stderr)
        r = json.loads(res.stdout)
        self.assertEqual(r['kind'], 'songs')
        z, rar, od_zip, od_rar, od_pack, hapa_a, hapa_b, jr_a, jr_b = r['entries']
        for e in (od_zip, od_pack):
            self.assertEqual((e['direct'], e['host']), (True, 'onedrive'), e['title'])
            self.assertEqual(e['downloadUrl'], e['url'])  # resolved at download time
        self.assertEqual(od_zip['uid'], 'community:rb-fnf:ABCD1234!1')
        self.assertEqual((od_rar['direct'], od_rar['host'], od_rar['format']), (False, 'onedrive', 'rar'))
        for e in (hapa_a, hapa_b):
            self.assertEqual((e['direct'], e['host']), (True, 'gdrive'), e['title'])
        self.assertEqual(hapa_a['levels'], {'bsc': 36, 'adv': 60, 'ext': 74, 'mas': 84, 'real': 86})
        self.assertEqual(hapa_b['downloadUrl'], 'https://drive.usercontent.google.com/download?id=1BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB&export=download&confirm=t')
        self.assertEqual((jr_a['direct'], jr_a['host'], jr_a['folder'], jr_a['level']), (False, 'backblaze', 'Doradora Busters', 8))
        self.assertTrue(jr_a['reason'])
        self.assertEqual(jr_b['host'], 'direct')
        self.assertEqual(z['uid'], 'community:furukon:1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA')
        self.assertEqual((z['title'], z['artist'], z['charter'], z['bpm']), ('Zip', 'A', 'Furukon', 180))
        self.assertEqual(z['levels'], {'bsc': 2.3, 'mas': 9.1})
        self.assertEqual(z['level'], 9.1)
        self.assertTrue(z['direct'])
        self.assertEqual(z['downloadUrl'], 'https://drive.usercontent.google.com/download?id=1AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA&export=download&confirm=t')
        self.assertEqual((z['youtube'], z['genre'], z['comment'], z['folder'], z['size']), ('dQw4w9WgXcQ', 'G', 'C', 'zip song', 123))
        self.assertEqual((z['bannerUrl'], z['previewUrl']), ('https://x/b.png', 'https://x/p.ogg'))
        self.assertEqual(z['addedAt'], 1735776000000)
        self.assertEqual(z['homepage'], 'https://dtx.furukon.com/')
        self.assertFalse(rar['direct'])
        self.assertEqual((rar['format'], rar['charter'], rar['folder']), ('rar', '緑茶シンドローム', 'Rar'))


if __name__ == '__main__':
    unittest.main()
