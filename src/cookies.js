/*
 * Alloy cookie jar (shared by the service worker and the page runtime).
 *
 * The service worker owns the real jar. Each proxied page keeps a mirror of
 * the non-HttpOnly cookies for its own host so document.cookie can stay
 * synchronous.
 *
 * Known gaps: no public-suffix list (domains without a dot are refused as a
 * stand-in), SameSite is stored but not enforced, no third-party partitioning.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AlloyCookies = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const MAX_LIFETIME = 400 * 24 * 3600 * 1000;
  const keyOf = (c) => c.name + '\0' + c.domain + '\0' + c.path;
  const isIp = (h) => /^\d+\.\d+\.\d+\.\d+$/.test(h) || h.includes(':');
  const isLoopback = (h) => h === 'localhost' || h === '127.0.0.1' || h === '[::1]' || h === '::1';

  function defaultPath(url) {
    const p = url.pathname;
    if (!p || p[0] !== '/') return '/';
    const i = p.lastIndexOf('/');
    return i <= 0 ? '/' : p.slice(0, i);
  }
  const domainMatch = (host, domain, hostOnly) => hostOnly ? host === domain : host === domain || host.endsWith('.' + domain);
  function pathMatch(reqPath, cpath) {
    if (reqPath === cpath) return true;
    return reqPath.startsWith(cpath) && (cpath.endsWith('/') || reqPath[cpath.length] === '/');
  }

  // Set-Cookie header value -> cookie object (or null if it must be refused).
  function parse(str, url, now, script) {
    const parts = String(str).split(';');
    const first = parts.shift();
    const eq = first.indexOf('=');
    const name = eq < 0 ? '' : first.slice(0, eq).trim();
    const value = (eq < 0 ? first : first.slice(eq + 1)).trim();
    if (!name && !value) return null;
    if (name.length + value.length > 4096) return null;
    if (/[\x00-\x08\x0a-\x1f\x7f]/.test(name + value)) return null;

    const host = url.hostname.toLowerCase();
    const c = { name, value, domain: host, hostOnly: true, path: defaultPath(url), secure: false, httpOnly: false, sameSite: '', expires: null, created: now };
    let maxAge = null, expires = null, domainAttr = null, pathAttr = null, hasDomain = false;

    for (const p of parts) {
      const i = p.indexOf('=');
      const an = (i < 0 ? p : p.slice(0, i)).trim().toLowerCase();
      const av = i < 0 ? '' : p.slice(i + 1).trim();
      if (an === 'domain') { domainAttr = av.replace(/^\./, '').toLowerCase(); hasDomain = !!domainAttr; }
      else if (an === 'path') pathAttr = av;
      else if (an === 'secure') c.secure = true;
      else if (an === 'httponly') c.httpOnly = true;
      else if (an === 'samesite') c.sameSite = av.toLowerCase();
      else if (an === 'max-age' && /^-?\d+$/.test(av)) maxAge = parseInt(av, 10);
      else if (an === 'expires') { const t = Date.parse(av); if (!isNaN(t)) expires = t; }
    }

    if (domainAttr) {
      const ok = isIp(host) ? domainAttr === host : host === domainAttr || host.endsWith('.' + domainAttr);
      if (!ok) return null;
      if (domainAttr !== host && !domainAttr.includes('.')) return null; // no TLD-wide cookies
      if (!isIp(host)) { c.domain = domainAttr; c.hostOnly = false; }
    }
    if (pathAttr && pathAttr[0] === '/') c.path = pathAttr;

    if (maxAge !== null) c.expires = maxAge <= 0 ? 0 : now + Math.min(maxAge * 1000, MAX_LIFETIME);
    else if (expires !== null) c.expires = Math.min(expires, now + MAX_LIFETIME);

    if (c.secure && url.protocol !== 'https:' && !isLoopback(host)) return null;
    const lower = name.toLowerCase();
    if (lower.startsWith('__secure-') && !c.secure) return null;
    if (lower.startsWith('__host-') && !(c.secure && !hasDomain && c.path === '/')) return null;
    if (script && c.httpOnly) return null;
    return c;
  }

  class Jar {
    constructor(list) {
      this.map = new Map();
      for (const c of list || []) this.map.set(keyOf(c), c);
    }
    all() { return [...this.map.values()]; }
    toJSON() { return this.all(); }

    // Returns { upsert: cookie } | { remove: {name,domain,path} } | null (refused / nothing changed)
    setFromHeader(str, url, opts) {
      const script = !!(opts && opts.script);
      const now = (opts && opts.now) || Date.now();
      const c = parse(str, url, now, script);
      if (!c) return null;
      const k = keyOf(c);
      const old = this.map.get(k);
      if (old && script && old.httpOnly) return null;
      if (c.expires !== null && c.expires <= now) {
        if (!old) return null;
        this.map.delete(k);
        return { remove: { name: c.name, domain: c.domain, path: c.path } };
      }
      if (old) c.created = old.created;
      this.map.set(k, c);
      return { upsert: c };
    }

    apply(change) {
      if (change.upsert) this.map.set(keyOf(change.upsert), change.upsert);
      else if (change.remove) this.map.delete(keyOf(change.remove));
    }

    match(url, opts) {
      const script = !!(opts && opts.script);
      const now = (opts && opts.now) || Date.now();
      const host = url.hostname.toLowerCase();
      const secureCtx = url.protocol === 'https:' || isLoopback(host);
      const path = url.pathname || '/';
      const out = [];
      for (const [k, c] of this.map) {
        if (c.expires !== null && c.expires <= now) { this.map.delete(k); continue; }
        if (script && c.httpOnly) continue;
        if (!domainMatch(host, c.domain, c.hostOnly)) continue;
        if (!pathMatch(path, c.path)) continue;
        if (c.secure && !secureCtx) continue;
        out.push(c);
      }
      return out.sort((a, b) => b.path.length - a.path.length || a.created - b.created);
    }

    header(url, opts) {
      return this.match(url, opts).map((c) => (c.name ? c.name + '=' + c.value : c.value)).join('; ');
    }

    // Non-HttpOnly cookies that could ever apply on this host (page mirror seed).
    snapshotFor(url, now) {
      now = now || Date.now();
      const host = url.hostname.toLowerCase();
      return this.all().filter((c) => !c.httpOnly && domainMatch(host, c.domain, c.hostOnly) && (c.expires === null || c.expires > now));
    }
  }

  return { Jar, parse, keyOf };
});
