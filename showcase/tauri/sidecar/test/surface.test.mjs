// One policy for every box Jarvis shows (showcase/jarvis/surface.js): each surface registers what it is and how it
// meets the four rules (it can be closed, moved, copied from, and obeys the see-through setting). A surface that
// leaves one out is refused at registration, and the audit names any box on the page that never registered, so no
// surface can quietly skip the policy. Also: every script the overlay loads that puts a box on the page registers.
// Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const noop = () => {};
// A stand-in page: elements with a class, a computed style, a box, children and listeners.
function node(tag, { cls = '', style = {}, rect = [0, 0, 100, 40], hidden = false } = {}) {
  const on = {}, kids = [];
  const n = {
    tagName: tag.toUpperCase(), className: cls, hidden, isConnected: true, dataset: {}, style: { setProperty: noop },
    _style: { position: 'static', display: 'block', visibility: 'visible', opacity: '1', ...style },
    classList: { add(c) { if (!n.className.split(' ').includes(c)) n.className = `${n.className} ${c}`.trim(); }, contains: (c) => n.className.split(' ').includes(c) },
    getBoundingClientRect: () => ({ left: rect[0], top: rect[1], width: rect[2], height: rect[3], right: rect[0] + rect[2], bottom: rect[1] + rect[3] }),
    children: kids, append: (...c) => kids.push(...c), contains: (o) => o === n || kids.some((k) => k.contains?.(o)),
    addEventListener: (t, f) => { (on[t] ??= []).push(f); }, on, setPointerCapture: noop,
    fire: (t, ev) => (on[t] ?? []).forEach((f) => f({ button: 0, pointerId: 1, preventDefault: noop, stopPropagation: noop, target: n, ...ev })),
    closest: () => null,
  };
  return n;
}
const body = node('body');
const window = { Jarvis: { opacity: 1, safe: { top: 0, right: 0, bottom: 0, left: 0 } } };
const ctx = {
  window, document: { body, documentElement: node('html') }, Math, Map, Set, Array, Object, String, Number, Error, JSON,
  getComputedStyle: (e) => e._style, innerWidth: 1536, innerHeight: 864,
};
vm.runInNewContext(fs.readFileSync(new URL('../../../jarvis/surface.js', import.meta.url), 'utf8'), ctx);
const S = window.Jarvis.surface;
const whole = (over = {}) => ({ id: 'box', title: 'A box', el: node('div'), close: noop, move: true, copy: () => 'text', opacity: 'css', ...over });

// ---- the four rules are the price of being a surface ----
assert.deepEqual(Array.from(S.RULES), ['close', 'move', 'copy', 'opacity']);
for (const rule of ['close', 'move', 'copy', 'opacity']) {
  assert.throws(() => S.add(whole({ id: `no-${rule}`, [rule]: undefined })), new RegExp(`no-${rule}.*${rule}`), `a surface without "${rule}" is refused`);
}
assert.throws(() => S.add(whole({ id: '' })), /id/);
assert.throws(() => S.add(whole({ opacity: 'sometimes' })), /opacity/);
assert.throws(() => S.add(whole({ el: undefined })), /el or rect/, 'it has to be findable on the page');
assert.equal(Array.from(S.list()).length, 0, 'nothing refused was kept');

// ---- a whole one is kept, and can be asked for each rule ----
const el = node('div', { cls: 'thing', style: { position: 'fixed' }, rect: [10, 10, 200, 80] });
let closed = 0;
const s = S.add(whole({ id: 'card', el, close: () => { closed++; }, copy: () => 'the answer' }));
assert.equal(Array.from(S.list()).map((x) => x.id).join(), 'card');
assert.ok(el.classList.contains('jv-surface'), 'see-through by the shared rule: it carries the class the setting styles');
assert.equal(S.get('card').copy(), 'the answer');
S.get('card').close();
assert.equal(closed, 1);
assert.equal(s.id, 'card');
assert.throws(() => S.add(whole({ id: 'card' })), /already/, 'one surface per id');
// A canvas-drawn one (the cursor bubble) answers with where it is instead of an element, and fades itself.
S.add(whole({ id: 'bubble', el: undefined, rect: () => [300, 300, 120, 60], opacity: 'canvas' }));
assert.equal(Array.from(S.list()).length, 2);

// ---- the audit: a box on the page that never registered is named ----
body.append(el);
assert.deepEqual(Array.from(S.audit()), [], 'a registered box passes');
const stray = node('div', { cls: 'new-popup', style: { position: 'fixed' }, rect: [500, 100, 240, 120] });
body.append(stray);
const found = Array.from(S.audit());
assert.equal(found.length, 1);
assert.equal(found[0].cls, 'new-popup', 'the stray one is named');
// Not boxes: something hidden, something with no size, something that isn't fixed in place, and the page's own plumbing.
stray.hidden = true;
assert.deepEqual(Array.from(S.audit()), []);
stray.hidden = false; stray._style.display = 'none';
assert.deepEqual(Array.from(S.audit()), []);
stray._style.display = 'block'; stray._style.opacity = '0';
assert.deepEqual(Array.from(S.audit()), [], 'fully see-through is not on screen');
stray._style.opacity = '1'; stray._style.position = 'static';
assert.deepEqual(Array.from(S.audit()), []);
stray._style.position = 'fixed';
S.exempt('new-popup', 'a test helper that shows nothing');
assert.deepEqual(Array.from(S.audit()), [], 'plumbing can be exempted, with the reason said');
assert.throws(() => S.exempt('other', ''), /reason/, 'never without a reason');

// ---- the shared drag: by its handle, kept on the screen ----
{
  const handle = node('div'), moved = [];
  let at = [100, 100];
  S.dragger(handle, { size: () => [300, 120], start: () => at, move: (p) => { at = p; moved.push(p); } });
  handle.fire('pointerdown', { clientX: 150, clientY: 110 });
  handle.fire('pointermove', { clientX: 250, clientY: 160 });
  assert.deepEqual(Array.from(at), [200, 150], 'it follows the pointer from where it was held');
  handle.fire('pointermove', { clientX: 5000, clientY: 5000 });
  assert.deepEqual(Array.from(at), [1536 - 300 - 8, 864 - 120 - 8], 'and stops at the edge of the screen');
  handle.fire('pointermove', { clientX: -5000, clientY: -5000 });
  assert.deepEqual(Array.from(at), [8, 8]);
  handle.fire('pointerup', {});
  const n = moved.length;
  handle.fire('pointermove', { clientX: 400, clientY: 400 });
  assert.equal(moved.length, n, 'let go: it stays put');
  // A press on a button in the handle is the button's, not a drag.
  const btnHandle = node('div');
  btnHandle.closest = noop;
  let dragged = 0;
  S.dragger(btnHandle, { size: () => [10, 10], start: () => [0, 0], move: () => { dragged++; } });
  btnHandle.fire('pointerdown', { clientX: 1, clientY: 1, target: { closest: (q) => (q.includes('button') ? {} : null) } });
  btnHandle.fire('pointermove', { clientX: 50, clientY: 50 });
  assert.equal(dragged, 0);
}
console.log('surface policy tests: passed');

// ---- every script that puts a box on the page registers it (or is exempted, with a reason, in surface.js) ----
{
  const dir = new URL('../../../', import.meta.url);
  const html = fs.readFileSync(new URL('desktop.html', dir), 'utf8');
  const scripts = [...html.matchAll(/<script src="(jarvis\/[^"]+)"/g)].map((m) => m[1]);
  assert.ok(scripts.includes('jarvis/surface.js'), 'the policy is loaded by the overlay');
  assert.ok(scripts.indexOf('jarvis/surface.js') < scripts.indexOf('jarvis/agent-home.js'), 'before the first surface');
  const policy = fs.readFileSync(new URL('jarvis/surface.js', dir), 'utf8');
  const missing = [];
  for (const src of scripts) {
    if (src === 'jarvis/surface.js') continue;
    const code = fs.readFileSync(new URL(src, dir), 'utf8');
    const putsABox = /document\.body\??\.(append|appendChild|prepend|insertBefore|insertAdjacentElement)\(|parentNode\.insertBefore\(/.test(code);
    if (!putsABox) continue;
    const registers = /R\.surface\??\.add\(|Jarvis\.surface\??\.add\(/.test(code);
    const exempted = new RegExp(`exemptFile\\('${src.replace(/[/.]/g, '\\$&')}'`).test(policy);
    if (!registers && !exempted) missing.push(src);
  }
  assert.deepEqual(missing, [], 'these scripts add something to the page without registering it as a surface');
  console.log('surface coverage tests: passed');
}
