// CORS relay for DTX Player catalog downloads (Cloudflare Worker, ES module,
// zero dependencies). Lets the web app download song archives from hosts that
// don't send CORS headers. Locked down to an origin allowlist and a host
// allowlist so it can't be used as an open proxy.
//
//   GET  /resolve?url=<MediaFire or Dropbox file page>  -> { url, direct: true }
//   GET|HEAD /proxy?url=<allowlisted file URL>          -> the file, streamed
//
// env.ALLOWED_ORIGINS (optional): comma-separated origins, e.g.
//   "https://example.github.io,http://localhost"
// (http://localhost and http://127.0.0.1 match any port).

const DEFAULT_ORIGINS = ['https://syncopatch.github.io', 'http://localhost', 'http://127.0.0.1'];

const ALLOWED_HOSTS = [
  'backblazeb2.com', 'mediafire.com', 'dropbox.com', 'dl.dropboxusercontent.com', 'dropboxusercontent.com',
  'archive.org', 'fc2.com', 'fc2.net', 'fc2blog.us', 'getuploader.com', 'shaoppp.com', 'futabe.yokochou.com',
  'dtx.furukon.com', 'hapadona.com', 'blogspot.com', 'github.com', 'githubusercontent.com', 'box.com', 'bowlroll.net',
];

const MAX_REDIRECTS = 5;
const EXPOSE = 'Content-Length, Content-Range, Accept-Ranges, Content-Disposition, Content-Type';
const UA = 'Mozilla/5.0 (compatible; DTXPlayerRelay/1.0)';

function allowedOrigins(env) {
  const list = String(env?.ALLOWED_ORIGINS || '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
  return list.length ? list : DEFAULT_ORIGINS;
}

function originAllowed(origin, env) {
  if (!origin) return false;
  let o;
  try { o = new URL(origin); } catch { return false; }
  const bare = `${o.protocol}//${o.host}`;
  for (const a of allowedOrigins(env)) {
    if (a === bare) return true;
    let u;
    try { u = new URL(a); } catch { continue; }
    // localhost / 127.0.0.1 entries without a port match any port.
    if (!u.port && (u.hostname === 'localhost' || u.hostname === '127.0.0.1')
      && u.protocol === o.protocol && u.hostname === o.hostname) return true;
  }
  return false;
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

// An absolute http(s) URL on an allowlisted host (no IPs, no credentials) -> URL, else null.
function checkTarget(raw) {
  let u;
  try { u = new URL(raw); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password) return null;
  const host = u.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || IPV4.test(host) || host.includes(':') || host.startsWith('[')) return null;
  if (!ALLOWED_HOSTS.some((d) => host === d || host.endsWith('.' + d))) return null;
  return u;
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin,
    'Access-Control-Expose-Headers': EXPOSE,
    Vary: 'Origin',
  };
}

function json(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store', ...corsHeaders(origin) },
  });
}

const fail = (message, status, origin) => json({ error: message }, status, origin);

// fetch with manual redirects, re-checking every hop against the allowlist.
async function fetchFollow(url, init) {
  let cur = url;
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const resp = await fetch(cur.toString(), { ...init, redirect: 'manual' });
    if (resp.status < 300 || resp.status >= 400 || !resp.headers.get('Location')) return { resp, url: cur };
    const next = checkTarget(new URL(resp.headers.get('Location'), cur).toString());
    try { resp.body?.cancel(); } catch { /* ignore */ }
    if (!next) throw Object.assign(new Error('Redirected to a host that is not allowed'), { status: 403 });
    cur = next;
  }
  throw Object.assign(new Error('Too many redirects'), { status: 508 });
}

// ---- /resolve ----

function decodeBase64(s) {
  try { return atob(s); } catch { return ''; }
}

async function resolveMediaFire(target) {
  const { resp } = await fetchFollow(target, { headers: { 'User-Agent': UA, Accept: 'text/html' } });
  if (!resp.ok) throw Object.assign(new Error(`MediaFire: HTTP ${resp.status}`), { status: 502 });
  const ct = resp.headers.get('Content-Type') || '';
  if (!/text\/html/i.test(ct)) {
    // Already a file (direct download link).
    try { resp.body?.cancel(); } catch { /* ignore */ }
    return target.toString();
  }
  const html = await resp.text();
  const DIRECT = /https?:\/\/download\d+\.mediafire\.com\/[^"'<>\s]+/;
  const candidates = [];
  for (const m of html.matchAll(/data-scrambled-url="([^"]+)"/g)) candidates.push(decodeBase64(m[1]));
  for (const m of html.matchAll(/href="([^"]+)"/g)) candidates.push(m[1]);
  candidates.push(html);
  for (const c of candidates) {
    const m = DIRECT.exec(c.replace(/&amp;/g, '&'));
    if (m && checkTarget(m[0])) return m[0];
  }
  throw Object.assign(new Error('MediaFire: download link not found (removed, private, or a folder)'), { status: 404 });
}

async function resolveDropbox(target) {
  const u = new URL(target.toString());
  u.searchParams.delete('raw');
  u.searchParams.set('dl', '1');
  let cur = checkTarget(u.toString());
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    const resp = await fetch(cur.toString(), { method: 'HEAD', redirect: 'manual', headers: { 'User-Agent': UA } });
    const loc = resp.headers.get('Location');
    if (resp.status >= 300 && resp.status < 400 && loc) {
      const next = checkTarget(new URL(loc, cur).toString());
      if (!next) throw Object.assign(new Error('Dropbox redirected to a host that is not allowed'), { status: 403 });
      cur = next;
      continue;
    }
    if (!resp.ok) throw Object.assign(new Error(`Dropbox: HTTP ${resp.status}`), { status: resp.status === 404 ? 404 : 502 });
    if (/text\/html/i.test(resp.headers.get('Content-Type') || '')) {
      throw Object.assign(new Error('Dropbox sent a web page (folder link, removed, or private)'), { status: 404 });
    }
    return cur.toString();
  }
  throw Object.assign(new Error('Too many redirects'), { status: 508 });
}

async function handleResolve(target, origin) {
  const host = target.hostname.toLowerCase();
  let url;
  if (host === 'mediafire.com' || host.endsWith('.mediafire.com')) url = await resolveMediaFire(target);
  else if (host === 'dropbox.com' || host.endsWith('.dropbox.com')) url = await resolveDropbox(target);
  else return fail('Resolve supports MediaFire and Dropbox links only', 400, origin);
  return json({ url, direct: true }, 200, origin);
}

// ---- /proxy ----

async function handleProxy(request, target, origin) {
  const headers = { 'User-Agent': UA };
  const range = request.headers.get('Range');
  if (range) headers.Range = range;
  const { resp } = await fetchFollow(target, { method: request.method, headers });
  const out = new Headers(corsHeaders(origin));
  for (const h of ['Content-Length', 'Content-Range', 'Accept-Ranges', 'Content-Disposition', 'Content-Type', 'Last-Modified', 'ETag']) {
    const v = resp.headers.get(h);
    if (v) out.set(h, v);
  }
  out.set('Cache-Control', 'no-store');
  return new Response(request.method === 'HEAD' ? null : resp.body, { status: resp.status, headers: out });
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';
    const okOrigin = originAllowed(origin, env);
    const url = new URL(request.url);

    if (request.method === 'OPTIONS') {
      if (!okOrigin) return new Response(null, { status: 403 });
      return new Response(null, {
        status: 204,
        headers: {
          ...corsHeaders(origin),
          'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS',
          'Access-Control-Allow-Headers': 'Range',
          'Access-Control-Max-Age': '86400',
        },
      });
    }
    if (!okOrigin) return new Response('Origin not allowed', { status: 403, headers: { Vary: 'Origin' } });
    if (request.method !== 'GET' && request.method !== 'HEAD') return fail('Method not allowed', 405, origin);

    const target = checkTarget(url.searchParams.get('url') || '');
    if (!target) return fail('Missing url, or host not allowed', 400, origin);

    try {
      if (url.pathname === '/resolve') return await handleResolve(target, origin);
      if (url.pathname === '/proxy') return await handleProxy(request, target, origin);
      return fail('Not found', 404, origin);
    } catch (e) {
      return fail(e?.message || 'Relay error', e?.status || 502, origin);
    }
  },
};
