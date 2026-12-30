// Downloads a listed song folder (loose .dtx + audio, no archive) file by
// file with bounded concurrency. Shared by the OneDrive / Google Drive
// (catalog.js) and MEGA (mega.js) folder downloaders. Result has the
// extractRemoteZip shape: [{ name, blob }] + .skipped [{ name, size }] +
// .stats { downloadedBytes, fullBytes, usedRange: false }.

export const MAX_FOLDER_FILES = 250;
export const FOLDER_MAX_DEPTH = 2;

export function abortError(signal) {
  return signal?.reason ?? new DOMException('The download was cancelled', 'AbortError');
}

export function throwIfAborted(signal) {
  if (signal?.aborted) throw abortError(signal);
}

// Thrown by the walkers once a listing passes MAX_FOLDER_FILES.
export function tooManyFilesError() {
  return new Error(`This folder has more than ${MAX_FOLDER_FILES} files — too big for one song folder`);
}

// A fetch Response body -> Blob, reporting bytes as they arrive.
export async function readBodyBlob(resp, onBytes, signal) {
  const reader = resp.body?.getReader?.();
  if (!reader) {
    const buf = await resp.arrayBuffer();
    throwIfAborted(signal);
    onBytes(buf.byteLength);
    return new Blob([buf]);
  }
  const parts = [];
  try {
    for (;;) {
      throwIfAborted(signal);
      const { done, value } = await reader.read();
      if (done) break;
      parts.push(value);
      onBytes(value.byteLength);
    }
  } catch (e) {
    reader.cancel?.().catch(() => {});
    throw e;
  }
  return new Blob(parts);
}

// files: [{ relPath, size, ... }] (already listed, <= MAX_FOLDER_FILES).
// fetchFile(file, signal) -> Response (ok checked here unless it throws).
export async function downloadFolderFiles(files, { skip = null, onProgress = null, signal = null, concurrency = 4, fetchFile }) {
  throwIfAborted(signal);
  if (files.length > MAX_FOLDER_FILES) throw tooManyFilesError();
  const out = [];
  out.skipped = [];
  const kept = [];
  let skippedBytes = 0;
  let fullBytes = 0;
  for (const f of files) {
    const size = Number(f.size) || 0;
    fullBytes += size;
    if (skip?.(f.relPath)) { out.skipped.push({ name: f.relPath, size }); skippedBytes += size; }
    else kept.push(f);
  }
  const total = kept.reduce((a, f) => a + (Number(f.size) || 0), 0);
  let loaded = 0;
  const report = () => onProgress?.({ phase: 'download', loaded, total, fullBytes, skippedBytes });
  report();

  // One failure (or the caller's abort) stops the other workers' fetches.
  const inner = new AbortController();
  const onAbort = () => inner.abort(abortError(signal));
  signal?.addEventListener?.('abort', onAbort, { once: true });
  const blobs = new Array(kept.length);
  let next = 0;
  const worker = async () => {
    while (next < kept.length) {
      throwIfAborted(inner.signal);
      const i = next++;
      const f = kept[i];
      const resp = await fetchFile(f, inner.signal);
      if (!resp.ok) {
        const err = new Error(`Download failed for ${f.relPath} (HTTP ${resp.status})`);
        err.status = resp.status;
        throw err;
      }
      blobs[i] = await readBodyBlob(resp, (n) => { loaded += n; report(); }, inner.signal);
    }
  };
  try {
    await Promise.all(Array.from({ length: Math.max(1, Math.min(concurrency, kept.length)) }, () =>
      worker().catch((e) => { if (!inner.signal.aborted) inner.abort(e); throw e; })));
  } catch (e) {
    throw signal?.aborted ? abortError(signal) : e;
  } finally {
    signal?.removeEventListener?.('abort', onAbort);
  }
  kept.forEach((f, i) => out.push({ name: f.relPath, blob: blobs[i] }));
  out.stats = { downloadedBytes: loaded, fullBytes, usedRange: false };
  return out;
}
