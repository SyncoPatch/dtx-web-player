#!/usr/bin/env python3
"""Unit tests for bemaniwiki.py and its use in enrich.py (no network)."""
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import bemaniwiki as wiki  # noqa: E402
import enrich  # noqa: E402

NOW = 1_800_000_000
INDEX = """<ul><li><a href="./?V4/new">GuitarFreaksV4＆DrumManiaV4/新曲リスト</a></li>
<li><a href="./?EX/old">GITADORA EXCHAIN/旧曲リスト</a></li>
<li><a href="./?EX/notes">GITADORA EXCHAIN/全曲ノーツ数リスト</a></li>
<li><a href="./?IIDX/new">beatmania IIDX 20 tricoro/新曲リスト</a></li></ul>"""
# 曲名 spans the license mark and the title; the second header row is covered by rowspans
V4 = """<table><tr><td rowspan="2" colspan="2">曲名</td><td rowspan="2">アーティスト</td><td rowspan="2">BPM</td><td colspan="2">ドラム</td></tr>
<tr><td>BS</td><td>AD</td></tr>
<tr><td colspan="6">新曲</td></tr>
<tr><td></td><td>Vertigo<a class="note_super" href="#n">*1</a></td><td>Sis Bond Chit</td><td>187</td><td>32</td><td>49</td></tr>
<tr><td>版</td><td>SEPTEMBER</td><td>Earth,Wind &amp; Fire（版権）</td><td>125</td><td>13</td><td>29</td></tr>
<tr><td></td><td>Two Parts</td><td rowspan="2">Same Band</td><td>100</td><td>1</td><td>2</td></tr>
<tr><td></td><td>Two Parts II</td><td>230</td><td>1</td><td>2</td></tr></table>"""
EX = """<table><tr><th>分類</th><th>曲名</th><th>アーティスト</th><th>BPM</th></tr>
<tr><td>版</td><td>ヨルニカケル</td><td>(YOASOBI)</td><td>130</td></tr>
<tr><td colspan="4">GuitarFreaks &amp; DrumMania V4 Яock×Rock</td></tr>
<tr><td></td><td>一網打尽</td><td>96</td><td>145</td></tr></table>"""
PAGES = {wiki.INDEX_URL: INDEX, wiki.BASE + '?V4/new': V4, wiki.BASE + '?EX/old': EX}


def artists(*rows):
    """rows: (title, artist, releases, listings=1)"""
    return wiki.SongArtists([(*r, 1)[:4] for r in rows], enrich.key_of, lambda s: enrich.kana_to_romaji(s) if enrich.RE_KANA.search(s) else None,
                            enrich._edit_close)


class TestReading(unittest.TestCase):
    def test_only_the_song_lists_of_these_games(self):
        self.assertEqual(wiki.list_pages(INDEX), [('GuitarFreaksV4&DrumManiaV4/新曲リスト', wiki.BASE + '?V4/new'),
                                                  ('GITADORA EXCHAIN/旧曲リスト', wiki.BASE + '?EX/old')])

    def test_release_key(self):
        for key, names in {'v4': ('DrumMania V4', 'GuitarFreaksV4＆DrumManiaV4', 'GuitarFreaks & DrumMania V4 Яock×Rock', 'GFV4&DMV4'),
                           'v': ('DrumMania V', 'GuitarFreaks & DrumMania V', 'GFV&DMV'),
                           'xg3': ('DrumMania XG3', 'GuitarFreaksXG3＆DrumManiaXG3'),
                           'dm10': ('drummania 10thMIX', 'GUITARFREAKS 11thMIX & drummania 10thMIX', 'GF11th&dm10th'),
                           'dm1': ('drummania', 'GF2nd&dm1st'), 'gf1': ('GUITARFREAKS 1st', 'GF1st'),
                           'eemall': ("ee' MALL 2nd avenue", "ee'MALL 2nd avenue"), 'gitadora': ('GITADORA',),
                           'triboostreevolve': ('GITADORA Tri-Boost Re:EVOLVE', 'GITADORA Tri-Boost Re：EVOLVE'),
                           '': ('GITADORA(アプリ)', 'CS GuitarFreaksV3＆DrumManiaV3', '隠し曲', 'GFDM Classic')}.items():
            for name in names:
                self.assertEqual(wiki.release_key(name), key, name)

    def test_tables_with_spans_and_releases(self):
        self.assertEqual(wiki.parse_song_lists(V4, 'GuitarFreaksV4&DrumManiaV4/新曲リスト'),
                         [('Vertigo', 'Sis Bond Chit', 'v4'), ('SEPTEMBER', 'Earth,Wind & Fire', 'v4'),
                          ('Two Parts', 'Same Band', 'v4'), ('Two Parts II', 'Same Band', 'v4')])
        # a list of older songs: the section row above a song names its release
        self.assertEqual(wiki.parse_song_lists(EX, 'GITADORA EXCHAIN/旧曲リスト'),
                         [('ヨルニカケル', 'YOASOBI', ''), ('一網打尽', '96', 'v4')])

    def test_heart_that_is_not_an_entity(self):
        self.assertEqual(wiki._text('meli&amp;heart;melo'), 'meli♥melo')
        self.assertEqual(wiki._text('meli&heart;melo'), 'meli♥melo')

    def test_fetch_rows(self):
        waits = []
        rows = wiki.fetch_rows(lambda url, t: PAGES[url], waits.append, lambda m: None)
        self.assertIn(['Vertigo', 'Sis Bond Chit', ['v4'], 1], rows)
        self.assertEqual(waits, [wiki.DELAY] * 2)

    def test_an_unreadable_wiki_gives_nothing(self):
        def blocked(url, t):
            if url == wiki.INDEX_URL:
                return INDEX
            raise OSError('403')
        self.assertIsNone(wiki.fetch_rows(blocked, lambda s: None, lambda m: None))


class TestMatching(unittest.TestCase):
    def one(self, a, title, pack):
        return a.fill(pack, [title]).get(title)

    def test_the_packs_own_release_decides(self):
        a = artists(['Escape', 'Chelsy', ['triboost']], ['Escape', 'Hemenway', ['xg3']])
        self.assertEqual(self.one(a, 'escape', 'GITADORA Tri-Boost'), 'Chelsy')
        self.assertEqual(self.one(a, 'ESCAPE', 'DrumMania XG3'), 'Hemenway')
        self.assertIsNone(self.one(a, 'Escape', 'GITADORA'))        # two songs, neither from this release

    def test_spellings_of_one_artist(self):
        a = artists(['Infinite', 'PARALLEL FLOATERS', ['dm7'], 3], ['Infinite', 'PARARREL FLOATERS', ['dm7']])
        self.assertEqual(self.one(a, 'Infinite', 'drummania 7thMIX'), 'PARALLEL FLOATERS')
        a = artists(['Kotoba', 'SPITZ', ['v4'], 1], ['Kotoba', 'スピッツ', ['v4'], 16])
        self.assertEqual(self.one(a, 'Kotoba', 'DrumMania V4'), 'スピッツ')
        self.assertIsNone(self.one(a, 'Kotoba', 'DrumMania V5'))
        a = artists(['Kotoba', 'School', ['v4'], 5], ['Kotoba', 'good-cool', ['v4'], 9])
        self.assertIsNone(self.one(a, 'Kotoba', 'DrumMania V4'))     # no clear favourite
        a = artists(['X-ray', 'BEMANI Sound Team "あさき"', ['v']], ['X-ray', 'BEMANI Sound Team "96"', ['v2']])
        self.assertIsNone(self.one(a, 'X-ray', 'GITADORA'))

    def test_romanized_and_edition_titles(self):
        a = artists(['ヨルニカケル', 'YOASOBI', ['v']], ['ANEMONE (GITADORA EDITION)', 'Yvya', ['v']], ['うそ', 'SID', ['v']])
        self.assertEqual(self.one(a, 'Yoru ni Kakeru', 'GITADORA'), 'YOASOBI')
        self.assertEqual(self.one(a, 'ANEMONE GITADORA EDITION-', 'GITADORA'), 'Yvya')
        self.assertEqual(self.one(a, 'Uso', 'DrumMania V'), 'SID')
        self.assertIsNone(self.one(a, 'Uso', 'GITADORA'))           # too short to trust outside its release
        self.assertIsNone(self.one(a, 'Something else', 'DrumMania V'))

    def test_near_spelling_only_within_the_release(self):
        a = artists(['ミケネコロックンロール', 'A', ['gitadora']], ['アオイツキ', 'B', ['gitadora']])
        self.assertEqual(self.one(a, "Mikeneko Rock n roll", 'GITADORA'), 'A')
        self.assertIsNone(self.one(a, "Mikeneko Rock n roll", 'GITADORA Matixx'))

    def test_near_spelling_needs_one_clear_winner(self):
        a = artists(['Moonlight Dance 1', 'A', ['v']], ['Moonlight Dance 2', 'B', ['v']])
        self.assertIsNone(self.one(a, 'Moonlight Dancer', 'DrumMania V'))
        # the pack's exact match is taken first, which leaves one
        self.assertEqual(a.fill('DrumMania V', ['Moonlight Dancer', 'Moonlight Dance 1']),
                         {'Moonlight Dance 1': 'A', 'Moonlight Dancer': 'B'})


class TestLeftOvers(unittest.TestCase):
    """Songs of a release that neither a name nor a near spelling matched."""
    def pack(self, rows, titles, readings=None):
        a = artists(*[(t, t, ['v6']) for t in rows])
        a.readings = readings
        return a.fill('DrumMania V6', titles)

    def test_consonants(self):
        for english, kana in (('Blue Bird', 'ブルーバード'), ('Helicopter', 'ヘリコプター'), ('Skydiver', 'スカイダイバー'),
                              ('Black Hole', 'ブラックホール'), ('Swimmers', 'スイマーズ')):
            self.assertEqual(wiki.consonants(enrich.key_of(english)), wiki.consonants(enrich.kana_to_romaji(kana)), english)
        self.assertEqual(wiki.consonants('angelmagic', True), wiki.consonants(enrich.kana_to_romaji('エンジェルマジック')))

    def test_english_titles_in_katakana(self):
        rows = ['ブルーバード', 'エンジェルマジック', 'アイドル', 'グッバイせんげん', 'Light', 'ルックス']
        self.assertEqual(self.pack(rows, ['Blue Bird', 'Angel Magic', 'IDOL', 'Goodbye Sengen']),
                         {'Blue Bird': 'ブルーバード', 'Angel Magic': 'エンジェルマジック', 'IDOL': 'アイドル', 'Goodbye Sengen': 'グッバイせんげん'})

    def test_no_match_when_the_song_is_not_there(self):
        self.assertEqual(self.pack(['ヘリコプター', 'アステリア', 'Light'], ['Blue Bird', 'Mizutori', 'FIRE']), {})

    def test_two_titles_for_one_song(self):
        self.assertEqual(self.pack(['ブルーバード'], ['Blue Bird', 'Blue Beard']), {})       # sound the same
        self.assertEqual(self.pack(['ブルーバード'], ['Blue Bird', 'Blue Bird 2']), {'Blue Bird': 'ブルーバード'})

    def test_shortened_titles(self):
        self.assertEqual(self.pack(['まなつのこいは ちゅらちゅらLove☆', 'くさり ～KUSARIGAMA～', 'Light'], ['Manatsu no Koi', 'Kusarigama']),
                         {'Manatsu no Koi': 'まなつのこいは ちゅらちゅらLove☆', 'Kusarigama': 'くさり ～KUSARIGAMA～'})

    def test_titles_checked_by_hand(self):
        a = artists(['紅蓮華', 'LiSA', ['nexage']], ['運命', '池田山葵', ['nexage']], ['紅蓮華', 'Other', ['v6']])
        self.assertEqual(a.fill('GITADORA NEX+AGE', ['Gurenge', 'SADAME']), {'Gurenge': 'LiSA', 'SADAME': '池田山葵'})
        self.assertEqual(a.fill('DrumMania V6', ['Gurenge']), {})        # another release's song
        self.assertEqual(artists(['Light', 'A', ['nexage']]).fill('GITADORA NEX+AGE', ['Gurenge']), {})
        a = artists(['SA-DA-ME', 'good-cool', ['dm9'], 9], ['SA-DA-ME', 'School', ['dm9'], 5])
        self.assertEqual(a.fill('drummania 9thMIX', ['SA-DA-ME']), {'SA-DA-ME': 'good-cool feat. すわひでお'})
        self.assertEqual(a.fill('DrumMania XG2', ['Okuru Kotoba']), {'Okuru Kotoba': 'FLOW'})
        self.assertEqual(a.fill('DrumMania V', ['Okuru Kotoba']), {})
        for release in (*wiki.SAME_SONG, *wiki.KNOWN_ARTIST):
            self.assertRegex(release, r'^(dm\d+|v\d?|xg\d?|eemall)$|^(' + '|'.join(wiki._GITADORA) + ')$')

    def test_a_song_listed_twice_is_one_song(self):
        self.assertEqual(self.pack(['ブルーバード', 'ブルーバード (CLASSIC)'], ['Blue Bird'])['Blue Bird'], 'ブルーバード')

    def test_other_readings(self):
        readings = enrich.Readings({'jp': {'雷': 'らい', '君': 'くん'}, 'py': {'美': 'mei', '丽': 'li'}})
        self.assertEqual(self.pack(['雷君', '美丽'], ['Raikun', 'Mei Li'], readings.others), {'Raikun': '雷君', 'Mei Li': '美丽'})
        self.assertEqual(readings.others('ブルーバード'), [])


class TestEnrich(unittest.TestCase):
    def run_it(self, cache=None, get=None, refresh=True, quality=None):
        songs = [{'uid': 'od:1', 'title': 'Vertigo', 'pack': 'DrumMania V4', 'packKind': 'game', 'sourceId': 'approved-official-od'},
                 {'uid': 'od:2', 'title': 'Vertigo', 'pack': 'beatmania IIDX', 'packKind': 'game', 'sourceId': 'mega'},
                 {'uid': 'od:3', 'title': 'Vertigo', 'artist': 'Listed', 'pack': 'DrumMania V4', 'packKind': 'game', 'sourceId': 'x'}]
        en = enrich.Enricher(use_libs=False, cache=cache, sleep=lambda s: None, now=lambda: NOW, log=lambda m: None,
                             fetch_wiki=get or (lambda url, t: PAGES[url]))
        return en, en.run({'songs': songs}, refresh_wiki=refresh, quality=quality)['songs']

    def test_fills_official_songs_only(self):
        en, out = self.run_it()
        self.assertEqual(out['od:1']['ar'], 'Sis Bond Chit')
        self.assertNotIn('ar', out.get('od:2', {}))
        self.assertNotIn('ar', out.get('od:3', {}))
        self.assertEqual(en.cache['bemaniwiki']['ts'], NOW)

    def test_no_same_title_guess_for_a_song_the_wiki_cannot_settle(self):
        rows = [['Sadame', 'Yamaaoi', ['nexage'], 1], ['SA-DA-ME', 'good-cool', ['v'], 9], ['SA-DA-ME', 'School', ['v'], 5]]
        a = wiki.SongArtists(rows, enrich.key_of, lambda s: None, enrich._edit_close)
        songs = [{'uid': str(i), 'title': t, 'pack': p, 'packKind': 'game', 'sourceId': 'approved-official-od'}
                 for i, (t, p) in enumerate((('Sadame', 'GITADORA NEX+AGE'), ('SA-DA-ME', 'DrumMania V')))]
        songs, recs = enrich.apply_wiki_artists(songs, a)
        self.assertEqual(recs, {'0': {'ar': 'Yamaaoi'}})
        self.assertNotIn('ar', enrich.backfill(songs).get('1', {}))

    def test_the_charts_own_artist_wins(self):
        _, out = self.run_it(quality={'meta': {'od:1': {'ar': 'From DTX'}}})
        self.assertEqual(out['od:1']['ar'], 'From DTX')

    def test_cache(self):
        def fail(url, t):
            raise AssertionError('no request expected')
        fresh = {'bemaniwiki': {'v': wiki.VERSION, 'ts': NOW - 86400, 'rows': [['Vertigo', 'Cached', ['v4'], 1]]}}
        self.assertEqual(self.run_it(fresh, fail)[1]['od:1']['ar'], 'Cached')
        old = {'bemaniwiki': {**fresh['bemaniwiki'], 'ts': NOW - wiki.REFRESH_S}}
        self.assertEqual(self.run_it(old, fail, refresh=False)[1]['od:1']['ar'], 'Cached')
        self.assertEqual(self.run_it(old)[1]['od:1']['ar'], 'Sis Bond Chit')

        def down(url, t):
            raise OSError('down')
        en, out = self.run_it(old, down)
        self.assertEqual((out['od:1']['ar'], en.cache['bemaniwiki']), ('Cached', old['bemaniwiki']))


if __name__ == '__main__':
    unittest.main()
