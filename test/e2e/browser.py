"""Real-browser end-to-end test for Alloy (pip install playwright && playwright install chromium)."""
import json, os, subprocess, threading, time, http.server, socketserver
from urllib.parse import urlparse, parse_qs
from playwright.sync_api import sync_playwright

A_HOST, B_HOST = '127.0.0.1:9001', 'localhost:9002'   # different hostnames => different cookie/storage scopes
A, B = 'http://' + A_HOST, 'http://' + B_HOST

def page(body, headers=None): return (200, dict({'Content-Type': 'text/html'}, **(headers or {})), body)

def echo(h, u):
    data = {'cookie': h.headers.get('Cookie') or '', 'origin': h.headers.get('Origin') or '', 'referer': h.headers.get('Referer') or ''}
    return (200, {'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*'}, json.dumps(data))

def site(port, routes):
    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def serve(self):
            u = urlparse(self.path)
            r = routes.get(u.path)
            if callable(r): r = r(self, u)
            if r is None: self.send_response(404); self.end_headers(); return
            status, headers, body = r
            self.send_response(status)
            for k, v in headers.items():
                for x in (v if isinstance(v, list) else [v]): self.send_header(k, x)
            self.send_header('X-Frame-Options', 'DENY'); self.end_headers()
            self.wfile.write(body.encode() if isinstance(body, str) else body)
        do_GET = do_POST = serve
    class S(socketserver.ThreadingTCPServer): allow_reuse_address = True; daemon_threads = True
    s = S(('127.0.0.1', port), H); threading.Thread(target=s.serve_forever, daemon=True).start(); return s

SHOW = "<h1 id=t></h1><script>const show=v=>document.getElementById('t').textContent=v;"
site_a = site(9001, {
  '/': lambda h, u: page('<h1 id=t>Hello from A</h1><img id=i src="/logo.svg"><a id=l href="page2?x=1">next</a>'
       '<a id=x href="%s/" target="_top">to B</a>'
       '<form id=f action="%s/search" method="get"><input name=q value=cats><button id=sub>go</button></form>'
       '<script src="/app.js"></script>' % (B, A)),
  '/logo.svg': (200, {'Content-Type': 'image/svg+xml'}, '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'),
  '/app.js': (200, {'Content-Type': 'text/javascript'}, 'document.title="script-ran";'),
  '/page2': page('<h1 id=t>Page two</h1>'),
  '/search': lambda h, u: page('<h1 id=t>query=%s</h1>' % parse_qs(u.query).get('q', [''])[0]),
  '/go': (302, {'Location': '/page2'}, ''),
  '/meta': page('<meta http-equiv="refresh" content="0;url=%s/"><p>redirecting</p>' % B),
  '/set': page('<h1 id=t>set</h1>', {'Set-Cookie': ['sid=abc; Path=/; HttpOnly', 'theme=dark; Path=/']}),
  '/jsread': page(SHOW + 'show(document.cookie)</script>'),
  '/echo-cookie': echo,
  '/ls': page(SHOW + "show(localStorage.getItem('k') || (localStorage.setItem('k','A'), 'set'))</script>"),
  '/rt': page(SHOW + "const R={url:document.URL,domain:document.domain,origin:window.origin,"
              "globals:typeof AlloyCodec+typeof AlloyCookies,ts:history.pushState.toString().includes('native code'),"
              "runtimeTag:document.querySelectorAll('script[src*=runtime]').length};"
              "addEventListener('message',e=>{R.selfOrigin=e.origin;show(JSON.stringify(R))});postMessage('self','*')</script>"),
  '/push': page(SHOW + "history.pushState({}, '', '/pushed?x=1'); show('pushed')</script>"),
  '/pm': page(SHOW + "onmessage=e=>show(e.data)</script><iframe src='%s/child'></iframe>" % B),
  '/dyn': page('<h1 id=t>dyn</h1><script>'
       "document.body.insertAdjacentHTML('beforeend','<a id=dyn href=\"%s/\" target=\"_top\">dyn</a>');"
       "const a=document.createElement('a');a.id='setter';a.textContent='setter';a.href='%s/';document.body.append(a);</script>" % (B, B)),
})
site_b = site(9002, {
  '/': lambda h, u: page('<h1 id=t>Hello from B</h1><a id=back href="%s/">back</a>' % A),
  '/echo-cookie': echo,
  '/ls': page(SHOW + "show(localStorage.getItem('k') || 'none')</script>"),
  '/child': page("<script>parent.postMessage('hi from child','%s')</script>" % A),
})

env = dict(os.environ, ALLOY_ALLOW_PRIVATE='1', PORT='8080')
srv = subprocess.Popen(['node', 'demo/server.js'], env=env); time.sleep(1)
fails = []
def check(name, got, want):
    ok = got == want
    print(('PASS ' if ok else 'FAIL ') + name + ('' if ok else f'  got={got!r} want={want!r}'))
    if not ok: fails.append(name)

try:
    with sync_playwright() as pw:
        b = pw.chromium.launch(); ctx = b.new_context(); pg = ctx.new_page()
        pg.on('pageerror', lambda e: print('pageerror:', e))
        pg.goto('http://localhost:8080/')
        pg.wait_for_function("document.getElementById('status').textContent==='ready'", timeout=10000)
        fr = pg.frame_locator('#view')
        def go(u, text=None):
            pg.fill('#addr', u); pg.click('#go')
            fr.locator('#t' + (':has-text("%s")' % text if text else '')).wait_for(timeout=8000)
        def addr(): time.sleep(0.8); return pg.input_value('#addr')
        def inproxy(): return '/alloy/~/' in pg.evaluate("document.getElementById('view').contentWindow.location.pathname")
        def ev(js): return pg.frames[1].evaluate(js)
        def txt(): return fr.locator('#t').inner_text()

        print('--- stage 1/2')
        go(A + '/', 'Hello from A')
        time.sleep(0.5)
        check('root-relative image loads', fr.locator('#i').evaluate('i=>i.naturalWidth'), 10)
        check('script ran', pg.frames[1].title(), 'script-ran')
        fr.locator('#l').click(); fr.locator('#t:has-text("Page two")').wait_for(timeout=5000)
        check('relative link', addr(), A + '/page2?x=1')
        go(A + '/', 'Hello from A')
        fr.locator('#x').click(); fr.locator('#t:has-text("from B")').wait_for(timeout=5000)
        check('cross-origin target=_top link stays in frame', pg.url, 'http://localhost:8080/')
        check('...inside the proxy', inproxy(), True)
        check('...address bar shows real URL', addr(), B + '/')
        fr.locator('#back').click(); fr.locator('#t:has-text("from A")').wait_for(timeout=5000)
        fr.locator('#sub').click(); fr.locator('#t:has-text("query=cats")').wait_for(timeout=5000)
        check('GET form with absolute action', addr(), A + '/search?q=cats')
        go(A + '/meta', 'from B'); check('meta refresh to another site', inproxy(), True)
        go(A + '/go', 'Page two'); check('http redirect', addr(), A + '/page2')

        print('--- stage 3: cookies')
        go(A + '/set', 'set')
        go(A + '/jsread', 'theme')
        check('document.cookie hides HttpOnly', txt(), 'theme=dark')
        r = ev("fetch('/echo-cookie').then(r=>r.json())")
        check('requests carry all cookies incl. HttpOnly', r['cookie'], 'sid=abc; theme=dark')
        r = ev("document.cookie='js=1; path=/'; new Promise(r=>setTimeout(r,200)).then(()=>fetch('/echo-cookie').then(r=>r.json()))")
        check('cookie set from JS is sent', r['cookie'], 'sid=abc; theme=dark; js=1')
        check('script cannot overwrite HttpOnly', ev("document.cookie='sid=evil; path=/'; new Promise(r=>setTimeout(r,200)).then(()=>fetch('/echo-cookie').then(r=>r.json()))")['cookie'], 'sid=abc; theme=dark; js=1')
        r = ev("fetch('/echo-cookie',{method:'POST'}).then(r=>r.json())")
        check('POST sends real Origin', r['origin'], A)
        check('...and real Referer', r['referer'], A + '/jsread')
        r = ev("fetch('%s/echo-cookie').then(r=>r.json())" % B)
        check('cross-site fetch gets no cookies of other host', r['cookie'], '')
        check('...Origin is the page origin', r['origin'], A)
        check('...Referer is origin only (cross-origin)', r['referer'], A + '/')
        go(A + '/jsread', 'theme')
        check('cookies survive navigation', txt(), 'theme=dark; js=1')
        go(B + '/', 'from B')
        check('other host sees none', ev("fetch('/echo-cookie').then(r=>r.json())")['cookie'], '')

        print('--- stage 3: storage and identity')
        go(A + '/ls', 'set');  go(A + '/ls', 'A')
        check('localStorage persists per origin', txt(), 'A')
        go(B + '/ls', 'none'); check('other origin has separate localStorage', txt(), 'none')
        go(A + '/rt', 'url')
        info = json.loads(txt())
        check('document.URL is the real URL', info['url'], A + '/rt')
        check('document.domain is the real host', info['domain'], '127.0.0.1')
        check('window.origin is the real origin', info['origin'], A)
        check('MessageEvent.origin for same-window messages is the real origin', info['selfOrigin'], A)
        check('no engine globals leak', info['globals'], 'undefinedundefined')
        check('patched functions look native', info['ts'], True)
        check('runtime script tag removed', info['runtimeTag'], 0)
        go(A + '/push', 'pushed')
        check('history.pushState maps to real URL', pg.evaluate('view.url'), A + '/pushed?x=1')
        go(A + '/pm', 'hi from child')
        check('postMessage addressed to a real origin is delivered', txt(), 'hi from child')

        print('--- stage 3: dynamic navigation')
        go(A + '/dyn', 'dyn'); fr.locator('#dyn').click(); fr.locator('#t:has-text("from B")').wait_for(timeout=5000)
        check('innerHTML-inserted link stays in proxy', (inproxy(), pg.url), (True, 'http://localhost:8080/'))
        go(A + '/dyn', 'dyn'); fr.locator('#setter').click(); fr.locator('#t:has-text("from B")').wait_for(timeout=5000)
        check('a.href = absolute stays in proxy', inproxy(), True)
        go(A + '/dyn', 'dyn')
        with pg.expect_popup() as pop: ev("window.open('%s/')" % B)
        popup = pop.value; popup.wait_for_load_state()
        check('window.open goes through the proxy', '/alloy/~/http:localhost:9002/' in popup.url, True)
        popup.close()
        check('fake Location reports the real URL', ev("window[Symbol.for('alloy.runtime')].location.href"), A + '/dyn')
        ev("window[Symbol.for('alloy.runtime')].location.assign('%s/')" % B)
        fr.locator('#t:has-text("from B")').wait_for(timeout=5000)
        check('fake Location.assign navigates inside the proxy', inproxy(), True)
        b.close()
finally:
    srv.terminate(); site_a.shutdown(); site_b.shutdown()
print('\n%d failed: %s' % (len(fails), fails) if fails else '\nall passed')
raise SystemExit(1 if fails else 0)
