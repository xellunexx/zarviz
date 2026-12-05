// Item 5: talking to Jarvis while it is busy — a held take stays open for the whole hold (neither sidecar nor bar
// cuts it early), text is delivered once per take, and at most ONE interrupt prompt may be open at a time (deduped or
// replaced rather than stacking 20 cards). Run: node test/talkwhilebusy.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createSideLane } from '../sidelane.mjs';

const noop = () => {};

// ---- 1. sidelane.mjs: dedupe identical takes and replace (never stack) unanswered interrupt prompts ----
{
  let openPrompts = 0, maxOpenPrompts = 0, chooseCalls = 0;
  const queued = [];
  const resolvers = [];
  const l = createSideLane({
    userName: 'Xel',
    ask: async () => ({ text: '{"kind":"interrupt","say":"Interrupt the current job?"}' }),
    job: () => ({ request: 'Long task', doing: 'Working', recent: [], agents: '', ms: 10_000 }),
    tell: noop,
    note: () => false,
    choose: ({ heard, signal }) => {
      chooseCalls++;
      openPrompts++;
      maxOpenPrompts = Math.max(maxOpenPrompts, openPrompts);
      return new Promise((resolve) => {
        const done = (v) => { openPrompts--; resolve(v); };
        signal?.addEventListener('abort', () => done('replaced'), { once: true });
        resolvers.push({ heard, done });
      });
    },
    enqueue: (text, opts) => queued.push({ text, opts }),
  });

  // Take 1 opens an interrupt prompt.
  const p1 = l.heard('stop everything and open mail');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(openPrompts, 1, 'first take opens one interrupt prompt');

  // Exact duplicate retry while unanswered: deduped immediately, no second prompt.
  const dup = await l.heard('Stop everything and open mail!');
  assert.equal(dup, 'deduped', 'duplicate take is deduped while prompt is unanswered');
  assert.equal(openPrompts, 1);
  assert.equal(chooseCalls, 1);

  // 10 more different takes while unanswered: each replaces the earlier one so at most ONE prompt is open at once.
  const pending = [p1];
  for (let i = 2; i <= 11; i++) {
    pending.push(l.heard(`different request ${i}`));
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(openPrompts, 1, `take ${i} replaces prior unanswered prompt (never stacks)`);
  }
  assert.equal(maxOpenPrompts, 1, 'at most one interrupt prompt ever open concurrently');

  // Answer the single remaining prompt (take 11) with 'interrupt'.
  resolvers.at(-1).done('interrupt');
  const results = await Promise.all(pending);
  assert.equal(results.filter((r) => r === 'replaced').length, 10, 'earlier 10 unanswered prompts were cleanly replaced');
  assert.equal(results.at(-1), 'interrupted', 'latest take delivered once');
  assert.deepEqual(queued.map((q) => [q.text, q.opts.interrupt]), [['different request 11', true]], 'only the answered take was enqueued');
}

// ---- 2. notch.js: listening lock holds 'listen' mode for the entire hold despite busy job events ----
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
  let fakeNow = 1000;
  const ctx = {
    window: {}, document, Math, performance: { now: () => fakeNow }, innerWidth: 1512, innerHeight: 982, devicePixelRatio: 2,
    matchMedia: () => ({ matches: true, addEventListener: noop }), addEventListener: noop,
    requestAnimationFrame: (f) => { rafs.push(f); return rafs.length; }, cancelAnimationFrame: noop, setTimeout: noop, clearTimeout: noop,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  };
  ctx.window.Jarvis = { safe: { top: 38, notch: { x: 666, w: 180, h: 38 } }, wake: noop };
  vm.runInNewContext(fs.readFileSync(new URL('../../../jarvis/notch.js', import.meta.url), 'utf8'), ctx);
  const R = ctx.window.Jarvis;
  const capsule = els.find((e) => e.className?.startsWith?.('nc '));
  R.notch.enabled = true;
  R.notch._busy = () => true;

  // Busy job starts working, then user holds talk keys -> listen().
  R.notch.begin();
  R.notch.activity({ seq: 1, phase: 'heard', state: 'done', text: 'Heard you' });
  R.notch.activity({ seq: 2, phase: 'thinking', state: 'running', text: 'Thinking, Gemini 4' });
  R.notch.listen();
  assert.equal(capsule.dataset.mode, 'listen');

  // Job emits activity, tool, think, text, yieldTo, and ticks for 5 seconds while keys remain held.
  R.notch.activity({ seq: 3, phase: 'tool', state: 'running', text: 'Reading notes.md' });
  R.notch.tool('Searching the web');
  R.notch.think('still thinking');
  R.notch.text('Streaming output chunk ');
  R.notch.yieldTo('Showing you');
  for (let i = 0; i < 5; i++) {
    fakeNow += 1000;
    rafs.splice(0).forEach((f) => f(fakeNow));
    assert.equal(capsule.dataset.mode, 'listen', `still listening after ${i + 1}s of busy job events`);
  }
  assert.equal(R.notch.active, true, 'capsule stays active throughout hold');

  // Releasing keys ends listening and restores running job mode.
  R.notch.listenEnd();
  assert.notEqual(capsule.dataset.mode, 'listen', 'listenEnd leaves listen mode cleanly');
}

// ---- 3. Real spawned sidekick.mjs: hold take open while busy, single delivery, replace-not-stack interrupt prompt ----
{
  const SIDEKICK = fileURLToPath(new URL('../sidekick.mjs', import.meta.url));
  const FAKE_DEVIN = fileURLToPath(new URL('./fakedevin.mjs', import.meta.url));
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-talkbusy-')));
  const data = path.join(home, 'data');
  const dataDir = path.join(data, 'Jarvis', 'Data');
  const fakeLog = path.join(home, 'fake-devin.ndjson');

  let child = null;
  try {
    fs.mkdirSync(dataDir, { recursive: true });
    fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
      onboarded: true, setupVersion: 2, introDone: true, allowActions: true,
      provider: 'devin', model: 'devin/swe-chatslow', replies: 'text',
    }));
    const env = {
      ...process.env, HOME: home, USERPROFILE: home, JARVIS_DATA_DIR: data,
      JARVIS_DEVIN: FAKE_DEVIN, FAKE_DEVIN_LOG: fakeLog, FAKE_DEVIN_TEST_MODELS: '1',
      FAKE_DEVIN_SIDE_REPLY: '{"kind":"interrupt","say":"Interrupt the current job for that?"}',
    };
    for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$/.test(k)) delete env[k];
    child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    let err = '', buf = '';
    const out = [];
    child.stderr.on('data', (d) => { err += d; });
    child.stdout.on('data', (d) => {
      buf += d;
      for (let k; (k = buf.indexOf('\n')) >= 0; buf = buf.slice(k + 1)) {
        try { out.push(JSON.parse(buf.slice(0, k))); } catch {}
      }
    });
    const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
    const fakeEntries = () => {
      try { return fs.readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
    };
    const asks = () => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').map((o) => o.msg);
    const cancels = () => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'cancel_ask').map((o) => o.msg);
    const interruptAsks = () => asks().filter((a) => Array.isArray(a.choices) && a.choices.includes('Interrupt now'));
    const settle = (ms) => new Promise((r) => setTimeout(r, ms));
    async function until(pred, what) {
      for (let i = 0; i < 240; i++) { if (pred()) return; await settle(50); }
      assert.fail(`timed out waiting for ${what}\nout:\n${JSON.stringify(out.slice(-20))}\nstderr:\n${err.slice(-1500)}`);
    }

    send({ type: 'ui_ready' });
    await until(() => out.some((o) => o.type === 'menu' && o.items?.some((i) => String(i.label).includes('Test Chat Slow'))), 'fake devin ready');

    // Start a slow foreground request.
    send({ type: 'voice', text: 'work forever' });
    await until(() => fakeEntries().filter((e) => e.prompt).length === 1, 'running slow job');

    // Hold a voice take open for >1.5s while the slow job streams continuously.
    send({ type: 'voice_state', state: 'listening' });
    await settle(1600);
    assert.equal(out.filter((o) => o.type === 'listen_cancel').length, 0, 'sidecar never cuts a held take early');
    assert.equal(fakeEntries().filter((e) => e.cancel).length, 0, 'running job is not aborted while holding talk keys');

    // Release take 1; also send a duplicate final in the same take to assert single delivery.
    send({ type: 'voice_state', state: 'processing' });
    send({ type: 'voice', text: 'check my calendar instead' });
    send({ type: 'voice', text: 'check my calendar instead' });
    send({ type: 'voice_state', state: 'idle' });

    await until(() => interruptAsks().length === 1, 'exactly one interrupt prompt for take 1');
    await settle(300);
    assert.equal(interruptAsks().length, 1, 'at most one interrupt prompt for take 1');
    const sideCallsAfter1 = fakeEntries().filter((e) => e.prompt?.includes('check my calendar instead'));
    assert.equal(sideCallsAfter1.length, 1, 'take 1 text arrived exactly once');

    // Take 2 arrives while prompt 1 is still unanswered: prompt 1 is cancelled and replaced (never stacked).
    const firstAskId = interruptAsks()[0].id;
    send({ type: 'voice_state', state: 'listening' });
    await settle(250);
    send({ type: 'voice_state', state: 'processing' });
    send({ type: 'voice', text: 'open my email instead' });
    send({ type: 'voice_state', state: 'idle' });

    await until(() => interruptAsks().length === 2 && cancels().some((c) => c.id === firstAskId), 'prompt 1 replaced by prompt 2');
    assert.ok(cancels().some((c) => c.id === firstAskId), 'unanswered earlier interrupt prompt was cancelled instead of stacked');
    assert.equal(fakeEntries().filter((e) => e.prompt?.includes('open my email instead')).length, 1, 'take 2 text arrived once');
  } finally {
    if (child) {
      child.stdin.end();
      child.kill();
      await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

console.log('talk while busy tests: passed');
