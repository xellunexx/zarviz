// The overlay's host bridge (showcase/jarvis/host.js):
// (1) "Jarvis is acting in another app" lets every click through the overlay. It used to be a switch that only the
//     matching "done" turned off, so when the helper or an operator agent was killed mid-action (a timeout, a crash)
//     the "done" never came and every overlay control (Open folder, Stop, Allow, the capsule) stayed dead. It is a
//     lease now: it runs out by itself a little after the longest an action may take, unless it is renewed.
// (2) The sidecar's answer to Copy reaches the button that asked.
// (3) Background agents are shown in the main capsule (their live state, with Cancel), and their events arrive even
//     when no sidekick creature is on screen. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const noop = () => {};
const calls = [], timers = [];
let clock = 1000;
const el = () => new Proxy({ style: {}, setAttribute: noop, addEventListener: noop, focus: noop }, { get: (t, k) => (k in t ? t[k] : noop) });
let over = false;
const window = {
  __TAURI__: { core: { invoke: (cmd, args) => { calls.push([cmd, args]); return Promise.resolve(true); } } },
  Jarvis: { ptr: () => over },
};
const ctx = {
  window, Jarvis: window.Jarvis, navigator: { platform: 'Win32' }, performance: { now: () => clock }, Math, JSON, Promise, Set, Map, Array, Object, String, Number, RegExp, Date,
  document: { createElement: el, addEventListener: noop, body: el(), hidden: false },
  addEventListener: noop, setTimeout: noop, clearTimeout: noop, clearInterval: noop, setInterval: (f, ms) => { timers.push([f, ms]); return timers.length; },
  matchMedia: () => ({ matches: false, addEventListener: noop }), requestAnimationFrame: noop, innerWidth: 1536, innerHeight: 864,
};
vm.runInNewContext(fs.readFileSync(new URL('../../../jarvis/host.js', import.meta.url), 'utf8'), ctx);
const J = window.Jarvis;
const lastHot = () => calls.filter(([c]) => c === 'set_hot').map(([, a]) => a.hot).at(-1);
const tick = () => timers.filter(([, ms]) => ms <= 200).forEach(([f]) => f());

// ---- (3a) agents with no sidekick creature on screen: the events still arrive ----
const homeEvents = [], capsule = [];
J.agentHome = { event: (e, opts) => homeEvents.push([e.type, e.agent?.id, opts?.from ?? null]) };
// Array.from: the list is made inside the page's own context, and a copy made here compares as a plain array.
J.notch = { enabled: false, setAgents: (list) => capsule.push(Array.from(list, (a) => `${a.id}:${a.state}`)) };
window.__jarvisHost({ kind: 'agents', e: { type: 'launch', agent: { id: 'a1', title: 'Landing page', state: 'working', step: 'Writing the page' } } });
assert.deepEqual(homeEvents, [['launch', 'a1', null]], 'no creature yet: the corner still hears the launch');
assert.deepEqual(capsule.at(-1), ['a1:working'], 'and the capsule lists it');

// ---- (3b) the capsule follows each agent: working, waiting for a yes, then gone when it ends ----
let ended = 0;
const hand = { begin: noop, at: noop, end: () => { ended++; } };
const agent = { visible: false, pos: { x: 0, y: 0, r: 10 }, hand, act: noop };
J.tiles = [{ creature: { agent } }];
window.__jarvisHost({ kind: 'agents', e: { type: 'launch', agent: { id: 'a2', title: 'Research', state: 'working' } } });
assert.deepEqual(capsule.at(-1), ['a1:working', 'a2:working']);
window.__jarvisHost({ kind: 'agents', e: { type: 'ask', agent: { id: 'a2', title: 'Research', state: 'waiting', ask: { question: 'Delete it?' } } } });
assert.deepEqual(capsule.at(-1), ['a1:working', 'a2:waiting']);
window.__jarvisHost({ kind: 'agents', e: { type: 'done', agent: { id: 'a1', title: 'Landing page', state: 'done' } } });
assert.deepEqual(capsule.at(-1), ['a2:waiting'], 'a finished one leaves the live list');
window.__jarvisHost({ kind: 'agents', e: { type: 'gone', agent: { id: 'a2', title: 'Research', state: 'stopped' } } });
assert.deepEqual(capsule.at(-1), [], 'stopped: gone too');
window.__jarvisHost({ kind: 'agents', e: { type: 'fail', agent: { id: 'a3', title: 'Tidy', state: 'failed' } } });
assert.deepEqual(capsule.at(-1), [], 'a failure is not live work');
console.log('host agents-in-capsule tests: passed');

// ---- (2) the answer to Copy ----
const answers = [];
J.copied = (m) => answers.push([m.id, m.ok]);
window.__jarvisHost({ kind: 'copied', id: 'c1', ok: true });
assert.deepEqual(answers, [['c1', true]]);
console.log('host copy-answer tests: passed');

// ---- (1) the hands lease ----
over = true;
window.__jarvisPtr(1400, 80, 0);
assert.equal(lastHot(), true, 'a control under the cursor takes the click');
window.__jarvisHost({ kind: 'hands', on: true });
tick();
assert.equal(lastHot(), false, 'acting in another app: clicks go through');
clock += 60_000; tick();
assert.equal(lastHot(), false, 'a minute in: still acting');
// A step lands: the action is alive, so the lease starts again.
window.__jarvisHost({ kind: 'hands', step: { bounds: [10, 10, 20, 20] } });
clock += 100_000; tick();
assert.equal(lastHot(), false, '100 s after its last sign of life: still inside the lease');
// The helper was killed: no "done" ever comes. The lease runs out and the overlay works again.
clock += 30_000; tick();
assert.equal(lastHot(), true, 'the lease ran out: controls take clicks again (before: dead until the next action)');
assert.equal(ended, 1, 'and the Sidekick is given back its own cursor form');
// A normal action still ends the moment its "done" arrives.
window.__jarvisHost({ kind: 'hands', on: true }); tick();
assert.equal(lastHot(), false);
window.__jarvisHost({ kind: 'hands', on: false }); tick();
assert.equal(lastHot(), true, 'done: back at once');
console.log('host hands-lease tests: passed');
