#!/usr/bin/env node
// Offline CI batch chart quality rater & .dtx metadata harvester.
// Reads community.json, performs bandwidth-minimal 2-pass inspection (Pass 1:
// .dtx + set.def via HTTP Range/folder walk; Pass 2: single BGM file only),
// scores the hardest .dtx chart via js/quality-core.js, and writes compact
// quality.json + incremental quality-cache.json.
//
// Requires Node 22+ and ffmpeg (7z/7zz optional for small RAR/7z archives).
// See docs/AUDIO_CONTRACT.md §9.

import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { spawn, execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import { parseDTX, decodeText } from '../../js/dtx.js';
import {
  normPath, dirname, basename, makeResolver, parseSetDefSongs,
  normalizeForSearch, AUDIO_EXTS, isJunkPath,
} from '../../js/library.js';
import { extractZip, extractRemoteZip } from '../../js/zip.js';
import { isXA, decodeXA } from '../../js/xa.js';
import { SR } from '../../js/align-core.js';
import {
  resolveDownloadUrl,
  resolveOneDriveDownloadUrl,
  downloadOneDriveFolder,
  resolveGoogleDriveDownloadUrl,
  downloadGoogleDriveFolder,
} from '../../js/catalog.js';
import { resolveMegaDownload, downloadMegaFolder } from '../../js/mega.js';
import {
  ALGO_VERSION,
  pickHardestChart,
  extractPackageMeta,
  findBgmChip,
  evaluateChartQuality,
} from '../../js/quality-core.js';

const UA = 'DTXPlayerWeb/1.0 (+https://github.com/SyncoPatch/dtx-web-player)';
const MAX_BGM_BYTES = 25 * 1024 * 1024;          // 25 MB max single BGM file
const MAX_WHOLE_ZIP_BYTES = 35 * 1024 * 1024;    // abort non-Range plain GET above 35 MB
const SMALL_ZIP_DIRECT_BYTES = 8 * 1024 * 1024;  // fetch once in memory if <= 8 MB
const MAX_RAR_BYTES = 25 * 1024 * 1024;          // 25 MB max for RAR/7z full download
const MAX_PCM_BYTES = 60 * 1024 * 1024;          // ~11.3 min of 22050 Hz f32le mono
const FFMPEG_TIMEOUT_MS = 15_000;
const ERR_TTL_S = 14 * 86400;                    // retry transient errors after 14 days
const PERM_ERR_TTL_S = 90 * 86400;               // retry permanent errors after 90 days

const MODE_CODE = { 'full-mix': 'fm', stem: 'sm', static: 'no' };

// ---- CLI argument parsing ----

function parseArgs(argv) {
  const opts = {
    catalog: '',
    out: '',
    cache: '',
    maxCharts: 80,
    searchIndex: '',
    only: null,
    sources: null,
    gdriveKey: process.env.GDRIVE_API_KEY || '',
    timeoutMs: 45_000,
    dryRun: false,
    verbose: false,
    force: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => {
      if (i + 1 >= argv.length) throw new Error(`Missing value for ${a}`);
      return argv[++i];
    };
    if (a === '--catalog') opts.catalog = next();
    else if (a === '--out') opts.out = next();
    else if (a === '--cache') opts.cache = next();
    else if (a === '--search-index') opts.searchIndex = next();
    else if (a === '--max-charts') opts.maxCharts = Math.max(0, parseInt(next(), 10) || 0);
    else if (a === '--only') opts.only = new Set(next().split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--source') opts.sources = new Set(next().split(',').map((s) => s.trim()).filter(Boolean));
    else if (a === '--gdrive-key') opts.gdriveKey = next();
    else if (a === '--timeout') opts.timeoutMs = Math.max(5000, parseInt(next(), 10) || 45_000);
    else if (a === '--dry-run') opts.dryRun = true;
    else if (a === '--verbose' || a === '-v') opts.verbose = true;
    else if (a === '--force') opts.force = true;
    else if (a === '--help' || a === '-h') {
      console.log(`Usage: node tools/catalog-sync/rate.mjs --catalog <community.json> --out <quality.json> [options]
Options:
  --cache <path>       Incremental cache JSON (read & updated)
  --max-charts <N>     Max uncached charts to inspect per run (default: 80; 0 = cache rebuild only)
  --search-index <path>  search-index.json: up to half of each run goes to official game songs
                       that have no artist in the catalog or here (their .dtx names it)
  --only <u1,u2,...>   Inspect only these song UIDs
  --source <s1,s2>     Inspect only these sourceIds
  --gdrive-key <key>   Google Drive v3 API key (defaults to $GDRIVE_API_KEY)
  --timeout <ms>       Per-chart timeout in ms (default: 45000)
  --force              Re-evaluate even if cached
  --dry-run            Do not write --out or --cache
  --verbose, -v        Print per-chart pillar breakdowns`);
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  if (!opts.catalog) throw new Error('--catalog is required');
  if (!opts.out && !opts.dryRun) throw new Error('--out is required unless --dry-run is set');
  return opts;
}

// ---- Tool probes ----

function findBinary(candidates) {
  for (const bin of candidates) {
    try {
      execFileSync(bin, ['-version'], { stdio: 'ignore' });
      return bin;
    } catch {
      try {
        execFileSync(bin, ['--help'], { stdio: 'ignore' });
        return bin;
      } catch { /* try next */ }
    }
  }
  return null;
}

const FFMPEG_BIN = findBinary(['ffmpeg']);
const SEVEN_ZIP_BIN = findBinary(['7z', '7zz']);

// ---- Audio decoding (22050 Hz mono Float32Array) ----

function resampleLinearMono(channels, srcSr, dstSr = SR) {
  const nch = channels.length;
  const srcLen = channels[0]?.length || 0;
  if (!srcLen || !srcSr) return new Float32Array(0);
  const mono = new Float32Array(srcLen);
  if (nch === 1) {
    mono.set(channels[0]);
  } else {
    const inv = 1 / nch;
    for (let i = 0; i < srcLen; i++) {
      let s = 0;
      for (let c = 0; c < nch; c++) s += channels[c][i];
      mono[i] = s * inv;
    }
  }
  if (srcSr === dstSr) return mono;
  const dstLen = Math.max(1, Math.round((srcLen * dstSr) / srcSr));
  const out = new Float32Array(dstLen);
  const ratio = srcSr / dstSr;
  for (let i = 0; i < dstLen; i++) {
    const pos = i * ratio;
    const idx = Math.floor(pos);
    const frac = pos - idx;
    const a = mono[idx < srcLen ? idx : srcLen - 1];
    const b = mono[idx + 1 < srcLen ? idx + 1 : srcLen - 1];
    out[i] = a + frac * (b - a);
  }
  return out;
}

async function decodeWithFfmpeg(bytes, signal) {
  if (!FFMPEG_BIN) throw new Error('ffmpeg is not installed');
  return new Promise((resolve, reject) => {
    const proc = spawn(FFMPEG_BIN, [
      '-v', 'error',
      '-i', 'pipe:0',
      '-vn', '-sn', '-dn',
      '-ac', '1',
      '-ar', String(SR),
      '-f', 'f32le',
      'pipe:1',
    ], { stdio: ['pipe', 'pipe', 'pipe'] });

    const chunks = [];
    let totalBytes = 0;
    let stderr = '';
    let settled = false;

    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      if (err) reject(err); else resolve(val);
    };

    const killProc = () => {
      try { proc.kill('SIGKILL'); } catch { /* ignore */ }
    };

    const timer = setTimeout(() => {
      killProc();
      finish(new Error('ffmpeg decode timed out'));
    }, FFMPEG_TIMEOUT_MS);

    const onAbort = () => {
      killProc();
      finish(new Error('Audio decode aborted'));
    };
    signal?.addEventListener?.('abort', onAbort, { once: true });

    proc.stdout.on('data', (chunk) => {
      totalBytes += chunk.length;
      if (totalBytes > MAX_PCM_BYTES) {
        killProc();
        finish(new Error('Decoded audio exceeds maximum duration cap'));
        return;
      }
      chunks.push(chunk);
    });

    proc.stderr.on('data', (d) => {
      if (stderr.length < 512) stderr += d.toString('utf8');
    });

    proc.on('error', (err) => finish(err));
    proc.on('close', (code) => {
      if (code !== 0) {
        finish(new Error(`ffmpeg exited ${code}: ${stderr.trim() || 'decode error'}`));
        return;
      }
      const buf = Buffer.concat(chunks, totalBytes);
      const nSamples = Math.floor(buf.byteLength / 4);
      const ab = buf.buffer.slice(buf.byteOffset, buf.byteOffset + nSamples * 4);
      finish(null, new Float32Array(ab));
    });

    proc.stdin.on('error', () => { /* ignore EPIPE if ffmpeg exits early */ });
    proc.stdin.end(Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength));
  });
}

async function decodeAudioTo22kMono(uint8, signal) {
  const ab = uint8.buffer.slice(uint8.byteOffset, uint8.byteOffset + uint8.byteLength);
  if (isXA(ab)) {
    const { sampleRate, channels } = decodeXA(ab);
    return resampleLinearMono(channels, sampleRate, SR);
  }
  return decodeWithFfmpeg(uint8, signal);
}

// ---- Fetch helpers (User-Agent + size guard) ----

function makeNodeFetch(baseFetch = fetch, { maxFullBytes = MAX_WHOLE_ZIP_BYTES } = {}) {
  return async (url, init = {}) => {
    const headers = new Headers(init.headers || {});
    if (!headers.has('User-Agent')) headers.set('User-Agent', UA);
    const resp = await baseFetch(url, { ...init, headers });
    const isRange = headers.has('Range');
    const method = String(init.method || 'GET').toUpperCase();
    if (!isRange && method === 'GET' && resp.status === 200) {
      const cl = Number(resp.headers.get('Content-Length')) || 0;
      if (cl > maxFullBytes) {
        try { resp.body?.cancel?.().catch(() => {}); } catch { /* ignore */ }
        const err = new Error(`Full download too large (${Math.round(cl / 1048576)} MB > ${Math.round(maxFullBytes / 1048576)} MB cap)`);
        err.code = 'TOO_LARGE_NO_RANGE';
        err.permanent = true;
        throw err;
      }
    }
    return resp;
  };
}

async function resolveMediaFireDirect(rawUrl, signal) {
  const resp = await fetch(rawUrl, { headers: { 'User-Agent': UA }, signal });
  if (!resp.ok) throw new Error(`MediaFire page HTTP ${resp.status}`);
  const html = await resp.text();
  const m = /href="(https?:\/\/download\d*\.mediafire\.com\/[^"]+)"/i.exec(html)
    || /id="downloadButton"[^>]*href="(https?:\/\/[^"]+)"/i.exec(html);
  if (!m) {
    const err = new Error('MediaFire direct download link not found');
    err.permanent = true;
    throw err;
  }
  return m[1].replace(/&amp;/g, '&');
}

function resolveDropboxDirect(rawUrl) {
  const u = new URL(rawUrl);
  u.searchParams.set('dl', '1');
  return u.toString();
}

// ---- RAR / 7z inspection via 7z/7zz CLI ----

async function exec7z(args, signal) {
  return new Promise((resolve, reject) => {
    const proc = spawn(SEVEN_ZIP_BIN, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    const out = [];
    let errTxt = '';
    const onAbort = () => { try { proc.kill('SIGKILL'); } catch { /* ignore */ } };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    proc.stdout.on('data', (c) => out.push(c));
    proc.stderr.on('data', (c) => { if (errTxt.length < 512) errTxt += c.toString('utf8'); });
    proc.on('error', (e) => { signal?.removeEventListener?.('abort', onAbort); reject(e); });
    proc.on('close', (code) => {
      signal?.removeEventListener?.('abort', onAbort);
      if (code !== 0) reject(new Error(`7z exited ${code}: ${errTxt.trim() || 'archive error'}`));
      else resolve(Buffer.concat(out).toString('utf8'));
    });
  });
}

function parse7zListing(text) {
  const files = [];
  let cur = null;
  let inList = false;
  for (const line of text.split(/\r?\n/)) {
    if (line.startsWith('----------')) { inList = true; cur = null; continue; }
    if (!inList) continue;
    if (!line.trim()) {
      if (cur?.path && !cur.isDir) files.push(cur);
      cur = null;
      continue;
    }
    const eq = line.indexOf(' = ');
    if (eq < 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 3).trim();
    cur ||= { path: '', size: 0, isDir: false, encrypted: false };
    if (k === 'Path') cur.path = v;
    else if (k === 'Size') cur.size = Number(v) || 0;
    else if (k === 'Folder') cur.isDir = v === '+';
    else if (k === 'Encrypted') cur.encrypted = v === '+';
  }
  if (cur?.path && !cur.isDir) files.push(cur);
  return files;
}

async function inspect7zArchive(resolved, song, signal) {
  if (!SEVEN_ZIP_BIN) {
    const err = new Error('7z/7zz binary not available for RAR/7z archive');
    err.permanent = true;
    throw err;
  }
  if (resolved.size > MAX_RAR_BYTES) {
    const err = new Error(`RAR/7z archive too large (${Math.round(resolved.size / 1048576)} MB)`);
    err.permanent = true;
    throw err;
  }
  const f = makeNodeFetch(resolved.fetchFn || fetch, { maxFullBytes: MAX_RAR_BYTES });
  const resp = await f(resolved.url, { signal });
  if (!resp.ok) throw new Error(`Archive download HTTP ${resp.status}`);
  const bytes = new Uint8Array(await resp.arrayBuffer());
  if (bytes.byteLength > MAX_RAR_BYTES) {
    const err = new Error('RAR/7z archive exceeds size cap');
    err.permanent = true;
    throw err;
  }

  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'dtx-rate-'));
  try {
    const ext = resolved.format === '7z' ? '.7z' : '.rar';
    const arcPath = path.join(tmpDir, 'archive' + ext);
    const outDir = path.join(tmpDir, 'out');
    await fs.writeFile(arcPath, bytes);
    await fs.mkdir(outDir);

    const listText = await exec7z(['l', '-slt', '-p', arcPath], signal);
    const listing = parse7zListing(listText);
    if (listing.some((e) => e.encrypted)) {
      const err = new Error('Encrypted RAR/7z archive');
      err.permanent = true;
      throw err;
    }

    const archiveFiles = [];
    const fileSizes = new Map();
    const origByNorm = new Map();
    const metaTargets = [];
    for (const item of listing) {
      if (isJunkPath(item.path)) continue;
      const n = normPath(item.path);
      if (!n) continue;
      archiveFiles.push(n);
      fileSizes.set(n, item.size);
      origByNorm.set(n, item.path);
      if (/\.(?:dtx|def)$/i.test(n)) metaTargets.push(item.path);
    }

    if (!metaTargets.length) {
      const err = new Error('No .dtx files found in archive');
      err.permanent = true;
      throw err;
    }

    await exec7z(['x', '-y', `-o${outDir}`, arcPath, ...metaTargets], signal);
    const metaEntries = [];
    for (const rel of metaTargets) {
      const full = path.join(outDir, ...rel.replace(/\\/g, '/').split('/'));
      try {
        const buf = await fs.readFile(full);
        metaEntries.push({ name: rel, bytes: new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) });
      } catch { /* skip unreadable */ }
    }

    const readBgm = async (normBgmPath) => {
      const orig = origByNorm.get(normBgmPath);
      if (!orig) return null;
      const sz = fileSizes.get(normBgmPath) || 0;
      if (sz > MAX_BGM_BYTES) return null;
      await exec7z(['x', '-y', `-o${outDir}`, arcPath, orig], signal);
      const full = path.join(outDir, ...orig.replace(/\\/g, '/').split('/'));
      const buf = await fs.readFile(full);
      return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
    };

    return await evaluateExtractedPackage({ metaEntries, archiveFiles, fileSizes, readBgm, song, signal });
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => {});
  }
}

// ---- Multi-song / packed archive matching ----

function isDtxPath(p) {
  return /\.dtx$/i.test(p) && !isJunkPath(p);
}

function isSetDefPath(p) {
  return /(?:^|\/)set\.def$/i.test(p.replace(/\\/g, '/')) && !isJunkPath(p);
}

function groupSongDir(charts, setDefs, songTitle) {
  const byDir = new Map();
  for (const c of charts) {
    const d = dirname(c.normPath);
    if (!byDir.has(d)) byDir.set(d, { charts: [], setDefSongs: [] });
    byDir.get(d).charts.push(c);
  }
  for (const sd of setDefs) {
    const d = dirname(sd.normPath);
    if (byDir.has(d)) byDir.get(d).setDefSongs.push(...sd.songs);
  }
  if (byDir.size <= 1) {
    const first = [...byDir.values()][0];
    return first || { charts: [], setDefSongs: [] };
  }

  // Packed multi-song archive: match songTitle against folder name, set.def titles, and #TITLE.
  const want = normalizeForSearch(songTitle || '').replace(/[\s\p{P}\p{S}]+/gu, '');
  let best = null;
  let bestScore = -1;
  for (const [dir, group] of byDir) {
    const candidates = [
      basename(dir),
      ...group.setDefSongs.map((s) => s.title),
      ...group.charts.map((c) => c.dtx.title),
    ].filter(Boolean);
    let score = 0;
    for (const cand of candidates) {
      const k = normalizeForSearch(cand).replace(/[\s\p{P}\p{S}]+/gu, '');
      if (!k || !want) continue;
      if (k === want) score = Math.max(score, 100);
      else if (k.includes(want) || want.includes(k)) {
        const ratio = Math.min(k.length, want.length) / Math.max(k.length, want.length);
        score = Math.max(score, 40 + ratio * 50);
      }
    }
    if (score > bestScore) { bestScore = score; best = group; }
  }
  return best || [...byDir.values()][0];
}

// ---- Core 2-pass package evaluator ----

async function evaluateExtractedPackage({ metaEntries, archiveFiles, fileSizes, readBgm, song, signal }) {
  const parsedCharts = [];
  const parsedSetDefs = [];

  for (const entry of metaEntries) {
    const n = normPath(entry.name);
    if (!n || isJunkPath(entry.name)) continue;
    const text = decodeText(entry.bytes);
    if (isDtxPath(n)) {
      try {
        const dtx = parseDTX(text);
        parsedCharts.push({ path: entry.name, normPath: n, label: '', dtx });
      } catch { /* ignore malformed DTX */ }
    } else if (isSetDefPath(n)) {
      try {
        parsedSetDefs.push({ normPath: n, songs: parseSetDefSongs(text) });
      } catch { /* ignore malformed set.def */ }
    }
  }

  if (!parsedCharts.length) {
    const err = new Error('No parseable .dtx files in package');
    err.permanent = true;
    throw err;
  }

  const group = groupSongDir(parsedCharts, parsedSetDefs, song.title);
  // Apply set.def labels onto matching charts.
  const labelByFile = new Map();
  for (const s of group.setDefSongs) {
    for (const ch of s.charts || []) {
      if (ch.file && ch.label) labelByFile.set(basename(normPath(ch.file)), ch.label);
    }
  }
  for (const c of group.charts) {
    c.label ||= labelByFile.get(basename(c.normPath)) || '';
  }

  const hardest = pickHardestChart(group.charts);
  if (!hardest) {
    const err = new Error('No playable drum chips found in .dtx charts');
    err.permanent = true;
    throw err;
  }

  const fileMap = new Map();
  let audioFileCount = 0;
  const chartDir = dirname(hardest.normPath);
  for (const p of archiveFiles) {
    fileMap.set(p, p);
    const inDir = !chartDir || p === chartDir || p.startsWith(chartDir + '/');
    if (inDir && AUDIO_EXTS.some((ext) => p.endsWith(ext))) audioFileCount++;
  }
  const resolveFile = makeResolver(fileMap, chartDir, { anywhere: true });
  const bgmInfo = findBgmChip(hardest.dtx, resolveFile, fileSizes);

  // Count unique drum WAVs to decide whether Pass 2 BGM decode is needed.
  const drumWavIds = new Set();
  for (const c of hardest.dtx.chips) {
    if (c.ch >= 0x11 && c.ch <= 0x1C && hardest.dtx.wavs.get(c.wav)?.file?.trim()) drumWavIds.add(c.wav);
  }

  let bgmSamples = null;
  let bgmDurationS = null;
  let hasPlayableBgm = false;

  if (bgmInfo?.resolved) {
    const bgmSize = fileSizes.get(bgmInfo.resolved) || 0;
    const isWma = /\.wma$/i.test(bgmInfo.resolved);
    if (!isWma && bgmSize <= MAX_BGM_BYTES) {
      hasPlayableBgm = true;
      // Only fetch + decode BGM if not obviously a heavily sliced stem chart (>= 35 drum WAVs).
      if (drumWavIds.size < 35) {
        const bgmBytes = await readBgm(bgmInfo.resolved);
        if (!bgmBytes || !bgmBytes.byteLength) {
          throw new Error(`Failed to fetch BGM file (${bgmInfo.resolved})`);
        }
        if (bgmBytes.byteLength <= MAX_BGM_BYTES) {
          bgmSamples = await decodeAudioTo22kMono(bgmBytes, signal);
          bgmDurationS = bgmSamples.length / SR;
        } else {
          const err = new Error(`BGM file exceeds ${Math.round(MAX_BGM_BYTES / 1048576)} MB cap`);
          err.permanent = true;
          throw err;
        }
      }
    } else if (isWma) {
      const err = new Error(`Unsupported .wma BGM (${bgmInfo.resolved})`);
      err.permanent = true;
      throw err;
    } else {
      const err = new Error(`BGM file exceeds ${Math.round(MAX_BGM_BYTES / 1048576)} MB cap`);
      err.permanent = true;
      throw err;
    }
  }

  const quality = evaluateChartQuality({
    dtx: hardest.dtx,
    bgmSamples,
    bgmStartS: bgmInfo?.startS ?? 0,
    bgmDurationS,
    bgmFound: hasPlayableBgm,
    archiveFiles,
    fileSizes,
    chartPath: hardest.normPath,
  });

  const meta = extractPackageMeta(group.charts, {
    setDefSongs: group.setDefSongs,
    hasPlayableBgm,
    audioFileCount,
  });

  return { quality, meta, hardestPath: hardest.path };
}

// ---- Host-dispatched 2-pass inspector ----

async function blobToUint8(blob) {
  return new Uint8Array(await blob.arrayBuffer());
}

async function inspectSong(song, { gdriveKey, timeoutMs }) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(new Error(`Timed out after ${timeoutMs} ms`)), timeoutMs);
  const { signal } = ac;

  try {
    const dl = resolveDownloadUrl(song.url, song.filename || '', { hasRelay: true });
    if (!dl.direct || !dl.url) {
      const err = new Error(dl.reason || 'Not directly downloadable');
      err.permanent = true;
      throw err;
    }

    // ---- Loose song folders (OneDrive / Google Drive / MEGA) ----
    if (dl.format === 'folder') {
      const runFolder = async (skipFn) => {
        if (dl.host === 'onedrive') return downloadOneDriveFolder(song.url, { skip: skipFn, signal, fetchFn: makeNodeFetch() });
        if (dl.host === 'mega') return downloadMegaFolder(song.url, { skip: skipFn, signal, fetchFn: makeNodeFetch() });
        if (dl.host === 'gdrive') {
          if (!gdriveKey) {
            const err = new Error('Google Drive folder requires GDRIVE_API_KEY');
            err.transient = true;
            throw err;
          }
          return downloadGoogleDriveFolder(song.url, gdriveKey, { skip: skipFn, signal, fetchFn: makeNodeFetch() });
        }
        throw new Error(`Unsupported folder host: ${dl.host}`);
      };

      const pass1 = await runFolder((p) => !/\.(?:dtx|def)$/i.test(p));
      const archiveFiles = [];
      const fileSizes = new Map();
      const metaEntries = [];
      for (const f of pass1) {
        const n = normPath(f.name);
        if (!n || isJunkPath(f.name)) continue;
        archiveFiles.push(n);
        fileSizes.set(n, f.blob.size);
        metaEntries.push({ name: f.name, bytes: await blobToUint8(f.blob) });
      }
      for (const s of pass1.skipped || []) {
        const n = normPath(s.name);
        if (!n || isJunkPath(s.name)) continue;
        archiveFiles.push(n);
        fileSizes.set(n, Number(s.size) || 0);
      }

      const readBgm = async (normBgmPath) => {
        const pass2 = await runFolder((p) => normPath(p) !== normBgmPath);
        const hit = pass2.find((f) => normPath(f.name) === normBgmPath);
        return hit ? blobToUint8(hit.blob) : null;
      };

      return await evaluateExtractedPackage({ metaEntries, archiveFiles, fileSizes, readBgm, song, signal });
    }

    // ---- Single archive file resolution ----
    let resolved = { url: dl.url, name: song.filename || '', size: Number(song.size) || 0, fetchFn: fetch, format: dl.format };

    if (dl.host === 'onedrive') {
      const r = await resolveOneDriveDownloadUrl(song.url, { fetchFn: makeNodeFetch(), signal });
      resolved = { ...resolved, url: r.url, name: r.name || resolved.name, size: r.size || resolved.size };
    } else if (dl.host === 'gdrive') {
      if (gdriveKey) {
        try {
          const r = await resolveGoogleDriveDownloadUrl(dl.fileId || song.url, gdriveKey, { fetchFn: makeNodeFetch(), signal });
          resolved = { ...resolved, url: r.url, name: r.name || resolved.name, size: r.size || resolved.size };
        } catch (err) {
          // Browser-restricted or service-restricted API keys return HTTP 400/403 from headless CI;
          // fall back to direct drive.usercontent.google.com download (works without CORS in Node).
          if (err?.code === 'GDRIVE_NOT_FOUND') throw err;
          resolved.url = dl.url;
        }
      } else {
        resolved.url = dl.url;
      }
    } else if (dl.host === 'mega') {
      const r = await resolveMegaDownload(song.url, { fetchFn: makeNodeFetch(), signal });
      resolved = { ...resolved, url: r.url, name: r.name || resolved.name, size: r.size || resolved.size, fetchFn: r.fetchFn };
    } else if (dl.host === 'mediafire') {
      resolved.url = await resolveMediaFireDirect(song.url, signal);
    } else if (dl.host === 'dropbox') {
      resolved.url = resolveDropboxDirect(song.url);
    }

    const fmtMatch = /\.(rar|7z)$/i.exec(resolved.name || '');
    if (fmtMatch) resolved.format = fmtMatch[1].toLowerCase();

    if (resolved.format === 'rar' || resolved.format === '7z') {
      return await inspect7zArchive(resolved, song, signal);
    }

    // ---- ZIP archive (2-pass Range for large ZIPs; single in-memory fetch for <= 8 MB ZIPs) ----
    const guardedFetch = makeNodeFetch(resolved.fetchFn, { maxFullBytes: MAX_WHOLE_ZIP_BYTES });

    if (resolved.size > 0 && resolved.size <= SMALL_ZIP_DIRECT_BYTES) {
      const resp = await guardedFetch(resolved.url, { signal });
      if (!resp.ok) throw new Error(`Download HTTP ${resp.status}`);
      if (/^\s*text\/html/i.test(resp.headers.get('Content-Type') || '')) {
        const err = new Error('Server returned HTML instead of ZIP');
        err.code = 'HTML_RESPONSE';
        throw err;
      }
      const zipBlob = new Blob([await resp.arrayBuffer()]);
      const pass1 = await extractZip(zipBlob, { skip: (p) => !/\.(?:dtx|def)$/i.test(p) });
      const archiveFiles = [];
      const fileSizes = new Map();
      const metaEntries = [];
      for (const f of pass1) {
        const n = normPath(f.name);
        if (!n || isJunkPath(f.name)) continue;
        archiveFiles.push(n);
        fileSizes.set(n, f.blob.size);
        metaEntries.push({ name: f.name, bytes: await blobToUint8(f.blob) });
      }
      for (const s of pass1.skipped || []) {
        const n = normPath(s.name);
        if (!n || isJunkPath(s.name)) continue;
        archiveFiles.push(n);
        fileSizes.set(n, Number(s.size) || 0);
      }
      const readBgm = async (normBgmPath) => {
        const pass2 = await extractZip(zipBlob, { skip: (p) => normPath(p) !== normBgmPath });
        const hit = pass2.find((f) => normPath(f.name) === normBgmPath);
        return hit ? blobToUint8(hit.blob) : null;
      };
      return await evaluateExtractedPackage({ metaEntries, archiveFiles, fileSizes, readBgm, song, signal });
    }

    const pass1 = await extractRemoteZip(resolved.url, {
      skip: (p) => !/\.(?:dtx|def)$/i.test(p),
      fetchFn: guardedFetch,
      size: resolved.size,
      signal,
    });
    const archiveFiles = [];
    const fileSizes = new Map();
    const metaEntries = [];
    for (const f of pass1) {
      const n = normPath(f.name);
      if (!n || isJunkPath(f.name)) continue;
      archiveFiles.push(n);
      fileSizes.set(n, f.blob.size);
      metaEntries.push({ name: f.name, bytes: await blobToUint8(f.blob) });
    }
    for (const s of pass1.skipped || []) {
      const n = normPath(s.name);
      if (!n || isJunkPath(s.name)) continue;
      archiveFiles.push(n);
      fileSizes.set(n, Number(s.size) || 0);
    }

    const effectiveSize = pass1.stats?.fullBytes || resolved.size;
    const readBgm = async (normBgmPath) => {
      const pass2 = await extractRemoteZip(resolved.url, {
        skip: (p) => normPath(p) !== normBgmPath,
        fetchFn: guardedFetch,
        size: effectiveSize,
        signal,
      });
      const hit = pass2.find((f) => normPath(f.name) === normBgmPath);
      return hit ? blobToUint8(hit.blob) : null;
    };

    return await evaluateExtractedPackage({ metaEntries, archiveFiles, fileSizes, readBgm, song, signal });
  } finally {
    clearTimeout(timer);
  }
}

// ---- Compact serialization & cache management ----

function compactRating(q) {
  const rec = {
    m: MODE_CODE[q.mode] || 'no',
    cr: q.craft,
    in: q.integrity,
  };
  if (q.mode === 'full-mix') {
    rec.s = q.score;
    rec.st = q.stars;
    rec.sy = q.sync;
    rec.fi = q.fidelity;
  }
  if (q.chartLevel != null) rec.lv = q.chartLevel;
  return rec;
}

function isCacheFresh(entry, nowS, force) {
  if (force || !entry || typeof entry !== 'object') return false;
  if (entry.ok) return entry.av === ALGO_VERSION;
  const age = nowS - (Number(entry.ts) || 0);
  return age < (entry.perm ? PERM_ERR_TTL_S : ERR_TTL_S);
}

// An official game-pack song nobody names the artist of: reading its .dtx #ARTIST settles it.
const needsArtist = (s, indexSongs) => s.packKind === 'game' && !s.artist && !indexSongs[s.uid || s.id]?.ar;

export function selectBatch(songs, cacheEntries, opts, nowS, indexSongs = null) {
  if (opts.only) {
    return songs.filter((s) => {
      const uid = s.uid || s.id;
      return opts.only.has(uid) || opts.only.has(`community:${uid}`);
    });
  }

  const batch = [];
  const artistSlots = indexSongs ? Math.floor(opts.maxCharts / 2) : 0;
  const bySource = new Map();
  for (const s of songs) {
    const uid = s.uid || s.id;
    if (!uid || !s.url) continue;
    if (opts.sources && !opts.sources.has(s.sourceId)) continue;
    if (isCacheFresh(cacheEntries[uid], nowS, opts.force)) continue;

    const dl = resolveDownloadUrl(s.url, s.filename || '', { hasRelay: true });
    if (!dl.direct) continue;
    if (dl.host === 'gdrive' && !opts.gdriveKey && (dl.format === 'folder' || (Number(s.size) || 0) > 80 * 1024 * 1024)) {
      continue;
    }
    if ((dl.format === 'rar' || dl.format === '7z') && (!SEVEN_ZIP_BIN || (Number(s.size) || 0) > MAX_RAR_BYTES)) {
      continue;
    }
    if (batch.length < artistSlots && needsArtist(s, indexSongs)) {
      batch.push(s);
      continue;
    }
    const src = s.sourceId || 'other';
    if (!bySource.has(src)) bySource.set(src, []);
    bySource.get(src).push(s);
  }

  // Round-robin across sources so every charter/source gets rated steadily.
  const queues = [...bySource.values()];
  let idx = 0;
  while (batch.length < opts.maxCharts && queues.length) {
    const q = queues[idx % queues.length];
    batch.push(q.shift());
    if (!q.length) {
      queues.splice(idx % queues.length, 1);
    } else {
      idx++;
    }
  }
  return batch;
}

async function writeJsonAtomic(filePath, obj) {
  await fs.mkdir(path.dirname(path.resolve(filePath)), { recursive: true });
  const tmp = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(tmp, JSON.stringify(obj), 'utf8');
  await fs.rename(tmp, filePath);
}

// ---- Main ----

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const catalogRaw = JSON.parse(await fs.readFile(opts.catalog, 'utf8'));
  const songs = Array.isArray(catalogRaw) ? catalogRaw : (catalogRaw?.songs || []);
  const validUids = new Set(songs.map((s) => s.uid || s.id).filter(Boolean));

  let cache = { version: 1, algoVersion: ALGO_VERSION, entries: {} };
  if (opts.cache) {
    try {
      const loaded = JSON.parse(await fs.readFile(opts.cache, 'utf8'));
      if (loaded && typeof loaded.entries === 'object') cache.entries = loaded.entries;
    } catch { /* fresh cache */ }
  }

  const nowS = Math.floor(Date.now() / 1000);
  let indexSongs = null;
  if (opts.searchIndex) {
    try {
      indexSongs = JSON.parse(await fs.readFile(opts.searchIndex, 'utf8'))?.songs || null;
    } catch { /* optional: plain round-robin */ }
  }
  const batch = opts.maxCharts > 0 || opts.only ? selectBatch(songs, cache.entries, opts, nowS, indexSongs) : [];
  console.error(`[rate] catalog=${songs.length} cached=${Object.keys(cache.entries).length} batch=${batch.length} ffmpeg=${FFMPEG_BIN || 'none'} 7z=${SEVEN_ZIP_BIN || 'none'}`);

  let okCount = 0, fmCount = 0, smCount = 0, noCount = 0, errCount = 0;
  const errCounts = new Map();

  for (let i = 0; i < batch.length; i++) {
    const s = batch[i];
    const uid = s.uid || s.id;
    try {
      const { quality, meta, hardestPath } = await inspectSong(s, opts);
      const r = compactRating(quality);
      cache.entries[uid] = {
        ts: nowS,
        av: ALGO_VERSION,
        ok: true,
        r,
        ...(Object.keys(meta).length ? { meta } : {}),
      };
      okCount++;
      if (r.m === 'fm') fmCount++;
      else if (r.m === 'sm') smCount++;
      else noCount++;

      if (opts.verbose) {
        const fd = quality.details?.fidelity;
        const fiSub = fd ? ` (p:${fd.precision} r:${fd.recall} sp:${fd.specificity} g:${fd.gapWindows})` : '';
        const starStr = r.m === 'fm'
          ? `★ ${r.st.toFixed(1)} (${r.s}) [fi:${r.fi}${fiSub} cr:${r.cr} sy:${r.sy} in:${r.in} lag:${quality.lagMs}ms drift:${quality.driftMs}ms z:${quality.peakZ} wavs:${quality.uniqueDrumWavs}]`
          : `[${quality.mode}] [cr:${r.cr} in:${r.in} wavs:${quality.uniqueDrumWavs}]`;
        console.error(`  [${i + 1}/${batch.length}] ${uid} | ${s.title} — ${s.artist || '?'} | ${starStr} | ${basename(hardestPath)} | meta=${JSON.stringify(meta)}`);
      }
    } catch (err) {
      errCount++;
      const msg = String(err?.message || err).slice(0, 160);
      errCounts.set(msg, (errCounts.get(msg) || 0) + 1);
      const perm = Boolean(err?.permanent) || /encrypted|not a zip|not a valid|no \.dtx|no playable|404|not found|-9|-16/i.test(msg);
      cache.entries[uid] = {
        ts: nowS,
        av: ALGO_VERSION,
        ok: false,
        perm,
        err: msg,
      };
      if (opts.verbose) {
        console.error(`  [${i + 1}/${batch.length}] ${uid} | ${s.title} — ERR(${perm ? 'perm' : 'temp'}): ${msg}`);
      }
    }
  }
  if (!opts.verbose && errCounts.size) {
    const top = [...errCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5);
    for (const [m, n] of top) console.error(`[rate] err (${n}x): ${m}`);
  }

  // Build compact quality.json from all current positive cache entries.
  const ratings = {};
  const meta = {};
  for (const [uid, entry] of Object.entries(cache.entries)) {
    if (!entry?.ok || entry.av !== ALGO_VERSION) continue;
    if (validUids.size && !validUids.has(uid)) continue;
    if (entry.r) ratings[uid] = entry.r;
    if (entry.meta && Object.keys(entry.meta).length) meta[uid] = entry.meta;
  }

  const outObj = {
    version: 1,
    algoVersion: ALGO_VERSION,
    generatedAt: new Date().toISOString().replace(/\.\d{3}Z$/, 'Z'),
    ratings,
    meta,
  };

  console.error(`[rate] done: ok=${okCount} (full-mix=${fmCount}, stem=${smCount}, static=${noCount}) err=${errCount} | total rated=${Object.keys(ratings).length} meta=${Object.keys(meta).length}`);

  if (!opts.dryRun) {
    if (opts.out) await writeJsonAtomic(opts.out, outObj);
    if (opts.cache) await writeJsonAtomic(opts.cache, cache);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error('[rate] fatal:', err);
    process.exit(1);
  });
}
