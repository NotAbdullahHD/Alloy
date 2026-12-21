/*
 * Alloy client runtime (stage 3). Runs first inside every proxied document.
 * The server wraps this file so AlloyCodec and AlloyCookies are local variables
 * (nothing is added to the page's global scope).
 *
 * What it can do without rewriting page JavaScript:
 *   - document.cookie backed by the service worker's jar (HttpOnly stays hidden)
 *   - localStorage / sessionStorage partitioned per real origin
 *   - document.URL / documentURI / baseURI / referrer / domain, window.origin
 *   - history.pushState / replaceState, window.open, DOM navigation setters
 *   - postMessage target origins (delivery) and MessageEvent.origin for own-window messages
 *   - a fake Location object (for stage 4's JS rewriter to point `location` at)
 *
 * What it cannot do alone: `window.location` and `window.top` are unforgeable,
 * so page scripts still see the proxy's location until stage 4. Likewise a patched
 * `postMessage` runs in the receiving window's realm, so across frames the browser
 * reports the receiver as `event.source`; stage 4 will rewrite the call sites instead.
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

  // Absolute / protocol-relative URL -> proxied URL. Everything else is returned as is.
  function mapUrlValue(v) {
    const s = String(v);
    if (!/^\s*(?:https?:)?\/\//i.test(s)) return s;
    let u;
    try { u = new URL(s.trim(), realHref()); } catch (e) { return s; }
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
    try { u = new URL(s, realHref()); } catch (e) { return s; }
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
    if (window[ctor]) wrapAccessor(window[ctor].prototype, prop, { set(v, s) { s.call(this, mapUrlValue(v)); } });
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
  }
  const NAV_SELECTOR = 'a[href],area[href],form[action],iframe[src],frame[src],base[href],[formaction],[target]';
  new MutationObserver((records) => {
    for (const r of records) {
      for (const n of r.addedNodes) {
        if (n.nodeType !== 1) continue;
        fixElement(n);
        if (n.querySelectorAll) n.querySelectorAll(NAV_SELECTOR).forEach(fixElement);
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
    try { u = new URL(s, realHref()); } catch (e) { throw new DOMException("Failed to parse URL from '" + s + "'", 'SyntaxError'); }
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

  hide(window, SYM, { location: fakeLocation, realHref, realOrigin, encode: (u) => AlloyCodec.encode(u, base), base });
})();
