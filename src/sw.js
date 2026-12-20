/* Alloy service worker (stage 1) */
importScripts('codec.js');

const BASE = new URL('./', self.location).pathname; // e.g. "/alloy/"
const RELAY = BASE + 'r';
const SKIP_REQ_HEADERS = new Set([
  'host', 'origin', 'referer', 'cookie', 'connection', 'content-length',
  'accept-encoding', 'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-user',
]);

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', (e) => e.respondWith(handle(e)));

function decodeProxied(href) {
  try {
    const u = new URL(href);
    if (u.origin !== self.location.origin) return null;
    return AlloyCodec.decode(u.pathname + u.search, BASE);
  } catch { return null; }
}

// Which real page is this request coming from? (null = not a proxied page)
async function contextUrl(e) {
  const candidates = [];
  if (e.request.referrer && e.request.referrer !== 'about:client') candidates.push(e.request.referrer);
  const id = e.clientId || e.resultingClientId;
  if (id) {
    const c = await self.clients.get(id);
    if (c && c.url) candidates.push(c.url);
  }
  for (const c of candidates) {
    const real = decodeProxied(c);
    if (real) return real;
  }
  return null;
}

async function handle(e) {
  const req = e.request;
  const url = new URL(req.url);
  const same = url.origin === self.location.origin;

  // Engine assets and the relay itself: never proxy.
  if (same && url.pathname.startsWith(BASE) && !url.pathname.startsWith(BASE + '~/')) {
    return fetch(req);
  }

  let target = same ? decodeProxied(req.url) : null;
  if (!target) {
    const ctx = await contextUrl(e);
    if (!ctx) return fetch(req); // not a proxied page: leave alone
    // Same-origin request from a proxied page (e.g. "/img.png") -> real origin.
    target = same ? new URL(url.pathname + url.search, ctx).href : req.url;
  }
  return viaRelay(req, target);
}

async function viaRelay(req, target) {
  const headers = {};
  for (const [k, v] of req.headers) if (!SKIP_REQ_HEADERS.has(k)) headers[k] = v;
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer();

  let r;
  try {
    r = await fetch(RELAY, {
      method: 'POST',
      cache: 'no-store',
      headers: {
        'x-alloy-url': encodeURIComponent(target),
        'x-alloy-method': req.method,
        'x-alloy-headers': encodeURIComponent(JSON.stringify(headers)),
      },
      body,
    });
  } catch (err) {
    return new Response('Alloy: relay unreachable: ' + err.message, { status: 502 });
  }

  const err = r.headers.get('x-alloy-error');
  if (err) return new Response('Alloy: ' + decodeURIComponent(err), { status: 502 });

  const status = Number(r.headers.get('x-alloy-status')) || 502;
  const statusText = decodeURIComponent(r.headers.get('x-alloy-status-text') || '');
  const pairs = JSON.parse(decodeURIComponent(r.headers.get('x-alloy-headers') || '[]'));
  const headersOut = new Headers();
  for (const [k, v] of pairs) {
    if (k === 'location') {
      try { headersOut.set('location', AlloyCodec.encode(new URL(v, target).href, BASE)); continue; } catch {}
    }
    try { headersOut.append(k, v); } catch {}
  }
  const noBody = status === 204 || status === 205 || status === 304 || req.method === 'HEAD';
  return new Response(noBody ? null : r.body, { status, statusText, headers: headersOut });
}
