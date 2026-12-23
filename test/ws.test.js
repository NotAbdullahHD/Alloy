const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { WebSocketServer, WebSocket } = require('ws');
const { alloy } = require('../server/alloy');

async function setup(options) {
  const seen = { closes: [] };
  const upstream = new WebSocketServer({
    port: 0, host: '127.0.0.1',
    handleProtocols: (set) => (set.has('p2') ? 'p2' : false),
  });
  await new Promise((r) => upstream.on('listening', r));
  upstream.on('connection', (sock, req) => {
    sock.send(JSON.stringify({ origin: req.headers.origin, cookie: req.headers.cookie, protocol: sock.protocol, url: req.url, ext: req.headers['sec-websocket-extensions'] || null }));
    sock.on('message', (data, isBinary) => {
      if (!isBinary && data.toString() === 'server-close') return sock.close(4002, 'from upstream');
      sock.send(data, { binary: isBinary });
    });
    sock.on('close', (code, reason) => seen.closes.push([code, reason.toString()]));
  });
  const dy = alloy({ allowPrivate: true, ...options });
  const proxy = http.createServer((q, s) => { if (!dy.handle(q, s)) { s.writeHead(404); s.end(); } });
  proxy.on('upgrade', (q, sock, head) => { if (!dy.upgrade(q, sock, head)) sock.destroy(); });
  await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
  const pp = proxy.address().port, up = upstream.address().port;
  const ticket = async (path, headers) => (await fetch(`http://127.0.0.1:${pp}/alloy/wsreg`, {
    method: 'POST', body: JSON.stringify({ url: `ws://127.0.0.1:${up}${path}`, headers }),
  })).text();
  const connect = (t, protocols) => new WebSocket(`ws://127.0.0.1:${pp}/alloy/ws?t=${t}`, protocols);
  const stop = () => { upstream.close(); proxy.close(); proxy.closeAllConnections(); for (const c of upstream.clients) c.terminate(); };
  return { seen, ticket, connect, stop, pp, up };
}
const once = (ws, ev) => new Promise((res, rej) => { ws.once(ev, (...a) => res(a)); ws.once('error', rej); });

test('handshake carries cookies/origin, negotiates the subprotocol, echoes text and binary', async () => {
  const t = await setup();
  try {
    const ws = t.connect(await t.ticket('/chat?x=1', { cookie: 'sid=abc; theme=dark', origin: 'https://real.test', 'x-evil': 'no' }), ['p1', 'p2']);
    const [first] = await once(ws, 'message');
    const info = JSON.parse(first.toString());
    assert.equal(info.origin, 'https://real.test');
    assert.equal(info.cookie, 'sid=abc; theme=dark');
    assert.equal(info.url, '/chat?x=1');
    assert.equal(info.protocol, 'p2');
    assert.equal(info.ext, null, 'no extensions are forwarded');
    assert.equal(ws.protocol, 'p2');

    ws.send('hello');
    assert.equal((await once(ws, 'message'))[0].toString(), 'hello');
    const big = Buffer.alloc(300000, 7);
    ws.send(big);
    const [echo, isBinary] = await once(ws, 'message');
    assert.equal(isBinary, true); assert.equal(echo.length, big.length); assert.ok(echo.equals(big));

    ws.close(4001, 'bye');
    await once(ws, 'close');
    await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual(t.seen.closes[0], [4001, 'bye']);
  } finally { t.stop(); }
});

test('upstream-initiated close reaches the client with its code', async () => {
  const t = await setup();
  try {
    const ws = t.connect(await t.ticket('/', {}));
    await once(ws, 'message');
    ws.send('server-close');
    const [code, reason] = await once(ws, 'close');
    assert.equal(code, 4002); assert.equal(reason.toString(), 'from upstream');
  } finally { t.stop(); }
});

test('tickets are single-use and bogus tickets are refused', async () => {
  const t = await setup();
  try {
    const id = await t.ticket('/', {});
    const a = t.connect(id); await once(a, 'open'); a.close();
    const b = t.connect(id);
    const [, res] = await once(b, 'unexpected-response').catch((e) => { throw e; });
    assert.equal(res.statusCode, 403);
    const c = t.connect('nope'); // not even a valid ticket id: refused at once
    assert.equal((await once(c, 'unexpected-response'))[1].statusCode, 403);
  } finally { t.stop(); }
});

test('private destinations are refused unless allowPrivate; filter can refuse at registration', async () => {
  const t = await setup({ allowPrivate: false });
  try {
    const ws = t.connect(await t.ticket('/', {}));
    assert.equal((await once(ws, 'unexpected-response'))[1].statusCode, 403);
  } finally { t.stop(); }
  const f = await setup({ filter: (u) => u.pathname !== '/blocked' });
  try {
    const r = await fetch(`http://127.0.0.1:${f.pp}/alloy/wsreg`, { method: 'POST', body: JSON.stringify({ url: `ws://127.0.0.1:${f.up}/blocked` }) });
    assert.equal(r.status, 403);
    const bad = await fetch(`http://127.0.0.1:${f.pp}/alloy/wsreg`, { method: 'POST', body: JSON.stringify({ url: 'http://x.test/' }) });
    assert.equal(bad.status, 400);
  } finally { f.stop(); }
});

test('an unreachable upstream is a clean 502', async () => {
  const t = await setup();
  try {
    const dead = http.createServer().listen(0, '127.0.0.1'); await new Promise((r) => dead.on('listening', r));
    const port = dead.address().port; dead.close(); await new Promise((r) => setTimeout(r, 50));
    const reg = await (await fetch(`http://127.0.0.1:${t.pp}/alloy/wsreg`, { method: 'POST', body: JSON.stringify({ url: `ws://127.0.0.1:${port}/` }) })).text();
    const ws = t.connect(reg);
    assert.equal((await once(ws, 'unexpected-response'))[1].statusCode, 502);
  } finally { t.stop(); }
});

const ID = () => require('node:crypto').randomBytes(16).toString('hex');

test('the upgrade may arrive before the ticket is registered (and the other way round)', async () => {
  const t = await setup();
  try {
    const reg = (id, headers) => fetch(`http://127.0.0.1:${t.pp}/alloy/wsreg`, {
      method: 'POST', body: JSON.stringify({ id, url: `ws://127.0.0.1:${t.up}/`, headers }),
    });
    const early = ID();                                  // connection first
    const a = t.connect(early);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal((await (await reg(early, { cookie: 'k=early' })).text()), early);
    assert.equal(JSON.parse((await once(a, 'message'))[0]).cookie, 'k=early');
    a.close();

    const late = ID();                                   // registration first
    await reg(late, { cookie: 'k=late' });
    const b = t.connect(late);
    assert.equal(JSON.parse((await once(b, 'message'))[0]).cookie, 'k=late');
    b.close();
  } finally { t.stop(); }
});

test('a well-formed but never-registered ticket is refused after the wait', async () => {
  const t = await setup({ wsTicketWait: 250 });
  try {
    const t0 = Date.now();
    const ws = t.connect(ID());
    assert.equal((await once(ws, 'unexpected-response'))[1].statusCode, 403);
    assert.ok(Date.now() - t0 >= 200 && Date.now() - t0 < 3000);
  } finally { t.stop(); }
});
