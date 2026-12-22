# Alloy

A service-worker web proxy engine. **Early alpha (stage 4).**

Proxied pages live at `/alloy/~/https:example.com/real/path?real=query#frag`. Only the origin is folded into the path, so relative URLs, `..`, GET forms and fragments resolve in the browser itself with no rewriting. The service worker maps same-origin requests from a proxied page (like `/logo.png`) back to the page's real origin.

## Run the demo

```
npm run demo        # http://localhost:8080
npm test            # codec, cookie jar, relay, HTML and JavaScript rewriter unit tests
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

**JavaScript (`src/jsrw.js`).** Page code that touches `location`, `top`, `postMessage` or `eval` is rewritten so it talks to the runtime instead of the proxy's own window. A cheap pre-scan skips files that never mention those names; the rest is tokenized (strings, template literals, regexes and comments are understood) and edited in place:

| page code | becomes |
|---|---|
| `location`, `location.href = x` | `$alloy.location`, ... |
| `top` | `$alloy.top` (the outermost *proxied* window, so frame-busting does nothing) |
| `X.location`, `window.top` | `$alloy.ref(X).location`, `$alloy.ref(window).top` |
| `X.postMessage(a, b)` | `$alloy.pm(X, a, b)` (runs in the sender's realm, so `event.source` / `event.origin` are right) |
| `eval(code)` | `eval($alloy.js(code))` (still a direct eval) |

It is applied to script files (in the service worker, windows only; workers have no `$alloy`), inline `<script>` bodies, `on*` handler attributes, `javascript:` URLs, and at run time to `eval`, `new Function`, `setTimeout("...")`, scripts built with `textContent`/`text`, and markup inserted with `innerHTML`. Names the script declares itself (`var top`, a parameter called `location`, ...) are left alone. If a script cannot be tokenized safely (unbalanced brackets, odd syntax) it is returned untouched. `integrity=` is disabled on script/link tags since the bytes change. Throughput is about 4 MB/s.

## Status / known gaps (stage 4)

- The rewriter is token-level, not a full parser. It misses `window['location']` and `window["lo"+"cation"]`, `const { location } = window`, indirect eval `(0, eval)(code)`, and code in `with` blocks. Scripts that declare a variable named `location` or `top` anywhere are skipped for that name.
- Web Workers are not rewritten (they have no `$alloy`), so code inside a worker still sees the proxy's `location`.
- `document.write` with script content, `srcdoc`, and `about:blank` iframes are not rewritten and don't get the runtime. Scripts built by appending text nodes are not caught.
- `a.href` and friends still return proxied URLs when read (setters are mapped, getters are not).
- Cookies: no public-suffix list (single-label domains are refused instead), `SameSite` is stored but not enforced, no third-party partitioning. Storage events, IndexedDB and Cache API are not partitioned yet.
- No WebSocket support and no `Cache-Control` passthrough.
- Scripts over 8 MB and UTF-16 pages are passed through unrewritten.
- DNS check for private addresses is done before the fetch (rebinding is not fully closed).

## Roadmap

1. ~~Stage 1: service worker, codec, relay, demo, tests~~
2. ~~Stage 2: streaming HTML rewriting for navigation targets~~
3. ~~Stage 3: cookie jar, headers, client runtime (storage, document identity, history, postMessage delivery)~~
4. ~~Stage 4: JavaScript rewriter (`location`, `top`, `postMessage` call sites, `eval`)~~
5. Stage 5: Wisp/epoxy transport, WebSockets, HTTP cache passthrough
6. Stage 6: site-compatibility suite (real-world sites; this is where the gaps above get prioritised)
