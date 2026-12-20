"""Real-browser end-to-end test for Alloy (needs: pip install playwright && playwright install chromium)."""
import os, subprocess, threading, time, http.server, socketserver
from urllib.parse import urlparse, parse_qs
from playwright.sync_api import sync_playwright

def site(port, pages):
    class H(http.server.BaseHTTPRequestHandler):
        def log_message(self, *a): pass
        def do_GET(self):
            u = urlparse(self.path)
            if u.path == '/go':
                self.send_response(302); self.send_header('Location', '/page2'); self.end_headers(); return
            if u.path == '/search':
                body = ('<h1 id=t>query=%s</h1>' % parse_qs(u.query).get('q', [''])[0]).encode()
            elif u.path in pages:
                body = pages[u.path].encode()
            else:
                self.send_response(404); self.end_headers(); return
            ctype = 'image/svg+xml' if u.path.endswith('.svg') else 'text/javascript' if u.path.endswith('.js') else 'text/html'
            self.send_response(200); self.send_header('Content-Type', ctype)
            self.send_header('X-Frame-Options', 'DENY'); self.end_headers(); self.wfile.write(body)
    class S(socketserver.ThreadingTCPServer): allow_reuse_address = True
    s = S(('127.0.0.1', port), H); threading.Thread(target=s.serve_forever, daemon=True).start(); return s

A, B = 9001, 9002
site_a = site(A, {
  '/': '<h1 id=t>Hello from A</h1><img id=i src="/logo.svg"><a id=l href="page2?x=1">next</a>'
       '<a id=x href="http://127.0.0.1:%d/" target="_top">to B</a>'
       '<form id=f action="http://127.0.0.1:%d/search" method="get"><input name=q value=cats><button id=sub>go</button></form>'
       '<script src="/app.js"></script>' % (B, A),
  '/logo.svg': '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
  '/app.js': 'document.title="script-ran";',
  '/page2': '<h1 id=t>Page two</h1>',
  '/meta': '<meta http-equiv="refresh" content="0;url=http://127.0.0.1:%d/"><p>redirecting</p>' % B,
})
site_b = site(B, {'/': '<h1 id=t>Hello from B</h1><a id=back href="http://127.0.0.1:%d/">back</a>' % A})

env = dict(os.environ, ALLOY_ALLOW_PRIVATE='1', PORT='8080')
srv = subprocess.Popen(['node', 'demo/server.js'], env=env); time.sleep(1)
fails = []
def check(name, got, want):
    ok = got == want
    print(('PASS ' if ok else 'FAIL ') + name + ('' if ok else f'  got={got!r} want={want!r}'))
    if not ok: fails.append(name)

try:
    with sync_playwright() as pw:
        b = pw.chromium.launch(); pg = b.new_page()
        pg.goto('http://localhost:8080/')
        pg.wait_for_function("document.getElementById('status').textContent==='ready'", timeout=10000)
        fr = pg.frame_locator('#view')
        def go(u): pg.fill('#addr', u); pg.click('#go')
        def addr(): time.sleep(0.8); return pg.input_value('#addr')
        def inproxy(): return '/alloy/~/' in pg.evaluate("document.getElementById('view').contentWindow.location.pathname")

        go('http://127.0.0.1:%d/' % A); fr.locator('#t').wait_for(timeout=10000)
        check('page loads', fr.locator('#t').inner_text(), 'Hello from A')
        time.sleep(0.5)
        check('root-relative image loads', fr.locator('#i').evaluate('i=>i.naturalWidth'), 10)
        check('script ran', pg.frames[1].title(), 'script-ran')

        fr.locator('#l').click(); fr.locator('#t:has-text("Page two")').wait_for(timeout=5000)
        check('relative link', addr(), 'http://127.0.0.1:%d/page2?x=1' % A)

        go('http://127.0.0.1:%d/' % A); fr.locator('#t:has-text("from A")').wait_for(timeout=5000)
        fr.locator('#x').click(); fr.locator('#t:has-text("from B")').wait_for(timeout=5000)
        check('cross-origin link with target=_top stays in the frame', pg.url, 'http://localhost:8080/')
        check('...and in the proxy', inproxy(), True)
        check('...and address bar shows the real URL', addr(), 'http://127.0.0.1:%d/' % B)

        fr.locator('#back').click(); fr.locator('#t:has-text("from A")').wait_for(timeout=5000)
        check('link back to A', addr(), 'http://127.0.0.1:%d/' % A)

        fr.locator('#sub').click(); fr.locator('#t:has-text("query=cats")').wait_for(timeout=5000)
        check('GET form with absolute action', addr(), 'http://127.0.0.1:%d/search?q=cats' % A)

        go('http://127.0.0.1:%d/meta' % A); fr.locator('#t:has-text("from B")').wait_for(timeout=8000)
        check('meta refresh to another site', inproxy(), True)

        go('http://127.0.0.1:%d/go' % A); fr.locator('#t:has-text("Page two")').wait_for(timeout=5000)
        check('http redirect', addr(), 'http://127.0.0.1:%d/page2' % A)
        b.close()
finally:
    srv.terminate(); site_a.shutdown(); site_b.shutdown()
print('\n%d failed' % len(fails) if fails else '\nall passed')
raise SystemExit(1 if fails else 0)
