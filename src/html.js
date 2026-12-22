/*
 * Alloy streaming HTML rewriter (stage 2).
 *
 * Works on "latin1 strings" (one char per byte) so every byte it does not
 * touch comes out exactly as it went in, whatever the page's encoding.
 * Only navigation targets are rewritten; subresources are caught by the
 * service worker, so they never need rewriting.
 *
 *   a/area[href]  form[action]  button/input[formaction]  iframe/frame[src]
 *   base[href]    meta[http-equiv=refresh][content]
 *   target="_top"/"_parent" -> "_self"   (so links stay inside the proxy frame)
 *
 * Only absolute (http://, https://) and protocol-relative (//) URLs change;
 * relative URLs already resolve inside the proxy by themselves.
 *
 * With ctx.inject set, that markup is inserted once: right after the doctype,
 * or before the first start tag / first visible text if there is none.
 *
 * With ctx.js set (a string -> string JavaScript rewriter), inline <script>
 * bodies, on* event-handler attributes and javascript: URLs are rewritten too,
 * and integrity="" on script/link is disabled (the bytes no longer match).
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AlloyHtml = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  const RAW = new Set(['script', 'style', 'textarea', 'title', 'xmp', 'iframe', 'noembed', 'noframes']);
  const NAV = {
    a: ['href'], area: ['href'], form: ['action'], iframe: ['src'], frame: ['src'],
    base: ['href'], button: ['formaction'], input: ['formaction'],
  };
  const TARGETED = new Set(['a', 'area', 'form', 'base']);
  const MAX_TAG = 256 * 1024;

  const isWs = (c) => c === ' ' || c === '\n' || c === '\t' || c === '\r' || c === '\f';
  const isAlpha = (c) => (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z');

  function latin1ToText(s) {
    if (!/[\x80-\xff]/.test(s)) return s;
    const b = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) b[i] = s.charCodeAt(i) & 255;
    return new TextDecoder('utf-8').decode(b);
  }

  const NAMED = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };
  function decodeEntities(s) {
    return s.replace(/&(?:#x([0-9a-f]+);?|#(\d+);?|(amp|lt|gt|quot|apos|nbsp);)/gi, (m, hex, dec, name) => {
      if (name) return NAMED[name.toLowerCase()];
      const cp = hex ? parseInt(hex, 16) : parseInt(dec, 10);
      return cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : m;
    });
  }
  const escapeAttr = (s) => s.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

  // attribute text -> plain code text (only the entities that matter for code)
  const decodeBasic = (v) => v.replace(/&(?:#(\d+);?|#x([0-9a-f]+);?|(amp|lt|gt|quot|apos);)/gi, (m, dec, hex, name) => {
    if (name) return NAMED[name.toLowerCase()] || m;
    const cp = hex ? parseInt(hex, 16) : parseInt(dec, 10);
    return cp > 0 && cp < 128 ? String.fromCharCode(cp) : m;
  });
  const escapeCode = (v) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;');

  function isJsType(attrs) {
    const t = attrs.find((a) => a.aname === 'type');
    if (!t || t.value === undefined) return true;
    const v = t.value.trim().toLowerCase();
    return v === '' || v === 'module' || /^(?:text|application)\/(?:x-)?(?:java|ecma)script$/.test(v);
  }

  // Raw attribute text -> proxied URL text, or null when it should stay as is.
  function mapUrl(raw, ctx) {
    const v = decodeEntities(latin1ToText(raw)).trim();
    if (!/^(?:https?:)?\/\//i.test(v)) return null;
    try { return ctx.rewrite(new URL(v, ctx.pageUrl).href); } catch { return null; }
  }

  // Parse one start tag beginning at s[i] === '<'. Returns null if incomplete.
  function scanTag(s, i) {
    const len = s.length;
    let p = i + 1;
    const ns = p;
    while (p < len && !isWs(s[p]) && s[p] !== '/' && s[p] !== '>') p++;
    if (p >= len) return null;
    const name = s.slice(ns, p).toLowerCase();
    const attrs = [];
    for (;;) {
      while (p < len && (isWs(s[p]) || s[p] === '/')) p++;
      if (p >= len) return null;
      if (s[p] === '>') return { end: p + 1, name, attrs };
      const as = p;
      while (p < len && !isWs(s[p]) && s[p] !== '=' && s[p] !== '/' && s[p] !== '>') p++;
      if (p === as) p++; // a name that starts with "="
      const aname = s.slice(as, p).toLowerCase();
      let q = p;
      while (q < len && isWs(s[q])) q++;
      if (q >= len) return null;
      if (s[q] !== '=') { attrs.push({ aname, as }); p = q; continue; }
      q++;
      while (q < len && isWs(s[q])) q++;
      if (q >= len) return null;
      const ch = s[q];
      if (ch === '"' || ch === "'") {
        const close = s.indexOf(ch, q + 1);
        if (close < 0) return null;
        attrs.push({ aname, as, value: s.slice(q + 1, close), qs: q, qe: close + 1 });
        p = close + 1;
      } else {
        let r = q;
        while (r < len && !isWs(s[r]) && s[r] !== '>') r++;
        if (r >= len) return null;
        attrs.push({ aname, as, value: s.slice(q, r), qs: q, qe: r });
        p = r;
      }
    }
  }

  function rewriteTag(tag, info, ctx, off) {
    const { name, attrs } = info;
    const nav = NAV[name];
    const edits = [];

    for (const a of attrs) {
      if (ctx.js && (name === 'script' || name === 'link') && a.aname === 'integrity') {
        edits.push([a.as, a.as + 9, 'data-alloy-integrity']);
        continue;
      }
      if (a.value === undefined) continue;
      if (ctx.js && a.aname.length > 2 && a.aname.charCodeAt(0) === 111 && a.aname.charCodeAt(1) === 110) { // on*
        const code = decodeBasic(a.value);
        const r = ctx.js(code);
        if (r !== code) edits.push([a.qs, a.qe, '"' + escapeCode(r) + '"']);
        continue;
      }
      if (ctx.js && nav && nav.includes(a.aname)) {
        const jm = /^(\s*javascript:)([\s\S]*)$/i.exec(decodeBasic(a.value));
        if (jm) {
          const r = ctx.js(jm[2]);
          if (r !== jm[2]) edits.push([a.qs, a.qe, '"' + escapeCode(jm[1] + r) + '"']);
          continue;
        }
      }
      if (nav && nav.includes(a.aname)) {
        const out = mapUrl(a.value, ctx);
        if (out !== null) edits.push([a.qs, a.qe, '"' + escapeAttr(out) + '"']);
      } else if (a.aname === 'target' && TARGETED.has(name) && /^_(?:top|parent)$/i.test(a.value.trim())) {
        edits.push([a.qs, a.qe, '"_self"']);
      }
    }

    if (name === 'meta') {
      const eq = attrs.find((a) => a.aname === 'http-equiv');
      const content = attrs.find((a) => a.aname === 'content' && a.value !== undefined);
      if (eq && eq.value && eq.value.trim().toLowerCase() === 'refresh' && content) {
        const t = decodeEntities(latin1ToText(content.value));
        const m = /^(\s*[\d.]*\s*[;,]?\s*(?:url\s*=\s*)?['"]?)([^'"]*?)(['"]?\s*)$/i.exec(t);
        const mapped = m && mapUrl(m[2], ctx);
        if (mapped) edits.push([content.qs, content.qe, '"' + escapeAttr(m[1] + mapped + m[3]) + '"']);
      }
    }

    if (!edits.length) return tag;
    edits.sort((x, y) => y[0] - x[0]);
    let out = tag;
    for (const [s, e, text] of edits) out = out.slice(0, s - off) + text + out.slice(e - off);
    return out;
  }

  /**
   * create({ pageUrl, rewrite(absUrl) -> proxiedUrl })
   *   .push(latin1String) -> latin1String (may be shorter: tail is held back)
   *   .end() -> remaining latin1String
   */
  function create(ctx) {
    let buf = '';
    let needInject = !!ctx.inject;
    let mode = 'text'; // 'text' | 'comment' | 'raw'
    let rawName = '';
    let rawJs = false; // inside an inline <script> whose body we rewrite

    function run(final) {
      const out = [];
      let i = 0;
      for (;;) {
        if (mode === 'comment') {
          const e = buf.indexOf('-->', i);
          if (e < 0) {
            const upto = Math.max(i, buf.length - (final ? 0 : 2));
            out.push(buf.slice(i, upto)); i = upto; break;
          }
          out.push(buf.slice(i, e + 3)); i = e + 3; mode = 'text';
          continue;
        }

        if (mode === 'raw') {
          const re = new RegExp('</' + rawName + '(?=[\\s/>])', 'ig');
          re.lastIndex = i;
          const m = re.exec(buf);
          if (rawJs) { // hold the whole body until it is complete, then rewrite it in one go
            if (!m) { if (final) { out.push(ctx.js(buf.slice(i))); i = buf.length; } break; }
            out.push(ctx.js(buf.slice(i, m.index))); i = m.index; mode = 'text';
            continue;
          }
          if (!m) {
            const upto = Math.max(i, buf.length - (final ? 0 : rawName.length + 3));
            out.push(buf.slice(i, upto)); i = upto; break;
          }
          out.push(buf.slice(i, m.index)); i = m.index; mode = 'text';
          continue;
        }

        // text
        const lt = buf.indexOf('<', i);
        let text = buf.slice(i, lt < 0 ? buf.length : lt);
        if (needInject) {
          // inject at the first visible character, independent of chunk boundaries
          const at = text.search(/[^\s\xef\xbb\xbf]/);
          if (at >= 0) { out.push(text.slice(0, at), ctx.inject); text = text.slice(at); needInject = false; }
        }
        if (lt < 0) { out.push(text); i = buf.length; break; }
        out.push(text); i = lt;
        const rest = buf.length - lt;

        // Hold back anything we can't classify yet (or flush it raw at the end).
        const wait = () => {
          if (final) { out.push(buf.slice(lt)); i = buf.length; return 'stop'; }
          if (rest > MAX_TAG) { out.push('<'); i = lt + 1; return 'go'; }
          return 'stop';
        };

        if (rest < 2) { if (wait() === 'stop') break; continue; }
        const c1 = buf[lt + 1];

        if (c1 === '!' && buf.startsWith('<!--', lt)) {
          out.push('<!'); i = lt + 2; mode = 'comment';
          continue;
        }
        if (c1 === '!' && !final && rest < 4 && '<!--'.startsWith(buf.slice(lt))) break;

        if (c1 === '!' || c1 === '?' || c1 === '/') {
          const gt = buf.indexOf('>', lt);
          if (gt < 0) { if (wait() === 'stop') break; continue; }
          const tok = buf.slice(lt, gt + 1);
          out.push(tok); i = gt + 1;
          if (needInject && /^<!doctype/i.test(tok)) { out.push(ctx.inject); needInject = false; }
          continue;
        }

        if (isAlpha(c1)) {
          const info = scanTag(buf, lt);
          if (!info) { if (wait() === 'stop') break; continue; }
          if (needInject) { out.push(ctx.inject); needInject = false; }
          out.push(rewriteTag(buf.slice(lt, info.end), info, ctx, lt));
          i = info.end;
          if (RAW.has(info.name)) { mode = 'raw'; rawName = info.name; rawJs = !!ctx.js && info.name === 'script' && isJsType(info.attrs); }
          continue;
        }

        out.push('<'); i = lt + 1; // a literal "<"
      }
      buf = final ? '' : buf.slice(i);
      return out.join('');
    }

    return {
      push(chunk) { buf += chunk; return run(false); },
      end() { return run(true); },
    };
  }

  return { create };
});
