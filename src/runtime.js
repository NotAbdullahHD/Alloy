/*
 * Alloy client runtime (stages 3-4). Runs first inside every proxied document.
 * The server wraps this file so AlloyCodec, AlloyCookies and AlloyJs are local
 * variables. The only thing added to the page's global scope is a hidden
 * (non-enumerable) `$alloy`, which JavaScript rewritten by AlloyJs calls.
 *
 * What it can do without rewriting page JavaScript:
 *   - document.cookie backed by the service worker's jar (HttpOnly stays hidden)
 *   - localStorage / sessionStorage partitioned per real origin
 *   - document.URL / documentURI / baseURI / referrer / domain, window.origin
 *   - history.pushState / replaceState, window.open, DOM navigation setters
 *   - postMessage target origins (delivery) and MessageEvent.origin for own-window messages
 *   - WebSocket through the server's pass-through (cookies and Origin included)
 *   - a fake Location object (for stage 4's JS rewriter to point `location` at)
 *
 * Stage 4 (with the rewritten page JavaScript): `location`, `top`, `postMessage`
 * call sites and `eval` go through `$alloy`, so scripts see the real site's
 * location, believe they are top-level, and cross-frame postMessage reports the
 * real sender (`event.source` / `event.origin`).
 */
(function () {
  'use strict';

  const SYM = Symbol.for('alloy.runtime');
  const SYM_ORIGIN = Symbol.for('alloy.origin');
  if (window[SYM]) return;

  const script = document.currentScript;
  const base = new URL(script.src).pathname.replace(/runtime\.js$/, '');
  let cfg = {};
  try { cfg = JSON.parse(decodeURIComponent(script.getAttribute('data-cfg') || '')); } catch (e) { /* no config */ }
  script.remove();

  const nativeLocation = window.location;
  const nativePM = window.postMessage;
  const nativeSetAttribute = Element.prototype.setAttribute;
  const realHref = () => AlloyCodec.decode(location.pathname + location.search + location.hash, base) || location.href;
  const realUrl = () => new URL(realHref());
  const realOrigin = () => realUrl().origin;

  // ---------- helpers ----------

  const nativeToString = Function.prototype.toString;
  const fakeSource = new WeakMap();
  const patchedToString = function toString() {
    const s = fakeSource.get(this);
    return s !== undefined ? s : nativeToString.call(this);
  };
  fakeSource.set(patchedToString, 'function toString() { [native code] }');
  Function.prototype.toString = patchedToString;

  function findDesc(obj, prop) {
    for (let o = obj; o; o = Object.getPrototypeOf(o)) {
      const d = Object.getOwnPropertyDescriptor(o, prop);
      if (d) return [o, d];
    }
    return [null, null];
  }

  // Replace a getter and/or setter. get(origGet) / set(value, origSet) run with `this`.
  function wrapAccessor(obj, prop, { get, set }) {
    const [owner, d] = findDesc(obj, prop);
    if (!owner || !d || !d.configurable || !(d.get || d.set)) return false;
    Object.defineProperty(owner, prop, {
      configurable: true,
      enumerable: d.enumerable,
      get: get && d.get ? function () { return get.call(this, d.get); } : d.get,
      set: set && d.set ? function (v) { return set.call(this, v, d.set); } : d.set,
    });
    return true;
  }

  function wrapMethod(obj, prop, make) {
    const [owner, d] = findDesc(obj, prop);
    if (!owner || !d || typeof d.value !== 'function') return false;
    const orig = d.value;
    const fn = make(orig);
    Object.defineProperty(fn, 'name', { value: orig.name, configurable: true });
    fakeSource.set(fn, nativeToString.call(orig));
    Object.defineProperty(owner, prop, { ...d, value: fn });
    return true;
  }

  const hide = (obj, prop, value) => Object.defineProperty(obj, prop, { value, configurable: true, writable: true, enumerable: false });

  // A URL that already points into the proxy (or at an engine asset).
  function isProxied(u) { return u.origin === location.origin && u.pathname.startsWith(base); }

  // "http://proxy-host/path" without the prefix was built from the proxy's own origin
  // (destructured location etc.): it means that path on the real site.
  function toReal(u) {
    return u.origin === location.origin && !u.pathname.startsWith(base)
      ? new URL(u.pathname + u.search + u.hash, realOrigin()) : u;
  }

  // Absolute / protocol-relative URL -> proxied URL. Everything else is returned as is.
  function mapUrlValue(v) {
    const s = String(v);
    const js = /^(\s*javascript:)([\s\S]*)$/i.exec(s);
    if (js) { const r = AlloyJs.rewrite(js[2]); return r === js[2] ? s : js[1] + r; }
    if (!/^\s*(?:https?:)?\/\//i.test(s)) return s;
    let u;
    try { u = toReal(new URL(s.trim(), realHref())); } catch (e) { return s; }
    if (isProxied(u)) return s;
    return AlloyCodec.encode(u.href, base);
  }

  const fixTarget = (v) => (/^\s*_(?:top|parent)\s*$/i.test(String(v)) ? '_self' : v);

  function unproxy(v) {
    try {
      const u = new URL(v);
      if (u.origin === location.origin) {
        const r = AlloyCodec.decode(u.pathname + u.search + u.hash, base);
        if (r) return r;
      }
    } catch (e) { /* not a URL */ }
    return v;
  }

  // ---------- document identity ----------

  const DP = Document.prototype;
  wrapAccessor(DP, 'URL', { get: () => realHref() });
  wrapAccessor(DP, 'documentURI', { get: () => realHref() });
  wrapAccessor(Node.prototype, 'baseURI', { get(g) { return unproxy(g.call(this)); } });
  wrapAccessor(DP, 'referrer', { get: () => cfg.referrer || '' });
  wrapAccessor(DP, 'domain', { get: () => realUrl().hostname, set: () => {} });
  wrapAccessor(window, 'origin', { get: () => realOrigin() });
  hide(window, SYM_ORIGIN, realOrigin);

  // ---------- cookies ----------

  const jar = new AlloyCookies.Jar(cfg.cookies || []);
  wrapAccessor(DP, 'cookie', {
    get: () => jar.header(realUrl(), { script: true }),
    set(v) {
      v = String(v);
      const change = jar.setFromHeader(v, realUrl(), { script: true });
      const sw = navigator.serviceWorker && navigator.serviceWorker.controller;
      if (change && sw) sw.postMessage({ alloy: 'cookie-set', url: realHref(), str: v });
    },
  });
  if (navigator.serviceWorker) {
    navigator.serviceWorker.addEventListener('message', (e) => {
      const d = e.data;
      if (d && d.alloy === 'cookies') for (const c of d.changes) jar.apply(c);
    });
    if (navigator.serviceWorker.startMessages) navigator.serviceWorker.startMessages();
  }

  // ---------- storage, partitioned per real origin ----------

  function makeStorage(real, prefix) {
    const keys = () => {
      const out = [];
      for (let i = 0; i < real.length; i++) { const k = real.key(i); if (k.startsWith(prefix)) out.push(k.slice(prefix.length)); }
      return out;
    };
    const api = {
      getItem: (k) => real.getItem(prefix + String(k)),
      setItem: (k, v) => real.setItem(prefix + String(k), String(v)),
      removeItem: (k) => real.removeItem(prefix + String(k)),
      clear: () => keys().forEach((k) => real.removeItem(prefix + k)),
      key: (i) => { const ks = keys(); return i >= 0 && i < ks.length ? ks[i] : null; },
    };
    return new Proxy(Object.create(Storage.prototype), {
      get(t, p, r) {
        if (typeof p === 'symbol') return Reflect.get(t, p, r);
        if (p === 'length') return keys().length;
        if (Object.prototype.hasOwnProperty.call(api, p)) return api[p];
        const v = real.getItem(prefix + p);
        return v === null ? undefined : v;
      },
      set(t, p, v) { if (typeof p === 'symbol') return false; real.setItem(prefix + p, String(v)); return true; },
      has(t, p) { return typeof p === 'symbol' ? Reflect.has(t, p) : p === 'length' || Object.prototype.hasOwnProperty.call(api, p) || real.getItem(prefix + p) !== null; },
      deleteProperty(t, p) { if (typeof p === 'string') real.removeItem(prefix + p); return true; },
      ownKeys() { return keys(); },
      getOwnPropertyDescriptor(t, p) {
        if (typeof p !== 'string') return undefined;
        const v = real.getItem(prefix + p);
        return v === null ? undefined : { value: v, writable: true, enumerable: true, configurable: true };
      },
    });
  }
  for (const name of ['localStorage', 'sessionStorage']) {
    let cached = null;
    wrapAccessor(window, name, {
      get(g) {
        if (!cached) cached = makeStorage(g.call(this), 'alloy:' + realOrigin() + ':');
        return cached;
      },
    });
  }

  // ---------- URLs the browser reports back ----------

  // These carry the proxy's address unless translated: a router or ad SDK that reads one
  // sees "/alloy/~/..." on the proxy's host instead of the real site.
  function realUrlOf(v) {
    try {
      const u = new URL(v);
      if (u.origin !== location.origin) return v;
      if (isProxied(u)) return unproxy(v);
      return toReal(u).href;
    } catch (e) { return v; } // empty or not a URL
  }
  for (const [ctor, prop] of [['Response', 'url'], ['Request', 'url'], ['XMLHttpRequest', 'responseURL'],
    ['HTMLScriptElement', 'src'], ['NavigationHistoryEntry', 'url'], ['NavigationDestination', 'url'], ['PerformanceEntry', 'name']]) {
    if (window[ctor]) wrapAccessor(window[ctor].prototype, prop, { get(g) { return realUrlOf(g.call(this)); } });
  }

  // ---------- navigation helpers ----------

  wrapMethod(window, 'open', (orig) => function open() {
    const args = Array.prototype.slice.call(arguments);
    if (args.length > 0 && args[0] != null && String(args[0]) !== '') args[0] = mapUrlValue(args[0]);
    if (typeof args[1] === 'string') args[1] = fixTarget(args[1]);
    return orig.apply(this, args);
  });

  function mapHistoryUrl(v, method) {
    const s = String(v);
    let u;
    try { u = toReal(new URL(s, realHref())); } catch (e) { return s; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return s;
    if (isProxied(u)) return s;
    if (u.origin !== realOrigin()) {
      throw new DOMException("Failed to execute '" + method + "' on 'History': A history state object with URL '" + s +
        "' cannot be created in a document with origin '" + realOrigin() + "'.", 'SecurityError');
    }
    return AlloyCodec.encode(u.href, base);
  }
  for (const m of ['pushState', 'replaceState']) {
    wrapMethod(History.prototype, m, (orig) => function () {
      if (arguments.length > 2 && arguments[2] != null && arguments[2] !== '') {
        return orig.call(this, arguments[0], arguments[1], mapHistoryUrl(arguments[2], m));
      }
      return orig.apply(this, arguments);
    });
  }

  const URL_PROPS = [
    ['HTMLAnchorElement', 'href'], ['HTMLAreaElement', 'href'], ['HTMLFormElement', 'action'],
    ['HTMLIFrameElement', 'src'], ['HTMLFrameElement', 'src'], ['HTMLBaseElement', 'href'],
    ['HTMLButtonElement', 'formAction'], ['HTMLInputElement', 'formAction'],
  ];
  for (const [ctor, prop] of URL_PROPS) {
    if (window[ctor]) wrapAccessor(window[ctor].prototype, prop, { get(g) { return unproxy(g.call(this)); }, set(v, s) { s.call(this, mapUrlValue(v)); } });
  }
  // Links double as URL parsers (a.href = x; a.origin), so reading one back must describe
  // the real URL, not the proxied one the setter stored.
  for (const ctor of ['HTMLAnchorElement', 'HTMLAreaElement']) {
    const proto = window[ctor] && window[ctor].prototype;
    if (!proto) continue;
    const nativeHref = findDesc(proto, 'href')[1].get; // already unproxies, see URL_PROPS
    const parsed = (el) => {
      try { return toReal(new URL(nativeHref.call(el))); } catch (e) { return null; }
    };
    wrapAccessor(proto, 'href', { get(g) { const u = parsed(this); return u ? u.href : g.call(this); } });
    wrapAccessor(proto, 'origin', { get(g) { const u = parsed(this); return u ? u.origin : g.call(this); } });
    for (const part of ['protocol', 'username', 'password', 'host', 'hostname', 'port', 'pathname', 'search', 'hash']) {
      wrapAccessor(proto, part, {
        get(g) { const u = parsed(this); return u ? u[part] : g.call(this); },
        set(v, s) {
          const u = parsed(this);
          if (!u) { s.call(this, v); return; }
          u[part] = v;
          this.href = u.href;
        },
      });
    }
    wrapMethod(proto, 'toString', () => function toString() { return this.href; });
  }
  for (const ctor of ['HTMLAnchorElement', 'HTMLAreaElement', 'HTMLFormElement', 'HTMLBaseElement']) {
    if (window[ctor]) wrapAccessor(window[ctor].prototype, 'target', { set(v, s) { s.call(this, fixTarget(v)); } });
  }

  const NAV_ATTRS = { A: ['href'], AREA: ['href'], FORM: ['action'], IFRAME: ['src'], FRAME: ['src'], BASE: ['href'], BUTTON: ['formaction'], INPUT: ['formaction'] };
  const TARGETED = /^(?:a|area|form|base)$/i;
  wrapMethod(Element.prototype, 'setAttribute', (orig) => function setAttribute(name, value) {
    if (arguments.length > 1) {
      const n = String(name).toLowerCase();
      const list = NAV_ATTRS[(this.localName || '').toUpperCase()];
      if (list && list.indexOf(n) >= 0) value = mapUrlValue(value);
      else if (n === 'target' && TARGETED.test(this.localName || '')) value = fixTarget(value);
      else if (n.length > 2 && n.charCodeAt(0) === 111 && n.charCodeAt(1) === 110 && typeof value === 'string') value = AlloyJs.rewrite(value);
    }
    return orig.call(this, name, value);
  });

  // Markup inserted by scripts (innerHTML etc.) never went through the HTML rewriter.
  function fixElement(el) {
    const list = NAV_ATTRS[(el.localName || '').toUpperCase()];
    if (list) {
      for (const a of list) {
        const v = el.getAttribute(a);
        if (v !== null) { const m = mapUrlValue(v); if (m !== v) nativeSetAttribute.call(el, a, m); }
      }
    }
    const t = el.getAttribute('target');
    if (t !== null && TARGETED.test(el.localName || '') && fixTarget(t) !== t) nativeSetAttribute.call(el, 'target', '_self');
    for (const a of Array.prototype.slice.call(el.attributes)) {
      if (a.name.length > 2 && a.name.charCodeAt(0) === 111 && a.name.charCodeAt(1) === 110) {
        const r = AlloyJs.rewrite(a.value);
        if (r !== a.value) nativeSetAttribute.call(el, a.name, r);
      }
    }
  }
  const HANDLERS = ['click', 'dblclick', 'load', 'error', 'submit', 'change', 'input', 'focus', 'blur', 'keydown', 'keyup', 'keypress', 'mousedown', 'mouseup', 'mouseover', 'mouseout', 'mouseenter', 'mouseleave', 'touchstart', 'touchend', 'scroll', 'resize', 'select', 'reset', 'contextmenu'];
  const NAV_SELECTOR = 'a[href],area[href],form[action],iframe[src],frame[src],base[href],[formaction],[target],' + HANDLERS.map((h) => '[on' + h + ']').join(',');
  new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) {
        if (n.nodeType !== 1) continue;
        fixElement(n);
        if (n.firstElementChild) n.querySelectorAll(NAV_SELECTOR).forEach(fixElement);
      }
    }
  }).observe(document, { childList: true, subtree: true });

  // ---------- postMessage ----------

  // A real origin never equals the proxy's origin, so a target origin would drop every message.
  wrapMethod(window, 'postMessage', (orig) => function postMessage() {
    const args = Array.prototype.slice.call(arguments);
    const o = args[1];
    if (typeof o === 'string' && o !== '*') args[1] = '*';
    else if (o && typeof o === 'object' && typeof o.targetOrigin === 'string' && o.targetOrigin !== '*') args[1] = Object.assign({}, o, { targetOrigin: '*' });
    return orig.apply(this, args);
  });
  if (typeof MessageEvent !== 'undefined') {
    wrapAccessor(MessageEvent.prototype, 'origin', {
      get(g) {
        const o = g.call(this);
        try {
          const f = this.source && this.source[SYM_ORIGIN];
          if (typeof f === 'function') return f();
        } catch (e) { /* cross-realm access refused: keep the native origin */ }
        return o;
      },
    });
  }

  // ---------- fake Location (stage 4 points page-script `location` here) ----------

  function navigate(v, replace) {
    const s = String(v);
    let u;
    try { u = toReal(new URL(s, realHref())); } catch (e) { throw new DOMException("Failed to parse URL from '" + s + "'", 'SyntaxError'); }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') { nativeLocation.assign(s); return; }
    const p = isProxied(u) ? u.pathname + u.search + u.hash : AlloyCodec.encode(u.href, base);
    if (replace) nativeLocation.replace(p); else nativeLocation.assign(p);
  }
  const part = (name) => ({
    get: () => realUrl()[name],
    set: (v) => { const u = realUrl(); u[name] = v; navigate(u.href); },
    enumerable: true, configurable: true,
  });
  const fakeLocation = Object.defineProperties({}, {
    href: part('href'), protocol: part('protocol'), host: part('host'), hostname: part('hostname'),
    port: part('port'), pathname: part('pathname'), search: part('search'),
    hash: { get: () => realUrl().hash, set: (v) => { nativeLocation.hash = v; }, enumerable: true, configurable: true },
    origin: { get: () => realOrigin(), enumerable: true, configurable: true },
    assign: { value: (v) => navigate(v, false) },
    replace: { value: (v) => navigate(v, true) },
    reload: { value: () => nativeLocation.reload() },
    toString: { value: () => realHref() },
    [Symbol.toStringTag]: { value: 'Location' },
  });

  // ---------- the $alloy API used by rewritten page JavaScript ----------

  const parentDesc = findDesc(window, 'parent')[1];
  const nativeParent = parentDesc && parentDesc.get;
  const parentOf = (w) => (nativeParent ? nativeParent.call(w) : w.parent);
  const hasRuntime = (w) => { try { return !!w[SYM]; } catch (e) { return false; } };

  // The outermost window that is still a proxied page: pages believe that is the top.
  function proxiedTop() {
    let w = window;
    for (let n = 0; n < 32; n++) {
      let p;
      try { p = parentOf(w); } catch (e) { break; }
      if (!p || p === w || !hasRuntime(p)) break;
      w = p;
    }
    return w;
  }
  wrapAccessor(window, 'parent', {
    get(g) {
      let p;
      try { p = g.call(this); } catch (e) { return window; }
      return p !== window && hasRuntime(p) ? p : window;
    },
  });

  // X.location / X.top  ->  $alloy.ref(X).location / .top
  function ref(x) {
    if (x !== null && (typeof x === 'object' || typeof x === 'function')) {
      try {
        const a = x[SYM];
        if (a) return a;
        if (x.nodeType === 9) { const w = x.defaultView; const b = w && w[SYM]; if (b) return b; }
      } catch (e) { /* cross-origin window: use it as is */ }
    }
    return x;
  }

  // const { location } = X  ->  ... = $alloy.win(X). Only a window (or document) is wrapped.
  function win(x) {
    const a = ref(x);
    if (a === x) return x;
    return new Proxy(Object.create(null), { get: (t, p) => (p === 'location' || p === 'top' ? a[p] : x[p]) });
  }

  // X.postMessage(...) -> $alloy.pm(X, ...). Runs in the *caller's* realm, so the browser
  // records the real sender as event.source.
  function pm(target) {
    const args = Array.prototype.slice.call(arguments, 1);
    let isWin = false;
    try { isWin = !!target && target.window === target; } catch (e) { /* not a window */ }
    if (!isWin) return target.postMessage.apply(target, args);
    const o = args[1];
    if (typeof o === 'string' && o !== '*') args[1] = '*';
    else if (o && typeof o === 'object' && typeof o.targetOrigin === 'string' && o.targetOrigin !== '*') args[1] = Object.assign({}, o, { targetOrigin: '*' });
    return nativePM.apply(target, args);
  }

  const api = Object.create(null);
  Object.defineProperties(api, {
    location: { get: () => fakeLocation, set: (v) => navigate(v, false), enumerable: true, configurable: true },
    top: { get: proxiedTop, set: () => {}, enumerable: true, configurable: true },
    ref: { value: ref }, win: { value: win }, pm: { value: pm },
    js: { value: (s) => (typeof s === 'string' ? AlloyJs.rewrite(s) : s) },
    realHref: { value: realHref }, realOrigin: { value: realOrigin },
    encode: { value: (u) => AlloyCodec.encode(u, base) }, base: { value: base },
  });
  hide(window, SYM, api);
  hide(window, '$alloy', api);

  // ---------- WebSocket ----------

  // The service worker never sees WebSockets and the API cannot set headers, so the real
  // cookies/Origin travel in a one-time ticket the service worker registers with the server
  // while the connection is already being opened (the server waits for it).
  const NativeWebSocket = window.WebSocket;
  if (NativeWebSocket) {
    const wsUrls = new WeakMap();
    const toWsUrl = (url) => {
      let u;
      try { u = new URL(String(url), realHref()); } catch (e) { return null; }
      if (u.protocol === 'http:') u.protocol = 'ws:'; else if (u.protocol === 'https:') u.protocol = 'wss:';
      return (u.protocol === 'ws:' || u.protocol === 'wss:') && !u.hash ? u.href : null;
    };
    const newId = () => { const b = new Uint8Array(16); crypto.getRandomValues(b); return Array.prototype.map.call(b, (x) => (x < 16 ? '0' : '') + x.toString(16)).join(''); };
    class AlloyWebSocket extends NativeWebSocket {
      constructor(url, protocols) {
        const real = toWsUrl(url);
        if (real === null) { super(url, protocols); return; } // the browser raises its own error
        const id = newId();
        super((location.protocol === 'https:' ? 'wss:' : 'ws:') + '//' + location.host + base + 'ws?t=' + id, protocols);
        wsUrls.set(this, real);
        // the server holds the upgrade until the service worker has registered this id
        fetch(base + 'wsticket?id=' + id + '&u=' + encodeURIComponent(real) + '&o=' + encodeURIComponent(realOrigin()), { cache: 'no-store' }).catch(() => {});
      }
    }
    wrapAccessor(NativeWebSocket.prototype, 'url', { get(g) { const v = wsUrls.get(this); return v !== undefined ? v : g.call(this); } });
    Object.defineProperty(AlloyWebSocket, 'name', { value: 'WebSocket', configurable: true });
    fakeSource.set(AlloyWebSocket, nativeToString.call(NativeWebSocket));
    Object.defineProperty(window, 'WebSocket', { value: AlloyWebSocket, writable: true, configurable: true, enumerable: false });
  }

  // ---------- workers ----------

  // new Worker("https://real.site/w.js") is cross-origin here; load it through the proxy.
  for (const name of ['Worker', 'SharedWorker']) {
    const Native = window[name];
    if (!Native) continue;
    const Wrapped = new Proxy(Native, {
      construct(t, args, nt) {
        if (args.length) args[0] = mapUrlValue(args[0]);
        return Reflect.construct(t, args, nt === Wrapped ? t : nt);
      },
    });
    fakeSource.set(Wrapped, nativeToString.call(Native));
    Object.defineProperty(window, name, { value: Wrapped, writable: true, configurable: true, enumerable: false });
  }

  // A site's own service worker would fight Alloy's for this origin: refuse it cleanly,
  // the way a browser with service workers disabled would.
  if (window.ServiceWorkerContainer) {
    wrapMethod(ServiceWorkerContainer.prototype, 'register', () => function register() {
      const p = Promise.reject(new DOMException('Service workers are not available here.', 'SecurityError'));
      p.catch(() => {}); // fire-and-forget callers must not see an uncaught rejection
      return p;
    });
  }

  // FedCM requests are made by the browser itself and never reach the service worker.
  if (window.CredentialsContainer) {
    wrapMethod(CredentialsContainer.prototype, 'get', (orig) => function get(options) {
      if (options && options.identity) return Promise.reject(new DOMException('FedCM is not available here.', 'NotSupportedError'));
      return orig.apply(this, arguments);
    });
  }

  // ---------- blank frames ----------

  // The browser never shows the service worker anything an about:blank frame requests, so
  // left alone it talks to real sites directly. Each one is (1) locked with a CSP so that
  // nothing can leave except through this origin, then (2) has its requests made for it by
  // this (controlled) document.
  const adopted = new WeakSet();
  const LOCK = "default-src 'self' blob: data: 'unsafe-inline' 'unsafe-eval'; form-action 'self'";
  const parentFetch = window.fetch.bind(window);

  function adopt(w) {
    let d;
    try {
      d = w.document;
      if (adopted.has(d)) return;
      // A frame still waiting for its real page (src or srcdoc) is left untouched: that
      // page is controlled and brings its own setup, and the window object may be reused.
      const fe = w.frameElement;
      if (fe && d.URL === 'about:blank' && (fe.hasAttribute('srcdoc')
        || !/^\s*(?:$|about:|javascript:)/i.test(fe.getAttribute('src') || ''))) return;
      if (w.navigator.serviceWorker.controller) return;
    } catch (e) { return; } // cross-origin: it is a proxied document with its own runtime
    if (!d.documentElement) return;
    adopted.add(d);

    const meta = d.createElement('meta');
    meta.httpEquiv = 'Content-Security-Policy';
    meta.content = LOCK;
    (d.head || d.documentElement.appendChild(d.createElement('head'))).prepend(meta);

    for (const k of ['fetch', 'XMLHttpRequest', 'WebSocket', 'EventSource', 'Request']) {
      try { w[k] = k === 'fetch' ? parentFetch : window[k]; } catch (e) { /* read-only */ }
    }
    try { w.navigator.sendBeacon = navigator.sendBeacon.bind(navigator); } catch (e) { /* read-only */ }
    // sites borrow "clean" natives from a blank frame: hand them the patched history calls
    for (const m of ['pushState', 'replaceState']) {
      try { w.History.prototype[m] = History.prototype[m]; } catch (e) { /* read-only */ }
    }

    // <script src>, <img src>, stylesheets: fetch here, hand the frame a local copy.
    const viaParent = (el, v, apply) => {
      let u;
      try { u = toReal(new URL(String(v), realHref())); } catch (e) { apply(v); return; }
      if (isProxied(u)) u = new URL(unproxy(u.href));
      if (u.protocol !== 'http:' && u.protocol !== 'https:') { apply(v); return; }
      parentFetch(AlloyCodec.encode(u.href, base))
        .then((r) => (r.ok ? r.blob() : Promise.reject(new Error(String(r.status)))))
        .then((b) => apply(w.URL.createObjectURL(b)),
          () => el.dispatchEvent(new w.Event('error')));
    };
    const loaders = new Map();
    for (const [ctor, prop] of [['HTMLScriptElement', 'src'], ['HTMLImageElement', 'src'], ['HTMLLinkElement', 'href']]) {
      const proto = w[ctor].prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, prop);
      loaders.set(proto, [prop, desc.set]);
      Object.defineProperty(proto, prop, { ...desc, set(v) { viaParent(this, v, (x) => desc.set.call(this, x)); } });
    }
    // Frames, links and forms navigate, which the service worker does see once the URL is proxied.
    for (const [ctor, prop] of [['HTMLIFrameElement', 'src'], ['HTMLAnchorElement', 'href'], ['HTMLFormElement', 'action']]) {
      const proto = w[ctor].prototype;
      const desc = Object.getOwnPropertyDescriptor(proto, prop);
      loaders.set(proto, [prop, desc.set, true]);
      Object.defineProperty(proto, prop, { ...desc, set(v) { desc.set.call(this, mapUrlValue(v)); } });
    }
    const setAttr = w.Element.prototype.setAttribute;
    w.Element.prototype.setAttribute = function setAttribute(name, value) {
      const hook = loaders.get(Object.getPrototypeOf(this));
      if (hook && String(name).toLowerCase() === hook[0]) { this[hook[0]] = value; return undefined; }
      return setAttr.apply(this, arguments);
    };

    watchFrames(w); // frames inside this frame
  }

  function adoptFrames(d) {
    for (const tag of ['iframe', 'frame']) {
      const list = d.getElementsByTagName(tag);
      for (let i = 0; i < list.length; i++) if (list[i].contentWindow) adopt(list[i].contentWindow);
    }
  }

  // Adopt a frame the moment the page can first touch it.
  function watchFrames(w) {
    for (const ctor of ['HTMLIFrameElement', 'HTMLFrameElement']) {
      const proto = w[ctor] && w[ctor].prototype;
      if (!proto) continue;
      wrapAccessor(proto, 'contentWindow', { get(g) { const c = g.call(this); if (c) adopt(c); return c; } });
      wrapAccessor(proto, 'contentDocument', { get(g) { const c = g.call(this); if (c && c.defaultView) adopt(c.defaultView); return c; } });
    }
    // insertion also creates window.frames[i], which no getter above sees
    const after = (orig) => function (...args) {
      const r = orig.apply(this, args);
      adoptFrames(this.ownerDocument || this);
      return r;
    };
    for (const [ctor, names] of [['Node', ['appendChild', 'insertBefore', 'replaceChild']],
      ['Element', ['append', 'prepend', 'before', 'after', 'replaceWith', 'replaceChildren', 'insertAdjacentHTML', 'insertAdjacentElement']]]) {
      for (const name of names) wrapMethod(w[ctor].prototype, name, after);
    }
    wrapAccessor(w.Element.prototype, 'innerHTML', { set(v, set) { set.call(this, v); adoptFrames(this.ownerDocument); } });
  }
  watchFrames(window);
  // frames in the page's own markup: caught as the parser adds them, before its next script
  new MutationObserver(() => adoptFrames(document)).observe(document, { childList: true, subtree: true });
  wrapMethod(window, 'open', (orig) => function open() {
    const child = orig.apply(this, arguments);
    if (child) adopt(child);
    return child;
  });

  // ---------- code created at run time ----------

  const rewriteArg = (v) => (typeof v === 'string' ? AlloyJs.rewrite(v) : v);
  for (const m of ['setTimeout', 'setInterval']) {
    wrapMethod(window, m, (orig) => function () {
      if (typeof arguments[0] === 'string') arguments[0] = AlloyJs.rewrite(arguments[0]);
      return orig.apply(this, arguments);
    });
  }

  const NativeFunction = window.Function;
  const rewriteFnArgs = (args) => {
    if (!args.length) return args;
    const a = Array.prototype.slice.call(args);
    a[a.length - 1] = AlloyJs.rewrite(String(a[a.length - 1]));
    return a;
  };
  const FunctionProxy = new Proxy(NativeFunction, {
    apply: (t, thisArg, args) => Reflect.apply(t, thisArg, rewriteFnArgs(args)),
    construct: (t, args, nt) => Reflect.construct(t, rewriteFnArgs(args), nt === FunctionProxy ? t : nt),
  });
  Object.defineProperty(window, 'Function', { value: FunctionProxy, writable: true, configurable: true, enumerable: false });
  Object.defineProperty(NativeFunction.prototype, 'constructor', { value: FunctionProxy, writable: true, configurable: true, enumerable: false });

  // <script> elements filled in by script
  const isJsScript = (el) => {
    const t = (el.getAttribute('type') || '').trim().toLowerCase();
    return !t || t === 'module' || /^(?:text|application)\/(?:x-)?(?:java|ecma)script$/.test(t);
  };
  wrapAccessor(HTMLScriptElement.prototype, 'text', { set(v, s) { s.call(this, isJsScript(this) ? rewriteArg(String(v)) : v); } });
  wrapAccessor(Node.prototype, 'textContent', { set(v, s) { s.call(this, this instanceof HTMLScriptElement && isJsScript(this) ? rewriteArg(String(v)) : v); } });
  // Chrome gives <script> its own textContent / innerText (Trusted Types), so hook those too
  for (const prop of ['textContent', 'innerText']) {
    if (Object.getOwnPropertyDescriptor(HTMLScriptElement.prototype, prop)) {
      wrapAccessor(HTMLScriptElement.prototype, prop, { set(v, s) { s.call(this, isJsScript(this) ? rewriteArg(typeof v === 'string' ? v : String(v)) : v); } });
    }
  }
  // Script source can also arrive as innerHTML or as inserted text; it runs on insertion,
  // so it has to be rewritten on the way in.
  wrapAccessor(Element.prototype, 'innerHTML', { set(v, s) { s.call(this, this instanceof HTMLScriptElement && isJsScript(this) ? rewriteArg(String(v)) : v); } });
  const rewriteChild = (n) => {
    if (typeof n === 'string') return AlloyJs.rewrite(n);
    if (n && n.nodeType === 3) { const r = AlloyJs.rewrite(n.data); if (r !== n.data) n.data = r; }
    return n;
  };
  for (const [proto, name] of [[Node.prototype, 'appendChild'], [Node.prototype, 'insertBefore'], [Element.prototype, 'append'], [Element.prototype, 'prepend'], [Element.prototype, 'replaceChildren']]) {
    const orig = proto[name];
    if (!orig) continue;
    // defined on <script> only, so no other element pays for it
    const fn = { [name](...args) { return orig.apply(this, isJsScript(this) ? args.map(rewriteChild) : args); } }[name];
    fakeSource.set(fn, nativeToString.call(orig));
    Object.defineProperty(HTMLScriptElement.prototype, name, { value: fn, writable: true, configurable: true, enumerable: false });
  }
  wrapAccessor(HTMLElement.prototype, 'innerText', { set(v, s) { s.call(this, this instanceof HTMLScriptElement && isJsScript(this) ? rewriteArg(String(v)) : v); } });
})();
