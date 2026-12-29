#!/usr/bin/env python3
"""Unit tests for mirror.py (no network, no rclone). Run: python3 -m unittest tools/catalog-mirror/test_mirror.py"""
import base64
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
import zipfile
from pathlib import Path
from unittest import mock

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
sys.path.insert(0, str(HERE))
import mirror  # noqa: E402

SJIS_DTX = '#TITLE: 千本桜\r\n#ARTIST: 黒うさP\r\n#BPM: 154\r\n#GENRE: ボーカロイド\r\n#DLEVEL: 65\r\n#DLVDEC: 3\r\n#BPM01: 77\r\n#00111: 01\r\n'
SJIS_SETDEF = '#TITLE 千本桜\r\n#L1LABEL BASIC\r\n#L1FILE bsc.dtx\r\n#L2LABEL EXTREME\r\n#L2FILE ext.dtx\r\n'


class SjisZipInfo(zipfile.ZipInfo):
    """A member stored with Shift-JIS name bytes and no UTF-8 flag (as old Japanese zips are)."""

    def _encodeFilenameFlags(self):
        return self.filename.encode('cp932'), self.flag_bits & ~0x800


class Tmp(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def song(self, name, files):
        d = self.tmp / 'src' / name
        for rel, data in files.items():
            p = d / rel
            p.parent.mkdir(parents=True, exist_ok=True)
            p.write_bytes(data)
        return d


class TestText(unittest.TestCase):
    def test_decode(self):
        self.assertEqual(mirror.decode_text('曲名'.encode('cp932')), '曲名')
        self.assertEqual(mirror.decode_text(b'\xef\xbb\xbf' + '曲名'.encode()), '曲名')
        self.assertEqual(mirror.decode_text('#TITLE 曲'.encode('utf-16')), '#TITLE 曲')
        self.assertEqual(mirror.decode_text('#TITLE abc'.encode('utf-16-le')), '#TITLE abc')
        self.assertEqual(mirror.decode_text('ü'.encode()), 'ü')

    def test_headers(self):
        h = mirror.parse_headers(SJIS_DTX)
        self.assertEqual((h['TITLE'], h['BPM'], h['DLEVEL']), ('千本桜', '154', '65'))
        self.assertNotIn('00111', h)

    def test_levels(self):
        self.assertEqual(mirror.dtx_level({'DLEVEL': '65', 'DLVDEC': '3'}), 6.53)
        self.assertEqual(mirror.dtx_level({'DLEVEL': '80'}), 8)
        self.assertEqual(mirror.dtx_level({'DLEVEL': '7.25'}), 7.25)
        self.assertEqual(mirror.dtx_level({'DLEVEL': '765'}), 7.65)
        self.assertIsNone(mirror.dtx_level({'DLEVEL': '0'}))
        self.assertIsNone(mirror.dtx_level({}))


class TestMetadata(Tmp):
    def test_sjis_setdef(self):
        ext = SJIS_DTX.encode('cp932')
        bsc = SJIS_DTX.replace('#DLEVEL: 65', '#DLEVEL: 30').replace('#DLVDEC: 3\r\n', '').encode('cp932')
        d = self.song('senbon', {'set.def': SJIS_SETDEF.encode('cp932'), 'bsc.dtx': bsc, 'ext.dtx': ext})
        m = mirror.song_metadata(d)
        self.assertEqual((m['title'], m['artist'], m['bpm'], m['genre']), ('千本桜', '黒うさP', 154, 'ボーカロイド'))
        self.assertEqual(m['levels'], {'bsc': 3, 'ext': 6.53})

    def test_utf8_sorted_levels(self):
        def dtx(lv):
            return f'﻿#TITLE: Café\n#ARTIST: Ünïcode\n#BPM 128.5\n#DLEVEL {lv}\n'.encode()
        d = self.song('cafe', {'a.dtx': dtx(75), 'b.dtx': dtx(30), 'c.dtx': dtx(50)})
        m = mirror.song_metadata(d)
        self.assertEqual((m['title'], m['artist'], m['bpm']), ('Café', 'Ünïcode', 128.5))
        self.assertEqual(m['levels'], {'bsc': 3, 'adv': 5, 'ext': 7.5})

    def test_filename_hints_and_single_chart(self):
        d = self.song('hint', {'mstr.dtx': b'#TITLE X\n#DLEVEL 90\n', 'adv.dtx': b'#TITLE X\n#DLEVEL 40\n'})
        self.assertEqual(mirror.song_metadata(d)['levels'], {'mas': 9, 'adv': 4})
        d = self.song('one', {'song.dtx': '#ARTIST: アーティスト\n#DLEVEL: 55\n'.encode('utf-16')})
        m = mirror.song_metadata(d)
        self.assertEqual((m['title'], m['artist'], m['levels']), ('one', 'アーティスト', {'lv': 5.5}))


class TestZip(Tmp):
    def make_zip(self, path, members):
        with zipfile.ZipFile(path, 'w') as z:
            for name, data in members:
                if isinstance(name, zipfile.ZipInfo):
                    z.writestr(name, data)
                else:
                    z.writestr(name, data)
        return path

    def test_sjis_names_and_zip_slip(self):
        z = self.make_zip(self.tmp / 'old.zip', [
            (SjisZipInfo('千本桜/ext.dtx'), SJIS_DTX.encode('cp932')),
            (SjisZipInfo('千本桜/set.def'), SJIS_SETDEF.encode('cp932')),
            ('../../evil.txt', b'x'),
        ])
        with zipfile.ZipFile(z) as zz:
            self.assertFalse(zz.infolist()[0].flag_bits & 0x800)
        out = self.tmp / 'x'
        mirror.extract_zip(z, out)
        self.assertTrue((out / '千本桜' / 'ext.dtx').exists())
        self.assertTrue((out / 'evil.txt').exists())
        self.assertFalse((self.tmp / 'evil.txt').exists())
        songs, archives = mirror.scan(out)
        self.assertEqual([s.name for s in songs], ['千本桜'])

    def test_repack_strip_and_keep_videos(self):
        d = self.song('曲 Song', {
            'ext.dtx': SJIS_DTX.encode('cp932'), 'bgm.ogg': b'OggS', 'movie.mp4': b'v', 'bga.avi': b'v',
            'sub/clip.WMV': b'v', 'sub/hit.wav': b'RIFF', '.DS_Store': b'', 'pre.jpg': b'\xff\xd8',
        })
        z = self.tmp / 'out' / 'a.zip'
        kept, dropped = mirror.repack(d, z)
        self.assertEqual((kept, dropped), (4, 3))
        with zipfile.ZipFile(z) as zz:
            names = sorted(zz.namelist())
            self.assertEqual(names, ['曲 Song/bgm.ogg', '曲 Song/ext.dtx', '曲 Song/pre.jpg', '曲 Song/sub/hit.wav'])
            self.assertTrue(all(i.flag_bits & 0x800 for i in zz.infolist()))  # UTF-8 names
            self.assertEqual(zz.read('曲 Song/ext.dtx'), SJIS_DTX.encode('cp932'))  # contents untouched
        kept, dropped = mirror.repack(d, z, strip_videos=False)
        self.assertEqual((kept, dropped), (7, 0))
        with zipfile.ZipFile(z) as zz:
            self.assertIn('曲 Song/movie.mp4', zz.namelist())
            self.assertIn('曲 Song/bga.avi', zz.namelist())

    def test_cli_video_flags(self):
        p = mirror.build_parser()
        self.assertFalse(p.parse_args(['--input', 'x']).keep_videos)
        self.assertFalse(p.parse_args(['--input', 'x', '--strip-videos']).keep_videos)
        self.assertTrue(p.parse_args(['--input', 'x', '--keep-videos']).keep_videos)

    def test_rar_without_tools_hint(self):
        (self.tmp / 'a.rar').write_bytes(b'Rar!')
        with mock.patch('shutil.which', return_value=None):
            with self.assertRaises(mirror.MirrorError) as cm:
                mirror.extract_archive(self.tmp / 'a.rar', self.tmp / 'x')
        self.assertIn('brew install p7zip', str(cm.exception))


class TestMediaFire(unittest.TestCase):
    def test_folder_key(self):
        self.assertEqual(mirror.mediafire_folder_key('https://www.mediafire.com/folder/6t77lz17wacvl/GDAmania'), '6t77lz17wacvl')
        self.assertEqual(mirror.mediafire_folder_key('a1dzfetqrwhko'), 'a1dzfetqrwhko')
        with self.assertRaises(mirror.MirrorError):
            mirror.mediafire_folder_key('https://mega.nz/folder/x')

    def test_walk(self):
        def resp(fc):
            return {'response': {'result': 'Success', 'folder_content': fc}}
        pages = {
            ('root', 'folders', '1'): resp({'folders': [{'folderkey': 'eng', 'name': 'English'}], 'more_chunks': 'no'}),
            ('root', 'files', '1'): resp({'files': [{'quickkey': 'q1', 'filename': 'a.zip', 'size': '100',
                                                     'links': {'normal_download': 'https://www.mediafire.com/file/q1/a.zip/file'}}],
                                          'more_chunks': 'yes'}),
            ('root', 'files', '2'): resp({'files': [{'quickkey': 'q2', 'filename': 'b.rar', 'size': '5'}], 'more_chunks': 'no'}),
            ('eng', 'folders', '1'): resp({'more_chunks': 'no'}),
            ('eng', 'files', '1'): resp({'files': [{'quickkey': 'q3', 'filename': 'Rock Band.7z', 'size': '9'}]}),
        }

        def get_json(url):
            q = dict(x.split('=') for x in url.split('?')[1].split('&'))
            return pages[(q['folder_key'], q['content_type'], q['chunk'])]
        files = mirror.walk_mediafire('root', get_json)
        self.assertEqual([(f['name'], f['path'], f['size']) for f in files],
                         [('a.zip', [], 100), ('b.rar', [], 5), ('Rock Band.7z', ['English'], 9)])
        self.assertEqual(files[1]['url'], 'https://www.mediafire.com/file/q2/b.rar/file')
        self.assertEqual(files[2]['url'], 'https://www.mediafire.com/file/q3/Rock%20Band.7z/file')

    def test_api_error(self):
        with self.assertRaises(mirror.MirrorError):
            mirror.parse_mediafire_content({'response': {'result': 'Error', 'message': 'Unknown folder'}})

    def test_direct_link(self):
        page = '<a class="input popsok" aria-label="Download file" href="https://download2391.mediafire.com/abc/q1/a.zip" id="downloadButton">'
        self.assertEqual(mirror.mediafire_direct_link(page), 'https://download2391.mediafire.com/abc/q1/a.zip')
        enc = base64.b64encode(b'https://download9.mediafire.com/x/b.rar').decode()
        page = f'<a class="input popsok" id="downloadButton" href="#" data-scrambled-url="{enc}">'
        self.assertEqual(mirror.mediafire_direct_link(page), 'https://download9.mediafire.com/x/b.rar')
        with self.assertRaises(mirror.MirrorError):
            mirror.mediafire_direct_link('<html>captcha</html>')


META = {'title': '千本桜', 'artist': '黒うさP', 'bpm': 154, 'genre': 'ボーカロイド', 'levels': {'bsc': 3, 'ext': 6.53}}


class TestCatalog(Tmp):
    def test_entry_and_merge(self):
        e = mirror.catalog_entry(META, '千本桜.zip', 'FID1', 1234, charter='C', origin='pack.rar')
        self.assertEqual(e['url'], 'https://drive.google.com/file/d/FID1/view?usp=sharing')
        self.assertEqual((e['id'], e['uid'], e['folder'], e['comment'], e['genre']), ('FID1', 'mirror:FID1', '千本桜', 'pack.rar', 'ボーカロイド'))
        self.assertEqual(mirror.catalog_entry(META, 'x.zip', 'F', None, genre='Override')['genre'], 'Override')

        old = {'version': 1, 'name': 'Mine', 'songs': [
            {**mirror.catalog_entry(META, '千本桜.zip', 'OLDID', 1, origin='old'), 'addedAt': 111},
            mirror.catalog_entry({'title': 'Keep'}, 'keep.zip', 'K', 1),
        ]}
        cat = mirror.merge_catalog(old, [e])
        self.assertEqual(cat['name'], 'Mine')
        self.assertEqual([s['filename'] for s in cat['songs']], ['keep.zip', '千本桜.zip'])
        self.assertEqual(cat['songs'][1]['id'], 'FID1')
        self.assertEqual(cat['songs'][1]['addedAt'], 111)  # first-seen date kept
        self.assertNotIn('sources', cat)  # would turn the file into a meta-index

    def test_end_to_end_with_fake_rclone(self):
        d = self.song('Song A', {'ext.dtx': SJIS_DTX.encode('cp932'), 'bg.mp4': b'v', 'a.ogg': b'OggS'})
        packs = self.tmp / 'packs'
        packs.mkdir()
        with zipfile.ZipFile(packs / 'pack.zip', 'w') as z:
            z.writestr(SjisZipInfo('Box/千本桜/ext.dtx'), SJIS_DTX.encode('cp932'))
            z.writestr(SjisZipInfo('Box/千本桜/set.def'), SJIS_SETDEF.encode('cp932'))
            z.writestr('Box/box.def', b'#TITLE Box')
        remote_files = {}

        def fake_rclone(*args, capture=False):
            if args[0] == 'copy':
                for p in Path(args[1]).glob('*.zip'):
                    remote_files[p.name] = {'id': 'ID-' + str(len(remote_files)), 'size': p.stat().st_size}
            return ''
        catalog = self.tmp / 'mirror-catalog.json'
        args = mirror.build_parser().parse_args([
            '--input', str(d), '--input', str(packs), '--remote', 'gdrive:DTX', '--charter', 'Me',
            '--catalog-out', str(catalog), '--work-dir', str(self.tmp / 'work')])
        with mock.patch.object(mirror, 'rclone', fake_rclone), \
                mock.patch.object(mirror, 'rclone_list', lambda remote: dict(remote_files)), \
                mock.patch.object(mirror, 'log', lambda *a: None):
            self.assertEqual(mirror.Mirror(args).run(), 0)
        cat = json.loads(catalog.read_text(encoding='utf-8'))
        by = {s['filename']: s for s in cat['songs']}
        self.assertEqual(sorted(by), ['Song A.zip', '千本桜.zip'])
        s = by['千本桜.zip']
        self.assertEqual((s['title'], s['charter'], s['levels'], s['comment']), ('千本桜', 'Me', {'ext': 6.53}, 'pack.zip'))
        with zipfile.ZipFile(self.tmp / 'work' / 'out' / 'Song A.zip') as z:
            self.assertEqual(sorted(z.namelist()), ['Song A/a.ogg', 'Song A/ext.dtx'])

        # --dry-run writes nothing
        before = catalog.read_text(encoding='utf-8')
        args = mirror.build_parser().parse_args(['--input', str(d), '--dry-run', '--catalog-out', str(catalog),
                                                 '--work-dir', str(self.tmp / 'dry')])
        with mock.patch.object(mirror, 'log', lambda *a: None):
            self.assertEqual(mirror.Mirror(args).run(), 0)
        self.assertEqual(catalog.read_text(encoding='utf-8'), before)
        self.assertFalse((self.tmp / 'dry' / 'out').exists())

    @unittest.skipUnless(shutil.which('node'), 'node not installed')
    def test_browser_parser(self):
        cat = mirror.merge_catalog(None, [mirror.catalog_entry(META, '千本桜.zip', 'FID1', 1234, charter='C')])
        js = ("import(process.argv[1]).then((m) => { let s = ''; process.stdin.on('data', (d) => s += d);"
              "process.stdin.on('end', () => process.stdout.write(JSON.stringify("
              "m.parseJsonCatalog(JSON.parse(s), { id: 'json-x', name: 'Mine' })))); });")
        res = subprocess.run(['node', '--input-type=module', '-e', js, (REPO / 'js' / 'catalog.js').as_uri()],
                             input=json.dumps(cat), capture_output=True, text=True, timeout=60)
        self.assertEqual(res.returncode, 0, res.stderr)
        r = json.loads(res.stdout)
        self.assertEqual(r['kind'], 'songs')
        (e,) = r['entries']
        self.assertEqual((e['uid'], e['title'], e['charter'], e['bpm']), ('json-x:FID1', '千本桜', 'C', 154))
        self.assertEqual(e['levels'], {'bsc': 3, 'ext': 6.53})
        self.assertTrue(e['direct'])
        self.assertEqual(e['downloadUrl'], 'https://drive.usercontent.google.com/download?id=FID1&export=download&confirm=t')
        self.assertEqual((e['folder'], e['size'], e['filename']), ('千本桜', 1234, '千本桜.zip'))


if __name__ == '__main__':
    unittest.main()
