"""Find which request headers a site objects to: load it through Alloy once per variant.

    python test/e2e/headers.py                      # stackoverflow, pypi, instagram
    python test/e2e/headers.py --only reddit
"""
import argparse, json, os, subprocess, sys

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.dirname(os.path.dirname(HERE))
MODES = ['all', 'old', 'no-language', 'no-sec-fetch', 'not-on-page-loads', 'only-same-origin-api', 'skip-subresources']


def summary(site):
    p = site.get('proxy')
    if not p:
        return site['verdict']
    bad = []
    if p['blocked']:
        bad.append('bot check')
    elif not p['rendered']:
        bad.append('did not render')
    codes = sorted({str(e['status']) for e in p['events'] if e.get('status') in (400, 403)})
    if codes:
        bad.append('HTTP ' + ','.join(codes))
    if any('bulk-route-definitions' in e['text'] for e in p['events']):
        bad.append('route error')
    if 'Page isn' in p['title']:
        bad.append('page unavailable')
    if any(e['kind'] == 'exception' for e in p['events']):
        bad.append('JS errors')
    return ', '.join(bad) or 'ok'


def main():
    ap = argparse.ArgumentParser(description='compare request-header variants')
    ap.add_argument('--only', action='append')
    args = ap.parse_args()
    only = [x for s in (args.only or ['stackoverflow', 'pypi', 'instagram']) for x in ('--only', s)]
    out = os.path.join(ROOT, 'compat-headers')
    table = {}
    for mode in MODES:
        print('\n=== headers: ' + mode, flush=True)
        folder = os.path.join(out, mode)
        report = os.path.join(folder, 'report.json')
        if os.path.exists(report):
            os.remove(report)  # never show a previous run's result as this one's
        subprocess.run([sys.executable, os.path.join(HERE, 'compat.py'), '--no-baseline', '--out', folder] + only,
                       env=dict(os.environ, ALLOY_HEADER_MODE=mode))
        if os.path.exists(report):
            with open(report, encoding='utf-8') as f:
                for site in json.load(f)['sites']:
                    table.setdefault(site['name'], {})[mode] = summary(site)
    lines = ['| Headers | ' + ' | '.join(table) + ' |', '|---' * (len(table) + 1) + '|']
    lines += ['| %s | %s |' % (m, ' | '.join(table[n].get(m, 'no result') for n in table)) for m in MODES]
    text = '\n'.join(lines) + '\n'
    os.makedirs(out, exist_ok=True)
    with open(os.path.join(out, 'headers.md'), 'w', encoding='utf-8') as f:
        f.write(text)
    print('\n' + text + '\nsaved: ' + os.path.join(out, 'headers.md'))


if __name__ == '__main__':
    main()
