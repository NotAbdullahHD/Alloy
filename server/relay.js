'use strict';
const dns = require('node:dns/promises');
const net = require('node:net');
const { Readable } = require('node:stream');

const STRIP_RES = new Set([
  'content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive',
  'set-cookie', 'set-cookie2', // sent separately in x-alloy-cookies; the service worker owns the jar
  'content-security-policy', 'content-security-policy-report-only', 'x-frame-options',
  'cross-origin-opener-policy', 'cross-origin-embedder-policy', 'cross-origin-resource-policy',
  'strict-transport-security', 'public-key-pins', 'permissions-policy', 'feature-policy', // the page runtime relies on sync XHR
]);
// cookie/origin/referer are chosen by the service worker (it owns the jar and knows the real page)
const STRIP_REQ = new Set(['host', 'connection', 'content-length', 'transfer-encoding']);
const MAX_BODY = 50 * 1024 * 1024;

function isPrivateIP(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  if (net.isIPv6(ip)) {
    const l = ip.toLowerCase();
    // "::..." covers loopback and IPv4-mapped addresses however they are written (URLs turn
    // ::ffff:127.0.0.1 into ::ffff:7f00:1); 64:ff9b: and 2002: also carry an IPv4 address inside
    return l.startsWith('::') || l.startsWith('64:ff9b:') || l.startsWith('2002:') ||
      l.startsWith('fc') || l.startsWith('fd') || /^fe[89ab]/.test(l);
  }
  return true; // unknown format: refuse
}

async function checkDestination(url, opts) {
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('only http(s) is allowed');
  if (opts.allowPrivate) return;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
  if (!addrs.length || addrs.some((a) => isPrivateIP(a.address))) throw new Error('destination is not allowed');
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = []; let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY) { reject(new Error('request body too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function fail(res, message, code = 200) {
  if (res.headersSent) return res.destroy();
  res.writeHead(code, { 'x-alloy-error': encodeURIComponent(message), 'cache-control': 'no-store' });
  res.end();
}

fetch('data:,').catch(() => {}); // loads undici, so its dispatcher exists from the first request
// Node's fetch always sends "sec-fetch-mode: cors". Put the page's real mode back.
// Uses undici's global dispatcher; where that is unavailable the header stays "cors".
function withMode(mode) {
  const g = globalThis[Symbol.for('undici.globalDispatcher.1')];
  if (!mode || !g || typeof g.compose !== 'function') return undefined;
  return g.compose((dispatch) => (o, handler) => dispatch({ ...o, headers: { ...o.headers, 'sec-fetch-mode': mode } }, handler));
}

// Which of the browser-style request labels to leave out, to find what a site objects to.
function trimLabels(headers, mode) {
  const meta = () => { for (const k of Object.keys(headers)) if (k.startsWith('sec-fetch-')) delete headers[k]; };
  const lang = () => { delete headers['accept-language']; };
  if (mode === 'old') { meta(); lang(); }
  if (mode === 'no-language') lang();
  if (mode === 'no-sec-fetch') meta();
  if (mode === 'not-on-page-loads' && headers['sec-fetch-mode'] === 'navigate') meta();
  if (mode === 'only-same-origin-api' && !(headers['sec-fetch-dest'] === 'empty' && headers['sec-fetch-site'] === 'same-origin')) meta();
}

async function relay(req, res, opts) {
  try {
    if (req.method !== 'POST') return fail(res, 'relay expects POST', 405);
    const target = new URL(decodeURIComponent(req.headers['x-alloy-url'] || ''));
    const method = String(req.headers['x-alloy-method'] || 'GET').toUpperCase();
    if (opts.filter && opts.filter(target, req) === false) return fail(res, 'blocked by filter');
    await checkDestination(target, opts);

    const inHeaders = JSON.parse(decodeURIComponent(req.headers['x-alloy-headers'] || '{}'));
    const headers = {};
    for (const [k, v] of Object.entries(inHeaders)) if (!STRIP_REQ.has(k.toLowerCase())) headers[k] = v;

    trimLabels(headers, process.env.ALLOY_HEADER_MODE); // experiments only, see test/e2e/headers.py

    const bodyBuf = await readBody(req);
    const upstream = await fetch(target, {
      method,
      headers,
      body: method === 'GET' || method === 'HEAD' || !bodyBuf.length ? undefined : bodyBuf,
      redirect: 'manual',
      dispatcher: withMode(headers['sec-fetch-mode']),
      signal: AbortSignal.timeout(opts.timeout),
    });

    const pairs = [];
    for (const [k, v] of upstream.headers) if (!STRIP_RES.has(k.toLowerCase())) pairs.push([k, v]);

    const setCookies = typeof upstream.headers.getSetCookie === 'function' ? upstream.headers.getSetCookie() : [];
    res.writeHead(200, {
      'x-alloy-cookies': encodeURIComponent(JSON.stringify(setCookies)),
      'x-alloy-status': String(upstream.status),
      'x-alloy-status-text': encodeURIComponent(upstream.statusText || ''),
      'x-alloy-headers': encodeURIComponent(JSON.stringify(pairs)),
      'cache-control': 'no-store',
    });
    if (!upstream.body) return res.end();
    const stream = Readable.fromWeb(upstream.body);
    stream.on('error', () => res.destroy());
    res.on('close', () => stream.destroy());
    stream.pipe(res);
  } catch (err) {
    fail(res, err.name === 'TimeoutError' ? 'upstream timed out' : err.message);
  }
}

module.exports = { relay, isPrivateIP };
