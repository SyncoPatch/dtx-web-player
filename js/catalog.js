// Song catalog: browsable lists of downloadable DTX songs from community
// sources (Google Sheets via the gviz JSON endpoint, JSON indexes, archive.org
// items), download-link resolution, filtering against the installed library,
// and a sequential download queue.
// Pure (no DOM, no IndexedDB), so it runs under `node --test`.
//
// CatalogEntry: {
//   uid, sourceId, sourceName, title, artist, charter, bpm,
//   levels: { bsc?, adv?, ext?, mas?, real?, lv? } (as written, 1–100 or 1.00–9.99),
//   level (highest, 0–10 scale, or null), genre, comment,
//   url (download link as listed), downloadUrl (resolved), direct, host, format, reason, needsRelay,
//   youtube (video id), bannerUrl, previewUrl, itunesPreviewUrl (search-index si.pv), homepage,
//   addedAt (ms), order, size, filename,
//   folder (song folder name as listed, else the file name without extension),
//   pack (game release / album / folder / pack post the song ships in, or null),
//   packKind ('game' | 'album' | 'folder' | 'pack', or null)
// }

import { normalizeForSearch, normLevel, toXGLevels } from './library.js';
import { parseMegaUrl } from './mega.js';
import { createSearchEngine } from './search.js';
import { damerauDistance, foldText } from './phonetics.js';
import {
  MAX_FOLDER_FILES, FOLDER_MAX_DEPTH, throwIfAborted, tooManyFilesError, downloadFolderFiles,
} from './folderdl.js';

// ---- sources ----

export const BUILTIN_SOURCES = [
  { id: 'community', name: 'Community Index', type: 'json', url: './catalog/community.json', optional: true, builtin: true, enabled: true },
  {
    id: 'furukon', name: 'Furukon Simfiles', type: 'google-sheet', spreadsheetId: '1YVuBrIXrRFgKbXQ1uz95bMiQCka-sbmuVNcudELhC3A',
    homepage: 'https://dtx.furukon.com/', assetBaseUrl: 'https://dtx.furukon.com/uploads/', defaultCharter: 'Furukon',
    reverseOrder: true, fallbackFor: 'community', builtin: true, enabled: true,
  },
  { id: 'azd', name: 'AZD-', type: 'google-sheet', spreadsheetId: '191Qg4-03aUwPPFuoYKkK0hRa01n6-_Y3rJpbPy-TrZ4', defaultCharter: 'AZD-', fallbackFor: 'community', builtin: true, enabled: true },
  { id: 'subpardtx', name: 'OKTO (subparDTX)', type: 'google-sheet', spreadsheetId: '1VWcidDURlr5Xqrzii_MQOWsem7tntNp0ypRdZGp7WZ8', defaultCharter: 'subparDTX', fallbackFor: 'community', builtin: true, enabled: true },
  { id: 'yuunagi', name: 'yuunagi', type: 'google-sheet', spreadsheetId: '1vAyOOncjKoWLU3cySvN2IrRfv9XAtiGvxt0NOh0Hzr8', defaultCharter: 'yuunagi', fallbackFor: 'community', builtin: true, enabled: true },
];

// Charters, packs and archives shared in the DTX community Discord. Most are
// on hosts a browser can't download from (folders, MEGA, OneDrive …), so
// they are listed as links rather than catalog sources.
const dir = (status) => (name, url, kind, note) => (note ? { name, url, kind, status, note } : { name, url, kind, status });
const featured = dir('featured');
const active = dir('active');
const inactive = dir('inactive');

export const COMMUNITY_DIRECTORY = [
  featured('00010002 — Rock Band (4,554) + Fortnite Festival (733) VST Pack', 'https://1drv.ms/f/c/d1ad294828a88a5e/IgBeiqgoSCmtIIDRSgEAAAAAAbP7mzy3PcsbUEEHqjIkZ9A?e=Je5tVK', 'onedrive', 'Password: dtxmania — mirror with tools/catalog-mirror'),
  featured('00010002 — Mametang (Encoding Fixed)', 'https://1drv.ms/f/s!AvhltGwM13QfaiCLcWyxw6Ndglk?e=rTCMLD', 'onedrive'),
  featured('djlain — Rare DTX & GDA Archive (300+ creators)', 'https://djlain.com/gda', 'archive', 'Also on archive.org/details/raredtxgda & raredtxgda2'),
  featured('APPROVED — Official GITADORA DrumMania Charts', 'https://approvedtx.blogspot.com/p/gitadora-drummania.html', 'blog', 'DrumMania 5thMIX–HIGH-VOLTAGE + Drive folders for FUZZ-UP / GALAXY WAVE / DELTA'),
  featured('APPROVED — GF/DM Classic DTX', 'https://approvedtx.blogspot.com/p/guitarfreaks-drummania-classic-dtx.html', 'blog'),
  featured('APPROVED — HIGH-VOLTAGE Skin (DTXManiaNX)', 'https://1drv.ms/u/s!AkFLx6UquiX202f8mtiUgra7TMmn?e=SrgCVN', 'skin'),
  featured('yal — GITADORA HIGH-VOLTAGE DrumMania Theme', 'https://drive.google.com/drive/folders/1g0CQ36K8wMS2y65kogde4eHLAtqYrsb8?usp=sharing', 'skin'),
  featured('Furukon Starter Pack', 'https://drive.google.com/file/d/1L70uYUW4RREp5XEwmrLkG1R9wSzariuM/view?usp=sharing', 'gdrive', 'Direct Google Drive ZIP — works in Import URL'),
  featured('GDAmania Backup', 'https://www.mediafire.com/folder/6t77lz17wacvl/GDAmania', 'mediafire', 'Includes English/Rock Band folder'),
  featured('DM Complete Simfiles', 'http://www.mediafire.com/folder/a1dzfetqrwhko/DM_Complete_Simfiles', 'mediafire'),
  featured('MetalOnlyDTX (4.14 GB Re-upload)', 'https://mega.nz/file/xytTkRzZ#HHaR19LrV5KppOSWlDhvqH_VLjvUuIuGEEr92bsj3iM', 'mega'),
  featured('Cooper (33.56 GB Archive)', 'https://mega.nz/folder/kR1BlIQR#Zs6pVnMFjx8sC_VFqX30AA', 'mega'),
  featured('Metal DTX Folder', 'https://mega.nz/#F!QAJXkLxY!-gnFJPS_I-8SacbGqUrdxA', 'mega'),
  featured('itsxosm — Rock Band DLC & C3 Charts', 'https://drive.google.com/drive/folders/1jkxxWprEr0hwMPsSJ04rVSTV63hDBFkw?usp=sharing', 'gdrive-folder'),
  featured('Sterling — Drum Practice Pack', 'https://drive.google.com/file/d/1_g7l2xMB4MOeJKipj1DtWlCcXgi17RqB/view?usp=drivesdk', 'gdrive', 'Direct Google Drive ZIP — works in Import URL'),
  featured('BlindRob — Western Packs (English.zip)', 'https://www.dropbox.com/s/3v98d1gmmort7ww/English.zip?dl=0', 'dropbox'),
  featured('BlindRob — Dream Theater Pack', 'https://www.dropbox.com/s/gq7xwjetupvz380/Dream%20Theater.zip?dl=0', 'dropbox'),
  featured('Billkwando — Drum Rudiments Exercises', 'https://www.youtube.com/watch?v=OMvYceCLjzo', 'youtube', 'Download link in description'),
  featured('Kero — DTX Files', 'https://www.dropbox.com/sh/ro3urqz4ceil5d9/AABioeKG2Kg03fj8zAqWyhyua?dl=0', 'dropbox'),
  featured('Least One Hundred', 'https://leastonehundred.wordpress.com/', 'blog'),

  active('Furukon', 'https://dtx.furukon.com/', 'sheet'),
  active('APPROVED', 'https://approvedtx.blogspot.com/', 'blog'),
  active('yuunagi', 'https://docs.google.com/spreadsheets/d/1vAyOOncjKoWLU3cySvN2IrRfv9XAtiGvxt0NOh0Hzr8/edit?usp=sharing', 'sheet'),
  active('Dulce de Mamon.', 'https://dulcedemamon.blogspot.com/', 'blog'),
  active('AZD-', 'https://docs.google.com/spreadsheets/d/191Qg4-03aUwPPFuoYKkK0hRa01n6-_Y3rJpbPy-TrZ4', 'sheet'),
  active('OKTO (subparDTX)', 'https://drive.google.com/drive/folders/12Shewp6QoQ4Yt0NPvq7h6gmV_M3PTwCq?usp=sharing', 'gdrive-folder'),
  active('Raelin30', 'https://drive.google.com/drive/folders/1ZX6LMH-Irih6EGRyATWgtBaB6o0BodiE?usp=sharing', 'gdrive-folder'),
  active('いしいぬ', 'https://drive.google.com/drive/folders/12GGDSc3P5188RbP-nU12mMHYwbiSHP6B?usp=sharing', 'gdrive-folder', 'Legacy OneDrive also available'),
  active('hskuraki', 'https://drive.google.com/drive/folders/1NQ5gpRsQnku1_MbbxbM-W363q7l6gZHj?usp=sharing', 'gdrive-folder'),
  active('ぼん', 'https://drive.google.com/drive/folders/144sLarEa6uOqnByjOJtq_Pm2D811D-aL?usp=drive_link', 'gdrive-folder'),
  active('octopuscalvin', 'https://drive.google.com/drive/folders/13hn5x50EYxp2D_CebNWv-ZhAaWCtJ2gn?usp=sharing', 'gdrive-folder'),
  active('BlindedVanguard573', 'https://bvgdtxshowcase.blogspot.com/', 'blog'),
  active('Favor', 'https://favordtx.blogspot.com/', 'blog', '494-song Drive folder: 1VTun8b0nmw4Fv3DegWZvv788x5oV_Ol8'),
  active('緑茶シンドローム', 'https://drive.google.com/drive/folders/1slDn9ThvEJfNpnFCAHkZYyu4U3S-jqDu', 'gdrive-folder', 'RAR archives — repack via tools/catalog-mirror'),
  active('nero', 'https://drive.google.com/folderview?id=1gSsPRJm2R4AT6GiuaMntlld96gimndTA', 'gdrive-folder'),
  active('Sumbuddy', 'https://drive.google.com/drive/folders/1zjQd-q5sctZv_-7-X0LFZ0LvxoIAF0og?usp=sharing', 'gdrive-folder', 'Plus OK Computer & Somewhere City album folders'),
  active('yal', 'https://drive.google.com/drive/u/2/folders/1CDcahUcOLjGB69Cnz7yf3oiuVQImHtd_', 'gdrive-folder'),
  active('TheAwkwardTofu', 'https://drive.google.com/drive/folders/1etGXzcNoS_IohjMlep9I59fvPnR4x3ve?usp=sharing', 'gdrive-folder'),
  active('keiiitttt (Letmewinpls / formerly Deleted User)', 'https://1drv.ms/u/s!AsWxl5wJ5LnQhw8ZamX1rT6zKzj3?e=ADpaBB', 'onedrive', '145 song folders (with chadimacoy); plus GRST Drive folder'),
  active('DSCT', 'https://drive.google.com/drive/folders/11GhiD-lzDWRYE3Okya4EgcgnEZBzv0jy?usp=sharing', 'gdrive-folder'),
  active('John Smith', 'https://drive.google.com/drive/folders/1e7v_6y3unMYXa3kUVHVUow_BxFj4jBgO?usp=share_link', 'gdrive-folder'),
  active('Orca', 'https://www.youtube.com/channel/UCS4y7I8RB5B_oO3YxbjMy9g', 'youtube'),
  active('kenny01', 'https://drive.google.com/drive/folders/1Ju1zFSZ_mlreSJ3Dv7uFy1Kqg5yyIwyw?usp=sharing', 'gdrive-folder'),
  active('Hapadona', 'https://dtx.hapadona.com/blog', 'web'),
  active('Jumprocks', 'https://jumprocks1.github.io/drum-game/dtx/', 'web'),
  active('noisymaker22', 'https://docs.google.com/spreadsheets/d/1uQOcgFekyeYn72PGI65PSfFjatKL1JZ44dPVkEhM0dA', 'sheet', 'MediaFire links'),
  active('o-E / 無＊＊＊', 'https://www.mediafire.com/folder/lr85jlnnez2mw/DTX(6LANE)', 'mediafire', '6-lane charts'),
  active('ArkhamG', 'http://www.mediafire.com/folder/ai31961fqjpft/Simfiles', 'mediafire'),
  active('chronon', 'https://mega.nz/folder/ntkynI4T#lQqyYxVFap5bs1itkNgvZg', 'mega'),
  active('bluu', 'https://mega.nz/folder/P7RAHBpQ#OLjYz4qOXA9mMWiFPJk9KA', 'mega'),
  active('superpeephole', 'https://mega.nz/folder/s7E1RQ6Z#cGYF37SB5FR4XWLsaPdbzA', 'mega', 'Clone Hero drum conversions'),
  active('くだむ', 'http://qudamnet.blog41.fc2.com/', 'blog'),
  active('Mametang', 'http://jackalope.web.fc2.com/iiotoko.html', 'blog'),
  active('ぴのの', 'https://www.nicovideo.jp/series/29758', 'niconico'),
  active('二夏', 'https://ninatsu.blog.fc2.com/', 'blog'),
  active('SHAOPPP', 'http://shaoppp.com/dtx.html', 'web', 'Guitar simfile packs'),
  active('流浪猫の世界', 'https://www.youtube.com/channel/UC9Dh94CrhOpAbVWt0VgCf6A', 'youtube'),
  active('DTXandBMS', 'https://www.youtube.com/playlist?list=PL03HhIsc6jN5q53wTpY3lDZWaBPbqtEDR', 'youtube'),
  active('Shadertheboi', 'https://youtube.com/@shadertheboi', 'youtube'),
  active('Tako Rice Drum DTX', 'https://www.youtube.com/@takoricedrumdtx2199', 'youtube'),
  active('爱打鼓的鬣狗 (Bilibili)', 'https://search.bilibili.com/all?keyword=%E7%88%B1%E6%89%93%E9%BC%93%E7%9A%84%E9%AC%A3%E7%8B%97%20DTXMania', 'web', 'Bilibili DTX/GITADORA customs'),
  active('小鲨鱼万事屋Official (Bilibili)', 'https://search.bilibili.com/all?keyword=%E5%B0%8F%E9%B2%A8%E9%B1%BC%E4%B8%87%E4%BA%8B%E5%B1%8BOfficial%20DTXMania', 'web', 'Bilibili DTX customs'),
  active('カタクケン', 'http://katakuken.blog.fc2blog.us/', 'blog'),

  inactive('Nue Tora', 'http://mashi227.blog.fc2.com/', 'blog'),
  inactive('Haiyabusa', 'https://blog.xuite.net/haiyabusa/haiyabusa/10559407', 'blog'),
  inactive('Dtxiziri', 'http://dtxiziri.blog.fc2.com/blog-entry-33.html', 'blog'),
  inactive('Murame', 'http://kagenmirws.blog119.fc2.com/', 'blog'),
  inactive('エルアル', 'http://oathmuddy1200.blog33.fc2.com/', 'blog'),
  inactive('ARXI', 'https://arxi-dtx.wixsite.com/hyperventilate/dtx', 'web'),
  inactive('Mayuki', 'http://mayukidtx.blog137.fc2.com/', 'blog'),
  inactive('Nanai', 'http://ndtx.blog.fc2.com/', 'blog'),
  inactive('Erdberry', 'http://spberry.blog.fc2.com/', 'blog'),
  inactive('クソ新人', 'http://kattanagahaha.blog.fc2.com/', 'blog'),
  inactive('Metal Drum', 'https://www.youtube.com/channel/UCafj00jzic12vE3LUTGOJyw', 'youtube'),
  inactive('SleepGoat', 'https://sleepgoat.fc2.net/', 'blog'),
  inactive('Fung', 'https://mega.co.nz/#F!5x4BiDgQ!EfjomwvurQZMVau2K3OxYg', 'mega'),
  inactive('Dorotori100', 'http://dorotori100.blog12.fc2.com/', 'blog'),
  inactive('Ketyappu', 'https://ux.getuploader.com/ketyappu', 'uploader'),
  inactive('Maoke Jackson', 'https://mega.nz/folder/NZtjERxB#x4RlJvddFMh7_do-aB_zjw', 'mega'),
  inactive('DTX Starter', 'https://musicgametengoku.wordpress.com/2013/07/26/dtx-starter-pack/', 'blog'),
  inactive('GT', 'https://www.nicovideo.jp/mylist/30478052', 'niconico'),
  inactive('Aaaa', 'http://dtx0.blog.fc2.com/page-1.html', 'blog'),
  inactive('けん犬', 'http://reiki4132.blog64.fc2.com/blog-category-1.html', 'blog'),
  inactive('ふたべ ゆる', 'http://futabe.yokochou.com/dtx_menu.html', 'web'),
  inactive('appendix', 'https://www.nicovideo.jp/mylist/9083181', 'niconico', 'Classic ear-copied DTX customs'),
  inactive('音ゲー創作譜面 (Niconico)', 'https://www.nicovideo.jp/mylist/33914416', 'niconico'),
];

// ---- small helpers ----

function hashStr(s) {
  let h = 5381;
  for (let i = 0; i < s.length; i++) h = ((h * 33) ^ s.charCodeAt(i)) >>> 0;
  return h.toString(36);
}

const hostIs = (host, domain) => host === domain || host.endsWith('.' + domain);
const coll = new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });

function archiveFormat(name) {
  const m = /\.(rar|7z)$/i.exec(String(name || '').trim());
  return m ? m[1].toLowerCase() : null;
}

function lastSegment(pathname) {
  const seg = pathname.split('/').filter(Boolean).pop() || '';
  try { return decodeURIComponent(seg); } catch { return seg; }
}

const URL_RE = /https?:\/\/[^\s"'<>]+/g;
const allUrls = (text) => (String(text || '').match(URL_RE) || []).map((u) => u.replace(/[.,;]+$/, ''));
const YT_RE = /(?:youtu\.be\/|[?&]v=|youtube\.com\/(?:embed|shorts|live)\/)([\w-]{11})/;

function youtubeId(value) {
  const s = String(value ?? '').trim();
  if (!s) return null;
  if (/^[\w-]{11}$/.test(s)) return s; // a bare id (only trusted from a YouTube field)
  return YT_RE.exec(s)?.[1] || null;
}

function parseNumber(v) {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  const m = /\d+(?:\.\d+)?/.exec(String(v ?? ''));
  return m ? Number(m[0]) : null;
}

// A level cell: 65, "7.20", "Lv.5", "6.5 (EXT)". Not file names ("bas.dtx").
function parseLevel(v) {
  let n = null;
  if (typeof v === 'number') n = v;
  else {
    const m = /^\s*(?:lv\.?\s*)?(\d{1,3}(?:\.\d+)?)\s*(?:[\s(（/].*)?$/i.exec(String(v ?? ''));
    if (m) n = Number(m[1]);
  }
  return n != null && n > 0 && n <= 100 ? n : null;
}

// ms since epoch from gviz "Date(2024,0,15)", ISO / "2024/01/15" / "2024年1月15日",
// or a number (ms, or seconds).
function parseDate(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return v > 1e11 ? v : v > 1e9 ? v * 1000 : null;
  const s = String(v).trim();
  let m = /^Date\((\d+),(\d+),(\d+)(?:,(\d+),(\d+),(\d+))?/.exec(s);
  if (m) return Date.UTC(+m[1], +m[2], +m[3], +(m[4] || 0), +(m[5] || 0), +(m[6] || 0));
  m = /^(\d{4})[/\-.年](\d{1,2})[/\-.月](\d{1,2})/.exec(s);
  if (m) return Date.UTC(+m[1], +m[2] - 1, +m[3]);
  const t = Date.parse(s);
  return Number.isFinite(t) ? t : null;
}

// ---- download links ----

// Hosts without CORS that tools/cors-relay can fetch for us.
const RELAY_HOSTS = [
  ['backblazeb2.com', 'backblaze', 'Backblaze B2'],
  ['mediafire.com', 'mediafire', 'MediaFire'],
  ['dropbox.com', 'dropbox', 'Dropbox'],
  ['ux.getuploader.com', 'getuploader', 'Uploader'],
  ['fc2.com', 'fc2', 'FC2'],
  ['fc2.net', 'fc2', 'FC2'],
  ['fc2blog.us', 'fc2', 'FC2'],
  ['shaoppp.com', 'web', 'This site'],
  ['futabe.yokochou.com', 'web', 'This site'],
];
// Hosts the browser can't download from at all.
const NON_CORS_HOSTS = [
  ['rakuten-drive.com', 'rakuten-drive', 'Rakuten Drive'],
];

function relayLink(raw, host, label, format, hasRelay) {
  const out = { url: raw, direct: !!hasRelay, host, needsRelay: true };
  if (format) out.format = format;
  if (!hasRelay) out.reason = `${label} needs a CORS relay — set Relay URL in Sources… or open in browser`;
  return out;
}

// A listed download link -> { url, direct, host, fileId?, format?, reason?,
// needsRelay?, needsAsyncResolve? }.
// direct: the browser can download it (ZIP, RAR or 7z) — possibly after an
// async resolve (Drive/OneDrive/MEGA) or through the CORS relay (needsRelay,
// direct only with opts.hasRelay).
export function resolveDownloadUrl(rawUrl, filenameHint = '', { hasRelay = false } = {}) {
  const raw = String(rawUrl ?? '').trim();
  let u;
  try { u = new URL(raw); } catch { u = null; }
  if (!u || !/^https?:$/.test(u.protocol)) return { url: raw, direct: false, host: 'invalid', reason: 'Not a web link' };
  const host = u.hostname.toLowerCase();
  const path = u.pathname;

  if (host === 'drive.google.com' || host === 'drive.usercontent.google.com' || (host === 'docs.google.com' && !/^\/spreadsheets\//.test(path))) {
    // A loose song folder (tools/catalog-sync marks it #songfolder=1): its
    // files download one by one (downloadGoogleDriveFolder).
    const songFolder = /\/folders\/([\w-]+)/.exec(path)?.[1];
    if (songFolder && /(?:^#?|[#&])songfolder=1(?:&|$)/.test(u.hash)) {
      return { url: raw, direct: true, host: 'gdrive', fileId: songFolder, format: 'folder', needsAsyncResolve: true };
    }
    if (/\/folders\//.test(path) || /^\/(?:drive\/)?folderview/.test(path)) {
      return { url: raw, direct: false, host: 'gdrive-folder', reason: 'Google Drive folder — open in browser to pick files' };
    }
    const fileId = /\/file\/d\/([\w-]+)/.exec(path)?.[1] || u.searchParams.get('id');
    if (fileId) {
      const out = { url: `https://drive.usercontent.google.com/download?id=${fileId}&export=download&confirm=t`, direct: true, host: 'gdrive', fileId };
      const format = archiveFormat(filenameHint);
      if (format) out.format = format;
      return out;
    }
    return { url: raw, direct: false, host: 'gdrive', reason: 'Google Drive page — open in browser' };
  }
  if (host === 'docs.google.com') {
    return { url: raw, direct: false, host: 'gsheet', reason: 'Google Sheet — add it as a catalog source' };
  }

  if (hostIs(host, 'archive.org')) {
    const m = /^\/download\/([^/]+)\/(.+)$/.exec(path);
    if (m) {
      // archive.org's file servers send no CORS headers: relay only.
      const file = lastSegment(path);
      if (/\.zip$/i.test(file) || archiveFormat(file)) return relayLink(raw, 'archive-org', 'archive.org', archiveFormat(file), hasRelay);
      const format = /\.([a-z0-9]+)$/i.exec(file)?.[1].toLowerCase() ?? null;
      return { url: raw, direct: false, host: 'archive-org', format, reason: 'Not a ZIP, RAR or 7z archive' };
    }
    return { url: raw, direct: false, host: 'archive-org', reason: 'archive.org page — add the item as a catalog source' };
  }

  if (host === 'github.com') {
    const m = /^\/([^/]+)\/([^/]+)\/(?:blob|raw)\/(.+)$/.exec(path);
    if (m) {
      const url = `https://raw.githubusercontent.com/${m[1]}/${m[2]}/${m[3]}`;
      const format = archiveFormat(filenameHint || lastSegment(path));
      return format ? { url, direct: true, host: 'github', format } : { url, direct: true, host: 'github' };
    }
  }

  // OneDrive: single files download through the anonymous Badger API
  // (resolveOneDriveDownloadUrl, at download time); folders can't.
  if (hostIs(host, '1drv.ms') || hostIs(host, 'onedrive.live.com')) {
    const isChild = host === 'onedrive.live.com' && oneDriveChild(u);
    if (isChild && isChild.isFolder) return { url: raw, direct: true, host: 'onedrive', format: 'folder', needsAsyncResolve: true };
    const isFolder = !isChild && (hostIs(host, '1drv.ms')
      ? /^\/f\//.test(path)
      : /^folder/i.test(u.searchParams.get('ithint') || ''));
    if (isFolder) return { url: raw, direct: false, host: 'onedrive-folder', reason: 'OneDrive folder — open in browser to pick files' };
    const format = archiveFormat(filenameHint);
    return format
      ? { url: raw, direct: true, host: 'onedrive', format, needsAsyncResolve: true }
      : { url: raw, direct: true, host: 'onedrive', needsAsyncResolve: true };
  }

  // MEGA: files decrypt in the browser (mega.js); folders can't be listed here.
  if (hostIs(host, 'mega.nz') || hostIs(host, 'mega.co.nz')) {
    const link = parseMegaUrl(raw);
    if (link?.kind === 'folder-dir') return { url: raw, direct: true, host: 'mega', format: 'folder', needsAsyncResolve: true };
    if (link?.kind === 'folder') return { url: raw, direct: false, host: 'mega-folder', reason: 'MEGA folder — open in browser to pick files' };
    if (link) return { url: raw, direct: true, host: 'mega', format: archiveFormat(filenameHint), needsAsyncResolve: true };
    return { url: raw, direct: false, host: 'mega', reason: 'MEGA page — open in browser' };
  }

  for (const [domain, id, label] of RELAY_HOSTS) {
    if (!hostIs(host, domain)) continue;
    // Blogs and sites: only their archive links, not their pages.
    if ((id === 'fc2' || id === 'web') && !/\.(?:zip|rar|7z)$/i.test(filenameHint || lastSegment(path))) break;
    if (id === 'mediafire' && /^\/folder\//.test(path)) {
      return { url: raw, direct: false, host: 'mediafire-folder', reason: 'MediaFire folder — open in browser to pick files' };
    }
    if (id === 'dropbox' && /^\/(?:sh|scl\/fo)\//.test(path)) {
      return { url: raw, direct: false, host: 'dropbox-folder', reason: 'Dropbox folder — open in browser to pick files' };
    }
    return relayLink(raw, id, label, archiveFormat(filenameHint) || archiveFormat(lastSegment(path)), hasRelay);
  }

  for (const [domain, id, label] of NON_CORS_HOSTS) {
    if (hostIs(host, domain)) {
      return { url: raw, direct: false, host: id, reason: `${label} doesn't allow in-browser downloads — download it, then import the file` };
    }
  }

  const format = archiveFormat(filenameHint) || archiveFormat(lastSegment(path));
  return format ? { url: raw, direct: true, host: 'direct', format } : { url: raw, direct: true, host: 'direct' };
}

// Re-resolve entries' links for the current relay availability (in place),
// so cached catalogs flip to downloadable as soon as a relay URL is set.
// Returns the number of entries whose download status changed.
export function applyRelayAvailability(entries, hasRelay) {
  let changed = 0;
  for (const e of entries || []) {
    if (!e?.url) continue;
    const dl = resolveDownloadUrl(e.url, e.filename || '', { hasRelay });
    if (dl.direct !== e.direct || (dl.reason || null) !== e.reason || dl.host !== e.host) changed++;
    e.downloadUrl = dl.url;
    e.direct = dl.direct;
    e.host = dl.host;
    e.format = dl.format || null;
    e.reason = dl.reason || null;
    e.needsRelay = Boolean(dl.needsRelay);
  }
  return changed;
}

// A relay-only link -> { url (fetchable with CORS), name? }. MediaFire and
// Dropbox pages are resolved to their file first; everything is then
// streamed through the relay's /proxy.
export async function resolveRelayDownloadUrl(rawUrl, host, relayUrl, { fetchFn = fetch, signal = null } = {}) {
  const base = String(relayUrl || '').trim().replace(/\/+$/, '');
  if (!base) throw new Error('This host needs a CORS relay — set Relay URL in Sources…');
  const proxy = (u) => `${base}/proxy?url=${encodeURIComponent(u)}`;
  if (host !== 'mediafire' && host !== 'dropbox') return { url: proxy(rawUrl) };
  const resp = await fetchFn(`${base}/resolve?url=${encodeURIComponent(rawUrl)}`, { signal });
  let data = null;
  try { data = await resp.json(); } catch { /* not JSON */ }
  if (!resp.ok || !data?.url) throw new Error(`Relay: ${data?.error || `HTTP ${resp.status}`}`);
  // The resolved file servers send no CORS headers either: proxy them too.
  const out = { url: proxy(data.url) };
  if (data.name) out.name = data.name;
  return out;
}

// ---- OneDrive (anonymous Badger token flow; CORS + Range enabled) ----

const OD_BADGER_URL = 'https://api-badgerp.svc.ms/v1.0/token';
const OD_APP_ID = '5cbed6ac-a083-4e14-b191-b4ba07653de2';
const OD_API = 'https://api.onedrive.com/v1.0';
const OD_TOKEN_TTL = 25 * 60 * 1000;
let odAuth = { token: null, expiresAt: 0 };
const redeemedShares = new Set();

export function resetOneDriveAuthCache() {
  odAuth = { token: null, expiresAt: 0 };
  redeemedShares.clear();
}

// A file inside a shared folder, as written by tools/catalog-sync:
// https://onedrive.live.com/?cid=<driveId>&id=<itemId>#odshare=<shareId>
// (a loose song folder adds &folder=1 to the hash).
function oneDriveChild(u) {
  const driveId = u.searchParams.get('cid');
  const itemId = u.searchParams.get('id');
  const share = /(?:^#?|[#&])odshare=([^&]+)/.exec(u.hash)?.[1];
  if (!driveId || !itemId || !share) return null;
  let shareId = share;
  try { shareId = decodeURIComponent(share); } catch { /* keep */ }
  return { driveId, itemId, shareId, isFolder: /(?:^#?|[#&])folder=1(?:&|$)/.test(u.hash) };
}

// 'u!' + unpadded base64url of the UTF-8 share URL (Graph "shares" encoding).
function oneDriveShareId(url) {
  let bin = '';
  for (const b of new TextEncoder().encode(url)) bin += String.fromCharCode(b);
  return 'u!' + btoa(bin).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
}

async function badgerToken(fetchFn, signal) {
  if (odAuth.token && Date.now() < odAuth.expiresAt) return odAuth.token;
  const resp = await fetchFn(OD_BADGER_URL, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ appId: OD_APP_ID }), signal,
  });
  if (!resp.ok) throw new Error(`OneDrive sign-in failed: HTTP ${resp.status}`);
  const token = (await resp.json())?.token;
  if (!token) throw new Error('OneDrive sign-in failed: no token');
  redeemedShares.clear();
  odAuth = { token, expiresAt: Date.now() + OD_TOKEN_TTL };
  return token;
}

// A OneDrive file link (a share link, or a folder-child link) ->
// { url (short-lived pre-authenticated download URL), name, size }.
export async function resolveOneDriveDownloadUrl(rawUrl, { fetchFn = fetch, signal = null } = {}) {
  const raw = String(rawUrl ?? '').trim();
  let u;
  try { u = new URL(raw); } catch { throw new Error('Not a OneDrive link'); }
  const child = u.hostname.toLowerCase() === 'onedrive.live.com' ? oneDriveChild(u) : null;

  const attempt = async (token) => {
    const api = (url, redeem) => fetchFn(url, {
      headers: redeem ? { Authorization: 'Badger ' + token, Prefer: 'autoredeem' } : { Authorization: 'Badger ' + token },
      signal,
    });
    if (!child) return api(`${OD_API}/shares/${oneDriveShareId(raw)}/driveItem`, true);
    if (!redeemedShares.has(child.shareId)) {
      const r = await api(`${OD_API}/shares/${child.shareId}/driveItem?$select=id`, true);
      if (!r.ok) return r;
      redeemedShares.add(child.shareId);
    }
    return api(`${OD_API}/drives/${encodeURIComponent(child.driveId)}/items/${encodeURIComponent(child.itemId)}`, false);
  };

  let resp = await attempt(await badgerToken(fetchFn, signal));
  if (resp.status === 401 || resp.status === 403) {
    resetOneDriveAuthCache();
    resp = await attempt(await badgerToken(fetchFn, signal));
  }
  if (!resp.ok) throw new Error(`OneDrive: HTTP ${resp.status}`);
  const data = await resp.json();
  const downloadUrl = data?.['@content.downloadUrl'];
  if (data?.folder && !downloadUrl) throw new Error('This OneDrive link is a folder, not a single ZIP file');
  if (!downloadUrl) throw new Error('OneDrive did not return a download URL for this file');
  return { url: downloadUrl, name: data.name || '', size: Number(data.size) || 0 };
}

// GET an api.onedrive.com URL as JSON for a shared item: the share is
// redeemed once per token, and a 401/403 retries once with a fresh token.
async function oneDriveShareJson(shareId, url, fetchFn, signal) {
  const attempt = async (token) => {
    const auth = { Authorization: 'Badger ' + token };
    if (!redeemedShares.has(shareId)) {
      const r = await fetchFn(`${OD_API}/shares/${shareId}/driveItem?$select=id`, { headers: { ...auth, Prefer: 'autoredeem' }, signal });
      if (!r.ok) return r;
      redeemedShares.add(shareId);
    }
    return fetchFn(url, { headers: auth, signal });
  };
  let resp = await attempt(await badgerToken(fetchFn, signal));
  if (resp.status === 401 || resp.status === 403) {
    resetOneDriveAuthCache();
    resp = await attempt(await badgerToken(fetchFn, signal));
  }
  if (!resp.ok) throw new Error(`OneDrive: HTTP ${resp.status}`);
  return resp.json();
}

// A loose song folder in a shared OneDrive folder (the catalog-sync link
// with #odshare=…&folder=1) -> extractRemoteZip-style [{ name, blob }]
// (.skipped, .stats). Files are listed (sub-folders to FOLDER_MAX_DEPTH)
// and fetched from their pre-authenticated download URLs, 4 at a time.
export async function downloadOneDriveFolder(rawUrl, { skip = null, onProgress = null, signal = null, fetchFn = fetch } = {}) {
  let u;
  try { u = new URL(String(rawUrl ?? '').trim()); } catch { throw new Error('Not a OneDrive link'); }
  const child = u.hostname.toLowerCase() === 'onedrive.live.com' ? oneDriveChild(u) : null;
  if (!child) throw new Error('Not a OneDrive song-folder link');
  throwIfAborted(signal);

  const files = [];
  const walk = async (driveId, itemId, prefix, depth) => {
    let url = `${OD_API}/drives/${encodeURIComponent(driveId)}/items/${encodeURIComponent(itemId)}/children?$top=1000`;
    const subs = [];
    while (url) {
      throwIfAborted(signal);
      const data = await oneDriveShareJson(child.shareId, url, fetchFn, signal);
      for (const c of data?.value || []) {
        const name = String(c?.name || '');
        if (!name) continue;
        if (c.folder) { subs.push(c); continue; }
        files.push({
          relPath: prefix + name, size: Number(c.size) || 0, downloadUrl: c['@content.downloadUrl'] || null,
          driveId: c.parentReference?.driveId || driveId, id: c.id,
        });
        if (files.length > MAX_FOLDER_FILES) throw tooManyFilesError();
      }
      url = data?.['@odata.nextLink'] || null;
    }
    if (depth >= FOLDER_MAX_DEPTH) return;
    for (const s of subs) await walk(s.parentReference?.driveId || driveId, s.id, `${prefix}${s.name}/`, depth + 1);
  };
  await walk(child.driveId, child.itemId, '', 0);

  return downloadFolderFiles(files, {
    skip, onProgress, signal, concurrency: 4,
    fetchFile: async (f, sig) => {
      let dl = f.downloadUrl;
      if (!dl) {
        const item = await oneDriveShareJson(child.shareId, `${OD_API}/drives/${encodeURIComponent(f.driveId)}/items/${encodeURIComponent(f.id)}`, fetchFn, sig);
        dl = item?.['@content.downloadUrl'];
        if (!dl) throw new Error(`OneDrive did not return a download URL for ${f.relPath}`);
      }
      return fetchFn(dl, { signal: sig });
    },
  });
}

// ---- Google Drive (Drive v3 REST API; CORS + Range enabled, needs an API key) ----

const GD_API = 'https://www.googleapis.com/drive/v3/files';

function gdError(message, code) {
  const err = new Error(message);
  if (code) err.code = code;
  return err;
}

const NO_GDRIVE_KEY_MSG = 'Google Drive downloads require a free Drive API key — add one in Sources… or use Open link ↗';

// A failed Drive v3 response -> a readable Error (with .code).
async function gdHttpError(resp, what = 'file') {
  let msg = '';
  let reason = '';
  try {
    const body = await resp.json();
    msg = String(body?.error?.message || '');
    reason = String(body?.error?.errors?.[0]?.reason || body?.error?.status || '');
  } catch { /* not JSON */ }
  const text = `${msg} ${reason}`;
  if (resp.status === 404) return gdError(`Google Drive ${what} not found or not shared publicly`, 'GDRIVE_NOT_FOUND');
  if (resp.status === 403 && /quota|limit|rate/i.test(text)) {
    return gdError('Google Drive download quota exceeded — try again later or use Open link ↗', 'GDRIVE_QUOTA');
  }
  if ((resp.status === 403 || resp.status === 400) && /key|referrer|referer|API_KEY/i.test(text)) {
    return gdError('Google Drive API key rejected for this site — check your key in Sources…', 'GDRIVE_KEY_REJECTED');
  }
  const err = gdError(`Google Drive: HTTP ${resp.status}${msg ? ' — ' + msg : ''}`);
  err.status = resp.status;
  return err;
}

// A Drive file id or link + an API key -> { url (alt=media), name, size }.
// drive.usercontent.google.com rejects cross-site browser fetches (403, no
// CORS headers); the v3 API accepts them.
export async function resolveGoogleDriveDownloadUrl(fileIdOrUrl, apiKey, { fetchFn = fetch, signal = null } = {}) {
  const raw = String(fileIdOrUrl ?? '').trim();
  const fileId = /^https?:/i.test(raw) ? resolveDownloadUrl(raw).fileId : raw;
  if (!fileId) throw gdError('Not a Google Drive file link');
  const key = String(apiKey || '').trim();
  if (!key) throw gdError(NO_GDRIVE_KEY_MSG, 'NO_GDRIVE_KEY');
  const base = `${GD_API}/${encodeURIComponent(fileId)}`;
  const resp = await fetchFn(`${base}?fields=size,name,mimeType&supportsAllDrives=true&key=${encodeURIComponent(key)}`, { signal });
  if (!resp.ok) throw await gdHttpError(resp);
  const meta = await resp.json();
  if (meta?.mimeType === 'application/vnd.google-apps.folder') throw gdError('This Google Drive link is a folder, not a single ZIP file');
  return {
    url: `${base}?alt=media&supportsAllDrives=true&key=${encodeURIComponent(key)}`,
    name: meta?.name || '',
    size: Number(meta?.size) || 0,
  };
}

const GD_FOLDER_MIME = 'application/vnd.google-apps.folder';

// A loose song folder on Drive (folder id, or a /folders/<id> link) + an API
// key -> extractRemoteZip-style [{ name, blob }] (.skipped, .stats). Lists
// the folder (sub-folders to FOLDER_MAX_DEPTH) through the v3 API, skips
// Google Docs/Sheets, and fetches files with alt=media, 4 at a time.
export async function downloadGoogleDriveFolder(folderIdOrUrl, apiKey, { skip = null, onProgress = null, signal = null, fetchFn = fetch } = {}) {
  const raw = String(folderIdOrUrl ?? '').trim();
  const folderId = /^https?:/i.test(raw) ? /\/folders\/([\w-]+)/.exec(raw)?.[1] : raw;
  if (!folderId || !/^[\w-]+$/.test(folderId)) throw gdError('Not a Google Drive folder link');
  const key = String(apiKey || '').trim();
  if (!key) throw gdError(NO_GDRIVE_KEY_MSG, 'NO_GDRIVE_KEY');
  throwIfAborted(signal);

  const files = [];
  const walk = async (id, prefix, depth) => {
    const subs = [];
    let pageToken = '';
    do {
      throwIfAborted(signal);
      const q = encodeURIComponent(`'${id}' in parents and trashed = false`);
      const url = `${GD_API}?q=${q}&fields=nextPageToken,files(id,name,size,mimeType)&pageSize=200` +
        `&supportsAllDrives=true&includeItemsFromAllDrives=true&key=${encodeURIComponent(key)}` +
        (pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '');
      const resp = await fetchFn(url, { signal });
      if (!resp.ok) throw await gdHttpError(resp, 'folder');
      const data = await resp.json();
      for (const f of data?.files || []) {
        const name = String(f?.name || '');
        if (!name || !f.id) continue;
        if (f.mimeType === GD_FOLDER_MIME) { subs.push(f); continue; }
        if (/^application\/vnd\.google-apps\./.test(f.mimeType || '')) continue; // Docs, Sheets, shortcuts …
        files.push({ relPath: prefix + name, size: Number(f.size) || 0, id: f.id });
        if (files.length > MAX_FOLDER_FILES) throw tooManyFilesError();
      }
      pageToken = data?.nextPageToken || '';
    } while (pageToken);
    if (depth >= FOLDER_MAX_DEPTH) return;
    for (const s of subs) await walk(s.id, `${prefix}${s.name}/`, depth + 1);
  };
  await walk(folderId, '', 0);

  return downloadFolderFiles(files, {
    skip, onProgress, signal, concurrency: 4,
    fetchFile: async (f, sig) => {
      const resp = await fetchFn(`${GD_API}/${encodeURIComponent(f.id)}?alt=media&supportsAllDrives=true&key=${encodeURIComponent(key)}`, { signal: sig });
      if (!resp.ok) throw await gdHttpError(resp);
      return resp;
    },
  });
}

// ---- source input ----

// A pasted link -> a catalog source: a Google Sheet, an archive.org item, or
// a JSON catalog / meta-index. overrides (id, name, defaultCharter …) win.
export function parseSourceInput(url, overrides = {}) {
  const raw = String(url ?? '').trim();
  let u;
  try { u = new URL(raw); } catch { u = null; }
  if (!u || !/^https?:$/.test(u.protocol)) throw new Error('Enter a link starting with https://');
  const host = u.hostname.toLowerCase();

  const sheet = host === 'docs.google.com' && /\/spreadsheets\/d\/([\w-]+)/.exec(u.pathname);
  if (sheet) {
    const gid = u.searchParams.get('gid') || /(?:^#|[#&])gid=(\d+)/.exec(u.hash)?.[1] || null;
    const src = {
      id: `sheet-${sheet[1].slice(0, 12)}${gid ? '-' + gid : ''}`, name: 'Google Sheet', type: 'google-sheet',
      spreadsheetId: sheet[1], homepage: raw, enabled: true,
    };
    if (gid) src.gid = gid;
    return { ...src, ...overrides };
  }

  const item = hostIs(host, 'archive.org') && /^\/details\/([^/?#]+)/.exec(u.pathname);
  if (item) {
    const id = decodeURIComponent(item[1]);
    return { id: `ia-${id}`, name: id, type: 'archive-org', item: id, homepage: raw, enabled: true, ...overrides };
  }

  return { id: `json-${hashStr(raw)}`, name: host + u.pathname.replace(/\/$/, ''), type: 'json', url: raw, enabled: true, ...overrides };
}

export function gvizUrl(source) {
  let url = `https://docs.google.com/spreadsheets/d/${source.spreadsheetId}/gviz/tq?tqx=out:json`;
  if (source.gid != null && source.gid !== '') url += `&gid=${encodeURIComponent(source.gid)}`;
  if (source.sheet) url += `&sheet=${encodeURIComponent(source.sheet)}`;
  return url;
}

// ---- entries ----

const LEVEL_KEYS = ['bsc', 'adv', 'ext', 'mas', 'real', 'lv'];
const LEVEL_WORDS = {
  bsc: 'bsc', basic: 'bsc', nov: 'bsc', novice: 'bsc', adv: 'adv', advanced: 'adv', ext: 'ext', extreme: 'ext',
  mas: 'mas', mstr: 'mas', master: 'mas', real: 'real',
};
const LX = { 1: 'bsc', 2: 'adv', 3: 'ext', 4: 'mas', 5: 'real' };
export const PACK_KINDS = ['game', 'album', 'folder', 'pack'];

// Converts an entry's { key: level } map to the XG scale in place.
function xgLevelMap(levels) {
  const keys = Object.keys(levels);
  toXGLevels(keys.map((k) => levels[k])).forEach((v, i) => { levels[keys[i]] = v; });
  return levels;
}

function makeEntry(f, source, order, { hasRelay = false } = {}) {
  const url = f.url ? String(f.url).trim() : '';
  const dl = url ? resolveDownloadUrl(url, f.filename || '', { hasRelay }) : { url: null, direct: false, host: null, reason: 'No download link listed' };
  const levels = {};
  for (const k of LEVEL_KEYS) {
    const n = parseLevel(f.levels?.[k]);
    if (n != null) levels[k] = n;
  }
  xgLevelMap(levels);
  const norm = Object.values(levels).map(normLevel);
  const key = dl.fileId ? 'gd:' + dl.fileId : url || `${f.title}|${f.artist || ''}`;
  const size = parseNumber(f.size);
  let youtube = youtubeId(f.youtube);
  let previewUrl = f.previewUrl ? String(f.previewUrl).trim() || null : null;
  if (previewUrl && youtubeId(previewUrl)) { // a YouTube link in a Preview column: <audio> can't play it
    youtube ||= youtubeId(previewUrl);
    previewUrl = null;
  }
  const pack = String(f.pack ?? '').trim() || null;
  return {
    uid: `${source.id}:${f.id != null && f.id !== '' ? f.id : hashStr(key)}`,
    sourceId: source.id,
    sourceName: source.name || source.id,
    title: String(f.title ?? '').trim(),
    artist: String(f.artist ?? '').trim(),
    charter: String(f.charter || source.defaultCharter || '').trim(),
    bpm: parseNumber(f.bpm),
    levels,
    level: norm.length ? Math.max(...norm) : null,
    genre: String(f.genre ?? '').trim(),
    album: String(f.album ?? '').trim(),
    comment: String(f.comment ?? '').trim(),
    url: url || null,
    downloadUrl: dl.url,
    direct: dl.direct,
    host: dl.host,
    fileId: dl.fileId || null,
    format: dl.format || null,
    reason: dl.reason || null,
    needsRelay: Boolean(dl.needsRelay),
    youtube,
    bannerUrl: f.bannerUrl || null,
    previewUrl,
    homepage: f.homepage || source.homepage || null,
    addedAt: parseDate(f.addedAt),
    order,
    size: size && size > 0 ? size : null,
    filename: f.filename || null,
    folder: String(f.folder ?? '').trim() || (f.filename ? String(f.filename).replace(/\.(?:zip|rar|7z)$/i, '').trim() : '') || null,
    pack,
    packKind: pack ? (PACK_KINDS.includes(f.packKind) ? f.packKind : 'folder') : null,
    noAudio: Boolean(f.noAudio),
  };
}

// Make uids unique within one source (two rows may share a link).
function uniqueUids(entries) {
  const seen = new Map();
  for (const e of entries) {
    const n = seen.get(e.uid) || 0;
    seen.set(e.uid, n + 1);
    if (n) e.uid += `~${n + 1}`;
  }
  return entries;
}

// ---- Google Sheets (gviz) ----

function unwrapGviz(text) {
  const s = String(text ?? '');
  if (/^\s*</.test(s)) {
    const err = new Error('Google Sheets sent a web page — the sheet is probably not shared publicly');
    err.code = 'HTML_RESPONSE';
    throw err;
  }
  const at = s.indexOf('setResponse(');
  const body = at >= 0 ? s.slice(at + 'setResponse('.length, s.lastIndexOf(')')) : s;
  try { return JSON.parse(body); } catch { throw new Error('Not a Google Sheets response'); }
}

const INST_RE = /drum|ドラム|\bdm\b|guitar|ギター|\bgf\b|\bgt\b|bass|ベース/;

function instrumentOf(t) {
  if (/drum|ドラム|\bdm\b/.test(t)) return 'drum';
  if (/guitar|ギター|\bgf\b|\bgt\b/.test(t)) return 'guitar';
  if (/bass|ベース/.test(t)) return 'bass';
  return null;
}

// What a header cell names: { role, key?, inst? } or null.
function classifyHeader(raw) {
  const t = String(raw ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
  if (!t) return null;
  const inst = instrumentOf(t);
  // Furukon-style slots: L1..L5 / L1Level / L1Dlevel, each with an L1Label
  // naming the difficulty (Basic, Advanced …) per row.
  let m = /^l([1-5])(?: ?d?(?:level|lv))?$/.exec(t);
  if (m) return { role: 'level', key: LX[m[1]], inst, slot: m[1] };
  m = /^l([1-5]) ?label$/.exec(t);
  if (m) return { role: 'slotLabel', slot: m[1] };
  if (/youtube|^yt$|動画|^video/.test(t)) return { role: 'youtube' };
  if (/preview|試聴/.test(t)) return { role: 'preview' };
  if (/banner|preimage|jacket|画像|^image$/.test(t)) return { role: 'banner' };
  if (/^(?:dir|directory|folder|フォルダ)/.test(t)) return { role: 'directory' };
  if (/download|^dl\b|ダウンロード|^links?$|^url$|リンク/.test(t)) return { role: 'download' };
  if (/bpm|tempo/.test(t)) return { role: 'bpm' };
  m = /\b(bsc|basic|nov|novice|adv|advanced|ext|extreme|mas|mstr|master|real)\b/.exec(t);
  if (m) return { role: 'level', key: LEVEL_WORDS[m[1]], inst };
  if (/\b(?:level|lv)\b|難易度|レベル|difficulty/.test(t)) return { role: 'level', key: 'lv', inst };
  if (/title|曲名|タイトル|^song(?: name)?$|^name$|楽曲/.test(t)) return { role: 'title' };
  if (/artist|アーティスト|歌手|^band$/.test(t)) return { role: 'artist' };
  if (/charter|creator|author|made by|作者|制作|製作/.test(t)) return { role: 'charter' };
  if (/genre|ジャンル|category/.test(t)) return { role: 'genre' };
  if (/comment|remark|note|備考|コメント|memo|メモ/.test(t)) return { role: 'comment' };
  if (/date|added|updated|upload|日付|更新|公開|投稿/.test(t)) return { role: 'date' };
  return null;
}

const cellVal = (c) => (c ? (c.v ?? c.f ?? '') : '');
const cellText = (c) => String(cellVal(c)).trim();
const cellStrings = (c) => (c ? [c.v, c.f].filter((x) => typeof x === 'string') : []);

// Instrument group labels from a row above the header (merged cells: the
// label sits in the first cell and carries to the right).
function groupPrefixes(row, width) {
  const out = [];
  let cur = '';
  for (let j = 0; j < width; j++) {
    const t = row ? cellText(row[j]) : '';
    if (t) cur = INST_RE.test(t.normalize('NFKC').toLowerCase()) ? t : '';
    out.push(cur);
  }
  return out;
}

// Column index per role; levels per key, Drum columns first, never Guitar/Bass.
// A bare level header carries the instrument of the level column just before
// it ("Drum BSC, ADV, EXT, MSTR, Guitar BSC, ADV …"); for each key the first
// matching column wins. slotLabels: L1Label..L5Label column per slot.
function mapColumns(heads) {
  const col = { slotLabels: {}, levelSlots: {} };
  const levelCols = {};
  let carry = null;
  heads.forEach((h, j) => {
    if (h?.role !== 'level') carry = null;
    if (!h) return;
    if (h.role === 'level') {
      const inst = h.inst || carry;
      carry = inst;
      (levelCols[h.key] ||= []).push({ j, inst, slot: h.slot });
    } else if (h.role === 'slotLabel') {
      col.slotLabels[h.slot] ??= j;
    } else if (col[h.role] == null) col[h.role] = j;
  });
  const hasDrum = Object.values(levelCols).some((l) => l.some((c) => c.inst === 'drum'));
  col.levels = {};
  for (const [key, list] of Object.entries(levelCols)) {
    const pick = list.find((c) => (hasDrum ? c.inst === 'drum' : !c.inst));
    if (!pick) continue;
    col.levels[key] = pick.j;
    if (pick.slot) col.levelSlots[key] = pick.slot;
  }
  return col;
}

// "Basic" / "ADVANCED" / "Master" … -> level key, or null.
function labelKey(text) {
  const m = /\b(bsc|basic|nov|novice|adv|advanced|ext|extreme|mas|mstr|master|real)\b/
    .exec(String(text ?? '').normalize('NFKC').toLowerCase());
  return m ? LEVEL_WORDS[m[1]] : null;
}

const DRIVE_RE = /drive\.google\.com|drive\.usercontent\.google\.com/;
const ZIP_RE = /\.zip(?:[?#]|$)/i;
const FILE_HOST_RE = /mega\.(?:nz|co\.nz)|mediafire\.com|dropbox\.com|1drv\.ms|onedrive\.live\.com|archive\.org\/download|getuploader\.com|rakuten-drive\.com/;

function assetUrl(source, directory, file) {
  if (!file) return null;
  if (/^https?:\/\//i.test(file)) return file;
  if (!source.assetBaseUrl || !directory) return null;
  return source.assetBaseUrl + encodeURIComponent(directory) + '/' + encodeURIComponent(file);
}

// The row's download link: the download cell when it holds a URL, else
// (rich-text "Click Here" cells lose their link in gviz) any Drive / .zip /
// file-host link elsewhere in the row.
function rowDownload(row, col, source, directory) {
  const dlCell = col.download != null ? row[col.download] : null;
  for (const s of cellStrings(dlCell)) {
    const u = allUrls(s)[0];
    if (u) return u;
  }
  const file = cellText(dlCell);
  if (/\.zip$/i.test(file)) {
    const u = assetUrl(source, directory, file);
    if (u) return u;
  }
  const urls = row.flatMap(cellStrings).flatMap(allUrls).filter((u) => !YT_RE.test(u));
  return urls.find((u) => DRIVE_RE.test(u)) || urls.find((u) => ZIP_RE.test(u)) || urls.find((u) => FILE_HOST_RE.test(u)) || null;
}

// gviz JSON (google.visualization.Query.setResponse(...)) -> CatalogEntry[].
// The header row is found among the column labels and the first 10 rows
// (some sheets have a banner row first); a row of instrument group labels
// above it ("Drum" over BSC/ADV/EXT/MAS) is honoured.
export function parseGvizResponse(text, source = {}, { hasRelay = false } = {}) {
  const data = unwrapGviz(text);
  if (data.status === 'error') {
    throw new Error('Google Sheets: ' + ((data.errors || []).map((e) => e.detailed_message || e.message).join('; ') || 'error'));
  }
  const table = data.table || {};
  const cols = table.cols || [];
  const rawRows = (table.rows || []).map((r) => r?.c || []);
  const width = Math.max(cols.length, ...rawRows.map((r) => r.length), 0);
  const rows = rawRows.map((c) => Array.from({ length: width }, (_, j) => c[j] || null));
  const labelRow = Array.from({ length: width }, (_, j) => ({ v: cols[j]?.label || '' }));

  let best = null;
  const candidates = [{ idx: -1, cells: labelRow }, ...rows.slice(0, 10).map((cells, idx) => ({ idx, cells }))];
  for (const c of candidates) {
    const roles = c.cells.map((cell) => classifyHeader(cellText(cell)));
    if (!roles.some((r) => r?.role === 'title')) continue;
    const distinct = new Set(roles.filter(Boolean).map((r) => (r.role === 'level' ? 'level:' + r.key : r.role))).size;
    if (distinct >= 2 && (!best || distinct > best.distinct)) best = { ...c, distinct };
  }
  if (!best) throw new Error('Could not find the header row (Title, Artist …) in this sheet');

  const groupRow = best.idx > 0 ? rows[best.idx - 1] : best.idx === 0 ? labelRow : null;
  const groups = groupPrefixes(groupRow, width);
  const headTexts = best.cells.map(cellText);
  const heads = headTexts.map((t, j) => classifyHeader(t && groups[j] ? `${groups[j]} ${t}` : t));
  const col = mapColumns(heads);
  const headerTitle = normalizeForSearch(headTexts[col.title]);

  let body = rows.slice(best.idx + 1);
  if (source.reverseOrder) body = body.reverse();
  const entries = [];
  for (const row of body) {
    const get = (role) => (col[role] != null ? row[col[role]] : null);
    const title = cellText(get('title'));
    if (!title || normalizeForSearch(title) === headerTitle) continue; // blank or repeated header
    const directory = cellText(get('directory'));
    const levels = {};
    for (const [key, j] of Object.entries(col.levels)) {
      // A slot's label (L1Label "Extreme") names its difficulty on this row.
      const slot = col.levelSlots[key];
      const labelCol = slot ? col.slotLabels[slot] : null;
      const k = (labelCol != null && labelKey(cellText(row[labelCol]))) || key;
      if (parseLevel(levels[k]) == null) levels[k] = cellVal(row[j]);
    }
    let youtube = null;
    for (const s of [...cellStrings(get('youtube')), ...row.flatMap(cellStrings)]) {
      youtube = youtubeId(s);
      if (youtube && (s === cellText(get('youtube')) || YT_RE.test(s))) break;
      youtube = null;
    }
    const url = rowDownload(row, col, source, directory);
    const dlText = cellText(get('download'));
    entries.push(makeEntry({
      title,
      artist: cellText(get('artist')),
      charter: cellText(get('charter')),
      bpm: cellVal(get('bpm')),
      levels,
      genre: cellText(get('genre')),
      comment: cellText(get('comment')),
      url,
      filename: /^[^/\\]+\.(?:zip|rar|7z)$/i.test(dlText) ? dlText : null,
      folder: directory,
      youtube,
      bannerUrl: assetUrl(source, directory, cellText(get('banner'))),
      previewUrl: assetUrl(source, directory, cellText(get('preview'))),
      addedAt: cellVal(get('date')) || null,
    }, source, entries.length, { hasRelay }));
  }
  return uniqueUids(entries);
}

// ---- JSON catalogs ----

function jsonLevels(lv) {
  const levels = {};
  const put = (label, v) => {
    const h = classifyHeader(label);
    const key = h?.role === 'level' && (!h.inst || h.inst === 'drum') ? h.key : null;
    if (key && levels[key] == null) levels[key] = v;
  };
  if (Array.isArray(lv)) {
    lv.forEach((v, i) => {
      if (v && typeof v === 'object') put(v.label || v.name || LX[i + 1], v.level ?? v.value);
      else if (LX[i + 1]) levels[LX[i + 1]] = v;
    });
  } else if (lv && typeof lv === 'object') {
    for (const [k, v] of Object.entries(lv)) put(k, v);
  } else if (lv != null) {
    levels.lv = lv;
  }
  return levels;
}

function jsonSong(s, defaults = {}) {
  return {
    id: s.id,
    title: s.title ?? s.name,
    artist: s.artist,
    charter: s.charter || s.creator || s.author || defaults.charter,
    bpm: s.bpm,
    levels: jsonLevels(s.levels ?? s.level ?? s.dlevel),
    genre: s.genre,
    album: s.album,
    comment: s.comment ?? s.note ?? s.description,
    url: s.url || s.download || s.downloadUrl || s.dl,
    filename: s.filename || s.file,
    folder: s.folder || s.directory,
    youtube: s.youtube || s.youtubeId || s.video,
    bannerUrl: s.bannerUrl || s.banner,
    previewUrl: s.previewUrl || s.preview,
    homepage: s.homepage || defaults.homepage,
    addedAt: s.addedAt ?? s.added ?? s.date ?? s.updated,
    size: s.size,
    pack: s.pack,
    packKind: s.packKind,
    noAudio: Boolean(s.noAudio),
  };
}

function sourceDef(s) {
  if (!s || typeof s !== 'object') return null;
  let def;
  if (s.type) def = { ...s };
  else if (s.spreadsheetId) def = { type: 'google-sheet', ...s };
  else if (s.item) def = { type: 'archive-org', ...s };
  else if (s.url) {
    try { def = parseSourceInput(s.url, s); } catch { return null; }
  } else return null;
  def.id ||= `${def.type}-${hashStr(JSON.stringify(s))}`;
  def.name ||= def.id;
  def.enabled ??= true;
  return def;
}

// A JSON catalog -> { kind: 'meta-index', sources } for { sources: [...] },
// else { kind: 'songs', entries } for { songs: [...] }, a bare [...], or a
// multi-charter index { charters: [{ name, homepage, songs }] } (also mixed
// with top-level songs that name their own charter).
export function parseJsonCatalog(data, source = {}, { hasRelay = false } = {}) {
  if (data && !Array.isArray(data) && Array.isArray(data.sources)) {
    return { kind: 'meta-index', name: data.name || null, sources: data.sources.map(sourceDef).filter(Boolean) };
  }
  const raw = [];
  const topDefaults = { charter: data?.charter, homepage: data?.homepage };
  const songs = Array.isArray(data) ? data : Array.isArray(data?.songs) ? data.songs : [];
  for (const s of songs) raw.push([s, topDefaults]);
  for (const c of Array.isArray(data?.charters) ? data.charters : []) {
    for (const s of c.songs || []) raw.push([s, { charter: c.name || topDefaults.charter, homepage: c.homepage || topDefaults.homepage }]);
  }
  const entries = [];
  for (const [s, defaults] of raw) {
    if (!s || typeof s !== 'object' || !(s.title ?? s.name)) continue;
    entries.push(makeEntry(jsonSong(s, defaults), source, entries.length, { hasRelay }));
  }
  return { kind: 'songs', name: data?.name || null, entries: uniqueUids(entries) };
}

// ---- archive.org ----

// https://archive.org/metadata/<item> -> one entry per .zip / .7z / .rar
// file. "Creator/Artist - Title.zip": the folder is the charter.
export function parseArchiveOrgMetadata(meta, source = {}, { hasRelay = false } = {}) {
  const item = meta?.metadata?.identifier || source.item;
  if (!item) throw new Error('Not an archive.org item');
  let creator = meta?.metadata?.creator;
  if (Array.isArray(creator)) creator = creator[0];
  const entries = [];
  for (const f of meta?.files || []) {
    const name = String(f?.name || '');
    if (!/\.(zip|7z|rar)$/i.test(name)) continue;
    const parts = name.split('/').filter(Boolean);
    const base = parts[parts.length - 1].replace(/\.(zip|7z|rar)$/i, '');
    const folder = parts.length > 1 ? parts[parts.length - 2] : '';
    const m = /^(.+?)\s+-\s+(.+)$/.exec(base);
    entries.push(makeEntry({
      id: hashStr(name),
      title: m ? m[2] : base,
      artist: m ? m[1] : '',
      charter: folder || creator || source.defaultCharter || '',
      url: `https://archive.org/download/${encodeURIComponent(item)}/${parts.map(encodeURIComponent).join('/')}`,
      filename: parts[parts.length - 1],
      homepage: `https://archive.org/details/${encodeURIComponent(item)}`,
      addedAt: f.mtime != null ? Number(f.mtime) : null,
      size: f.size,
    }, source, entries.length, { hasRelay }));
  }
  return uniqueUids(entries);
}

// ---- fetching ----

function notHtml(resp, what) {
  if (/^\s*text\/html/i.test(resp.headers.get('Content-Type') || '')) {
    const err = new Error(`${what} sent a web page instead of data — it is probably private or moved`);
    err.code = 'HTML_RESPONSE';
    throw err;
  }
}

async function fetchSource(source, fetchFn, signal, depth, hasRelay) {
  const fetchedAt = Date.now();
  const get = async (url, what) => {
    const resp = await fetchFn(url, { signal });
    if (!resp.ok) {
      const err = new Error(`${what}: HTTP ${resp.status}`);
      err.status = resp.status;
      throw err;
    }
    notHtml(resp, what);
    return resp;
  };
  const name = source.name || source.id;

  if (source.type === 'google-sheet') {
    const resp = await get(gvizUrl(source), name);
    return { entries: parseGvizResponse(await resp.text(), source, { hasRelay }), fetchedAt };
  }
  if (source.type === 'archive-org') {
    const resp = await get(`https://archive.org/metadata/${encodeURIComponent(source.item)}`, name);
    return { entries: parseArchiveOrgMetadata(await resp.json(), source, { hasRelay }), fetchedAt };
  }
  if (source.type === 'json') {
    let data;
    try {
      const resp = await get(source.url, name);
      data = await resp.json();
    } catch (e) {
      // An optional index that isn't published (yet) is simply empty.
      if (source.optional && !signal?.aborted && e?.name !== 'AbortError') return { entries: [], fetchedAt, missing: true };
      throw e;
    }
    const parsed = parseJsonCatalog(data, source, { hasRelay });
    if (parsed.kind !== 'meta-index') return { entries: parsed.entries, fetchedAt };
    const entries = [];
    let sourceCount = 0;
    const errors = [];
    for (const child of parsed.sources) {
      if (child.enabled === false || depth >= 1) continue; // no nested meta-indexes
      try {
        const r = await fetchSource(child, fetchFn, signal, depth + 1, hasRelay);
        entries.push(...r.entries);
        sourceCount++;
      } catch (e) {
        if (signal?.aborted) throw e;
        errors.push({ sourceId: child.id, message: e?.message || String(e) });
      }
    }
    return { entries, fetchedAt, sourceCount, metaSources: parsed.sources, errors };
  }
  throw new Error(`Unknown catalog source type "${source.type}"`);
}

// Fetch and parse one source -> { entries, fetchedAt, sourceCount?, metaSources? }.
export function fetchCatalogSource(source, { fetchFn = fetch, signal = null, hasRelay = false } = {}) {
  return fetchSource(source, fetchFn, signal, 0, hasRelay);
}

// ---- browsing ----

const charterKey = (s) => normalizeForSearch(s).trim();

// [{ name, count }] by name.
export function distinctCharters(entries) {
  const by = new Map();
  for (const e of entries || []) {
    if (!e.charter) continue;
    const k = charterKey(e.charter);
    const c = by.get(k);
    if (c) c.count++;
    else by.set(k, { name: e.charter, count: 1 });
  }
  return [...by.values()].sort((a, b) => coll.compare(a.name, b.name));
}

// Title key: width/kana/case folded, chart difficulty suffix dropped
// ("Song (EXTREME)"), spaces and punctuation removed.
export function songKey(s) {
  return normalizeForSearch(String(s || '')
    .replace(/\s*[([（【][^)\]）】]*\b(?:bsc|basic|adv|advanced|ext|extreme|mas|master|real|novice)\b[^)\]）】]*[)\]）】]\s*$/i, ''))
    .replace(/[\s\p{P}\p{S}]+/gu, '');
}

function linkKey(url) {
  if (!url) return null;
  const r = resolveDownloadUrl(url);
  return r.fileId ? 'gd:' + r.fileId : String(url).trim().replace(/\/+$/, '');
}

// Two songs' catalog records ({ uid, url }) name different catalog charts: both
// say where they came from, and neither the uid nor the link agrees.
export function isOtherCatalogChart(a, b) {
  if (!(a?.uid || a?.url) || !(b?.uid || b?.url)) return false;
  if (a.uid && a.uid === b.uid) return false;
  return !a.url || linkKey(a.url) !== linkKey(b.url);
}

// Index the library's songs for isEntryInstalled. Songs imported from the
// catalog carry catalog: { uid, url } and match only on those; others (file
// imports) match on title + artist. Two charters' charts of one song are
// different downloads.
export function buildInstalledMatcher(songs) {
  const m = { uids: new Set(), links: new Set(), pairs: new Set(), titles: new Set(), titlesNoArtist: new Set() };
  for (const s of songs || []) {
    const c = s.catalog || {};
    if (c.uid) m.uids.add(c.uid);
    for (const u of [c.url, c.downloadUrl]) { const k = linkKey(u); if (k) m.links.add(k); }
    if (c.uid || c.url || c.downloadUrl) continue;
    const artist = songKey(s.artist);
    for (const t of [s.title, ...(s.dtxs || []).map((d) => d.title)]) {
      const k = songKey(t);
      if (!k) continue;
      m.titles.add(k);
      m.pairs.add(k + '\u0000' + artist);
      if (!artist) m.titlesNoArtist.add(k);
    }
  }
  return m;
}

export function isEntryInstalled(entry, matcher) {
  if (!matcher || !entry) return false;
  if (entry.uid && matcher.uids.has(entry.uid)) return true;
  for (const u of [entry.url, entry.downloadUrl]) {
    const k = linkKey(u);
    if (k && matcher.links.has(k)) return true;
  }
  const t = songKey(entry.title);
  if (!t) return false;
  const a = songKey(entry.artist);
  if (matcher.pairs.has(t + '\u0000' + a)) return true;
  if (!a) return matcher.titles.has(t);
  return matcher.titlesNoArtist.has(t);
}

const optNum = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));

// ---- packs (a game release, an album, a charter's folder, a pack post) ----

// Name key: width/kana/case folded, spaces and punctuation removed.
const nameKey = (s) => normalizeForSearch(String(s || '')).replace(/[\s\p{P}\p{S}]+/gu, '') || String(s || '').trim().toLowerCase();

// The pack an entry ships in -> { id, label, kind }, or null.
// An explicit pack (tools/catalog-sync) is scoped by source, so two charters' generic folder
// names ("Anime", "Requests") never collide while one source's folders group together;
// otherwise the album (with its artist; kind 'album'), across sources.
export function packKeyOf(entry) {
  if (!entry) return null;
  const pack = String(entry.pack ?? '').trim();
  if (pack) {
    const kind = PACK_KINDS.includes(entry.packKind) ? entry.packKind : 'folder';
    return { id: `p:${entry.sourceId || ''}:${nameKey(pack)}`, label: pack, kind };
  }
  const album = String(entry.album ?? '').trim();
  if (album) {
    const artist = String(entry.artist ?? '').trim();
    return { id: `a:${nameKey(artist)}:${nameKey(album)}`, label: artist ? `${artist} — ${album}` : album, kind: 'album' };
  }
  return null;
}

const shared = (cur, v) => (cur === undefined ? v || '' : cur === (v || '') ? cur : '');

export const archiveKey = (e) => linkKey(e?.downloadUrl || e?.url);

// One entry per archive, first wins, order kept: several songs packed in one ZIP download once.
export function dedupeDownloadList(entries) {
  const seen = new Set();
  const out = [];
  for (const e of entries || []) {
    const k = archiveKey(e);
    if (k) {
      if (seen.has(k)) continue;
      seen.add(k);
    }
    out.push(e);
  }
  return out;
}

// Multi-song packs: Map<id, { id, label, kind, sourceId, charter, entries, totalCount,
// directCount, totalBytes, archiveCount, sharedArchive, sampleTitles }> (sourceId / charter: ''
// when the pack spans several). One pass. totalBytes counts each archive once; archiveCount is
// the distinct direct-download archives (sharedArchive: the whole pack is one ZIP).
// An album-only pack (no explicit pack) needs 2 different songs: two charters' charts of one
// single are versions, not an album.
export function buildPacks(entries) {
  const all = new Map();
  const songs = new Map(); // album pack id -> Set of song keys
  const extra = new Map(); // pack id -> { sized: Set, archives: Set, titles: Set }
  for (const e of entries || []) {
    const k = packKeyOf(e);
    if (!k) continue;
    let p = all.get(k.id);
    let x = extra.get(k.id);
    if (!p) {
      p = {
        ...k, sourceId: undefined, charter: undefined, entries: [], totalCount: 0, directCount: 0, totalBytes: 0,
        archiveCount: 0, sharedArchive: false, sampleTitles: [],
      };
      all.set(k.id, p);
      extra.set(k.id, (x = { sized: new Set(), archives: new Set(), titles: new Set() }));
    }
    if (k.id.startsWith('a:')) {
      if (!songs.has(k.id)) songs.set(k.id, new Set());
      songs.get(k.id).add(songKey(e.title));
    }
    p.entries.push(e);
    p.totalCount++;
    const ak = archiveKey(e);
    if (e.direct && e.downloadUrl) {
      p.directCount++;
      if (ak) x.archives.add(ak);
    }
    if (e.size > 0 && !(ak && x.sized.has(ak))) {
      if (ak) x.sized.add(ak);
      p.totalBytes += e.size;
    }
    const title = String(e.title || '').trim();
    if (title && p.sampleTitles.length < 3) {
      const tk = songKey(title) || title;
      if (!x.titles.has(tk)) { x.titles.add(tk); p.sampleTitles.push(title); }
    }
    p.sourceId = shared(p.sourceId, e.sourceId);
    p.charter = shared(p.charter, e.charter);
  }
  const out = new Map();
  for (const [id, p] of all) {
    if (p.totalCount < 2 || (songs.has(id) && songs.get(id).size < 2)) continue;
    p.archiveCount = extra.get(id).archives.size;
    p.sharedArchive = p.totalCount >= 2 && p.archiveCount === 1;
    out.set(id, p);
  }
  return out;
}

export const PACK_SORTS = ['songs', 'name', 'charter', 'size'];
const byLabel = (a, b) => coll.compare(a.label, b.label);
const PACK_SORTERS = {
  songs: (a, b) => b.totalCount - a.totalCount || byLabel(a, b),
  name: byLabel,
  charter: (a, b) => (!a.charter - !b.charter) || coll.compare(a.charter || '', b.charter || '') || byLabel(a, b),
  size: (a, b) => (!(a.totalBytes > 0) - !(b.totalBytes > 0)) || (b.totalBytes || 0) - (a.totalBytes || 0) || byLabel(a, b),
};

// Packs (from buildPacks) for the pack browser: filtered by kind and query (pack label,
// charter, or any song's title / artist), with live library status, sorted.
// -> [{ ...pack, installedCount, remainingCount, remainingArchives, remainingEntries }]
export function filterPacks(packs, { query = '', kind = '', sort = 'songs', matcher = null } = {}) {
  const list = packs instanceof Map ? [...packs.values()] : [...(packs || [])];
  const q = normalizeForSearch(String(query || '')).trim();
  const has = (s) => Boolean(s) && normalizeForSearch(String(s)).includes(q);
  const out = [];
  for (const p of list) {
    if (kind && p.kind !== kind) continue;
    if (q && !has(p.label) && !has(p.charter) && !p.entries.some((e) => has(e.title) || has(e.artist))) continue;
    let installedCount = 0;
    const remainingEntries = [];
    for (const e of p.entries) {
      if (matcher && isEntryInstalled(e, matcher)) installedCount++;
      else if (e.direct && e.downloadUrl) remainingEntries.push(e);
    }
    out.push({
      ...p, installedCount, remainingCount: remainingEntries.length,
      remainingArchives: dedupeDownloadList(remainingEntries).length, remainingEntries,
    });
  }
  return out.sort(PACK_SORTERS[sort] || PACK_SORTERS.songs);
}

// ---- sorting ----

export const CATALOG_SORT_DIRS = {
  newest: 'desc', relevance: 'desc', level: 'desc', rating: 'desc', title: 'asc', artist: 'asc', charter: 'asc', pack: 'asc', bpm: 'asc',
};
export const defaultSortDir = (sort) => CATALOG_SORT_DIRS[sort] || 'desc';

// Missing values (null, '') sort last in either direction.
function byNum(a, b, s) {
  const an = a == null || !Number.isFinite(a), bn = b == null || !Number.isFinite(b);
  if (an || bn) return an === bn ? 0 : an ? 1 : -1;
  return s * (a - b);
}
function byText(a, b, s) {
  const an = !a, bn = !b;
  if (an || bn) return an === bn ? 0 : an ? 1 : -1;
  return s * coll.compare(a, b);
}
const byTitle = (a, b) => coll.compare(a.title, b.title) || coll.compare(a.artist, b.artist);
const byOrder = (a, b) => (a.order ?? 0) - (b.order ?? 0);
const packLabel = (e) => packKeyOf(e)?.label || '';
// Rating tiers: desc = stem (0), audio-rated full-mix (1), static / unrated (2);
// asc = full-mix (0), stem (1), static / unrated (2). Static / unrated always sorts last.
const isStemRated = (e) => e.quality?.mode === 'stem';
const isFullMixRated = (e) => e.quality?.mode === 'full-mix' && e.quality.score != null;
const ratingTier = (e, s) => (isStemRated(e) ? (s < 0 ? 0 : 1) : isFullMixRated(e) ? (s < 0 ? 1 : 0) : 2);
const stemValue = (e) => (e.quality.craft ?? 0) * 0.75 + (e.quality.integrity ?? 0) * 0.25;

// sort -> (a, b, s) comparator; s = 1 ascending, -1 descending.
const CATALOG_SORTS = {
  newest: (a, b, s) => byNum(a.addedAt || null, b.addedAt || null, s) || byOrder(a, b),
  title: (a, b, s) => byText(a.title, b.title, s) || byText(a.artist, b.artist, s),
  artist: (a, b, s) => byText(a.artist, b.artist, s) || byTitle(a, b),
  charter: (a, b, s) => byText(a.charter, b.charter, s) || byTitle(a, b),
  level: (a, b, s) => byNum(a.level, b.level, s) || byTitle(a, b),
  bpm: (a, b, s) => byNum(a.bpm, b.bpm, s) || byTitle(a, b),
  rating: (a, b, s) => {
    const ta = ratingTier(a, s), tb = ratingTier(b, s);
    if (ta !== tb) return ta - tb;
    if (isStemRated(a)) return s * (stemValue(a) - stemValue(b)) || byTitle(a, b);
    if (isFullMixRated(a)) return s * (a.quality.score - b.quality.score) || byTitle(a, b);
    return byTitle(a, b);
  },
  pack: (a, b, s) => byText(packLabel(a), packLabel(b), s) || coll.compare(a.sourceId || '', b.sourceId || '') || byOrder(a, b) || byTitle(a, b),
};
export const CATALOG_SORT_KEYS = ['newest', 'relevance', 'title', 'artist', 'charter', 'level', 'bpm', 'rating', 'pack'];

function sortCatalog(list, sort, dir, scores) {
  const s = (dir === 'asc' || dir === 'desc' ? dir : defaultSortDir(sort)) === 'asc' ? 1 : -1;
  const key = CATALOG_SORTS[sort] ? sort : 'newest';
  let base = CATALOG_SORTS[key];
  if (key === 'pack') {
    // Decorate once: the pack label is derived, not stored.
    const labels = new Map(list.map((e) => [e, packLabel(e)]));
    base = (a, b, d) => byText(labels.get(a), labels.get(b), d) || coll.compare(a.sourceId || '', b.sourceId || '') || byOrder(a, b) || byTitle(a, b);
  }
  if (!scores) return list.sort((a, b) => base(a, b, s));
  // 'relevance': by score in the chosen direction (desc = best first), ties newest first.
  // Auto-relevance (a query under the default sort): best first, ties by that sort.
  if (sort === 'relevance') return list.sort((a, b) => s * (scores.get(a) - scores.get(b)) || CATALOG_SORTS.newest(a, b, -1));
  return list.sort((a, b) => scores.get(b) - scores.get(a) || base(a, b, s));
}

// ---- grouping ----

const DIFFICULTY_TIERS = [
  { key: 'beginner', label: 'Beginner (0–3)', max: 3 },
  { key: 'intermediate', label: 'Intermediate (3–5)', max: 5 },
  { key: 'advanced', label: 'Advanced (5–7)', max: 7 },
  { key: 'expert', label: 'Expert (7–8.5)', max: 8.5 },
  { key: 'master', label: 'Master (8.5+)', max: Infinity },
];
const UNRATED = { key: 'unrated', label: 'Unrated' };

export function difficultyTier(level) {
  if (level == null || !Number.isFinite(Number(level))) return UNRATED;
  return DIFFICULTY_TIERS.find((t) => Number(level) < t.max) || DIFFICULTY_TIERS[DIFFICULTY_TIERS.length - 1];
}

// 0.5-wide level bucket: lv-0 (0.00–0.49) … lv-19 (9.50–10.00), clamped to 0–10.
export function difficultyHalfStep(level) {
  if (level == null || !Number.isFinite(Number(level))) return { key: 'unrated', label: 'Unrated' };
  const lv = Math.max(0, Math.min(10, Number(level)));
  const idx = Math.min(19, Math.floor(lv * 2));
  const lo = (idx * 0.5).toFixed(2);
  const hi = idx === 19 ? '10.00' : (idx * 0.5 + 0.49).toFixed(2);
  return { key: `lv-${idx}`, label: `Lv ${lo}–${hi}` };
}

export const CATALOG_GROUPS = ['', 'pack', 'album', 'artist', 'song', 'charter', 'genre', 'level05', 'difficulty'];

// entry -> { key, label, kind } of its group; key '' is the "none" bucket.
const GROUPERS = {
  pack: (e) => {
    const k = packKeyOf(e);
    return k ? { key: k.id, label: k.label, kind: k.kind } : { key: '', label: 'No pack / folder', kind: 'pack' };
  },
  album: (e) => {
    const album = String(e.album ?? '').trim();
    if (!album) return { key: '', label: 'No album', kind: 'album' };
    const artist = String(e.artist ?? '').trim();
    return { key: `${nameKey(artist)}\u0000${nameKey(album)}`, label: artist ? `${album} — ${artist}` : album, kind: 'album' };
  },
  artist: (e) => (e.artist ? { key: nameKey(e.artist), label: e.artist, kind: 'artist' } : { key: '', label: 'Unknown artist', kind: 'artist' }),
  song: (e) => {
    const t = songKey(e.title);
    if (!t) return { key: '', label: 'Untitled', kind: 'song' };
    return { key: `${t}\u0000${songKey(e.artist)}`, label: e.artist ? `${e.title} — ${e.artist}` : e.title, kind: 'song' };
  },
  charter: (e) => (e.charter ? { key: charterKey(e.charter), label: e.charter, kind: 'charter' } : { key: '', label: 'Unknown charter', kind: 'charter' }),
  genre: (e) => (e.genre ? { key: nameKey(e.genre), label: e.genre, kind: 'genre' } : { key: '', label: 'No genre / game', kind: 'genre' }),
  level05: (e) => {
    const t = difficultyHalfStep(e.level);
    return { key: t.key, label: t.label, kind: 'difficulty' };
  },
  difficulty: (e) => {
    const t = difficultyTier(e.level);
    return { key: t.key, label: t.label, kind: 'difficulty' };
  },
};

// Filtered + sorted entries -> [{ key, label, kind, downloadableCount, installedCount,
// totalBytes, entries }]. Entries keep their order inside a group; groups follow their first
// entry (so the active sort decides), the "none" bucket last. Difficulty tiers keep their
// canonical order (Beginner → Master, reversed for sortDir 'desc'), Unrated last; so do
// the 0.5-step buckets (level05: lv-0 → lv-19).
// groupBy '' -> one flat group (key '') of everything.
export function groupCatalogEntries(entries, groupBy = '', matcher = null, { sortDir = 'asc' } = {}) {
  const list = entries || [];
  const make = (g) => ({ key: g.key, label: g.label, kind: g.kind, downloadableCount: 0, installedCount: 0, totalBytes: 0, entries: [] });
  const grouper = GROUPERS[groupBy];
  const groups = new Map();
  for (const e of list) {
    const g = grouper ? grouper(e) : { key: '', label: 'All songs', kind: '' };
    let out = groups.get(g.key);
    if (!out) groups.set(g.key, (out = make(g)));
    out.entries.push(e);
    const installed = isEntryInstalled(e, matcher);
    if (installed) out.installedCount++;
    else if (e.direct && e.downloadUrl) out.downloadableCount++;
    if (e.size > 0) out.totalBytes += e.size;
  }
  let out = [...groups.values()];
  if (groupBy === 'difficulty' || groupBy === 'level05') {
    const order = groupBy === 'level05'
      ? Array.from({ length: 20 }, (_, i) => `lv-${i}`)
      : DIFFICULTY_TIERS.map((t) => t.key);
    if (sortDir === 'desc') order.reverse();
    order.push(UNRATED.key);
    out.sort((a, b) => order.indexOf(a.key) - order.indexOf(b.key));
  } else if (grouper) {
    out = [...out.filter((g) => g.key !== ''), ...out.filter((g) => g.key === '')];
  }
  return out;
}

// CI indexes (search-index.json, quality.json) key community.json songs by their bare id
// ('furukon:1AbC'); parseJsonCatalog prefixes the source id ('community:furukon:1AbC').
const uidKeyed = (map, e) => map[e.uid] ?? map[String(e.uid || '').replace(/^community:/, '')];

// Backfill album / artist / genre from catalog/search-index.json (keyed by entry uid,
// with or without the 'community:' source prefix). Never overwrites a value the source listed.
export function applySearchIndex(entries, searchIndex) {
  const songs = searchIndex?.songs;
  if (!songs) return entries;
  for (const e of entries || []) {
    const si = uidKeyed(songs, e);
    if (!si) continue;
    if (!e.album && si.ab) e.album = String(si.ab).trim();
    if (!e.artist && si.ar) { e.artist = String(si.ar).trim(); e.artistInferred = true; }
    if (!e.genre && si.gn) { e.genre = String(si.gn).trim(); e.genreInferred = true; }
    if (si.pv) {
      // iTunes 30 s .m4a found by enrich.py: tier 2 of AUDIO_CONTRACT §7, also for songs whose own
      // preview is an .ogg Safari / iPadOS can't play.
      e.itunesPreviewUrl = si.pv;
      if (!e.previewUrl) e.previewUrl = si.pv;
    }
  }
  return entries;
}

// Attach precomputed chart quality (catalog/quality.json, AUDIO_CONTRACT §9) and backfill
// .dtx-harvested artist / genre / BPM / levels / noAudio. Keys are community.json uids,
// with or without the 'community:' source prefix. Never overwrites a value the source listed.
const QUALITY_MODES = { fm: 'full-mix', sm: 'stem', no: 'static' };

export function applyQualityIndex(entries, qualityIndex) {
  const ratings = qualityIndex?.ratings || {};
  const meta = qualityIndex?.meta || {};
  for (const e of entries || []) {
    const r = uidKeyed(ratings, e);
    const mode = r && QUALITY_MODES[r.m];
    if (mode) {
      const fm = mode === 'full-mix';
      e.quality = {
        mode,
        score: fm ? r.s ?? null : null,
        stars: fm ? r.st ?? null : null,
        sync: r.sy ?? null,
        fidelity: r.fi ?? null,
        craft: r.cr ?? null,
        integrity: r.in ?? null,
        chartLevel: r.lv ?? null,
      };
    }
    const m = uidKeyed(meta, e);
    if (!m) continue;
    if (!e.artist && m.ar) { e.artist = String(m.ar).trim(); e.artistInferred = true; }
    if (!e.genre && m.gn) { e.genre = String(m.gn).trim(); e.genreInferred = true; }
    const bpm = Number(m.bpm);
    if (e.bpm == null && Number.isFinite(bpm) && bpm > 0) e.bpm = bpm;
    if (m.lv && typeof m.lv === 'object' && (!e.levels || !Object.keys(e.levels).length)) {
      const levels = {};
      for (const k of LEVEL_KEYS) {
        const n = parseLevel(m.lv[k]);
        if (n != null) levels[k] = n;
      }
      if (Object.keys(levels).length) {
        e.levels = xgLevelMap(levels);
        e.level = Math.max(...Object.values(levels).map(normLevel));
      }
    }
    if (!e.noAudio && m.na === true) e.noAudio = true;
  }
  return entries;
}

// ---- on-demand iTunes preview (30 s AAC .m4a; the Search API sends ACAO: *) ----

const CJK_RE = /[\u3040-\u30ff\u3400-\u9fff\uac00-\ud7af\uf900-\ufaff]/;
const stripBrackets = (s) => s.replace(/[(\[（【「『][^)\]）】」』]*[)\]）】」』]/g, ' ');
const matchKey = (s) => normalizeForSearch(String(s || '')).replace(/[\s\p{P}\p{S}]+/gu, ' ').trim();
const tokens = (s) => s.split(' ').filter((t) => t.length > 1 || CJK_RE.test(t));

function overlap(a, b) {
  const ta = new Set(tokens(a)), tb = new Set(tokens(b));
  if (!ta.size || !tb.size) return 0;
  let n = 0;
  for (const t of ta) if (tb.has(t)) n++;
  return n / Math.max(ta.size, tb.size);
}

// Query / match cleaners. Mirrored by clean_title / clean_artist in tools/catalog-sync/enrich.py:
// keep the patterns identical.
const EDITION_WORDS = String.raw`full(?:\s*(?:ver(?:sion)?\.?|size))?|tv\s*(?:size|ver(?:sion)?\.?)|short(?:\s*(?:ver(?:sion)?\.?|size))?`
  + String.raw`|game\s*(?:size|ver(?:sion)?\.?)|original(?:\s*ver(?:sion)?\.?)?|dtx(?:mania)?|drum\s*chart|ext|mas|bsc|adv`
  + String.raw`|tvサイズ|フル(?:サイズ|ver\.?)?|ゲームサイズ`;
const TITLE_PREFIX_RE = /^(?:0[0-9]{1,2}\s+|[0-9]{1,3}[.)]\s+)/;
const TITLE_NOISE_RE = new RegExp(String.raw`[(（]\s*(?:${EDITION_WORDS})\s*[)）]|[\[［]\s*(?:${EDITION_WORDS})\s*[\]］]`
  + String.raw`|【\s*(?:${EDITION_WORDS})\s*】|[~～〜]\s*(?:${EDITION_WORDS})\s*[~～〜]`, 'giu');
const TITLE_SUFFIX_RES = [
  /\s*[-–—~～]\s*(?:full|short|tv|game|original)\s*(?:ver(?:sion)?\.?|size)?\s*$/iu,
  /\s+(?:full|short|tv|game)\s+(?:ver(?:sion)?\.?|size)\s*$/iu,
];
const ARTIST_NOISE_RES = [
  /\s*[(（\[［]\s*(?:feat\.|feat\s|ft\.|featuring\s|with\s|cv[.:：]?\s*)[^)）\]］]*[)）\]］]/giu,
  /\s+(?:feat\.|feat\s|ft\.|featuring\s|with\s).*$/iu,
];
const squash = (s) => s.replace(/\s+/g, ' ').trim();

/** An iTunes-friendly title: no track-number prefix, no "(Full Version)" / "[EXT]" / "～TVサイズ～" noise. */
export function cleanItunesTitle(title) {
  const orig = squash(String(title ?? ''));
  let s = orig.replace(TITLE_PREFIX_RE, '').replace(TITLE_NOISE_RE, ' ');
  s = squash(s);
  for (const re of TITLE_SUFFIX_RES) s = s.replace(re, '');
  s = squash(s);
  return s || orig;
}

/** An iTunes-friendly artist: no "feat. …" / "with …" / "(CV. …)" credits. */
export function cleanItunesArtist(artist) {
  const orig = squash(String(artist ?? ''));
  let s = orig;
  for (const re of ARTIST_NOISE_RES) s = s.replace(re, '');
  s = squash(s);
  return s || orig;
}

// Versions a chart is almost never of: rejected unless the entry itself names the family.
// Mirrored by VARIANT_REJECT in enrich.py.
const VARIANT_REJECT = [
  /karaoke|カラオケ/iu,
  /instrumental|off[\s-]?vocal|minus[\s-]?one|backing[\s-]?track/iu,
  /\bpiano\b|ピアノ/iu,
  /music[\s-]?box|\borgel\b|オルゴール/iu,
  /\b8[\s-]?bit\b|chiptune/iu,
  /\blo[\s-]?fi\b/iu,
  /\btribute\b/iu,
  /\blullaby\b/iu,
  /sped[\s-]?up|\bslowed\b|nightcore/iu,
  /\bcover\b|カバー|歌ってみた/iu,
];
const COVER_RE = VARIANT_REJECT[VARIANT_REJECT.length - 1];
// Real but secondary versions: kept, ranked after the studio original.
const VARIANT_PENALIZE = [/\blive\b/iu, /\bacoustic\b/iu, /\bremix\b/iu, /\borchestra\b/iu, /アレンジ/u];
const VARIANT_PENALTY = 4;
const GENERIC_ARTISTS = new Set(['variousartists', 'various', 'unknown', 'unknownartist', 'va', 'na', 'none']);
const variantText = (parts) => parts.map((x) => String(x ?? '')).join(' ').normalize('NFKC');

// Rhythm-game / BEMANI / Touhou / BMS originals (mirrors RHYTHM_GAME_RE in
// tools/catalog-sync/enrich.py). With no artist, a title-only iTunes match for these is almost
// always an unrelated pop song (GITADORA "Qwerty" -> LINKIN PARK).
const RHYTHM_GAME_RE = new RegExp(
  "\\bapproved|gitadora|drum\\s*mania|guitar\\s*freaks|gfdm|gf\\s*/\\s*dm|dance\\s*dance\\s*revolution|\\bddr\\b"
  + "|bemani|beatmania|\\biidx\\b|sound\\s*voltex|\\bsdvx\\b|jubeat|\\bpop['’]?n(?:\\b|music)|reflec\\s*beat"
  + '|nostalgia|museca|dancerush|maimai|chunithm|ongeki|taiko|touhou|東方|\\bbms\\b', 'i');

function isRhythmGameEntry(entry) {
  if (String(entry?.sourceId ?? '').trim().toLowerCase().startsWith('approved')) return true;
  const text = ['genre', 'pack', 'sourceName', 'charter', 'sourceId'].map((f) => String(entry?.[f] ?? '')).join(' ');
  return RHYTHM_GAME_RE.test(text.normalize('NFKC'));
}

function isGenericArtist(artist) {
  const k = matchKey(artist).replace(/ /g, '');
  return !k || GENERIC_ARTISTS.has(k);
}

// Bounded typo tolerance for names of >= 5 letters: Damerau distance <= 2 and <= 20 % of the length.
function editClose(a, b) {
  if (a.length < 5 || b.length < 5) return false;
  const d = damerauDistance(a, b, 2);
  return d <= 2 && d / Math.max(a.length, b.length) <= 0.2;
}

// 4 equal, 3 equal once cleaned / without (…) / […] parts, 2 substring or a near-typo,
// 1 strong token overlap, 0 unrelated.
function nameScore(want, got) {
  const pairs = [
    [matchKey(want), matchKey(got)],
    [matchKey(cleanItunesTitle(want)), matchKey(cleanItunesTitle(got))],
    [matchKey(stripBrackets(want)), matchKey(stripBrackets(got))],
  ];
  let best = 0;
  for (const [i, [a, b]] of pairs.entries()) {
    if (!a || !b) continue;
    const a0 = a.replace(/ /g, ''), b0 = b.replace(/ /g, '');
    if (a === b || a0 === b0) return i ? 3 : 4;
    const [short, long] = a.length <= b.length ? [a, b] : [b, a];
    const minLen = CJK_RE.test(short) ? 2 : 3;
    if (short.length >= minLen && long.includes(short) && short.length / long.length >= 0.3) best = Math.max(best, 2);
    else if (editClose(a0, b0)) best = Math.max(best, 2);
    else if (overlap(a, b) >= 0.6) best = Math.max(best, 1);
  }
  return best;
}

// The best iTunes result for the entry, or null. With a listed artist the result's artist must
// match it (or one of artistAliases): an exact title by someone else is a cover. Karaoke / piano /
// music-box / cover … versions are skipped unless the entry asks for them; live / acoustic /
// remix ones rank after the studio original.
// extract(r) -> the value a usable result gives (default: its https previewUrl), or null to skip it.
const itunesPreviewOf = (r) => (typeof r?.previewUrl === 'string' && /^https:\/\//i.test(r.previewUrl) ? r.previewUrl : null);

// An iTunes result's album artwork, scaled up to 600x600 (the CDN serves any NNNxNNNbb size).
const itunesArtworkOf = (r) => {
  const src = [r?.artworkUrl100, r?.artworkUrl60].find((u) => typeof u === 'string' && /^https:\/\//i.test(u));
  return src ? src.replace(/\d+x\d+bb/i, '600x600bb') : null;
};

function pickItunesResult(entry, results, { artistAliases = [], extract = itunesPreviewOf } = {}) {
  const artist = String(entry?.artist ?? '').trim();
  const hasArtist = artist && !isGenericArtist(artist);
  const entryText = variantText([entry?.title, entry?.artist, entry?.comment, entry?.album]);
  // A cover chart with no artist: the original artist's clip would be a guess, use the chart's video.
  if (!hasArtist && COVER_RE.test(entryText)) return null;
  const artistNames = hasArtist
    ? [artist, cleanItunesArtist(artist), ...(Array.isArray(artistAliases) ? artistAliases : [])].map((x) => String(x ?? '').trim()).filter(Boolean)
    : [];
  let best = null, bestScore = -Infinity;
  for (const r of results || []) {
    const pv = extract(r);
    if (!pv) continue;
    const t = nameScore(entry.title, r.trackName || '');
    if (!t) continue;
    let a = 0;
    if (hasArtist) {
      const got = String(r.artistName || '');
      for (const n of artistNames) a = Math.max(a, nameScore(n, got), nameScore(n, cleanItunesArtist(got)));
      if (!a) continue;
    }
    const gotText = variantText([r.trackName, r.collectionName, r.artistName]);
    if (VARIANT_REJECT.some((re) => re.test(gotText) && !re.test(entryText))) continue;
    const penalty = VARIANT_PENALIZE.filter((re) => re.test(gotText) && !re.test(entryText)).length * VARIANT_PENALTY;
    const score = a * 5 + t * 4 - penalty;
    if (score > bestScore) { best = pv; bestScore = score; }
  }
  return best;
}

// One iTunes search term (JP store first for CJK) -> the best matching preview, or null.
async function searchItunes(term, wants, fetchFn, signal, pickOpts = {}) {
  const countries = CJK_RE.test(term) ? ['jp', 'us'] : ['us'];
  for (const country of countries) {
    const url = `https://itunes.apple.com/search?term=${encodeURIComponent(term)}&entity=song&limit=10&country=${country}`;
    let data;
    try {
      const res = await fetchFn(url, { signal });
      if (!res.ok) continue;
      data = await res.json();
    } catch (err) {
      if (err?.name === 'AbortError' || signal?.aborted) throw err;
      continue;
    }
    for (const want of wants) {
      const pv = pickItunesResult(want, data?.results, pickOpts);
      if (pv) return pv;
    }
  }
  return null;
}

// entry -> an iTunes 30 s preview URL, or null. Searches the cleaned "artist title"; on a miss,
// with aliases (alternate titles: romaji, English, search-index aliases …), once more with the
// first alias that differs from the title and artist; then, with artistAliases (other names of
// the listed artist: "ZUTOMAYO" for ずっと真夜中でいいのに。), once with the first distinct one.
export async function lookupItunesPreview(entry, opts = {}) {
  return lookupItunes(entry, opts, itunesPreviewOf);
}

/** entry -> a 600x600 iTunes album cover URL, or null. Same safe matching as lookupItunesPreview
 *  (the listed artist must match; no title-only guess for game originals), but never throws:
 *  network / JSON errors and aborts all give null. */
export async function lookupItunesArtwork(entry, opts = {}) {
  if (opts?.signal?.aborted) return null;
  try {
    return await lookupItunes(entry, opts, itunesArtworkOf);
  } catch {
    return null;
  }
}

async function lookupItunes(entry, { fetchFn = fetch, signal = null, aliases = null, artistAliases = null } = {}, extract = itunesPreviewOf) {
  const title = String(entry?.title || '').trim();
  if (!title) return null;
  const artist = String(entry?.artist || '').trim();
  const hasArtist = artist && !isGenericArtist(artist);
  if (!hasArtist && isRhythmGameEntry(entry)) return null; // no title-only guess for game originals
  const base = { title, artist, comment: entry?.comment, album: entry?.album };
  const artAl = (Array.isArray(artistAliases) ? artistAliases : []).map((a) => String(a ?? '').trim()).filter(Boolean);
  const pickOpts = { artistAliases: artAl, extract };
  const cTitle = cleanItunesTitle(title), cArtist = artist ? cleanItunesArtist(artist) : '';
  const term = (a, t) => (a ? `${a} ${t}` : t);
  let pv = await searchItunes(term(cArtist, cTitle), [base], fetchFn, signal, pickOpts);
  if (pv) return pv;
  if (Array.isArray(aliases)) {
    const taken = new Set([title, cTitle, artist, cArtist, `${artist} ${title}`].map(matchKey).filter(Boolean));
    const alias = aliases.map((a) => String(a ?? '').trim()).find((a) => a && !taken.has(matchKey(a)));
    if (alias) {
      // Results must still match the listed artist (pickItunesResult), by the alias or the title.
      pv = await searchItunes(term(cArtist, cleanItunesTitle(alias)), [{ ...base, title: alias }, base], fetchFn, signal, pickOpts);
      if (pv) return pv;
    }
  }
  if (artist && artAl.length) {
    const takenA = new Set([artist, cArtist].map((a) => matchKey(a).replace(/ /g, '')));
    const altArtist = artAl.find((a) => { const k = matchKey(a).replace(/ /g, ''); return k && !takenA.has(k); });
    if (altArtist) return searchItunes(term(cleanItunesArtist(altArtist), cTitle), [base], fetchFn, signal, pickOpts);
  }
  return null;
}

/** Other names of `artist`: search-index artist aliases (searchIndex.artists[key].al) + curated
 *  js/data/aliases.json groups. For the iTunes preview lookup's artist match / fallback query. */
export function previewArtistAliasesFor(artist, searchIndex = null, aliasesData = null) {
  const a = String(artist ?? '').trim();
  if (!a) return [];
  const key = (s) => foldText(String(s ?? '').replace(/['’`]/g, '')).replace(/ /g, '');
  const k = key(a);
  if (!k) return [];
  const out = [];
  const al = searchIndex?.artists?.[k]?.al;
  if (Array.isArray(al)) out.push(...al);
  for (const g of aliasesData?.artists || []) {
    const names = [g?.canonical, ...(Array.isArray(g?.aliases) ? g.aliases : [])];
    if (names.some((n) => key(n) === k)) out.push(...names);
  }
  const seen = new Set([k]);
  const res = [];
  for (const n of out) {
    const s = String(n ?? '').trim(), nk = key(s);
    if (s && nk && !seen.has(nk)) { seen.add(nk); res.push(s); }
  }
  return res;
}

let defaultSearchEngine = null;

// opts: { query, sourceId, charter, levelMin, levelMax (0–10 scale),
//         status: '' | 'new' | 'installed', directOnly, pack (a packKeyOf() id),
//         minRating: '' | 'stem' | a star floor such as '4.5' (full-mix charts only),
//         sort: 'newest' | 'relevance' | 'title' | 'artist' | 'charter' | 'level' | 'bpm' | 'rating' | 'pack',
//         sortDir: 'asc' | 'desc' (default per sort: desc for newest / relevance / level, else asc;
//         missing values sink to the bottom either way),
//         autoRelevance (default true: a query ranks by score unless an explicit non-newest sort),
//         hints: Map<uid, matchHint> filled for hits matched on a non-visible field }
// engine: a createSearchEngine() instance (aliases / readings / search index loaded); a bare
// module-level engine is used when omitted.
export function filterCatalog(entries, opts = {}, matcher = null, engine = null) {
  const query = String(opts.query ?? '').trim();
  let eng = null, pq = null;
  if (query) {
    eng = engine || (defaultSearchEngine ||= createSearchEngine());
    pq = eng.parseQuery(query);
    if (!pq.terms.length) pq = null;
  }
  const hints = opts.hints instanceof Map ? opts.hints : null;
  const charter = opts.charter ? charterKey(opts.charter) : null;
  const lo = optNum(opts.levelMin), hi = optNum(opts.levelMax);
  const stemOnly = opts.minRating === 'stem';
  const minStars = stemOnly ? null : optNum(opts.minRating);
  const out = [];
  const scores = new Map();
  for (const e of entries || []) {
    if (opts.sourceId && e.sourceId !== opts.sourceId) continue;
    if (charter && charterKey(e.charter) !== charter) continue;
    if (opts.directOnly && !e.direct) continue;
    if (opts.pack && packKeyOf(e)?.id !== opts.pack) continue;
    if (lo != null || hi != null) {
      const lv = Object.values(e.levels || {}).map(normLevel);
      if (!lv.some((l) => l >= (lo ?? -Infinity) && l <= (hi ?? Infinity))) continue;
    }
    if (stemOnly && e.quality?.mode !== 'stem') continue;
    if (minStars != null && !(e.quality?.mode === 'full-mix' && e.quality.stars != null && e.quality.stars >= minStars)) continue;
    if (opts.status === 'new' && isEntryInstalled(e, matcher)) continue;
    if (opts.status === 'installed' && !isEntryInstalled(e, matcher)) continue;
    if (pq) {
      const { score, matchHint } = eng.scoreEntry(e, pq, 'catalog');
      if (!(score > 0)) continue;
      scores.set(e, score);
      if (hints && matchHint) hints.set(e.uid, matchHint);
    }
    out.push(e);
  }
  const sort = opts.sort === 'relevance' || CATALOG_SORTS[opts.sort] ? opts.sort : 'newest';
  const byScore = pq && (sort === 'relevance' || (opts.autoRelevance !== false && sort === 'newest'));
  if (sort === 'relevance' && !byScore) return sortCatalog(out, 'newest', 'desc', null);
  return sortCatalog(out, sort, opts.sortDir, byScore ? scores : null);
}

// ---- download queue ----

const isQuotaError = (err) => err?.name === 'QuotaExceededError' || /storage space/i.test(err?.message || '');
const FINISHED = new Set(['done', 'error', 'cancelled', 'skipped']);
const PROGRESS_KEYS = ['phase', 'loaded', 'total', 'fullBytes', 'skippedBytes'];

// One download at a time. runItem(entry, { signal, onProgress }) does the
// work (download + import); onChange(state) fires on every change.
// Item status: queued | running | done | error | cancelled | skipped.
export function createDownloadQueue({ runItem, isInstalled = null, onChange = null } = {}) {
  const items = [];
  let running = null;
  let pumping = false;
  let idleWaiters = [];

  const snapshot = ({ controller, ...rest }) => ({ ...rest });
  function getState() {
    const counts = {};
    for (const it of items) counts[it.status] = (counts[it.status] || 0) + 1;
    return {
      items: items.map(snapshot),
      running: running?.uid ?? null,
      counts,
      active: pumping || items.some((i) => i.status === 'queued'),
    };
  }
  const notify = () => onChange?.(getState());

  function reset(it, status) {
    Object.assign(it, { status, loaded: 0, total: 0, fullBytes: 0, skippedBytes: 0, phase: null, error: null, controller: null });
  }

  async function runOne(it) {
    running = it;
    it.status = 'running';
    it.controller = new AbortController();
    notify();
    try {
      await runItem(it.entry, {
        signal: it.controller.signal,
        onProgress: (p) => {
          if (it.status !== 'running' || !p) return;
          for (const k of PROGRESS_KEYS) if (p[k] !== undefined) it[k] = p[k];
          notify();
        },
      });
      it.status = 'done';
    } catch (err) {
      if (it.controller.signal.aborted || err?.name === 'AbortError') {
        it.status = 'cancelled';
      } else {
        it.status = 'error';
        it.error = err?.message || String(err);
        if (isQuotaError(err)) {
          // Out of storage: the rest would fail too. Keep them retryable.
          for (const q of items) {
            if (q.status === 'queued') { q.status = 'error'; q.error = 'Stopped — not enough storage space'; }
          }
        }
      }
    }
    it.controller = null;
    running = null;
    notify();
  }

  async function runNext(it) {
    // An earlier item (a packed ZIP holding several songs) may have imported this one already.
    if (isInstalled?.(it.entry)) { it.status = 'skipped'; running = null; notify(); return; }
    await runOne(it);
  }

  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      for (let it; (it = items.find((i) => i.status === 'queued'));) await runNext(it);
    } finally {
      pumping = false;
      const waiters = idleWaiters;
      idleWaiters = [];
      notify();
      for (const w of waiters) w();
    }
  }

  // Add entries (by uid). Ones already queued, running or done are ignored;
  // failed / cancelled ones are queued again. Returns the uids added.
  function enqueue(entries) {
    const added = [];
    for (const entry of [].concat(entries ?? [])) {
      const uid = entry?.uid;
      if (!uid) continue;
      let it = items.find((i) => i.uid === uid);
      if (it && (it.status === 'queued' || it.status === 'running' || it.status === 'done')) continue;
      if (!it) { it = { uid, entry }; items.push(it); }
      it.entry = entry;
      reset(it, isInstalled?.(entry) ? 'skipped' : 'queued');
      added.push(uid);
    }
    notify();
    pump();
    return added;
  }

  function cancelItem(uid) {
    const it = items.find((i) => i.uid === uid);
    if (!it) return false;
    if (it.status === 'queued') { it.status = 'cancelled'; notify(); return true; }
    if (it.status === 'running') { it.controller?.abort(); return true; }
    return false;
  }

  function cancelAll() {
    for (const it of items) if (it.status === 'queued') it.status = 'cancelled';
    running?.controller?.abort();
    notify();
  }

  function retryFailed() {
    let n = 0;
    for (const it of items) if (it.status === 'error') { reset(it, 'queued'); n++; }
    notify();
    pump();
    return n;
  }

  function clearFinished() {
    for (let i = items.length - 1; i >= 0; i--) if (FINISHED.has(items[i].status)) items.splice(i, 1);
    notify();
  }

  // Resolves once nothing is queued or running.
  function whenIdle() {
    if (!pumping && !items.some((i) => i.status === 'queued')) return Promise.resolve();
    return new Promise((resolve) => idleWaiters.push(resolve));
  }

  return { enqueue, cancelItem, cancelAll, retryFailed, clearFinished, getState, whenIdle };
}
