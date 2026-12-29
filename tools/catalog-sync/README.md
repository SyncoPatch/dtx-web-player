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

All sources are listed in `SOURCES` at the top of `sync.py`. To see them:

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

## Weekly publish

`.github/workflows/sync-catalog.yml` runs every Monday at 06:00 UTC, and
whenever you start it from **Actions → Sync community catalog → Run
workflow**. It:

1. downloads the live `catalog/community.json` and passes it as `--prev`
2. builds the catalog and checks that it has songs (and no `sources` array)
3. publishes it to `gh-pages` under `catalog/`, with `keep_files: true`, so
   the app and the PR previews are left alone

It shares the `pages-production` concurrency group with `deploy.yml`, so the
two never push to `gh-pages` at the same time.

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
round. The sheet or folder must be shared as **Anyone with the link**.

## Tests

```sh
python3 -m unittest tools/catalog-sync/test_sync.py
```

The tests use no network. If `node` is installed, one test also passes the
output through the real `parseJsonCatalog`.
