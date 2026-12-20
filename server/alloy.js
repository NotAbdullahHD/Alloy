'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { relay } = require('./relay');

const SRC = path.join(__dirname, '..', 'src');
const ASSETS = { 'sw.js': 'sw.js', 'client.js': 'client.js', 'codec.js': 'codec.js', 'html.js': 'html.js' };

/**
 * alloy(options) -> { handle(req, res) }   (handle returns true if it answered)
 *   base          URL directory, default '/alloy/'
 *   allowPrivate  let pages reach loopback/private addresses (default false)
 *   filter(url, req)  return false to refuse a destination
 *   timeout       upstream timeout in ms (default 30000)
 */
function alloy(options = {}) {
  const base = options.base || '/alloy/';
  const opts = { allowPrivate: false, timeout: 30000, ...options };

  function handle(req, res) {
    const { pathname } = new URL(req.url, 'http://x');
    if (!pathname.startsWith(base)) return false;
    const rest = pathname.slice(base.length);

    if (rest === 'r') { relay(req, res, opts); return true; }

    if (ASSETS[rest]) {
      res.writeHead(200, {
        'content-type': 'text/javascript; charset=utf-8',
        'service-worker-allowed': '/',
        'cache-control': 'no-cache',
      });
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

  return { handle, base };
}

module.exports = { alloy };
