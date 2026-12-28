'use strict';
/*
 * Wisp mode: the browser does TLS itself (Epoxy, inside the service worker) and this server
 * only moves encrypted bytes over a WebSocket. Both libraries are optional installs.
 * Note their licences: epoxy-tls is AGPL-3.0, wisp-js is LGPL-3.0.
 */
const fs = require('node:fs');
const path = require('node:path');

function epoxyDir() {
  const name = '@mercuryworkshop/epoxy-tls';
  for (const dir of require.resolve.paths(name)) {
    const full = path.join(dir, name, 'full');
    if (fs.existsSync(path.join(full, 'epoxy.js'))) return full;
  }
  throw new Error('Alloy: Wisp mode needs ' + name + ' (npm install)');
}

// The package ships an ES module; the service worker loads classic scripts.
function classicScript(src) {
  const body = src
    // its helpers come as a base64 "data:" module: paste them in instead
    .replace(/^import \{[^}]*\} from 'data:text\/javascript;base64,([^']*)';?/gm,
      (m, b64) => Buffer.from(b64, 'base64').toString('utf8'))
    .replace(/^export default [^\n]*$/gm, '')
    .replace(/^export \{[^}]*\};?/gm, '')
    .replace(/^export /gm, '')
    .replace(/import\.meta\.url/g, 'self.location.href');
  return `self.Epoxy=(function(){\n${body}\n;return {init:__wbg_init,EpoxyClient,EpoxyClientOptions};})();\n`;
}

function createWisp(opts) {
  // a filter judges whole URLs, which this server can no longer see
  if (opts.filter) throw new Error('Alloy: "filter" cannot be enforced in Wisp mode');
  const dir = epoxyDir();
  const { server, logging } = require('@mercuryworkshop/wisp-js/server');
  logging.set_level(logging.ERROR);
  Object.assign(server.options, {
    allow_private_ips: !!opts.allowPrivate,
    allow_loopback_ips: !!opts.allowPrivate,
    allow_udp_streams: false,
  });
  const js = classicScript(fs.readFileSync(path.join(dir, 'epoxy.js'), 'utf8'));
  return {
    js,
    wasm: () => fs.readFileSync(path.join(dir, 'epoxy.wasm')),
    route: (req, socket, head) => server.routeRequest(req, socket, head),
  };
}

module.exports = { createWisp };
