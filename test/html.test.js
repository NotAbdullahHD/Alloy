const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../src/codec');
const H = require('../src/html');

const B = '/alloy/~/';
const PAGE = 'https://site.test/dir/page.html';
const ctx = { pageUrl: PAGE, rewrite: (abs) => C.encode(abs, '/alloy/') };

function rw(html, chunks) {
  const r = H.create(ctx);
  if (!chunks) return r.push(html) + r.end();
  let out = '';
  for (const c of chunks) out += r.push(c);
  return out + r.end();
}

test('absolute navigation targets are proxied', () => {
  assert.equal(rw('<a href="https://other.test/x?y=1#z">go</a>'), `<a href="${B}https:other.test/x?y=1#z">go</a>`);
  assert.equal(rw('<form action="http://f.test/s" method="get">'), `<form action="${B}http:f.test/s" method="get">`);
  assert.equal(rw('<iframe src="https://e.test/"></iframe>'), `<iframe src="${B}https:e.test/"></iframe>`);
  assert.equal(rw('<base href="https://cdn.test/base/">'), `<base href="${B}https:cdn.test/base/">`);
  assert.equal(rw('<area href="https://a.test/">'), `<area href="${B}https:a.test/">`);
  assert.equal(rw('<button formaction="https://a.test/p">'), `<button formaction="${B}https:a.test/p">`);
});

test('protocol-relative URLs take the page scheme', () => {
  assert.equal(rw('<a href="//o.test/p">'), `<a href="${B}https:o.test/p">`);
});

test('rewriting works when the tag is not at the start of the input', () => {
  assert.equal(rw('<p>hello</p>\n<a href="https://o.test/">x</a>'), `<p>hello</p>\n<a href="${B}https:o.test/">x</a>`);
});

test('relative, hash, mailto, javascript and data URLs are untouched', () => {
  for (const v of ['next.html', '../up', '/root', '#top', 'mailto:a@b.c', 'javascript:void(0)', 'data:text/plain,hi', '?q=1', '']) {
    const html = `<a href="${v}">x</a>`;
    assert.equal(rw(html), html, v);
  }
});

test('quoting styles and case', () => {
  assert.equal(rw("<a href='https://o.test/'>"), `<a href="${B}https:o.test/">`);
  assert.equal(rw('<a href=https://o.test/ id=x>'), `<a href="${B}https:o.test/" id=x>`);
  assert.equal(rw('<A HREF="https://o.test/">'), `<A HREF="${B}https:o.test/">`);
  assert.equal(rw('<a\n  class="c"\n  href = "https://o.test/"\n>'), `<a\n  class="c"\n  href = "${B}https:o.test/"\n>`);
});

test('entities in URLs are decoded then re-escaped', () => {
  assert.equal(rw('<a href="https://o.test/?a=1&amp;b=2">'), `<a href="${B}https:o.test/?a=1&amp;b=2">`);
});

test('target _top/_parent become _self', () => {
  assert.equal(rw('<a href="x" target="_top">'), '<a href="x" target="_self">');
  assert.equal(rw("<form target='_PARENT'>"), '<form target="_self">');
  assert.equal(rw('<a target="_blank" href="x">'), '<a target="_blank" href="x">');
});

test('meta refresh', () => {
  assert.equal(rw('<meta http-equiv="refresh" content="0; url=https://o.test/n">'), `<meta http-equiv="refresh" content="0; url=${B}https:o.test/n">`);
  assert.equal(rw('<meta http-equiv="refresh" content="5;url=next">'), '<meta http-equiv="refresh" content="5;url=next">');
});

test('raw-text elements and comments are left alone', () => {
  const html = `<script>var a = '<a href="https://x.test/">';</script><style>a[href="https://x.test"]{}</style>` +
    `<!-- <a href="https://x.test/"> --><textarea><a href="https://x.test/"></textarea><title><a href="https://x.test/"></title>`;
  assert.equal(rw(html), html);
});

test('">" inside a quoted attribute does not end the tag', () => {
  assert.equal(rw('<a title="a>b" href="https://o.test/">'), `<a title="a>b" href="${B}https:o.test/">`);
});

test('untouched documents come out byte-for-byte', () => {
  const html = '<!doctype html><html><head><title>t</title></head><body><p>caf\xc3\xa9 <b>x</b> < 5 <3 <?php ?><![CDATA[ x ]]></p></body></html>';
  assert.equal(rw(html), html);
});

test('non-ASCII bytes in URLs are read as UTF-8', () => {
  const out = rw('<a href="https://o.test/caf\xc3\xa9">');
  assert.equal(out, `<a href="${B}https:o.test/caf%C3%A9">`);
});

test('incomplete tags at end of input are flushed unchanged', () => {
  assert.equal(rw('hi <a href="https://o.test/'), 'hi <a href="https://o.test/');
  assert.equal(rw('x <!-- never closed'), 'x <!-- never closed');
});

const DOC = '<!doctype html><html><head><meta http-equiv="refresh" content="1;url=https://o.test/r"><base href="https://b.test/">' +
  '<script>if (a < b) { x = "</scr" + "ipt>"; }</script><style>p{}</style></head><body>' +
  '<!-- c --><!---><a href="https://o.test/1" target=_top>1</a> text < & <a\nhref=\'//o.test/2?a=1&amp;b=2\'>2</a>' +
  '<textarea></TEXTAREA ><form action="http://f.test/" target="_parent"><input formaction="https://g.test/"></form>' +
  '<iframe src="https://e.test/">in</iframe><title>x</title></body></html>';

test('chunked output equals whole-document output at every split point', () => {
  const whole = rw(DOC);
  assert.notEqual(whole, DOC);
  for (let i = 0; i <= DOC.length; i++) {
    assert.equal(rw(DOC, [DOC.slice(0, i), DOC.slice(i)]), whole, 'split at ' + i);
  }
});

test('one-char-at-a-time and random chunking give the same output', () => {
  const whole = rw(DOC);
  assert.equal(rw(DOC, DOC.split('')), whole);
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
  for (let n = 0; n < 200; n++) {
    const chunks = []; let p = 0;
    while (p < DOC.length) { const l = 1 + Math.floor(rnd() * 12); chunks.push(DOC.slice(p, p + l)); p += l; }
    assert.equal(rw(DOC, chunks), whole);
  }
});

// ---- runtime injection ----
const INJ = '<script src="/alloy/runtime.js"></script>';
function rwi(html, chunks) {
  const r = H.create({ ...ctx, inject: INJ });
  let out = '';
  for (const c of chunks || [html]) out += r.push(c);
  return out + r.end();
}

test('injects right after the doctype', () => {
  assert.equal(rwi('<!DOCTYPE html><html><head></head></html>'), '<!DOCTYPE html>' + INJ + '<html><head></head></html>');
  assert.equal(rwi('<!-- c --><!doctype html>\n<html>'), '<!-- c --><!doctype html>' + INJ + '\n<html>');
});

test('injects before the first tag or text when there is no doctype', () => {
  assert.equal(rwi('<html><body>x</body></html>'), INJ + '<html><body>x</body></html>');
  assert.equal(rwi('  \n<p>hi</p>'), '  \n' + INJ + '<p>hi</p>');
  assert.equal(rwi('plain text'), INJ + 'plain text');
  assert.equal(rwi('\xef\xbb\xbf<!doctype html><p>'), '\xef\xbb\xbf<!doctype html>' + INJ + '<p>');
});

test('injects only once and not into empty documents', () => {
  const out = rwi('<!doctype html><p>a</p><p>b</p>');
  assert.equal(out.split(INJ).length, 2);
  assert.equal(rwi('   '), '   ');
  assert.equal(rwi('<!-- only a comment -->'), '<!-- only a comment -->');
});

test('injection does not depend on chunking', () => {
  for (const doc of [DOC, DOC.replace('<!doctype html>', ''), '  \n x <b>y</b>']) {
    const whole = rwi(doc);
    assert.ok(whole.includes(INJ));
    for (let i = 0; i <= doc.length; i++) assert.equal(rwi(doc, [doc.slice(0, i), doc.slice(i)]), whole, 'split ' + i);
    assert.equal(rwi(doc, doc.split('')), whole);
  }
});

// ---- JavaScript rewriting hooks ----
const JS = (s) => s.replace(/location/g, 'LOC');
function rwj(html, chunks) {
  const r = H.create({ ...ctx, js: JS, inject: INJ });
  let out = '';
  for (const c of chunks || [html]) out += r.push(c);
  return out + r.end();
}

test('inline scripts are rewritten, other script types are not', () => {
  assert.equal(rwj('<script>a = location</script>'), INJ + '<script>a = LOC</script>');
  assert.equal(rwj('<script type="module">a = location</script>'), INJ + '<script type="module">a = LOC</script>');
  assert.equal(rwj('<script type="text/javascript">location</script>'), INJ + '<script type="text/javascript">LOC</script>');
  assert.equal(rwj('<script type="application/json">{"location":1}</script>'), INJ + '<script type="application/json">{"location":1}</script>');
  assert.equal(rwj('<script type="importmap">{"location":1}</script>'), INJ + '<script type="importmap">{"location":1}</script>');
  assert.equal(rwj('<script src="/a.js"></script>'), INJ + '<script src="/a.js"></script>');
  assert.equal(rwj('<style>location{}</style>'), INJ + '<style>location{}</style>');
});

test('scripts split across chunks are rewritten whole', () => {
  const out = rwj('<script>var l = lo', ['<script>var l = lo', 'cation; </scr', 'ipt><p>x</p>']);
  assert.equal(out, INJ + '<script>var l = LOC; </script><p>x</p>');
  assert.equal(rwj('<script>location'), INJ + '<script>LOC'); // unterminated: still rewritten at the end
});

test('on* handlers and javascript: URLs', () => {
  assert.equal(rwj('<button onclick="go(location)">'), INJ + '<button onclick="go(LOC)">');
  assert.equal(rwj('<a onClick=\'x("location")\'>'), INJ + '<a onClick="x(&quot;LOC&quot;)">');
  assert.equal(rwj('<a href="javascript:location.href=1&amp;2">'), INJ + '<a href="javascript:LOC.href=1&amp;2">');
  const same = '<button onclick="nothing()" class="location">';
  assert.equal(rwj(same), INJ + same); // unchanged handlers keep their bytes
});

test('integrity is neutralised so rewritten scripts still load', () => {
  assert.equal(rwj('<script src="a.js" integrity="sha384-x" crossorigin></script>'), INJ + '<script src="a.js" data-alloy-integrity="sha384-x" crossorigin></script>');
  assert.equal(rwj('<link rel=stylesheet href=a.css integrity=sha256-y>'), INJ + '<link rel=stylesheet href=a.css data-alloy-integrity=sha256-y>');
});

test('chunking never changes the result with JS rewriting on', () => {
  const doc = '<!doctype html><script>if (location) { top = 1 }</script><button onclick=\'location="x"\'>b</button>' +
    '<script type="application/json">{"location":1}</script><a href="javascript:location.reload()">r</a><p>location</p>';
  const whole = rwj(doc);
  assert.ok(whole.includes('LOC') && !whole.includes('<p>LOC'));
  for (let i = 0; i <= doc.length; i++) assert.equal(rwj(doc, [doc.slice(0, i), doc.slice(i)]), whole, 'split ' + i);
  assert.equal(rwj(doc, doc.split('')), whole);
});
