/* Alloy service worker (stage 1) */
importScripts('codec.js', 'html.js');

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
  let out = noBody ? null : r.body;
  const ct = (headersOut.get('content-type') || '').toLowerCase();
  if (out && /^(?:text\/html|application\/xhtml\+xml)/.test(ct) && !/utf-?16|ucs-?2/.test(ct)) {
    out = rewriteHtml(out, target);
  }
  return new Response(out, { status, statusText, headers: headersOut });
}

// bytes <-> latin1 string (1 char per byte), so untouched bytes survive exactly
function toLatin1(u8) {
  let s = '';
  for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode.apply(null, u8.subarray(i, i + 8192));
  return s;
}
function toBytes(s) {
  const b = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i);
  return b;
}

function rewriteHtml(body, pageUrl) {
  const rw = AlloyHtml.create({ pageUrl, rewrite: (abs) => AlloyCodec.encode(abs, BASE) });
  const reader = body.getReader();
  let first = true, passthrough = false;
  return new ReadableStream({
    async pull(ctrl) {
      // keep reading until something is enqueued (or the stream ends)
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          const tail = passthrough ? '' : rw.end();
          if (tail) ctrl.enqueue(toBytes(tail));
          ctrl.close();
          return;
        }
        if (first) {
          first = false;
          // UTF-16 pages can't be scanned bytewise: leave them alone
          if (value.length > 1 && ((value[0] === 0xff && value[1] === 0xfe) || (value[0] === 0xfe && value[1] === 0xff))) passthrough = true;
        }
        if (passthrough) { ctrl.enqueue(value); return; }
        const out = rw.push(toLatin1(value));
        if (out) { ctrl.enqueue(toBytes(out)); return; }
      }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
}
