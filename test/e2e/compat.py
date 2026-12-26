"""Stage 6: real-world site-compatibility suite for Alloy.

    pip install playwright && playwright install chromium
    python3 test/e2e/compat.py                    # full matrix
    python3 test/e2e/compat.py --only wikipedia   # match on name, category or URL
    python3 test/e2e/compat.py --url https://example.org
    python3 test/e2e/compat.py --list

Every site is loaded twice, directly and through Alloy, so that errors the site has
anyway are separated from errors Alloy causes. Output goes to compat-report/:
report.md (read this), report.json (every event) and screenshots/.
It only records; it does not judge whether a feature such as login works.
"""
import argparse, json, os, re, shutil, signal, socket, subprocess, sys, tempfile, time, traceback
import urllib.request
from collections import Counter, defaultdict
from urllib.parse import urljoin, urlsplit
from playwright.sync_api import sync_playwright

ROOT = os.path.dirname(os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

# (name, category, url, selector that proves the page really rendered)
SITES = [
    ('example',           'static',    'https://example.com/', 'h1, p'),
    ('hackernews',        'static',    'https://news.ycombinator.com/', '.athing'),
    ('mdn',               'docs',      'https://developer.mozilla.org/en-US/docs/Web/JavaScript', 'main h1'),
    ('python-docs',       'docs',      'https://docs.python.org/3/', '.body h1'),
    ('wikipedia-portal',  'redirects', 'https://www.wikipedia.org/', '#searchInput'),
    ('wikipedia-bare',    'redirects', 'https://wikipedia.org/', '#searchInput'),
    ('wikipedia-main',    'redirects', 'https://en.wikipedia.org/', '#firstHeading, #mp-upper'),
    ('wikipedia-article', 'content',   'https://en.wikipedia.org/wiki/Proxy_server', '#firstHeading'),
    ('github-repo',       'app',       'https://github.com/NotAbdullahHD/Alloy', 'article.markdown-body'),
    ('gitlab',            'app',       'https://gitlab.com/explore', 'main'),
    ('stackoverflow',     'app',       'https://stackoverflow.com/questions', '#questions, .s-post-summary'),
    ('npm',               'app',       'https://www.npmjs.com/package/ws', '#readme, h1'),
    ('pypi',              'app',       'https://pypi.org/project/playwright/', '.package-header__name, main h1'),
    ('duckduckgo',        'search',    'https://duckduckgo.com/?q=service+worker', '[data-testid=result], .result'),
    ('bing',              'search',    'https://www.bing.com/search?q=service+worker', '#b_results .b_algo'),
    ('google',            'search',    'https://www.google.com/', 'textarea[name=q], input[name=q]'),
    ('youtube',           'media',     'https://www.youtube.com/', 'ytd-app, ytm-app'),
    ('youtube-watch',     'media',     'https://www.youtube.com/watch?v=jNQXAC9IVRw', 'video'),
    ('twitch',            'media',     'https://www.twitch.tv/directory', 'main'),
    ('soundcloud',        'media',     'https://soundcloud.com/discover', '#content'),
    ('reddit',            'social',    'https://www.reddit.com/', 'shreddit-app, #siteTable'),
    ('x',                 'social',    'https://x.com/', '#react-root main, [data-testid=loginButton]'),
    ('discord',           'social',    'https://discord.com/login', 'input[name=email]'),
    ('instagram',         'social',    'https://www.instagram.com/', 'input[name=username], input[name=email], main'),
    ('tiktok',            'social',    'https://www.tiktok.com/explore', '#app, #main-content-explore_page'),
    ('bbc',               'news',      'https://www.bbc.com/news', 'main h2'),
    ('cnn',               'news',      'https://edition.cnn.com/', '.container__headline, h2'),
    ('amazon',            'commerce',  'https://www.amazon.com/', '#nav-logo, #twotabsearchtextbox'),
    ('ebay',              'commerce',  'https://www.ebay.com/', '#gh-ac'),
    ('react-dev',         'spa',       'https://react.dev/', 'main h1'),
    ('vue-docs',          'spa',       'https://vuejs.org/guide/introduction.html', 'main h1'),
    ('excalidraw',        'spa',       'https://excalidraw.com/', 'canvas'),
    ('monaco',            'workers',   'https://microsoft.github.io/monaco-editor/playground.html', '.monaco-editor'),
    ('squoosh',           'workers',   'https://squoosh.app/', 'input[type=file]'),
    ('websocket-echo',    'websocket', 'https://websocket.org/tools/websocket-echo-server/', 'main'),
    ('coolmathgames',     'games',     'https://www.coolmathgames.com/', 'main, #main-content'),
    ('crazygames',        'games',     'https://www.crazygames.com/', 'main, #__next'),
]

CHALLENGE = re.compile(r'just a moment|attention required|verify (that )?you are (a )?human|unusual traffic|'
                       r'are you a robot|captcha|access denied|enter the characters you see', re.I)


# ---------- URL and message helpers ----------

def decode_proxied(url, origin):
    """http://localhost:8090/alloy/~/https:host/path -> https://host/path, else None."""
    prefix = origin + '/alloy/~/'
    if not url.startswith(prefix):
        return None
    m = re.match(r'(https?):([^/?#]+)(.*)$', url[len(prefix):], re.S)
    if not m:
        return None
    tail = m.group(3)
    return m.group(1) + '://' + m.group(2) + (tail if tail.startswith('/') else '/' + tail)


def real_url(url, origin, frame_url=''):
    """The real-web URL behind any URL the browser saw."""
    if not origin:
        return url
    real = decode_proxied(url, origin)
    if real:
        return real
    if url.startswith(origin + '/') and not url.startswith(origin + '/alloy/'):
        ctx = decode_proxied(frame_url, origin)  # "/logo.png" requested by a proxied page
        if ctx:
            return urljoin(ctx, url[len(origin):])
    return url


def scrub(text, origin):
    """Replace proxied URLs inside free text with the real ones."""
    if not origin:
        return text
    return re.sub(re.escape(origin) + r'/alloy/~/(https?):', r'\1://', text)


def signature(kind, text):
    """Collapse the parts that differ between two loads of the same error."""
    text = re.sub(r'(https?://[^\s?#\'")]+)[?#][^\s\'")]*', r'\1', text)  # query strings
    text = re.sub(r'\b[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\b', '<uuid>', text, flags=re.I)
    text = re.sub(r'\b[0-9a-f]{8,}\b', '<hash>', text, flags=re.I)
    text = re.sub(r'\d+', 'N', text)
    return kind + ': ' + text[:300]


# ---------- one page load ----------

class Recorder:
    """Collects everything that goes wrong in one browser context."""

    def __init__(self, origin):
        self.origin = origin          # proxy origin, or None for the direct baseline
        self.events = []              # {kind, text, sig, ...}
        self.signals = defaultdict(set)
        self.documents = Counter()    # real URL -> number of document requests
        self.doc_status = None
        self.engine_responses = []    # 502s, bodies read after the page settles

    def add(self, kind, text, key=None, **extra):
        if len(self.events) < 2000:
            text = scrub(str(text), self.origin)[:6000 if kind == 'freeze' else 2000]
            self.events.append(dict(kind=kind, text=text, sig=signature(kind, scrub(key or text, self.origin)), **extra))

    def attach(self, ctx, page):
        self.page = page
        ctx.on('console', self.on_console)
        ctx.on('request', self.on_request)
        ctx.on('response', self.on_response)
        ctx.on('requestfailed', self.on_failed)
        ctx.on('page', lambda p: self.watch(p, popup=p != page))
        self.watch(page)

    def watch(self, page, popup=False):
        if popup:
            self.signals['popups'].add(real_url(page.url, self.origin))
        page.on('pageerror', lambda e: self.add('exception', e.stack or e.message, key=e.message))
        page.on('crash', lambda _: self.add('crash', 'renderer crashed'))
        page.on('worker', lambda w: self.signals['workers'].add(real_url(w.url, self.origin)))
        page.on('websocket', self.on_websocket)
        page.on('framenavigated', self.on_navigated)

    def on_console(self, msg):
        if msg.type not in ('error', 'warning'):
            return
        where = (msg.location or {}).get('url', '')
        kind = 'console' if msg.type == 'error' else 'warning'
        text = msg.text
        if text.startswith('Failed to load resource'):
            return  # already recorded, with its URL, as an http or netfail event
        self.add(kind, text, key=text + ' @ ' + real_url(where, self.origin), at=real_url(where, self.origin))

    def frame_url(self, req):
        try:
            return req.frame.url
        except Exception:  # service-worker requests have no frame
            return ''

    def is_top_document(self, req):
        if req.resource_type != 'document':
            return False
        try:
            f = req.frame
        except Exception:
            return False
        # through the proxy the site lives in the demo's iframe; directly it is the main frame
        depth = 0
        while f.parent_frame:
            f, depth = f.parent_frame, depth + 1
        return depth == (1 if self.origin else 0)

    def outside_proxy(self, url):
        return bool(self.origin) and url.startswith(('http://', 'https://')) and not url.startswith(self.origin + '/')

    def on_request(self, req):
        if self.outside_proxy(req.url) and req.service_worker:
            self.add('leak', 'service worker fetched directly, not through the relay: ' + req.url)
        if self.is_top_document(req):
            url = real_url(req.url, self.origin)
            if not (self.origin and req.url.startswith(self.origin + '/') and url == req.url):
                self.documents[url] += 1

    def on_response(self, res):
        req = res.request
        if self.outside_proxy(res.url) and not req.service_worker and not res.from_service_worker:
            self.add('leak', 'page request bypassed the service worker: ' + res.url)
        if req.service_worker:
            return  # the page-level response is the one that matters
        url = real_url(res.url, self.origin, self.frame_url(req))
        if self.is_top_document(req) and not url.startswith((self.origin or '\0') + '/'):
            self.doc_status = res.status
        if req.resource_type == 'script' and res.status < 300 and 'text/html' in res.headers.get('content-type', ''):
            self.add('http', 'HTML served where a script was expected: ' + url, url=url, type='script')
        if res.status >= 400:
            self.add('http', '%d %s %s' % (res.status, req.method, url), key='%d %s' % (res.status, url),
                     url=url, status=res.status, type=req.resource_type)
        if res.status == 502 and self.origin:
            self.engine_responses.append((res, url))

    def on_failed(self, req):
        url = real_url(req.url, self.origin, self.frame_url(req))
        why = req.failure or 'unknown'
        # aborts are normal when a page navigates or cancels its own fetch
        kind = 'aborted' if 'ERR_ABORTED' in why else 'netfail'
        self.add(kind, '%s %s %s' % (why, req.method, url), key=why + ' ' + url, url=url, type=req.resource_type)

    def on_websocket(self, ws):
        url = ws.url
        if self.origin:
            host = urlsplit(self.origin).netloc
            if urlsplit(url).netloc != host:
                self.add('leak', 'WebSocket opened directly, not through the relay: ' + url)
        self.signals['websockets'].add(url.split('?')[0])
        ws.on('socketerror', lambda e: self.add('netfail', 'WebSocket error %s %s' % (e, url)))

    def on_navigated(self, frame):
        if not self.origin:
            return
        url = frame.url
        if not url.startswith(('http://', 'https://')):
            return
        if frame == self.page.main_frame and url.rstrip('/') != self.origin:
            self.add('escape', 'the whole tab left the proxy UI: ' + url)
        elif not url.startswith(self.origin + '/'):
            self.add('escape', 'a frame left the proxy: ' + url)

    def finish(self):
        for res, url in self.engine_responses[:30]:
            try:
                body = res.text()
            except Exception:
                continue
            if body.startswith('Alloy:'):
                self.add('engine', body[:600] + ' <- ' + url, key=body[:200], url=url)
        for url, n in self.documents.items():
            if n >= 5:
                self.add('loop', 'document requested %d times: %s' % (n, url), key=url)


class Debugger:
    """Attached before navigation, because a busy renderer no longer accepts a new debugger."""

    def __init__(self, ctx, page, origin):
        self.page, self.origin, self.paused, self.probing, self.starts = page, origin, [], False, {}
        self.cdp = ctx.new_cdp_session(page)
        self.cdp.on('Debugger.paused', self.on_paused)
        self.cdp.on('Debugger.scriptParsed', lambda s: self.starts.__setitem__(s['scriptId'], (s['startLine'], s['startColumn'])))
        self.cdp.send('Debugger.enable')
        self.cdp.send('Debugger.setBreakpointsActive', {'active': False})  # ignore "debugger;"

    def on_paused(self, event):
        if self.probing:
            self.paused.append(event)
        else:
            self.cdp.send('Debugger.resume')

    def frozen_stack(self):
        """None if the page still answers, otherwise the JavaScript it is busy running."""
        try:
            self.page.wait_for_function('1', timeout=8000)
            return None
        except Exception:
            pass
        frames = []
        try:
            self.probing = True
            self.cdp.send('Debugger.pause')
            for _ in range(50):
                if self.paused:
                    break
                self.page.wait_for_timeout(100)
            for f in (self.paused[0]['callFrames'] if self.paused else [])[:12]:
                loc = f['location']
                line, col, code = loc['lineNumber'], loc.get('columnNumber', 0), ''
                try:
                    text = self.cdp.send('Debugger.getScriptSource', {'scriptId': loc['scriptId']})['scriptSource']
                    first_line, first_col = self.starts.get(loc['scriptId'], (0, 0))
                    at = col - first_col if line == first_line else col
                    code = text.split('\n')[line - first_line][max(0, at - 150):at + 150]
                except Exception:
                    pass
                frames.append('%s (%s:%d:%d) %s' % (f.get('functionName') or '<anonymous>',
                                                    scrub(f.get('url', ''), self.origin), line + 1, col, code))
        except Exception as e:
            frames.append('could not read the stack: ' + str(e).split('\n')[0])
        return frames or ['no JavaScript was running (renderer busy elsewhere)']


def load(browser, url, selector, args, origin=None, shot=None):
    """Load one URL in a clean context. Returns what was seen."""
    ctx = browser.new_context(viewport={'width': 1280, 'height': 800}, locale='en-US',
                              user_agent=args.user_agent, ignore_https_errors=False)
    out = dict(rendered=False, title='', text_length=0, elements=0, final_url='', nav_error=None, blocked=False)
    rec = Recorder(origin)
    ms = int(args.timeout * 1000)
    try:
        page = ctx.new_page()
        rec.attach(ctx, page)
        debugger = Debugger(ctx, page, origin)
        frame = None
        try:
            if origin:
                page.goto(origin + '/', timeout=ms)
                page.wait_for_function("document.getElementById('status').textContent==='ready'", timeout=ms)
                page.fill('#addr', url)
                page.click('#go')
                frame = page.query_selector('#view').content_frame()
                frame.wait_for_url(lambda u: u.startswith(origin + '/alloy/~/'), timeout=ms, wait_until='domcontentloaded')
            else:
                frame = page.main_frame
                page.goto(url, timeout=ms, wait_until='domcontentloaded')
            frame.wait_for_selector(selector, state='attached', timeout=ms)
            out['rendered'] = True
        except Exception as e:
            out['nav_error'] = scrub(str(e).split('\n')[0], origin)[:400]
        page.wait_for_timeout(int(args.settle * 1000))  # late scripts, lazy requests, redirects

        stuck = debugger.frozen_stack()
        if stuck:
            rec.add('freeze', 'page froze. Stack: ' + '  <-  '.join(stuck), key='freeze')
            out['frozen'] = stuck
            out['rendered'] = False
            out['events'], out['signals'] = rec.events, {}
            out['status'] = rec.doc_status
            return out  # a frozen tab cannot be inspected; the child process exit cleans up
        # the frame may have been replaced or be mid-navigation
        if origin:
            handle = page.query_selector('#view')
            frame = handle.content_frame() if handle else None
        if frame:
            try:
                if not out['rendered']:
                    out['rendered'] = frame.query_selector(selector) is not None
                info = frame.evaluate("""() => ({title: document.title,
                    text: (document.body && document.body.innerText || '').trim(),
                    elements: document.getElementsByTagName('*').length})""")
                out.update(title=info['title'], text_length=len(info['text']), elements=info['elements'],
                           final_url=real_url(frame.url, origin))
                short = len(info['text']) < 2500
                out['blocked'] = bool(CHALLENGE.search(info['title']) or (short and CHALLENGE.search(info['text'])))
            except Exception as e:
                rec.add('harness', 'could not inspect the page: ' + str(e).split('\n')[0])
        if shot:
            try:
                page.screenshot(path=shot, timeout=10000)
            except Exception:
                pass
        rec.finish()
    finally:
        if not out.get('frozen'):
            ctx.close()
    out['status'] = rec.doc_status
    if rec.doc_status in (403, 429) and not out['rendered']:
        out['blocked'] = True
    out['events'] = rec.events
    out['signals'] = {k: sorted(v)[:20] for k, v in rec.signals.items()}
    return out


# ---------- verdicts ----------

NOISE = ('warning', 'aborted')  # recorded in report.json, never affect the verdict


def judge(proxy, direct):
    """Returns (verdict, reasons, events that only happen through Alloy)."""
    known = {e['sig'] for e in direct['events']} if direct else set()
    # a URL that also fails without the proxy is not Alloy's fault, even if it fails differently
    dead = {e['url'].split('?')[0] for e in direct['events']
            if e['kind'] in ('http', 'netfail')} if direct else set()
    new = [e for e in proxy['events'] if e['sig'] not in known and e['kind'] not in NOISE
           and not (e.get('url') and e['url'].split('?')[0] in dead)]
    kinds = {e['kind'] for e in new}
    hard = [k for k in ('freeze', 'loop', 'escape', 'crash') if k in kinds]
    if any('TOO_MANY_REDIRECTS' in e['text'] for e in new):
        hard.append('redirect loop')
    if hard:
        return 'FAIL', hard, new
    baseline_bad = direct is not None and (not direct['rendered'] or direct['blocked'])
    if not proxy['rendered'] or proxy['blocked']:
        if baseline_bad:
            return 'SKIP', ['direct load fails too (site down, selector stale or bot check)'], new
        if proxy['blocked']:
            return 'BLOCKED', ['bot check or access denied through the proxy only'], new
        return 'FAIL', ['expected element never appeared'], new
    reasons = ['%d new %s' % (n, k) for k, n in Counter(e['kind'] for e in new).most_common()]
    if direct and direct['rendered'] and direct['text_length'] > 500 and proxy['text_length'] < direct['text_length'] * 0.3:
        reasons.append('page has under 30% of the direct load\'s text')
    return ('DEGRADED' if reasons else 'PASS'), reasons, new


# ---------- report ----------

def cell(text):
    return str(text).replace('|', '\\|').replace('\n', ' ').replace('`', "'")


def write_report(results, out_dir, args):
    with open(os.path.join(out_dir, 'report.json'), 'w', encoding='utf-8') as f:
        json.dump({'generated': time.strftime('%Y-%m-%dT%H:%M:%S'), 'settings': vars(args), 'sites': results},
                  f, indent=1)
    tally = Counter(r['verdict'] for r in results)
    md = ['# Alloy compatibility report', '', time.strftime('%Y-%m-%d %H:%M'), '',
          ' · '.join('%s: %d' % (k, tally[k]) for k in ('PASS', 'DEGRADED', 'FAIL', 'BLOCKED', 'SKIP', 'HANG', 'ERROR') if tally[k]),
          '', '| Site | Category | Verdict | Why |', '|---|---|---|---|']
    order = ['FAIL', 'HANG', 'ERROR', 'BLOCKED', 'DEGRADED', 'SKIP', 'PASS']
    ranked = sorted(results, key=lambda r: order.index(r['verdict']))
    md += ['| %s | %s | %s | %s |' % (r['name'], r['category'], r['verdict'], cell(', '.join(r['reasons']))) for r in ranked]

    # the same error on many sites is the best thing to fix first
    seen, sample = defaultdict(set), {}
    for r in results:
        if r['verdict'] == 'SKIP':
            continue
        for e in r['new']:
            seen[e['sig']].add(r['name'])
            sample.setdefault(e['sig'], e)
    md += ['', '## Most widespread errors (only through Alloy)', '', '| Sites | Kind | Example |', '|---|---|---|']
    for sig, names in sorted(seen.items(), key=lambda kv: -len(kv[1]))[:30]:
        e = sample[sig]
        md.append('| %d (%s) | %s | `%s` |' % (len(names), ', '.join(sorted(names)[:4]), e['kind'], cell(e['text'][:220])))

    md += ['', '## Per site']
    for r in ranked:
        if r['verdict'] == 'PASS':
            continue
        p = r.get('proxy') or {}
        md += ['', '### %s: %s' % (r['name'], r['verdict']), '', r['url'], '']
        if p.get('nav_error'):
            md.append('- navigation: `%s`' % cell(p['nav_error']))
        if r['verdict'] == 'SKIP' and (r.get('direct') or {}).get('nav_error'):
            md.append('- direct load: `%s`' % cell(r['direct']['nav_error']))
        if p.get('final_url'):
            md.append('- ended at: `%s` (HTTP %s, title `%s`)' % (cell(p['final_url']), p['status'], cell(p['title'][:80])))
        for k, v in p.get('signals', {}).items():
            md.append('- %s: %s' % (k, ', '.join('`%s`' % cell(x[:100]) for x in v[:5])))
        unique = {}
        for e in r['new']:
            unique.setdefault(e['sig'], [e, 0])[1] += 1
        first = ['freeze', 'engine', 'loop', 'escape', 'leak', 'crash', 'exception', 'console', 'netfail', 'http', 'harness']
        for e, n in sorted(unique.values(), key=lambda x: first.index(x[0]['kind']))[:25]:
            md.append('- **%s**%s `%s`' % (e['kind'], ' x%d' % n if n > 1 else '', cell(e['text'][:5000 if e['kind'] == 'freeze' else 400])))
        if len(unique) > 25:
            md.append('- ... %d more in report.json' % (len(unique) - 25))
    path = os.path.join(out_dir, 'report.md')
    with open(path, 'w', encoding='utf-8') as f:
        f.write('\n'.join(md) + '\n')
    return path


# ---------- main ----------

def free_port():
    with socket.socket() as s:
        s.bind(('127.0.0.1', 0))
        return s.getsockname()[1]


def start_server(log_path):
    port = free_port()
    env = dict(os.environ, PORT=str(port))
    env.pop('ALLOY_ALLOW_PRIVATE', None)  # real sites only; keep the relay locked down
    log = open(log_path, 'w')
    proc = subprocess.Popen(['node', os.path.join(ROOT, 'demo', 'server.js')], env=env, stdout=log, stderr=log)
    origin = 'http://localhost:%d' % port
    for _ in range(100):
        if proc.poll() is not None:
            break
        try:
            urllib.request.build_opener(urllib.request.ProxyHandler({})).open(origin + '/', timeout=1).close()
            return proc, origin
        except OSError:
            time.sleep(0.1)
    proc.kill()
    sys.exit('demo server did not start, see ' + log_path)


def child(job_file):
    """Test one site in this process; the parent kills us if a page freezes."""
    with open(job_file, encoding='utf-8') as f:
        job = json.load(f)
    name, category, url, selector = job['site']
    args = argparse.Namespace(**job['args'])
    r = dict(name=name, category=category, url=url, selector=selector, new=[], reasons=[])

    def stage(text):
        with open(job_file + '.stage', 'w') as f:
            f.write(text)

    try:
        with sync_playwright() as pw:
            stage('browser start')
            browser = pw.chromium.launch(headless=not args.headed)
            # "HeadlessChrome" in the UA gets blocked on sight by many sites
            probe = browser.new_page()
            args.user_agent = probe.evaluate('navigator.userAgent').replace('HeadlessChrome', 'Chrome')
            probe.close()
            shot = os.path.join(job['shots'], re.sub(r'[^\w.-]+', '_', name))
            direct = None
            if not args.no_baseline:
                stage('direct load')
                direct = load(browser, url, selector, args, shot=shot + '-direct.png')
            stage('load through Alloy')
            proxy = load(browser, url, selector, args, origin=job['origin'], shot=shot + '-alloy.png')
            verdict, reasons, new = judge(proxy, direct)
            r.update(verdict=verdict, reasons=reasons, new=new, proxy=proxy, direct=direct)
            with open(job_file + '.result', 'w', encoding='utf-8') as f:
                json.dump(r, f)
            if proxy.get('frozen') or (direct or {}).get('frozen'):
                os._exit(0)  # shutting down a frozen tab politely can hang; the driver cleans up
    except Exception:
        traceback.print_exc()
    return 0


def kill_tree(proc):
    if os.name == 'nt':
        subprocess.run(['taskkill', '/F', '/T', '/PID', str(proc.pid)], capture_output=True)
    else:
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            pass
    proc.wait()


def run_isolated(site, origin, shots, args):
    name, category, url, selector = site
    with tempfile.TemporaryDirectory() as tmp:
        job = os.path.join(tmp, 'job.json')
        with open(job, 'w', encoding='utf-8') as f:
            json.dump(dict(site=site, origin=origin, shots=shots, args=vars(args)), f)
        with open(os.path.join(args.out, 'harness.log'), 'a', encoding='utf-8') as log:
            proc = subprocess.Popen([sys.executable, os.path.abspath(__file__), '--child', job],
                                    stdout=log, stderr=log, start_new_session=os.name != 'nt')
            hung = False
            try:
                proc.wait(timeout=args.site_limit)
            except subprocess.TimeoutExpired:
                hung = True
                kill_tree(proc)
            except KeyboardInterrupt:
                kill_tree(proc)
                raise
        if os.path.exists(job + '.result'):
            with open(job + '.result', encoding='utf-8') as f:
                return json.load(f)
        where = 'start'
        if os.path.exists(job + '.stage'):
            with open(job + '.stage') as f:
                where = f.read()
        why = ('frozen for %ds during the %s' % (args.site_limit, where) if hung
               else 'crashed during the %s, see harness.log' % where)
        return dict(name=name, category=category, url=url, selector=selector, new=[],
                    verdict='HANG' if hung else 'ERROR', reasons=[why])


def main():
    ap = argparse.ArgumentParser(description='Alloy site-compatibility suite')
    ap.add_argument('--only', action='append', help='substring of name, category or URL (repeatable)')
    ap.add_argument('--url', action='append', help='test this URL instead of the matrix (repeatable)')
    ap.add_argument('--list', action='store_true', help='print the matrix and exit')
    ap.add_argument('--no-baseline', action='store_true', help='skip the direct loads (faster, noisier)')
    ap.add_argument('--headed', action='store_true', help='show the browser (fewer bot checks)')
    ap.add_argument('--timeout', type=float, default=30, help='seconds per load step')
    ap.add_argument('--settle', type=float, default=5, help='seconds to keep listening after load')
    ap.add_argument('--out', default=os.path.join(ROOT, 'compat-report'))
    ap.add_argument('--site-limit', type=float, default=240, help='hard limit in seconds for one site')
    ap.add_argument('--child', help=argparse.SUPPRESS)
    ap.add_argument('--old-headers', action='store_true', help='relay without Sec-Fetch-* and Accept-Language, to compare')
    args = ap.parse_args()
    if args.child:
        return child(args.child)

    sites = [(urlsplit(u).netloc or u, 'custom', u, 'body') for u in args.url] if args.url else SITES
    if args.only:
        wanted = [w.lower() for w in args.only]
        sites = [s for s in sites if any(w in (s[0] + ' ' + s[1] + ' ' + s[2]).lower() for w in wanted)]
    if args.list:
        for s in sites:
            print('%-18s %-10s %s' % s[:3])
        return 0
    if not sites:
        sys.exit('no sites matched')

    shots = os.path.join(args.out, 'screenshots')
    shutil.rmtree(shots, ignore_errors=True)
    os.makedirs(shots, exist_ok=True)
    if args.old_headers:
        os.environ['ALLOY_HEADER_MODE'] = 'old'  # inherited by the demo server
    server, origin = start_server(os.path.join(args.out, 'server.log'))
    results = []
    try:
        for i, site in enumerate(sites, 1):
            print('[%d/%d] %-18s ' % (i, len(sites), site[0]), end='', flush=True)
            r = run_isolated(site, origin, shots, args)
            results.append(r)
            print('%-8s %s' % (r['verdict'], ', '.join(r['reasons'])[:100]), flush=True)
            write_report(results, args.out, args)  # after every site, so Ctrl+C keeps results
    except KeyboardInterrupt:
        print('\nstopped')
    finally:
        server.terminate()
    print('\nreport: ' + os.path.join(args.out, 'report.md'))
    return 1 if any(r['verdict'] in ('FAIL', 'HANG', 'ERROR') for r in results) else 0


if __name__ == '__main__':
    sys.exit(main())
