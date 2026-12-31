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
<tr><td></td><td>一網打尽</td><td>96</td><td>145</td></tr></table>"""
PAGES = {wiki.INDEX_URL: INDEX, wiki.BASE + '?V4/new': V4, wiki.BASE + '?EX/old': EX}


def artists(*rows):
    return wiki.SongArtists(rows, enrich.key_of, lambda s: enrich.kana_to_romaji(s) if enrich.RE_KANA.search(s) else None,
                            enrich._edit_close)


class TestReading(unittest.TestCase):
    def test_only_the_song_lists_of_these_games(self):
        self.assertEqual(wiki.list_pages(INDEX), [('GuitarFreaksV4&DrumManiaV4', wiki.BASE + '?V4/new'),
                                                  ('GITADORA EXCHAIN', wiki.BASE + '?EX/old')])

    def test_tables_with_spans(self):
        self.assertEqual(wiki.parse_song_lists(V4), [('Vertigo', 'Sis Bond Chit'), ('SEPTEMBER', 'Earth,Wind & Fire'),
                                                     ('Two Parts', 'Same Band'), ('Two Parts II', 'Same Band')])
        self.assertEqual(wiki.parse_song_lists(EX), [('ヨルニカケル', 'YOASOBI'), ('一網打尽', '96')])

    def test_fetch_rows(self):
        waits = []
        rows = wiki.fetch_rows(lambda url, t: PAGES[url], waits.append, lambda m: None)
        self.assertIn(['Vertigo', 'Sis Bond Chit', ['GuitarFreaksV4&DrumManiaV4']], rows)
        self.assertEqual(waits, [wiki.DELAY] * 2)

    def test_an_unreadable_wiki_gives_nothing(self):
        def blocked(url, t):
            if url == wiki.INDEX_URL:
                return INDEX
            raise OSError('403')
        self.assertIsNone(wiki.fetch_rows(blocked, lambda s: None, lambda m: None))


class TestLookup(unittest.TestCase):
    def test_the_packs_own_game_decides(self):
        a = artists(['Escape', 'Chelsy', ['GITADORA Tri-Boost']], ['Escape', 'Hemenway', ['GuitarFreaksXG3&DrumManiaXG3']])
        self.assertEqual(a.lookup('escape', 'GITADORA Tri-Boost'), 'Chelsy')
        self.assertEqual(a.lookup('ESCAPE', 'DrumMania XG3'), 'Hemenway')
        self.assertIsNone(a.lookup('Escape', 'GITADORA'))       # two songs, neither from this game

    def test_spelling_variants_are_one_artist(self):
        a = artists(['Infinite', 'PARALLEL FLOATERS', ['A', 'B']], ['Infinite', 'PARARREL FLOATERS', ['C']])
        self.assertEqual(a.lookup('Infinite', 'drummania 7thMIX'), 'PARALLEL FLOATERS')
        a = artists(['X-ray', 'BEMANI Sound Team "あさき"', ['A']], ['X-ray', 'BEMANI Sound Team "96"', ['B']])
        self.assertIsNone(a.lookup('X-ray', 'GITADORA'))

    def test_romanized_and_edition_titles(self):
        a = artists(['ヨルニカケル', 'YOASOBI', ['G']], ['ANEMONE (GITADORA EDITION)', 'Yvya', ['G']], ['うそ', 'SID', ['G']])
        self.assertEqual(a.lookup('Yoru ni Kakeru', 'GITADORA'), 'YOASOBI')
        self.assertEqual(a.lookup('ANEMONE GITADORA EDITION-', 'GITADORA'), 'Yvya')
        self.assertIsNone(a.lookup('Uso', 'GITADORA'))          # too short to trust a reading
        self.assertIsNone(a.lookup('Something else', 'GITADORA'))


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

    def test_the_charts_own_artist_wins(self):
        _, out = self.run_it(quality={'meta': {'od:1': {'ar': 'From DTX'}}})
        self.assertEqual(out['od:1']['ar'], 'From DTX')

    def test_cache(self):
        def fail(url, t):
            raise AssertionError('no request expected')
        fresh = {'bemaniwiki': {'v': wiki.VERSION, 'ts': NOW - 86400, 'rows': [['Vertigo', 'Cached', ['V4']]]}}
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
