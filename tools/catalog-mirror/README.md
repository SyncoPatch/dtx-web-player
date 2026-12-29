# Personal Google Drive mirror

Many DTX packs are stored where the browser can't download them (OneDrive,
MEGA, MediaFire, Dropbox), or come as `.rar` / `.7z`, which the player can't
import. `mirror.py` copies such songs into **your own** Google Drive as
`.zip` files, and writes a `mirror-catalog.json` that the player's
**Catalog → Sources…** dialog can load. After that, the songs work like any
other catalog song: you can browse, filter, and download them in one click.

For each song folder it finds, `mirror.py`:

1. extracts the archive: `.zip` with Python (old Shift-JIS file names are
   fixed), `.rar` / `.7z` with `7z` or `unrar`
2. reads `set.def` and the `.dtx` headers (Shift-JIS, UTF-8 or UTF-16) to get
   the title, artist, BPM, genre and levels (`#DLEVEL` / `#DLVDEC`, on the
   0–10 scale)
3. repacks the folder as a `.zip` with UTF-8 file names. Videos (`.avi`,
   `.mp4`, `.wmv`, …) are left out unless you pass `--keep-videos`. Chart
   files are copied as they are
4. uploads the zips with `rclone copy`, then reads each file's Drive ID with
   `rclone lsjson`
5. adds the songs to `mirror-catalog.json`. If the file already exists, it is
   updated: a song with the same file name is replaced

Mirror only packs whose authors allow sharing, and keep the mirror for your
own use unless they agree.

## 1. Set up (once)

```sh
brew install rclone p7zip        # p7zip (or sevenzip) gives 7z, needed only for .rar / .7z
rclone config                    # n → name: gdrive → storage: drive → defaults → log in in the browser
rclone mkdir gdrive:DTX-Mirror
```

In Google Drive, share the `DTX-Mirror` folder as **Anyone with the link →
Viewer**, so the player can download from it. You can also pass
`--share-folder` and `mirror.py` will do this with `rclone link`.

For OneDrive, MEGA or Dropbox sources, add those remotes in `rclone config`
too (`onedrive`, `mega`, `dropbox`).

## 2. Mirror

```sh
python3 tools/catalog-mirror/mirror.py --input ~/Downloads/DTX --remote gdrive:DTX-Mirror --upload-catalog
```

At the end it prints a link:

```
Catalog uploaded. In DTX Web Player open Catalog → Sources… and add:
  https://drive.usercontent.google.com/download?id=1XyZ…&export=download&confirm=t
```

Paste that link into **Sources…**. Use this download link, not the
`drive.google.com/file/d/…/view` page: the view page is a web page, not the
JSON file, and the app can't read it.

### Examples

**Rock Band VST pack (OneDrive, password `dtxmania`)**, copied through rclone:

```sh
python3 tools/catalog-mirror/mirror.py --rclone-src "onedrive:Rock Band VST Pack" --password dtxmania \
  --remote gdrive:DTX-Mirror/RockBand --genre "Rock Band" --charter 00010002 \
  --work-dir ~/dtx-mirror-work --resume --upload-catalog
```

If the OneDrive folder is shared with you rather than in your own drive, add
it to your OneDrive first (**Add shortcut to My files**), or download it with
the OneDrive app and use `--input` on the synced folder.

**APPROVED official GITADORA DrumMania** (`.rar` / `.7z` downloaded from their
Drive folders):

```sh
python3 tools/catalog-mirror/mirror.py --input ~/Downloads/APPROVED-GALAXY-WAVE \
  --remote gdrive:DTX-Mirror/APPROVED --charter APPROVED --genre "GITADORA GALAXY WAVE" --upload-catalog
```

**緑茶シンドローム `.rar` files**, straight from their Drive folder. First add
the folder to your Drive (**Organize → Add shortcut**), then:

```sh
python3 tools/catalog-mirror/mirror.py --rclone-src "gdrive:緑茶シンドローム" \
  --remote gdrive:DTX-Mirror/ryokucha --charter 緑茶シンドローム --upload-catalog
```

**GDAmania backup (MediaFire)**. The whole folder tree is walked through
MediaFire's public folder API, with no Premium account:

```sh
python3 tools/catalog-mirror/mirror.py --mediafire-folder https://www.mediafire.com/folder/6t77lz17wacvl/GDAmania \
  --remote gdrive:DTX-Mirror/GDAmania --work-dir ~/dtx-mirror-work --resume --upload-catalog
```

**A list of links** (MediaFire file pages, Drive files, direct URLs), one per
line. Lines starting with `#` are skipped:

```sh
python3 tools/catalog-mirror/mirror.py --urls-file links.txt --remote gdrive:DTX-Mirror --upload-catalog
```

All of the examples above write to the same `mirror-catalog.json` (in the
current folder, or wherever `--catalog-out` points). The catalog grows with
each run, and you only add one source in the app. If you use subfolders, like
`DTX-Mirror/RockBand` above, `--upload-catalog` puts a copy in that subfolder.
Pick one location and add only that one.

## Options

| Option | Meaning |
|---|---|
| `--input <dir or file>` | local folder of archives and/or unzipped song folders, or a single archive. Repeatable |
| `--rclone-src <remote:path>` | copy from an rclone remote into the work dir first. Repeatable |
| `--mediafire-folder <url or key>` | download a public MediaFire folder, including subfolders. Repeatable |
| `--urls-file <file>` | download links, one per line |
| `--remote <remote:path>` | Google Drive folder to upload to |
| `--catalog-out <file>` | catalog to write or merge into (default `mirror-catalog.json`) |
| `--upload-catalog` | also upload the catalog to `--remote` and print the link to add in the app |
| `--share-folder` | make `--remote` "Anyone with the link" (`rclone link`) |
| `--charter`, `--genre`, `--name` | charter and genre for every song (genre otherwise comes from `#GENRE`); catalog name |
| `--password <pw>` | archive password |
| `--strip-videos` / `--keep-videos` | drop video files (the default) / keep them |
| `--work-dir <dir>` | keep downloads, zips and progress here. Without it, a temp dir is used and deleted at the end |
| `--resume` | with `--work-dir`: skip downloads, archives and uploads that are already done |
| `--dry-run` | show what would be downloaded, packed and uploaded. Nothing is downloaded, uploaded or written |

One archive can hold many songs (a pack), and every song folder becomes its
own zip. A song folder is any folder that has a `.dtx` / `.gda` file or a
`set.def`. Archives inside archives are opened one level deep. If one archive
fails, the run carries on, and the failures are listed at the end (exit status 1).

## Tests

```sh
python3 -m unittest tools/catalog-mirror/test_mirror.py
```

The tests need no network and no rclone (rclone is faked). If `node` is
installed, one test also passes the catalog through the real
`parseJsonCatalog`.
