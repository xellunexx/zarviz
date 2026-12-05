// Item 2: live chronological process chain inside the bar's black space (.nc-chain), visible whether Thoughts is on
// or off, unfiltered, newest on the right, never blinking, and never opening a popup bubble. Run: node test/barchain.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const noop = () => {};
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
const rafs = [], timers = [];
const frames = () => rafs.splice(0).forEach((f) => f(100));
const flush = () => { while (timers.length) timers.shift()(); };
const ctx = {
  window: {}, document, Math, performance, innerWidth: 1512, innerHeight: 982, devicePixelRatio: 2,
  matchMedia: () => ({ matches: true, addEventListener: noop }), addEventListener: noop,
  requestAnimationFrame: (f) => { rafs.push(f); return rafs.length; }, cancelAnimationFrame: noop,
  setTimeout: (f) => { timers.push(f); return 0; }, clearTimeout: noop,
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
};
ctx.window.Jarvis = { safe: { top: 38, notch: { x: 666, w: 180, h: 38 } }, wake: noop };
vm.runInNewContext(fs.readFileSync(new URL('../../../jarvis/notch.js', import.meta.url), 'utf8'), ctx);
const R = ctx.window.Jarvis;
const capsule = els.find((e) => e.className?.startsWith?.('nc '));
const q = (s) => capsule.querySelector(s);
const chainEl = q('.nc-chain');
const chainItems = () => chainEl.children.filter((c) => c.className?.startsWith?.('nc-chain-item'));
const chainTexts = () => chainItems().map((c) => c.textContent);

// 1. Thoughts OFF: in-bar chain is visible and shows every execution step in order without opening a popup body.
R.notch.enabled = true;
R.notch.setThoughts(false);
R.notch.begin();
R.notch.activity({ seq: 1, phase: 'heard', state: 'running', text: 'Heard you' });
R.notch.activity({ seq: 2, phase: 'thinking', state: 'running', text: 'Thinking, Gemini 4' });
R.notch.tool('Reading notes.md');
R.notch.activity({ seq: 3, phase: 'tool', state: 'running', text: 'Reading notes.md' }); // deduped with tool()
R.notch.setPlan({ turn: 1, head: 'YOUR REQUEST', steps: [{ text: 'Check config', state: 'now' }, { text: 'Apply fix', state: '' }] });
R.notch.activity({ seq: 4, phase: 'tool', state: 'done', text: 'Read notes.md' });
R.notch.activity({ seq: 5, phase: 'tool', state: 'running', text: 'Searching the web' });
R.notch.activity({ seq: 6, phase: 'tool', state: 'running', text: 'Running node.exe' });
R.notch.activity({ seq: 7, phase: 'stalled', state: 'waiting', text: 'Still waiting for Gemini 4 (20 s)' });
R.notch.activity({ seq: 8, phase: 'answering', state: 'running', text: 'Answering' });
frames();

assert.equal(chainEl.hidden, false, 'process chain is visible in the bar even with Thoughts off');
assert.equal(capsule.classList.contains('full'), false, 'chain lives inside the compact bar, not a popup body');
assert.equal(q('.nc-thoughts').hidden, true, 'thoughts panel stays hidden');
assert.equal(q('.nc-activity').hidden, true, 'activity dropdown stays hidden');
assert.deepEqual(chainTexts(), [
  'Heard you',
  'Thinking, Gemini 4',
  'Reading notes.md',
  'Check config',
  'Read notes.md',
  'Searching the web',
  'Running node.exe',
  'Still waiting for Gemini 4 (20 s)',
  'Answering',
], 'every step appears live in exact order without summary filtering');

// Newest step is at the right with .cur; older steps carry .prev / .old.
const items = chainItems();
assert.match(items.at(-1).className, /\bcur\b/, 'newest step is highlighted at the right');
assert.match(items.at(-2).className, /\bprev\b/, 'previous step is dimmed slightly');
assert.match(items[0].className, /\bold\b/, 'older steps fade away');
assert.equal(items.at(-2).dataset.state, 'waiting', 'waiting step carries steady waiting state');

// 2. Thoughts ON: chain stays visible as well.
R.notch.setThoughts(true);
frames();
assert.equal(chainEl.hidden, false, 'process chain stays visible with Thoughts on');
R.notch.setThoughts(false);

// 3. New turn resets the chain cleanly; bounded to 24 entries; close() clears it.
R.notch.activity({ seq: 9, phase: 'heard', state: 'running', text: 'Heard you' });
for (let i = 10; i < 45; i++) R.notch.activity({ seq: i, phase: 'tool', state: 'running', text: `Step ${i}` });
assert.equal(chainTexts().length, 24, 'chain stays bounded at 24 entries');
assert.equal(chainTexts().at(-1), 'Step 44', 'newest entry is kept at the right');

R.notch.close(); flush();
assert.equal(chainEl.hidden, true, 'chain clears and hides when capsule closes');

// 4. Zero infinite CSS animations in notch.js stylesheet.
const css = document.head.children.map((c) => c.textContent || '').join('\n');
assert.doesNotMatch(css, /\binfinite\b/i, 'process chain adds zero blinking/infinite animations');

console.log('bar chain tests: passed');
