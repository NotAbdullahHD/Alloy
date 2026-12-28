/* Alloy service worker (stage 5) */
importScripts('codec.js', 'html.js', 'cookies.js', 'jsrw.js', 'httpcache.js');

const BASE = new URL('./', self.location).pathname; // e.g. "/alloy/"
// set by the server when it runs in Wisp mode; importScripts only works while installing
if (self.ALLOY_WISP) importScripts(BASE + 'epoxy.js', BASE + 'wisp-transport.js');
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

  if (same && url.pathname === BASE + 'wsticket') return wsTicket(url);

  // Engine assets and the relay itself: never proxy.
  if (same && url.pathname.startsWith(BASE) && !url.pathname.startsWith(BASE + '~/')) {
    return fetch(req);
  }

  const ctx = await contextUrl(e);
  let target = same ? decodeProxied(req.url) : null;
  if (!target) {
    if (!ctx) {
      // Leave our own origin and the host app alone. Any other cross-origin request comes from
      // proxied content that lost its context (blob: worker, origin-only referrer): relay it.
      if (same || !/^https?:$/.test(url.protocol) || await isHostPage(e)) return fetch(req);
    }
    // Same-origin request from a proxied page (e.g. "/img.png") -> real origin.
    target = same ? new URL(url.pathname + url.search, ctx).href : req.url;
    // A frame or worker loading an unprefixed path would lose its context (a worker's own URL
    // is what its requests are resolved against): put the prefix back.
    if (same && (req.mode === 'navigate' || /^(?:shared)?worker$/.test(req.destination))) {
      return Response.redirect(self.location.origin + AlloyCodec.encode(target, BASE), 307);
    }
  }
  // "//host/x" in page code resolves against the proxy's own scheme, which is http on a local
  // server. An https page can never load plain http anyway, so upgrade what it asks for.
  // Navigations are left alone: a link to an http site is legitimate.
  if (req.mode !== 'navigate' && ctx && ctx.startsWith('https:') && target.startsWith('http:')) {
    target = 'https:' + target.slice(5);
  }
  return viaRelay(e, target, ctx);
}

// The application embedding Alloy: a top-level window on our origin that is not proxied.
async function isHostPage(e) {
  if (!e.clientId) return false;
  const c = await Promise.race([self.clients.get(e.clientId), new Promise((r) => setTimeout(r, 300))]);
  return !!c && c.frameType === 'top-level' && c.url.startsWith(self.location.origin + '/') && !decodeProxied(c.url);
}

// A page is opening a WebSocket: register its ticket id with the real cookies and Origin.
async function wsTicket(url) {
  const text = (body, status) => new Response(body, { status, headers: { 'content-type': 'text/plain', 'cache-control': 'no-store' } });
  let t;
  try { t = new URL(url.searchParams.get('u')); } catch (e) { return text('bad url', 400); }
  if (t.protocol !== 'ws:' && t.protocol !== 'wss:') return text('bad url', 400);
  const jar = await getJar();
  const headers = { 'user-agent': self.navigator.userAgent };
  const cookie = jar.header(new URL(t.href.replace(/^ws/, 'http')));
  if (cookie) headers.cookie = cookie;
  const origin = url.searchParams.get('o');
  if (origin) headers.origin = origin;
  try {
    const r = await fetch(BASE + 'wsreg', { method: 'POST', cache: 'no-store', body: JSON.stringify({ id: url.searchParams.get('id'), url: t.href, headers }) });
    return text(await r.text(), r.status);
  } catch (e) { return text('relay unreachable', 502); }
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

// Browsers label every request with where it comes from; servers (Meta's among them) may
// refuse ones without it. These describe the request as the real site would have made it.
function siteOf(u) {
  const labels = u.hostname.split('.');
  if (/^[\d.]+$|:/.test(u.hostname)) return u.protocol + u.hostname;
  // no public-suffix list here: "co.uk"-style endings keep three labels
  const n = labels.length > 2 && /^(?:co|com|net|org|gov|edu|ac)\.[a-z]{2}$/.test(labels.slice(-2).join('.')) ? 3 : 2;
  return u.protocol + labels.slice(-n).join('.');
}
function fetchMetadata(req, ctx, t) {
  const nav = req.mode === 'navigate';
  const site = !ctx ? (nav ? 'none' : 'cross-site')
    : ctx.origin === t.origin ? 'same-origin' : siteOf(ctx) === siteOf(t) ? 'same-site' : 'cross-site';
  let dest = req.destination || 'empty';
  // the site's top page lives in an iframe of the app, but to the site it is a document
  if (dest === 'iframe' && (!ctx || ctx.origin === t.origin)) dest = 'document';
  const out = { 'sec-fetch-site': site, 'sec-fetch-mode': req.mode, 'sec-fetch-dest': dest };
  if (nav) out['sec-fetch-user'] = '?1';
  // Only page loads and API calls carry the labels: with them on scripts too, PyPI's ad host
  // answers 403, and without them on page loads Instagram serves "Page isn't available".
  return nav || dest === 'empty' ? out : {};
}
const acceptLanguage = () => (navigator.languages || []).slice(0, 5)
  .map((l, i) => (i ? l + ';q=' + (1 - i / 10).toFixed(1) : l)).join(',');

// ---------- HTTP cache (Cache API storage, rules in httpcache.js) ----------

const CACHE_NAME = 'alloy-http-1';
const CACHE_KEY_BASE = 'https://alloy-cache.invalid/';
const MAX_ENTRIES = 500;
let putsSincePrune = 0;

const metaHeaders = (m) => ({ 'x-alloy-meta': encodeURIComponent(JSON.stringify(m)), 'content-type': 'application/octet-stream' });
const readMeta = (resp) => { try { return JSON.parse(decodeURIComponent(resp.headers.get('x-alloy-meta'))); } catch (e) { return null; } };

async function pruneCache(cache) {
  if (++putsSincePrune < 25) return;
  putsSincePrune = 0;
  const keys = await cache.keys();
  if (keys.length > MAX_ENTRIES) for (const k of keys.slice(0, keys.length - MAX_ENTRIES + 100)) await cache.delete(k);
}

// One round trip through the relay. Returns { error } or { status, statusText, pairs, cookies, body }.
async function relayFetch(req, target, headers, body) {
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
    return { error: new Response('Alloy: relay unreachable: ' + err.message, { status: 502 }) };
  }
  const err = r.headers.get('x-alloy-error');
  if (err) return { error: new Response('Alloy: ' + decodeURIComponent(err), { status: 502 }) };
  return {
    status: Number(r.headers.get('x-alloy-status')) || 502,
    statusText: decodeURIComponent(r.headers.get('x-alloy-status-text') || ''),
    pairs: JSON.parse(decodeURIComponent(r.headers.get('x-alloy-headers') || '[]')),
    cookies: JSON.parse(decodeURIComponent(r.headers.get('x-alloy-cookies') || '[]')),
    body: r.body,
  };
}

async function viaRelay(e, target, ctxHref) {
  const req = e.request;
  const t = new URL(target);
  const ctx = ctxHref ? new URL(ctxHref) : null;
  const cross = !ctx || ctx.origin !== t.origin;
  const withCreds = req.credentials === 'include' || (req.credentials === 'same-origin' && !cross);

  const headers = {};
  for (const [k, v] of req.headers) if (!SKIP_REQ_HEADERS.has(k)) headers[k] = v;
  const jar = await getJar();
  if (withCreds) {
    const cookie = jar.header(t);
    if (cookie) headers.cookie = cookie;
  }
  // An address typed into the app comes from the app's own page, not from whatever site the
  // frame showed before: that site must not appear as where the visit came from.
  const typed = req.mode === 'navigate' && req.referrer.startsWith(self.location.origin + '/') && !decodeProxied(req.referrer);
  const from = typed ? null : ctx;
  if (t.protocol === 'https:' || t.hostname === 'localhost' || t.hostname === '127.0.0.1') Object.assign(headers, fetchMetadata(req, from, t));
  if (!headers['accept-language'] && acceptLanguage()) headers['accept-language'] = acceptLanguage();
  const referer = refererFor(req, from, t);
  if (referer) headers.referer = referer;
  if (ctx && (req.method !== 'GET' && req.method !== 'HEAD' || (req.mode === 'cors' && cross))) headers.origin = ctx.origin;

  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await req.arrayBuffer();

  // ---- cache lookup (GET only; never with Authorization or Range) ----
  const cacheable = req.method === 'GET' && !headers.range && !headers.authorization;
  let cache = null, keyReq = null, stale = null, staleMeta = null, res = null;
  if (cacheable) {
    cache = await caches.open(CACHE_NAME);
    keyReq = new Request(CACHE_KEY_BASE + encodeURIComponent(target));
    if (req.cache !== 'no-store' && req.cache !== 'reload') {
      const hit = await cache.match(keyReq);
      const m = hit && readMeta(hit);
      if (m && AlloyHttpCache.varyMatches(m, headers)) {
        const state = AlloyHttpCache.evaluate(m, Date.now(), req.cache);
        if (state === 'fresh') res = { status: m.status, statusText: m.statusText, pairs: m.pairs, cookies: [], body: hit.body };
        else if (state === 'revalidate') { stale = hit; staleMeta = m; Object.assign(headers, AlloyHttpCache.conditionalHeaders(m)); }
      }
    }
  }

  if (!res) {
    res = self.ALLOY_WISP
      ? await wispFetch(BASE, req.method, target, headers, body)
      : await relayFetch(req, target, headers, body);
    if (res.error) return res.error;
    const now = Date.now();
    if (stale && res.status === 304) {
      // still valid: refresh the stored entry and serve it
      const m = AlloyHttpCache.refreshed(staleMeta, res.pairs, now);
      const copy = stale.clone();
      e.waitUntil(cache.put(keyReq, new Response(stale.body, { headers: metaHeaders(m) })).catch(() => {}));
      res = { status: m.status, statusText: m.statusText, pairs: m.pairs, cookies: res.cookies, body: copy.body };
    } else if (cacheable) {
      const ctype = (AlloyHttpCache.headerMap(res.pairs)['content-type'] || '').toLowerCase();
      const m = res.body && !/^(?:video|audio)\//.test(ctype) ? AlloyHttpCache.makeMeta(res.status, res.statusText, res.pairs, headers, now) : null;
      if (m) {
        const [toCache, toPage] = res.body.tee();
        res.body = toPage;
        e.waitUntil(cache.put(keyReq, new Response(toCache, { headers: metaHeaders(m) })).then(() => pruneCache(cache), () => {}));
      } else if (stale) {
        e.waitUntil(cache.delete(keyReq)); // the origin replaced the entry with something we will not keep
      }
    }
  }

  const { status, statusText, pairs } = res;

  // Set-Cookie -> jar (browsers ignore it when credentials are omitted)
  if (withCreds && res.cookies.length) {
    const changes = [];
    for (const str of res.cookies) { const ch = jar.setFromHeader(str, t); if (ch) changes.push(ch); }
    if (changes.length) e.waitUntil(persist(jar).then(() => broadcast(changes)));
  }

  // A relative Location resolves against the request's URL. If the page asked for a real
  // (cross-origin) URL, "/alloy/~/..." would land on that host, so hand back the real URL:
  // the browser follows it and this worker intercepts it again.
  const direct = new URL(req.url).origin !== self.location.origin;

  const headersOut = new Headers();
  for (const [k, v] of pairs) {
    if (k === 'location') {
      try {
        const next = new URL(v, target).href;
        headersOut.set('location', direct ? next : self.location.origin + AlloyCodec.encode(next, BASE));
        continue;
      } catch {}
    }
    try { headersOut.append(k, v); } catch {}
  }

  const noBody = status === 204 || status === 205 || status === 304 || req.method === 'HEAD';
  let out = noBody ? null : res.body;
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
  } else if (out && /^(?:script|worker|sharedworker)$/.test(req.destination) && !req.integrity && status >= 200 && status < 300 && status !== 204 && !/utf-?16|ucs-?2/.test(ct)) {
    const kind = req.destination === 'script' ? await clientKind(e) : 'worker';
    if (kind) out = await rewriteScript(out, kind === 'worker');
  }
  return new Response(out, { status, statusText, headers: headersOut });
}

// Who asked for a script: 'window', 'worker' (one loaded through the proxy) or null.
// blob: and data: workers are left alone: they have no address to take a location from.
async function clientKind(e) {
  if (!e.clientId) return null;
  const c = await Promise.race([self.clients.get(e.clientId), new Promise((r) => setTimeout(r, 300))]);
  if (!c) return null;
  if (c.type === 'window') return 'window';
  return decodeProxied(c.url) ? 'worker' : null;
}

let workerRuntime = null;
function getWorkerRuntime() {
  if (!workerRuntime) {
    workerRuntime = fetch(BASE + 'worker.js').then(async (r) => {
      if (!r.ok) throw new Error('worker runtime unavailable');
      return toLatin1(new Uint8Array(await r.arrayBuffer()));
    });
    workerRuntime.catch(() => { workerRuntime = null; });
  }
  return workerRuntime;
}

// Scripts are rewritten whole (the rewriter needs complete tokens); bytes pass through as latin1.
async function rewriteScript(body, inWorker) {
  const bytes = new Uint8Array(await new Response(body).arrayBuffer());
  if (bytes.length > 8 * 1024 * 1024) return bytes;
  const src = toLatin1(bytes);
  let res = AlloyJs.rewrite(src, { worker: inWorker });
  if (res === src) return bytes;
  if (inWorker) {
    // the runtime goes first, without switching off a "use strict" the script starts with
    res = res.replace(/^\xEF\xBB\xBF/, '');
    const strict = /^(?:\s|\/\/[^\n]*\n|\/\*[\s\S]*?\*\/)*(["'])use strict\1/.test(res);
    res = (strict ? "'use strict';" : '') + (await getWorkerRuntime()) + res;
  }
  return toBytes(res);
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
