/*
 * Alloy worker runtime. The service worker puts this (with AlloyCodec and AlloyJs, which the
 * server wraps around it) in front of each worker script that the rewriter changed, so that
 * `$alloy` exists there too.
 */
(function () {
  'use strict';
  if (self.$alloy) return;

  const native = self.location;
  const base = native.pathname.slice(0, native.pathname.indexOf('~/'));
  const realHref = () => AlloyCodec.decode(native.pathname + native.search + native.hash, base) || native.href;
  const realUrl = () => new URL(realHref());

  const location = Object.create(null);
  for (const name of ['href', 'protocol', 'host', 'hostname', 'port', 'pathname', 'search', 'hash', 'origin']) {
    Object.defineProperty(location, name, { get: () => realUrl()[name], enumerable: true });
  }
  Object.defineProperties(location, { toString: { value: realHref }, [Symbol.toStringTag]: { value: 'WorkerLocation' } });

  const ref = (x) => (x === self ? api : x);
  const win = (x) => (x === self ? new Proxy(Object.create(null), { get: (t, p) => (p === 'location' || p === 'top' ? api[p] : x[p]) }) : x);
  const api = Object.freeze({
    location,
    top: undefined, // workers have no top
    ref,
    win,
    pm: (target, ...args) => target.postMessage(...args),
    js: (s) => (typeof s === 'string' ? AlloyJs.rewrite(s, { worker: true }) : s),
  });
  Object.defineProperty(self, '$alloy', { value: api });
  try { Object.defineProperty(self, 'origin', { get: () => realUrl().origin, configurable: true }); } catch (e) { /* keep the native one */ }
})();
