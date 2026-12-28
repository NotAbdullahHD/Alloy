'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { alloy } = require('../server/alloy');

const dy = alloy({ allowPrivate: process.env.ALLOY_ALLOW_PRIVATE === '1', transport: process.env.ALLOY_TRANSPORT });
const port = Number(process.env.PORT) || 8080;

const server = http.createServer((req, res) => {
  if (dy.handle(req, res)) return;
  if (req.url.split('?')[0] !== '/') {
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
    return;
  }
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
});
server.on('upgrade', (req, socket, head) => { if (!dy.upgrade(req, socket, head)) socket.destroy(); });
server.listen(port, () => console.log(`Alloy demo: http://localhost:${port}`));
