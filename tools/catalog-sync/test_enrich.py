#!/usr/bin/env python3
"""Unit tests for enrich.py (no network).
Run: python3 -m unittest discover -s tools/catalog-sync -p 'test_*.py' -v"""
import contextlib
import io
import json
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace

HERE = Path(__file__).resolve().parent
REPO = HERE.parent.parent
sys.path.insert(0, str(HERE))
import enrich  # noqa: E402

CJK = json.load(open(REPO / 'js/data/cjk-readings.json', encoding='utf-8'))
ALIASES = json.load(open(REPO / 'js/data/aliases.json', encoding='utf-8'))
NOW = 1_800_000_000


def song(uid, title, artist='', genre='', **kw):
    return {'uid': uid, 'id': uid, 'title': title, 'artist': artist, 'genre': genre, **kw}


class FakeHTTP:
    """fetch(url, timeout) stand-in: routes by substring, records every call."""

    def __init__(self, routes=None, error=None):
        self.routes = routes or {}
        self.error = error
        self.urls = []

    def __call__(self, url, timeout):
        self.urls.append(url)
        if self.error:
            raise self.error
        for needle, data in self.routes.items():
            if needle in url:
                return data
        return {'artists': [], 'results': []}


def enricher(**kw):
    kw.setdefault('cjk', CJK)
    kw.setdefault('use_libs', False)
    kw.setdefault('sleep', lambda s: None)
    kw.setdefault('now', lambda: NOW)
    kw.setdefault('log', lambda m: None)
    return enrich.Enricher(**kw)


def itunes(track, artist, album='', genre='J-Pop'):
    return {'wrapperType': 'track', 'kind': 'song', 'trackName': track, 'artistName': artist,
            'collectionName': album, 'primaryGenreName': genre}


# ---------------------------------------------------------------------------

class TestFold(unittest.TestCase):
    def test_fold_text(self):
        self.assertEqual(enrich.fold_text('  Ｈｅｌｌｏ,  Wörld!! '), 'hello world')
        self.assertEqual(enrich.fold_text('カタカナ'), 'かたかな')
        self.assertEqual(enrich.fold_text('陳奕迅', CJK['t2s']), '陈奕迅')
        self.assertEqual(enrich.key_of("Don't Stop"), 'dontstop')
        self.assertEqual(enrich.key_of('Official髭男dism'), 'official髭男dism')

    def test_eligible_title(self):
        self.assertFalse(enrich.eligible_title('run'))
        self.assertTrue(enrich.eligible_title('lemon'))
        self.assertTrue(enrich.eligible_title('紅蓮'))
        self.assertFalse(enrich.eligible_title('桜'))


class TestBackfill(unittest.TestCase):
    def test_unique_title_backfills_artist_and_genre(self):
        songs = [song('a:1', 'Hikaru Nara', 'Goose house', 'Anime'),
                 song('b:1', 'Hikaru Nara', 'Goose house', 'Anime'),
                 song('c:1', 'Hikaru nara!')]
        self.assertEqual(enrich.backfill(songs, CJK['t2s']), {'c:1': {'ar': 'Goose house', 'gn': 'Anime'}})

    def test_short_ambiguous_title_is_not_backfilled(self):
        songs = [song('a:1', 'Run', 'BTS', 'K-Pop'), song('b:1', 'Run')]
        self.assertEqual(enrich.backfill(songs), {})

    def test_split_artists_are_not_backfilled(self):
        songs = [song('a:1', 'Lemon', 'Kenshi Yonezu'), song('b:1', 'Lemon', 'N.E.R.D'), song('c:1', 'Lemon')]
        self.assertEqual(enrich.backfill(songs), {})

    def test_game_entry_only_takes_a_title_match_from_game_entries(self):
        u2 = song('rb:1', 'Vertigo', 'U2', 'RB4', sourceId='rb-fnf')
        game = song('approved:1', 'Vertigo', sourceId='approved')
        other = song('bon:1', 'Vertigo', sourceId='bon')
        self.assertEqual(enrich.backfill([u2, game, other]), {'bon:1': {'ar': 'U2', 'gn': 'RB4'}})
        ave = song('approved:2', 'Vertigo', 'Ave Mujica', 'Anime', sourceId='approved')
        self.assertEqual(enrich.backfill([game, ave]), {'approved:1': {'ar': 'Ave Mujica', 'gn': 'Anime'}})
        # two different songs with this title: no guess (DrumMania V4's Vertigo is not Ave Mujica's)
        self.assertEqual(enrich.backfill([u2, game, ave]), {})
        # its own artist still finds a genre anywhere
        own = song('approved:3', 'Vertigo', 'U2', sourceId='approved')
        self.assertEqual(enrich.backfill([u2, own]), {'approved:3': {'gn': 'RB4'}})

    def test_unreadable_dtx_header_is_ignored(self):
        songs, recs = enrich.apply_quality_meta([song('a:1', 'X')], {'meta': {'a:1': {'ar': '\ufffd\u070c', 'gn': 'Ro\ufffd'}}})
        self.assertEqual((songs[0]['artist'], recs), ('', {}))

    def test_dominant_artist_at_75_percent(self):
        songs = [song(f'a:{i}', 'Lemon', 'Kenshi Yonezu') for i in range(3)]
        songs += [song('b:1', 'Lemon', 'N.E.R.D'), song('c:1', 'Lemon')]
        self.assertEqual(enrich.backfill(songs)['c:1'], {'ar': 'Kenshi Yonezu'})

    def test_cjk_and_traditional_titles_match(self):
        songs = [song('a:1', '紅蓮華', 'LiSA', 'アニメ'), song('b:1', '红莲华')]
        self.assertEqual(enrich.backfill(songs, CJK['t2s'])['b:1'], {'ar': 'LiSA', 'gn': 'アニメ'})

    def test_pack_labels_are_replaced_by_real_genre(self):
        songs = [song('a:1', 'Gurenge', 'LiSA', 'Anime'),
                 song('b:1', 'Gurenge', 'LiSA', 'GITADORA FUZZ-UP'),
                 song('c:1', 'Gurenge', 'LiSA', 'drummania'),
                 song('d:1', 'Gurenge', 'LiSA', 'Rock Band / C3'),
                 song('e:1', 'Gurenge', 'LiSA', 'Orca', charter='Orca')]
        out = enrich.backfill(songs)
        self.assertNotIn('a:1', out)
        for uid in ('b:1', 'c:1', 'd:1', 'e:1'):
            self.assertEqual(out[uid], {'gn': 'Anime'}, uid)

    def test_genre_needs_matching_artist(self):
        songs = [song('a:1', 'Hikaru Nara', 'Goose house', 'Anime'), song('b:1', 'Hikaru Nara', 'Cover Band', '')]
        self.assertEqual(enrich.backfill(songs), {})

    def test_generic_genre_is_only_a_fallback(self):
        songs = [song('a:1', 'Some Song', 'Band', 'GITADORA'), song('b:1', 'Some Song', 'Band', '')]
        self.assertEqual(enrich.backfill(songs), {'b:1': {'gn': 'GITADORA'}})
        songs.append(song('c:1', 'Some Song', 'Band', 'Rock'))
        self.assertEqual(enrich.backfill(songs)['b:1'], {'gn': 'Rock'})

    def test_is_real_genre(self):
        for g in ('J-Pop', 'Rock', 'Anime', 'ボカロ', 'K-Pop'):
            self.assertTrue(enrich.is_real_genre(g), g)
        for g in ('', 'drummania', 'gitadora', 'One Drive Pack', 'rock band', 'GITADORA GALAXY WAVE',
                  'Origami Angel - Somewhere City', 'DTX Pack Vol.3'):
            self.assertFalse(enrich.is_real_genre(g), g)


class TestReadings(unittest.TestCase):
    def setUp(self):
        self.r = enrich.Readings(CJK)

    def test_kana_to_romaji(self):
        k = enrich.kana_to_romaji
        self.assertEqual(k('かいじゅう'), 'kaijuu')
        self.assertEqual(k('テーゼ'), 'teeze')
        self.assertEqual(k('マッチ'), 'matchi')
        self.assertEqual(k('きゃりーぱみゅぱみゅ'), 'kyariipamyupamyu')
        self.assertEqual(k('ディズニー'), 'dizunii')

    def test_romaji_fallback_kana_and_kanji(self):
        self.assertEqual(self.r.romaji('怪獣の花唄'), ['kaijuu', 'no', 'kabai'])
        # Like js/search.js japaneseWords(): one word per kana / kanji run.
        self.assertEqual(self.r.romaji('残酷な天使のテーゼ'), ['zankoku', 'na', 'tenshi', 'noteeze'])
        self.assertEqual(self.r.romaji('マリーゴールド'), ['mariigoorudo'])
        self.assertEqual(self.r.romaji('Official髭男dism')[0], 'official')

    def test_pinyin_and_jyutping_from_tables(self):
        self.assertEqual(self.r.pinyin('周杰倫'), ['zhou', 'jie', 'lun'])
        self.assertEqual(self.r.pinyin('陳奕迅'), ['chen', 'yi', 'xun'])
        self.assertEqual(self.r.jyutping('陳奕迅'), ['can', 'jik', 'seon'])
        self.assertEqual(self.r.pinyin('怪獣の花唄'), ['guai', 'shou', 'hua', 'bei'])
        self.assertEqual(self.r.jyutping('千本桜'), ['cin', 'bun', 'jing'])
        self.assertEqual(self.r.pinyin('绿'), ['lv'])
        self.assertEqual(self.r.pinyin('ABC かな'), [])

    def test_iteration_mark_repeats_reading(self):
        self.assertEqual(self.r.pinyin('時々'), ['shi', 'shi'])

    def test_optional_libraries_are_used_when_present(self):
        kakasi = SimpleNamespace(convert=lambda t: [{'orig': '怪獣', 'hepburn': 'kaijuu'}, {'orig': 'の', 'hepburn': 'no'},
                                                    {'orig': '花唄', 'hepburn': 'hanauta'}, {'orig': '。', 'hepburn': '.'}])
        pinyin = lambda run: {'重慶': ['chong', 'qing']}.get(run, ['x'] * len(run))  # noqa: E731
        r = enrich.Readings(CJK, {'kakasi': kakasi, 'pinyin': pinyin})
        self.assertEqual(r.romaji('怪獣の花唄。'), ['kaijuu', 'no', 'hanauta'])
        self.assertEqual(r.pinyin('重慶の'), ['chong', 'qing'])
        self.assertEqual(r.jyutping('重慶'), ['cung', 'hing'])

    def test_fugashi_tagger_readings(self):
        node = lambda surf, kana: SimpleNamespace(surface=surf, feature=SimpleNamespace(kana=kana))  # noqa: E731
        tagger = lambda text: [node('紅蓮', 'グレン'), node('華', 'ゲ'), node('!', None)]  # noqa: E731
        self.assertEqual(enrich.Readings(CJK, {'tagger': tagger}).romaji('紅蓮華!'), ['guren', 'ge'])

    def test_entries_get_readings(self):
        songs = [song('a:1', '怪獣の花唄', 'Vaundy'), song('a:2', '晴天', '周杰倫'), song('a:3', 'Plain', 'Band')]
        idx = enricher(aliases={}).run({'songs': songs})
        s1 = idx['songs']['a:1']
        self.assertEqual(s1['rm'], ['kaijuu', 'no', 'kabai'])
        self.assertEqual(s1['py'], ['guai', 'shou', 'hua', 'bei'])
        self.assertEqual(s1['jy'], ['gwaai', 'sau', 'faa', 'baai'])
        self.assertNotIn('rm', idx['songs']['a:2'])       # Chinese title, no Japanese hint
        self.assertEqual(idx['artists']['周杰倫'], {'py': ['zhou', 'jie', 'lun'], 'jy': ['zau', 'git', 'leon']})
        self.assertNotIn('a:3', idx['songs'])              # nothing useful -> omitted
        self.assertNotIn('band', idx['artists'])

    def test_japanese_hint_adds_kanji_romaji(self):
        idx = enricher(aliases={}).run({'songs': [song('a:1', '千本桜', 'Band', 'VOCALOID')]})
        self.assertEqual(idx['songs']['a:1']['rm'], ['senhonou'])   # per-kanji readings, no rendaku
        idx = enricher(aliases={}).run({'songs': [song('a:1', '千本桜', 'Band', 'Rock')]})
        self.assertNotIn('rm', idx['songs']['a:1'])


class TestAliasesAndHarvest(unittest.TestCase):
    def test_curated_aliases_and_catalog_metadata(self):
        songs = [song('a:1', 'Pretender', 'Official髭男dism'),
                 song('j:1', '紅蓮華', 'LiSA', sourceId='jumprocks', folder='Gurenge'),
                 song('a:2', 'マリーゴールド', 'あいみょん', comment='TVアニメ「呪術廻戦」OP / 『Anime』')]
        idx = enricher(aliases=ALIASES).run({'songs': songs})
        self.assertIn('Higedan', idx['artists']['official髭男dism']['al'])
        self.assertIn('Gurenge', idx['songs']['j:1']['al'])
        self.assertEqual(idx['songs']['a:2']['al'][:2], ['呪術廻戦', 'Anime'])
        # No alias repeats the visible name.
        self.assertNotIn('Official髭男dism', idx['artists']['official髭男dism']['al'])


class TestMusicBrainz(unittest.TestCase):
    DATA = {'artists': [
        {'name': 'Other Yonezu', 'score': 100, 'sort-name': 'Yonezu, Other'},
        {'name': '米津玄師', 'score': 98, 'sort-name': 'Yonezu, Kenshi', 'aliases': [
            {'name': 'Kenshi Yonezu', 'locale': 'en', 'sort-name': 'Yonezu, Kenshi', 'primary': True},
            {'name': 'ハチ', 'locale': None, 'type': 'Search hint'},
            {'name': '米津玄师', 'locale': 'zh_Hans', 'sort-name': '米津玄师'},
            {'name': 'Hachi', 'locale': 'ja', 'sort-name': 'Hachi'},
        ]},
    ]}

    def test_parse_aliases(self):
        al = enrich.parse_musicbrainz(self.DATA, '米津玄師')
        self.assertEqual(al, ['Yonezu, Kenshi', 'Kenshi Yonezu', '米津玄师', 'Hachi'])

    def test_low_score_or_wrong_name_is_a_miss(self):
        low = {'artists': [dict(self.DATA['artists'][1], score=60)]}
        self.assertIsNone(enrich.parse_musicbrainz(low, '米津玄師'))
        self.assertIsNone(enrich.parse_musicbrainz(self.DATA, 'Someone Else'))
        self.assertIsNone(enrich.parse_musicbrainz({}, 'x'))

    def test_matches_by_alias(self):
        self.assertIn('Kenshi Yonezu', enrich.parse_musicbrainz(self.DATA, 'Yonezu Kenshi'))


class TestITunes(unittest.TestCase):
    def test_album_suffix_stripping(self):
        self.assertEqual(enrich.strip_album('strobo - EP'), 'strobo')
        self.assertEqual(enrich.strip_album('怪獣の花唄 - Single'), '怪獣の花唄')
        self.assertEqual(enrich.strip_album('Re: - single'), 'Re:')
        self.assertEqual(enrich.strip_album('A - Side'), 'A - Side')

    def test_known_artist(self):
        res = [itunes('Lemon', 'Some Cover Band', 'Covers'),
               itunes('Lemon', '米津玄師', 'Lemon - Single'),
               itunes('Lemon (Live)', '米津玄師', 'STRAY SHEEP')]
        rec = enrich.parse_itunes(res, 'Lemon', '米津玄師')
        self.assertNotIn('ar', rec)
        self.assertNotIn('ab', rec)            # "Lemon - Single" -> just the title again
        self.assertEqual(rec['gn'], 'J-Pop')
        self.assertEqual(rec['al'], ['Lemon (Live)'])

    def test_album_from_single_and_localized_names(self):
        res = [itunes('Kaiju no Hanauta', 'Vaundy', 'strobo - EP', 'Pop')]
        rec = enrich.parse_itunes(res, '怪獣の花唄', 'Vaundy')
        self.assertIsNone(rec)                 # localized title does not match: never accept blind
        res.append(itunes('怪獣の花唄', 'Vaundy', 'strobo - EP', 'J-Pop'))
        rec = enrich.parse_itunes(res, '怪獣の花唄', 'Vaundy')
        self.assertEqual((rec['ab'], rec['gn']), ('strobo', 'J-Pop'))

    def test_title_guard_rejects_wrong_track(self):
        res = [itunes('Hikaru Nara (Remix)', 'Goose house'), itunes('Totally Different', 'Somebody')]
        self.assertIsNone(enrich.parse_itunes([res[1]], 'Hikaru Nara'))
        rec = enrich.parse_itunes(res, 'Hikaru Nara')
        self.assertEqual(rec['ar'], 'Goose house')

    def test_short_title_never_guesses_artist(self):
        self.assertIsNone(enrich.parse_itunes([itunes('Run', 'BTS')], 'Run'))
        self.assertIsNotNone(enrich.parse_itunes([itunes('Run', 'BTS')], 'Run', 'BTS'))

    def test_ambiguous_artists_are_rejected(self):
        res = [itunes('Lemon', '米津玄師'), itunes('Lemon', 'N.E.R.D'), itunes('Lemon', 'U2')]
        self.assertIsNone(enrich.parse_itunes(res, 'Lemon'))

    def test_artist_mismatch_rejected(self):
        self.assertIsNone(enrich.parse_itunes([itunes('Gurenge', 'Cover Girl')], 'Gurenge', 'LiSA'))
        rec = enrich.parse_itunes([itunes('Gurenge', 'LiSA')], 'Gurenge', 'リサ', known_artists={'lisa'})
        self.assertEqual(rec['aal'], ['LiSA'])

    def test_title_matches(self):
        tm = enrich.title_matches
        self.assertTrue(tm('Hikaru Nara!', 'hikaru nara'))
        self.assertTrue(tm('Lemon', 'Lemon (TV Size)'))
        self.assertTrue(tm('The Bird of a Feather Song', 'Bird of a Feather Song'))
        self.assertFalse(tm('Run', 'Run Away'))
        self.assertFalse(tm('Hikaru Nara', 'Hikaru'))


class TestCleanAndVariants(unittest.TestCase):
    def test_clean_title(self):
        cases = [
            ('Idol (Full Version)', 'Idol'), ('01 Gurenge', 'Gurenge'), ('3. Song Name', 'Song Name'),
            ('12) Track', 'Track'), ('Hikaru Nara (TV Size)', 'Hikaru Nara'), ('Song (Full Ver.)', 'Song'),
            ('Song (Short Ver.)', 'Song'), ('Song (Game Size)', 'Song'), ('Song (Original)', 'Song'),
            ('Song (DTXMania)', 'Song'), ('Song (Drum Chart)', 'Song'), ('Song [EXT]', 'Song'), ('Song [MAS] [BSC]', 'Song'),
            ('紅蓮華【Full】', '紅蓮華'), ('曲【DTXMania】', '曲'), ('Song ~Full Ver.~', 'Song'),
            ('残酷な天使のテーゼ ～TVサイズ～', '残酷な天使のテーゼ'), ('曲〜フル〜', '曲'),
            ('Song - Full Version', 'Song'), ('Song – TV Size', 'Song'), ('Song Full Ver.', 'Song'),
            ('99 Luftballons', '99 Luftballons'), ('Full Moon', 'Full Moon'),
            ('Song (Remastered 2011)', 'Song (Remastered 2011)'), ('(Full Version)', '(Full Version)'), (None, ''),
        ]
        for raw, want in cases:
            self.assertEqual(enrich.clean_title(raw), want, raw)

    def test_clean_artist(self):
        for raw, want in [('Ado feat. Hatsune Miku', 'Ado'), ('LiSA ft. Uru', 'LiSA'), ('Mark Ronson featuring Bruno Mars', 'Mark Ronson'),
                          ('YOASOBI with Someone', 'YOASOBI'), ('Band (feat. Guest)', 'Band'),
                          ('放課後ティータイム (CV. 豊崎愛生)', '放課後ティータイム'), ('結束バンド（cv. 青山吉能）', '結束バンド'),
                          ('feat. Someone', 'feat. Someone'), ('Within Temptation', 'Within Temptation')]:
            self.assertEqual(enrich.clean_artist(raw), want, raw)

    def test_js_cleaners_agree(self):
        node = shutil.which('node')
        if not node:
            self.skipTest('node not installed')
        titles = ['Idol (Full Version)', '01 Gurenge', 'Song [EXT]', '残酷な天使のテーゼ ～TVサイズ～', 'Song - Full Version',
                  '99 Luftballons', '紅蓮華【Full】', 'Song (TV Ver.)']
        artists = ['Ado feat. Hatsune Miku', '結束バンド（cv. 青山吉能）', 'YOASOBI with Someone', 'Within Temptation']
        script = ("import('./js/catalog.js').then(m => { const d = JSON.parse(process.argv[1]); console.log(JSON.stringify("
                  "[d.t.map(m.cleanItunesTitle), d.a.map(m.cleanItunesArtist)])); })")
        out = subprocess.run([node, '--input-type=module', '-e', script, json.dumps({'t': titles, 'a': artists})],
                             cwd=REPO, capture_output=True, text=True, check=True).stdout
        self.assertEqual(json.loads(out), [[enrich.clean_title(t) for t in titles], [enrich.clean_artist(a) for a in artists]])

    def test_fuzzy_matching(self):
        self.assertTrue(enrich.title_matches('Bohemian Rhapsody', 'Bohemian Rapsody'))
        self.assertFalse(enrich.title_matches('Bohemian Rhapsody', 'Bohemian Melody'))
        self.assertFalse(enrich.title_matches('Cars', 'Cats'))
        self.assertTrue(enrich.title_matches('Idol (Full Version)', 'Idol'))
        self.assertTrue(enrich.title_matches('01 Idol', 'Idol'))
        self.assertTrue(enrich.artist_matches('Nirvana', 'Nirvanna'))
        self.assertTrue(enrich.artist_matches('Ado feat. Someone', 'Ado'))
        self.assertFalse(enrich.artist_matches('LiSA', 'Lisp'))
        self.assertEqual(enrich.damerau('abcd', 'abdc'), 1)
        self.assertEqual(enrich.damerau('kitten', 'sitting'), 3)

    def test_variant_guard(self):
        def t(name, album=''):
            return {**itunes(name, 'LiSA', album), 'previewUrl': f'https://audio.itunes.apple.com/{len(album)}{name}.m4a'}
        junk = [t('Gurenge (Karaoke Version)'), t('Gurenge', 'Anime Piano Covers'), t('Gurenge', 'オルゴール作品集'),
                t('Gurenge (Cover)'), t('Gurenge (Instrumental)'), t('Gurenge (Music Box)'), t('Gurenge (Sped Up)')]
        self.assertIsNone(enrich.parse_itunes(junk, 'Gurenge', 'LiSA'))
        hit = enrich.parse_itunes(junk, 'Gurenge (Instrumental)', 'LiSA')
        self.assertEqual(hit['pv'], junk[4]['previewUrl'])
        self.assertEqual(enrich.parse_itunes(junk, 'Gurenge', 'LiSA', song_context='piano arrange')['pv'],
                         junk[1]['previewUrl'])
        # a cover chart without an artist never guesses the original artist
        orig = [itunes('Gurenge', 'LiSA')] * 3
        self.assertEqual(enrich.parse_itunes(orig, 'Gurenge')['ar'], 'LiSA')
        self.assertIsNone(enrich.parse_itunes(orig, 'Gurenge', song_context='ドラム叩いてみた カバー'))
        self.assertIsNone(enrich.parse_itunes(orig, 'Gurenge (Cover)'))

    def test_studio_before_live(self):
        pv = lambda n: f'https://audio.itunes.apple.com/{n}.m4a'  # noqa: E731
        live = {**itunes('Numb (Live)', 'Linkin Park', 'Road to Revolution', 'Rock'), 'previewUrl': pv('live')}
        remix = {**itunes('Numb', 'Linkin Park', 'Reanimation (Remix)', 'Rock'), 'previewUrl': pv('remix')}
        studio = {**itunes('Numb', 'Linkin Park', 'Meteora', 'Rock'), 'previewUrl': pv('studio')}
        hit = enrich.parse_itunes([live, remix, studio], 'Numb', 'Linkin Park')
        self.assertEqual((hit['pv'], hit['ab']), (pv('studio'), 'Meteora'))
        self.assertEqual(enrich.parse_itunes([live], 'Numb', 'Linkin Park')['pv'], pv('live'))
        self.assertEqual(enrich.parse_itunes([studio, live], 'Numb (Live)', 'Linkin Park')['pv'], pv('live'))

    def test_lookup_uses_clean_terms(self):
        http = FakeHTTP()
        enricher(aliases={}, fetch=http).run({'songs': [song('a:1', '01 Idol (Full Version)', 'YOASOBI feat. X', 'J-Pop')]},
                                             max_lookups=4)
        it = [u for u in http.urls if 'itunes' in u]
        self.assertTrue(it)
        self.assertIn('term=YOASOBI+Idol&', it[0])
        self.assertIn('limit=10', it[0])

    def test_pre_v2_dirty_misses_are_retried(self):
        dirty = song('a:1', 'Idol (Full Version)', 'YOASOBI', 'J-Pop')
        clean = song('a:2', 'Gurenge', 'LiSA', 'J-Pop')
        en0 = enricher()
        tk = lambda s: enrich.track_key(s['title'], s['artist'], en0.t2s)  # noqa: E731
        art = {en0.key(a): {'ts': NOW - 10} for a in ('YOASOBI', 'LiSA')}
        cache = {'artists': art, 'tracks': {tk(dirty): {'ts': NOW - 10}, tk(clean): {'ts': NOW - 10}}}
        http = FakeHTTP()
        en = enricher(aliases={}, cache=json.loads(json.dumps(cache)), fetch=http)
        en.run({'songs': [dirty, clean]}, max_lookups=10)
        it = [u for u in http.urls if 'itunes' in u]
        self.assertEqual(len(it), 1)
        self.assertIn('term=YOASOBI+Idol&', it[0])
        self.assertEqual(en.cache['tracks'][tk(dirty)]['v'], 2)
        # a v2 miss is not retried again before the negative TTL
        http2 = FakeHTTP()
        enricher(aliases={}, cache=en.cache, fetch=http2).run({'songs': [dirty, clean]}, max_lookups=10)
        self.assertEqual([u for u in http2.urls if 'itunes' in u], [])


class TestBackfillV2(unittest.TestCase):
    def test_clean_title_inherits(self):
        songs = [song('a:1', 'Idol', 'YOASOBI', 'J-Pop', album='THE BOOK 3'), song('b:1', 'Idol (Full Version)'),
                 song('c:1', '01 Idol [EXT]', 'YOASOBI')]
        bf = enrich.backfill(songs)
        self.assertEqual(bf['b:1'], {'ar': 'YOASOBI', 'gn': 'J-Pop', 'ab': 'THE BOOK 3'})
        self.assertEqual(bf['c:1'], {'gn': 'J-Pop', 'ab': 'THE BOOK 3'})
        self.assertNotIn('a:1', bf)

    def test_album_needs_dominance(self):
        songs = [song('a:1', 'Creep', 'Radiohead', album='Pablo Honey'), song('b:1', 'Creep', 'Radiohead', album='Best Of'),
                 song('c:1', 'Creep', 'Radiohead')]
        self.assertNotIn('ab', enrich.backfill(songs).get('c:1', {}))
        songs[1]['album'] = 'Pablo Honey'
        self.assertEqual(enrich.backfill(songs)['c:1']['ab'], 'Pablo Honey')

    def test_album_pack_gives_artist_and_album(self):
        songs = [song('p:1', 'Paranoid Android', pack='Radiohead - OK Computer', packKind='album'),
                 song('p:2', 'Karma Police', 'Radiohead', pack='Radiohead - OK Computer', packKind='album'),
                 song('p:3', 'Track', 'Someone Else', pack='Radiohead - OK Computer', packKind='album'),
                 song('g:1', 'Song', pack='Band - Album', packKind='game'),
                 song('x:1', 'Paranoid Android', 'Radiohead')]
        bf = enrich.backfill(songs)
        self.assertEqual(bf['p:1'], {'ar': 'Radiohead', 'ab': 'OK Computer'})
        self.assertEqual(bf['p:2'], {'ab': 'OK Computer'})
        self.assertNotIn('ab', bf.get('p:3', {}))
        self.assertNotIn('g:1', bf)
        self.assertEqual(bf['x:1']['ab'], 'OK Computer')     # spreads across charters
        self.assertEqual(enrich.album_pack({'pack': 'Radiohead - OK Computer', 'packKind': 'album'}),
                         ('Radiohead', 'OK Computer'))
        self.assertEqual(enrich.album_pack({'pack': 'OK Computer', 'packKind': 'album'}), (None, None))

    def test_run_emits_backfilled_album(self):
        idx = enricher(aliases={}).run({'songs': [song('a:1', 'Idol', 'YOASOBI', album='THE BOOK 3'),
                                                  song('b:1', 'Idol (Full Version)', 'YOASOBI')]})
        self.assertEqual(idx['songs']['b:1']['ab'], 'THE BOOK 3')


class TestCacheAndLookups(unittest.TestCase):
    SONGS = [song('a:1', '怪獣の花唄', 'Vaundy'), song('a:2', 'Hikaru Nara'), song('a:3', 'Run')]

    def test_cached_hits_apply_without_requests(self):
        cache = {'version': 1,
                 'artists': {'vaundy': {'ts': NOW - 10, 'al': ['バウンディ']}, 'goosehouse': {'ts': NOW - 10}},
                 'tracks': {enrich.track_key('怪獣の花唄', 'Vaundy', CJK['t2s']):
                            {'ts': NOW - 10, 'ab': 'strobo', 'gn': 'J-Pop', 'al': ['Kaiju no Hanauta']},
                            enrich.track_key('Hikaru Nara', '', CJK['t2s']): {'ts': NOW - 10, 'ar': 'Goose house', 'gn': 'Anime', 'aal': ['グースハウス']}}}
        for max_lookups in (0, 50):
            http = FakeHTTP()
            en = enricher(aliases={}, cache=json.loads(json.dumps(cache)), fetch=http)
            idx = en.run({'songs': self.SONGS}, max_lookups=max_lookups)
            self.assertEqual(http.urls, [], max_lookups)
            self.assertEqual(idx['songs']['a:1']['ab'], 'strobo')
            self.assertEqual(idx['songs']['a:1']['gn'], 'J-Pop')
            self.assertEqual(idx['songs']['a:2'], {'ar': 'Goose house', 'gn': 'Anime'})
            self.assertEqual(idx['artists']['vaundy'], {'al': ['バウンディ']})
            self.assertEqual(idx['artists']['goosehouse'], {'al': ['グースハウス']})

    def test_artistless_rhythm_game_originals_skip_title_only_itunes(self):
        songs = [song('g:1', 'Qwerty', genre='GITADORA GALAXY WAVE'),
                 song('g:2', 'Qwerty', pack='DanceDanceRevolution A3'),
                 song('g:3', 'Qwerty', 'Linkin Park', 'GITADORA GALAXY WAVE')]
        self.assertTrue(enrich.is_rhythm_game_entry(songs[0]))
        self.assertTrue(enrich.is_rhythm_game_entry(songs[1]))
        self.assertTrue(enrich.is_rhythm_game_entry(song('g:4', 'X', sourceId='approved3')))
        self.assertFalse(enrich.is_rhythm_game_entry(song('g:5', 'X', genre='Rock')))
        t2s = CJK['t2s']
        cache = {'version': 1, 'artists': {'linkinpark': {'ts': NOW - 10}}, 'tracks': {
            # A stale title-only hit from an earlier run.
            enrich.track_key('Qwerty', '', t2s): {'ts': NOW - 10, 'ar': 'LINKIN PARK', 'gn': 'Rock', 'ab': 'Minutes to Midnight'},
            enrich.track_key('Qwerty', 'Linkin Park', t2s): {'ts': NOW - 10, 'ab': 'Minutes to Midnight'}}}
        results = {'country=us': {'results': [itunes('QWERTY', 'LINKIN PARK', 'Minutes to Midnight', 'Rock')]}}
        # Artist-less game originals (separate catalog: Pass 1 would otherwise borrow g:3's artist).
        http = FakeHTTP(results)
        idx = enricher(aliases={}, cache=json.loads(json.dumps(cache)), fetch=http).run(
            {'songs': songs[:2]}, max_lookups=10)
        self.assertEqual(http.urls, [])                       # nothing queued
        for uid in ('g:1', 'g:2'):
            rec = idx['songs'].get(uid, {})
            self.assertNotIn('ar', rec)                       # stale cached hit dropped
            self.assertNotIn('ab', rec)
        # With a real artist: the cached artist+title hit applies...
        idx = enricher(aliases={}, cache=json.loads(json.dumps(cache)), fetch=FakeHTTP(results)).run(
            {'songs': songs[2:]}, max_lookups=10)
        self.assertEqual(idx['songs']['g:3']['ab'], 'Minutes to Midnight')
        # ...and without it, a normal artist+title lookup runs.
        http2 = FakeHTTP(results)
        cache2 = {'version': 1, 'artists': {'linkinpark': {'ts': NOW - 10}}, 'tracks': {}}
        idx2 = enricher(aliases={}, cache=cache2, fetch=http2).run({'songs': songs[2:]}, max_lookups=10)
        self.assertEqual(len(http2.urls), 1)
        self.assertIn('Linkin', http2.urls[0])
        self.assertEqual(idx2['songs']['g:3']['ab'], 'Minutes to Midnight')

    def test_lookups_fill_cache_and_respect_budget(self):
        http = FakeHTTP({
            'musicbrainz.org': {'artists': [{'name': 'Vaundy', 'score': 100, 'sort-name': 'Vaundy',
                                             'aliases': [{'name': 'バウンディ', 'locale': 'ja'}]}]},
            'country=jp': {'results': [itunes('怪獣の花唄', 'Vaundy', 'strobo - EP')]},
            'country=us': {'results': [itunes('Hikaru Nara', 'Goose house', 'Hikaru Nara - Single', 'Anime')]},
        })
        sleeps = []
        en = enricher(aliases={}, fetch=http, sleep=sleeps.append)
        idx = en.run({'songs': self.SONGS}, max_lookups=10)
        hosts = [('mb' if 'musicbrainz' in u else 'jp' if 'country=jp' in u else 'us') for u in http.urls]
        # Artists first (only Vaundy is known before the lookups), then tracks, missing-artist
        # songs first; the CJK title asks both stores; "Run" is short and title-only: never queried.
        self.assertEqual(hosts, ['mb', 'us', 'jp', 'us'])
        self.assertNotIn('Run', ' '.join(http.urls))
        self.assertEqual(en.calls, len(http.urls))
        self.assertLessEqual(en.calls, 10)
        self.assertTrue(all('User-Agent' not in u for u in http.urls))
        self.assertEqual(idx['songs']['a:1']['ab'], 'strobo')
        self.assertEqual(idx['songs']['a:2']['ar'], 'Goose house')
        self.assertEqual(idx['artists']['vaundy']['al'], ['バウンディ'])
        self.assertEqual(en.cache['tracks'][enrich.track_key('Hikaru Nara', '')]['ar'], 'Goose house')
        self.assertIn(enrich.ITUNES_DELAY, sleeps)
        # Second run with the saved cache: no track requests; only the artist that was
        # backfilled during the first run ("Goose house") is still new to MusicBrainz.
        http2 = FakeHTTP()
        idx2 = enricher(aliases={}, cache=en.cache, fetch=http2).run({'songs': self.SONGS}, max_lookups=10)
        self.assertEqual(len(http2.urls), 1)
        self.assertIn('Goose+house', http2.urls[0])
        self.assertEqual(idx2['songs'], idx['songs'])
        http3 = FakeHTTP()
        self.assertEqual(enricher(aliases={}, cache=en.cache, fetch=http3).run({'songs': self.SONGS})['songs'],
                         idx['songs'])
        self.assertEqual(http3.urls, [])

    def test_budget_cap(self):
        songs = [song(f'a:{i}', f'Song Number {i}', f'Artist {i}') for i in range(20)]
        http = FakeHTTP()
        en = enricher(aliases={}, fetch=http)
        en.run({'songs': songs}, max_lookups=7)
        self.assertEqual(len(http.urls), 7)
        mb = sum('musicbrainz' in u for u in http.urls)
        self.assertEqual((mb, 7 - mb), (4, 3))
        # Misses are cached negatively, so they are not retried next week...
        self.assertEqual(len(en.cache['artists']), 4)
        self.assertTrue(all(set(v) == {'ts'} for v in en.cache['artists'].values()))
        http2 = FakeHTTP()
        enricher(aliases={}, cache=en.cache, fetch=http2, now=lambda: NOW + 7 * 86400).run({'songs': songs}, 7)
        self.assertFalse(set(http2.urls) & set(http.urls))
        # ...but are after the negative TTL.
        http3 = FakeHTTP()
        enricher(aliases={}, cache=en.cache, fetch=http3, now=lambda: NOW + enrich.NEG_TTL + 1).run({'songs': songs}, 7)
        self.assertTrue(set(http3.urls) & set(http.urls))

    def test_network_errors_are_not_cached(self):
        http = FakeHTTP(error=OSError('boom'))
        en = enricher(aliases={}, fetch=http)
        en.run({'songs': self.SONGS}, max_lookups=20)
        self.assertEqual(en.cache['artists'], {})
        self.assertEqual(en.cache['tracks'], {})
        self.assertLessEqual(len(http.urls), 2 * enrich.MAX_FAILS)   # each service gives up after 3 errors

    def test_itunes_preview_is_cached_and_emitted(self):
        pv = 'https://audio-ssl.itunes.apple.com/itunes-assets/a.m4a'
        hit = dict(itunes('Hikaru Nara', 'Goose house', 'Hikaru Nara - Single', 'Anime'), previewUrl=pv)
        songs = [song('a:2', 'Hikaru Nara'), song('a:9', 'Hikaru Nara', previewUrl='https://example.com/own.mp3')]
        en = enricher(aliases={}, fetch=FakeHTTP({'country=us': {'results': [hit]}}))
        idx = en.run({'songs': songs}, max_lookups=10)
        self.assertEqual(en.cache['tracks'][enrich.track_key('Hikaru Nara', '')]['pv'], pv)
        self.assertEqual(idx['songs']['a:2']['pv'], pv)
        self.assertNotIn('pv', idx['songs']['a:9'])      # it has its own audio preview
        # From the cache alone, too; a non-https preview is never kept.
        idx2 = enricher(aliases={}, cache=en.cache, fetch=FakeHTTP()).run({'songs': songs})
        self.assertEqual(idx2['songs']['a:2']['pv'], pv)
        rec = enrich.parse_itunes([dict(hit, previewUrl='http://x/a.m4a')], 'Hikaru Nara', 'Goose house')
        self.assertNotIn('pv', rec)

    def test_ogg_previews_still_get_an_itunes_preview(self):
        # Safari / iPadOS can't play .ogg: those songs need the iTunes .m4a too (AUDIO_CONTRACT §7 tier 2).
        self.assertTrue(enrich.needs_itunes_preview({}))
        self.assertTrue(enrich.needs_itunes_preview({'previewUrl': 'https://dtx.furukon.com/uploads/x/pre.ogg'}))
        self.assertTrue(enrich.needs_itunes_preview({'previewUrl': 'https://h/x/PRE.OGA?v=2'}))
        self.assertFalse(enrich.needs_itunes_preview({'previewUrl': 'https://h/x/pre.mp3'}))
        self.assertFalse(enrich.needs_itunes_preview({'previewUrl': 'https://h/x/ogg-pre.m4a'}))
        pv = 'https://audio-ssl.itunes.apple.com/itunes-assets/a.m4a'
        hit = dict(itunes('Hikaru Nara', 'Goose house', 'Hikaru Nara - Single', 'Anime'), previewUrl=pv)
        songs = [song('a:1', 'Hikaru Nara', previewUrl='https://dtx.furukon.com/uploads/x/pre.ogg'),
                 song('a:2', 'Hikaru Nara', previewUrl='https://dtx.furukon.com/uploads/x/PRE.OGA'),
                 song('a:3', 'Hikaru Nara', previewUrl='https://example.com/own.mp3')]
        en = enricher(aliases={}, fetch=FakeHTTP({'country=us': {'results': [hit]}}))
        idx = en.run({'songs': songs}, max_lookups=10)
        self.assertEqual(idx['songs']['a:1']['pv'], pv)
        self.assertEqual(idx['songs']['a:2']['pv'], pv)
        self.assertNotIn('pv', idx['songs']['a:3'])
        # From the cache alone, too.
        idx2 = enricher(aliases={}, cache=en.cache, fetch=FakeHTTP()).run({'songs': songs})
        self.assertEqual(idx2['songs']['a:1']['pv'], pv)

    def test_youtube_only_songs_are_looked_up_before_album_backfills(self):
        artists = ['Band A', 'Band B', 'Band C', 'Band D']
        cache = {'version': 1, 'tracks': {},
                 'artists': {enrich.Enricher(cjk=CJK, use_libs=False).key(a): {'ts': NOW - 10} for a in artists}}
        songs = [
            song('a:1', 'Album Only Song', 'Band A', 'Visual Kei'),
            song('a:2', 'Has Mp3 Preview', 'Band B', 'Visual Kei', youtube='abcdefghijk',
                 previewUrl='https://example.com/p.mp3'),
            song('a:3', 'Ogg And Video', 'Band C', 'Visual Kei', youtube='bbcdefghijk',
                 previewUrl='https://dtx.furukon.com/uploads/x/p.ogg'),
            song('a:4', 'Video Only Song', 'Band D', 'Visual Kei', youtube='cbcdefghijk'),
        ]
        http = FakeHTTP()
        enricher(aliases={}, cache=json.loads(json.dumps(cache)), fetch=http).run({'songs': songs}, max_lookups=10)
        order = [next(t for t in ('Album+Only', 'Has+Mp3', 'Ogg+And', 'Video+Only') if t in u) for u in http.urls]
        self.assertEqual(order[:2], ['Ogg+And', 'Video+Only'])            # YouTube-only first (prio 1.5)
        self.assertEqual(sorted(order[2:]), ['Album+Only', 'Has+Mp3'])   # then album-only (prio 2)
        # A cached iTunes preview takes a YouTube-only song back to the album-only tier.
        cache2 = json.loads(json.dumps(cache))
        cache2['tracks'][enrich.track_key('Video Only Song', 'Band D', CJK['t2s'])] = {
            'ts': NOW - 10, 'pv': 'https://audio-ssl.itunes.apple.com/x.m4a'}
        http2 = FakeHTTP()
        enricher(aliases={}, cache=cache2, fetch=http2).run({'songs': songs}, max_lookups=10)
        self.assertNotIn('Video+Only', ' '.join(http2.urls))  # fresh in the cache: not asked again
        self.assertIn('Ogg+And', http2.urls[0])

    def test_new_songs_jump_the_lookup_queue(self):
        old = [song(f'a:{i}', f'Song Number {i}', f'Artist {i}') for i in range(10)]
        new = song('a:new', 'Brand New Song', 'Fresh Artist')
        self.assertEqual(enrich.new_song_uids({'songs': old + [new]}, {'songs': old}), {'a:new'})
        http = FakeHTTP()
        enricher(aliases={}, fetch=http).run({'songs': old + [new]}, max_lookups=4, new_uids={'a:new'})
        mb = [u for u in http.urls if 'musicbrainz' in u]
        it = [u for u in http.urls if 'itunes' in u]
        self.assertIn('Fresh+Artist', mb[0])
        self.assertIn('Brand+New+Song', it[0])
        # Without --prev-catalog the newest song is just more backlog.
        http2 = FakeHTTP()
        enricher(aliases={}, fetch=http2).run({'songs': old + [new]}, max_lookups=4)
        self.assertNotIn('Brand+New+Song', ' '.join(http2.urls))

    def test_cli_prev_catalog(self):
        old = [song(f'a:{i}', f'Song Number {i}', f'Artist {i}') for i in range(10)]
        new = song('a:new', 'Brand New Song', 'Fresh Artist')
        seen = []
        real = enrich.Enricher.run

        def spy(self_, catalog, max_lookups=0, new_uids=None, quality=None, **kw):
            seen.append(new_uids)
            return real(self_, catalog, 0, new_uids, quality=quality)
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            (d / 'c.json').write_text(json.dumps({'songs': old + [new]}), encoding='utf-8')
            (d / 'p.json').write_text(json.dumps({'songs': old}), encoding='utf-8')
            enrich.Enricher.run = spy
            try:
                with contextlib.redirect_stderr(io.StringIO()):
                    rc = enrich.main(['--catalog', str(d / 'c.json'), '--out', str(d / 'si.json'),
                                      '--prev-catalog', str(d / 'p.json'), '--no-libs'])
                    rc2 = enrich.main(['--catalog', str(d / 'c.json'), '--out', str(d / 'si.json'),
                                       '--prev-catalog', str(d / 'missing.json'), '--no-libs'])
            finally:
                enrich.Enricher.run = real
        self.assertEqual((rc, rc2), (0, 0))
        self.assertEqual(seen, [{'a:new'}, None])       # a missing previous catalog: no priority

    def test_cli_round_trip(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            (d / 'c.json').write_text(json.dumps({'songs': self.SONGS}), encoding='utf-8')
            with contextlib.redirect_stderr(io.StringIO()):
                rc = enrich.main(['--catalog', str(d / 'c.json'), '--out', str(d / 'si.json'),
                                  '--cache', str(d / 'cache.json'), '--max-lookups', '0', '--no-libs'])
            self.assertEqual(rc, 0)
            si = json.loads((d / 'si.json').read_text(encoding='utf-8'))
            self.assertEqual(si['version'], 1)
            self.assertIn('generatedAt', si)
            self.assertIn('a:1', si['songs'])
            self.assertNotIn('\n', (d / 'si.json').read_text(encoding='utf-8'))
            cache = json.loads((d / 'cache.json').read_text(encoding='utf-8'))
            self.assertEqual(cache, {'version': 1, 'artists': {}, 'tracks': {}})
            self.assertEqual([p.name for p in d.iterdir() if p.suffix == '.tmp'], [])


class TestQualityMeta(unittest.TestCase):
    """--quality: .dtx #ARTIST / #GENRE harvested by rate.mjs (quality.json `meta`)."""
    SONGS = [
        song('q:1', 'Midnight Engine'),                                   # nothing listed
        song('q:2', 'Kept Song', 'Catalog Artist', 'Catalog Genre'),      # never overwritten
        song('q:3', 'Pack Labelled', 'Band C', 'GITADORA'),               # pack label -> real genre
        song('q:4', 'Generic Header'),                                    # header genre is generic
    ]
    QUALITY = {'version': 1, 'ratings': {}, 'meta': {
        'q:1': {'ar': ' Header Band ', 'gn': 'Hard Rock', 'bpm': 180},
        'q:2': {'ar': 'Header Artist', 'gn': 'Header Genre'},
        'q:3': {'ar': 'Other Band', 'gn': 'J-Rock'},
        'q:4': {'ar': 'Band D', 'gn': 'DTXMania'},
    }}

    def test_apply_quality_meta_fills_gaps_only(self):
        songs = json.loads(json.dumps(self.SONGS))
        out, recs = enrich.apply_quality_meta(songs, self.QUALITY)
        self.assertEqual(songs, self.SONGS)                 # inputs are not mutated
        self.assertEqual(recs, {'q:1': {'ar': 'Header Band', 'gn': 'Hard Rock'},
                                'q:3': {'gn': 'J-Rock'},
                                'q:4': {'ar': 'Band D'}})
        by = {s['uid']: s for s in out}
        self.assertEqual((by['q:1']['artist'], by['q:1']['genre']), ('Header Band', 'Hard Rock'))
        self.assertIs(by['q:2'], songs[1])                  # untouched songs are passed through
        self.assertEqual((by['q:3']['artist'], by['q:3']['genre']), ('Band C', 'J-Rock'))
        self.assertEqual(by['q:4']['genre'], '')
        self.assertEqual(enrich.apply_quality_meta(songs, None), (songs, {}))
        self.assertEqual(enrich.apply_quality_meta(songs, {'meta': []}), (songs, {}))

    def test_run_emits_harvested_artist_and_genre(self):
        idx = enricher(aliases={}).run({'songs': self.SONGS}, quality=self.QUALITY)
        self.assertEqual(idx['songs']['q:1']['ar'], 'Header Band')
        self.assertEqual(idx['songs']['q:1']['gn'], 'Hard Rock')
        self.assertNotIn('ar', idx['songs'].get('q:2', {}))
        self.assertNotIn('gn', idx['songs'].get('q:2', {}))
        self.assertEqual(idx['songs']['q:3']['gn'], 'J-Rock')
        self.assertNotIn('ar', idx['songs']['q:3'])
        self.assertEqual(idx['songs']['q:4']['ar'], 'Band D')
        # Without quality.json nothing is invented.
        bare = enricher(aliases={}).run({'songs': self.SONGS})
        self.assertNotIn('ar', bare['songs'].get('q:1', {}))

    def test_harvested_artist_feeds_track_lookups(self):
        # The cached iTunes hit is keyed by (title, artist): only reachable once #ARTIST is known.
        cache = {'version': 1, 'artists': {}, 'tracks': {
            enrich.track_key('Midnight Engine', 'Header Band', CJK['t2s']): {'ts': NOW - 10, 'ab': 'Engines'}}}
        http = FakeHTTP()
        idx = enricher(aliases={}, cache=cache, fetch=http).run({'songs': self.SONGS}, quality=self.QUALITY)
        self.assertEqual(http.urls, [])
        self.assertEqual(idx['songs']['q:1']['ab'], 'Engines')

    def test_cli_quality_flag(self):
        with tempfile.TemporaryDirectory() as d:
            d = Path(d)
            (d / 'c.json').write_text(json.dumps({'songs': self.SONGS}), encoding='utf-8')
            (d / 'q.json').write_text(json.dumps(self.QUALITY), encoding='utf-8')
            with contextlib.redirect_stderr(io.StringIO()):
                rc = enrich.main(['--catalog', str(d / 'c.json'), '--out', str(d / 'si.json'),
                                  '--quality', str(d / 'q.json'), '--no-libs'])
                rc2 = enrich.main(['--catalog', str(d / 'c.json'), '--out', str(d / 'si2.json'),
                                   '--quality', str(d / 'missing.json'), '--no-libs'])
            self.assertEqual((rc, rc2), (0, 0))
            si = json.loads((d / 'si.json').read_text(encoding='utf-8'))
            self.assertEqual(si['songs']['q:1']['ar'], 'Header Band')
            si2 = json.loads((d / 'si2.json').read_text(encoding='utf-8'))
            self.assertNotIn('ar', si2['songs'].get('q:1', {}))


@unittest.skipUnless(shutil.which('node'), 'node not installed')
class TestNodeRoundTrip(unittest.TestCase):
    """Feed enrich.py's search-index.json into js/search.js createSearchEngine."""

    def run_node(self, script, payload):
        with tempfile.TemporaryDirectory() as d:
            p = Path(d) / 'payload.json'
            p.write_text(json.dumps(payload, ensure_ascii=False), encoding='utf-8')
            s = Path(d) / 'probe.mjs'
            s.write_text(script.replace('__SEARCH__', (REPO / 'js/search.js').as_uri()), encoding='utf-8')
            out = subprocess.run(['node', str(s), str(p)], capture_output=True, text=True, timeout=60)
            self.assertEqual(out.returncode, 0, out.stderr)
            return json.loads(out.stdout)

    def test_fold_keys_match_js(self):
        strs = ['Official髭男dism', "Don't Stop Me", 'ＬｉＳＡ', 'Björk', 'ずっと真夜中でいいのに。', '陳奕迅', 'カタカナ・ABC']
        script = """
import { readFileSync } from 'node:fs';
import { createSearchEngine } from '__SEARCH__';
const strs = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const e = createSearchEngine({});
console.log(JSON.stringify(strs.map((s) => e.fold(s).replace(/ /g, ''))));
"""
        self.assertEqual(self.run_node(script, strs), [enrich.key_of(s) for s in strs])

    def test_search_engine_uses_enriched_index(self):
        songs = [song('a:1', '怪獣の花唄', 'Vaundy'),
                 song('a:2', '晴天', '周杰倫'),
                 song('a:3', '浮誇', '陳奕迅'),
                 song('a:4', 'Hikaru Nara', 'Goose house', 'Anime'),
                 song('b:4', 'Hikaru Nara', 'Goose house', 'Anime'),
                 song('c:4', 'Hikaru nara!'),
                 song('z:1', 'Unrelated Song', 'Nobody')]
        cache = {'version': 1, 'artists': {},
                 'tracks': {enrich.track_key('怪獣の花唄', 'Vaundy', CJK['t2s']):
                            {'ts': NOW, 'ab': 'strobo', 'al': ['Kaiju no Hanauta']}}}
        # No curated aliases: everything below must come from readings, backfill and the cache.
        idx = enricher(aliases={}, cache=cache).run({'songs': songs})
        self.assertEqual(idx['songs']['c:4'], {'ar': 'Goose house', 'gn': 'Anime'})
        queries = ['knh', 'strobo', 'zjl', 'ㄓㄐㄌ', 'chou chieh lun', 'zhou jie lun', 'chan yik sun', 'cys',
                   'goose house', 'anime', 'guai shou']
        script = """
import { readFileSync } from 'node:fs';
import { createSearchEngine } from '__SEARCH__';
const { songs, index, queries } = JSON.parse(readFileSync(process.argv[2], 'utf8'));
// The app may not have loaded aliases / cjk-readings: the search index alone must be enough.
const e = createSearchEngine({ searchIndex: index });
const out = {};
for (const q of queries) out[q] = e.searchEntries(songs, q).map((r) => r.item.uid);
console.log(JSON.stringify(out));
"""
        got = self.run_node(script, {'songs': songs, 'index': idx, 'queries': queries})
        expect = {'knh': 'a:1', 'strobo': 'a:1', 'guai shou': 'a:1',
                  'zjl': 'a:2', 'ㄓㄐㄌ': 'a:2', 'chou chieh lun': 'a:2', 'zhou jie lun': 'a:2',
                  'chan yik sun': 'a:3', 'cys': 'a:3'}
        for q, uid in expect.items():
            self.assertEqual(got[q][:1], [uid], f'{q!r} -> {got[q]}')
        self.assertIn('c:4', got['goose house'])
        self.assertIn('c:4', got['anime'])
        for q in queries:
            self.assertNotIn('z:1', got[q], q)


if __name__ == '__main__':
    unittest.main()
