// Item 3: the "your request" floating step card is never drawn anywhere and never attaches/summons anything at the
// mouse pointer, while plan_steps keeps working for the ledger and bar chain. Run: node test/stepcardgone.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const noop = () => {};

// ---- 1. agent-cards.js: trail() never draws, never summons Sidekick, and never opens a pointer card ----
{
  let shownCalls = 0, drawCalls = 0;
  const ctx2d = new Proxy({}, { get: () => () => { drawCalls++; } });
  const basePlugin = {
    over: noop,
    update: noop,
    quiet: () => true,
    extent: () => null,
    api: { show: () => { shownCalls++; } },
  };
  const window = {
    Jarvis: {
      clamp: (v, a, b) => (v < a ? a : v > b ? b : v),
      glass: { MONO: 'monospace', chrome: () => { drawCalls++; }, typed: () => { drawCalls++; }, pen: () => { drawCalls++; }, wrapRows: () => ['x'], textW: () => 20, ringPts: () => [] },
      agentPlugin: () => basePlugin,
    },
  };
  const ctx = {
    window, performance, Math, innerWidth: 1512, innerHeight: 982,
    matchMedia: () => ({ matches: true }),
  };
  vm.runInNewContext(fs.readFileSync(new URL('../../../jarvis/agent-cards.js', import.meta.url), 'utf8'), ctx);
  const p = window.Jarvis.agentPlugin({ presence: 'shown', presU: 1, m: { x: 400, y: 300 }, R: 24, P: 4, S: noop });
  p.api.cards.trail({ head: 'YOUR REQUEST', steps: [{ text: 'First step', state: 'now' }, { text: 'Second step', state: '' }], final: false });
  p.update(0.016, {});
  p.over(ctx2d, {});
  assert.equal(shownCalls, 0, 'trail never summons the Sidekick to the pointer');
  assert.equal(p.api.cards.open, false, 'trail card never opens');
  assert.equal(drawCalls, 0, 'trail card never draws anything on canvas');
  assert.equal(p.extent(), null, 'trail card adds no extent');
}

// ---- 2. notch.js: setPlan() never renders .nc-aplan checklist card or pops open .nc-body ----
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
      on: {}, addEventListener(t, f) { (this.on[t] ??= []).push(f); },
      animate: () => ({ cancel: noop }), getAnimations: () => [], getContext: () => new Proxy({}, { get: () => noop }),
      closest: () => null, setPointerCapture: noop, remove: noop,
      scrollHeight: 0, scrollWidth: 80, offsetHeight: 0, offsetWidth: 0, scrollTop: 0, clientHeight: 0,
    };
    els.push(base);
    return base;
  }
  const document = { head: node('head'), body: node('body'), createElement: node, addEventListener: noop, fonts: null };
  const rafs = [];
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
  const q = (s) => capsule.querySelector(s);

  R.notch.enabled = true;
  R.notch.setPlan({ turn: 1, head: 'YOUR REQUEST', steps: [{ text: 'Check logs', state: 'now' }, { text: 'Fix bug', state: '' }] });
  rafs.splice(0).forEach((f) => f(100));
  assert.equal(q('.nc-aplan').hidden, true, 'capsule plan card stays hidden');
  assert.equal(capsule.classList.contains('full'), false, 'setPlan does not pop open the dropdown body');
}

// ---- 3. sidekick.mjs & tools.mjs: no promise of a visible checklist card; ledger wiring stays intact ----
{
  const sidekick = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  const tools = fs.readFileSync(new URL('../tools.mjs', import.meta.url), 'utf8');
  assert.doesNotMatch(sidekick, /also show them with plan_steps/, 'system prompt no longer tells model to show a checklist card');
  assert.doesNotMatch(tools, /Shows the user a checklist of the parts/, 'plan_steps description no longer promises a visible checklist card');
  assert.match(sidekick, /const kept = lanePlan\(/, 'plan_steps ledger wiring stays intact');
}

console.log('step card gone tests: passed');
