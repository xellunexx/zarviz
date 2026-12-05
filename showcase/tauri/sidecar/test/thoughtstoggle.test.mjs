// Item 7: when Thoughts is toggled off, no thought bubble, thought box or thought pop-up may appear on any path
// (Classic agent.think(), notch .nc-thoughts, standalone .jt-box, or .nc-activity dropdown). Run: node test/thoughtstoggle.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const noop = () => {};

// ---- 1. Classic mode (host.js): agent.think() never opens a thought bubble while Thoughts is off ----
{
  const bubbles = [];
  const bubble = (kind, opts) => {
    const h = {
      kind, opts, text: '', closed: false,
      append(t) { h.text += t; }, end() { h.closed = true; }, close() { h.closed = true; },
      done() { h.closed = true; }, target: noop, state: {},
      get open() { return !h.closed; },
      closedPromise: Promise.resolve(),
    };
    bubbles.push(h);
    return h;
  };
  const agent = {
    visible: true, pos: { x: 0, y: 0, r: 10 }, hide: noop, setAuto: noop, show: () => false, act: noop,
    working: noop, hush: noop, typing: () => false, hand: { end: noop },
    listen: (o) => bubble('listen', o), prompt: (o) => bubble('prompt', o),
    say: (_, o) => bubble('say', o), think: (t, o) => bubble('think', { t, ...o }),
    tool: () => { const h = bubble('tool'); h.closed = Promise.resolve(); return h; },
  };
  const el = () => new Proxy({ style: {}, setAttribute: noop, addEventListener: noop, focus: noop, blur: noop }, { get: (t, k) => (k in t ? t[k] : noop) });
  let showT = false;
  let onOff = null;
  const window = {
    __TAURI__: { core: { invoke: () => Promise.resolve(true) } },
    Jarvis: {
      ptr: () => false,
      tiles: [{ creature: { agent } }],
      notch: {
        enabled: false,
        get thoughtsShown() { return showT; },
        setThoughts(v) { showT = !!v; if (!showT) onOff?.(); },
        clearThoughts: noop, recordThought: noop, recordTool: noop,
        set onThoughtsOff(fn) { onOff = fn; },
        get onThoughtsOff() { return onOff; },
      },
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

  // Thoughts off (default + explicit ui_prefs): start, thinking, and tool completion never spawn a thought bubble.
  host({ kind: 'ui_prefs', opacity: 1, showThoughts: false, showActivity: true });
  host({ kind: 'agent', e: { type: 'start' } });
  host({ kind: 'agent', e: { type: 'thinking', text: 'hidden chain of thought' } });
  host({ kind: 'agent', e: { type: 'tool', id: 't1', anim: { tool: 'web', label: 'Searching' } } });
  host({ kind: 'agent', e: { type: 'tool_end', id: 't1', isError: false } });
  await Promise.resolve();
  assert.equal(bubbles.filter((b) => b.kind === 'think').length, 0, 'Classic mode: zero thought bubbles while Thoughts is off');
  host({ kind: 'agent', e: { type: 'done' } });

  // Thoughts on: thought bubble is allowed; toggling off mid-turn closes it immediately and blocks further thoughts.
  host({ kind: 'ui_prefs', opacity: 1, showThoughts: true, showActivity: true });
  host({ kind: 'agent', e: { type: 'start' } });
  host({ kind: 'agent', e: { type: 'thinking', text: 'visible thought' } });
  const thinkBubbles = bubbles.filter((b) => b.kind === 'think');
  assert.equal(thinkBubbles.length, 1, 'Classic mode: thought bubble opens when Thoughts is on');
  assert.equal(thinkBubbles[0].closed, false);

  host({ kind: 'ui_prefs', opacity: 1, showThoughts: false, showActivity: true });
  assert.equal(thinkBubbles[0].closed, true, 'toggling Thoughts off closes an open thought bubble immediately');
  host({ kind: 'agent', e: { type: 'thinking', text: 'should stay hidden' } });
  assert.equal(bubbles.filter((b) => b.kind === 'think').length, 1, 'no new thought bubble after toggle off');
}

// ---- 2. Notch / capsule mode (notch.js): no thought box, jt-box, or activity dropdown pops while Thoughts is off ----
{
  const els = [];
  function node(tag) {
    const attrs = {}, kids = [], found = {};
    const base = {
      tag, attrs, style: { set: [], setProperty(k, v) { this.set.push([k, v]); } }, dataset: {}, textContent: '', hidden: false, isConnected: true, width: 0, height: 0,
      classList: { set: new Set(), add(...c) { c.forEach((x) => this.set.add(x)); }, remove(...c) { c.forEach((x) => this.set.delete(x)); }, contains(c) { return this.set.has(c); }, toggle(c, on) { if (on ?? !this.set.has(c)) this.set.add(c); else this.set.delete(c); return this.set.has(c); } },
      setAttribute(k, v) { attrs[k] = String(v); }, getAttribute: (k) => attrs[k] ?? null,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 500, bottom: 60, width: 500, height: 60 }),
      querySelector: (q) => (found[q] ??= node('div')), querySelectorAll: () => [], appendChild: (c) => kids.push(c), append: (...c) => kids.push(...c),
      replaceChildren(...c) { kids.length = 0; kids.push(...c); }, get children() { return kids; },
      on: {}, addEventListener(t, f) { (this.on[t] ??= []).push(f); }, fire(t, ev = {}) { (this.on[t] ?? []).forEach((f) => f({ stopPropagation: noop, preventDefault: noop, target: base, currentTarget: base, ...ev })); },
      animate: () => ({ cancel: noop }), getAnimations: () => [], getContext: () => new Proxy({}, { get: () => noop }),
      closest: () => null, setPointerCapture: noop, remove: noop,
      scrollHeight: 0, scrollWidth: 80, offsetHeight: 0, offsetWidth: 0, scrollTop: 0, clientHeight: 0,
    };
    els.push(base);
    return base;
  }
  const document = { head: node('head'), body: node('body'), createElement: node, addEventListener: noop, fonts: null };
  const rafs = [];
  const frames = () => rafs.splice(0).forEach((f) => f(100));
  const ctx = {
    window: {}, document, Math, performance, innerWidth: 1512, innerHeight: 982, devicePixelRatio: 2,
    matchMedia: () => ({ matches: true, addEventListener: noop }), addEventListener: noop,
    requestAnimationFrame: (f) => { rafs.push(f); return rafs.length; }, cancelAnimationFrame: noop, setTimeout: noop, clearTimeout: noop,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  };
  ctx.window.Jarvis = { safe: { top: 38, notch: { x: 666, w: 180, h: 38 } }, wake: noop };
  vm.runInNewContext(fs.readFileSync(new URL('../../../jarvis/notch.js', import.meta.url), 'utf8'), ctx);
  const R = ctx.window.Jarvis;
  const capsule = els.find((e) => e.className?.startsWith?.('nc '));
  const jtBox = els.find((e) => e.className === 'jt-box');
  const q = (s) => capsule.querySelector(s);

  R.notch.enabled = true;
  R.notch.setThoughts(false);
  R.notch.think('private reasoning');
  R.notch.recordThought('more private reasoning');
  R.notch.activity({ seq: 1, phase: 'heard', state: 'done', text: 'Heard you' });
  R.notch.activity({ seq: 2, phase: 'thought', state: 'running', text: 'private thought' });
  R.notch.activity({ seq: 3, phase: 'tool', state: 'running', text: 'Reading file' });
  frames();

  assert.equal(q('.nc-thoughts').hidden, true, 'capsule thoughts box stays hidden when Thoughts is off');
  assert.equal(jtBox.hidden, true, 'standalone thought box stays hidden when Thoughts is off');
  assert.equal(q('.nc-activity').hidden, true, 'activity dropdown box stays hidden when Thoughts is off');
  assert.equal(capsule.classList.contains('full'), false, 'capsule stays compact instead of popping open body card');

  // Even switching notch off (Classic mode) leaves jtBox hidden while Thoughts is off.
  R.notch.enabled = false;
  assert.equal(jtBox.hidden, true, 'jtBox stays hidden in Classic mode when Thoughts is off');
}

// ---- 3. Sidecar (sidekick.mjs): thinking_delta does not emit thinking UI events when config.showThoughts is off ----
{
  const sidekick = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  assert.match(
    sidekick,
    /else if \(e\.type === 'thinking_delta'\) \{[\s\S]{0,140}?if \(config\.showThoughts\) \{\s*if \(!thoughtSent\) \{ thoughtSent = true; activityStream\.thought\(turn, e\.text\); \}\s*ui\(\{ kind: 'agent', e: \{ type: 'thinking', text: e\.text \} \}\);\s*\}\s*\}/,
    'sidekick gates both activityStream.thought and thinking UI events on config.showThoughts'
  );
}

console.log('thoughts toggle tests: passed');
