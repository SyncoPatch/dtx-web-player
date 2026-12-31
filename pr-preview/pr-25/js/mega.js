// MEGA public-link downloads in the browser: link parsing, the public API
// (g.api.mega.co.nz, CORS-enabled), attribute decryption, and a decrypting
// fetch for the CDN (gfs*.userstorage.mega.co.nz, CORS-enabled) that answers
// HEAD / Range / full GETs with plaintext, so zip.js extractRemoteZip and
// archive.js extractRemoteArchive can read MEGA files like any other URL.
// Web Crypto only (globalThis.crypto.subtle): runs in browsers and Node 22.

import {
  MAX_FOLDER_FILES, FOLDER_MAX_DEPTH, throwIfAborted, tooManyFilesError, downloadFolderFiles,
} from './folderdl.js';

const API = 'https://g.api.mega.co.nz/cs';
const FOLDER_TTL = 15 * 60 * 1000;
const STREAM_CHUNK = 4 * 1024 * 1024;

const subtle = () => globalThis.crypto.subtle;
const ZERO_IV = new Uint8Array(16);

// ---- links ----

// A MEGA link -> { kind: 'file', fileId, keyStr }
//              | { kind: 'folder-file', folderId, folderKeyStr, fileHandle }
//              | { kind: 'folder-dir', folderId, folderKeyStr, dirHandle }
//              | { kind: 'folder', folderId, folderKeyStr } | null.
export function parseMegaUrl(rawUrl) {
  let u;
  try { u = new URL(String(rawUrl ?? '').trim()); } catch { return null; }
  const host = u.hostname.toLowerCase();
  if (!/^(?:www\.)?mega\.(?:nz|co\.nz)$/.test(host)) return null;
  const path = u.pathname;
  const hash = u.hash.replace(/^#/, '');
  const ID = '[\\w-]+';
  let m;

  if ((m = new RegExp(`^/file/(${ID})/?$`).exec(path)) && /^[\w-]+$/.test(hash)) {
    return { kind: 'file', fileId: m[1], keyStr: hash };
  }
  if ((m = new RegExp(`^/folder/(${ID})/?$`).exec(path))) {
    const h = new RegExp(`^(${ID})(?:/(file|folder)/(${ID}))?(?:/.*)?$`).exec(hash);
    if (!h) return null;
    if (h[2] === 'file') return { kind: 'folder-file', folderId: m[1], folderKeyStr: h[1], fileHandle: h[3] };
    if (h[2] === 'folder') return { kind: 'folder-dir', folderId: m[1], folderKeyStr: h[1], dirHandle: h[3] };
    return { kind: 'folder', folderId: m[1], folderKeyStr: h[1] };
  }
  if (path === '/' || path === '') {
    if ((m = new RegExp(`^!(${ID})!(${ID})$`).exec(hash))) return { kind: 'file', fileId: m[1], keyStr: m[2] };
    if ((m = new RegExp(`^F!(${ID})!(${ID})(?:[?!](${ID}))?$`).exec(hash))) {
      if (m[3]) return { kind: 'folder-file', folderId: m[1], folderKeyStr: m[2], fileHandle: m[3] };
      return { kind: 'folder', folderId: m[1], folderKeyStr: m[2] };
    }
  }
  return null;
}

// ---- crypto helpers ----

// Unpadded URL-safe (or standard) base64 -> bytes.
export function base64UrlToBytes(str) {
  let s = String(str ?? '').replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+/]/g, '');
  while (s.length % 4) s += '=';
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function concat(a, b) {
  const out = new Uint8Array(a.length + b.length);
  out.set(a, 0);
  out.set(b, a.length);
  return out;
}

const importKey = (keyBytes, name, usages) => subtle().importKey('raw', keyBytes, { name }, false, usages);

// AES-CBC decryption with a zero IV and no padding (MEGA zero-pads).
// Web Crypto insists on PKCS#7, so a block that decrypts to 16 × 0x10 is
// appended: E_K(0x10×16 XOR lastCipherBlock), made with one CBC encryption.
export async function aesCbcDecryptRaw(keyBytes, ciphertext) {
  const ct = ciphertext instanceof Uint8Array ? ciphertext : new Uint8Array(ciphertext);
  if (!ct.length) return new Uint8Array(0);
  if (ct.length % 16) throw new Error('AES-CBC ciphertext length must be a multiple of 16');
  const key = await importKey(keyBytes, 'AES-CBC', ['encrypt', 'decrypt']);
  const last = ct.slice(ct.length - 16);
  const enc = new Uint8Array(await subtle().encrypt({ name: 'AES-CBC', iv: last }, key, new Uint8Array(16).fill(0x10)));
  const pad = enc.slice(0, 16);
  return new Uint8Array(await subtle().decrypt({ name: 'AES-CBC', iv: ZERO_IV }, key, concat(ct, pad)));
}

// AES-ECB decryption: every 16-byte block on its own (CBC with a zero IV).
export async function aesEcbDecryptRaw(keyBytes, ciphertext) {
  const ct = ciphertext instanceof Uint8Array ? ciphertext : new Uint8Array(ciphertext);
  if (ct.length % 16) throw new Error('AES-ECB ciphertext length must be a multiple of 16');
  const out = new Uint8Array(ct.length);
  for (let i = 0; i < ct.length; i += 16) out.set(await aesCbcDecryptRaw(keyBytes, ct.subarray(i, i + 16)), i);
  return out;
}

// A 32-byte file key -> { aesKey (16 bytes), nonce (8 bytes) }.
export function unpackFileKey(k32) {
  if (!k32 || k32.length < 32) throw new Error('Invalid MEGA file key');
  const aesKey = new Uint8Array(16);
  for (let i = 0; i < 16; i++) aesKey[i] = k32[i] ^ k32[i + 16];
  return { aesKey, nonce: k32.slice(16, 24) };
}

// The encrypted attribute string -> its JSON object (.n is the file name).
export async function decryptMegaAttr(atB64, aesKey) {
  const plain = await aesCbcDecryptRaw(aesKey, base64UrlToBytes(atB64));
  const text = new TextDecoder().decode(plain).replace(/\0+$/, '');
  if (!text.startsWith('MEGA{')) throw new Error('MEGA: wrong decryption key');
  return JSON.parse(text.slice(4));
}

// AES-CTR counter block: nonce (8 bytes) + block index (big-endian uint64).
export function makeCtrCounter(nonce8, blockIndex) {
  const c = new Uint8Array(16);
  c.set(nonce8.subarray ? nonce8.subarray(0, 8) : nonce8.slice(0, 8), 0);
  new DataView(c.buffer).setBigUint64(8, BigInt(blockIndex), false);
  return c;
}

async function ctrDecrypt(key, nonce, offset, data) {
  return new Uint8Array(await subtle().decrypt({ name: 'AES-CTR', counter: makeCtrCounter(nonce, offset / 16), length: 64 }, key, data));
}

// ---- API ----

const MEGA_ERRORS = {
  [-2]: 'MEGA: invalid link',
  [-3]: 'MEGA is temporarily unavailable — try again in a moment',
  [-9]: 'MEGA: file not found or removed',
  [-11]: 'MEGA: access denied',
  [-14]: 'MEGA: wrong decryption key',
  [-16]: 'MEGA: this file or account has been blocked',
  [-17]: 'MEGA: transfer quota exceeded — try again later',
  [-18]: 'MEGA is temporarily unavailable — try again in a moment',
};

function megaError(code) {
  const err = new Error(MEGA_ERRORS[code] || `MEGA error ${code}`);
  err.code = `MEGA_${code}`;
  err.megaCode = code;
  return err;
}

async function megaApi(fetchFn, query, request, signal) {
  const resp = await fetchFn(`${API}?${query}`, {
    method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: JSON.stringify([request]), signal,
  });
  if (!resp.ok) throw new Error(`MEGA: HTTP ${resp.status}`);
  const data = await resp.json();
  if (typeof data === 'number' && data < 0) throw megaError(data);
  const r = Array.isArray(data) ? data[0] : data;
  if (typeof r === 'number' && r < 0) throw megaError(r);
  if (r && typeof r === 'object' && typeof r.e === 'number' && r.e < 0) throw megaError(r.e);
  if (!r || typeof r !== 'object') throw new Error('MEGA: unexpected API response');
  return r;
}

const folderCache = new Map(); // folderId -> { at, nodes }

export function resetMegaCache() {
  folderCache.clear();
}

async function folderNodes(fetchFn, folderId, signal) {
  const hit = folderCache.get(folderId);
  if (hit && Date.now() - hit.at < FOLDER_TTL) return hit.nodes;
  const r = await megaApi(fetchFn, `id=1&n=${encodeURIComponent(folderId)}`, { a: 'f', c: 1, r: 1 }, signal);
  const nodes = Array.isArray(r.f) ? r.f : [];
  folderCache.set(folderId, { at: Date.now(), nodes });
  return nodes;
}

// node.k: "<owner>:<encKey>[/<owner>:<encKey>…]"; prefer the folder's own entry.
function nodeEncKey(k, folderId) {
  const parts = String(k || '').split('/').map((p) => p.split(':')).filter((p) => p.length === 2 && p[1]);
  return (parts.find((p) => p[0] === folderId) || parts[0])?.[1] || null;
}

function rangeHeader(headers) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get('Range');
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === 'range') return v;
  return null;
}

function cdnFailure(resp) {
  if (resp.status === 509) {
    const err = megaError(-17);
    err.status = 509;
    return err;
  }
  const err = new Error(`MEGA download failed (HTTP ${resp.status})`);
  err.status = resp.status;
  return err;
}

// fetch-compatible reader of the decrypted file (ignores its url argument).
function makeDecryptFetch({ cdnUrl, size, aesKey, nonce, fetchFn, signal: baseSignal }) {
  let keyPromise = null;
  const ctrKey = () => (keyPromise ||= importKey(aesKey, 'AES-CTR', ['decrypt']));

  return async function decryptFetch(_url, init = {}) {
    const signal = init.signal || baseSignal || null;
    if (String(init.method || 'GET').toUpperCase() === 'HEAD') {
      return new Response(null, { status: 200, headers: { 'Content-Length': String(size), 'Accept-Ranges': 'bytes' } });
    }

    const range = rangeHeader(init.headers);
    if (range) {
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
      if (!m || (m[1] === '' && m[2] === '')) return new Response(null, { status: 416 });
      let start, end;
      if (m[1] === '') { start = Math.max(0, size - Number(m[2])); end = size - 1; } // suffix range
      else { start = Number(m[1]); end = m[2] === '' ? size - 1 : Number(m[2]); }
      const fetchEnd = Math.min(size - 1, end);
      if (start > fetchEnd) {
        return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${size}` } });
      }
      const alignedStart = start - (start % 16);
      const resp = await fetchFn(`${cdnUrl}/${alignedStart}-${fetchEnd}`, { signal });
      if (!resp.ok) return resp;
      const enc = new Uint8Array(await resp.arrayBuffer());
      const dec = await ctrDecrypt(await ctrKey(), nonce, alignedStart, enc);
      const plain = dec.slice(start - alignedStart, fetchEnd - alignedStart + 1);
      return new Response(plain, {
        status: 206,
        headers: { 'Content-Length': String(plain.byteLength), 'Content-Range': `bytes ${start}-${fetchEnd}/${size}` },
      });
    }

    // Whole file: 4 MB aligned chunks, decrypted as they arrive.
    let off = 0;
    const body = new ReadableStream({
      async pull(controller) {
        try {
          if (off >= size) { controller.close(); return; }
          if (signal?.aborted) throw signal.reason ?? new DOMException('The download was cancelled', 'AbortError');
          const chunkEnd = Math.min(size, off + STREAM_CHUNK) - 1;
          const resp = await fetchFn(`${cdnUrl}/${off}-${chunkEnd}`, { signal });
          if (!resp.ok) throw cdnFailure(resp);
          const enc = new Uint8Array(await resp.arrayBuffer());
          if (!enc.length) throw new Error('MEGA download ended early');
          controller.enqueue(await ctrDecrypt(await ctrKey(), nonce, off, enc));
          off += enc.length;
          if (off >= size) controller.close();
        } catch (e) {
          controller.error(e);
        }
      },
    }, { highWaterMark: 0 });
    return new Response(body, { status: 200, headers: { 'Content-Length': String(size) } });
  };
}

function keyBytes(str) {
  try { return base64UrlToBytes(str); } catch { return new Uint8Array(0); }
}

// A MEGA file link (standalone, or a file inside a shared folder) ->
// { url (CDN base), name, size, fetchFn (decrypting; HEAD / Range / full) }.
export async function resolveMegaDownload(rawUrl, { fetchFn = fetch, signal = null } = {}) {
  const link = parseMegaUrl(rawUrl);
  if (!link) throw new Error('Not a MEGA link');
  if (link.kind === 'folder' || link.kind === 'folder-dir') throw new Error('This MEGA link is a folder, not a single file');

  let aesKey, nonce, attrB64, g;
  if (link.kind === 'file') {
    const k32 = keyBytes(link.keyStr);
    if (k32.length !== 32) throw new Error('MEGA link has no valid decryption key');
    ({ aesKey, nonce } = unpackFileKey(k32));
    g = await megaApi(fetchFn, 'id=1', { a: 'g', g: 1, ssl: 2, p: link.fileId }, signal);
    attrB64 = g.at;
  } else {
    const folderKey = keyBytes(link.folderKeyStr);
    if (folderKey.length !== 16) throw new Error('MEGA folder link has no valid decryption key');
    const nodes = await folderNodes(fetchFn, link.folderId, signal);
    const node = nodes.find((n) => n?.h === link.fileHandle);
    if (!node) throw megaError(-9);
    if (node.t !== 0 && node.t != null) throw new Error('This MEGA link points to a folder, not a file');
    const enc = nodeEncKey(node.k, link.folderId);
    if (!enc) throw new Error('MEGA: file key missing');
    const k32 = await aesEcbDecryptRaw(folderKey, base64UrlToBytes(enc));
    ({ aesKey, nonce } = unpackFileKey(k32));
    attrB64 = node.a;
    g = await megaApi(fetchFn, `id=2&n=${encodeURIComponent(link.folderId)}`, { a: 'g', g: 1, ssl: 2, n: link.fileHandle }, signal);
  }

  const cdnUrl = typeof g.g === 'string' ? g.g : Array.isArray(g.g) ? g.g[0] : '';
  if (!cdnUrl) throw new Error('MEGA did not return a download URL (the file may be unavailable)');
  const size = Number(g.s) || 0;
  let name = '';
  if (attrB64) name = String((await decryptMegaAttr(attrB64, aesKey))?.n || '');

  return { url: cdnUrl, name, size, fetchFn: makeDecryptFetch({ cdnUrl, size, aesKey, nonce, fetchFn, signal }) };
}

// A node's decrypted { aesKey, nonce?, name }, or null if undecryptable.
async function decryptFolderNode(node, folderKey, folderId) {
  const enc = nodeEncKey(node.k, folderId);
  if (!enc) return null;
  try {
    const k = await aesEcbDecryptRaw(folderKey, base64UrlToBytes(enc));
    const { aesKey, nonce } = node.t === 0 ? unpackFileKey(k) : { aesKey: k, nonce: null };
    const name = String((await decryptMegaAttr(node.a, aesKey))?.n || '');
    return name ? { aesKey, nonce, name } : null;
  } catch {
    return null;
  }
}

// A loose song folder inside a shared MEGA folder
// (mega.nz/folder/<id>#<key>/folder/<dirHandle>) -> extractRemoteZip-style
// [{ name, blob }] (.skipped, .stats). Uses the cached folder listing,
// decrypts the sub-tree (to FOLDER_MAX_DEPTH), asks for CDN URLs only for
// files that aren't skipped, and decrypts them as they stream, 3 at a time.
export async function downloadMegaFolder(rawUrl, { skip = null, onProgress = null, signal = null, fetchFn = fetch } = {}) {
  const link = parseMegaUrl(rawUrl);
  if (link?.kind !== 'folder-dir') throw new Error('Not a MEGA song-folder link');
  const folderKey = keyBytes(link.folderKeyStr);
  if (folderKey.length !== 16) throw new Error('MEGA folder link has no valid decryption key');
  throwIfAborted(signal);

  const nodes = await folderNodes(fetchFn, link.folderId, signal);
  if (!nodes.some((n) => n?.h === link.dirHandle && n.t === 1)) throw megaError(-9);
  const byParent = new Map();
  for (const n of nodes) {
    if (!n?.h || (n.t !== 0 && n.t !== 1)) continue;
    if (!byParent.has(n.p)) byParent.set(n.p, []);
    byParent.get(n.p).push(n);
  }

  const files = [];
  const walk = async (handle, prefix, depth) => {
    const subs = [];
    for (const n of byParent.get(handle) || []) {
      const d = await decryptFolderNode(n, folderKey, link.folderId);
      if (!d) continue;
      if (n.t === 1) { subs.push([n, d]); continue; }
      files.push({ relPath: prefix + d.name, size: Number(n.s) || 0, h: n.h, aesKey: d.aesKey, nonce: d.nonce });
      if (files.length > MAX_FOLDER_FILES) throw tooManyFilesError();
    }
    if (depth >= FOLDER_MAX_DEPTH) return;
    for (const [n, d] of subs) await walk(n.h, `${prefix}${d.name}/`, depth + 1);
  };
  await walk(link.dirHandle, '', 0);

  return downloadFolderFiles(files, {
    skip, onProgress, signal, concurrency: 3,
    fetchFile: async (f, sig) => {
      const g = await megaApi(fetchFn, `id=2&n=${encodeURIComponent(link.folderId)}`, { a: 'g', g: 1, ssl: 2, n: f.h }, sig);
      const cdnUrl = typeof g.g === 'string' ? g.g : Array.isArray(g.g) ? g.g[0] : '';
      if (!cdnUrl) throw new Error(`MEGA did not return a download URL for ${f.relPath}`);
      const size = Number(g.s) || f.size;
      return makeDecryptFetch({ cdnUrl, size, aesKey: f.aesKey, nonce: f.nonce, fetchFn, signal: sig })(cdnUrl, { signal: sig });
    },
  });
}
