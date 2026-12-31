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

    def approved(self, title, body):
        (s,) = finish(sync.parse_blog_feed(feed(post(title, body + f'<a href="{DRIVE_A}">DL</a>')), src('approved'))[0],
                      src('approved'))
        return s

    def test_approved_artist_after_a_line_break(self):
        # the markup of post #1324: a newline in the source right before the slash
        s = self.approved('#1324. Vertigo',
                          '<br />\n<br /><b><span>&nbsp;&nbsp; &nbsp;</span></b><div><b><span>&nbsp;&nbsp; &nbsp;</span>'
                          'Vertigo\n /&nbsp;</b><b>Ave Mujica</b></div><div>\n<br /><span>&nbsp;&nbsp; &nbsp;</span>'
                          '200BPM : 2.10/4.80/6.70/7.90 ')
        self.assertEqual((s['title'], s['artist'], s['bpm']), ('Vertigo', 'Ave Mujica', 200))
        self.assertEqual(s['levels'], {'bsc': 2.1, 'adv': 4.8, 'ext': 6.7, 'mas': 7.9})
        s = self.approved('Starry-Go-Round', '<div>Starry-Go-Round /</div><div>前川みく、大槻唯</div>'
                          '<div>141BPM : 2.90/4.20/6.00/7.10</div>')
        self.assertEqual((s['title'], s['artist'], s['bpm']), ('Starry-Go-Round', '前川みく、大槻唯', 141))

    def test_approved_number_as_artist_or_title(self):
        s = self.approved('COMMANDO', '<div>COMMANDO / 96</div><div>172BPM : 3.20/5.30/6.40/7.70</div>')
        self.assertEqual((s['title'], s['artist']), ('COMMANDO', '96'))
        s = self.approved('101', '<div>101 / 三月のパンタシア</div><div>136BPM : 3.00/4.40/6.20/7.40</div>')
        self.assertEqual((s['title'], s['artist']), ('101', '三月のパンタシア'))
        s = self.approved('Lonely', '<div>3.00 / 5.00 / 7.00</div>')
        self.assertEqual((s['title'], s.get('artist')), ('Lonely', None))


class TestSourceFileNames(unittest.TestCase):
    def check(self, source, name, title, artist):
        self.assertEqual(sync.source_title_artist(name, src(source)), (title, artist), name)

    def test_release_numbers(self):
        self.check('raelin30', '005 - SHIORI - ClariS.zip', 'SHIORI', 'ClariS')
        self.check('raelin30', '022 - 228080 - YuuyuP.zip', '228080', 'YuuyuP')
        self.check('raelin30', '041 - The SAFARI - NEETs Ver.zip', 'The SAFARI - NEETs Ver', '')
        self.check('raelin30', '066 - Set It On Me.zip', 'Set It On Me', '')
        self.check('hskuraki', '015 Good Morning - Minami.zip', 'Good Morning', 'Minami')
        self.check('hskuraki', '022 Kiarosukuuro.zip', 'Kiarosukuuro', '')
        self.check('hskuraki', '014 Fix patch.zip', '014 Fix patch', '')

    def test_release_tags(self):
        self.check('mega-fung', '【Fung】五月天 - 入陣曲.rar', '入陣曲', '五月天')
        self.check('mega-fung', '(非本人製作)Galneryus - DESTINY.rar', 'DESTINY', 'Galneryus')
        self.check('theawkwardtofu', '[Tofu018]Shishamo - Ashita wanai.rar', 'Ashita wanai', 'Shishamo')
        self.check('theawkwardtofu', '[UnPubTofu001]Bionos.rar', 'Bionos', '')

    def test_mixed_order(self):
        self.check('nero', 'ハルジオン - YOASOBI.zip', 'ハルジオン', 'YOASOBI')
        self.check('nero', "I'm Awake - Intervals.zip", "I'm Awake", 'Intervals')
        self.check('nero', 'Intervals - Mnemonic.zip', 'Mnemonic', 'Intervals')

    def test_other_sources_are_unchanged(self):
        self.check('bon', '311 - Down.zip', 'Down', '311')
        self.check('bon', '[Tag]Artist - Song.zip', 'Song', '[Tag]Artist')
        self.check('bon', '005 - SHIORI - ClariS.zip', 'SHIORI - ClariS', '005')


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


    def test_loose_song_folders(self):
        root = ('<html><head><title>Orca DTX - Google Drive</title></head><body>'
                '<div class="flip-entry"><a href="https://drive.google.com/drive/folders/1SONGAAAAAAAAAAAAAAAAAAAAAAAAAAAA">'
                '<div class="flip-entry-title">Queen - Bohemian Rhapsody</div></a></div>'
                '<div class="flip-entry"><a href="https://drive.google.com/drive/folders/1PACKAAAAAAAAAAAAAAAAAAAAAAAAAAAA">'
                '<div class="flip-entry-title">Packs</div></a></div></body></html>')
        song = ('<div class="flip-entry"><a href="https://drive.google.com/file/d/1DTXAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/view">'
                '<div class="flip-entry-title">mstr.DTX</div></a></div>'
                '<div class="flip-entry"><a href="https://drive.google.com/file/d/1OGGAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/view">'
                '<div class="flip-entry-title">bgm.ogg</div></a></div>'
                '<div class="flip-entry"><a href="https://drive.google.com/drive/folders/1BGAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA">'
                '<div class="flip-entry-title">bga</div></a></div>')
        # a chart next to an archive: the archive is the song, not the folder
        pack = ('<div class="flip-entry"><a href="https://drive.google.com/file/d/1ZIPAAAAAAAAAAAAAAAAAAAAAAAAAAAAA/view">'
                '<div class="flip-entry-title">A - B.zip</div></a></div>'
                '<div class="flip-entry"><a href="https://drive.google.com/file/d/1PDTXAAAAAAAAAAAAAAAAAAAAAAAAAAAA/view">'
                '<div class="flip-entry-title">preview.dtx</div></a></div>')
        pages = {'ROOT': root, '1SONGAAAAAAAAAAAAAAAAAAAAAAAAAAAA': song, '1PACKAAAAAAAAAAAAAAAAAAAAAAAAAAAA': pack}
        fetched = []

        def fetch(url):
            fid = url.split('id=')[1]
            fetched.append(fid)
            return pages[fid]
        source = {'id': 'orca-t', 'name': 'Orca T', 'type': 'gdrive-folder', 'folderId': 'ROOT', 'charter': 'Orca'}
        songs = finish(sync.walk_drive_folder('ROOT', source, fetch, delay=0), source)
        self.assertNotIn('1BGAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', fetched)  # a song folder's sub-folders aren't walked
        self.assertEqual([s['title'] for s in songs], ['Bohemian Rhapsody', 'B'])
        q = songs[0]
        self.assertEqual(q['url'], 'https://drive.google.com/drive/folders/1SONGAAAAAAAAAAAAAAAAAAAAAAAAAAAA#songfolder=1')
        self.assertEqual((q['artist'], q['folder'], q['uid']), ('Queen', 'Queen - Bohemian Rhapsody', 'orca-t:1SONGAAAAAAAAAAAAAAAAAAAAAAAAAAAA'))
        self.assertEqual(q['homepage'], 'https://drive.google.com/drive/folders/1SONGAAAAAAAAAAAAAAAAAAAAAAAAAAAA')
        self.assertNotIn('filename', q)
        # The shared root itself is a song folder: named by its <title>.
        (r,) = finish(sync.walk_drive_folder('S', source, lambda u: '<title>Tito - Song &amp; Co - Google Drive</title>' + song, delay=0), source)
        self.assertEqual((r['title'], r['artist'], r['folder']), ('Song & Co', 'Tito', 'Tito - Song & Co'))
        self.assertEqual(sync.parse_drive_folder_title('<title>x</title>'), 'x')
        self.assertEqual(sync.parse_drive_folder_title(''), '')


class TestPreviewColumn(unittest.TestCase):
    def test_youtube_link_in_preview_moves_to_youtube(self):
        cols = ['Title', 'Artist', 'Preview', 'Download']
        rows = [['Yuunagi Song', 'Band', 'https://youtu.be/abcdefghijk', DRIVE_A],
                ['Audio Song', 'Band', 'https://example.com/pre.mp3', DRIVE_B]]
        songs = finish(sync.parse_gviz(gviz(cols, rows), src('yuunagi')), src('yuunagi'))
        by = {s['title']: s for s in songs}
        self.assertEqual(by['Yuunagi Song']['youtube'], 'abcdefghijk')
        self.assertNotIn('previewUrl', by['Yuunagi Song'])
        self.assertEqual(by['Audio Song']['previewUrl'], 'https://example.com/pre.mp3')
        self.assertNotIn('youtube', by['Audio Song'])

    def test_make_song_keeps_an_existing_youtube(self):
        s = sync.make_song({'title': 'T', 'youtube': 'abcdefghijk',
                            'previewUrl': 'https://www.youtube.com/watch?v=zyxwvutsrqp'}, src('yuunagi'))
        self.assertEqual(s['youtube'], 'abcdefghijk')
        self.assertNotIn('previewUrl', s)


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

    def test_song_folders(self):
        drive = 'c5b1'
        ref = {'driveId': drive}
        root = {'id': 'C5B1!1', 'name': 'keiiitttt', 'folder': {'childCount': 4}, 'parentReference': ref}
        listing = [
            {'id': 'C5B1!10', 'name': 'Artist - Song', 'size': 4321, 'folder': {'childCount': 5}, 'parentReference': ref},
            {'id': 'C5B1!11', 'name': 'Empty', 'folder': {'childCount': 0}, 'parentReference': ref},
            {'id': 'C5B1!12', 'name': 'Pack.zip', 'size': 9, 'file': {}, 'parentReference': ref},
            {'id': 'C5B1!13', 'name': 'readme.txt', 'file': {}, 'parentReference': ref},
        ]
        calls = []

        def children(drive_id, item_id):
            calls.append(item_id)
            return listing
        source = sync._onedrive('od-sf', 'https://1drv.ms/u/s!X', 'keiiitttt', songFolders=True)
        self.assertTrue(source['songFolders'])
        self.assertNotIn('songFolders', sync._onedrive('od-x', 'https://1drv.ms/u/s!X', 'C'))
        songs = finish(sync.walk_onedrive(root, SID, source, children, delay=0), source)
        self.assertEqual(calls, ['C5B1!1'])  # one listing, song folders not descended
        self.assertEqual([s['title'] for s in songs], ['Song', 'Pack'])
        f, z = songs
        self.assertEqual(f['url'], f'https://onedrive.live.com/?cid={drive}&id=C5B1!10#odshare={SID}&folder=1')
        self.assertEqual((f['artist'], f['folder'], f['uid'], f['size'], f['homepage']),
                         ('Artist', 'Artist - Song', 'od-sf:C5B1!10', 4321, 'https://1drv.ms/u/s!X'))
        self.assertEqual(z['url'], f'https://onedrive.live.com/?cid={drive}&id=C5B1!12#odshare={SID}')
        self.assertTrue(src('keiiitttt-od')['songFolders'])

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


class TestAes(unittest.TestCase):
    KEY = bytes(range(16))
    PT = bytes.fromhex('00112233445566778899aabbccddeeff')
    CT = bytes.fromhex('69c4e0d86a7b0430d8cdb78070b4c55a')  # FIPS-197 Appendix C.1

    def test_fips197_block(self):
        self.assertEqual(sync.aes128_encrypt_block(self.KEY, self.PT), self.CT)
        self.assertEqual(sync.aes128_decrypt_block(self.KEY, self.CT), self.PT)
        self.assertEqual(sync._SBOX[0x53], 0xed)
        self.assertEqual(sync._INV_SBOX[0xed], 0x53)

    def test_ecb_and_cbc_zero_iv(self):
        self.assertEqual(sync.aes128_ecb_decrypt(self.KEY, self.CT * 2), self.PT * 2)
        # CBC, IV 0: block 1 = D(C1); block 2 = D(C2) xor C1
        c2 = sync.aes128_encrypt_block(self.KEY, bytes(a ^ b for a, b in zip(self.PT, self.CT)))
        self.assertEqual(sync.aes128_cbc_decrypt_zero_iv(self.KEY, self.CT + c2), self.PT * 2)
        self.assertEqual(cbc_encrypt(self.KEY, self.PT * 3), self.CT + c2 + sync.aes128_encrypt_block(
            self.KEY, bytes(a ^ b for a, b in zip(self.PT, c2))))


def b64u(b):
    return __import__('base64').urlsafe_b64encode(b).decode().rstrip('=')


def ecb_encrypt(key, data):
    return b''.join(sync.aes128_encrypt_block(key, data[i:i + 16]) for i in range(0, len(data), 16))


def cbc_encrypt(key, data):
    data += b'\0' * (-len(data) % 16)
    out, prev = b'', bytes(16)
    for i in range(0, len(data), 16):
        prev = sync.aes128_encrypt_block(key, bytes(a ^ b for a, b in zip(data[i:i + 16], prev)))
        out += prev
    return out


FOLDER_KEY = bytes(range(100, 116))
FOLDER_KEY_B64 = b64u(FOLDER_KEY)


def mega_node(h, parent, name, file_size=None, ts=None, extra_keys=''):
    attr = b'MEGA' + json.dumps({'n': name}, ensure_ascii=False).encode()
    if file_size is None:
        k16 = bytes((ord(h[0]) + i) % 256 for i in range(16))
        node = {'h': h, 'p': parent, 't': 1, 'k': f'{h}:{b64u(ecb_encrypt(FOLDER_KEY, k16))}', 'a': b64u(cbc_encrypt(k16, attr))}
    else:
        k32 = bytes((ord(h[-1]) * 7 + i) % 256 for i in range(32))
        aes = bytes(k32[i] ^ k32[i + 16] for i in range(16))
        node = {'h': h, 'p': parent, 't': 0, 's': file_size, 'k': f'{extra_keys}ROOT0000:{b64u(ecb_encrypt(FOLDER_KEY, k32))}',
                'a': b64u(cbc_encrypt(aes, attr))}
    if ts:
        node['ts'] = ts
    return node


MEGA_NODES = [
    mega_node('ROOT0000', 'OWNER000', 'chronon DTX'),
    mega_node('SUB00000', 'ROOT0000', 'DTXFiles.GITADORA'),
    mega_node('DEEP0000', 'SUB00000', 'Deep'),
    mega_node('FILE0001', 'ROOT0000', 'Queen - Bohemian Rhapsody.zip', 1000, 1600000000),
    mega_node('FILE0002', 'DEEP0000', '001. 緑茶 - 曲名.rar', 55, extra_keys='SOMEONE0:AAAAAAAAAAAAAAAAAAAAAA/'),
    mega_node('FILE0003', 'SUB00000', 'readme.txt', 9),
    {'h': 'BROKEN00', 'p': 'ROOT0000', 't': 0, 's': 1, 'k': 'ROOT0000:' + b64u(bytes(32)), 'a': b64u(bytes(32))},
    {'h': 'xxxxxxxx', 't': 2},  # the account's root / trash nodes never appear in folder links, but be safe
]


class TestMega(unittest.TestCase):
    def test_parse_folder_url(self):
        self.assertEqual(sync.parse_mega_folder_url('https://mega.nz/folder/ntkynI4T#lQqyYxVFap5bs1itkNgvZg'),
                         ('ntkynI4T', 'lQqyYxVFap5bs1itkNgvZg'))
        self.assertEqual(sync.parse_mega_folder_url('https://mega.nz/#F!kR1BlIQR!Zs6pVnMFjx8sC_VFqX30AA'),
                         ('kR1BlIQR', 'Zs6pVnMFjx8sC_VFqX30AA'))
        self.assertEqual(sync.parse_mega_folder_url('https://mega.co.nz/#F!5x4BiDgQ!EfjomwvurQZMVau2K3OxYg'),
                         ('5x4BiDgQ', 'EfjomwvurQZMVau2K3OxYg'))
        with self.assertRaises(ValueError):
            sync.parse_mega_folder_url('https://mega.nz/file/abc#def')
        for s in sync.SOURCES:
            if s['type'] == 'mega-folder':
                sync.parse_mega_folder_url(s['url'])

    def test_parse_nodes(self):
        source = {'id': 'mega-t', 'name': 'T', 'type': 'mega-folder', 'charter': 'C',
                  'url': f'https://mega.nz/folder/FOLDERID#{FOLDER_KEY_B64}'}
        songs = finish(sync.parse_mega_folder_nodes(MEGA_NODES, 'FOLDERID', FOLDER_KEY_B64, source), source)
        self.assertEqual(len(songs), 2)  # readme.txt and the undecryptable node skipped
        q, r = sorted(songs, key=lambda s: s['uid'])
        self.assertEqual((q['title'], q['artist'], q['size'], q['addedAt']), ('Bohemian Rhapsody', 'Queen', 1000, 1600000000000))
        self.assertEqual(q['url'], f'https://mega.nz/folder/FOLDERID#{FOLDER_KEY_B64}/file/FILE0001')
        self.assertEqual(q['uid'], 'mega-t:FILE0001')
        self.assertNotIn('genre', q)  # in the root: no path, root name excluded
        self.assertNotIn('comment', q)
        self.assertEqual((r['title'], r['artist'], r['filename']), ('曲名', '緑茶', '001. 緑茶 - 曲名.rar'))
        self.assertEqual((r['genre'], r['comment']), ('GITADORA', 'DTXFiles.GITADORA / Deep'))
        self.assertEqual(r['homepage'], source['url'])

    def test_loose_song_folders(self):
        nodes = MEGA_NODES + [
            mega_node('SONG0000', 'SUB00000', 'Artist - Loose Song', ts=1650000000),
            mega_node('FILE0010', 'SONG0000', 'mas.dtx', 3000),
            mega_node('FILE0011', 'SONG0000', 'bgm.ogg', 400000),
            mega_node('FILE0012', 'SONG0000', 'bga.mp4', 9000000),
            mega_node('INNER000', 'SONG0000', 'Inner'),  # a sub-folder with its own chart: part of the song
            mega_node('FILE0013', 'INNER000', 'alt.dtx', 5),
            mega_node('MIXED000', 'ROOT0000', 'Mixed'),  # chart next to an archive: not a song folder
            mega_node('FILE0014', 'MIXED000', 'x.dtx', 5),
            mega_node('FILE0015', 'MIXED000', 'Band - Packed.zip', 50),
        ]
        source = {'id': 'mega-t', 'name': 'T', 'type': 'mega-folder', 'charter': 'C',
                  'url': f'https://mega.nz/folder/FOLDERID#{FOLDER_KEY_B64}'}
        songs = finish(sync.parse_mega_folder_nodes(nodes, 'FOLDERID', FOLDER_KEY_B64, source), source)
        by_id = {s['uid'].split(':', 1)[1]: s for s in songs}
        self.assertEqual(sorted(by_id), ['FILE0001', 'FILE0002', 'FILE0015', 'SONG0000'])
        f = by_id['SONG0000']
        self.assertEqual(f['url'], f'https://mega.nz/folder/FOLDERID#{FOLDER_KEY_B64}/folder/SONG0000')
        self.assertEqual((f['title'], f['artist'], f['folder']), ('Loose Song', 'Artist', 'Artist - Loose Song'))
        self.assertEqual((f['genre'], f['comment'], f['size'], f['addedAt']), ('GITADORA', 'DTXFiles.GITADORA', 403000, 1650000000000))
        self.assertNotIn('filename', f)
        # The shared root holding loose charts is itself a song folder.
        root_only = [mega_node('ROOT0000', 'OWNER000', 'Solo - Root Song'), mega_node('FILE0020', 'ROOT0000', 'set.def', 1)]
        (r,) = sync.parse_mega_folder_nodes(root_only, 'FOLDERID', FOLDER_KEY_B64, source)
        self.assertEqual((r['title'], r['url']), ('Root Song', f'https://mega.nz/folder/FOLDERID#{FOLDER_KEY_B64}/folder/ROOT0000'))

    def test_fetch_errors(self):
        source = src('mega-chronon')
        with self.assertRaisesRegex(RuntimeError, 'MEGA API error -9'):
            sync.fetch_mega_folder(source, 5, post=lambda: [-9])
        with self.assertRaisesRegex(RuntimeError, 'MEGA API error -2'):
            sync.fetch_mega_folder(source, 5, post=lambda: -2)
        key = FOLDER_KEY_B64
        songs = sync.fetch_mega_folder({**source, 'url': f'https://mega.nz/folder/FOLDERID#{key}'}, 5,
                                       post=lambda: [{'f': MEGA_NODES, 'sn': 'x'}])
        self.assertEqual(len(songs), 2)


def mf_page(kind, items, more='no'):
    return {'response': {'result': 'Success', 'folder_content': {kind: items, 'more_chunks': more}}}


class TestMediaFire(unittest.TestCase):
    def setUp(self):
        self.calls = []
        self.pages = {
            ('ROOT', 'files', '1'): mf_page('files', [
                {'quickkey': 'q1', 'filename': 'GLAY - Freeze My Love.zip', 'size': '8709237', 'created': '2022-08-28 08:15:50',
                 'created_utc': '2022-08-28T13:15:50Z'},
                {'quickkey': 'q2', 'filename': 'notes.txt', 'size': '10'}], more='yes'),
            ('ROOT', 'files', '2'): mf_page('files', [{'quickkey': 'q3', 'filename': 'Page Two.rar', 'size': 'x'}]),
            ('ROOT', 'folders', '1'): mf_page('folders', [{'folderkey': 'SUB', 'name': 'Rock & Pop'}]),
            ('SUB', 'files', '1'): mf_page('files', [{'quickkey': 'q4', 'filename': 'A - B.7z', 'size': '5', 'created': '2020-01-02 03:04:05'}]),
            ('SUB', 'folders', '1'): mf_page('folders', [{'folderkey': 'DEEP', 'name': 'deeper'}]),
            ('DEEP', 'files', '1'): mf_page('files', [{'quickkey': 'q5', 'filename': 'Deep.zip'}]),
            ('DEEP', 'folders', '1'): mf_page('folders', []),
        }

    def get(self, url):
        q = dict(__import__('urllib.parse').parse.parse_qsl(url.split('?', 1)[1]))
        self.calls.append((q['folder_key'], q['content_type'], q['chunk']))
        self.assertEqual(q['response_format'], 'json')
        return self.pages[(q['folder_key'], q['content_type'], q['chunk'])]

    def test_walk_paginates(self):
        source = src('mf-oe')
        source = {**source, 'folderKey': 'ROOT'}
        songs = finish(sync.walk_mediafire(source, self.get, max_depth=1, delay=0), source)
        self.assertNotIn(('DEEP', 'files', '1'), self.calls)  # max_depth
        self.assertIn(('ROOT', 'files', '2'), self.calls)  # more_chunks
        self.assertEqual([s['title'] for s in songs], ['Freeze My Love', 'Page Two', 'B'])
        a, p, b = songs
        self.assertEqual(a['url'], 'https://www.mediafire.com/file/q1/GLAY%20-%20Freeze%20My%20Love.zip/file')
        self.assertEqual((a['artist'], a['size'], a['addedAt'], a['uid']), ('GLAY', 8709237, 1661692550000, 'mf-oe:q1'))
        self.assertEqual(a['homepage'], 'https://www.mediafire.com/folder/ROOT/')
        self.assertEqual(a['charter'], 'o-E')
        self.assertNotIn('size', p)
        self.assertEqual((b['genre'], b['comment'], b['addedAt']), ('Rock & Pop', 'Rock & Pop', 1577923200000))

    def test_request_cap(self):
        songs = sync.walk_mediafire({'id': 'x', 'folderKey': 'ROOT'}, self.get, max_requests=2, delay=0)
        self.assertEqual(len(self.calls), 2)
        self.assertEqual([s['id'] for s in songs], ['q1', 'q3'])

    def test_api_error(self):
        with self.assertRaisesRegex(RuntimeError, 'MediaFire'):
            sync.walk_mediafire({'id': 'x', 'folderKey': 'NOPE'}, lambda u: {'response': {'result': 'Error', 'message': 'Unknown folder'}}, delay=0)


FC2_BASE = 'https://blog.example.fc2.com'
FC2_ARCHIVES = f'''<ul>
<li><a class="titlelist_item_title" href="{FC2_BASE}/blog-entry-3.html"> 「DTXMANIA」 Cached｜Old Artist </a></li>
<li><a href="/blog-entry-2.html">1279曲目「ホワイトノイズ」</a></li>
<li><a href="{FC2_BASE}/blog-entry-2.html">1279曲目「ホワイトノイズ」 2023/01/15</a></li>
<li><a href="{FC2_BASE}/blog-entry-1.html">Pack post</a></li>
<li><a href="{FC2_BASE}/blog-entry-10.html">Newest &amp; no download</a></li>
</ul>'''
FC2_POST2 = '''<html><head><title>1279曲目「ホワイトノイズ」 - 譜面</title></head><body>
<a href="https://other.example.com/sidebar.zip">sidebar before body</a>
<header><time datetime="2023-01-15T19:37:39+09:00">2023年01月15日</time></header>
<div class="inner-contents"><a href="https://1drv.ms/u/s!As94udVIq2nnnw0pwlSkLcsTasEf?e=kdb8Wx"><img src="https://blog-imgs.fc2.com/q/425f.png"></a>
<br>うた：Official髭男dism<br>BSC:3.10 ADV:5.20 EXT:6.80 MAS:8.40<br>BPM 140
<iframe src="https://www.youtube.com/embed/EYLJqU2v8x4"></iframe></div>
<div class="entry_footer"><a href="https://mega.nz/file/abc#def">footer link</a></div></body></html>'''
FC2_POST1 = '''<div class="entry_body"><p>Pack of two songs</p>
<a href="https://www.mediafire.com/file/aaa/one.zip/file">Song One / Band One</a><br>
<a href="https://mega.nz/file/bbb#keykeykey">Song Two</a><br>
<a href="https://www.mediafire.com/file/aaa/one.zip/file">Song One / Band One</a></div>'''
FC2_POST10 = '<div class="entry_body"><p>Thanks for 1000 downloads!</p><a href="https://twitter.com/x">twitter</a></div>'


class TestFc2(unittest.TestCase):
    def test_archives(self):
        posts = sync.parse_fc2_archives(FC2_ARCHIVES, FC2_BASE)
        self.assertEqual([u.rsplit('/', 1)[1] for u, _ in posts],
                         ['blog-entry-10.html', 'blog-entry-3.html', 'blog-entry-2.html', 'blog-entry-1.html'])
        self.assertEqual(posts[0][1], 'Newest & no download')
        self.assertEqual(posts[2], (f'{FC2_BASE}/blog-entry-2.html', '1279曲目「ホワイトノイズ」'))

    def test_titles(self):
        self.assertEqual(sync.fc2_title_artist('「DTXMANIA」 心做し｜蝶々P feat. まじ娘'), ('心做し', '蝶々P feat. まじ娘'))
        self.assertEqual(sync.fc2_title_artist(' DTXMANIA] Mela!｜緑黄色社会'), ('Mela!', '緑黄色社会'))
        self.assertEqual(sync.fc2_title_artist('1279曲目「ホワイトノイズ」'), ('ホワイトノイズ', ''))
        self.assertEqual(sync.fc2_title_artist('【DTX】Brain Power / NOMA'), ('Brain Power', 'NOMA'))
        self.assertEqual(sync.fc2_title_artist('114曲目：CRIMSON BULLET'), ('CRIMSON BULLET', ''))
        self.assertEqual(sync.fc2_title_artist('No.66 Lapis Re:LiGHTs ｜ OP：私たちのSTARTRAIL'),
                         ('Lapis Re:LiGHTs', 'OP：私たちのSTARTRAIL'))

    def test_tie_in_and_notice(self):
        body = '<div class="entry_body"><a href="https://1drv.ms/u/s!X">DL</a></div>'
        (s,) = sync.parse_fc2_post(body, f'{FC2_BASE}/blog-entry-9.html', 'No.66 Lapis Re:LiGHTs ｜ OP：「私たちのSTARTRAIL」',
                                   src('fc2-sleepgoat'))
        self.assertEqual((s['title'], s['artist'], s['comment']), ('私たちのSTARTRAIL', '', 'Lapis Re:LiGHTs'))
        self.assertEqual(sync.parse_fc2_post(body, f'{FC2_BASE}/blog-entry-8.html', '【重要】FC2ブログ更新終了のお知らせ',
                                             src('fc2-qudamnet')), [])

    def test_post(self):
        source = src('fc2-qudamnet')
        url = f'{FC2_BASE}/blog-entry-2.html'
        (s,) = finish(sync.parse_fc2_post(FC2_POST2, url, '1279曲目「ホワイトノイズ」', source), source)
        self.assertEqual((s['title'], s['artist'], s['bpm']), ('ホワイトノイズ', 'Official髭男dism', 140))
        self.assertEqual(s['url'], 'https://1drv.ms/u/s!As94udVIq2nnnw0pwlSkLcsTasEf?e=kdb8Wx')  # not the sidebar / footer
        self.assertEqual(s['levels'], {'bsc': 3.1, 'adv': 5.2, 'ext': 6.8, 'mas': 8.4})
        self.assertEqual((s['youtube'], s['homepage'], s['uid']), ('EYLJqU2v8x4', url, 'fc2-qudamnet:e2'))
        self.assertEqual(s['bannerUrl'], 'https://blog-imgs.fc2.com/q/425f.png')
        self.assertEqual(s['addedAt'], 1673779059000)
        self.assertEqual(s['charter'], 'くだむ')
        # no post title from archives: <title> minus nothing harmful
        (t,) = sync.parse_fc2_post(FC2_POST2, url, '', source)
        self.assertEqual(t['title'], 'ホワイトノイズ')

    def test_pack_post(self):
        source = src('fc2-qudamnet')
        songs = finish(sync.parse_fc2_post(FC2_POST1, f'{FC2_BASE}/blog-entry-1.html', 'Pack post', source), source)
        self.assertEqual([(s['title'], s.get('artist')) for s in songs], [('Song One', 'Band One'), ('Song Two', None)])
        self.assertEqual(songs[0]['filename'], 'one.zip')
        self.assertTrue(all(s['uid'].startswith('fc2-qudamnet:e1-') for s in songs))
        # generic labels (mirrors of one song): a single song, the post title
        mirrors = FC2_POST1.replace('Song One / Band One', 'MediaFire').replace('Song Two', 'MEGA')
        (m,) = sync.parse_fc2_post(mirrors, f'{FC2_BASE}/blog-entry-1.html', 'Real Song / Real Band', source)
        self.assertEqual((m['title'], m['artist'], m['id']), ('Real Song', 'Real Band', 'e1'))
        self.assertIn('mediafire.com', m['url'])

    def test_incremental_reuse(self):
        source = src('fc2-qudamnet')
        cached_url = f'{FC2_BASE}/blog-entry-3.html'
        prev = finish([{'id': 'e3', 'title': 'Cached', 'artist': 'Old Artist', 'url': 'https://1drv.ms/u/s!Old',
                        'homepage': cached_url, 'levels': {'ext': 7}}], source)
        pages = {f'{FC2_BASE}/archives.html': FC2_ARCHIVES, f'{FC2_BASE}/blog-entry-2.html': FC2_POST2,
                 f'{FC2_BASE}/blog-entry-1.html': FC2_POST1, f'{FC2_BASE}/blog-entry-10.html': FC2_POST10}
        got = []

        def get(u):
            got.append(u)
            return pages[u]
        sources = [{**source, 'baseUrl': FC2_BASE}]
        self.assertTrue(sync.fetch_fc2_blog.uses_prev)
        fetcher = lambda s, t, prev_songs=(): sync.fetch_fc2_blog(s, t, prev_songs, get=get, delay=0)  # noqa: E731
        fetcher.uses_prev = True
        cat = sync.build_catalog(sources, fetchers={'fc2-blog': fetcher}, prev_songs=prev, log=lambda *_: None,
                                 verify_mega=False)
        self.assertNotIn(cached_url, got)  # 0 requests for a post already in --prev
        self.assertEqual(got[0], f'{FC2_BASE}/archives.html')
        by_uid = {s['uid']: s for s in cat['songs']}
        self.assertEqual(by_uid['fc2-qudamnet:e3'], prev[0])  # reused unchanged
        self.assertIn('fc2-qudamnet:e2', by_uid)
        self.assertEqual(cat['sourceStatus'][0]['count'], 4)

        got.clear()
        songs = sync.fetch_fc2_blog({**source, 'baseUrl': FC2_BASE, 'maxPosts': 1}, 5, prev, get=get, delay=0)
        self.assertEqual(got, [f'{FC2_BASE}/archives.html', f'{FC2_BASE}/blog-entry-10.html'])  # newest uncached first
        self.assertEqual([s['id'] for s in songs], ['e3'])

    def test_decode_html(self):
        page = '<meta http-equiv="Content-Type" content="text/html; charset=shift_jis"><p>曲名・名義</p>'
        self.assertIn('曲名・名義', sync.decode_html(page.encode('cp932')))
        self.assertIn('曲名', sync.decode_html('<p>曲名</p>'.encode('euc_jp')))
        self.assertIn('曲名', sync.decode_html('<p>曲名</p>'.encode('utf-8')))


HTML_INDEX = '''<a href="http://dtxmania.net/">公式サイト</a><a href="dtx3.html">No.201～300</a>
<a href="songs/loose.zip">Loose Song / Someone</a> <a href="https://www.mediafire.com/file/zz/x.rar/file">DL</a>
<a href="https://drive.google.com/drive/folders/1QURQF34z0mZkAK2DvDfE7dITTX2SgDKL">Googleドライブ</a>'''
HTML_SUB = '''<table><tr><td>曲名・名義</td><td>難易度表記</td></tr>
<tr><td>201</td><td><img src="port/201.png"></td><td>
<a href="http://example.fc2.com/dtx/201.zip">チェンジ！シンカリオン</a>　※おまけ譜面有<br>
山寺宏一</td><td><strong>BSC:3.12 ADV:4.77<br>EXT:6.47 MAS:6.65</strong></td></tr>
<tr><td>051</td><td><a href="http://example.fc2.com/dtxxg/xg051.zip">Future is
wonderful!</a><br>Nezhnoe Eto</td><td>
7.50</td></tr></table>'''


class TestHtmlLinks(unittest.TestCase):
    def test_follow(self):
        source = {'id': 'html-t', 'name': 'T', 'type': 'html-links', 'url': 'http://example.fc2.com/dtx.html',
                  'charter': 'M', 'follow': True}
        pages = {'http://example.fc2.com/dtx.html': HTML_INDEX, 'http://example.fc2.com/dtx3.html': HTML_SUB}
        songs = finish(sync.fetch_html_links(source, 5, get=lambda u: pages[u], delay=0), source)
        self.assertEqual([(s['title'], s.get('artist')) for s in songs],
                         [('Loose Song', 'Someone'), ('x', None), ('チェンジ！シンカリオン', '山寺宏一'),
                          ('Future is wonderful!', 'Nezhnoe Eto')])
        loose, rar, a, b = songs
        self.assertEqual(loose['url'], 'http://example.fc2.com/songs/loose.zip')  # relative link resolved
        self.assertEqual(rar['filename'], 'x.rar')
        self.assertEqual(a['levels'], {'bsc': 3.12, 'adv': 4.77, 'ext': 6.47, 'mas': 6.65})
        self.assertEqual((a['bannerUrl'], a['homepage']), ('http://example.fc2.com/port/201.png', 'http://example.fc2.com/dtx3.html'))
        self.assertEqual(b['levels'], {'lv': 7.5})
        self.assertEqual(src('html-mametang')['type'], 'html-links')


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
        mega_src = {'id': 'mega-t', 'name': 'T', 'type': 'mega-folder', 'url': f'https://mega.nz/folder/FOLDERID#{FOLDER_KEY_B64}'}
        mf = src('mf-oe')
        songs += [
            *[sync.make_song(f, mega_src) for f in sorted(sync.parse_mega_folder_nodes(
                MEGA_NODES, 'FOLDERID', FOLDER_KEY_B64, mega_src), key=lambda f: f['id'])],
            sync.make_song({'id': 'q1', 'title': 'MF', 'url': 'https://www.mediafire.com/file/q1/A%20-%20MF.zip/file',
                            'filename': 'A - MF.zip'}, mf),
            *[sync.make_song(f, src('djlain-1')) for f in sync.parse_archive_metadata(
                {'metadata': {'identifier': 'raredtxgda'}, 'files': [{'name': 'C/A - IA.zip'}]}, src('djlain-1'))],
            sync.make_song(sync.drive_song_folder('1SONGAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'A - GD Folder', [], src('orca-1')), src('orca-1')),
            sync.make_song({'id': 'C5B1!10', 'title': 'OD Folder', 'folder': 'A - OD Folder',
                            'url': f'https://onedrive.live.com/?cid=c5b1&id=C5B1!10#odshare={SID}&folder=1'}, src('keiiitttt-od')),
            sync.make_song({'id': 'SONG0000', 'title': 'MEGA Folder',
                            'url': f'https://mega.nz/folder/FOLDERID#{FOLDER_KEY_B64}/folder/SONG0000'}, mega_src),
        ]
        cat = {'version': 1, 'name': 'x', 'generatedAt': 'now', 'sourceStatus': [{'id': 'furukon', 'ok': True}],
               'songs': songs}
        js = ("import(process.argv[1]).then((m) => { let s = ''; process.stdin.on('data', (d) => s += d);"
              "process.stdin.on('end', () => { const data = JSON.parse(s); const src = { id: 'community', name: 'Community Index' };"
              "process.stdout.write(JSON.stringify([m.parseJsonCatalog(data, src), m.parseJsonCatalog(data, src, { hasRelay: true })])); }); });")
        res = subprocess.run(['node', '--input-type=module', '-e', js, (REPO / 'js' / 'catalog.js').as_uri()],
                             input=json.dumps(cat), capture_output=True, text=True, timeout=60)
        self.assertEqual(res.returncode, 0, res.stderr)
        r, relayed = json.loads(res.stdout)
        self.assertEqual(r['kind'], 'songs')
        z, rar, od_zip, od_rar, od_pack, hapa_a, hapa_b, jr_a, jr_b, mega_zip, mega_rar, mf_e, ia, gdf, odf, mgf = r['entries']
        # Loose song folders download file by file in the browser.
        for e, host in ((gdf, 'gdrive'), (odf, 'onedrive'), (mgf, 'mega')):
            self.assertEqual((e['direct'], e['host'], e['format'], e['needsRelay']), (True, host, 'folder', False), e['title'])
            self.assertEqual(e['downloadUrl'], e['url'])
        self.assertEqual((gdf['fileId'], gdf['folder'], gdf['title'], gdf['artist']),
                         ('1SONGAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'A - GD Folder', 'GD Folder', 'A'))
        self.assertEqual(odf['uid'], 'community:keiiitttt-od:C5B1!10')
        for e in (od_zip, od_pack):
            self.assertEqual((e['direct'], e['host']), (True, 'onedrive'), e['title'])
            self.assertEqual(e['downloadUrl'], e['url'])  # resolved at download time
        self.assertEqual(od_zip['uid'], 'community:rb-fnf:ABCD1234!1')
        self.assertEqual((od_rar['direct'], od_rar['host'], od_rar['format']), (True, 'onedrive', 'rar'))
        for e in (hapa_a, hapa_b):
            self.assertEqual((e['direct'], e['host']), (True, 'gdrive'), e['title'])
        self.assertEqual(hapa_a['levels'], {'bsc': 36, 'adv': 60, 'ext': 74, 'mas': 84, 'real': 86})
        self.assertEqual(hapa_b['downloadUrl'], 'https://drive.usercontent.google.com/download?id=1BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB&export=download&confirm=t')
        self.assertEqual((jr_a['direct'], jr_a['host'], jr_a['folder'], jr_a['level']), (False, 'backblaze', 'Doradora Busters', 8))
        self.assertTrue(jr_a['reason'])
        self.assertEqual(jr_b['host'], 'direct')
        # MEGA folder-file links decrypt in the browser
        self.assertEqual((mega_zip['direct'], mega_zip['host'], mega_zip['format']), (True, 'mega', None))
        self.assertEqual((mega_rar['direct'], mega_rar['host'], mega_rar['format']), (True, 'mega', 'rar'))
        self.assertEqual(mega_zip['uid'], 'community:mega-t:FILE0001')
        # MediaFire / Backblaze (Jumprocks) / archive.org: only through the CORS relay
        for i, e in enumerate((jr_a, mf_e, ia)):
            self.assertEqual((e['direct'], e['needsRelay']), (False, True), e['title'])
            on = relayed['entries'][r['entries'].index(e)]
            self.assertEqual((on['direct'], on['needsRelay'], on['reason']), (True, True, None), e['title'])
        self.assertEqual((mf_e['host'], ia['host']), ('mediafire', 'archive-org'))
        self.assertFalse(z['needsRelay'])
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
        self.assertTrue(rar['direct'])  # RAR / 7z extract in the browser now
        self.assertEqual((rar['host'], rar['format'], rar['charter'], rar['folder']), ('gdrive', 'rar', '緑茶シンドローム', 'Rar'))


class TestPacks(unittest.TestCase):
    """pack / packKind: whole-pack metadata for the catalog's pack pills, grouping and downloads."""

    def test_kind_and_folder_pack(self):
        self.assertEqual(sync.pack_kind_of('GITADORA HIGH-VOLTAGE'), 'game')
        self.assertEqual(sync.pack_kind_of('DrumMania V6'), 'game')
        self.assertEqual(sync.pack_kind_of('Rock Band 4 DLC'), 'game')
        self.assertEqual(sync.pack_kind_of('Fortnite Festival'), 'game')
        self.assertEqual(sync.pack_kind_of('GF&DM 10th'), 'game')
        self.assertEqual(sync.pack_kind_of('Radiohead - OK Computer'), 'album')
        self.assertEqual(sync.pack_kind_of('Requests / Queen - Greatest Hits'), 'album')
        self.assertEqual(sync.pack_kind_of('Anime & Games'), 'folder')
        plain = {'id': 'p'}
        self.assertEqual(sync.folder_pack([], plain), {})
        self.assertEqual(sync.folder_pack(['DTXFiles.GITADORA', 'A-Z', 'A'], plain),
                         {'pack': 'GITADORA / A-Z', 'packKind': 'game'})  # 2 levels, DTXFiles. prefix dropped
        self.assertEqual(sync.folder_pack(['Misc'], plain), {'pack': 'Misc', 'packKind': 'folder'})
        album_src = {'id': 'a', 'pack': 'Radiohead - OK Computer', 'packKind': 'album'}
        self.assertEqual(sync.folder_pack([], album_src), {'pack': 'Radiohead - OK Computer', 'packKind': 'album'})
        self.assertEqual(sync.folder_pack(['Bonus'], album_src),
                         {'pack': 'Radiohead - OK Computer / Bonus', 'packKind': 'album'})

    def test_fields_and_sources(self):
        self.assertIn('pack', sync.SONG_FIELDS)
        self.assertIn('packKind', sync.SONG_FIELDS)
        for sid, pack, kind in [('approved-fuzzup', 'GITADORA FUZZ-UP', 'game'),
                                ('approved-gw', 'GITADORA GALAXY WAVE', 'game'),
                                ('approved-gwd', 'GITADORA GALAXY WAVE DELTA', 'game'),
                                ('approved-classic-od', 'GFDM Classic', 'game'),
                                ('sumbuddy-somewhere', 'Origami Angel - Somewhere City', 'album'),
                                ('sumbuddy-okc', 'Radiohead - OK Computer', 'album')]:
            self.assertEqual((src(sid)['pack'], src(sid)['packKind']), (pack, kind), sid)
        self.assertNotIn('pack', src('raelin30'))
        s = sync.make_song({'title': 'Airbag'}, src('sumbuddy-okc'))
        self.assertEqual((s['pack'], s['packKind']), ('Radiohead - OK Computer', 'album'))
        s = sync.make_song({'title': 'T', 'pack': 'Some Pack'}, src('raelin30'))
        self.assertEqual((s['pack'], s['packKind']), ('Some Pack', 'folder'))  # unknown kind: inferred
        self.assertNotIn('pack', sync.make_song({'title': 'T'}, src('raelin30')))

    def test_drive(self):
        pages = {'ROOT': DRIVE_HTML, '1SUBFOLDERAAAAAAAAAAAAAAAAAAAAAAA': SUB_HTML, '1DEEPAAAAAAAAAAAAAAAAAAAAAAAAAAAA': ''}
        source = {'id': 'test', 'name': 'Test', 'type': 'gdrive-folder', 'folderId': 'ROOT', 'charter': 'Tester'}
        q, r = finish(sync.walk_drive_folder('ROOT', source, lambda u: pages[u.split('id=')[1]], max_depth=1, delay=0), source)
        self.assertNotIn('pack', q)  # the root: no pack
        self.assertEqual((r['pack'], r['packKind']), ('Anime & Games', 'folder'))
        # A single-pack source: songs at its root are in its pack.
        (g,) = finish(sync.walk_drive_folder('1SUBFOLDERAAAAAAAAAAAAAAAAAAAAAAA', src('approved-gw'),
                                             lambda u: SUB_HTML if 'SUBFOLDER' in u else '', delay=0), src('approved-gw'))
        self.assertEqual((g['pack'], g['packKind']), ('GITADORA GALAXY WAVE', 'game'))
        # A loose song folder: its parent folders are the pack.
        f = sync.drive_song_folder('1SONG', 'Artist - Song', ['Rock Band DLC'], source)
        self.assertEqual((f['pack'], f['packKind']), ('Rock Band DLC', 'game'))
        self.assertNotIn('pack', sync.drive_song_folder('1SONG', 'Artist - Song', [], source))

    def test_onedrive(self):
        ref = {'driveId': 'abcd1234'}
        root = {'id': 'ABCD1234!100', 'name': 'Root', 'folder': {}, 'parentReference': ref}
        tree = {
            'ABCD1234!100': [{'id': 'ABCD1234!1', 'name': 'A - Root.zip', 'file': {}, 'parentReference': ref},
                             {'id': 'ABCD1234!200', 'name': 'DTXFiles.GITADORA', 'folder': {}, 'parentReference': ref}],
            'ABCD1234!200': [{'id': 'ABCD1234!3', 'name': 'B - Sub.rar', 'file': {}, 'parentReference': ref},
                             {'id': 'ABCD1234!300', 'name': 'deeper', 'folder': {}, 'parentReference': ref}],
            'ABCD1234!300': [{'id': 'ABCD1234!4', 'name': 'C - Deep.7z', 'file': {}, 'parentReference': ref}],
        }
        source = {'id': 'od', 'name': 'OD', 'type': 'onedrive-folder', 'url': 'https://1drv.ms/f/s/abc', 'charter': 'C'}
        songs = finish(sync.walk_onedrive(root, SID, source, lambda d, i: tree[i], delay=0), source)
        by = {s['title']: s for s in songs}
        self.assertNotIn('pack', by['Root'])
        self.assertEqual((by['Sub']['pack'], by['Sub']['packKind']), ('GITADORA', 'game'))
        self.assertEqual((by['Deep']['pack'], by['Deep']['packKind']), ('GITADORA / deeper', 'game'))

    def test_onedrive_page_labels_are_game_packs(self):
        seen = []
        orig_text, orig_folder = sync.http_text, sync.fetch_onedrive_folder
        page = '<a href="https://1drv.ms/f/s!AAA">DrumMania V6</a> <a href="https://1drv.ms/f/s!BBB">GITADORA HIGH-VOLTAGE</a>'

        def fake_folder(source, timeout):
            seen.append(source)
            return [sync.onedrive_file_song({'id': source['url'][-3:], 'name': 'X - Song.zip'}, [], source, source['url'])]
        sync.http_text = lambda url, timeout=None: page
        sync.fetch_onedrive_folder = fake_folder
        try:
            raw = sync.fetch_onedrive_page(src('approved-official-od'), 5)
        finally:
            sync.http_text, sync.fetch_onedrive_folder = orig_text, orig_folder
        self.assertEqual([(s['pack'], s['packKind']) for s in seen],
                         [('DrumMania V6', 'game'), ('GITADORA HIGH-VOLTAGE', 'game')])
        # build_catalog makes songs with the page source (no pack): the raw song carries it.
        songs = finish(raw, src('approved-official-od'))
        self.assertEqual([s['pack'] for s in songs], ['DrumMania V6', 'GITADORA HIGH-VOLTAGE'])
        self.assertTrue(all(s['packKind'] == 'game' for s in songs))

    def test_mega(self):
        source = {'id': 'mega-t', 'name': 'T', 'type': 'mega-folder', 'charter': 'C',
                  'url': f'https://mega.nz/folder/FOLDERID#{FOLDER_KEY_B64}'}
        nodes = MEGA_NODES + [mega_node('SONG0000', 'SUB00000', 'Artist - Loose Song'),
                              mega_node('FILE0010', 'SONG0000', 'mas.dtx', 3000)]
        songs = finish(sync.parse_mega_folder_nodes(nodes, 'FOLDERID', FOLDER_KEY_B64, source), source)
        by = {s['uid'].split(':', 1)[1]: s for s in songs}
        self.assertNotIn('pack', by['FILE0001'])  # root
        self.assertEqual((by['FILE0002']['pack'], by['FILE0002']['packKind']), ('GITADORA / Deep', 'game'))
        self.assertEqual((by['SONG0000']['pack'], by['SONG0000']['packKind']), ('GITADORA', 'game'))

    def test_mediafire(self):
        pages = {
            ('ROOT', 'files'): mf_page('files', [{'quickkey': 'q1', 'filename': 'GLAY - Freeze.zip'}]),
            ('ROOT', 'folders'): mf_page('folders', [{'folderkey': 'SUB', 'name': 'Rock & Pop'},
                                                     {'folderkey': 'ALB', 'name': 'Queen - Innuendo'}]),
            ('SUB', 'files'): mf_page('files', [{'quickkey': 'q4', 'filename': 'A - B.7z'}]),
            ('SUB', 'folders'): mf_page('folders', []),
            ('ALB', 'files'): mf_page('files', [{'quickkey': 'q5', 'filename': 'Queen - Innuendo.zip'}]),
            ('ALB', 'folders'): mf_page('folders', []),
        }

        def get(url):
            q = dict(__import__('urllib.parse').parse.parse_qsl(url.split('?', 1)[1]))
            return pages[(q['folder_key'], q['content_type'])]
        source = {**src('mf-oe'), 'folderKey': 'ROOT'}
        by = {s['id'].split(':')[1]: s for s in finish(sync.walk_mediafire(source, get, delay=0), source)}
        self.assertNotIn('pack', by['q1'])
        self.assertEqual((by['q4']['pack'], by['q4']['packKind']), ('Rock & Pop', 'folder'))
        self.assertEqual((by['q5']['pack'], by['q5']['packKind']), ('Queen - Innuendo', 'album'))

    def test_archive_org(self):
        meta = {'metadata': {'identifier': 'raredtxgda', 'creator': 'djlain'},
                'files': [{'name': 'Some Charter/Artist A - Song.zip'}, {'name': 'Loose Song.7z'},
                          {'name': 'GITADORA/Tri-Boost/X - Y.zip'}]}
        a, b, c = finish(sync.parse_archive_metadata(meta, src('djlain-1')), src('djlain-1'))
        self.assertEqual((a['pack'], a['packKind']), ('Some Charter', 'folder'))
        self.assertNotIn('pack', b)
        self.assertEqual((c['pack'], c['packKind']), ('GITADORA / Tri-Boost', 'game'))

    def test_fc2_pack_post(self):
        source = src('fc2-qudamnet')
        songs = finish(sync.parse_fc2_post(FC2_POST1, f'{FC2_BASE}/blog-entry-1.html', 'Summer  Pack 2024', source), source)
        self.assertEqual(len(songs), 2)
        self.assertEqual({(s['pack'], s['packKind']) for s in songs}, {('Summer Pack 2024', 'pack')})
        # a single-song post (mirror links) is no pack
        mirrors = FC2_POST1.replace('Song One / Band One', 'MediaFire').replace('Song Two', 'MEGA')
        (m,) = finish(sync.parse_fc2_post(mirrors, f'{FC2_BASE}/blog-entry-1.html', 'Real Song / Real Band', source), source)
        self.assertNotIn('pack', m)

    def test_xlsx_tabs(self):
        head = ['Title', 'Artist', 'Download']
        data = build_xlsx([('Anime', [head, ['A Song', 'X', 'DL']], {'C2': DRIVE_A}),
                           ('Sheet2', [head, ['B Song', 'Y', 'DL']], {'C2': DRIVE_B}),
                           ('Vocaloid', [head, ['C Song', 'Z', 'DL']], {'C2': 'https://example.com/c.zip'})])
        source = src('yuunagi')
        a, b, c = finish(sync.parse_xlsx(data, source), source)
        self.assertEqual((a['pack'], a['packKind']), ('Anime', 'pack'))
        self.assertNotIn('pack', b)  # a generic tab name is no pack
        self.assertEqual(b['genre'], 'Sheet2')
        self.assertEqual((c['pack'], c['packKind']), ('Vocaloid', 'pack'))
        (single,) = finish(sync.parse_xlsx(build_xlsx([('Anime', [head, ['A Song', 'X', 'DL']], {'C2': DRIVE_A})]), source), source)
        self.assertNotIn('pack', single)  # a single tab: no pack

    def test_dedupe_keeps_pack(self):
        sheet = sync.make_song({'title': 'Real Title', 'artist': 'A', 'url': DRIVE_A, 'levels': {'ext': 7.1}}, src('yuunagi'))
        folder = sync.make_song({'title': 'real title', 'url': DRIVE_A, 'pack': 'GITADORA / Tri-Boost',
                                 'packKind': 'game'}, src('raelin30'))
        (out,) = sync.dedupe([(folder, 'gdrive-folder'), (sheet, 'google-sheet')])
        self.assertEqual(out['sourceId'], 'yuunagi')
        self.assertEqual((out['pack'], out['packKind']), ('GITADORA / Tri-Boost', 'game'))
        # the winner's own pack is kept
        own = sync.make_song({'title': 'Real Title', 'url': DRIVE_A, 'levels': {'ext': 7.1}, 'pack': 'Mine',
                              'packKind': 'pack'}, src('yuunagi'))
        (out2,) = sync.dedupe([(folder, 'gdrive-folder'), (own, 'google-sheet')])
        self.assertEqual((out2['pack'], out2['packKind']), ('Mine', 'pack'))

    def test_shared_archive_packs(self):
        # yuunagi pattern: a single-tab sheet where several rows link to one packed ZIP
        lantern = 'https://drive.google.com/file/d/1LANTERNxxxxxxxxxxxxxxxxxxxxxxxxx/view?usp=sharing'
        ray = 'https://drive.google.com/file/d/1RAYyyyyyyyyyyyyyyyyyyyyyyyyyyyyy/view?usp=sharing'
        source = src('yuunagi')
        rows = [{'title': t, 'url': lantern, 'filename': 'Magic Lantern releases.zip' if i == 1 else None}
                for i, t in enumerate(['光の中へ', '青い春と西の空', '月並みに輝け', 'Lantern Four'])]
        rows += [{'title': 'ray', 'url': ray, 'filename': 'ray.zip'},
                 {'title': 'ray (short ver.)', 'url': ray},
                 {'title': 'Solo', 'url': DRIVE_A},
                 {'title': 'Solo Two', 'url': DRIVE_B},
                 {'title': 'Solo Two', 'url': DRIVE_B}]  # a duplicate row is no pack
        songs = sync.unique_uids(sync.tag_shared_archive_packs([sync.make_song(r, source) for r in rows]))
        by = {}
        for s in songs:
            by.setdefault(s['title'], []).append(s)
        for t in ['光の中へ', '青い春と西の空', '月並みに輝け', 'Lantern Four']:
            self.assertEqual((by[t][0]['pack'], by[t][0]['packKind']), ('Magic Lantern releases', 'pack'))
        self.assertEqual((by['ray'][0]['pack'], by['ray'][0]['packKind']), ('ray', 'pack'))
        self.assertEqual(by['ray (short ver.)'][0]['pack'], 'ray')
        self.assertNotIn('pack', by['Solo'][0])
        self.assertNotIn('pack', by['Solo Two'][0])
        self.assertEqual(len({s['uid'] for s in songs}), len(songs))
        # a raw Drive folder listing of the single-song file still merges with its sheet row
        listing = sync.make_song({'title': 'solo v2', 'url': DRIVE_A, 'filename': 'Solo.zip', 'size': 1234},
                                 src('raelin30'))
        # the same packed song listed by another source merges too
        again = sync.make_song({'title': '光の中へ', 'url': lantern, 'size': 99}, src('raelin30'))
        out = sync.dedupe([(s, 'google-sheet') for s in songs] + [(listing, 'gdrive-folder'),
                                                                   (again, 'gdrive-folder')])
        titles = [s['title'] for s in out]
        self.assertEqual(sorted(titles), sorted(['光の中へ', '青い春と西の空', '月並みに輝け', 'Lantern Four',
                                                 'ray', 'ray (short ver.)', 'Solo', 'Solo Two']))
        solo = next(s for s in out if s['title'] == 'Solo')
        self.assertEqual((solo['sourceId'], solo['filename'], solo['size']), ('yuunagi', 'Solo.zip', 1234))
        hikari = next(s for s in out if s['title'] == '光の中へ')
        self.assertEqual((hikari['sourceId'], hikari['size'], hikari['pack']), ('yuunagi', 99, 'Magic Lantern releases'))

    def test_build_tags_shared_archives(self):
        sources = [{'id': 'sheet', 'name': 'Sheet', 'type': 'fake'}]
        tsuku = 'https://drive.google.com/file/d/1TSUKUzzzzzzzzzzzzzzzzzzzzzzzzzzz/view?usp=sharing'

        def fake(source, timeout):
            return [{'title': f'Song {i}', 'url': tsuku, 'filename': 'Tsukuyomi collection.zip'} for i in range(9)]
        cat = sync.build_catalog(sources, fetchers={'fake': fake}, log=lambda *_: None)
        self.assertEqual(len(cat['songs']), 9)
        self.assertEqual({(s['pack'], s['packKind']) for s in cat['songs']}, {('Tsukuyomi collection', 'pack')})


# ---- YouTube showcases, curated-charts.json, relinker ----

YT_CH = {'id': 'yt-test', 'name': 'Test Channel', 'type': 'youtube-channel', 'handle': '@testdtx', 'charter': 'Tester',
         'titleFormat': 'auto'}
SHARED = 'https://drive.google.com/drive/folders/1SHAREDxxxxxxxxxxxxxxxxxxxxxxxxxx'
UC = 'UCabcdefghijklmnopqrstuv'


def vid(n):
    return f'vid{n:08d}'  # 11 chars


class FakeYouTubeApi:
    """Answers googleapis.com/youtube/v3 URLs from canned data; records every request."""

    def __init__(self, videos, about='', comments=None, uploads='UUtest'):
        self.videos, self.about, self.comments, self.uploads = videos, about, comments or {}, uploads
        self.calls = []

    def __call__(self, url):
        import urllib.parse as up
        u = up.urlparse(url)
        q = {k: v[0] for k, v in up.parse_qs(u.query).items()}
        endpoint = u.path.rsplit('/', 1)[-1]
        self.calls.append((endpoint, q))
        assert q['key'] == 'KEY'
        if endpoint == 'channels':
            return {'items': [{'id': UC, 'snippet': {'description': self.about},
                               'contentDetails': {'relatedPlaylists': {'uploads': self.uploads}}}]}
        if endpoint == 'playlistItems':
            ids = [v['id'] for v in self.videos]
            start = int(q.get('pageToken') or 0)
            page = ids[start:start + 2]  # 2 per page, so paging is exercised
            nxt = start + 2 if start + 2 < len(ids) else None
            return {'items': [{'contentDetails': {'videoId': i}} for i in page],
                    **({'nextPageToken': str(nxt)} if nxt else {})}
        if endpoint == 'videos':
            want = q['id'].split(',')
            return {'items': [{'id': v['id'], 'snippet': {'title': v['title'], 'description': v.get('description', ''),
                                                          'publishedAt': '2026-05-01T00:00:00Z', 'channelId': UC}}
                              for v in self.videos if v['id'] in want]}
        if endpoint == 'commentThreads':
            return {'items': [{'snippet': {'topLevelComment': {'snippet': c}}} for c in self.comments.get(q['videoId'], [])]}
        raise AssertionError(url)


class TestYouTubeTitles(unittest.TestCase):
    def test_bracket_tags(self):
        self.assertEqual(sync.yt_title_artist('【Drum Chart】 Unravel / TK from 凛として時雨'), ('Unravel', 'TK from 凛として時雨'))
        self.assertEqual(sync.yt_title_artist('【DTXMania】残響散歌 / Aimer【創作譜面】'), ('残響散歌', 'Aimer'))
        self.assertEqual(sync.yt_title_artist('[DTXMania XG] Song A / Band B [Drum Chart]'), ('Song A', 'Band B'))
        self.assertEqual(sync.yt_title_artist('【譜面配布】 夜に駆ける - YOASOBI', 'title-artist'), ('夜に駆ける', 'YOASOBI'))
        # A band name in brackets is not a tag.
        self.assertEqual(sync.yt_title_artist('ワタリドリ / [Alexandros]'), ('ワタリドリ', '[Alexandros]'))

    def test_formats(self):
        self.assertEqual(sync.yt_title_artist('秒針を噛む - ずっと真夜中でいいのに。', 'title-artist'),
                         ('秒針を噛む', 'ずっと真夜中でいいのに。'))
        self.assertEqual(sync.yt_title_artist('Metallica - Battery', 'artist-title'), ('Battery', 'Metallica'))
        self.assertEqual(sync.yt_title_artist('#12. Song / Artist (DTX)', 'title/artist'), ('#12. Song', 'Artist'))
        self.assertEqual(sync.yt_title_artist('Metallica - Battery'), ('Battery', 'Metallica'))  # auto: Artist - Title
        self.assertEqual(sync.yt_title_artist('ずっと真夜中でいいのに。「秒針を噛む」'), ('秒針を噛む', 'ずっと真夜中でいいのに。'))
        self.assertEqual(sync.yt_title_artist('Song X | Band Y | DTXMania'), ('Song X', 'Band Y'))
        self.assertEqual(sync.yt_title_artist('Battery by Metallica [DTX]'), ('Battery', 'Metallica'))
        self.assertEqual(sync.yt_title_artist('Drum Rudiments Exercises'), ('Drum Rudiments Exercises', ''))

    def test_no_audio(self):
        for t in ('音源なし', '※音源無し', '譜面のみ配布', 'BGMなし', 'Download (no audio)', 'chart only!', 'without audio'):
            self.assertTrue(sync.detect_no_audio(t), t)
        for t in ('Audio included', 'no audiophile', 'chartreuse only', ''):
            self.assertFalse(sync.detect_no_audio(t), t)

    def test_video_song_description(self):
        v = {'id': vid(1), 'title': '【DTXMania】 Song / Artist', 'publishedAt': '2026-05-01T00:00:00Z',
             'description': 'Title: Real Song\nBPM 180\nBSC: 2.10 ADV: 4.50 EXT: 6.80 MAS: 8.20\n音源なし\n'
                            f'DL: {DRIVE_A}'}
        s = sync.make_song(sync.yt_video_song(v, YT_CH), YT_CH)
        self.assertEqual((s['title'], s['artist'], s['bpm']), ('Real Song', 'Artist', 180))
        self.assertEqual(s['levels'], {'bsc': 2.1, 'adv': 4.5, 'ext': 6.8, 'mas': 8.2})
        self.assertEqual((s['url'], s['youtube'], s['noAudio']), (DRIVE_A, vid(1), True))
        self.assertEqual(s['bannerUrl'], f'https://i.ytimg.com/vi/{vid(1)}/mqdefault.jpg')
        self.assertEqual(s['charter'], 'Tester')
        self.assertNotIn('noAudio', sync.make_song(sync.yt_video_song({**v, 'description': ''}, YT_CH), YT_CH))


class TestLinkResolution(unittest.TestCase):
    def setUp(self):
        sync._short_memo.clear()

    def test_redirect_unwrap(self):
        wrapped = ('https://www.youtube.com/redirect?event=video_description&redir_token=x&q='
                   'https%3A%2F%2Fmega.nz%2Ffile%2FAbCdEfGh%23key&v=abc')
        self.assertEqual(sync.extract_links(f'DL → {wrapped}'), ['https://mega.nz/file/AbCdEfGh#key'])

    def test_two_hop_shortener(self):
        hops = {'http://tiny.cc/dtxrepo-shadertheboi': 'https://tiny.cc/dtxrepo-shadertheboi',
                'https://tiny.cc/dtxrepo-shadertheboi': SHARED + '?usp=sharing'}
        calls = []

        def resolve(u):
            calls.append(u)
            return hops.get(u)
        links = sync.extract_links('All my charts: http://tiny.cc/dtxrepo-shadertheboi', resolve)
        self.assertEqual(links, [SHARED + '?usp=sharing'])
        self.assertEqual(sync.cloud_folder(links[0])['url'], SHARED)
        sync.extract_links('again http://tiny.cc/dtxrepo-shadertheboi', resolve)
        self.assertEqual(len(calls), 2)  # memoised
        self.assertEqual(sync.expand_short_url('https://example.com/x', resolve), 'https://example.com/x')

    def test_redirect_inspector_reads_location_only(self):
        import http.server
        import threading

        class H(http.server.BaseHTTPRequestHandler):
            def do_GET(self):  # noqa: N802
                self.send_response(301)
                self.send_header('Location', SHARED)
                self.end_headers()

            def log_message(self, *a):
                pass
        srv = http.server.HTTPServer(('127.0.0.1', 0), H)
        threading.Thread(target=srv.handle_request, daemon=True).start()
        try:
            self.assertEqual(sync._redirect_location(f'http://127.0.0.1:{srv.server_port}/x'), SHARED)
        finally:
            srv.server_close()

    def test_cloud_folders(self):
        self.assertEqual(sync.cloud_folder('https://drive.google.com/drive/u/0/folders/1SHAREDxxxxxxxxxxxxxxxxxxxxxxxxxx?usp=x')['url'],
                         SHARED)
        self.assertEqual(sync.cloud_folder('https://mega.nz/folder/ntkynI4T#lQqyYxVFap5bs1itkNgvZg')['kind'], 'mega')
        self.assertEqual(sync.cloud_folder('https://www.mediafire.com/folder/6t77lz17wacvl/DTX')['id'], '6t77lz17wacvl')
        self.assertEqual(sync.cloud_folder('https://1drv.ms/f/s!abc')['kind'], 'onedrive')
        self.assertIsNone(sync.cloud_folder(DRIVE_A))
        self.assertIsNone(sync.cloud_folder('https://mega.nz/file/AbCdEfGh#key'))


class TestYouTubeApi(unittest.TestCase):
    def setUp(self):
        sync._short_memo.clear()

    def test_channel_handle_comments_and_prev(self):
        api = FakeYouTubeApi([
            {'id': vid(1), 'title': 'Song One / Band', 'description': f'DL {DRIVE_A}'},
            {'id': vid(2), 'title': 'Song Two / Band', 'description': 'link in the comments'},
            {'id': vid(3), 'title': 'Song Three / Band', 'description': 'no link'},
            {'id': vid(4), 'title': 'Channel update vlog', 'description': ''},
        ], comments={vid(2): [{'authorChannelId': {'value': 'UCsomeoneelse'}, 'textOriginal': 'https://example.com/fake.zip'},
                              {'authorChannelId': {'value': UC}, 'textOriginal': 'Download: https://mega.nz/file/MEGAfile1#k'}]})
        prev = [sync.make_song({'id': vid(3), 'title': 'Song Three', 'youtube': vid(3),
                                'url': 'https://www.mediafire.com/file/abcdefgh123/s3.zip/file'}, YT_CH)]
        raw = sync.fetch_youtube(YT_CH, 5, prev_songs=prev, api_key='KEY', get_json=api, get_text=None)
        by = {r['youtube']: r for r in raw}
        self.assertEqual(api.calls[0], ('channels', {'part': 'snippet,contentDetails', 'forHandle': '@testdtx', 'key': 'KEY'}))
        self.assertEqual(sum(1 for c in api.calls if c[0] == 'playlistItems'), 2)
        self.assertEqual(by[vid(1)]['url'], DRIVE_A)
        self.assertEqual(by[vid(2)]['url'], 'https://mega.nz/file/MEGAfile1#k')  # creator comment, not the stranger's
        self.assertEqual(by[vid(3)]['url'], 'https://www.mediafire.com/file/abcdefgh123/s3.zip/file')  # from --prev
        self.assertIsNone(by[vid(4)]['url'])
        looked_up = [c[1]['videoId'] for c in api.calls if c[0] == 'commentThreads']
        self.assertEqual(looked_up, [vid(2), vid(4)])  # never vid(1) (has a link) or vid(3) (cached)
        self.assertEqual(by[vid(1)]['title'], 'Song One')

    def test_comment_budget(self):
        api = FakeYouTubeApi([{'id': vid(i), 'title': f'S{i}', 'description': ''} for i in range(30)])
        sync.fetch_youtube(YT_CH, 5, api_key='KEY', get_json=api)
        self.assertEqual(sum(1 for c in api.calls if c[0] == 'commentThreads'), sync.YT_COMMENT_BUDGET)

    def test_playlist_and_curated_videos(self):
        api = FakeYouTubeApi([{'id': 'CRVS4Tk63Xk', 'title': '秒針を噛む - ずっと真夜中でいいのに。 【DTX】', 'description': ''}])
        curated = sync.curated_sources(sync.load_curated())
        vids = next(s for s in curated if s['id'] == 'yt-curated')
        raw = sync.fetch_youtube(vids, 5, api_key='KEY', get_json=api)
        by = {r['youtube']: r for r in raw}
        self.assertEqual((by['CRVS4Tk63Xk']['title'], by['CRVS4Tk63Xk']['artist'], by['CRVS4Tk63Xk']['charter']),
                         ('秒針を噛む', 'ずっと真夜中でいいのに。', 'Tako Rice Drum DTX'))
        # Not returned by the API (private / removed): still listed from the manifest.
        self.assertEqual(by['OMvYceCLjzo']['title'], 'Drum Rudiments Exercises')
        pl = next(s for s in curated if s['id'] == 'yt-dtxandbms')
        sync.fetch_youtube(pl, 5, api_key='KEY', get_json=api)
        self.assertIn(('playlistItems', {'part': 'contentDetails', 'playlistId': 'PL03HhIsc6jN5q53wTpY3lDZWaBPbqtEDR',
                                         'maxResults': '50', 'key': 'KEY'}), api.calls)


FEED = '''<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/" xmlns="http://www.w3.org/2005/Atom">
 <entry><yt:videoId>{a}</yt:videoId><yt:channelId>{uc}</yt:channelId><title>New Song / New Band</title>
  <published>2026-12-01T00:00:00+00:00</published><media:group><media:description>feed text</media:description></media:group></entry>
 <entry><yt:videoId>{b}</yt:videoId><yt:channelId>{uc}</yt:channelId><title>Old Song / Old Band</title>
  <published>2025-01-01T00:00:00+00:00</published></entry>
</feed>'''


def watch_page(v, title, desc):
    pr = {'videoDetails': {'videoId': v, 'title': title, 'shortDescription': desc, 'channelId': UC},
          'microformat': {'playerMicroformatRenderer': {'publishDate': '2026-12-01'}}}
    return f'<html><script>var ytInitialPlayerResponse = {json.dumps(pr)};var meta = {{}};</script></html>'


class TestYouTubeZeroApi(unittest.TestCase):
    def setUp(self):
        sync._short_memo.clear()

    def test_rss_watch_page_and_prev(self):
        channel_page = ('<html><meta property="og:description" content="fallback">'
                        f'<script>{{"metadata":{{"channelMetadataRenderer":{{"title":"T","description":"My charts \\u2192 none yet",'
                        f'"externalId":"{UC}"}}}}}}</script></html>')
        pages = {
            'https://www.youtube.com/@testdtx': channel_page,
            f'https://www.youtube.com/feeds/videos.xml?channel_id={UC}': FEED.format(a=vid(1), b=vid(2), uc=UC),
            f'https://www.youtube.com/watch?v={vid(1)}': watch_page(vid(1), 'New Song / New Band', f'DL: {DRIVE_B}\nchart only'),
        }
        got = []

        def get_text(u):
            got.append(u)
            return pages[u]
        prev = [sync.make_song({'id': vid(2), 'title': 'Old Song', 'artist': 'Old Band', 'youtube': vid(2), 'url': DRIVE_A},
                               YT_CH)]
        raw = sync.fetch_youtube(YT_CH, 5, prev_songs=prev, api_key='', get_text=get_text, delay=0)
        by = {r['youtube']: r for r in raw}
        self.assertEqual(by[vid(1)]['url'], DRIVE_B)
        self.assertTrue(by[vid(1)]['noAudio'])
        self.assertEqual(by[vid(1)]['addedAt'], '2026-12-01')
        self.assertEqual(by[vid(2)]['url'], DRIVE_A)  # reused, no watch page
        self.assertNotIn(f'https://www.youtube.com/watch?v={vid(2)}', got)
        self.assertEqual(sync.parse_yt_channel_page(channel_page), (UC, 'My charts → none yet'))

    def test_watch_cap_and_feed_fallback(self):
        entries = ''.join(f'<entry><yt:videoId>{vid(i)}</yt:videoId><title>S{i} / B</title></entry>' for i in range(40))
        feed = ('<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">'
                f'{entries}</feed>')
        n = {'watch': 0}

        def get_text(u):
            if 'feeds' in u:
                return feed
            n['watch'] += 1
            raise sync.HTTPStatusError('429', 429)
        src_ = {**YT_CH, 'handle': None, 'channelId': UC, 'type': 'youtube-playlist', 'playlistId': 'PLx'}
        raw = sync.fetch_youtube(src_, 5, api_key='', get_text=get_text, delay=0)
        self.assertEqual(n['watch'], sync.YT_FEED_MAX_NEW)
        self.assertEqual(len(raw), sync.YT_FEED_MAX_NEW)  # titles from the feed when a watch page fails
        self.assertEqual(raw[0]['title'], 'S0')


class TestSharedRepoFolder(unittest.TestCase):
    def setUp(self):
        sync._short_memo.clear()
        self.saved = dict(sync.FOLDER_WALKERS)
        self.walks = []

        def walk(s, timeout):
            self.walks.append(s)
            return [
                {'id': 'f1', 'title': 'Song One', 'artist': 'Band', 'url': drive('1FILE1'), 'filename': 'Band - Song One.zip'},
                {'id': 'f2', 'title': 'Song Two', 'artist': 'Band', 'url': drive('1FILE2'), 'filename': 'Band - Song Two.zip'},
                {'id': 'f3', 'title': 'Unshowcased', 'artist': 'Band', 'url': drive('1FILE3')},
            ]
        sync.FOLDER_WALKERS['gdrive'] = walk

    def tearDown(self):
        sync.FOLDER_WALKERS.clear()
        sync.FOLDER_WALKERS.update(self.saved)

    def test_about_link_via_shortener(self):
        api = FakeYouTubeApi([
            {'id': vid(1), 'title': '[DTXMania] Song One / Band', 'description': 'BPM 150\nEXT: 7.20 MAS: 8.40'},
            {'id': vid(2), 'title': 'Band - Song Two', 'description': ''},
            {'id': vid(3), 'title': 'Cover only / Somebody', 'description': ''},
        ], about='Every chart: http://tiny.cc/dtxrepo-shadertheboi')
        hops = {'http://tiny.cc/dtxrepo-shadertheboi': SHARED}
        raw = sync.fetch_youtube({**YT_CH, 'handle': '@shadertheboi'}, 5, api_key='KEY', get_json=api, resolve=hops.get)
        self.assertEqual(len(self.walks), 1)
        self.assertEqual(self.walks[0]['folderId'], '1SHAREDxxxxxxxxxxxxxxxxxxxxxxxxxx')
        by_title = {r['title']: r for r in raw}
        self.assertEqual(sorted(by_title), ['Cover only', 'Song One', 'Song Two', 'Unshowcased'])
        one = by_title['Song One']
        self.assertEqual((one['youtube'], one['bpm'], one['url']), (vid(1), '150', drive('1FILE1')))
        self.assertEqual(one['levels'], {'ext': '7.20', 'mas': '8.40'})
        self.assertEqual(by_title['Song Two']['youtube'], vid(2))  # "Artist - Title" auto order
        self.assertNotIn('youtube', by_title['Unshowcased'])
        self.assertIsNone(by_title['Cover only'].get('url'))  # a showcase for the relinker
        self.assertNotIn('_folder', one)

    def test_three_videos_same_folder(self):
        desc = f'Charts: {SHARED}?usp=sharing'
        api = FakeYouTubeApi([{'id': vid(1), 'title': 'Song One / Band', 'description': desc},
                              {'id': vid(2), 'title': 'Song Two / Band', 'description': desc},
                              {'id': vid(3), 'title': 'Unshowcased / Band', 'description': desc}])
        raw = sync.fetch_youtube(YT_CH, 5, api_key='KEY', get_json=api)
        self.assertEqual(len(self.walks), 1)
        self.assertEqual(len(raw), 3)  # one entry per file, not file + video duplicates
        self.assertTrue(all(r.get('youtube') for r in raw))

    def test_two_videos_do_not_walk(self):
        desc = f'Charts: {SHARED}'
        api = FakeYouTubeApi([{'id': vid(1), 'title': 'A / B', 'description': desc},
                              {'id': vid(2), 'title': 'C / D', 'description': desc}])
        raw = sync.fetch_youtube(YT_CH, 5, api_key='KEY', get_json=api)
        self.assertEqual(self.walks, [])
        self.assertTrue(all(not r.get('url') for r in raw))


def drive(fid):
    return f'https://drive.google.com/file/d/{fid}xxxxxxxxxxxxxxxxxxxxxxxxxxx/view'


class TestRelinker(unittest.TestCase):
    def setUp(self):
        self.djlain = {'id': 'djlain-1', 'name': 'djlain Archive (raredtxgda)', 'charter': 'djlain Archive'}
        self.metal = {'id': 'yt-metaldrum', 'name': 'Metal Drum', 'charter': 'Metal Drum'}
        self.approved_yt = {'id': 'yt-approved', 'name': 'APPROVED (YouTube)', 'charter': 'APPROVED', 'relinkOnly': True}
        self.cur = {'id': 'yt-curated', 'name': 'Curated YouTube charts'}

    def build(self, items, curated=None):
        sources = [self.djlain, self.metal, self.approved_yt, self.cur, src('approved')]
        return sync.relink_orphan_showcases(items, curated, relink_only={s['id'] for s in sources if s.get('relinkOnly')},
                                            log=lambda *_: None)

    def test_relink_drop_keep(self):
        archive = sync.make_song({'title': 'Raining Blood', 'artist': 'Slayer', 'url': 'https://archive.org/download/raredtxgda/x.zip'},
                                 self.djlain)
        blog = sync.make_song({'title': '紅蓮華', 'artist': 'LiSA', 'url': DRIVE_A}, src('approved'))
        show = sync.make_song({'id': vid(1), 'title': 'Raining Blood', 'artist': 'SLAYER', 'youtube': vid(1),
                               'bannerUrl': sync.yt_thumb(vid(1)), 'levels': {'ext': 8.5}, 'bpm': 210}, self.metal)
        approved_show = sync.make_song({'id': vid(2), 'title': '紅蓮華', 'artist': 'LiSA', 'youtube': vid(2),
                                        'url': 'https://approvedtx.blogspot.com/x.html'}, self.approved_yt)
        vlog = sync.make_song({'id': vid(3), 'title': 'Channel update', 'youtube': vid(3)}, self.metal)
        approved_unmatched = sync.make_song({'id': vid(4), 'title': 'Nothing / Nobody', 'youtube': vid(4)}, self.approved_yt)
        curated = sync.make_song({'id': 'OMvYceCLjzo', 'title': 'Drum Rudiments Exercises', 'youtube': 'OMvYceCLjzo'},
                                 self.cur)
        out = self.build([(archive, 'archive-org'), (blog, 'blogspot'), (show, 'youtube-channel'),
                          (approved_show, 'youtube-channel'), (vlog, 'youtube-channel'),
                          (approved_unmatched, 'youtube-channel'), (curated, 'youtube-videos')])
        songs = [s for s, _ in out]
        self.assertEqual([s['title'] for s in songs], ['Raining Blood', '紅蓮華', 'Drum Rudiments Exercises'])
        a = songs[0]
        self.assertEqual((a['youtube'], a['bpm'], a['levels']), (vid(1), 210, {'ext': 8.5}))
        self.assertEqual(a['bannerUrl'], sync.yt_thumb(vid(1)))
        self.assertEqual(a['charter'], 'Metal Drum')
        self.assertEqual(a['comment'], 'Relinked from djlain Archive (raredtxgda)')
        self.assertEqual(songs[1]['youtube'], vid(2))  # relinkOnly channel enriches the blog entry
        self.assertEqual(songs[1]['charter'], 'APPROVED')

    def test_charter_title_key_and_ambiguity(self):
        a1 = sync.make_song({'title': 'Intro', 'artist': 'X', 'charter': 'Metal Drum', 'url': drive('1A1')}, src('raelin30'))
        a2 = sync.make_song({'title': 'Intro', 'artist': 'Y', 'url': drive('1A2')}, src('raelin30'))
        a3 = sync.make_song({'title': 'Intro', 'artist': 'Y', 'url': drive('1A3')}, src('nero'))
        show_short = sync.make_song({'id': vid(1), 'title': 'Intro', 'youtube': vid(1)}, self.metal)  # charter key
        show_amb = sync.make_song({'id': vid(2), 'title': 'Intro', 'artist': 'Y', 'youtube': vid(2)},
                                  {**self.metal, 'charter': 'Other'})
        out = self.build([(a1, 'gdrive-folder'), (a2, 'gdrive-folder'), (a3, 'gdrive-folder'),
                          (show_short, 'youtube-channel'), (show_amb, 'youtube-channel')])
        self.assertEqual(len(out), 3)
        self.assertEqual(a1.get('youtube'), vid(1))
        self.assertNotIn('youtube', a2)  # "Intro" / Y is in two archives: ambiguous, dropped
        self.assertNotIn('youtube', a3)

    def test_overrides_and_curated_duplicates(self):
        show = sync.make_song({'id': vid(1), 'title': 'Dead Link Song', 'youtube': vid(1)}, self.metal)
        cur_dup = sync.make_song({'id': 'CRVS4Tk63Xk', 'title': '秒針を噛む', 'youtube': 'CRVS4Tk63Xk'}, self.cur)
        tako = sync.make_song({'id': 'CRVS4Tk63Xk', 'title': '秒針を噛む', 'youtube': 'CRVS4Tk63Xk', 'url': DRIVE_B},
                              {'id': 'yt-takorice', 'name': 'Tako', 'charter': 'Tako Rice Drum DTX'})
        curated = {'overrides': [
            {'youtube': vid(1), 'url': 'https://www.mediafire.com/file/mirror12345/song.zip/file', 'artist': 'Fixed',
             'noAudio': True, 'pack': 'Mirror Pack'},
            {'youtube': vid(9), 'url': DRIVE_A, 'title': 'Added Mirror'},
        ]}
        out = self.build([(show, 'youtube-channel'), (cur_dup, 'youtube-videos'), (tako, 'youtube-channel')], curated)
        by = {s['youtube']: s for s, _ in out}
        self.assertEqual(sorted(by), sorted([vid(1), vid(9), 'CRVS4Tk63Xk']))
        self.assertEqual(by[vid(1)]['url'], 'https://www.mediafire.com/file/mirror12345/song.zip/file')
        self.assertEqual((by[vid(1)]['artist'], by[vid(1)]['noAudio'], by[vid(1)]['filename']), ('Fixed', True, 'song.zip'))
        self.assertEqual((by[vid(1)]['pack'], by[vid(1)]['packKind']), ('Mirror Pack', 'folder'))
        self.assertEqual(by[vid(9)]['sourceId'], 'yt-curated')
        self.assertEqual(by['CRVS4Tk63Xk']['sourceId'], 'yt-takorice')  # curated copy dropped as a duplicate

    def test_build_catalog_end_to_end(self):
        def fake_yt(source, timeout, prev_songs=()):
            return [{'id': vid(1), 'title': 'Raining Blood', 'artist': 'Slayer', 'youtube': vid(1)},
                    {'id': vid(2), 'title': 'Vlog', 'youtube': vid(2)}]
        fake_yt.uses_prev = True

        def fake_ia(source, timeout):
            return [{'title': 'Raining Blood', 'artist': 'Slayer', 'url': 'https://archive.org/download/raredtxgda/rb.zip'}]
        sources = [{'id': 'djlain-1', 'name': 'djlain', 'type': 'archive-org', 'charter': 'djlain Archive'},
                   {'id': 'yt-metaldrum', 'name': 'Metal Drum', 'type': 'youtube-channel', 'charter': 'Metal Drum'}]
        cat = sync.build_catalog(sources, fetchers={'archive-org': fake_ia, 'youtube-channel': fake_yt},
                                 log=lambda *_: None, curated={})
        self.assertEqual(len(cat['songs']), 1)
        self.assertEqual(cat['songs'][0]['youtube'], vid(1))
        st = {s['id']: s['count'] for s in cat['sourceStatus']}
        self.assertEqual(st, {'djlain-1': 1, 'yt-metaldrum': 0})


MEGA_FILE_KEY = bytes((i * 11 + 3) % 256 for i in range(32))


def mega_file_at(name, k32=MEGA_FILE_KEY):
    aes = bytes(k32[i] ^ k32[i + 16] for i in range(16))
    return b64u(cbc_encrypt(aes, b'MEGA' + json.dumps({'n': name}, ensure_ascii=False).encode()))


class TestMegaVerify(unittest.TestCase):
    def setUp(self):
        self.key = b64u(MEGA_FILE_KEY)

    def test_parse_file_url(self):
        self.assertEqual(sync.parse_mega_file_url(f'https://mega.nz/file/AbCdEfGh#{self.key}'), ('AbCdEfGh', self.key))
        self.assertEqual(sync.parse_mega_file_url('https://mega.co.nz/#!AbCdEfGh!key2'), ('AbCdEfGh', 'key2'))
        self.assertEqual(sync.parse_mega_file_url('https://www.mega.nz/#!AbCdEfGh!key2'), ('AbCdEfGh', 'key2'))
        for u in ('https://mega.nz/folder/ntkynI4T#lQqyYxVFap5bs1itkNgvZg', 'https://mega.co.nz/#F!5x4BiDgQ!Efjo',
                  'https://mega.nz/folder/ntkynI4T#lQqy/file/FILE0001', 'https://mega.nz/file/AbCdEfGh',
                  'https://example.com/file/AbCdEfGh#k', DRIVE_A, '', None):
            self.assertIsNone(sync.parse_mega_file_url(u), u)

    def song(self, title, fid, source='approved', **kw):
        return sync.make_song({'title': title, 'artist': 'Band', 'url': f'https://mega.nz/file/{fid}#{self.key}', **kw},
                              src(source))

    def test_alive_backfills_size_and_filename(self):
        s = self.song('Alive', 'ALIVE001')
        keep = self.song('Named', 'ALIVE002', filename='Mine.zip', size=5)
        calls = []

        def post(payload):
            calls.append(payload)
            return [{'s': 12345, 'at': mega_file_at('Band - Alive.rar')}, {'s': 99, 'at': mega_file_at('Other.zip')}]
        self.assertEqual(sync.verify_mega_files([s, keep], post=post, log=lambda *_: None), (2, 0))
        self.assertEqual(calls, [[{'a': 'g', 'p': 'ALIVE001'}, {'a': 'g', 'p': 'ALIVE002'}]])
        self.assertEqual((s['size'], s['filename'], s['folder'], s['url'][:22]),
                         (12345, 'Band - Alive.rar', 'Band - Alive', 'https://mega.nz/file/A'))
        self.assertEqual((keep['size'], keep['filename']), (5, 'Mine.zip'))  # already listed: untouched
        self.assertNotIn('_deadLink', s)

    def test_batches(self):
        songs = [self.song(f'S{i}', f'FILE{i:04d}') for i in range(5)]
        sizes = []

        def post(payload):
            sizes.append(len(payload))
            return [{'s': 1}] * len(payload)
        sync.verify_mega_files(songs, post=post, batch_size=2, log=lambda *_: None)
        self.assertEqual(sizes, [2, 2, 1])

    def test_dead_strips_url(self):
        a, b, c = self.song('Gone', 'DEAD0001'), self.song('Blocked', 'DEAD0002'), self.song('Fine', 'OK000001')
        self.assertEqual(sync.verify_mega_files([a, b, c], post=lambda p: [-9, -16, {'s': 1}], log=lambda *_: None),
                         (1, 2))
        self.assertTrue(a['_deadLink'] and b['_deadLink'])
        self.assertNotIn('url', a)
        self.assertNotIn('url', b)
        self.assertIn('url', c)

    def test_transient_keeps_links(self):
        songs = [self.song('One', 'TRAN0001'), self.song('Two', 'TRAN0002')]
        for post in (lambda p: [-3, -17], lambda p: -3, lambda p: [-9], lambda p: {'err': 1}):
            sync.verify_mega_files(songs, post=post, log=lambda *_: None)

        def boom(_):
            raise sync.HTTPStatusError('timeout')
        sync.verify_mega_files(songs, post=boom, log=lambda *_: None)
        self.assertTrue(all(s.get('url') and '_deadLink' not in s for s in songs))

    def test_dead_relinked_or_dropped(self):
        metal = {'id': 'yt-metaldrum', 'name': 'Metal Drum', 'charter': 'Metal Drum'}
        show = sync.make_song({'id': vid(1), 'title': 'Raining Blood', 'artist': 'Slayer', 'youtube': vid(1),
                               'url': f'https://mega.nz/file/DEADYT01#{self.key}', 'levels': {'ext': 8}}, metal)
        archive = sync.make_song({'title': 'Raining Blood', 'artist': 'Slayer',
                                  'url': 'https://archive.org/download/raredtxgda/rb.zip'},
                                 {'id': 'djlain-1', 'name': 'djlain', 'charter': 'djlain Archive'})
        blog_dead = self.song('Lonely Song', 'DEADBLG1', youtube=vid(2))
        blog_live = self.song('Living Song', 'LIVEBLG1')
        items = [(show, 'youtube-channel'), (archive, 'archive-org'), (blog_dead, 'blogspot'), (blog_live, 'blogspot')]
        res = {'DEADYT01': -9, 'DEADBLG1': -16, 'LIVEBLG1': {'s': 7}}
        sync.verify_mega_files([s for s, _ in items], post=lambda p: [res[x['p']] for x in p], log=lambda *_: None)
        out = sync.relink_orphan_showcases(items, {}, log=lambda *_: None)
        titles = sorted(s['title'] for s, _ in out)
        self.assertEqual(titles, ['Living Song', 'Raining Blood'])
        rb = next(s for s, _ in out if s['title'] == 'Raining Blood')
        self.assertEqual((rb['sourceId'], rb['youtube'], rb['levels']), ('djlain-1', vid(1), {'ext': 8}))

    def test_build_catalog_verifies_mega(self):
        key = self.key

        def fake(source, timeout):
            return [{'title': 'Dead Song', 'url': f'https://mega.nz/file/DEADBC01#{key}'},
                    {'title': 'Live Song', 'url': f'https://mega.nz/file/LIVEBC01#{key}'}]
        sources = [{'id': 'b', 'name': 'B', 'type': 'fake'}]
        res = {'DEADBC01': -9, 'LIVEBC01': {'s': 42, 'at': mega_file_at('Live Song.zip')}}
        cat = sync.build_catalog(sources, fetchers={'fake': fake}, log=lambda *_: None, curated={},
                                 mega_post=lambda p: [res[x['p']] for x in p])
        self.assertEqual([(s['title'], s['size'], s['filename']) for s in cat['songs']],
                         [('Live Song', 42, 'Live Song.zip')])
        self.assertNotIn('_deadLink', cat['songs'][0])
        off = sync.build_catalog(sources, fetchers={'fake': fake}, log=lambda *_: None, curated={}, verify_mega=False)
        self.assertEqual(len(off['songs']), 2)

    def test_new_mega_sources(self):
        by = {s['id']: s for s in sync.SOURCES}
        self.assertEqual((by['mega-bluu']['charter'], by['mega-bluu']['type']), ('bluu', 'mega-folder'))
        self.assertEqual(sync.parse_mega_folder_url(by['mega-bluu']['url']), ('P7RAHBpQ', 'OLjYz4qOXA9mMWiFPJk9KA'))
        sp = by['mega-superpeephole']
        self.assertEqual((sp['charter'], sp['genre']), ('superpeephole', 'Clone Hero'))
        self.assertEqual(sync.parse_mega_folder_url(sp['url']), ('s7E1RQ6Z', 'cGYF37SB5FR4XWLsaPdbzA'))


class TestCuratedManifest(unittest.TestCase):
    def test_manifest_sources(self):
        cur = sync.load_curated()
        self.assertEqual(cur['version'], 1)
        srcs = sync.curated_sources(cur, sync.SOURCES)
        by = {s['id']: s for s in srcs}
        self.assertEqual(by['yt-takorice']['handle'], '@takoricedrumdtx2199')
        self.assertEqual(by['yt-takorice']['titleFormat'], 'title-artist')
        self.assertTrue(by['yt-approved']['relinkOnly'])
        self.assertEqual(by['yt-dtxandbms']['type'], 'youtube-playlist')
        self.assertEqual(by['yt-curated']['type'], 'youtube-videos')
        self.assertEqual([v['videoId'] for v in by['yt-curated']['videos']], ['OMvYceCLjzo', 'CRVS4Tk63Xk'])
        for s in srcs:
            self.assertIn(s['type'], sync.FETCHERS)
        self.assertFalse({s['id'] for s in srcs} & {s['id'] for s in sync.SOURCES})
        self.assertEqual(sync.load_curated(HERE / 'does-not-exist.json'), {})


class TestMultiHostDedupe(unittest.TestCase):
    def test_identity(self):
        self.assertEqual(sync.file_identity('https://mega.nz/file/AbCdEfGh#key1'), ('mega', 'AbCdEfGh'))
        self.assertEqual(sync.file_identity('https://mega.co.nz/#!AbCdEfGh!key2'), ('mega', 'AbCdEfGh'))
        self.assertEqual(sync.file_identity('https://www.mediafire.com/file/q8kr2bbbbfx/Song.zip/file'), ('mf', 'q8kr2bbbbfx'))
        self.assertEqual(sync.file_identity('http://www.mediafire.com/?q8kr2bbbbfx'), ('mf', 'q8kr2bbbbfx'))
        self.assertEqual(sync.file_identity(DRIVE_A)[0], 'gd')
        self.assertIsNone(sync.file_identity('https://example.com/a.zip'))

    def test_mega_and_mediafire(self):
        blog = sync.make_song({'title': 'Song', 'artist': 'Band', 'url': 'https://mega.nz/file/AbCdEfGh#key1',
                               'levels': {'ext': 7}, 'youtube': vid(1)}, src('approved'))
        folder = sync.make_song({'title': 'song', 'url': 'https://mega.co.nz/#!AbCdEfGh!key1', 'filename': 'Song.zip',
                                 'size': 1234, 'noAudio': True}, src('mega-fung'))
        mf1 = sync.make_song({'title': 'MF Song', 'url': 'https://www.mediafire.com/file/q8kr2bbbbfx/MF.zip/file'},
                             src('mf-oe'))
        mf2 = sync.make_song({'title': 'MF Song', 'artist': 'A', 'bpm': 150, 'levels': {'mas': 9.1},
                              'url': 'http://www.mediafire.com/?q8kr2bbbbfx'}, src('favor'))
        out = sync.dedupe([(folder, 'mega-folder'), (blog, 'blogspot'), (mf1, 'mediafire-folder'), (mf2, 'blogspot')])
        self.assertEqual(len(out), 2)
        self.assertEqual((out[0]['sourceId'], out[0]['filename'], out[0]['size'], out[0]['noAudio']),
                         ('approved', 'Song.zip', 1234, True))
        self.assertEqual((out[1]['sourceId'], out[1]['bpm'], out[1]['levels']), ('favor', 150, {'mas': 9.1}))

    def test_packed_mega_archive_keeps_every_song(self):
        url = 'https://mega.nz/file/PaCkEdAr#k'
        songs = [sync.make_song({'title': t, 'url': url}, src('approved')) for t in ('Song A', 'Song B')]
        dup = sync.make_song({'title': 'Song A', 'url': url, 'filename': 'Pack.zip'}, src('mega-fung'))
        out = sync.dedupe([(s, 'blogspot') for s in songs] + [(dup, 'mega-folder')])
        self.assertEqual(sorted(s['title'] for s in out), ['Song A', 'Song B'])
        self.assertEqual(next(s for s in out if s['title'] == 'Song A')['filename'], 'Pack.zip')

    def test_blog_no_audio(self):
        entry = {'title': {'$t': 'Song / Band'}, 'content': {'$t': f'<a href="{DRIVE_A}">DL</a><br>※音源なし'},
                 'id': {'$t': 'x'}}
        raw = sync.parse_blog_post(entry, src('approved'))
        self.assertTrue(sync.make_song(raw, src('approved'))['noAudio'])


if __name__ == '__main__':
    unittest.main()
