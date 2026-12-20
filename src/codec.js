/*
 * Alloy URL codec.
 *
 * A proxied URL keeps the real path/query/fragment as written; only the
 * origin is folded into one path segment:
 *
 *   https://example.com:8080/a/b?x=1#top
 *   -> /alloy/~/https:example.com:8080/a/b?x=1#top
 *
 * Because the real path stays intact, relative URLs, "..", GET forms and
 * fragments resolve correctly in the browser with no rewriting.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AlloyCodec = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  function encode(url, base) {
    const u = new URL(url);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') {
      throw new Error('Alloy: only http(s) URLs can be proxied');
    }
    return base + '~/' + u.protocol.slice(0, -1) + ':' + u.host + u.pathname + u.search + u.hash;
  }

  // `path` is pathname + search (+ hash). Returns the real URL or null.
  function decode(path, base) {
    const prefix = base + '~/';
    if (typeof path !== 'string' || !path.startsWith(prefix)) return null;
    const m = /^(https?):([^/?#]+)([\s\S]*)$/.exec(path.slice(prefix.length));
    if (!m) return null;
    let tail = m[3];
    if (tail === '' || tail[0] !== '/') tail = '/' + tail;
    try { return new URL(m[1] + '://' + m[2] + tail).href; } catch { return null; }
  }

  return { encode, decode };
});
