/*
 * Alloy JavaScript rewriter (stage 4).
 *
 * A fast pre-scan skips scripts that never mention a name we care about;
 * everything else is tokenized (strings, template literals, regexes and
 * comments are understood, so only real code is touched) and rewritten with
 * small local edits. If anything looks unsafe (unbalanced brackets, a
 * construct we can't tokenize) the original source is returned untouched.
 *
 * Works on "latin1 strings" (one char per byte) as well as normal strings:
 * every byte it does not edit comes out unchanged and only ASCII is inserted.
 *
 *   location            -> $alloy.location
 *   top                 -> $alloy.top                 (free identifier)
 *   X.location          -> $alloy.ref(X).location     (also X['location'])
 *   {location} = window -> {location} = $alloy.win(window)
 *   W.top               -> $alloy.ref(W).top          (when W looks like a window)
 *   X.postMessage(a,b)  -> $alloy.pm(X, a, b)
 *   eval(code)          -> eval($alloy.js(code))      (stays a direct eval)
 *
 * `$alloy` is provided by the client runtime.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.AlloyJs = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  const HOT = /location|top|postMessage|eval/;
  const REGEX_BEFORE = new Set(['return', 'typeof', 'instanceof', 'in', 'of', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await']);
  // keywords that cannot be the end of an operand
  const NOT_OPERAND = new Set(['return', 'typeof', 'instanceof', 'in', 'new', 'delete', 'void', 'throw', 'case', 'do', 'else', 'yield', 'await',
    'if', 'while', 'for', 'switch', 'with', 'catch', 'function', 'class', 'var', 'const', 'import', 'export', 'default', 'extends', 'try', 'finally']);
  const DECL_KW = new Set(['var', 'let', 'const', 'function', 'class']);
  const CTRL_KW = new Set(['if', 'while', 'for', 'switch', 'with', 'catch', 'return', 'typeof', 'void', 'delete', 'throw', 'in', 'of', 'instanceof', 'await', 'yield', 'case', 'new']);
  const WINDOWISH = new Set(['window', 'self', 'globalThis', 'parent', 'top', 'frames', 'opener']);
  const WINDOWISH_TAIL = new Set(['parent', 'opener', 'self', 'window', 'top', 'defaultView', 'contentWindow', 'frames', 'globalThis']);

  const P3 = new Set(['...', '===', '!==', '**=', '<<=', '>>=', '>>>', '&&=', '||=', '??=']);
  const P2 = new Set(['=>', '==', '!=', '<=', '>=', '&&', '||', '??', '?.', '++', '--', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '**', '<<', '>>']);
  const NUM_RE = /(?:0[xX][0-9a-fA-F_]+n?|0[bB][01_]+n?|0[oO][0-7_]+n?|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?\d[\d_]*)?n?)/y;

  const isDigit = (c) => c >= 48 && c <= 57;
  const isIdStart = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 36 || c === 95 || c >= 128;
  const isIdPart = (c) => isIdStart(c) || isDigit(c);

  // ---------- tokenizer ----------

  function tokenize(src) {
    const n = src.length;
    const toks = [];
    const match = [];
    const opens = [];  // indices of ( [ { tokens
    const tstack = []; // 'b' for { ... }, 't' for ${ ... } inside a template
    let prev = null;

    const add = (t, s, e, v, open) => {
      const tok = { t, s, e, v, open: !!open };
      toks.push(tok); match.push(-1); prev = tok;
      return toks.length - 1;
    };
    const regexAllowed = () => {
      if (!prev) return true;
      switch (prev.t) {
        case 'num': case 'str': case 're': return false;
        case 'tpl': return prev.open;
        case 'id': return REGEX_BEFORE.has(prev.v);
        default: return !(prev.v === ')' || prev.v === ']' || prev.v === '++' || prev.v === '--');
      }
    };
    // scan template text starting at j; returns [endIndex, openedSubstitution]
    const scanTemplate = (j) => {
      for (;;) {
        if (j >= n) return null;
        const c = src.charCodeAt(j);
        if (c === 92) { j += 2; continue; }
        if (c === 96) return [j + 1, false];
        if (c === 36 && src.charCodeAt(j + 1) === 123) return [j + 2, true];
        j++;
      }
    };

    let i = 0;
    while (i < n) {
      const c = src.charCodeAt(i);
      if (c === 32 || c === 9 || c === 10 || c === 13 || c === 11 || c === 12) { i++; continue; }

      if (c === 47) { // "/": comment, regex or division
        const d = src.charCodeAt(i + 1);
        if (d === 47) { while (i < n) { const x = src.charCodeAt(i); if (x === 10 || x === 13) break; i++; } continue; }
        if (d === 42) { const e = src.indexOf('*/', i + 2); if (e < 0) return null; i = e + 2; continue; }
        if (regexAllowed()) {
          let j = i + 1, inClass = false;
          for (;;) {
            if (j >= n) return null;
            const x = src.charCodeAt(j);
            if (x === 10 || x === 13) return null;
            if (x === 92) { j += 2; continue; }
            if (inClass) { if (x === 93) inClass = false; }
            else if (x === 91) inClass = true;
            else if (x === 47) { j++; break; }
            j++;
          }
          while (j < n && isIdPart(src.charCodeAt(j))) j++;
          add('re', i, j, '/'); i = j; continue;
        }
        if (d === 61) { add('p', i, i + 2, '/='); i += 2; } else { add('p', i, i + 1, '/'); i++; }
        continue;
      }

      if (isIdStart(c)) {
        let j = i + 1;
        while (j < n && isIdPart(src.charCodeAt(j))) j++;
        add('id', i, j, src.slice(i, j)); i = j; continue;
      }

      if (isDigit(c) || (c === 46 && isDigit(src.charCodeAt(i + 1)))) {
        NUM_RE.lastIndex = i;
        const m = NUM_RE.exec(src);
        if (!m) return null;
        add('num', i, i + m[0].length, m[0]); i += m[0].length; continue;
      }

      if (c === 34 || c === 39) {
        let j = i + 1;
        for (;;) {
          if (j >= n) return null;
          const x = src.charCodeAt(j);
          if (x === 92) { j += (src.charCodeAt(j + 1) === 13 && src.charCodeAt(j + 2) === 10) ? 3 : 2; continue; }
          if (x === c) break;
          if (x === 10 || x === 13) return null;
          j++;
        }
        add('str', i, j + 1, '"'); i = j + 1; continue;
      }

      if (c === 96 || (c === 125 && tstack.length && tstack[tstack.length - 1] === 't')) {
        if (c === 125) tstack.pop();
        const r = scanTemplate(i + 1);
        if (!r) return null;
        add('tpl', i, r[0], '`', r[1]);
        if (r[1]) tstack.push('t');
        i = r[0]; continue;
      }

      // punctuators
      let v = null;
      const s3 = src.substr(i, 3);
      if (src.substr(i, 4) === '>>>=') v = '>>>=';
      else if (P3.has(s3)) v = s3;
      else {
        const s2 = s3.slice(0, 2);
        if (P2.has(s2) && !(s2 === '?.' && isDigit(src.charCodeAt(i + 2)))) v = s2;
      }
      if (!v) v = src[i];
      const idx = add('p', i, i + v.length, v);
      if (v === '(' || v === '[' || v === '{') { opens.push(idx); if (v === '{') tstack.push('b'); }
      else if (v === ')' || v === ']' || v === '}') {
        if (v === '}') tstack.pop();
        const o = opens.pop();
        if (o === undefined) return null;
        const ov = toks[o].v;
        if ((v === ')' && ov !== '(') || (v === ']' && ov !== '[') || (v === '}' && ov !== '{')) return null;
        match[o] = idx; match[idx] = o;
      }
      i += v.length;
    }
    if (opens.length || tstack.length) return null;
    return { toks, match };
  }

  // ---------- rewriting ----------

  // opts.worker: the code runs in a worker, where there is no window and no cross-frame messaging.
  function rewrite(src, opts) {
    const inWorker = !!(opts && opts.worker);
    if (typeof src !== 'string' || src.length < 3 || !HOT.test(src) || src.indexOf('$alloy.') >= 0) return src;
    let tk;
    try { tk = tokenize(src); } catch (e) { return src; }
    if (!tk) return src;
    const { toks, match } = tk;
    const edits = []; // [pos, deleteLength, text, kind(0 = insert, 1 = replace)]
    const ins = (pos, text) => edits.push([pos, 0, text, 0]);
    const rep = (s, e, text) => edits.push([s, e - s, text, 1]);

    const isP = (t, v) => !!t && t.t === 'p' && t.v === v;
    const isMemberDot = (t) => !!t && t.t === 'p' && (t.v === '.' || t.v === '?.');
    const endsOperand = (t) => {
      if (!t) return false;
      if (t.t === 'id') return !NOT_OPERAND.has(t.v);
      if (t.t === 'str' || t.t === 'num' || t.t === 're') return true;
      if (t.t === 'tpl') return !t.open;
      return t.v === ')' || t.v === ']';
    };

    // index of the first token of the member/call chain that ends at token `end`
    // is toks[i] the ")" closing "if (...)", "for (...)" and the like? Nothing before it
    // belongs to the expression that follows.
    function isHeaderClose(i) {
      if (!isP(toks[i], ')')) return false;
      const kw = toks[match[i] - 1];
      return !!kw && kw.t === 'id' && /^(?:if|while|for|with|await)$/.test(kw.v) && !isMemberDot(toks[match[i] - 2]) &&
        (kw.v !== 'await' || (toks[match[i] - 2] || {}).v === 'for');
    }
    function operandStart(end) {
      let j = end;
      for (let guard = 0; guard < 10000; guard++) {
        const t = toks[j];
        if (!t) return -1;
        if (t.t === 'p' && (t.v === ')' || t.v === ']')) {
          const o = match[j];
          if (o < 0) return -1;
          if (endsOperand(toks[o - 1]) && !isHeaderClose(o - 1)) { j = o - 1; continue; }
          return o;
        }
        if (t.t === 'id' || t.t === 'str' || t.t === 'num' || t.t === 're') {
          if (t.t === 'id' && NOT_OPERAND.has(t.v)) return -1;
          let before = toks[j - 1];
          if (isP(before, '#')) { // private name: "this.#top" is one member access
            j--; before = toks[j - 1];
            if (!isMemberDot(before)) return j;
          }
          if (isMemberDot(before)) { j -= 2; continue; }
          if (before && before.t === 'id' && before.v === 'new') return j - 1;
          return j;
        }
        return -1;
      }
      return -1;
    }

    function enclosingOpener(j) {
      let k = j - 1;
      while (k >= 0) {
        const t = toks[k];
        if (t.t === 'p') {
          const v = t.v;
          if (v === ')' || v === ']' || v === '}') { const m = match[k]; if (m < 0) return -1; k = m - 1; continue; }
          if (v === '(' || v === '[' || v === '{') return k;
        }
        k--;
      }
      return -1;
    }

    function precededByImport(open) {
      for (let j = open - 1, steps = 0; j >= 0 && steps < 8; j--, steps++) {
        const t = toks[j];
        if (t.t === 'id' && t.v === 'import') return true;
        if (t.t === 'p' && (t.v === ';' || t.v === '}')) return false;
      }
      return false;
    }

    function isDeclaration(i) {
      const prev = toks[i - 1], next = toks[i + 1];
      if (prev && prev.t === 'id' && DECL_KW.has(prev.v)) return true;
      if (isP(prev, '(') && toks[i - 2] && toks[i - 2].v === 'catch') return true;
      if (isP(next, '=>')) return true;
      // "{ location: x }" names a property; x is what gets declared, not location
      if (isP(next, ':') && (isP(prev, '{') || isP(prev, ','))) {
        const o = enclosingOpener(i);
        if (o >= 0 && toks[o].v === '{') return false;
      }
      let j = i;
      for (let depth = 0; depth < 8; depth++) {
        const o = enclosingOpener(j);
        if (o < 0) return false;
        const op = toks[o].v;
        const before = toks[o - 1];
        if (op === '(') {
          const after = toks[match[o] + 1];
          if (isP(after, '=>')) return true;
          if (isP(after, '{') && before && before.t === 'id' && !CTRL_KW.has(before.v)) return true;
          return false;
        }
        if (op === '{' || op === '[') {
          if (before && before.t === 'id' && DECL_KW.has(before.v)) return true;
          if (op === '{' && precededByImport(o)) return true;
          if (before && before.t === 'p' && (before.v === '(' || before.v === ',' || before.v === ':')) { j = o; continue; }
          return false;
        }
        return false;
      }
      return false;
    }

    const declared = new Map();
    function isDeclared(name) {
      if (declared.has(name)) return declared.get(name);
      let r = false;
      for (let i = 0; i < toks.length && !r; i++) {
        const t = toks[i];
        if (t.t === 'id' && t.v === name && !isMemberDot(toks[i - 1]) && isDeclaration(i)) r = true;
      }
      declared.set(name, r);
      return r;
    }

    function isClassBody(o) {
      for (let j = o - 1, steps = 0; j >= 0 && steps < 14; j--, steps++) {
        const t = toks[j];
        if (t.t === 'id' && t.v === 'class') return true;
        if (t.t === 'p' && (t.v === ';' || t.v === '{' || t.v === '}')) return false;
      }
      return false;
    }

    function braceIsObject(o) {
      const b = toks[o - 1];
      if (!b) return false;
      if (b.t === 'p') return !(b.v === ')' || b.v === ';' || b.v === '}' || b.v === '{' || b.v === '=>');
      if (b.t === 'id') return !(b.v === 'else' || b.v === 'do' || b.v === 'try' || b.v === 'finally');
      return true;
    }

    // should the bare identifier at i be replaced by $alloy.<name>?
    function isFreeRef(i, name) {
      const prev = toks[i - 1], next = toks[i + 1];
      if (isMemberDot(prev) || isP(prev, '#')) return false;
      if (isP(next, '(')) return false;
      if (prev && prev.t === 'id' && (prev.v === 'static' || prev.v === 'get' || prev.v === 'set' || prev.v === 'async')) return false;
      if (isDeclared(name)) return false;
      const eo = enclosingOpener(i);
      if (eo >= 0 && toks[eo].v === '{' && isClassBody(eo)) return false; // class field / member name
      const afterBlockStart = !prev || (prev.t === 'p' && (prev.v === '{' || prev.v === ',' || prev.v === ';' || prev.v === '}'));
      if (isP(next, ':') && afterBlockStart) return false; // object key or label
      if (prev && prev.t === 'p' && (prev.v === '{' || prev.v === ',') && next && next.t === 'p' && (next.v === '}' || next.v === ',')) {
        const o = enclosingOpener(i);
        if (o >= 0 && toks[o].v === '{' && braceIsObject(o)) return false; // shorthand property
      }
      return true;
    }

    function addRef(dot) {
      const start = operandStart(dot - 1);
      if (start < 0 || toks[start].v === 'super') return -1;
      ins(toks[start].s, '$alloy.ref(');
      ins(toks[dot].s, ')');
      return start;
    }

    // "a.b.top" next to ===, !==, == or != : possibly a window comparison. Only plain dotted
    // names qualify, so the inserted call cannot land in the wrong place. ref() hands any
    // non-window back unchanged, so rect.top and friends keep their meaning.
    function isComparedTop(i) {
      let k = i - 2;
      if (!toks[k] || toks[k].t !== 'id') return false;
      while (isMemberDot(toks[k - 1]) && toks[k - 2] && toks[k - 2].t === 'id') k -= 2;
      const before = toks[k - 1], after = toks[i + 1];
      if (NOT_OPERAND.has(toks[k].v) || isMemberDot(before) || isP(before, '#')) return false;
      if (before && before.t === 'id' && before.v === 'new') return false;
      return [before, after].some((t) => !!t && t.t === 'p' && /^[!=]==?$/.test(t.v));
    }

    function isMethodDefinition(i) { // name(...) {  -> a definition, not a call
      const p = i + 1;
      return isP(toks[p], '(') && match[p] >= 0 && isP(toks[match[p] + 1], '{');
    }

    // const { location } = window  ->  const { location } = $alloy.win(window)
    for (let o = 0; o < toks.length; o++) {
      if (!isP(toks[o], '{')) continue;
      const c = match[o];
      if (!isP(toks[c + 1], '=')) continue;
      let wanted = false, rest = false;
      for (let k = o + 1; k < c; k++) {
        const t = toks[k];
        if (isP(t, '...')) rest = true;
        else if (t.t === 'id' && (t.v === 'location' || t.v === 'top') && (k === o + 1 || isP(toks[k - 1], ','))) wanted = true;
        if (t.t === 'p' && (t.v === '{' || t.v === '[' || t.v === '(')) k = match[k];
      }
      if (!wanted || rest) continue;
      let end = c + 2;
      if (!toks[end] || toks[end].t !== 'id') continue;
      while (isMemberDot(toks[end + 1]) && toks[end + 2] && toks[end + 2].t === 'id') end += 2;
      const tail = toks[end].v, after = toks[end + 1];
      if (tail !== 'document' && !WINDOWISH_TAIL.has(tail)) continue;
      if (after && (after.t === 'tpl' || isP(after, '(') || isP(after, '['))) continue;
      ins(toks[c + 2].s, '$alloy.win(');
      ins(toks[end].e, ')');
    }

    // words that look like an operand but may be followed by an array, not a property access
    const NOT_OBJECT = new Set(['of', 'get', 'set', 'static', 'async', 'let']);
    // window['location']  ->  $alloy.ref(window)['location']
    function computedAccess(i, name) {
      if (!isP(toks[i - 1], '[') || !isP(toks[i + 1], ']')) return;
      const dot = isP(toks[i - 2], '?.') ? i - 2 : i - 1;
      const obj = toks[dot - 1];
      if (!endsOperand(obj) || (obj.t === 'id' && NOT_OBJECT.has(obj.v))) return;
      if (isP(obj, ')')) { const b = toks[match[dot - 1] - 1]; if (b && b.t === 'id' && CTRL_KW.has(b.v)) return; }
      const eo = enclosingOpener(i - 1);
      if (eo >= 0 && toks[eo].v === '{' && isClassBody(eo)) return;
      const start = operandStart(dot - 1);
      if (start < 0 || toks[start].v === 'super') return;
      if (name === 'top') {
        const tail = src.slice(toks[start].s, toks[dot - 1].e).replace(/\s+/g, '').split('.').pop();
        if (!WINDOWISH_TAIL.has(tail)) return;
      }
      addRef(dot);
    }

    for (let i = 0; i < toks.length; i++) {
      const t = toks[i];
      if (t.t === 'str') {
        const name = src.slice(t.s + 1, t.e - 1);
        if (name === 'location' || name === 'top') computedAccess(i, name);
        continue;
      }
      if (t.t !== 'id') continue;
      const v = t.v;
      if (v !== 'location' && v !== 'top' && v !== 'postMessage' && v !== 'eval') continue;
      const prev = toks[i - 1], next = toks[i + 1];
      const member = isMemberDot(prev);

      if (v === 'location') {
        if (member) addRef(i - 1);
        else if (isFreeRef(i, 'location')) rep(t.s, t.e, '$alloy.location');
      } else if (v === 'top') {
        if (member) {
          const start = operandStart(i - 2);
          if (start >= 0 && toks[start].v !== 'super') {
            const chain = src.slice(toks[start].s, toks[i - 1].s).replace(/\s+/g, '');
            const tail = chain.split('.').pop().replace(/\[.*$/, '');
            if (WINDOWISH.has(chain) || WINDOWISH_TAIL.has(tail) || isComparedTop(i)) addRef(i - 1);
          }
        } else if (isFreeRef(i, 'top')) rep(t.s, t.e, '$alloy.top');
      } else if (v === 'postMessage') {
        if (inWorker || !isP(next, '(')) continue;
        if (member) {
          if (prev.v !== '.') continue;
          const start = operandStart(i - 2);
          if (start < 0 || toks[start].v === 'super') continue;
          ins(toks[start].s, '$alloy.pm(');
          rep(prev.s, next.e, isP(toks[i + 2], ')') ? '' : ', ');
        } else {
          const okPrev = !prev || (prev.t === 'p' && prev.v !== '.' && prev.v !== '#') || (prev.t === 'id' && REGEX_BEFORE.has(prev.v));
          if (!okPrev || isMethodDefinition(i) || isDeclared('postMessage')) continue;
          rep(t.s, next.e, isP(toks[i + 2], ')') ? '$alloy.pm(window' : '$alloy.pm(window, ');
        }
      } else { // eval
        if (!isP(next, '(') || isP(prev, '#') || isMethodDefinition(i)) continue;
        if (prev && prev.t === 'id' && (prev.v === 'function' || prev.v === 'get' || prev.v === 'set' || prev.v === 'static' || prev.v === 'async')) continue;
        const open = i + 1, close = match[open];
        let k = open + 1;
        if (k >= close || isP(toks[k], '...')) continue;
        while (k < close) {
          const tk2 = toks[k];
          if (tk2.t === 'p' && (tk2.v === '(' || tk2.v === '[' || tk2.v === '{')) { k = match[k] + 1; continue; }
          if (isP(tk2, ',')) break;
          k++;
        }
        ins(toks[open + 1].s, '$alloy.js(');
        ins(toks[k].s, ')');
      }
    }

    if (!edits.length) return src;
    edits.sort((a, b) => a[0] - b[0] || a[3] - b[3]);
    const out = [];
    let last = 0;
    for (const [pos, del, text] of edits) {
      if (pos < last) return src; // overlapping edits: refuse rather than corrupt
      out.push(src.slice(last, pos), text);
      last = pos + del;
    }
    out.push(src.slice(last));
    return out.join('');
  }

  return { rewrite, tokenize };
});
