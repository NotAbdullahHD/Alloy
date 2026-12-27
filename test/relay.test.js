const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { alloy } = require('../server/alloy');
const { isPrivateIP } = require('../server/relay');

function listen(handler) {
  return new Promise((resolve) => {
    const s = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(s));
  });
}
async function viaRelay(proxyPort, target, { method = 'GET', headers = {}, body } = {}) {
  const r = await fetch(`http://127.0.0.1:${proxyPort}/alloy/r`, {
    method: 'POST',
    headers: {
      'x-alloy-url': encodeURIComponent(target),
      'x-alloy-method': method,
      'x-alloy-headers': encodeURIComponent(JSON.stringify(headers)),
    },
    body,
  });
  return r;
}

test('isPrivateIP', () => {
  for (const ip of ['127.0.0.1', '10.1.2.3', '192.168.0.9', '172.16.0.1', '169.254.169.254', '0.0.0.0', '::1', 'fd00::1', 'fe80::1', '::ffff:127.0.0.1'])
    assert.equal(isPrivateIP(ip), true, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700:4700::1111'])
    assert.equal(isPrivateIP(ip), false, ip);
});

test('private addresses are refused in every IPv6 spelling', () => {
  for (const u of ['http://[::1]/', 'http://[::ffff:127.0.0.1]/', 'http://[::ffff:169.254.169.254]/', 'http://[64:ff9b::7f00:1]/', 'http://[2002:7f00:1::]/']) {
    assert.equal(isPrivateIP(new URL(u).hostname.slice(1, -1)), true, u);
  }
  assert.equal(isPrivateIP('2606:4700:4700::1111'), false);
});

test('relay blocks private destinations by default', async () => {
  const up = await listen((q, s) => s.end('secret'));
  const dy = alloy();
  const proxy = await listen((q, s) => dy.handle(q, s));
  const r = await viaRelay(proxy.address().port, `http://127.0.0.1:${up.address().port}/`);
  assert.ok(r.headers.get('x-alloy-error'));
  assert.equal(r.headers.get('x-alloy-status'), null);
  up.close(); proxy.close();
});

test('relay forwards status, headers, body; strips frame-blocking headers; keeps redirects manual', async () => {
  const up = await listen((q, s) => {
    if (q.url === '/redir') { s.writeHead(302, { location: '/final' }); return s.end(); }
    if (q.url === '/echo') {
      const chunks = [];
      q.on('data', (c) => chunks.push(c));
      return q.on('end', () => s.end(JSON.stringify({ m: q.method, b: Buffer.concat(chunks).toString(), x: q.headers['x-test'], c: q.headers.cookie, o: q.headers.origin, r: q.headers.referer })));
    }
    s.writeHead(200, { 'content-type': 'text/html', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'", 'set-cookie': ['a=b', 'c=d; HttpOnly'], 'x-custom': 'yes' });
    s.end('<h1>hi</h1>');
  });
  const dy = alloy({ allowPrivate: true });
  const proxy = await listen((q, s) => dy.handle(q, s));
  const pp = proxy.address().port, base = `http://127.0.0.1:${up.address().port}`;

  let r = await viaRelay(pp, base + '/');
  assert.equal(r.headers.get('x-alloy-status'), '200');
  assert.equal(await r.text(), '<h1>hi</h1>');
  const names = JSON.parse(decodeURIComponent(r.headers.get('x-alloy-headers'))).map(([k]) => k);
  assert.ok(names.includes('x-custom') && names.includes('content-type'));
  for (const bad of ['x-frame-options', 'content-security-policy', 'set-cookie']) assert.ok(!names.includes(bad), bad);
  assert.deepEqual(JSON.parse(decodeURIComponent(r.headers.get('x-alloy-cookies'))), ['a=b', 'c=d; HttpOnly']);

  r = await viaRelay(pp, base + '/redir');
  assert.equal(r.headers.get('x-alloy-status'), '302');
  assert.ok(JSON.parse(decodeURIComponent(r.headers.get('x-alloy-headers'))).some(([k, v]) => k === 'location' && v === '/final'));

  r = await viaRelay(pp, base + '/echo', { method: 'POST', headers: { 'x-test': '42', cookie: 'a=1', origin: 'https://real.test', referer: 'https://real.test/p' }, body: 'payload' });
  assert.deepEqual(JSON.parse(await r.text()), { m: 'POST', b: 'payload', x: '42', c: 'a=1', o: 'https://real.test', r: 'https://real.test/p' });

  up.close(); proxy.close();
});

test('filter can refuse destinations', async () => {
  const up = await listen((q, s) => s.end('ok'));
  const dy = alloy({ allowPrivate: true, filter: (u) => u.pathname !== '/nope' });
  const proxy = await listen((q, s) => dy.handle(q, s));
  const r = await viaRelay(proxy.address().port, `http://127.0.0.1:${up.address().port}/nope`);
  assert.ok(r.headers.get('x-alloy-error'));
  up.close(); proxy.close();
});

test('serves sw.js with Service-Worker-Allowed: /', async () => {
  const dy = alloy();
  const proxy = await listen((q, s) => dy.handle(q, s));
  const r = await fetch(`http://127.0.0.1:${proxy.address().port}/alloy/sw.js`);
  assert.equal(r.headers.get('service-worker-allowed'), '/');
  assert.match(await r.text(), /importScripts/);
  proxy.close();
});
