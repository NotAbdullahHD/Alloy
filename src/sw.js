/* Alloy service worker (stage 4) */
importScripts('codec.js', 'html.js', 'cookies.js', 'jsrw.js');

const BASE = new URL('./', self.location).pathname; // e.g. "/alloy/"
const RELAY = BASE + 'r';
// Headers the page's own request carries that we replace or recompute.
const SKIP_REQ_HEADERS = new Set([
  'host', 'origin', 'referer', 'cookie', 'connection', 'content-length',
  'accept-encoding', 'sec-fetch-dest', 'sec-fetch-mode', 'sec-fetch-site', 'sec-fetch-user',
]);

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', (e) => e.respondWith(
  handle(e).catch((err) => new Response('Alloy: internal error: ' + (err && err.stack || err), { status: 502, headers: { 'content-type': 'text/plain' } })),
));

// ---------- cookie jar (persisted in IndexedDB) ----------

function openDb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('alloy-sw', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
async function dbGet(key) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const q = db.transaction('kv').objectStore('kv').get(key);
    q.onsuccess = () => resolve(q.result);
    q.onerror = () => reject(q.error);
  });
}
async function dbSet(key, value) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(value, key);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

let jarPromise = null;
const getJar = () => jarPromise || (jarPromise = dbGet('jar').then(
  (list) => new AlloyCookies.Jar(list || []),
  () => new AlloyCookies.Jar([]),
));
const persist = async (jar) => { try { await dbSet('jar', jar.toJSON()); } catch {} };

// Tell every open page about jar changes. Pages never see HttpOnly values.
async function broadcast(changes) {
  const out = changes.map((c) => (c.upsert && c.upsert.httpOnly
    ? { remove: { name: c.upsert.name, domain: c.upsert.domain, path: c.upsert.path } } : c));
  for (const client of await self.clients.matchAll({ type: 'window' })) client.postMessage({ alloy: 'cookies', changes: out });
}

// document.cookie writes from pages
self.addEventListener('message', (e) => {
  const d = e.data;
  if (!d || d.alloy !== 'cookie-set') return;
  e.waitUntil((async () => {
    const jar = await getJar();
    let url; try { url = new URL(d.url); } catch { return; }
    const change = jar.setFromHeader(String(d.str), url, { script: true });
    if (change) { await persist(jar); await broadcast([change]); }
  })());
});

// ---------- request routing ----------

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
  // A navigation's resultingClientId does not exist yet (and looking it up can stall
  // until the navigation is aborted), so only subresource/worker requests use it.
  const id = e.request.mode === 'navigate' ? e.clientId : (e.clientId || e.resultingClientId);
  if (id) {
    const c = await Promise.race([self.clients.get(id), new Promise((r) => setTimeout(r, 300))]);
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

  const ctx = await contextUrl(e);
  let target = same ? decodeProxied(req.url) : null;
  if (!target) {
    if (!ctx) return fetch(req); // not a proxied page: leave alone
    // Same-origin request from a proxied page (e.g. "/img.png") -> real origin.
    target = same ? new URL(url.pathname + url.search, ctx).href : req.url;
  }
  return viaRelay(e, target, ctx);
}

function refererFor(req, ctx, t) {
  if (!ctx) return null;
  const p = req.referrerPolicy;
  if (p === 'no-referrer') return null;
  const cross = ctx.origin !== t.origin;
  const full = ctx.href.split('#')[0];
  if (p === 'origin' || p === 'strict-origin') return ctx.origin + '/';
  if (p === 'same-origin') return cross ? null : full;
  if (p === '' || p === 'origin-when-cross-origin' || p === 'strict-origin-when-cross-origin') return cross ? ctx.origin + '/' : full;
  return full;
}

async function viaRelay(e, target, ctxHref) {
  const req = e.request;
  const t = new URL(target);
  const ctx = ctxHref ? new URL(ctxHref) : null;
  const cross = !!ctx && ctx.origin !== t.origin;
  const withCreds = req.credentials === 'include' || (req.credentials === 'same-origin' && !cross);

  const headers = {};
  for (const [k, v] of req.headers) if (!SKIP_REQ_HEADERS.has(k)) headers[k] = v;
  const jar = await getJar();
  if (withCreds) {
    const cookie = jar.header(t);
    if (cookie) headers.cookie = cookie;
  }
  const referer = refererFor(req, ctx, t);
  if (referer) headers.referer = referer;
  if (ctx && (req.method !== 'GET' && req.method !== 'HEAD' || (req.mode === 'cors' && cross))) headers.origin = ctx.origin;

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

  // Set-Cookie -> jar (browsers ignore it when credentials are omitted)
  if (withCreds) {
    const list = JSON.parse(decodeURIComponent(r.headers.get('x-alloy-cookies') || '[]'));
    const changes = [];
    for (const str of list) { const ch = jar.setFromHeader(str, t); if (ch) changes.push(ch); }
    if (changes.length) e.waitUntil(persist(jar).then(() => broadcast(changes)));
  }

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
    // Only real documents get the client runtime (not fetched HTML fragments).
    const d = req.destination;
    const isDoc = req.mode === 'navigate' || d === 'document' || d === 'iframe' || d === 'frame' || d === 'embed' || d === 'object';
    let inject = '';
    if (isDoc) {
      const cfg = { referrer: ctxHref || '', cookies: jar.snapshotFor(t) };
      inject = `<script src="${BASE}runtime.js" data-cfg="${encodeURIComponent(JSON.stringify(cfg))}"></script>`;
    }
    out = rewriteHtml(out, target, inject);
  } else if (out && req.destination === 'script' && status >= 200 && status < 300 && status !== 204 && !/utf-?16|ucs-?2/.test(ct)) {
    // Script files get rewritten, but only for windows: workers have no $alloy.
    if (await isWindowClient(e)) out = await rewriteScript(out);
  }
  return new Response(out, { status, statusText, headers: headersOut });
}

async function isWindowClient(e) {
  if (!e.clientId) return false;
  const c = await Promise.race([self.clients.get(e.clientId), new Promise((r) => setTimeout(r, 300))]);
  return !!c && c.type === 'window';
}

// Scripts are rewritten whole (the rewriter needs complete tokens); bytes pass through as latin1.
async function rewriteScript(body) {
  const bytes = new Uint8Array(await new Response(body).arrayBuffer());
  if (bytes.length > 8 * 1024 * 1024) return bytes;
  const src = toLatin1(bytes);
  const res = AlloyJs.rewrite(src);
  return res === src ? bytes : toBytes(res);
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

function rewriteHtml(body, pageUrl, inject) {
  const rw = AlloyHtml.create({ pageUrl, inject, js: AlloyJs.rewrite, rewrite: (abs) => AlloyCodec.encode(abs, BASE) });
  const reader = body.getReader();
  let first = true, passthrough = false;
  return new ReadableStream({
    async pull(ctrl) {
      try { await step(ctrl); } catch (err) { ctrl.error(err); }
    },
    cancel(reason) { return reader.cancel(reason); },
  });
  async function step(ctrl) {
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
  }
}
