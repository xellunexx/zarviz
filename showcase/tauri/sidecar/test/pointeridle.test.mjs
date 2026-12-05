// Item 4: the Sidekick pixel sprite never sits by or follows the mouse pointer while Jarvis is merely working in bar
// (notch) mode, while the draw tool's cursor (pen.take/release) still works during drawings and hides once done.
// Run: node test/pointeridle.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const noop = () => {};

// ---- 1. host.js: notch mode hides idling Sidekick on enable/start and skips greet wave ----
{
  const log = [];
  const agent = {
    visible: true,
    pen: { held: false },
    pos: { x: 100, y: 100, r: 20 },
    hand: { end: noop },
    hide: (o) => { agent.visible = false; log.push(['hide', !!o?.instant]); },
    setAuto: noop,
    show: () => { agent.visible = true; log.push(['show']); return true; },
    act: (name) => { log.push(['act', name]); },
    working: (on) => { log.push(['working', !!on]); },
    hush: noop,
    typing: () => false,
  };
  const el = () => new Proxy({ style: {}, setAttribute: noop, addEventListener: noop, focus: noop, blur: noop }, { get: (t, k) => (k in t ? t[k] : noop) });
  const window = {
    __TAURI__: { core: { invoke: () => Promise.resolve(true) } },
    Jarvis: {
      ptr: () => false,
      tiles: [{ creature: { agent } }],
      notch: { enabled: false, close: noop, begin: noop, done: noop, clearThoughts: noop, thoughtsShown: false },
    },
  };
  const ctx = {
    window, Jarvis: window.Jarvis, navigator: { platform: 'Win32' }, performance, Math, JSON, Promise, Set, Map, Array, Object, String, Number, RegExp, Date,
    document: { createElement: el, addEventListener: noop, body: el(), hidden: false },
    addEventListener: noop, setTimeout: noop, clearTimeout: noop, clearInterval: noop, setInterval: () => 0,
    matchMedia: () => ({ matches: false, addEventListener: noop }), requestAnimationFrame: noop, innerWidth: 1512, innerHeight: 982,
  };
  vm.runInNewContext(fs.readFileSync(new URL('../../../jarvis/host.js', import.meta.url), 'utf8'), ctx);
  const host = window.__jarvisHost;

  // Enabling notch mode hides an idling Sidekick immediately.
  agent.visible = true;
  log.length = 0;
  host({ kind: 'notch', on: true, style: 'drop' });
  assert.equal(agent.visible, false, 'enabling notch hides idling Sidekick');
  assert.deepEqual(log, [['hide', true]]);

  // Greet in notch mode does NOT summon/wave the Sidekick beside the cursor.
  log.length = 0;
  host({ kind: 'greet' });
  assert.deepEqual(log, [], 'greet does not summon Sidekick in notch mode');

  // Starting a turn in notch mode does NOT keep Sidekick working; if idling visible, hides it.
  agent.visible = true;
  log.length = 0;
  host({ kind: 'agent', e: { type: 'start' } });
  assert.equal(agent.visible, false, 'start hides idling Sidekick in notch mode');
  assert.ok(!log.some(([k, v]) => k === 'working' && v === true), 'working(true) is not set on Sidekick in notch mode');

  // Active draw cursor (pen.held = true) is NOT hidden while drawing.
  agent.visible = true;
  agent.pen.held = true;
  log.length = 0;
  host({ kind: 'agent', e: { type: 'start' } });
  assert.equal(agent.visible, true, 'active draw cursor stays visible while pen is held');
}

// ---- 2. agent.js: draw cursor works during pen.take(), hides immediately on pen.release() in notch mode ----
{
  const events = [];
  const R = {
    clamp: (v, a, b) => (v < a ? a : v > b ? b : v),
    damp: (a, b) => b,
    lerp: (a, b, t) => a + (b - a) * t,
    notch: { enabled: true },
    safe: { left: 0, top: 0, right: 0, bottom: 0 },
    glass: { MONO: 'monospace', ACC: '#78ffe2', TEXT: '#fff', DIM: '#888', DEEP: '#111', CORAL: '#f66', wrapRows: () => [], textW: () => 0 },
  };
  const ctx = {
    window: { Jarvis: R }, Math, performance, Promise, Set, Map, Array, Object, String, Number,
    innerWidth: 1512, innerHeight: 982,
    setTimeout: (f) => { f(); return 0; }, clearTimeout: noop,
    matchMedia: () => ({ matches: true }),
    document: { createElement: () => ({ getContext: () => ({ measureText: () => ({ width: 8 }) }) }) },
  };
  vm.runInNewContext(fs.readFileSync(new URL('../../../jarvis/agent.js', import.meta.url), 'utf8'), ctx);
  const k = {
    presence: 'hidden', presU: 0, form: 'jarvis', userForm: 'jarvis', R: 22, P: 4, tip: [0, 0],
    PAL: [[0, 0, 0], [10, 20, 30], [20, 40, 60], [60, 180, 170], [220, 255, 250]], L: 4,
    face: { lookX: 0, lookY: 0 }, sq: { kick: noop }, th: noop, put: noop, setPx: noop,
    m: { x: 300, y: 300, vx: 0, vy: 0, radius: 22, drive: null, anchor: null, dragging: false, flung: false, goTo: noop },
    S: noop, stopAct: noop, startAct: noop,
    appear(_v, x, y) { k.presence = 'shown'; k.presU = 1; k.m.x = x; k.m.y = y; events.push('appear'); return true; },
    vanish() { k.presence = 'hidden'; k.presU = 0; events.push('vanish'); return true; },
    async morph(f) { k.form = f; events.push(`morph:${f}`); },
  };
  const p = R.agentPlugin(k);

  // Drawing takes the pen cursor and morphs to cursor form.
  await p.api.pen.take('ink');
  assert.equal(p.api.pen.held, true, 'draw tool still acquires pen cursor');
  assert.equal(k.form, 'cursor', 'draw tool morphs to cursor form');
  assert.equal(k.presence, 'shown', 'draw cursor is visible while drawing');

  // Releasing the pen in notch mode hides the Sidekick instead of hovering beside the mouse pointer.
  await p.api.pen.release();
  assert.equal(p.api.pen.held, false, 'pen released');
  assert.equal(k.presence, 'hidden', 'Sidekick hides when drawing ends in notch mode');
  assert.ok(events.includes('vanish'), 'vanish called on pen.release() in notch mode');

  // Even if shown in notch mode without pen held, moving the pointer never engages cursor-follow drive.
  k.presence = 'shown';
  p.update(0.016, { w: 1512, h: 982, mouse: { active: true, x: 500, y: 400, vx: 0, vy: 0 }, safe: R.safe, reduced: true });
  assert.equal(k.m.drive, null, 'Sidekick does not follow cursor in notch mode when pen is not held');
}

console.log('pointer idle sprite tests: passed');
