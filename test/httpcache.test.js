const test = require('node:test');
const assert = require('node:assert/strict');
const C = require('../src/httpcache');

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const date = (ms) => new Date(ms).toUTCString();
const meta = (pairs, req = {}, now = NOW) => C.makeMeta(200, 'OK', [['date', date(now)]].concat(pairs), req, now);

test('only plain 200 GET responses are stored', () => {
  assert.equal(C.makeMeta(404, '', [['cache-control', 'max-age=60']], {}, NOW), null);
  assert.equal(C.makeMeta(301, '', [['cache-control', 'max-age=60']], {}, NOW), null);
  assert.equal(meta([['cache-control', 'no-store']]), null);
  assert.equal(meta([['cache-control', 'max-age=60'], ['vary', '*']]), null);
  assert.equal(meta([['cache-control', 'max-age=60']], { authorization: 'Bearer x' }), null);
  assert.equal(meta([['cache-control', 'max-age=60']], { range: 'bytes=0-9' }), null);
  assert.ok(meta([['cache-control', 'private, max-age=60']]), 'a private browser cache may keep private responses');
});

test('responses with no freshness information and no validators are not stored', () => {
  assert.equal(meta([['content-type', 'text/html']]), null);
  assert.equal(meta([['cache-control', 'max-age=0']]), null);
  assert.ok(meta([['cache-control', 'max-age=0'], ['etag', '"a"']]));
  assert.ok(meta([['cache-control', 'immutable']]));
});

test('max-age freshness and aging', () => {
  const m = meta([['cache-control', 'max-age=60']]);
  assert.equal(C.evaluate(m, NOW + 59000), 'fresh');
  assert.equal(C.evaluate(m, NOW + 61000), 'miss'); // stale, nothing to validate with
  const v = meta([['cache-control', 'max-age=60'], ['etag', '"x"']]);
  assert.equal(C.evaluate(v, NOW + 61000), 'revalidate');
});

test('the Age header counts towards freshness', () => {
  const m = meta([['cache-control', 'max-age=60'], ['age', '50']]);
  assert.equal(C.evaluate(m, NOW + 5000), 'fresh');
  assert.equal(C.evaluate(m, NOW + 11000), 'miss');
});

test('Expires is used when there is no max-age, and max-age wins when both exist', () => {
  const e = meta([['expires', date(NOW + 120000)], ['etag', '"e"']]);
  assert.equal(C.evaluate(e, NOW + 100000), 'fresh');
  assert.equal(C.evaluate(e, NOW + 130000), 'revalidate');
  const both = meta([['expires', date(NOW + 600000)], ['cache-control', 'max-age=10'], ['etag', '"e"']]);
  assert.equal(C.evaluate(both, NOW + 20000), 'revalidate');
  assert.equal(meta([['expires', '0']]), null); // invalid Expires means already stale
});

test('heuristic freshness from Last-Modified: 10% of its age, at most a day', () => {
  const lm = date(NOW - 10 * 3600 * 1000); // modified 10h ago -> fresh 1h
  const m = meta([['last-modified', lm]]);
  assert.equal(C.evaluate(m, NOW + 3500 * 1000), 'fresh');
  assert.equal(C.evaluate(m, NOW + 3700 * 1000), 'revalidate');
  const old = meta([['last-modified', date(NOW - 3650 * 24 * 3600 * 1000)]]);
  assert.equal(C.evaluate(old, NOW + 23 * 3600 * 1000), 'fresh');
  assert.equal(C.evaluate(old, NOW + 25 * 3600 * 1000), 'revalidate'); // capped at one day
});

test('no-cache always revalidates; request modes override', () => {
  const m = meta([['cache-control', 'no-cache, max-age=600'], ['etag', '"n"']]);
  assert.equal(C.evaluate(m, NOW + 1000), 'revalidate');
  const f = meta([['cache-control', 'max-age=600'], ['etag', '"n"']]);
  assert.equal(C.evaluate(f, NOW + 1000), 'fresh');
  assert.equal(C.evaluate(f, NOW + 1000, 'no-cache'), 'revalidate');
  assert.equal(C.evaluate(f, NOW + 1000, 'force-cache'), 'fresh');
  assert.equal(C.evaluate(f, NOW + 9999999, 'force-cache'), 'fresh');
});

test('immutable with max-age stays fresh for its lifetime', () => {
  const m = meta([['cache-control', 'max-age=31536000, immutable']]);
  assert.equal(C.evaluate(m, NOW + 86400000), 'fresh');
});

test('Vary: names are compared against the request, Accept-Encoding is ignored', () => {
  const m = meta([['cache-control', 'max-age=60'], ['vary', 'X-Test, Accept-Encoding']], { 'x-test': '1' });
  assert.deepEqual(Object.keys(m.varyValues), ['x-test']);
  assert.equal(C.varyMatches(m, { 'x-test': '1' }), true);
  assert.equal(C.varyMatches(m, { 'x-test': '2' }), false);
  assert.equal(C.varyMatches(m, {}), false);
});

test('conditional request headers come from the validators', () => {
  const m = meta([['etag', 'W/"abc"'], ['last-modified', date(NOW - 1000)]]);
  assert.deepEqual(C.conditionalHeaders(m), { 'if-none-match': 'W/"abc"', 'if-modified-since': date(NOW - 1000) });
  assert.deepEqual(C.conditionalHeaders(meta([['cache-control', 'max-age=5']])), {});
});

test('a 304 merges new headers, keeps the body headers, and restarts freshness', () => {
  const m = meta([['cache-control', 'max-age=10'], ['etag', '"v1"'], ['content-type', 'text/css'], ['content-length', '42'], ['x-old', 'keep']]);
  const later = NOW + 60000;
  const r = C.refreshed(m, [['date', date(later)], ['cache-control', 'max-age=300'], ['content-length', '0'], ['x-new', '1']], later);
  const h = C.headerMap(r.pairs);
  assert.equal(h['content-type'], 'text/css');
  assert.equal(h['content-length'], '42', 'a 304 never changes the stored body headers');
  assert.equal(h['x-old'], 'keep'); assert.equal(h['x-new'], '1');
  assert.equal(h['cache-control'], 'max-age=300');
  assert.equal(r.etag, '"v1"');
  assert.equal(C.evaluate(r, later + 200000), 'fresh');
  assert.equal(C.evaluate(r, later + 400000), 'revalidate');
});
