const test = require('node:test');
const assert = require('node:assert/strict');
const vm = require('node:vm');
const { rewrite } = require('../src/jsrw');

// Run code in a fake page where the *native* location/top are distinguishable
// from what the runtime ($alloy) would present.
function run(code) {
  const sandbox = { location: { href: 'NATIVE' }, top: 'NATIVE_TOP', document: { location: { href: 'NATIVE_DOC' } } };
  sandbox.window = sandbox; sandbox.self = sandbox; sandbox.globalThis = sandbox;
  const shim = { location: { href: 'FAKE' }, top: 'FAKE_TOP' };
  const calls = [];
  let G = null; // inside a vm context the global object is a proxy, not `sandbox`
  sandbox.$alloy = {
    ref: (x) => (x === G || x === sandbox.document ? shim : x),
    get location() { return shim.location; },
    get top() { return shim.top; },
    win: (x) => (x === G || x === sandbox.document ? shim : x),
    pm: (t, ...a) => { calls.push([t === G ? 'win' : (t && t.name) || typeof t, ...a]); return 'pm'; },
    js: (s) => (typeof s === 'string' ? rewrite(s) : s),
  };
  vm.createContext(sandbox);
  G = vm.runInContext('globalThis', sandbox);
  const value = vm.runInContext(code, sandbox);
  return { value, calls };
}
const both = (code) => ({ native: run(code).value, proxied: run(rewrite(code)).value });

test('window/document/self locations are redirected to the runtime', () => {
  for (const c of ['window.location.href', 'self.location.href', 'globalThis.location.href', 'document.location.href', 'location.href']) {
    const r = both(c);
    assert.notEqual(r.native, 'FAKE', c);
    assert.equal(r.proxied, 'FAKE', c);
  }
});

test('assignments to location go through the runtime accessor', () => {
  assert.match(rewrite('location = "x"'), /^\$alloy\.location = "x"$/);
  assert.match(rewrite('window.location = "x"'), /^\$alloy\.ref\(window\)\.location = "x"$/);
  assert.match(rewrite('window.location.href = "x"'), /^\$alloy\.ref\(window\)\.location\.href = "x"$/);
});

test('ordinary objects with a "location" property are unaffected', () => {
  const codes = [
    'var o = {location: "obj"}; o.location',
    'function f(){ return {a:{b:[{location:"deep"}]}} } f().a.b[0].location',
    'class Foo { constructor(){ this.location = "foo" } } new Foo().location',
    '(null || {location:"paren"}).location',
    'var m = {location:"opt"}; m?.location',
    'var a = [{location:"idx"}]; a[0].location',
  ];
  for (const c of codes) { const r = both(c); assert.equal(r.proxied, r.native, c); }
  assert.equal(run(rewrite('var o = {location:"x"}; o.location')).value, 'x');
});

test('strings, comments, regexes and property keys are left alone', () => {
  for (const c of [
    "'location' + \"top\"", '// location\n1', '/* location */ 2', '/location/.test("a location")',
    '({location: 1, top: 2}).location', 'var s = `no ${1} location`; s',
  ]) {
    const out = rewrite(c);
    assert.equal(run(out).value, run(c).value, c);
  }
  assert.equal(rewrite("var a = 'location', b = /location/g; a"), "var a = 'location', b = /location/g; a");
  assert.equal(run(rewrite('`${location.href}!`')).value, 'FAKE!');
});

test('locally declared names are not rewritten', () => {
  assert.equal(run(rewrite('function g(location){ return location } g("param")')).value, 'param');
  assert.equal(run(rewrite('let top = 5; top + 1')).value, 6);
  assert.equal(run(rewrite('var f = (location) => location; f("arrow")')).value, 'arrow');
  assert.equal(run(rewrite('var f = location => location; f("arrow1")')).value, 'arrow1');
  assert.equal(run(rewrite('try { throw "e" } catch (location) { location }')).value, 'e');
  assert.equal(run(rewrite('var o = {m(top){ return top }}; o.m("meth")')).value, 'meth');
  assert.equal(run(rewrite('class A { location = "field"; get(){ return this.location } } new A().get()')).value, 'field');
});

test('top: free identifier and window-like members only', () => {
  assert.equal(run(rewrite('top')).value, 'FAKE_TOP');
  assert.equal(run(rewrite('window.top')).value, 'FAKE_TOP');
  assert.equal(run(rewrite('top === window.top')).value, true);
  // layout-style property reads are not touched
  const css = 'el.style.top = "5px"; var y = rect.top + 1; obj.top';
  assert.equal(rewrite(css), css);
  assert.equal(run(rewrite('({style:{top:"5px"}}).style.top')).value, '5px');
  assert.equal(rewrite('var top = 1; function f(){ return top }'), 'var top = 1; function f(){ return top }');
});

test('postMessage call sites become $alloy.pm(target, ...)', () => {
  assert.equal(rewrite("window.postMessage('x', '*')"), "$alloy.pm(window, 'x', '*')");
  assert.equal(rewrite('foo.postMessage()'), '$alloy.pm(foo)');
  assert.equal(rewrite('a.b(c)[0].postMessage(1, [2])'), '$alloy.pm(a.b(c)[0], 1, [2])');
  assert.equal(rewrite("parent.postMessage('m', origin)"), "$alloy.pm(parent, 'm', origin)");
  assert.equal(rewrite("postMessage('m')"), "$alloy.pm(window, 'm')");
  assert.equal(rewrite('class W { postMessage(m) { this.q.push(m) } }'), 'class W { postMessage(m) { this.q.push(m) } }');
  assert.equal(rewrite('var f = worker.postMessage;'), 'var f = worker.postMessage;'); // not a call
  const r = run(rewrite("window.postMessage('x','*'); ({name:'w'}).postMessage('y')"));
  assert.deepEqual(r.calls, [['win', 'x', '*'], ['w', 'y']]);
});

test('eval stays a direct eval but its argument is rewritten', () => {
  assert.equal(rewrite('eval(code)'), 'eval($alloy.js(code))');
  assert.equal(rewrite('eval(a, b)'), 'eval($alloy.js(a), b)');
  assert.equal(rewrite('eval()'), 'eval()');
  assert.equal(run(rewrite('function h(){ var q = 7; return eval("q + 1") } h()')).value, 8);
  assert.equal(run(rewrite('eval("location.href")')).value, 'FAKE');
});

test('rewriting is idempotent', () => {
  const src = 'if (top !== self) top.location = location.href; window.postMessage(1, "*"); eval(x)';
  const once = rewrite(src);
  assert.notEqual(once, src);
  assert.equal(rewrite(once), once);
});

test('unchanged scripts come back as the same string', () => {
  const src = 'var a = 1; function f(x){ return x * 2 } // nothing interesting';
  assert.equal(rewrite(src), src);
  assert.equal(rewrite('var s = "stop"; var laptop = 1;'), 'var s = "stop"; var laptop = 1;');
});

test('private names are never split by a rewrite', () => {
  assert.equal(rewrite('this.#top.location'), '$alloy.ref(this.#top).location');
  assert.equal(rewrite('a.#win.postMessage(m, o)'), '$alloy.pm(a.#win, m, o)');
  assert.equal(rewrite('this.#location = 1'), 'this.#location = 1');
});

test('a window held in any variable still has a virtual top when compared', () => {
  assert.equal(rewrite('if (r === n.top) break;'), 'if (r === $alloy.ref(n).top) break;');
  assert.equal(rewrite('x = a.b.top != r'), 'x = $alloy.ref(a.b).top != r');
  assert.equal(rewrite('el.style.top = v; y = rect.top + 1'), 'el.style.top = v; y = rect.top + 1');
  assert.equal(rewrite('if (x) f().top === 1'), 'if (x) f().top === 1');
});

test('fails open on anything it cannot tokenize safely', () => {
  for (const bad of ['foo( location', 'var s = "unterminated location', 'var t = `open ${location', 'x = /unterminated location', 'if (a) { location = 1 ']) {
    assert.equal(rewrite(bad), bad, bad);
  }
});

test('regex vs division is told apart', () => {
  const out = rewrite('var half = a / 2; var r = /x\\/[/]y/g; var l = location; var d = b / c / 4;');
  assert.equal(out, 'var half = a / 2; var r = /x\\/[/]y/g; var l = $alloy.location; var d = b / c / 4;');
});

test('works on latin1 (byte) strings and keeps non-ASCII bytes intact', () => {
  const src = 'var caf\xc3\xa9 = "\xe2\x82\xac"; location.href = caf\xc3\xa9;';
  assert.equal(rewrite(src), 'var caf\xc3\xa9 = "\xe2\x82\xac"; $alloy.location.href = caf\xc3\xa9;');
});

test('speed: a few MB of mixed code', () => {
  const chunk = 'function f(a,b){ var x = a.location + "str" + `t${b}`; if (a / 2 > 1) { return /re/.test(x) } return window.top; }\n' +
    'var o = {top: 1, location: 2}; o.top; el.style.top = "1px";\n';
  const big = chunk.repeat(25000); // ~5 MB
  const t0 = Date.now();
  const out = rewrite(big);
  const ms = Date.now() - t0;
  console.log(`      (${(big.length / 1e6).toFixed(1)} MB rewritten in ${ms} ms)`);
  assert.ok(out.length > big.length);
  assert.ok(ms < 20000, 'too slow: ' + ms);
});

test('bracket access to location goes through the runtime', () => {
  for (const c of ["window['location'].href", 'self["location"].href', "document?.['location'].href"]) assert.equal(both(c).proxied, 'FAKE', c);
  assert.equal(both("window['top']").proxied, 'FAKE_TOP');
  for (const c of ["var o={location:1}; o['location']", "var a=['location']; a[0]", "var r; for (const k of ['location']) r=k; r",
    "var r; if (1) ['location'].forEach((k) => { r = k }); r", "var o={top:2}; o['top']"]) {
    assert.equal(both(c).proxied, both(c).native, c);
  }
});

test('destructuring location out of a window gets the proxied one', () => {
  for (const c of ['const {location} = window; location.href', 'let {location: l} = self; l.href', 'var {location} = document; location.href',
    'var location; ({location} = window); location.href']) assert.equal(both(c).proxied, 'FAKE', c);
  for (const c of ['const {location} = {location: "mine"}; location', 'const o={top:3}; const {top} = o; top']) {
    assert.equal(both(c).proxied, both(c).native, c);
  }
});

test('worker code keeps its own postMessage', () => {
  const src = 'postMessage(location.href); self.postMessage(1)';
  assert.equal(rewrite(src, { worker: true }), 'postMessage($alloy.location.href); self.postMessage(1)');
});

test('renaming location while destructuring does not hide the global one', () => {
  assert.equal(both('const {location: l} = window; location.href').proxied, 'FAKE');
});

test('a bracketed object after "if (...)" does not swallow the condition', () => {
  for (const c of ['var r; if (1) (window||0).location; else r = 2; r', 'var r; if (1) [window][0].location; else r = 2; r',
    'var r; for (var i = 0; i < 1; i++) (window||0).location; r', 'var r; if (0) (window||0).location.x = 1; else r = 3; r']) {
    assert.doesNotThrow(() => new Function(rewrite(c)), c);
  }
  assert.equal(both('var r; if (1) r = (window||0).location.href; else r = 2; r').proxied, 'FAKE');
  assert.equal(both('var r; if (1) (window||0).location.href; else r = 2; r').proxied, undefined);
});
