// The capsule at the side of the screen (showcase/jarvis/notch.js): dragged against the left or right edge it stands
// upright along that edge, its output box opens beside it, and where it was left (docked or not) is still there
// after a restart. Before: nothing looked at the side edges, so the flat pill stopped 8 px short of them, and no
// dragged position survived a restart. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SRC = fs.readFileSync(new URL('../../../jarvis/notch.js', import.meta.url), 'utf8');
const KEY = 'jarvis.capsule.pos';
const noop = () => {};

// A stand-in page: every element answers anything. An element's box is its `rect` (500 x 60 at the top-left unless a
// test says otherwise), and its measured sizes are plain numbers a test can set.
function page({ storage = new Map(), safe = { top: 0, right: 0, bottom: 0, left: 0 }, width = 1512, height = 982 } = {}) {
  const els = [], timers = [], rafs = [];
  function node(tag) {
    const attrs = {}, kids = [], found = {};
    const base = {
      tag, attrs, style: { set: [], setProperty(k, v) { this.set.push([k, v]); } }, dataset: {}, textContent: '', hidden: false, isConnected: true, width: 0, height: 0,
      rect: { left: 0, top: 0, width: 500, height: 60 },
      // As in a browser, the class attribute and the class list are one thing.
      get className() { return [...this.classList.set].join(' '); },
      set className(v) { this.classList.set = new Set(String(v).split(/\s+/).filter(Boolean)); },
      classList: { set: new Set(), add(...c) { c.forEach((x) => this.set.add(x)); }, remove(...c) { c.forEach((x) => this.set.delete(x)); }, contains(c) { return this.set.has(c); }, toggle(c, on) { if (on ?? !this.set.has(c)) this.set.add(c); else this.set.delete(c); return this.set.has(c); } },
      setAttribute(k, v) { attrs[k] = String(v); }, getAttribute: (k) => attrs[k] ?? null,
      getBoundingClientRect() { const r = this.rect; return { ...r, right: r.left + r.width, bottom: r.top + r.height }; },
      querySelector: (q) => (found[q] ??= node('div')), querySelectorAll: () => [], appendChild: (c) => kids.push(c), append: (...c) => kids.push(...c),
      replaceChildren(...c) { kids.length = 0; kids.push(...c); }, get children() { return kids; },
      on: {}, addEventListener(t, f) { (this.on[t] ??= []).push(f); }, fire(t, ev = {}) { (this.on[t] ?? []).forEach((f) => f({ stopPropagation: noop, preventDefault: noop, target: base, currentTarget: base, ...ev })); }, animate: () => ({ cancel: noop }), getAnimations: () => [], getContext: () => new Proxy({}, { get: () => noop }),
      closest: () => null, setPointerCapture: noop, remove: noop,
      scrollHeight: 0, scrollWidth: 0, offsetHeight: 0, offsetWidth: 0, scrollTop: 0, clientHeight: 0,
    };
    els.push(base);
    return base;
  }
  const document = { head: node('head'), body: node('body'), createElement: node, addEventListener: noop, fonts: null };
  const localStorage = storage && {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null), setItem: (k, v) => { storage.set(k, String(v)); }, removeItem: (k) => { storage.delete(k); },
  };
  const ctx = {
    window: {}, document, Math, performance, innerWidth: width, innerHeight: height, devicePixelRatio: 2, localStorage,
    matchMedia: () => ({ matches: true, addEventListener: noop }), addEventListener: noop,
    requestAnimationFrame: (f) => { rafs.push(f); return rafs.length; }, cancelAnimationFrame: noop, setTimeout: (f) => { timers.push(f); return 0; }, clearTimeout: noop,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  };
  ctx.window.Jarvis = { safe, wake: noop };
  vm.runInNewContext(SRC, ctx);
  const R = ctx.window.Jarvis;
  const capsule = els.find((e) => e.className?.startsWith?.('nc '));
  assert.ok(capsule, 'the capsule is made');
  const frames = (n = 3) => { for (let i = 0; i < n; i++) rafs.splice(0).forEach((f) => f(0)); };
  const row = capsule.querySelector('.nc-row');
  // The last value a CSS variable was given, as a number of px.
  const px = (el, key) => { const hit = [...el.style.set].reverse().find(([k]) => k === key); return hit ? parseFloat(hit[1]) : NaN; };
  const has = (c) => capsule.classList.contains(c);
  // Press the pill at [x0, y0] and move the pointer through the given points; `drop` lets go at the last one.
  const press = (x, y) => row.fire('pointerdown', { pointerId: 1, clientX: x, clientY: y });
  const move = (x, y) => row.fire('pointermove', { pointerId: 1, clientX: x, clientY: y });
  const release = (x, y) => row.fire('pointerup', { pointerId: 1, clientX: x, clientY: y });
  return { R, capsule, row, body: capsule.querySelector('.nc-body'), wave: capsule.querySelector('.nc-wave'), storage, frames, px, has, press, move, release, flush: () => { while (timers.length) timers.shift()(); } };
}
const saved = (storage) => { const raw = storage.get(KEY); return raw ? JSON.parse(raw) : null; };

// ---------- the rule: which edge, from where the pointer is ----------
{
  const { R } = page();
  const side = (x, cur = null) => R.notch.sideFor(x, cur);
  assert.equal(side(1490), 'right', 'within 28 px of the right edge: docks right');
  assert.equal(side(1480), null, '32 px away: not yet');
  assert.equal(side(20), 'left', 'within 28 px of the left edge: docks left');
  assert.equal(side(40), null);
  assert.equal(side(756), null, 'the middle of the screen is never an edge');
  // Once docked it lets go only well away from the edge, so it never flips back and forth at the boundary.
  assert.equal(side(1512 - 90, 'right'), 'right', 'docked right: still docked 90 px out');
  assert.equal(side(1512 - 100, 'right'), null, 'docked right: let go 100 px out');
  assert.equal(side(90, 'left'), 'left');
  assert.equal(side(100, 'left'), null);
  assert.equal(side(1500, 'left'), 'right', 'carried across to the other edge: docks there');
}
{
  // The edge is the edge of the usable screen: whatever the shell reserves at a side is not counted.
  const { R } = page({ safe: { top: 0, right: 70, bottom: 0, left: 60 } });
  assert.equal(R.notch.sideFor(80, null), 'left', '20 px from the usable left edge');
  assert.equal(R.notch.sideFor(100, null), null, '40 px from it');
  assert.equal(R.notch.sideFor(1512 - 70 - 20, null), 'right');
}

// ---------- dragging it against an edge ----------
const store = new Map();
{
  const p = page({ storage: store });
  p.R.notch.think(); p.frames();
  assert.equal(p.R.notch.docked, null, 'it starts flat, under the top edge');
  assert.equal(p.has('side'), false);
  // What the name and the status need along the pill, lying flat and standing upright (different on purpose).
  Object.assign(p.capsule.querySelector('.nc-mark'), { scrollWidth: 100, scrollHeight: 150 });
  Object.assign(p.capsule.querySelector('.nc-status'), { scrollWidth: 100, scrollHeight: 200 });
  // Upright it is as long as its contents one after the other: the name, the lens (30), the status, two gaps of 12
  // and a margin of 18 at each end. Flat it is twice its longer half around the lens: 2 x (100 + 30) + 30.
  const LEN = 150 + 30 + 200 + 2 * 12 + 2 * 18, FLAT = 2 * (100 + 30) + 30;

  p.press(100, 20);
  p.move(1500, 400);
  assert.equal(p.R.notch.docked, 'right', 'pushed against the right edge: docked');
  assert.ok(p.has('side') && p.has('side-r') && !p.has('side-l'), 'it carries the upright look for that edge');
  assert.ok(p.has('drop'), 'upright is the floating pill');
  assert.equal(p.px(p.capsule, '--w'), 40, 'upright: as wide as the pill was tall');
  assert.equal(p.px(p.capsule, '--h'), LEN, 'and as long as its contents need, measured along the upright pill');
  assert.equal(p.capsule.style.left, `${1512 - 6 - 40}px`, '6 px off the right edge');
  const y1 = p.px(p.capsule, '--y');
  assert.ok(y1 >= 8 && y1 <= 982 - LEN - 8, `it sits on the screen (top ${y1})`);
  assert.equal(y1, 400 - 0.2 * LEN, 'the point it was taken hold of (a fifth of the way along) is under the pointer');

  // It turns in one cut: half-way between lying flat and standing upright it would be a square box with its contents
  // on top of each other, so the size change is not animated for that one step.
  const cuts = () => p.capsule.style.set.filter(([k]) => k === 'transition').map(([, v]) => v);
  assert.deepEqual(cuts().slice(-2), ['none', ''], 'turning: no animation for that step, then back to normal');
  const before = cuts().length;

  // Along the edge it slides with the pointer.
  p.move(1505, 440);
  assert.equal(cuts().length, before, 'sliding along the edge is not a turn');
  assert.equal(p.px(p.capsule, '--y'), y1 + 40, 'sliding down the edge follows the pointer');
  p.move(1505, 5000);
  assert.equal(p.px(p.capsule, '--y'), 982 - LEN - 8, 'never past the bottom of the screen');
  p.move(1505, -900);
  assert.equal(p.px(p.capsule, '--y'), 8, 'nor past the top');

  // Pulled a little away it stays docked; pulled well away it lies flat again.
  p.move(1512 - 60, 400);
  assert.equal(p.R.notch.docked, 'right', '60 px out: still docked');
  p.move(900, 300);
  assert.equal(p.R.notch.docked, null, 'pulled away: flat again');
  assert.ok(!p.has('side') && !p.has('side-r'));
  assert.equal(p.px(p.capsule, '--h'), 40, 'flat: the pill is its own height again');
  assert.equal(p.px(p.capsule, '--w'), FLAT, 'and as wide as its flat contents need, not as long as it stood');
  assert.match(String(p.capsule.style.left), /^calc\(/, 'placed by its centre again');

  // The left edge.
  p.move(10, 300);
  assert.equal(p.R.notch.docked, 'left');
  assert.ok(p.has('side') && p.has('side-l') && !p.has('side-r'));
  assert.equal(p.capsule.style.left, '6px', '6 px off the left edge');
  assert.equal(saved(store), null, 'nothing is saved while it is still being dragged');
  p.release(10, 300);
  const kept = saved(store);
  assert.equal(kept?.side, 'left', 'let go: where it is docked is saved');
  assert.ok(Number.isFinite(kept.y));
}

{
  // Upright it stays on the usable screen: below what the shell reserves at the top (a menu bar), above what it
  // reserves at the bottom (a taskbar or dock).
  const p = page({ storage: new Map(), safe: { top: 30, right: 0, bottom: 48, left: 0 } });
  p.R.notch.think(); p.frames();
  p.press(100, 20); p.move(1500, -900);
  assert.equal(p.px(p.capsule, '--y'), 30 + 8, 'not under the menu bar');
  p.move(1500, 5000);
  assert.equal(p.px(p.capsule, '--y'), 982 - 48 - 8 - p.px(p.capsule, '--h'), 'not over the taskbar');
  assert.ok(p.px(p.capsule, '--h') <= 982 - 48 - 30 - 16, 'and never longer than the room between them');
}

// ---------- the output box beside an upright pill ----------
{
  const p = page({ storage: new Map() });
  p.R.notch.text('Here is the answer.'); p.frames();
  // The box had been dragged off on its own (100 right, 60 down from under the flat pill).
  const grip = p.capsule.querySelector('.nc-bdrag');
  grip.fire('pointerdown', { pointerId: 2, clientX: 300, clientY: 100 });
  grip.fire('pointermove', { pointerId: 2, clientX: 400, clientY: 160 });
  grip.fire('pointerup', { pointerId: 2, clientX: 400, clientY: 160 });
  assert.equal(p.body.style.transform, 'translate(100px, 60px)', 'the box moves on its own under a flat pill');
  p.press(100, 20); p.move(1500, 900); p.release(1500, 900); p.frames();
  assert.equal(p.R.notch.docked, 'right');
  assert.equal(p.body.style.transform, '', 'turned: the box is back with the pill, beside it');
  assert.equal(p.has('full'), true, 'the output box is open');
  assert.equal(p.has('flip-up'), false, 'low on the screen: the box does not flip above an upright pill, it is beside it');
  const bw = p.px(p.capsule, '--bw');
  assert.ok(bw > 0 && bw <= 1512 - 6 - 40 - 8 - 8, `the box fits between the pill and the far edge (${bw})`);
  assert.ok(Number.isFinite(p.px(p.body, '--by')), 'and is told how far to shift to stay on the screen');
  // The waveform stands upright with the pill: 24 wide, 64 long (it is 64 x 24 lying flat).
  p.R.notch.listen(); p.frames();
  assert.deepEqual([p.wave.width, p.wave.height], [24 * 2, 64 * 2], 'upright waveform');
  p.press(100, 20); p.move(700, 300); p.release(700, 300); p.frames();
  assert.deepEqual([p.wave.width, p.wave.height], [64 * 2, 24 * 2], 'flat waveform');
}

// ---------- after a restart ----------
{
  const p = page({ storage: store });
  p.R.notch.think(); p.frames();
  assert.equal(p.R.notch.docked, 'left', 'a restart finds it where it was left: docked left');
  assert.ok(p.has('side') && p.has('side-l'));
  assert.equal(p.capsule.style.left, '6px');
  // Sent back to the top centre (double-click on the name, or resetPosition): the saved place goes with it.
  p.R.notch.resetPosition();
  assert.equal(p.R.notch.docked, null);
  assert.equal(p.has('side'), false);
  assert.equal(p.has('custom-pos'), false);
  assert.equal(store.has(KEY), false, 'the saved place is forgotten');
}
{
  // A place that is not at an edge is kept too.
  const s = new Map();
  const a = page({ storage: s });
  a.R.notch.think(); a.frames();
  a.press(100, 20); a.move(700, 500); a.release(700, 500);
  const kept = saved(s);
  assert.ok(kept && kept.side == null && Number.isFinite(kept.cx) && Number.isFinite(kept.y), 'a flat place is saved');
  const b = page({ storage: s });
  b.R.notch.think(); b.frames();
  assert.equal(b.has('custom-pos'), true, 'and found again');
  assert.equal(b.R.notch.docked, null);
  assert.equal(b.px(b.capsule, '--y'), Math.round(kept.y));
}
{
  // A click that never moves is a click (it folds the output), not a move: nothing is saved.
  const s = new Map();
  const p = page({ storage: s });
  p.R.notch.think(); p.frames();
  p.press(100, 20); p.release(100, 20);
  assert.equal(s.has(KEY), false);
  assert.equal(p.has('custom-pos'), false);
}
// A saved place that cannot be read, or no store at all, never stops the capsule: it starts at the top centre.
for (const bad of ['{not json', '"left"', '{"cx":"x","y":null}', '{"side":"up","y":40}', '[]']) {
  const p = page({ storage: new Map([[KEY, bad]]) });
  p.R.notch.think(); p.frames();
  assert.equal(p.has('custom-pos'), false, `unreadable saved place ${bad}: top centre`);
  assert.equal(p.R.notch.docked, null);
}
{
  const p = page({ storage: null });
  p.R.notch.think(); p.frames();
  p.press(100, 20); p.move(1500, 400); p.release(1500, 400);
  assert.equal(p.R.notch.docked, 'right', 'no store: docking still works for this run');
}

// ---------- the look follows the setting and the place ----------
// The notch style ('spread') is the flat shape joined to the top edge. Picking it has to take effect (it did nothing:
// the setter re-applied the look the capsule already had), and an upright or dragged-away capsule floats whatever
// the setting, going back to the notch shape when it returns to the top edge.
{
  const p = page({ storage: new Map(), safe: { top: 38, right: 0, bottom: 0, left: 0, notch: { x: 666, w: 180, h: 38 } } });
  assert.equal(p.has('drop'), true, 'the capsule is the default');
  p.R.notch.style = 'spread';
  assert.equal(p.R.notch.style, 'spread');
  assert.equal(p.has('drop'), false, 'picking the notch style takes effect');
  p.R.notch.think(); p.frames();
  assert.equal(p.has('drop'), false, 'and holds once it is open');
  p.press(100, 20); p.move(1500, 400);
  assert.ok(p.has('side-r') && p.has('drop'), 'docked to an edge: the floating pill, upright');
  p.move(756, 4); p.release(756, 4);
  assert.equal(p.R.notch.docked, null);
  assert.equal(p.has('drop'), false, 'back at the top edge: the notch shape again');
  p.R.notch.style = 'drop';
  assert.equal(p.has('drop'), true, 'and the capsule setting takes effect too');
}

console.log('capsule-dock: ok');
