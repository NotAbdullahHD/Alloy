"""Real-browser end-to-end test for Alloy (pip install playwright && playwright install chromium)."""
import shutil, ssl, tempfile
import base64, hashlib, json, os, subprocess, threading, time, http.server, socketserver
from collections import defaultdict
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
            if status == 'stream':
                self.send_response(200)
                for k, v in headers.items(): self.send_header(k, v)
                self.end_headers()
                for chunk in body: self.wfile.write(chunk); self.wfile.flush()
                return
            self.send_response(status)
            for k, v in headers.items():
                for x in (v if isinstance(v, list) else [v]): self.send_header(k, x)
            self.send_header('X-Frame-Options', 'DENY'); self.end_headers()
            self.wfile.write(body.encode() if isinstance(body, str) else body)
        do_GET = do_POST = serve
    class S(socketserver.ThreadingTCPServer): allow_reuse_address = True; daemon_threads = True
    s = S(('127.0.0.1', port), H); threading.Thread(target=s.serve_forever, daemon=True).start(); return s

hits = defaultdict(int)
def counted(name, headers, body='ok'):
    def route(h, u):
        hits[name] += 1
        return (200, dict({'Content-Type': 'text/plain'}, **headers), body)
    return route
def etag_route(h, u):
    hits['etag'] += 1
    if h.headers.get('If-None-Match') == '"v1"':
        hits['etag304'] += 1
        return (304, {'ETag': '"v1"', 'Cache-Control': 'no-cache'}, '')
    return (200, {'ETag': '"v1"', 'Cache-Control': 'no-cache', 'Content-Type': 'text/plain'}, 'etag-body')
def vary_route(h, u):
    hits['vary'] += 1
    return (200, {'Content-Type': 'text/plain', 'Cache-Control': 'max-age=60', 'Vary': 'X-Test'}, 'vary:' + (h.headers.get('X-Test') or ''))
def page_route(h, u):
    hits['page'] += 1
    return page("<h1 id=t></h1><script>document.getElementById('t').textContent=location.pathname+'|'+document.URL</script>", {'Cache-Control': 'max-age=60'})
def sse(h, u):
    def gen():
        for i in range(3):
            yield ('data: msg%d\n\n' % i).encode(); time.sleep(0.2)
    return ('stream', {'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache'}, gen())
def reset(h, u): hits.clear(); return (200, {'Content-Type': 'text/plain'}, 'ok')

SRI_JS = "window.sriRan = typeof top;"
SRI = 'sha384-' + base64.b64encode(hashlib.sha384(SRI_JS.encode()).digest()).decode()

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
  '/regress': page('<h1 id=t>regress</h1>'),
  '/fetchmeta': lambda h, u: (200, {'Content-Type': 'text/html', 'Cache-Control': 'no-store'}, '<h1 id=t>%s</h1>' % '|'.join(
      h.headers.get(k) or '-' for k in ('Sec-Fetch-Site', 'Sec-Fetch-Mode', 'Sec-Fetch-Dest'))),
  '/staticframe': page(SHOW + "</script><iframe></iframe><script>frames[0].fetch('/who.js').then(r=>r.text()).then(x=>show(x),()=>show('error'))</script>"),
  # a browser offers brotli encoding, the Node relay does not
  '/who.js': lambda h, u: (200, {'Content-Type': 'text/javascript'}, "parent.dep='%s'" % ('DIRECT' if 'zstd' in (h.headers.get('Accept-Encoding') or '') else 'relayed')),
  '/who': lambda h, u: (200, {'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*'}, 'DIRECT' if 'zstd' in (h.headers.get('Accept-Encoding') or '') else 'relayed'),
  # the consent-manager walk that froze news and game sites (bounded here)
  '/cmp': page(SHOW + "const n=window;let r=n,i=0;for(;r&&i<50;i++){if(r===n.top)break;r=r.parent}show('steps:'+i)</script>"),
  # "top" keeps the rewriter busy; the hash is of the original bytes
  '/sri.js': (200, {'Content-Type': 'text/javascript'}, SRI_JS),
  '/lw.js': (200, {'Content-Type': 'text/javascript'}, "'use strict';\nimportScripts('/lw-dep.js');\nconst {location: l} = self;\npostMessage([location.host, self['location'].host, l.host, dep].join(' '))"),
  '/lw-dep.js': (200, {'Content-Type': 'text/javascript'}, "self.dep = location.host"),
  '/w.js': (200, {'Content-Type': 'text/javascript'}, "postMessage('worker-ok')"),
  '/meta': page('<meta http-equiv="refresh" content="0;url=%s/"><p>redirecting</p>' % B),
  '/set': page('<h1 id=t>set</h1>', {'Set-Cookie': ['sid=abc; Path=/; HttpOnly', 'theme=dark; Path=/']}),
  '/jsread': page(SHOW + 'show(document.cookie)</script>'),
  '/echo-cookie': echo,
  '/ls': page(SHOW + "show(localStorage.getItem('k') || (localStorage.setItem('k','A'), 'set'))</script>"),
  '/rt': page(SHOW + "const R={url:document.URL,domain:document.domain,origin:window.origin,"
              "globals:typeof AlloyCodec+typeof AlloyCookies+typeof AlloyJs,hiddenApi:typeof $alloy+Object.keys(window).includes('$alloy'),ts:history.pushState.toString().includes('native code'),"
              "runtimeTag:document.querySelectorAll('script[src*=runtime]').length};"
              "addEventListener('message',e=>{R.selfOrigin=e.origin;show(JSON.stringify(R))});postMessage('self','*')</script>"),
  '/push': page(SHOW + "history.pushState({}, '', '/pushed?x=1'); show('pushed')</script>"),
  '/pm': page(SHOW + "onmessage=e=>show(e.origin+'|'+e.data)</script><iframe src='%s/child'></iframe>" % B),
  '/counts': lambda h, u: (200, {'Content-Type': 'application/json'}, json.dumps(hits)),
  '/reset': reset,
  '/cnt/fresh': counted('fresh', {'Cache-Control': 'max-age=60'}, 'fresh-body'),
  '/cnt/etag': etag_route,
  '/cnt/nostore': counted('nostore', {'Cache-Control': 'no-store'}),
  '/cnt/plain': counted('plain', {}),
  '/cnt/vary': vary_route,
  '/cnt/page': page_route,
  '/sse': sse,
  '/sse-page': page("<h1 id=t>wait</h1><script>const got=[];const es=new EventSource('/sse');es.onmessage=e=>{got.push(e.data);"
                    "if(got.length===3){es.close();document.getElementById('t').textContent=got.join(',')}}</script>"),
  '/ws': page(SHOW + "const out=[];const ws=new WebSocket('ws://127.0.0.1:9003/chat',['p1','p2']);ws.binaryType='arraybuffer';"
              "ws.onmessage=e=>{if(typeof e.data==='string'&&e.data[0]==='{'){out.push(e.data);ws.send('hello')}"
              "else if(e.data==='hello'){out.push('echo');ws.send(new Uint8Array([1,2,3]))}"
              "else{out.push('bin'+e.data.byteLength);ws.close(1000,'done')}};"
              "ws.onclose=e=>{show(JSON.stringify({info:JSON.parse(out[0]),rest:out.slice(1).concat(['closed'+e.code]),url:ws.url,inst:ws instanceof WebSocket,open:WebSocket.OPEN,protocol:ws.protocol}))}</script>"),
  '/jsloc': page(SHOW + "show(JSON.stringify([location.href,window.location.hostname,document.location.origin,top===window,window.top===window.self,parent===window,self.location.pathname]))</script>"),
  '/ext': page('<h1 id=t>x</h1><script src="/ext.js"></script>'),
  '/ext.js': (200, {'Content-Type': 'text/javascript'}, "document.getElementById('t').textContent='ext:'+location.href;"),
  '/nav': page('<h1 id=t>nav</h1><button id=b1 onclick="location.href=\'%s/\'">1</button><button id=b2>2</button><button id=b3>3</button>'
       "<script>document.getElementById('b2').onclick=()=>{top.location='%s/'};"
       "document.getElementById('b3').onclick=()=>{window.location.assign('%s/')}</script>" % (B, B, B)),
  '/bust': page("<h1 id=t>x</h1><script>if (top !== self) { top.location = '%s/' } document.getElementById('t').textContent='stayed'</script>" % B),
  '/evalx': page(SHOW + "show([eval('location.href'), new Function('return location.href')(), (function(){var q=location.pathname; return eval('q')})()].join('|'));"
                 "setTimeout(\"document.title=location.pathname\", 30)</script>"),
  '/dynscript': page("<h1 id=t>x</h1><script>const s=document.createElement('script');"
                     "s.textContent=\"document.getElementById('t').textContent='dyn:'+location.pathname\";document.body.append(s)</script>"),
  '/pmx': page("<h1 id=t>wait</h1><iframe src='%s/pongchild'></iframe><script>onmessage=e=>{if(e.data==='ping'){"
               "document.getElementById('t').textContent=e.origin+'|'+(e.source===document.querySelector('iframe').contentWindow);"
               "e.source.postMessage('pong','%s')}}</script>" % (B, B)),
  '/dyn': page('<h1 id=t>dyn</h1><script>' + """
document.body.insertAdjacentHTML('beforeend', '<a id=dyn href="%(B)s/" target="_top">dyn</a>');
const a = document.createElement('a'); a.id = 'setter'; a.textContent = 'setter'; a.href = '%(B)s/'; document.body.append(a);
document.body.insertAdjacentHTML('beforeend', `<button id=ob onclick="location.href='%(B)s/'">ob</button>`);
</script>""" % {'B': B}),
})
site_b = site(9002, {
  '/who.js': lambda h, u: (200, {'Content-Type': 'text/javascript'}, "parent.dep='%s'" % ('DIRECT' if 'zstd' in (h.headers.get('Accept-Encoding') or '') else 'relayed')),
  '/who': lambda h, u: (200, {'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*'}, 'DIRECT' if 'zstd' in (h.headers.get('Accept-Encoding') or '') else 'relayed'),
  '/': lambda h, u: page('<h1 id=t>Hello from B</h1><a id=back href="%s/">back</a>' % A),
  '/echo-cookie': echo,
  '/redir': (302, {'Location': '/landed', 'Access-Control-Allow-Origin': '*'}, ''),
  '/nocors': (200, {'Content-Type': 'text/plain'}, 'landed'),
  '/landed': (200, {'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*'}, 'landed'),
  '/ls': page(SHOW + "show(localStorage.getItem('k') || 'none')</script>"),
  '/pongchild': page("<script>parent.postMessage('ping','%s');onmessage=e=>{document.title='got:'+e.data+'@'+e.origin}</script>" % A),
  '/child': page("<script>parent.postMessage('hi from child','%s')</script>" % A),
})

# an https site, to check that "//host" requests from it stay on https (needs openssl)
TLS = 'https://127.0.0.1:9443'
beacons = []
def beacon_route(h, u):
    beacons.append(1); return (200, {'Content-Type': 'text/plain'}, 'ok')
tls_ok = bool(shutil.which('openssl'))
if tls_ok:
    d = tempfile.mkdtemp(); crt, key = os.path.join(d, 'c.pem'), os.path.join(d, 'k.pem')
    subprocess.run(['openssl', 'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1', '-subj', '/CN=127.0.0.1',
                    '-keyout', key, '-out', crt], check=True, capture_output=True)
    tls = site(9443, {'/': page('<h1 id=t>secure</h1>'), '/beacon': beacon_route,
                      '/scheme': (200, {'Content-Type': 'text/plain'}, 'https'),
                      '/s.js': (200, {'Content-Type': 'text/javascript'}, "window.sjs='https'")})
    sc = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER); sc.load_cert_chain(crt, key)
    tls.socket = sc.wrap_socket(tls.socket, server_side=True)

wsup = subprocess.Popen(['node', 'test/e2e/ws-echo.js', '9003'], stdout=subprocess.DEVNULL)
env = dict(os.environ, ALLOY_ALLOW_PRIVATE='1', PORT='8080',
           NODE_TLS_REJECT_UNAUTHORIZED='0')  # test certificate is self-signed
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

        print('--- demo UI')
        pg.click('#addr'); pg.keyboard.type('hello world', delay=10)
        check('address bar accepts real keyboard typing', pg.input_value('#addr'), 'hello world')
        pg.keyboard.press('Control+A'); pg.keyboard.press('Backspace')
        check('...and editing keys work', pg.input_value('#addr'), '')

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

        print('--- stage 6 regressions')
        go(A + '/regress', 'regress')
        check('redirect on a cross-origin request does not loop',
              ev("fetch('%s/redir').then(r=>r.text()).catch(e=>'error: '+e.message)" % B), 'landed')
        check('a blob: worker goes through the relay',
              ev("new Promise(ok=>{const s=\"fetch('%s/nocors').then(r=>r.text()).then(postMessage,e=>postMessage('error'))\";"
                 "const w=new Worker(URL.createObjectURL(new Blob([s])));w.onmessage=e=>ok(e.data)})" % B), 'landed')
        check('new Worker(absolute URL) works',
              ev("new Promise(ok=>{try{const w=new Worker('%s/w.js');w.onmessage=e=>ok(e.data);w.onerror=()=>ok('error')}catch(e){ok(e.name)}})" % A), 'worker-ok')
        check('a worker sees the real location, in imported scripts too',
              ev("new Promise(ok=>{const w=new Worker('/lw.js');w.onmessage=e=>ok(e.data);w.onerror=e=>ok('error '+e.message)})"), ' '.join([A.split('//')[1]] * 4))
        check('a page reads it through brackets and destructuring',
              ev("new Promise(ok=>{const s=document.createElement('script');s.textContent=\"const {location:l}=window;window.got=[window['location'].host,l.host].join(' ')\";document.body.append(s);ok(window.got)})"), ' '.join([A.split('//')[1]] * 2))
        check('URLs the browser reports are the real ones',
              ev("fetch('/w.js').then(r=>{const s=document.createElement('script');s.src='/w.js';return [r.url,new Request('/x').url,s.src,navigation.currentEntry.url].join(' ')})"),
              ' '.join([A + '/w.js', A + '/x', A + '/w.js', A + '/regress']))
        check('history borrowed from a blank frame stays in the proxy',
              ev("(()=>{const f=document.createElement('iframe');document.body.append(f);f.contentWindow.history.replaceState.call(history,null,'','/borrowed');const p=$alloy.realHref();history.replaceState(null,'','/regress');f.remove();return p})()"), A + '/borrowed')
        check('a script with an integrity hash still runs',
              ev("new Promise(ok=>{const s=document.createElement('script');s.integrity='%s';s.src='/sri.js';"
                 "s.onload=()=>ok(window.sriRan);s.onerror=()=>ok('blocked');document.body.append(s)})" % SRI), 'object')
        check('FedCM cannot go around the proxy',
              ev("navigator.credentials.get({identity:{providers:[{configURL:'https://idp.invalid/c.json',clientId:'x'}]}}).then(()=>'ran',e=>e.name)"), 'NotSupportedError')
        for how, fill in (('innerHTML', 's.innerHTML=c'), ('appendChild(text)', 's.appendChild(document.createTextNode(c))'),
                          ('append(string)', 's.append(c)'), ('insertBefore(text)', 's.insertBefore(document.createTextNode(c),null)')):
            check('script filled with %s is rewritten' % how,
                  ev("(()=>{const c='window.got=location.pathname';const s=document.createElement('script');window.got='';%s;document.body.append(s);return window.got})()" % fill), '/regress')
        parts = "[a.href,a.origin,a.host,a.pathname,a.search,String(a)]"
        check('a link used as a URL parser describes the real URL',
              ev("(()=>{const a=document.createElement('a');a.href='%s/lib/x.js?v=1';return %s})()" % (B, parts)),
              [B + '/lib/x.js?v=1', B, B_HOST, '/lib/x.js', '?v=1', B + '/lib/x.js?v=1'])
        check('...also for relative links',
              ev("(()=>{const a=document.createElement('a');a.href='/rel';return [a.href,a.origin,a.pathname]})()"), [A + '/rel', A, '/rel'])
        check('...and writing a part keeps it proxied',
              ev("(()=>{const a=document.createElement('a');a.href='%s/one';a.pathname='/two';return [a.href,a.getAttribute('href').includes('/alloy/~/')]})()" % B),
              [B + '/two', True])
        print('--- blank frames must not go around the proxy')
        makes = {'about:blank': "document.body.append(f)", 'javascript:': "f.src='javascript:void 0';document.body.append(f)",
                 'document.write': "document.body.append(f);const x=f.contentDocument;x.open();x.write('<body></body>');x.close()",
                 'innerHTML': "const b=document.createElement('div');document.body.append(b);b.innerHTML='<iframe></iframe>';f=b.firstChild",
                 'nested': "document.body.append(f);const inner=f.contentDocument.createElement('iframe');f.contentDocument.body.append(inner);f=inner"}
        for how, make in makes.items():
            frame = "let f=document.createElement('iframe');%s;const w=f.contentWindow,d=f.contentDocument;" % make
            script = lambda url: ev("new Promise(ok=>{window.dep='';%sconst s=d.createElement('script');s.src='%s';"
                                    "s.onload=()=>ok(window.dep||window.top.dep||w.parent.dep);s.onerror=()=>ok('error');d.body.append(s)})" % (frame, url))
            fetched = lambda url: ev("(()=>{window.dep='';%sreturn w.fetch('%s').then(r=>r.text(),e=>'error')})()" % (frame, url))
            if how != 'nested':
                check('%s: script by full URL' % how, script(B + '/who.js'), 'relayed')
                check('%s: script by path' % how, script('/who.js'), 'relayed')
            check('%s: fetch' % how, fetched(B + '/who'), 'relayed')
        loaded = lambda setup, expr: ev("new Promise(ok=>{const f=document.createElement('iframe');%s;f.onload=()=>{const w=f.contentWindow;ok(%s)};document.body.append(f)})" % (setup, expr))
        check('a srcdoc frame keeps its own service worker control',
              loaded("f.srcdoc='<p>x</p>'", "!!w.navigator.serviceWorker.controller"), True)
        check('a frame with a real page is left alone',
              loaded("f.src='/_/frame'", "[w.fetch===window.fetch,!!w.document.querySelector('meta[http-equiv]')]"), [False, False])
        check('a request nobody hooks is blocked, not leaked',
              ev("new Promise(ok=>{const f=document.createElement('iframe');document.body.append(f);const d=f.contentDocument;"
                 "d.addEventListener('securitypolicyviolation',()=>ok('blocked'));d.body.innerHTML='<img src=\"%s/x.png\">';setTimeout(()=>ok('sent'),1500)})" % B), 'blocked')
        check('a site cannot replace the service worker',
              ev("navigator.serviceWorker.register('/sw.js').then(()=>'registered',e=>e.name)"), 'SecurityError')
        check('history URL built from the proxy origin is accepted',
              ev("(()=>{const w=window;const {location:l}=w;history.replaceState({},'',l.origin+'/kept');return document.URL})()"), A + '/kept')

        go(A + '/cmp', 'steps:'); check('walking parents up to w.top terminates', txt(), 'steps:0')

        go(A + '/staticframe', 'parent.dep'); check('empty frame in the page markup, used by number', 'relayed' in txt(), True)

        # Epoxy checks certificates itself and rightly refuses the self-signed one used here
        if tls_ok and os.environ.get('ALLOY_TRANSPORT') != 'wisp':
            print('--- "//" requests from an https page')
            go(TLS + '/', 'secure')
            rel = TLS[len('https:'):]
            for how, url in (('//host', rel), ('http://host', 'http:' + rel)):
                check('fetch %s is upgraded' % how, ev("fetch('%s/scheme').then(r=>r.text(),()=>'error')" % url), 'https')
            check('XHR //host', ev("new Promise(ok=>{const x=new XMLHttpRequest();x.open('GET','%s/scheme');x.onloadend=()=>ok(x.responseText);x.send()})" % rel), 'https')
            check('script //host', ev("new Promise(ok=>{const s=document.createElement('script');s.src='%s/s.js';s.onload=()=>ok(window.sjs);s.onerror=()=>ok('error');document.body.append(s)})" % rel), 'https')
            ev("navigator.sendBeacon('%s/beacon','x')" % rel); time.sleep(1.5)
            check('sendBeacon //host arrives', len(beacons), 1)

        go(A + '/fetchmeta', 'navigate'); check('a page load is labelled like a real one', txt(), 'none|navigate|document')
        go(B + '/', 'from B'); go(A + '/fetchmeta', 'navigate')
        check('a typed address does not look like it came from the last site', txt(), 'none|navigate|document')
        check('...and so is a same-origin fetch',
              ev("fetch('/fetchmeta',{method:'POST',body:'x'}).then(r=>r.text())"), '<h1 id=t>same-origin|cors|empty</h1>')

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
        check('no engine globals leak', info['globals'], 'undefinedundefinedundefined')
        check('$alloy exists but is not enumerable', info['hiddenApi'], 'objectfalse')
        check('patched functions look native', info['ts'], True)
        check('runtime script tag removed', info['runtimeTag'], 0)
        go(A + '/push', 'pushed')
        check('history.pushState maps to real URL', pg.evaluate('view.url'), A + '/pushed?x=1')
        go(A + '/pm', 'hi from child')
        check('postMessage: delivered, and event.origin is the real sender', txt(), B + '|hi from child')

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

        print('--- stage 4: page JavaScript')
        go(A + '/jsloc', 'http')
        check('inline script sees real location/top/parent', json.loads(txt()), [A + '/jsloc', '127.0.0.1', A, True, True, True, '/jsloc'])
        go(A + '/ext', 'ext:'); check('external script sees real location', txt(), 'ext:' + A + '/ext')
        go(A + '/dynscript', 'dyn:'); check('script created at run time is rewritten', txt(), 'dyn:/dynscript')
        go(A + '/evalx', '|'); time.sleep(0.3)
        check('eval / new Function see real location', txt(), '|'.join([A + '/evalx', A + '/evalx', '/evalx']))
        check('setTimeout(string) is rewritten', pg.frames[1].title(), '/evalx')
        for btn, how in (('b1', 'inline onclick handler'), ('b2', 'top.location = ...'), ('b3', 'window.location.assign(...)')):
            go(A + '/nav', 'nav'); fr.locator('#' + btn).click(); fr.locator('#t:has-text("from B")').wait_for(timeout=5000)
            check(how + ' navigates inside the proxy', (inproxy(), pg.url, addr()), (True, 'http://localhost:8080/', B + '/'))
        go(A + '/dyn', 'dyn'); fr.locator('#ob').click(); fr.locator('#t:has-text("from B")').wait_for(timeout=5000)
        check('onclick in innerHTML markup is rewritten', (inproxy(), addr()), (True, B + '/'))
        go(A + '/bust', 'stayed'); time.sleep(1)
        check('frame-busting does nothing (page thinks it is top)', (pg.evaluate('view.url'), txt()), (A + '/bust', 'stayed'))
        go(A + '/pmx', '|')
        check('cross-frame postMessage: real sender origin and source', txt(), B + '|true')
        time.sleep(0.5)
        check('...and the reply reaches the child from the real parent', pg.frames[2].title(), 'got:pong@' + A)

        print('--- stage 5: WebSocket, cache, streaming')
        go(A + '/ws', 'closed')
        r = json.loads(txt())
        check('WebSocket handshake carries the page origin', r['info']['origin'], A)
        check('...and all cookies from the jar, HttpOnly included', 'sid=abc' in r['info']['cookie'] and 'theme=dark' in r['info']['cookie'], True)
        check('...subprotocol negotiated', (r['info']['protocol'], r['protocol']), ('p2', 'p2'))
        check('text echo, binary echo and clean close', r['rest'], ['echo', 'bin3', 'closed1000'])
        check('ws.url is the real URL; instanceof WebSocket', (r['url'], r['inst'], r['open']), ('ws://127.0.0.1:9003/chat', True, 1))
        go(A + '/sse-page', 'msg0'); check('server-sent events stream through the proxy', txt(), 'msg0,msg1,msg2')

        go(A + '/jsread', 'theme')
        def counts(): return ev("fetch('/counts').then(r=>r.json())")
        def get(path, opts='{}'): return ev("fetch('%s', %s).then(r=>r.text())" % (path, opts))
        ev("fetch('/reset')")
        get('/cnt/fresh'); b2 = get('/cnt/fresh')
        check('max-age response is served from cache the 2nd time', (counts()['fresh'], b2), (1, 'fresh-body'))
        get('/cnt/fresh', "{cache:'reload'}")
        check('cache: reload bypasses the cache', counts()['fresh'], 2)
        get('/cnt/fresh', "{cache:'force-cache'}")
        check('cache: force-cache never goes to the network', counts()['fresh'], 2)
        bodies = [get('/cnt/etag') for _ in range(3)]
        c = counts()
        check('ETag: revalidated each time but answered by 304 from cache', (c['etag'], c['etag304'], bodies), (3, 2, ['etag-body'] * 3))
        get('/cnt/nostore'); get('/cnt/nostore'); get('/cnt/plain'); get('/cnt/plain')
        c = counts()
        check('no-store and header-less responses are never cached', (c['nostore'], c['plain']), (2, 2))
        v = [get('/cnt/vary', "{headers:{'x-test':'1'}}"), get('/cnt/vary', "{headers:{'x-test':'1'}}"), get('/cnt/vary', "{headers:{'x-test':'2'}}")]
        check('Vary: a different header value is a different response', (counts()['vary'], v), (2, ['vary:1', 'vary:1', 'vary:2']))
        ev("fetch('/cnt/fresh',{method:'POST'})")
        check('POST is never cached', counts()['fresh'], 3)
        go(A + '/cnt/page', 'cnt/page'); first = txt()
        go(A + '/jsread', 'theme'); go(A + '/cnt/page', 'cnt/page')
        check('cached HTML is re-rewritten on every load (runtime still injected)', (counts()['page'], txt(), first), (1, '/cnt/page|' + A + '/cnt/page', '/cnt/page|' + A + '/cnt/page'))
        b.close()
finally:
    srv.terminate(); wsup.terminate(); site_a.shutdown(); site_b.shutdown()
print('\n%d failed: %s' % (len(fails), fails) if fails else '\nall passed')
raise SystemExit(1 if fails else 0)
