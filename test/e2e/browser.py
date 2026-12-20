import subprocess, time, threading, http.server, socketserver, sys
from playwright.sync_api import sync_playwright

# fake "internet" site on 9001 (same machine, so ALLOY_ALLOW_PRIVATE=1)
class H(http.server.BaseHTTPRequestHandler):
    def log_message(self,*a): pass
    def do_GET(self):
        routes = {
          '/': ('text/html', b'<h1 id=t>Hello from upstream</h1><img id=i src="/logo.svg"><a id=l href="page2?x=1">next</a><script src="/app.js"></script>'),
          '/logo.svg': ('image/svg+xml', b'<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>'),
          '/app.js': ('text/javascript', b'document.title="script-ran";'),
          '/page2': ('text/html', b'<h1 id=t>Page two</h1>'),
          '/go': (None, None),
        }
        if self.path == '/go':
            self.send_response(302); self.send_header('Location','/page2'); self.end_headers(); return
        p = self.path.split('?')[0]
        if p in routes:
            ct, body = routes[p]; self.send_response(200); self.send_header('Content-Type',ct)
            self.send_header('X-Frame-Options','DENY'); self.end_headers(); self.wfile.write(body)
        else:
            self.send_response(404); self.end_headers()
srv = socketserver.TCPServer(('127.0.0.1',9001),H); srv.allow_reuse_address=True
threading.Thread(target=srv.serve_forever,daemon=True).start()

env = dict(__import__('os').environ, ALLOY_ALLOW_PRIVATE='1', PORT='8080')
p = subprocess.Popen(['node','demo/server.js'], env=env); time.sleep(1)
try:
    with sync_playwright() as pw:
        b = pw.chromium.launch(); pg = b.new_page()
        pg.on('console', lambda m: print('console:', m.text))
        pg.goto('http://localhost:8080/'); pg.wait_for_function("document.getElementById('status').textContent==='ready'", timeout=10000)
        pg.fill('#addr','http://127.0.0.1:9001/'); pg.click('#go')
        fr = pg.frame_locator('#view')
        fr.locator('#t').wait_for(timeout=10000)
        print('heading:', fr.locator('#t').inner_text())
        time.sleep(0.5)
        print('img loaded:', fr.locator('#i').evaluate('i=>i.naturalWidth'))
        print('title (script ran):', pg.frames[1].title())
        fr.locator('#l').click(); time.sleep(1)
        print('after click:', fr.locator('#t').inner_text(), '| addr:', pg.input_value('#addr'))
        pg.fill('#addr','http://127.0.0.1:9001/go'); pg.click('#go'); time.sleep(1.5)
        print('after redirect:', fr.locator('#t').inner_text(), '| addr:', pg.input_value('#addr'))
        b.close()
finally:
    p.terminate(); srv.shutdown()
