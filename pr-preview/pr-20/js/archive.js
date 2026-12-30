// Archive import beyond ZIP: .rar / .7z through the vendored libarchive.js
// (WASM in a Worker, loaded only when a RAR/7z actually shows up). ZIPs keep
// going through zip.js (Range-aware remote extraction, no WASM).
// Results match zip.js extractZip: [{ name, blob }] with .skipped attached.

import { extractZip, extractRemoteZip } from './zip.js';

const MAGIC = [
  ['zip', [0x50, 0x4b, 0x03, 0x04]],
  ['zip', [0x50, 0x4b, 0x05, 0x06]],
  ['rar', [0x52, 0x61, 0x72, 0x21]],
  ['7z', [0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]],
];

// 'zip' | 'rar' | '7z' | null, from a file name or the first bytes.
export function archiveKind(nameOrBytes) {
  if (nameOrBytes instanceof Uint8Array || nameOrBytes instanceof ArrayBuffer) {
    const b = nameOrBytes instanceof Uint8Array ? nameOrBytes : new Uint8Array(nameOrBytes);
    for (const [kind, sig] of MAGIC) if (sig.every((x, i) => b[i] === x)) return kind;
    return null;
  }
  const m = /\.(zip|rar|7z)$/i.exec(String(nameOrBytes ?? '').trim());
  return m ? m[1].toLowerCase() : null;
}

async function headBytes(source, n = 8) {
  if (source instanceof Blob) return new Uint8Array(await source.slice(0, n).arrayBuffer());
  if (source instanceof ArrayBuffer) return new Uint8Array(source, 0, Math.min(n, source.byteLength));
  if (ArrayBuffer.isView(source)) return new Uint8Array(source.buffer, source.byteOffset, Math.min(n, source.byteLength));
  return new Uint8Array(0);
}

const abortError = (signal) => signal?.reason ?? new DOMException('The extraction was cancelled', 'AbortError');

let archiveLib = null;
function loadLibarchive() {
  archiveLib ||= import('./vendor/libarchive/libarchive.js').then(({ Archive }) => {
    Archive.init();
    return Archive;
  }).catch((e) => { archiveLib = null; throw e; });
  return archiveLib;
}

// libarchive's nested { dir: { file: File } } tree -> [[path, File]].
function flattenTree(tree, prefix = '', out = []) {
  for (const [key, val] of Object.entries(tree || {})) {
    const path = prefix ? `${prefix}/${key}` : key;
    if (val instanceof Blob) out.push([path, val]);
    else if (val && typeof val === 'object') flattenTree(val, path, out);
  }
  return out;
}

async function extractWithLibarchive(source, { name, skip, onProgress, signal }) {
  if (signal?.aborted) throw abortError(signal);
  const Archive = await loadLibarchive();
  const file = source instanceof File ? source : new File([source], name || 'archive');
  const arch = await Archive.open(file);
  let onAbort = null;
  try {
    // Closing terminates the worker; its pending promises never settle, so
    // every await races the abort.
    const aborted = new Promise((_, reject) => {
      onAbort = () => { arch.close().catch(() => {}); reject(abortError(signal)); };
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    aborted.catch(() => {});
    const race = (p) => Promise.race([p, aborted]);
    if (signal?.aborted) throw abortError(signal);

    if (await race(arch.hasEncryptedData())) throw new Error('Password-protected RAR/7z archives are not supported');
    let count = 0;
    onProgress?.({ phase: 'extract', loaded: 0, total: 0, name: file.name });
    const tree = await race(arch.extractFiles(({ path } = {}) => {
      count++;
      if (!signal?.aborted) onProgress?.({ phase: 'extract', loaded: count, total: 0, name: path || file.name });
    }));
    const out = [];
    out.skipped = [];
    for (const [path, blob] of flattenTree(tree)) {
      if (skip?.(path)) out.skipped.push({ name: path, size: blob.size });
      else out.push({ name: path, blob });
    }
    onProgress?.({ phase: 'extract', loaded: out.length + out.skipped.length, total: out.length + out.skipped.length, name: file.name });
    return out;
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    await arch.close().catch(() => {});
  }
}

// source: Blob/File or ArrayBuffer/Uint8Array. RAR/7z (by name or magic
// bytes) go through libarchive; anything else is treated as a ZIP.
export async function extractArchive(source, { name = '', skip = null, onProgress = null, signal = null } = {}) {
  const kind = archiveKind(await headBytes(source)) || archiveKind(name);
  if (kind === 'rar' || kind === '7z') return extractWithLibarchive(source, { name, skip, onProgress, signal });
  return extractZip(source, { skip });
}

function checkNotHtml(resp) {
  if (/^\s*text\/html/i.test(resp.headers.get('Content-Type') || '')) {
    const err = new Error('The server sent a web page instead of the file (download quota exceeded, sign-in required, or the file is not shared publicly)');
    err.code = 'HTML_RESPONSE';
    throw err;
  }
}

// Download and extract an archive. ZIPs use zip.js extractRemoteZip (Range
// requests skip videos); RAR/7z are downloaded whole (solid archives can't
// be read piecemeal), then extracted with libarchive.
// format: 'zip' | 'rar' | '7z' when known (else from name).
export async function extractRemoteArchive(url, {
  name = '', format = null, skip = null, onProgress = null, signal = null, fetchFn = fetch, size = 0,
} = {}) {
  const kind = format || archiveKind(name);
  if (kind !== 'rar' && kind !== '7z') return extractRemoteZip(url, { skip, onProgress, signal, fetchFn, size });

  const resp = await fetchFn(url, { signal });
  if (!resp.ok) {
    try { resp.body?.cancel?.().catch(() => {}); } catch { /* ignore */ }
    throw new Error(`Download failed (HTTP ${resp.status})`);
  }
  checkNotHtml(resp);
  const expect = Number(size) || Number(resp.headers.get('Content-Length')) || 0;
  const parts = [];
  let loaded = 0;
  const progress = () => onProgress?.({ phase: 'download', loaded, total: expect, fullBytes: expect, skippedBytes: 0 });
  if (resp.body?.getReader) {
    const reader = resp.body.getReader();
    try {
      for (;;) {
        if (signal?.aborted) throw abortError(signal);
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        loaded += value.byteLength;
        progress();
      }
    } catch (e) {
      reader.cancel().catch(() => {});
      throw e;
    }
  } else {
    const buf = new Uint8Array(await resp.arrayBuffer());
    parts.push(buf);
    loaded = buf.byteLength;
    progress();
  }
  if (signal?.aborted) throw abortError(signal);
  const blob = new Blob(parts);
  const out = await extractArchive(blob, { name: name || `download.${kind}`, skip, onProgress, signal });
  out.stats = { downloadedBytes: blob.size, fullBytes: blob.size, usedRange: false };
  return out;
}
