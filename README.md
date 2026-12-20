# Alloy

A service-worker web proxy engine. **Early alpha (stage 1).**

Proxied pages live at `/alloy/~/https:example.com/real/path?real=query#frag`. Only the origin is folded into the path, so relative URLs, `..`, GET forms and fragments resolve in the browser itself with no rewriting. The service worker maps same-origin requests from a proxied page (like `/logo.png`) back to the page's real origin.

## Run the demo

```
npm run demo        # http://localhost:8080
npm test            # codec + relay unit tests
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

## Status / known gaps (stage 1)

- No HTML/CSS/JS rewriting yet: absolute cross-origin links clicked inside a page can leave the proxy, and page scripts can see the real proxy origin through `location`.
- No cookie jar (Set-Cookie is dropped), no WebSocket support, no `Cache-Control` passthrough.
- DNS check for private addresses is done before the fetch (rebinding is not fully closed).

## Roadmap

1. ~~Stage 1: service worker, codec, relay, demo, tests~~
2. Stage 2: streaming HTML/CSS rewriting for navigation targets
3. Stage 3: client runtime (`location`, `postMessage`, `top`, cookies, storage)
4. Stage 4: hybrid JS rewriter (fast scan, parser fallback)
5. Stage 5: Wisp/epoxy transport, WebSockets, HTTP cache passthrough
6. Stage 6: site-compatibility suite
