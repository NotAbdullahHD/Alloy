'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { relay } = require('./relay');
const ws = require('./ws');
const { createWisp } = require('./wisp');

const SRC = path.join(__dirname, '..', 'src');
const ASSETS = { 'sw.js': 'sw.js', 'client.js': 'client.js', 'codec.js': 'codec.js', 'html.js': 'html.js', 'cookies.js': 'cookies.js', 'jsrw.js': 'jsrw.js', 'httpcache.js': 'httpcache.js', 'wisp-transport.js': 'wisp-transport.js' };

// worker.js = codec + rewriter + worker runtime in one closure
function buildWorkerRuntime() {
  const rd = (f) => fs.readFileSync(path.join(SRC, f), 'utf8');
  const umd = (src) => `(function(){var module={exports:{}};\n${src}\n;return module.exports;})()`;
  return `;(function(){var AlloyCodec=${umd(rd('codec.js'))};var AlloyJs=${umd(rd('jsrw.js'))};\n${rd('worker.js')}\n})();\n`;
}

// runtime.js = codec + cookies + runtime in one closure, so the page gets no extra globals
function buildRuntime() {
  const rd = (f) => fs.readFileSync(path.join(SRC, f), 'utf8');
  const umd = (src) => `(function(){var module={exports:{}};\n${src}\n;return module.exports;})()`;
  return `(function(){var AlloyCodec=${umd(rd('codec.js'))};var AlloyCookies=${umd(rd('cookies.js'))};var AlloyJs=${umd(rd('jsrw.js'))};\n${rd('runtime.js')}\n})();`;
}

/**
 * alloy(options) -> { handle(req, res) }   (handle returns true if it answered)
 *   base          URL directory, default '/alloy/'
 *   transport     'relay' (default: this server makes the requests) or 'wisp' (the browser does TLS)
 *   allowPrivate  let pages reach loopback/private addresses (default false)
 *   filter(url, req)  return false to refuse a destination
 *   timeout       upstream timeout in ms (default 30000)
 *   wsTicketWait  how long a WebSocket upgrade waits for its ticket to be registered (ms, default 10000)
 *   upgrade(req, socket, head)   WebSocket pass-through; wire it to the server's 'upgrade' event
 */
function alloy(options = {}) {
  const base = options.base || '/alloy/';
  const opts = { allowPrivate: false, timeout: 30000, ...options };
  const store = ws.tickets();
  const wisp = opts.transport === 'wisp' ? createWisp(opts) : null;

  function handle(req, res) {
    const { pathname } = new URL(req.url, 'http://x');
    if (!pathname.startsWith(base)) return false;
    const rest = pathname.slice(base.length);

    // in Wisp mode the relay is switched off: one way out is less to guard
    if (rest === 'r' && !wisp) { relay(req, res, opts); return true; }
    if (wisp && (rest === 'epoxy.js' || rest === 'epoxy.wasm')) {
      res.writeHead(200, { 'content-type': rest === 'epoxy.js' ? 'text/javascript; charset=utf-8' : 'application/wasm', 'cache-control': 'no-cache' });
      res.end(rest === 'epoxy.js' ? wisp.js : wisp.wasm());
      return true;
    }
    if (rest === 'wsreg' && req.method === 'POST') { ws.register(req, res, store, opts); return true; }
    if (rest === 'wsticket') { // answered by the service worker; reaching us means there is none
      res.writeHead(503, { 'content-type': 'text/plain' }); res.end('service worker required'); return true;
    }

    if (rest === 'runtime.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
      res.end(buildRuntime());
      return true;
    }

    if (rest === 'worker.js') {
      res.writeHead(200, { 'content-type': 'text/javascript; charset=utf-8', 'cache-control': 'no-cache' });
      res.end(buildWorkerRuntime());
      return true;
    }

    if (ASSETS[rest]) {
      res.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'service-worker-allowed': '/',
        'cache-control': 'no-cache',
      });
      if (wisp && rest === 'sw.js') res.write('self.ALLOY_WISP = true;\n');
      res.end(fs.readFileSync(path.join(SRC, ASSETS[rest])));
      return true;
    }

    // A proxied URL opened with no service worker yet: register it, then reload.
    if (rest.startsWith('~/')) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(`<!doctype html><meta charset="utf-8"><title>Loading…</title>
<script src="${base}codec.js"></script><script src="${base}client.js"></script>
<script>
(async () => {
  const key = 'alloy-boot:' + location.pathname + location.search;
  if (sessionStorage.getItem(key)) { document.body.textContent = 'Alloy: the service worker is not controlling this page.'; return; }
  sessionStorage.setItem(key, '1');
  await new Alloy({ base: ${JSON.stringify(base)} }).ready;
  location.reload();
})();
</script><body>Starting Alloy…</body>`);
      return true;
    }

    res.writeHead(404); res.end('Not found');
    return true;
  }

  // server.on('upgrade', (req, socket, head) => dy.upgrade(req, socket, head) || socket.destroy())
  function upgrade(req, socket, head) {
    const { pathname } = new URL(req.url, 'http://x');
    if (wisp && pathname === base + 'wisp/') { wisp.route(req, socket, head); return true; }
    if (pathname !== base + 'ws') return false;
    ws.upgrade(req, socket, head, store, opts);
    return true;
  }

  return { handle, upgrade, base };
}

module.exports = { alloy };
