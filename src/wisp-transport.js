/*
 * Alloy Wisp transport (service worker only). Same result shape as relayFetch, but the
 * request is made here: Epoxy speaks TLS in the browser and tunnels it over Wisp.
 */
(function () {
  'use strict';
  // the same response headers the relay removes (server/relay.js)
  const STRIP_RES = new Set([
    'content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive',
    'set-cookie', 'set-cookie2',
    'content-security-policy', 'content-security-policy-report-only', 'x-frame-options',
    'cross-origin-opener-policy', 'cross-origin-embedder-policy', 'cross-origin-resource-policy',
    'strict-transport-security', 'public-key-pins', 'permissions-policy', 'feature-policy',
  ]);
  const STRIP_REQ = ['host', 'connection', 'content-length', 'transfer-encoding'];

  let client = null;
  function getClient(base) {
    if (!client) {
      client = (async () => {
        await Epoxy.init({ module_or_path: base + 'epoxy.wasm' });
        const options = new Epoxy.EpoxyClientOptions();
        options.user_agent = self.navigator.userAgent;
        options.wisp_v2 = true;
        options.udp_extension_required = false;
        const scheme = self.location.protocol === 'https:' ? 'wss://' : 'ws://';
        return new Epoxy.EpoxyClient(scheme + self.location.host + base + 'wisp/', options);
      })();
      client.catch(() => { client = null; });
    }
    return client;
  }

  self.wispFetch = async function (base, method, target, headers, body) {
    const sent = Object.assign({}, headers);
    for (const k of STRIP_REQ) delete sent[k];
    let timer;
    try {
      const epoxy = await getClient(base);
      const timeout = new Promise((_, no) => { timer = setTimeout(() => no(new Error('upstream timed out')), 30000); });
      const r = await Promise.race([epoxy.fetch(target, {
        method,
        headers: sent,
        body: body && body.byteLength ? new Uint8Array(body) : undefined,
        redirect: 'manual',
      }), timeout]);
      const pairs = [], cookies = [];
      for (const [name, value] of Object.entries(r.rawHeaders)) {
        const k = name.toLowerCase();
        for (const v of [].concat(value)) {
          if (k === 'set-cookie') cookies.push(v);
          else if (!STRIP_RES.has(k)) pairs.push([k, v]);
        }
      }
      return { status: r.status, statusText: r.statusText, pairs, cookies, body: r.body };
    } catch (err) {
      return { error: new Response('Alloy: ' + (err && err.message || err), { status: 502 }) };
    } finally {
      clearTimeout(timer);
    }
  };
})();
