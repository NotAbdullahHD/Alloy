'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { alloy } = require('../server/alloy');

const dy = alloy({ allowPrivate: process.env.ALLOY_ALLOW_PRIVATE === '1' });
const port = Number(process.env.PORT) || 8080;

http.createServer((req, res) => {
  if (dy.handle(req, res)) return;
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
  res.end(fs.readFileSync(path.join(__dirname, 'index.html')));
}).listen(port, () => console.log(`Alloy demo: http://localhost:${port}`));
