const test = require('node:test');
const assert = require('node:assert/strict');
const { Jar } = require('../src/cookies');
const u = (s) => new URL(s);
const NOW = 1_700_000_000_000;

test('basic set and header', () => {
  const j = new Jar();
  j.setFromHeader('a=1; Path=/', u('https://x.test/dir/page'), { now: NOW });
  j.setFromHeader('b=2', u('https://x.test/dir/page'), { now: NOW });
  assert.equal(j.header(u('https://x.test/dir/other'), { now: NOW }), 'b=2; a=1'); // longer path first
  assert.equal(j.header(u('https://x.test/'), { now: NOW }), 'a=1');                 // b is scoped to /dir
});

test('host-only vs domain cookies', () => {
  const j = new Jar();
  j.setFromHeader('h=1', u('https://x.test/'), { now: NOW });
  j.setFromHeader('d=1; Domain=x.test', u('https://x.test/'), { now: NOW });
  assert.equal(j.header(u('https://sub.x.test/'), { now: NOW }), 'd=1');
  assert.equal(j.header(u('https://x.test/'), { now: NOW }), 'h=1; d=1');
  assert.equal(j.header(u('https://evilx.test/'), { now: NOW }), '');
});

test('refuses foreign and TLD-wide domains', () => {
  const j = new Jar();
  assert.equal(j.setFromHeader('a=1; Domain=other.test', u('https://x.test/')), null);
  assert.equal(j.setFromHeader('a=1; Domain=test', u('https://x.test/')), null);
  assert.equal(j.setFromHeader('a=1; Domain=.x.test', u('https://sub.x.test/')).upsert.domain, 'x.test');
});

test('secure cookies only go to https (loopback excepted)', () => {
  const j = new Jar();
  j.setFromHeader('s=1; Secure', u('https://x.test/'), { now: NOW });
  assert.equal(j.header(u('http://x.test/'), { now: NOW }), '');
  assert.equal(j.header(u('https://x.test/'), { now: NOW }), 's=1');
  assert.equal(j.setFromHeader('s=1; Secure', u('http://x.test/')), null);
  assert.ok(j.setFromHeader('s=1; Secure', u('http://localhost/')));
});

test('HttpOnly is hidden from script and cannot be overwritten by script', () => {
  const j = new Jar();
  j.setFromHeader('sid=abc; HttpOnly', u('https://x.test/'), { now: NOW });
  assert.equal(j.header(u('https://x.test/'), { now: NOW, script: true }), '');
  assert.equal(j.header(u('https://x.test/'), { now: NOW }), 'sid=abc');
  assert.equal(j.setFromHeader('sid=evil', u('https://x.test/'), { script: true, now: NOW }), null);
  assert.equal(j.setFromHeader('x=1; HttpOnly', u('https://x.test/'), { script: true, now: NOW }), null);
  assert.equal(j.header(u('https://x.test/'), { now: NOW }), 'sid=abc');
});

test('expiry, Max-Age and deletion', () => {
  const j = new Jar();
  j.setFromHeader('a=1; Max-Age=10', u('https://x.test/'), { now: NOW });
  assert.equal(j.header(u('https://x.test/'), { now: NOW + 5000 }), 'a=1');
  assert.equal(j.header(u('https://x.test/'), { now: NOW + 11000 }), '');
  j.setFromHeader('b=1', u('https://x.test/'), { now: NOW });
  const ch = j.setFromHeader('b=; Max-Age=0', u('https://x.test/'), { now: NOW });
  assert.deepEqual(ch.remove, { name: 'b', domain: 'x.test', path: '/' });
  assert.equal(j.header(u('https://x.test/'), { now: NOW }), '');
  assert.equal(j.setFromHeader('c=1; Expires=Thu, 01 Jan 1970 00:00:00 GMT', u('https://x.test/'), { now: NOW }), null);
});

test('cookie prefixes', () => {
  const j = new Jar();
  assert.equal(j.setFromHeader('__Secure-a=1', u('https://x.test/')), null);
  assert.ok(j.setFromHeader('__Secure-a=1; Secure', u('https://x.test/')));
  assert.equal(j.setFromHeader('__Host-a=1; Secure; Domain=x.test; Path=/', u('https://x.test/')), null);
  assert.ok(j.setFromHeader('__Host-a=1; Secure; Path=/', u('https://x.test/')));
});

test('overwrite keeps creation order; apply() mirrors changes; JSON round-trip', () => {
  const j = new Jar();
  j.setFromHeader('a=1', u('https://x.test/'), { now: NOW });
  j.setFromHeader('b=1', u('https://x.test/'), { now: NOW + 1 });
  j.setFromHeader('a=2', u('https://x.test/'), { now: NOW + 2 });
  assert.equal(j.header(u('https://x.test/'), { now: NOW + 3 }), 'a=2; b=1');

  const mirror = new Jar(JSON.parse(JSON.stringify(j)));
  const ch = j.setFromHeader('c=1', u('https://x.test/'), { now: NOW + 4 });
  mirror.apply(ch);
  assert.equal(mirror.header(u('https://x.test/'), { now: NOW + 5 }), 'a=2; b=1; c=1');
  mirror.apply({ remove: { name: 'a', domain: 'x.test', path: '/' } });
  assert.equal(mirror.header(u('https://x.test/'), { now: NOW + 5 }), 'b=1; c=1');
});

test('snapshotFor excludes HttpOnly and other hosts', () => {
  const j = new Jar();
  j.setFromHeader('a=1', u('https://x.test/'), { now: NOW });
  j.setFromHeader('h=1; HttpOnly', u('https://x.test/'), { now: NOW });
  j.setFromHeader('o=1', u('https://other.test/'), { now: NOW });
  assert.deepEqual(j.snapshotFor(u('https://x.test/p'), NOW).map((c) => c.name), ['a']);
});

test('nameless cookies and size limit', () => {
  const j = new Jar();
  assert.equal(j.setFromHeader('justvalue', u('https://x.test/'), { now: NOW }).upsert.value, 'justvalue');
  assert.equal(j.header(u('https://x.test/'), { now: NOW }), 'justvalue');
  assert.equal(j.setFromHeader('a=' + 'x'.repeat(5000), u('https://x.test/')), null);
});
