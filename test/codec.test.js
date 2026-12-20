const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../src/codec');
const B = '/alloy/';

test('encode keeps path, query and hash intact', () => {
  assert.equal(C.encode('https://example.com/a/b?x=1#top', B), '/alloy/~/https:example.com/a/b?x=1#top');
});
test('encode keeps ports', () => {
  assert.equal(C.encode('http://localhost:3000/', B), '/alloy/~/http:localhost:3000/');
});
test('decode round-trips', () => {
  for (const u of ['https://example.com/', 'https://a.b.com/x/y?q=1&z=2', 'http://h:81/p%20q', 'https://example.com/a//b/../c']) {
    assert.equal(C.decode(C.encode(u, B), B), new URL(u).href);
  }
});
test('decode adds a root path when missing', () => {
  assert.equal(C.decode('/alloy/~/https:example.com', B), 'https://example.com/');
  assert.equal(C.decode('/alloy/~/https:example.com?q=1', B), 'https://example.com/?q=1');
});
test('decode rejects non-proxied or malformed paths', () => {
  assert.equal(C.decode('/other/x', B), null);
  assert.equal(C.decode('/alloy/~/ftp:example.com/', B), null);
  assert.equal(C.decode('/alloy/~/garbage', B), null);
});
test('encode refuses non-http schemes', () => {
  assert.throws(() => C.encode('javascript:alert(1)', B));
  assert.throws(() => C.encode('file:///etc/passwd', B));
});
test('browser-style relative resolution works on encoded URLs', () => {
  const page = new URL('http://proxy.test' + C.encode('https://example.com/docs/guide/index.html', B));
  assert.equal(C.decode(new URL('../img/a.png', page).pathname, B), 'https://example.com/docs/img/a.png');
  assert.equal(C.decode(new URL('next.html?p=2', page).pathname + '?p=2', B), 'https://example.com/docs/guide/next.html?p=2');
});
