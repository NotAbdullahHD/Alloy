'use strict';
/*
 * WebSocket pass-through.
 *
 * Browsers cannot set headers on a WebSocket and service workers never see them,
 * so the page picks a random ticket id, opens /alloy/ws?t=<id> straight away, and the
 * service worker registers that id (with the real cookies and Origin) in parallel. We do the
 * handshake with the real server ourselves and then simply pipe bytes both
 * ways: the browser's masked frames are valid for the upstream server as they
 * are, and upstream's unmasked frames are valid for the browser. Extensions
 * (permessage-deflate) are never negotiated, so frames are always plain.
 */
const crypto = require('node:crypto');
const dns = require('node:dns/promises');
const net = require('node:net');
const tls = require('node:tls');
const { isPrivateIP } = require('./relay');

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const TICKET_TTL = 30000;
const FORWARD = new Set(['cookie', 'origin', 'user-agent', 'accept-language']);

const ID_RE = /^[a-f0-9]{32}$/;

// Tickets are registered by the service worker; the page's WebSocket may reach us first,
// so take() waits (briefly) for a registration that has not arrived yet.
function tickets() {
  const map = new Map();
  const waiters = new Map();
  const sweep = () => { const now = Date.now(); for (const [k, v] of map) if (v.exp < now) map.delete(k); };
  return {
    create(value, id) {
      sweep();
      if (!id || !ID_RE.test(id)) id = crypto.randomBytes(16).toString('hex');
      const ticket = { ...value, exp: Date.now() + TICKET_TTL };
      const w = waiters.get(id);
      if (w) { waiters.delete(id); for (const resolve of w) resolve(ticket); return id; } // handed straight to the waiting upgrade
      map.set(id, ticket);
      return id;
    },
    take(id, waitMs) {
      sweep();
      if (!ID_RE.test(String(id))) return Promise.resolve(null);
      const v = map.get(id);
      map.delete(id);
      if (v) return Promise.resolve(v);
      return new Promise((resolve) => {
        const list = waiters.get(id) || [];
        list.push(resolve); waiters.set(id, list);
        setTimeout(() => {
          const l = waiters.get(id);
          if (!l || !l.includes(resolve)) return;
          l.splice(l.indexOf(resolve), 1); if (!l.length) waiters.delete(id);
          resolve(null);
        }, waitMs).unref();
      });
    },
  };
}

const clean = (v) => String(v).replace(/[\r\n\0]/g, '');
const cap = (k) => k.replace(/(^|-)([a-z])/g, (m, a, b) => a + b.toUpperCase());

// POST /alloy/wsreg  { url, headers }  ->  ticket
function register(req, res, store, opts) {
  const chunks = []; let size = 0;
  req.on('data', (c) => { size += c.length; if (size > 65536) req.destroy(); else chunks.push(c); });
  req.on('end', () => {
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      const url = new URL(String(body.url));
      if (url.protocol !== 'ws:' && url.protocol !== 'wss:') throw new Error('only ws(s) URLs');
      if (opts.filter && opts.filter(new URL(url.href.replace(/^ws/, 'http')), req) === false) {
        res.writeHead(403, { 'content-type': 'text/plain' }); return res.end('blocked by filter');
      }
      const headers = {};
      for (const [k, v] of Object.entries(body.headers || {})) if (FORWARD.has(k.toLowerCase())) headers[k.toLowerCase()] = clean(v);
      res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
      res.end(store.create({ url: url.href, headers }, typeof body.id === 'string' ? body.id : undefined));
    } catch (err) {
      res.writeHead(400, { 'content-type': 'text/plain' }); res.end('bad request');
    }
  });
}

async function upgrade(req, socket, head, store, opts) {
  const fail = (code, text) => {
    try { socket.write(`HTTP/1.1 ${code} ${text}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`); } catch (e) { /* gone */ }
    socket.destroy();
  };
  socket.on('error', () => {});
  try {
    const ticket = await store.take(new URL(req.url, 'http://x').searchParams.get('t'), opts.wsTicketWait === undefined ? 10000 : opts.wsTicketWait);
    const key = req.headers['sec-websocket-key'];
    if (!ticket) return fail(403, 'Forbidden');
    if (!key || String(req.headers.upgrade).toLowerCase() !== 'websocket') return fail(400, 'Bad Request');

    const target = new URL(ticket.url);
    const secure = target.protocol === 'wss:';
    const host = target.hostname.replace(/^\[|\]$/g, '');
    const addrs = net.isIP(host) ? [{ address: host }] : await dns.lookup(host, { all: true });
    if (!addrs.length || (!opts.allowPrivate && addrs.some((a) => isPrivateIP(a.address)))) return fail(403, 'Forbidden');

    // connect to the address we just validated (no second lookup to rebind)
    const port = Number(target.port) || (secure ? 443 : 80);
    const up = secure
      ? tls.connect({ host: addrs[0].address, port, servername: net.isIP(host) ? undefined : host })
      : net.connect({ host: addrs[0].address, port });
    up.setNoDelay(true); socket.setNoDelay(true);
    up.setTimeout(15000, () => { up.destroy(); fail(504, 'Gateway Timeout'); });
    let established = false;
    up.on('error', () => { if (established) { up.destroy(); socket.destroy(); } else { up.destroy(); fail(502, 'Bad Gateway'); } });
    up.on('close', () => socket.destroy());
    socket.on('close', () => up.destroy());

    const ourKey = crypto.randomBytes(16).toString('base64');
    const lines = [`GET ${target.pathname}${target.search} HTTP/1.1`, `Host: ${target.host}`, 'Upgrade: websocket', 'Connection: Upgrade',
      `Sec-WebSocket-Key: ${ourKey}`, 'Sec-WebSocket-Version: 13'];
    if (req.headers['sec-websocket-protocol']) lines.push('Sec-WebSocket-Protocol: ' + clean(req.headers['sec-websocket-protocol']));
    for (const [k, v] of Object.entries(ticket.headers)) lines.push(`${cap(k)}: ${v}`);
    up.once(secure ? 'secureConnect' : 'connect', () => up.write(lines.join('\r\n') + '\r\n\r\n'));

    let buf = Buffer.alloc(0);
    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      const end = buf.indexOf('\r\n\r\n');
      if (end < 0) { if (buf.length > 16384) { up.destroy(); fail(502, 'Bad Gateway'); } return; }
      up.off('data', onData); up.pause();
      const headText = buf.subarray(0, end).toString('latin1').split('\r\n');
      const rest = buf.subarray(end + 4);
      const hdr = {};
      for (const l of headText.slice(1)) { const i = l.indexOf(':'); if (i > 0) hdr[l.slice(0, i).trim().toLowerCase()] = l.slice(i + 1).trim(); }
      const expected = crypto.createHash('sha1').update(ourKey + GUID).digest('base64');
      if (!/^HTTP\/1\.1 101/.test(headText[0]) || hdr['sec-websocket-accept'] !== expected) { up.destroy(); return fail(502, 'Bad Gateway'); }

      const reply = ['HTTP/1.1 101 Switching Protocols', 'Upgrade: websocket', 'Connection: Upgrade',
        'Sec-WebSocket-Accept: ' + crypto.createHash('sha1').update(key + GUID).digest('base64')];
      if (hdr['sec-websocket-protocol']) reply.push('Sec-WebSocket-Protocol: ' + clean(hdr['sec-websocket-protocol']));
      established = true;
      socket.write(reply.join('\r\n') + '\r\n\r\n');
      up.setTimeout(0);
      if (rest.length) socket.write(rest);
      if (head && head.length) up.write(head);
      socket.pipe(up); up.pipe(socket);
      up.resume();
    };
    up.on('data', onData);
  } catch (err) {
    fail(502, 'Bad Gateway');
  }
}

module.exports = { tickets, register, upgrade };
