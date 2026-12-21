# Alloy

A service-worker web proxy engine. **Early alpha (stage 3).**

Proxied pages live at `/alloy/~/https:example.com/real/path?real=query#frag`. Only the origin is folded into the path, so relative URLs, `..`, GET forms and fragments resolve in the browser itself with no rewriting. The service worker maps same-origin requests from a proxied page (like `/logo.png`) back to the page's real origin.

## Run the demo

```
npm run demo        # http://localhost:8080
npm test            # codec, cookie jar, relay and HTML rewriter unit tests
python3 test/e2e/browser.py   # real-browser test (pip install playwright; playwright install chromium)
```

Use `ALLOY_ALLOW_PRIVATE=1 npm run demo` to let it reach localhost/LAN (off by default so the relay can't be pointed at your internal network).

## Use it

```js
// server
const { alloy } = require('./server/alloy');
const dy = alloy({ filter: (url, req) => true });
http.createServer((req, res) => dy.handle(req, res) || app(req, res)).listen(8080);
```
```html
<script src="/alloy/codec.js"></script><script src="/alloy/client.js"></script>
<script>
  const alloy = new Alloy();
  alloy.frame(document.querySelector('iframe')).go('example.com');
</script>
```

> The relay is an open HTTP proxy to anyone who can reach it. Put `filter` or your own auth in front on anything public.

## How it works

**Routing.** The service worker sees every request a proxied page makes, so subresources (images, scripts, CSS `url()`, `@import`, fetch/XHR) are never rewritten; they are sent through the relay to their real origin.

**HTML (`src/html.js`).** A byte-exact streaming pass rewrites only what the browser would otherwise navigate on its own: `a/area[href]`, `form[action]`, `button/input[formaction]`, `iframe/frame[src]`, `base[href]`, `meta refresh`, and `target="_top|_parent"` -> `_self`. Script, style, textarea, title and comment contents are never touched. For real documents it also injects the client runtime right after the doctype.

**Cookies (`src/cookies.js`, `src/sw.js`).** The service worker owns the cookie jar (persisted in IndexedDB), attaches `Cookie` on requests, stores `Set-Cookie` from responses, and sends real `Origin` / `Referer` headers. Pages get a synchronous mirror of their host's non-HttpOnly cookies, so `document.cookie` works and HttpOnly values stay hidden.

**Client runtime (`src/runtime.js`).** Injected into every proxied document; adds no globals. It provides:
- `document.cookie` backed by the jar
- `localStorage` / `sessionStorage` partitioned per real origin
- real values for `document.URL`, `documentURI`, `baseURI`, `referrer`, `domain` and `window.origin`
- `history.pushState/replaceState`, `window.open` and DOM navigation setters (`a.href`, `form.action`, `iframe.src`, `setAttribute`, plus a MutationObserver for markup inserted by scripts) mapped into the proxy
- `postMessage` delivery for messages addressed to a real origin
- a fake `Location` object at `window[Symbol.for('alloy.runtime')].location` for stage 4 to wire in

## Status / known gaps (stage 3)

- `window.location` and `window.top` cannot be replaced by a script (the browser makes them unforgeable). Page scripts still see the proxy's `location` and can navigate away with `location.href = ...` or `top.location = ...` until stage 4 rewrites page JavaScript.
- Across frames, `postMessage` is delivered but `event.source` / `event.origin` describe the receiving window (a patched method runs in the receiver's realm). Stage 4 fixes this by rewriting call sites.
- `a.href` and friends still return proxied URLs when read (setters are mapped, getters are not, until `location` is consistent).
- Cookies: no public-suffix list (single-label domains are refused instead), `SameSite` is stored but not enforced, no third-party partitioning. Storage events, IndexedDB and Cache API are not partitioned yet.
- Inline `on*` handlers and `srcdoc` are not rewritten; iframes created as `about:blank` do not get the runtime.
- No WebSocket support and no `Cache-Control` passthrough.
- UTF-16 pages are passed through unrewritten and without the runtime.
- DNS check for private addresses is done before the fetch (rebinding is not fully closed).

## Roadmap

1. ~~Stage 1: service worker, codec, relay, demo, tests~~
2. ~~Stage 2: streaming HTML rewriting for navigation targets~~
3. ~~Stage 3: cookie jar, headers, client runtime (storage, document identity, history, postMessage delivery)~~
4. Stage 4: hybrid JS rewriter (fast scan, parser fallback): `location`, `top`, `postMessage` call sites, `eval`
5. Stage 5: Wisp/epoxy transport, WebSockets, HTTP cache passthrough
6. Stage 6: site-compatibility suite
