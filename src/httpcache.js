/*
 * Alloy HTTP cache policy (pure functions; the service worker supplies storage).
 *
 * Behaves like a browser's private cache: only 200 responses are stored; max-age,
 * Expires, heuristic freshness (10% of age since Last-Modified, max 1 day), ETag /
 * Last-Modified revalidation, no-store, no-cache, immutable and Vary are honoured.
 * Requests with Authorization or Range are never cached.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AlloyHttpCache = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const DAY = 24 * 3600 * 1000;
  const SKIP_ON_REFRESH = new Set(['content-length', 'content-encoding', 'transfer-encoding', 'content-range', 'connection']);

  function headerMap(pairs) {
    const m = {};
    for (const [k, v] of pairs) { const n = k.toLowerCase(); m[n] = n in m ? m[n] + ', ' + v : v; }
    return m;
  }

  function parseCC(value) {
    const cc = {};
    for (const part of String(value || '').split(',')) {
      const i = part.indexOf('=');
      const name = (i < 0 ? part : part.slice(0, i)).trim().toLowerCase();
      if (!name) continue;
      cc[name] = i < 0 ? true : part.slice(i + 1).trim().replace(/^"|"$/g, '');
    }
    return cc;
  }

  const parseDate = (v) => { const t = Date.parse(v); return isNaN(t) ? NaN : t; };

  // freshness lifetime in ms
  function lifetime(h, cc, dateMs) {
    if (cc['max-age'] !== undefined) { const n = parseInt(cc['max-age'], 10); return isNaN(n) ? 0 : Math.max(0, n) * 1000; }
    if (h.expires !== undefined) {
      const exp = parseDate(h.expires);
      return isNaN(exp) ? 0 : Math.max(0, exp - dateMs);
    }
    if (h['last-modified'] !== undefined) {
      const lm = parseDate(h['last-modified']);
      if (!isNaN(lm) && dateMs > lm) return Math.min((dateMs - lm) * 0.1, DAY);
    }
    return 0;
  }

  function varyNames(h) {
    return (h.vary || '').split(',').map((s) => s.trim().toLowerCase()).filter((s) => s && s !== 'accept-encoding');
  }

  // Returns metadata to store, or null when the response must not be cached.
  // reqHeaders: lower-case header name -> value of the request we sent.
  function makeMeta(status, statusText, pairs, reqHeaders, now) {
    if (status !== 200) return null;
    if (reqHeaders.authorization || reqHeaders.range) return null;
    const h = headerMap(pairs);
    const cc = parseCC(h['cache-control']);
    if (cc['no-store']) return null;
    if ((h.vary || '').split(',').some((s) => s.trim() === '*')) return null;
    const dateMs = h.date !== undefined && !isNaN(parseDate(h.date)) ? parseDate(h.date) : now;
    const life = lifetime(h, cc, dateMs);
    const validators = !!(h.etag || h['last-modified']);
    if (!life && !validators && !cc.immutable) return null;
    const names = varyNames(h);
    const varyValues = {};
    for (const n of names) varyValues[n] = reqHeaders[n] || '';
    return {
      status, statusText, pairs, storedAt: now, dateMs, lifetime: life,
      age: Math.max(0, parseInt(h.age, 10) || 0) * 1000,
      noCache: !!cc['no-cache'], immutable: !!cc.immutable,
      etag: h.etag || '', lastModified: h['last-modified'] || '', varyValues,
    };
  }

  const currentAge = (meta, now) => Math.max(meta.storedAt - meta.dateMs, meta.age, 0) + Math.max(0, now - meta.storedAt);

  // 'fresh' (use as is) | 'revalidate' (ask the origin with validators) | 'miss'
  function evaluate(meta, now, mode) {
    if (mode === 'force-cache' || mode === 'only-if-cached') return 'fresh';
    const validators = !!(meta.etag || meta.lastModified);
    if (!meta.noCache && mode !== 'no-cache' && currentAge(meta, now) < meta.lifetime) return 'fresh';
    return validators ? 'revalidate' : 'miss';
  }

  function varyMatches(meta, reqHeaders) {
    for (const [n, v] of Object.entries(meta.varyValues || {})) if ((reqHeaders[n] || '') !== v) return false;
    return true;
  }

  function conditionalHeaders(meta) {
    const c = {};
    if (meta.etag) c['if-none-match'] = meta.etag;
    if (meta.lastModified) c['if-modified-since'] = meta.lastModified;
    return c;
  }

  // A 304 arrived: merge its headers into the stored ones and restart the clock.
  function refreshed(meta, pairs304, now) {
    const fresh = headerMap(pairs304);
    const kept = meta.pairs.filter(([k]) => SKIP_ON_REFRESH.has(k.toLowerCase()) || !(k.toLowerCase() in fresh));
    const merged = kept.concat(pairs304.filter(([k]) => !SKIP_ON_REFRESH.has(k.toLowerCase())));
    const h = headerMap(merged);
    const cc = parseCC(h['cache-control']);
    const dateMs = h.date !== undefined && !isNaN(parseDate(h.date)) ? parseDate(h.date) : now;
    return Object.assign({}, meta, {
      pairs: merged, storedAt: now, dateMs, lifetime: lifetime(h, cc, dateMs),
      age: Math.max(0, parseInt(h.age, 10) || 0) * 1000, noCache: !!cc['no-cache'], immutable: !!cc.immutable,
      etag: h.etag || meta.etag, lastModified: h['last-modified'] || meta.lastModified,
    });
  }

  return { headerMap, parseCC, makeMeta, evaluate, varyMatches, conditionalHeaders, refreshed, currentAge };
});
