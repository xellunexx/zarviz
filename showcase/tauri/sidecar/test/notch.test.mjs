// The notch capsule (#86): off unless picked, only on a Mac with a notched screen (notch.mjs), and in the overlay
// (showcase/jarvis/notch.js) it takes clicks only with something to act on and tells screen readers the whole reply
// once, not every streamed word. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { pickNotch } from '../notch.mjs';

assert.equal(pickNotch({ notchScreen: true, pick: undefined }), 'off', 'off until picked');
assert.equal(pickNotch({ notchScreen: true, pick: 'drop' }), 'drop');
assert.equal(pickNotch({ notchScreen: true, pick: 'spread' }), 'spread');
// The capsule comes to Windows, Linux and Macs without a notch; the notch style needs a notch, else it's the capsule.
assert.equal(pickNotch({ notchScreen: false, pick: 'drop' }), 'drop', 'no notched screen: the capsule still');
assert.equal(pickNotch({ notchScreen: false, pick: 'spread' }), 'drop', 'no notch to widen out of');
assert.equal(pickNotch({ notchScreen: false, pick: undefined }), 'off');
assert.equal(pickNotch({ notchScreen: true, pick: 'nonsense' }), 'off');

// A stand-in DOM: every element answers anything, and covers the box 0..500 x 0..60.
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
    on: {}, addEventListener(t, f) { (this.on[t] ??= []).push(f); }, fire(t, ev = {}) { (this.on[t] ?? []).forEach((f) => f({ stopPropagation: noop, preventDefault: noop, target: base, currentTarget: base, ...ev })); }, animate: () => ({ cancel: noop }), getAnimations: () => [], getContext: () => new Proxy({}, { get: () => noop }),
    closest: () => null, setPointerCapture: noop, remove: noop,
    scrollHeight: 0, offsetHeight: 0, offsetWidth: 0, scrollTop: 0, clientHeight: 0,
  };
  els.push(base);
  return base;
}
const document = { head: node('head'), body: node('body'), createElement: node, addEventListener: noop, fonts: null };
const timers = [], rafs = [];
const frames = (n = 3) => { for (let i = 0; i < n; i++) rafs.splice(0).forEach((f) => f(0)); };
const ctx = {
  window: {}, document, Math, performance, innerWidth: 1512, innerHeight: 982, devicePixelRatio: 2,
  matchMedia: () => ({ matches: true, addEventListener: noop }), addEventListener: noop,
  requestAnimationFrame: (f) => { rafs.push(f); return rafs.length; }, cancelAnimationFrame: noop, setTimeout: (f) => { timers.push(f); return 0; }, clearTimeout: noop,
  // The capsule here is the floating pill, as in the app (its look comes from the setting; this stand-in's class
  // attribute never reached its class list, so these tests used to run on the notch shape by accident). The pill
  // reads its card's height from the computed style.
  getComputedStyle: () => ({ getPropertyValue: () => '' }),
};
ctx.window.Jarvis = { safe: { top: 38, notch: { x: 666, w: 180, h: 38 } }, wake: noop };
vm.runInNewContext(fs.readFileSync(new URL('../../../jarvis/notch.js', import.meta.url), 'utf8'), ctx);
const R = ctx.window.Jarvis;
const sr = els.find((e) => e.className === 'nc-sr');
const flush = () => { while (timers.length) timers.shift()(); };
const capsule = els.find((e) => e.className?.startsWith?.('nc '));
assert.ok(sr && capsule, 'capsule and its screen-reader line are made');
assert.equal(capsule.attrs['aria-live'], undefined, 'the capsule itself is not a live region');

R.notch.enabled = true;
R.notch.think();
// While it works, the pill carries Cancel and can be dragged, so it takes clicks; everywhere else they still go to the
// app below. (Before: a thinking capsule took no clicks at all, so there was no way to cancel or move it.)
assert.equal(R.notchHit(100, 20), true, 'thinking: the pill takes clicks (Cancel, drag)');
assert.equal(R.notchHit(100, 20, false), true);
assert.equal(R.notchHit(900, 400), false, 'thinking: away from the pill, clicks go to the app below');
R.notch.text('Hello ');
R.notch.text('there.');
flush();
assert.equal(sr.textContent, '', 'streaming words are not read out');
assert.equal(R.notchHit(100, 20), true, 'a reply can be clicked (fold it, open it)');
R.notch.done();
flush();
assert.equal(sr.textContent, 'Hello there.', 'the whole reply is read once');
// Each line is its own block with its own direction, so an Arabic line runs right to left and an English one doesn't.
{
  const textBlock = capsule.querySelector('.nc-text');
  assert.deepEqual(textBlock.children.map((c) => c.dir), ['auto'], 'a reply is a block with an automatic direction');
  assert.ok(textBlock.children.every((c) => c.className === 'nc-line'));
}
R.notch.close(); flush();
R.notch.text('English line\nمرحباً بك\n'); flush();
{
  const lines = capsule.querySelector('.nc-text').children;
  assert.equal(lines.length, 3, 'one block per line');
  assert.deepEqual(lines.map((c) => c.dir), ['auto', 'auto', 'auto']);
  assert.deepEqual(lines.map((c) => c.textContent), ['English line', 'مرحباً بك', '\u200b'], 'an empty line keeps its height');
}
R.notch.close(); flush();
R.notch.prompt('Run npm test?', ['Allow', "Don't allow"], noop);
flush();
assert.equal(sr.textContent, 'Run npm test?');
assert.equal(R.notchHit(100, 20), true, 'Allow buttons take clicks');
assert.equal(R.notchHit(900, 20), false, 'outside it, never');
assert.equal(R.notchTakes(), true, 'Linux gets its box as a click area while it has buttons');
// A line said while it's closed ("I heard you…") is measured once it's open, so its card fits it (it kept the last
// reply's height, and lost its bottom padding).
R.notch.close(); flush(); frames();
const card = capsule.querySelector('.nc-body');
card.style.set.length = 0;
R.notch.say("I heard you, but didn't catch any words.");
frames();
assert.ok(card.style.set.some(([k]) => k === '--bh'), 'the card is sized for the line');
// Talking again while the last turn is still finishing: that turn's end (or error) arrives once the mic is on, and the
// capsule keeps listening instead of closing.
R.notch.close(); flush(); frames();
R.notch.listen();
R.notch.done();
assert.equal(R.notch.active, true, 'the cut-short turn ending leaves it listening');
R.notch.fail('stopped');
assert.equal(capsule.dataset.mode, 'listen', 'an error from it does too');
// A long reply scrolls: new words keep the newest line in view, unless they scrolled up to read, and only their own
// scrolling (not the text being replaced as words stream in) counts as scrolling up.
R.notch.close(); flush(); frames();
{
  const t = capsule.querySelector('.nc-text');
  t.scrollHeight = 1000; t.clientHeight = 140;
  R.notch.text('a long reply'); frames();
  assert.equal(t.scrollTop, 1000, 'it follows the newest line');
  t.scrollTop = 0; t.fire('scroll'); // the text was replaced, not scrolled by them
  R.notch.text(' and more'); frames();
  assert.equal(t.scrollTop, 1000, 'a scroll they didn\'t make leaves it following');
  t.fire('wheel'); t.scrollTop = 300; t.fire('scroll');
  R.notch.text(' and more'); frames();
  assert.equal(t.scrollTop, 300, 'scrolled up to read: new words leave it where it is');
  t.fire('wheel'); t.scrollTop = 860; t.fire('scroll');
  R.notch.text(' and more'); frames();
  assert.equal(t.scrollTop, 1000, 'back at the bottom: it follows again');
  t.fire('wheel'); t.scrollTop = 300; t.fire('scroll');
  R.notch.close(); flush(); frames(); R.notch.text('a new reply'); frames();
  assert.equal(t.scrollTop, 1000, 'a new reply starts at its newest line');
}
console.log('notch tests: passed');

// ---------- the capsule's own controls ----------
{
  const sent = [], rawCopies = [], artifactCopies = [];
  // Messages are made inside the page's own context: a JSON copy compares as a plain object here.
  R.send = (m) => sent.push(JSON.parse(JSON.stringify(m)));
  R.copyText = (t) => { rawCopies.push(t); };
  R.copyArtifact = (t) => { artifactCopies.push(t); };
  const q = (s) => capsule.querySelector(s);
  R.notch.close(); flush(); frames();

  // Background agents show in the capsule by themselves: what each is doing, and a Cancel of its own.
  R.notch.setAgents([{ id: 'a1', title: 'Landing page', state: 'working', step: 'Writing the page' }, { id: 'a2', title: 'Research', state: 'waiting', ask: { question: 'Delete the old notes?' } }]);
  frames();
  assert.equal(R.notch.active, true, 'agents bring the capsule out without a turn running');
  const strip = q('.nc-agents');
  assert.equal(strip.hidden, false);
  assert.equal(strip.children.length, 2, 'one row each');
  const [row1, row2] = strip.children;
  const texts = (row) => row.children[1].children.map((c) => c.textContent).join('');
  assert.equal(texts(row1), 'Landing page · Writing the page');
  assert.equal(texts(row2), 'Research · Waiting for your OK');
  assert.equal(q('.nc-label').textContent, '2 agents working', 'the pill says so');

  // Its status moves on: the same row and the same Cancel button, updated in place (they used to be rebuilt on every
  // re-fit, which swapped the button out from under a press).
  const cancel1 = row1.children[2];
  R.notch.setAgents([{ id: 'a1', title: 'Landing page', state: 'working', step: 'Checking the links' }, { id: 'a2', title: 'Research', state: 'waiting' }]);
  frames(5);
  assert.equal(strip.children[0], row1, 'the row is kept');
  assert.equal(strip.children[0].children[2], cancel1, 'and so is its Cancel button');
  assert.equal(texts(row1), 'Landing page · Checking the links');

  // Cancel on a row stops that agent, and only that agent.
  cancel1.fire('click');
  assert.deepEqual(sent, [{ type: 'agent_stop', id: 'a1' }]);
  assert.equal(cancel1.textContent, 'Stopping…');
  assert.equal(cancel1.disabled, true);

  // Cancel on the capsule stops the running answer through the sidecar's Stop, and leaves the agents alone.
  sent.length = 0;
  q('.nc-btn-stop').fire('click');
  assert.deepEqual(sent, [{ type: 'cancel_turn' }], 'one message: the answer, not every agent');
  sent.length = 0;
  q('.nc-rbtn-stop').fire('click');
  assert.deepEqual(sent, [{ type: 'cancel_turn' }], 'the pill\'s Cancel does the same');

  // One ends: its row goes, the other stays.
  R.notch.setAgents([{ id: 'a2', title: 'Research', state: 'working', step: 'Reading' }]);
  frames();
  assert.equal(strip.children.length, 1);
  assert.equal(strip.children[0], row2);
  assert.equal(q('.nc-label').textContent, '1 agent working');
  // The last one ends: the strip is gone.
  R.notch.setAgents([]);
  frames();
  assert.equal(strip.hidden, true);
  assert.equal(strip.children.length, 0);

  // Copy on the output copies what was made (the artifact picker); Copy on the thought log copies the log as it is.
  sent.length = 0;
  R.notch.text('Here it is:\n\n```\nnpm test\n```'); frames();
  q('.nc-btn-copy').fire('click');
  assert.deepEqual(artifactCopies, ['Here it is:\n\n```\nnpm test\n```'], 'the reply goes to the artifact picker');
  R.notch.setThoughts(true);
  R.notch.recordTool('searching the web');
  R.notch.recordThought('First idea:\n\nsecond idea');
  frames();
  q('.nc-btn-copy-thoughts').fire('click');
  assert.equal(rawCopies.length, 1, 'the thought log is copied as it is');
  assert.match(rawCopies[0], /searching the web/);
  assert.match(rawCopies[0], /First idea:\n\nsecond idea/, 'nothing picked out of it');

  // The thought-process toggle tells the sidecar, which saves it (uiwire.mjs).
  sent.length = 0;
  q('.nc-btn-thoughts').fire('click');
  assert.deepEqual(sent, [{ type: 'set_thoughts', on: false }]);
  assert.equal(R.notch.thoughtsShown, false);

  // Talking while a job runs: the pill listens, and the reply being written is not cleared or split.
  R.notch._busy = () => true;
  R.notch.text(' and it keeps going'); frames();
  const beforeListen = q('.nc-text').children.map((c) => c.textContent).join('\n');
  R.notch.listen(); frames();
  assert.equal(capsule.dataset.mode, 'listen', 'the pill says it is listening');
  assert.equal(q('.nc-text').children.map((c) => c.textContent).join('\n'), beforeListen, 'the reply in the box is untouched');
  R.notch.text(', word after word'); frames();
  assert.ok(q('.nc-text').children.map((c) => c.textContent).join('\n').startsWith(beforeListen), 'and goes on from where it was');
  R.notch._busy = () => false;

  // Close on the output box takes the output away for good, whatever else is going on.
  R.notch.text(' more'); frames();
  q('.nc-btn-close').fire('click'); flush(); frames();
  assert.equal(q('.nc-text').textContent, '', 'closed: the text is gone');

  // Item 1: no blinking or looping animations anywhere in the bar or its pills.
  const injectedCss = document.head.children.map((c) => c.textContent || '').join('\n');
  assert.doesNotMatch(injectedCss, /\binfinite\b/i, 'no infinite CSS animation in notch.js');
  assert.doesNotMatch(injectedCss, /nc-alert-blink|nc-alert-ring/, 'alert blink/ring keyframes are gone');
  R.notch.setAgentMonitor({ summary: { activeCount: 1, unreadCount: 2, highestSeverity: 'warn' } });
  assert.equal(capsule.classList.contains('has-alert'), true, 'alert state still marks capsule steadily');
  assert.equal(q('.nc-rbtn-agents').classList.contains('has-alert'), true, 'alert state still marks Agents pill steadily');
  R.notch.setThoughts(true);
  R.notch.activity({ seq: 1, phase: 'heard', state: 'running', text: 'Listening' });
  R.notch.activity({ seq: 2, phase: 'tool', state: 'running', text: 'Reading file' });
  const marks = q('.nc-activity-rows').children.map((r) => r.children[0]?.className || '');
  assert.equal(marks.length, 2, 'activity marks rendered when thoughts are on');
  assert.ok(marks.every((c) => !/\bpulse\b/.test(c)), 'activity marks never carry pulse animation');
  R.notch.setThoughts(false);
  R.notch.setAgentMonitor({ summary: { activeCount: 0, unreadCount: 0 } });
  console.log('notch controls tests: passed');
}

// Item 1 regression: with reduced-motion OFF, ticking activity status once a second must never animate .nc-status
// (which wraps the Agents/Thoughts/Cancel/Restore pills and used to blink them every second).
{
  let statusAnimCalls = 0;
  const els2 = [];
  function node2(tag) {
    const attrs = {}, kids = [], found = {};
    const base = {
      tag, attrs, style: { set: [], setProperty(k, v) { this.set.push([k, v]); } }, dataset: {}, textContent: '', hidden: false, isConnected: true, width: 0, height: 0,
      classList: { set: new Set(), add(...c) { c.forEach((x) => this.set.add(x)); }, remove(...c) { c.forEach((x) => this.set.delete(x)); }, contains(c) { return this.set.has(c); }, toggle(c, on) { if (on ?? !this.set.has(c)) this.set.add(c); else this.set.delete(c); return this.set.has(c); } },
      setAttribute(k, v) { attrs[k] = String(v); }, getAttribute: (k) => attrs[k] ?? null,
      getBoundingClientRect: () => ({ left: 0, top: 0, right: 500, bottom: 60, width: 500, height: 60 }),
      querySelector(q) {
        if (!found[q]) {
          const n = node2('div');
          if (q === '.nc-status') n.animate = () => { statusAnimCalls++; return { cancel: noop }; };
          found[q] = n;
        }
        return found[q];
      },
      querySelectorAll(q) {
        if (/g-drop/.test(q)) return [node2('i'), node2('i')];
        if (/g-notch|g-tongue|g-pill/.test(q)) return [node2('i')];
        return [];
      }, appendChild: (c) => kids.push(c), append: (...c) => kids.push(...c),
      replaceChildren(...c) { kids.length = 0; kids.push(...c); }, get children() { return kids; },
      on: {}, addEventListener(t, f) { (this.on[t] ??= []).push(f); }, animate: () => ({ cancel: noop }), getAnimations: () => [], getContext: () => new Proxy({}, { get: () => noop }),
      closest: () => null, setPointerCapture: noop, remove: noop,
      scrollHeight: 0, scrollWidth: 80, offsetHeight: 0, offsetWidth: 0, scrollTop: 0, clientHeight: 0,
    };
    els2.push(base);
    return base;
  }
  const doc2 = { head: node2('head'), body: node2('body'), createElement: node2, addEventListener: noop, fonts: null };
  let fakeNow = 1000;
  const rafs2 = [];
  const ctx2 = {
    window: {}, document: doc2, Math, performance: { now: () => fakeNow }, innerWidth: 1512, innerHeight: 982, devicePixelRatio: 2,
    matchMedia: () => ({ matches: false, addEventListener: noop }), addEventListener: noop,
    requestAnimationFrame: (f) => { rafs2.push(f); return rafs2.length; }, cancelAnimationFrame: noop, setTimeout: noop, clearTimeout: noop,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  };
  ctx2.window.Jarvis = { safe: { top: 38, notch: { x: 666, w: 180, h: 38 } }, wake: noop };
  vm.runInNewContext(fs.readFileSync(new URL('../../../jarvis/notch.js', import.meta.url), 'utf8'), ctx2);
  const R2 = ctx2.window.Jarvis;
  R2.notch.enabled = true;
  R2.notch.activity({ seq: 1, phase: 'heard', state: 'running', text: 'Thinking' });
  R2.notch.activity({ seq: 2, phase: 'tool', state: 'running', text: 'Reading file' });
  for (let s = 0; s < 5; s++) {
    fakeNow += 1000;
    rafs2.splice(0).forEach((f) => f(fakeNow));
  }
  assert.equal(statusAnimCalls, 0, 'status slot / pill buttons never run fade/blink animation on activity ticks');
  console.log('notch no-blink tests: passed');
}
