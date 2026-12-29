// Minimal ZIP extractor built on the browser's native DecompressionStream.
// Supports stored (0) and deflate (8) entries, Shift-JIS or UTF-8 file names,
// and Zip64. Encrypted archives are rejected.
//
// Reads lazily from a Blob/File: only the central directory and the small
// local headers are read up front. Stored entries come back as zero-copy
// slices of the source, deflated ones are inflated one at a time, and
// skipped entries are never read. So a multi-GB package (or one full of
// videos) never has to fit in memory at once.
//
// extractRemoteZip does the same over HTTP: with Range requests it fetches
// the end records and central directory first, then only the kept entries'
// bytes, merged into a few contiguous requests (so a 300 MB skipped BGA video
// is never downloaded). Servers without Range support get one plain GET.

const SIG_EOCD = 0x06054b50;
const SIG_EOCD64_LOC = 0x07064b50;
const SIG_EOCD64 = 0x06064b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_LOCAL = 0x04034b50;

// The end record (22 bytes) can be preceded by a comment of up to 64 KB and
// the Zip64 locator (20 bytes).
const TAIL_MAX = 22 + 65535 + 20;

const utf8 = new TextDecoder('utf-8');

function decodeName(bytes, isUtf8) {
  if (!isUtf8) {
    // Zips made on Japanese Windows almost always use Shift-JIS names.
    try { return new TextDecoder('shift_jis', { fatal: true }).decode(bytes); }
    catch { /* fall through */ }
  }
  return utf8.decode(bytes);
}

const view = (b) => new DataView(b.buffer, b.byteOffset, b.byteLength);

async function readRange(blob, start, end) {
  return new Uint8Array(await blob.slice(start, end).arrayBuffer());
}

function inflateRaw(blob) {
  const stream = blob.stream().pipeThrough(new DecompressionStream('deflate-raw'));
  return new Response(stream).blob();
}

// ---- shared structure parsing ----

// Find the end-of-central-directory record in the archive's last bytes
// (scanning back past any comment). Returns { count, cdSize, cdOff, z64Off }:
// z64Off is the absolute offset of the Zip64 end record when its values are
// needed (null otherwise).
function parseEocd(tail) {
  const tdv = view(tail);
  let eocd = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tdv.getUint32(i, true) === SIG_EOCD) { eocd = i; break; }
  }
  if (eocd < 0) throw new Error('Not a ZIP file (end-of-central-directory not found)');
  const info = {
    count: tdv.getUint16(eocd + 10, true),
    cdSize: tdv.getUint32(eocd + 12, true),
    cdOff: tdv.getUint32(eocd + 16, true),
    z64Off: null,
  };
  if (info.count === 0xFFFF || info.cdSize === 0xFFFFFFFF || info.cdOff === 0xFFFFFFFF) {
    const loc = eocd - 20;
    if (loc >= 0 && tdv.getUint32(loc, true) === SIG_EOCD64_LOC) {
      info.z64Off = Number(tdv.getBigUint64(loc + 8, true));
    }
  }
  return info;
}

// Take count / size / offset from the 56-byte Zip64 end record, if valid.
function applyZip64(info, rec) {
  const rdv = view(rec);
  if (rec.length === 56 && rdv.getUint32(0, true) === SIG_EOCD64) {
    info.count = Number(rdv.getBigUint64(32, true));
    info.cdSize = Number(rdv.getBigUint64(40, true));
    info.cdOff = Number(rdv.getBigUint64(48, true));
  }
}

// Walk the central directory: every record, directories included, as
// { name, flags, method, compSize, uncompSize, localOff, nameLen, extraLen, isDir }.
function parseCentralDirectory(cd, count) {
  const dv = view(cd);
  const records = [];
  let p = 0;
  for (let n = 0; n < count && p + 46 <= cd.length; n++) {
    if (dv.getUint32(p, true) !== SIG_CENTRAL) break;
    const flags = dv.getUint16(p + 8, true);
    const method = dv.getUint16(p + 10, true);
    let compSize = dv.getUint32(p + 20, true);
    let uncompSize = dv.getUint32(p + 24, true);
    const nameLen = dv.getUint16(p + 28, true);
    const extraLen = dv.getUint16(p + 30, true);
    const commentLen = dv.getUint16(p + 32, true);
    let localOff = dv.getUint32(p + 42, true);
    const name = decodeName(cd.subarray(p + 46, p + 46 + nameLen), (flags & 0x800) !== 0);

    if (compSize === 0xFFFFFFFF || uncompSize === 0xFFFFFFFF || localOff === 0xFFFFFFFF) {
      let ep = p + 46 + nameLen;
      const eend = ep + extraLen;
      while (ep + 4 <= eend) {
        const id = dv.getUint16(ep, true);
        const sz = dv.getUint16(ep + 2, true);
        if (id === 0x0001) {
          let fp = ep + 4;
          if (uncompSize === 0xFFFFFFFF) { uncompSize = Number(dv.getBigUint64(fp, true)); fp += 8; }
          if (compSize === 0xFFFFFFFF) { compSize = Number(dv.getBigUint64(fp, true)); fp += 8; }
          if (localOff === 0xFFFFFFFF) { localOff = Number(dv.getBigUint64(fp, true)); fp += 8; }
        }
        ep += 4 + sz;
      }
    }

    p += 46 + nameLen + extraLen + commentLen;
    records.push({ name, flags, method, compSize, uncompSize, localOff, nameLen, extraLen, isDir: name.endsWith('/') });
  }
  return records;
}

// Regular-file records; throws on the first encrypted one.
function fileEntries(records) {
  const out = [];
  for (const r of records) {
    if (r.isDir) continue;
    if (r.flags & 0x1) throw new Error(`"${r.name}" is encrypted — password-protected ZIPs are not supported`);
    out.push(r);
  }
  return out;
}

// Offset (within blob) of an entry's data, from its local header at `rel`
// (whose name/extra lengths can differ from the central directory's); -1 if
// there is no valid local header there.
async function localDataStart(blob, rel) {
  if (rel < 0 || rel + 30 > blob.size) return -1;
  const ldv = view(await readRange(blob, rel, rel + 30));
  if (ldv.getUint32(0, true) !== SIG_LOCAL) return -1;
  return rel + 30 + ldv.getUint16(26, true) + ldv.getUint16(28, true);
}

// Compressed bytes -> file data; null for unsupported compression methods.
function decodeData(comp, method) {
  if (method === 0) return comp;
  if (method === 8) return inflateRaw(comp);
  return null;
}

// ---- local Blob / ArrayBuffer ----

// source: Blob/File (preferred) or ArrayBuffer/Uint8Array.
// opts.skip(name) -> true leaves an entry unread; it is listed in .skipped.
// Returns [{ name, blob }] for every regular file, with
// .skipped = [{ name, size }] (size uncompressed) attached to the array.
export async function extractZip(source, { skip = null } = {}) {
  const blob = source instanceof Blob ? source : new Blob([source]);
  const len = blob.size;

  const info = parseEocd(await readRange(blob, Math.max(0, len - TAIL_MAX), len));
  if (info.z64Off != null) applyZip64(info, await readRange(blob, info.z64Off, info.z64Off + 56));
  const cd = await readRange(blob, info.cdOff, Math.min(len, info.cdOff + info.cdSize));
  const entries = fileEntries(parseCentralDirectory(cd, info.count));

  const out = [];
  out.skipped = [];
  for (const e of entries) {
    if (skip?.(e.name)) { out.skipped.push({ name: e.name, size: e.uncompSize }); continue; }
    const start = await localDataStart(blob, e.localOff);
    if (start < 0) continue;
    const data = await decodeData(blob.slice(start, start + e.compSize), e.method);
    if (data) out.push({ name: e.name, blob: data });
  }
  return out;
}

// ---- remote (HTTP Range) ----

// Merge byte spans ({ start, end (exclusive), ... }, any order) into
// contiguous request chunks [{ start, end, items }]: a span joins the current
// chunk when the gap before it is at most maxGap and the chunk would stay
// within maxSpan bytes. Larger gaps (skipped videos) stay unrequested.
export function coalesceByteRanges(spans, { maxGap = 262144, maxSpan = 33554432 } = {}) {
  const sorted = [...spans].sort((a, b) => a.start - b.start || a.end - b.end);
  const chunks = [];
  let cur = null;
  for (const s of sorted) {
    if (cur && s.start - cur.end <= maxGap && Math.max(cur.end, s.end) - cur.start <= maxSpan) {
      cur.end = Math.max(cur.end, s.end);
      cur.items.push(s);
    } else {
      cur = { start: s.start, end: s.end, items: [s] };
      chunks.push(cur);
    }
  }
  return chunks;
}

const RANGE_MIN_BYTES = 2 * 1024 * 1024;

function throwIfAborted(signal) {
  if (signal?.aborted) throw signal.reason ?? new DOMException('The download was cancelled', 'AbortError');
}

// Hosts answer quota/permission problems with a 200 web page, not an error.
function checkNotHtml(resp) {
  if (/^\s*text\/html/i.test(resp.headers.get('Content-Type') || '')) {
    const err = new Error('The server sent a web page instead of the file (download quota exceeded, sign-in required, or the file is not shared publicly)');
    err.code = 'HTML_RESPONSE';
    throw err;
  }
}

function discardBody(resp) {
  try { resp.body?.cancel?.().catch(() => {}); } catch { /* ignore */ }
}

// A response body as Blob parts, streamed (onBytes(n) per piece).
async function readBody(resp, signal, onBytes) {
  const parts = [];
  if (resp.body?.getReader) {
    const reader = resp.body.getReader();
    try {
      for (;;) {
        throwIfAborted(signal);
        const { done, value } = await reader.read();
        if (done) break;
        parts.push(value);
        onBytes?.(value.byteLength);
      }
    } catch (e) {
      reader.cancel().catch(() => {});
      throw e;
    }
  } else {
    const buf = new Uint8Array(await resp.arrayBuffer());
    parts.push(buf);
    onBytes?.(buf.byteLength);
  }
  throwIfAborted(signal);
  return parts;
}

// Download a whole response, then extract it locally.
async function extractWholeResponse(resp, total, { skip, onProgress, signal }) {
  const expect = total || Number(resp.headers.get('Content-Length')) || 0;
  let loaded = 0;
  const parts = await readBody(resp, signal, (n) => {
    loaded += n;
    onProgress?.({ phase: 'download', loaded, total: expect, fullBytes: expect, skippedBytes: 0 });
  });
  const blob = new Blob(parts);
  const out = await extractZip(blob, { skip });
  out.stats = { downloadedBytes: blob.size, fullBytes: total || blob.size, usedRange: false };
  return out;
}

async function extractByRanges(url, tail, tailStart, total, { skip, onProgress, signal, fetchFn }) {
  let downloadedBytes = tail.length;
  const getRange = async (start, end, onBytes) => {
    const resp = await fetchFn(url, { headers: { Range: `bytes=${start}-${end - 1}` }, signal });
    checkNotHtml(resp);
    if (resp.status !== 206) {
      discardBody(resp);
      throw new Error(`Range request failed (HTTP ${resp.status})`);
    }
    const parts = await readBody(resp, signal, (n) => { downloadedBytes += n; onBytes?.(n); });
    return new Blob(parts);
  };
  const fromTail = (start, end) => tail.subarray(start - tailStart, end - tailStart);
  const inTail = (start, end) => start >= tailStart && end <= total;

  const info = parseEocd(tail);
  if (info.z64Off != null) {
    const o = info.z64Off, e = Math.min(total, o + 56);
    applyZip64(info, inTail(o, e) ? fromTail(o, e) : await readRange(await getRange(o, e), 0, 56));
  }
  const cdEnd = Math.min(total, info.cdOff + info.cdSize);
  const cd = inTail(info.cdOff, cdEnd)
    ? fromTail(info.cdOff, cdEnd)
    : new Uint8Array(await (await getRange(info.cdOff, cdEnd)).arrayBuffer());
  const records = parseCentralDirectory(cd, info.count);
  fileEntries(records); // reject encrypted archives before downloading anything

  // Every record (skipped ones and directories too) bounds the one before
  // it, so each entry's span ends exactly where the next local header starts.
  const all = [...records].sort((a, b) => a.localOff - b.localOff);
  const kept = [];
  const skipped = [];
  let skippedBytes = 0;
  for (let i = 0; i < all.length; i++) {
    const e = all[i];
    let end = i + 1 < all.length ? Math.max(all[i + 1].localOff, e.localOff) : info.cdOff;
    if (end < e.localOff + 30 + e.nameLen + e.compSize || end > total) {
      end = Math.min(total, e.localOff + 30 + e.nameLen + e.extraLen + 1024 + e.compSize);
    }
    if (e.isDir) continue;
    if (skip(e.name)) {
      skipped.push({ name: e.name, size: e.uncompSize });
      skippedBytes += end - e.localOff;
    } else if (e.method === 0 || e.method === 8) {
      kept.push({ start: e.localOff, end, entry: e });
    }
  }

  const chunks = coalesceByteRanges(kept);
  const keptBytes = chunks.reduce((s, c) => s + (c.end - c.start), 0);
  let loaded = 0;
  let extracted = 0;
  const out = [];
  out.skipped = skipped;
  onProgress?.({ phase: 'download', loaded, total: keptBytes, fullBytes: total, skippedBytes });

  for (const chunk of chunks) {
    const blob = await getRange(chunk.start, chunk.end, (n) => {
      loaded += n;
      onProgress?.({ phase: 'download', loaded, total: keptBytes, fullBytes: total, skippedBytes });
    });
    for (const { entry: e } of chunk.items) {
      throwIfAborted(signal);
      const start = await localDataStart(blob, e.localOff - chunk.start);
      if (start >= 0) {
        // An unusually large local extra field can push the data past the
        // span: fetch just that entry's bytes.
        let comp;
        if (start + e.compSize <= blob.size) comp = blob.slice(start, start + e.compSize);
        else {
          const abs = chunk.start + start;
          comp = await getRange(abs, abs + e.compSize);
        }
        const data = await decodeData(comp, e.method);
        if (data) out.push({ name: e.name, blob: data });
      }
      extracted++;
      onProgress?.({ phase: 'extract', loaded: extracted, total: kept.length, name: e.name });
    }
  }
  out.stats = { downloadedBytes, fullBytes: total, usedRange: true };
  return out;
}

// Download and extract a ZIP from a URL. With skip set and a server that
// answers Range requests (206), only the kept entries' bytes are fetched;
// otherwise the whole file is downloaded and extracted.
// Note: Google Drive (drive.usercontent.google.com) exposes Content-Length
// to CORS but not Accept-Ranges / Content-Range, so Range mode is detected
// from the 206 status alone, never from Accept-Ranges.
// onProgress({ phase: 'download', loaded, total, fullBytes, skippedBytes })
// and ({ phase: 'extract', loaded, total, name }) in Range mode.
// Returns the extractZip array with .skipped and
// .stats = { downloadedBytes, fullBytes, usedRange }.
// Errors with err.code === 'HTML_RESPONSE' when the host sent a web page.
// size: the file's byte size when already known (e.g. from a Drive/OneDrive
// metadata call) — skips the HEAD probe.
export async function extractRemoteZip(url, { skip = null, onProgress = null, signal = null, fetchFn = fetch, size = 0 } = {}) {
  const opts = { skip, onProgress, signal, fetchFn };
  let headOk = false;
  let total = 0;
  if (Number(size) > 0) {
    headOk = true;
    total = Number(size);
  } else {
    try {
      const head = await fetchFn(url, { method: 'HEAD', signal });
      if (head.ok) {
        checkNotHtml(head);
        headOk = true;
        total = Number(head.headers.get('Content-Length')) || 0;
      }
    } catch (e) {
      if (e?.code === 'HTML_RESPONSE') throw e;
      throwIfAborted(signal);
      // HEAD refused (CORS, 405, network): fall back to a plain GET.
    }
  }

  if (headOk && total > RANGE_MIN_BYTES && skip) {
    const tailStart = Math.max(0, total - TAIL_MAX);
    let resp = null;
    try {
      resp = await fetchFn(url, { headers: { Range: `bytes=${tailStart}-${total - 1}` }, signal });
    } catch (e) {
      if (signal?.aborted || e?.name === 'AbortError' || e?.code === 'HTML_RESPONSE') throw e;
      // Range preflight refused (CORS, network): fall back to a plain GET.
    }
    if (resp) {
      checkNotHtml(resp);
      if (resp.status === 206) {
        const tail = new Uint8Array(await new Blob(await readBody(resp, signal)).arrayBuffer());
        if (tail.length === total - tailStart) return extractByRanges(url, tail, tailStart, total, opts);
        // The server answered some other range: download it all instead.
      } else if (resp.status === 200) {
        return extractWholeResponse(resp, total, opts); // Range ignored: this is the whole file
      } else {
        discardBody(resp);
      }
    }
  }

  const resp = await fetchFn(url, { signal });
  if (!resp.ok) {
    discardBody(resp);
    throw new Error(`Download failed (HTTP ${resp.status})`);
  }
  checkNotHtml(resp);
  return extractWholeResponse(resp, total, opts);
}
