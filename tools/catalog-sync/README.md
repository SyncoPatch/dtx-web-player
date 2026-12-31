# Community catalog indexer

`sync.py` builds `catalog/community.json`, the **Community Index** the player's
Catalog loads first. It reads public community sources and lists their songs
with the original download links. Nothing is downloaded or re-hosted: a song
that is on Google Drive is still downloaded from Google Drive.

It uses only the Python 3.10+ standard library, so there is nothing to install.

| Type | Sources | What is read |
|---|---|---|
| `google-sheet` | Furukon, AZD-, yuunagi, OKTO (subparDTX), noisymaker22 | `gviz/tq?tqx=out:json`, or with `mode: 'xlsx'` the `export?format=xlsx` workbook (every tab and cell hyperlink) |
| `blogspot` | APPROVED, Dulce de Mamon., BlindedVanguard573, Favor | the Blogger JSON feed (`/feeds/posts/default?alt=json`), 150 posts per page |
| `gdrive-folder` | APPROVED GITADORA (FUZZ-UP / GALAXY WAVE / DELTA), Raelin30, いしいぬ, 緑茶シンドローム, Orca 1–5 … | `drive.google.com/embeddedfolderview?id=…`, walked up to 4 levels deep, 0.25 s between requests; only `.zip` / `.rar` / `.7z` |
| `archive-org` | djlain Archive (`raredtxgda`, `raredtxgda2`) | `archive.org/metadata/<item>` |
| `hapadona` | Hapadona | `api.dtx.hapadona.com`, probed softly (the API schema is undocumented) |
| `mega-folder` | chronon, Cooper, Fung, Maoke Jackson | one `g.api.mega.co.nz/cs?n=<folder>` request for the whole tree; node keys and names are decrypted with a pure-Python AES-128. Songs link to `mega.nz/folder/<id>#<key>/file/<handle>`. Only `.zip` / `.rar` / `.7z` (loose song folders are skipped) |
| `mediafire-folder` | GDAmania Backup, o-E, ArkhamG, valencia.01, DM Complete | `mediafire.com/api/1.5/folder/get_content.php`, up to 3 levels deep, 0.15 s between requests, at most 80 requests per source |
| `fc2-blog` | くだむ, カタクケン, 二夏, SleepGoat | `<blog>/archives.html`, then each post (newest first, 0.2 s apart, Shift-JIS / EUC-JP aware). Posts already in `--prev` are reused without a request; at most 40 new posts per run unless `--full-blogs` |
| `html-links` | Mametang | one static page (and, with `follow: True`, its same-folder `.html` sub-pages); each archive / file-host link is a song, titled from its link text and table row |
| `youtube-channel` | 流浪猫の世界, Tako Rice Drum DTX, Shadertheboi, Metal Drum, APPROVED (YouTube, `relinkOnly`) | a channel's uploads: YouTube Data API v3 when `YOUTUBE_API_KEY` is set, else its RSS feed + watch pages (see [YouTube](#youtube-showcases)) |
| `youtube-playlist` | DTXandBMS | a playlist, same two modes |
| `youtube-videos` | `yt-curated` (Billkwando, Tako Rice Drum DTX) | single videos listed in `curated-charts.json` |

Most sources are listed in `SOURCES` at the top of `sync.py`; YouTube channels,
playlists and single videos are in [`curated-charts.json`](curated-charts.json).
To see them all:

```sh
python3 tools/catalog-sync/sync.py --list
```

## Run it

```sh
python3 tools/catalog-sync/sync.py --out catalog/community.json
```

To test the result in the app, serve the repo (`python3 serve.py`) and open
**Catalog**. The app loads `./catalog/community.json` by itself. `catalog/` is
git-ignored, so a local build is never committed.

| Option | Meaning |
|---|---|
| `--out <path>` | output file (default `catalog/community.json`) |
| `--prev <path>` | the previous `community.json`. A source that fails keeps its previous songs, and is marked `stale` |
| `--only furukon,azd` | fetch only these sources. With `--prev`, the other sources keep their previous songs |
| `--timeout <sec>` | timeout per request (default 30) |
| `--full-blogs` | FC2 blogs: fetch every post that is not in `--prev` (default: 40 per blog per run). Cached posts are never re-parsed; run without `--prev` to re-parse a whole blog |
| `--import-links <file>` | a text file of pasted links (a Discord message, for example). Each new Drive folder, Sheet, archive.org item or blogspot blog in it becomes an extra source for this run |
| `--curated <path>` | the curated YouTube manifest (default `tools/catalog-sync/curated-charts.json`) |

| Environment | Meaning |
|---|---|
| `YOUTUBE_API_KEY` | a YouTube Data API v3 key. Without it, YouTube sources use the zero-API fallback |

Every source runs separately. One that fails is reported and the rest still
run:

```
  ok    furukon                 603 songs  (2.1s)
  FAIL  hapadona             Hapadona API: no song list found (…)
```

The script exits with status 1 only when no songs were found at all.

## Output

The output is compact JSON in the format that `parseJsonCatalog` in
`js/catalog.js` reads:

```json
{
  "version": 1,
  "name": "DTX Community Index",
  "generatedAt": "2026-12-29T06:00:00Z",
  "sourceStatus": [{ "id": "furukon", "name": "Furukon Simfiles", "type": "google-sheet", "count": 603, "ok": true, "error": null }],
  "songs": [{
    "uid": "furukon:1AbC…", "id": "furukon:1AbC…", "sourceId": "furukon", "sourceName": "Furukon Simfiles",
    "title": "…", "artist": "…", "charter": "Furukon", "bpm": 180,
    "levels": { "bsc": 2.3, "adv": 5.2, "ext": 7.4, "mas": 9.1 },
    "url": "https://drive.google.com/file/d/1AbC…/view?usp=sharing",
    "bannerUrl": "…", "previewUrl": "…", "youtube": "dQw4w9WgXcQ", "folder": "…", "filename": "…", "size": 12345678,
    "addedAt": 1735776000000, "homepage": "https://dtx.furukon.com/"
  }]
}
```

- The status list is called **`sourceStatus`**, not `sources`. If the top
  level has a `sources` array, `parseJsonCatalog` reads the file as a
  meta-index and ignores `songs`.
- `id` is the field the app builds its uid from (`community:<id>`), so it is
  set to the same value as `uid`. That keeps uids stable from one week to the
  next, so songs stay marked as installed.
- Empty fields are left out. `levels` are written as listed (1–100 or 1.00–9.99).
- A song listed by several sources (the same Google Drive file id) appears
  once. The copy with the richest metadata is kept (a Sheet or Blogger entry
  wins over a raw Drive folder file name), and missing fields such as
  `filename` and `size` are filled in from the other copies. `filename`
  matters: it tells the app that a Drive file is a `.rar` / `.7z` it can't
  import directly.

## YouTube showcases

Many charters only post a chart as a YouTube video, with the download link in
the description, a pinned comment, or a shared "repo" folder linked from the
channel's About text. `curated-charts.json` lists them:

```json
{
  "version": 1,
  "channels":  [{ "id": "yt-takorice", "name": "Tako Rice Drum DTX", "handle": "@takoricedrumdtx2199",
                  "charter": "Tako Rice Drum DTX", "titleFormat": "title-artist" }],
  "playlists": [{ "id": "yt-dtxandbms", "name": "DTXandBMS", "playlistId": "PL…", "charter": "DTXandBMS" }],
  "videos":    [{ "videoId": "CRVS4Tk63Xk", "charter": "Tako Rice Drum DTX", "title": "秒針を噛む", "artist": "ずっと真夜中でいいのに。" }],
  "overrides": [{ "youtube": "<videoId>", "url": "<mirror url>", "title": "…", "artist": "…", "charter": "…",
                  "pack": "…", "packKind": "pack", "noAudio": true }]
}
```

- A channel has a `channelId` (`UC…`) or a `handle` (`@name`). `titleFormat`
  says how its video titles read: `title-artist` ("Title - Artist"),
  `artist-title`, `title/artist` ("Title / Artist") or `auto`. Tags such as
  `【DTXMania】`, `【創作譜面】` or `[Drum Chart]` are stripped first, and
  `Title:` / `Artist:` / BPM / level lines in the description are read too.
- `relinkOnly: true` (APPROVED's channel): the channel never adds songs of its
  own; its videos only add YouTube previews to matching downloads from other
  sources.
- `videos[]` are kept even when they have no download link, so a hard-to-find
  chart stays discoverable.
- `overrides[]` patch songs by YouTube id: a dead link, a better title, a
  mirror. An override with a `url` and a `title` for a video no source lists
  adds it.

**Two modes.** With `YOUTUBE_API_KEY` set, a channel costs a handful of quota
units per run: `channels` (by id or `forHandle`, which also returns the About
text), `playlistItems` pages (50 per request, at most 500 videos per channel)
and `videos` batches (50 per request). A video without a link in its
description gets at most one `commentThreads` lookup for comments written by
the channel itself (at most 25 lookups per source per run, and never when
`--prev` already has its link). Without a key, the channel page gives the id and
About text, the RSS feed (`feeds/videos.xml`, the latest 15 videos) the video
ids, and each new video's watch page (`ytInitialPlayerResponse`) its
description: 0.5 s apart, at most 30 per source per run, and videos already in
`--prev` are reused without a request.

**Links.** `youtube.com/redirect?q=…` links are unwrapped, and short links
(`tiny.cc`, `bit.ly`, `tinyurl.com`, `t.co`, `goo.gl`, `x.gd`, `ux.nu`, `is.gd`,
`rb.gy`, `ow.ly`) are expanded by reading their `Location` header (at most 2
hops, 5 s, the body is never downloaded).

**Shared repo folders.** When the About text links a Drive / MEGA / MediaFire
/ OneDrive folder, or at least 3 videos link the same folder, that folder is
walked once with the usual folder reader and every file in it becomes a song;
each video is matched onto its file by title / artist (adding its YouTube id,
thumbnail, levels, BPM and date) instead of being listed a second time.

**Relinker.** After every source has run, `relink_orphan_showcases` takes the
YouTube songs that still have no download link (plus every `relinkOnly`
video) and looks for exactly one downloadable song anywhere in the catalog with
the same title and artist (title at least 4 characters, or 2 CJK), or the same
charter and title. A match gets the video's YouTube id, thumbnail, levels and
BPM; when it is a re-upload in an archive backup (djlain, GDAmania, DM
Complete, MEGA folders) its comment says `Relinked from <archive>` (and for the
djlain / GDAmania / DM Complete backups, the charter becomes the video's
channel). Showcases that match nothing are dropped, so vlogs and covers without
a chart never reach the catalog; `videos[]` entries stay.

**"Chart only".** A post or video that says `音源なし`, `譜面のみ`, `BGMなし`,
`no audio`, `chart only` or `without audio` gets `"noAudio": true`; the app shows
it as a 🔇 *Chart only* pill.

## Publish (SyncoPatch/dtx-index)

`.github/workflows/sync-catalog.yml` runs on Mondays and Thursdays at 06:00
UTC, on every push to `main` that changes `tools/catalog-sync/**` (or the
alias / reading data), and whenever you start it from **Actions → Sync
community catalog → Run workflow** (the optional `only` input syncs just those
source ids). It:

1. downloads the live `community.json` and `enrich-cache.json` — from
   `https://syncopatch.github.io/dtx-index/` first, else the old
   `…/dtx-web-player/catalog/` — and passes the catalog as `--prev`
2. builds the catalog (with the `YOUTUBE_API_KEY` secret, if set) and checks
   that it has songs (and no `sources` array), then the search index
3. publishes `community.json`, `search-index.json` and `enrich-cache.json`:
   - with the `CATALOG_DEPLOY_KEY` secret (a deploy key with write access to
     **SyncoPatch/dtx-index**), to the root of that repo's `gh-pages` branch, so
     a catalog refresh never redeploys the app
   - without it (forks, before setup), to this repo's `gh-pages` under
     `catalog/`, as before

Both publishes use `keep_files: true` and retry once after a push race.
`deploy.yml` ignores pushes that only touch `tools/`, `tests/`, `docs/` or this
workflow, and writes `catalogBaseUrl` into `catalog-config.json` (the
`CATALOG_BASE_URL` repository variable, else
`https://syncopatch.github.io/dtx-index` when the deploy key exists). The app
reads the index from there and falls back to its own `./catalog/` if that host
fails. PR previews never set `catalogBaseUrl`: they always serve their own
`./catalog/`.

To set up dtx-index: create the public repo `SyncoPatch/dtx-index` with GitHub
Pages serving its `gh-pages` branch, add an SSH deploy key with write access to
it, and store the private key as the `CATALOG_DEPLOY_KEY` secret here.

## Artists

APPROVED's official GITADORA / DrumMania packs name their files by title only.
`enrich.py` fills a missing artist in this order, and never overwrites one the
source lists:

1. the chart's own `#ARTIST`, once `rate.mjs` has read it (`quality.json`)
2. for official game packs, the song lists on [BEMANIWiki 2nd](https://bemaniwiki.com/)
   (`bemaniwiki.py`). Only titles, artists and game names are used
3. another song in the catalog with the same title; a game song only accepts one
   that another game song has too, and an official song takes none once the wiki's
   lists are loaded
4. iTunes, except for game songs

With `--bemaniwiki`, the wiki's lists (about 55 pages, one per second) are read
into `enrich-cache.json` at most once a month. The wiki files each song under the
release it first appeared in, as the packs do, so a pack is compared with that
release's songs first. Romanized titles are matched to the Japanese ones (better
with `pykakasi` installed), and a near spelling counts only within the release and
only when one song is clearly closest. What is still left on both sides is paired
up, surest first: English titles with katakana by their consonants ("Blue Bird" /
ブルーバード), and shortened titles with the start of the full one. Titles that no rule
can match ("Gurenge" / 紅蓮華) are in `SAME_SONG`, and
artists the wiki lacks or disagrees on in `KNOWN_ARTIST`, both checked by hand. A title with two
different artists is left blank. If the wiki can't be read, the cached lists stay in use.

`rate.mjs --search-index <search-index.json>` spends up to half of each run on
official songs that still have no artist, so their `#ARTIST` is read first.

## Add a source

Add an entry to `SOURCES`:

```python
{'id': 'mycharter', 'name': 'My Charter', 'type': 'gdrive-folder', 'folderId': '<folder id>', 'charter': 'My Charter'},
{'id': 'mysheet', 'name': 'My Sheet', 'type': 'google-sheet', 'spreadsheetId': '<id>', 'mode': 'xlsx', 'charter': 'Me'},
```

For Sheets, the header row (Title / Artist / BPM / BSC … / Download) is found
automatically in the first 10 rows. If an instrument row ("Drum", "Guitar")
sits above it, Drum levels are used and Guitar / Bass levels are ignored. Use
`mode: 'xlsx'` when the download cells are "Click here" links (gviz drops the
link) or when songs are spread over several tabs (each tab name becomes the
genre).

For Drive folders, file names are read as `Artist - Title.zip`. Set
`'filenameOrder': 'title-artist'` for a charter who names files the other way
round. `_names(…, namePrefix=r'…')` drops a leading release number or tag
("005 - ", "【Fung】"), and `artistFirst=(…)` lists the artists a `title-artist`
charter writes first anyway. The sheet or folder must be shared as **Anyone with the link**.

## Tests

```sh
python3 -m unittest tools/catalog-sync/test_*.py
```

The tests use no network (YouTube API, RSS, watch pages and short links are
faked). If `node` is installed, one test also passes the
output through the real `parseJsonCatalog`.
