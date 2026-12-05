// Item 6: two spoken key words ("listen now" hands-free until "I'm done" / Esc / Cancel, and "focus" foreground
// interrupt without hijacking "focus for 45 minutes" focus-block requests). Run: node test/voicekeywords.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { matchVoiceKeyword, parseListenDone } from '../sidelane.mjs';

const noop = () => {};

// ---- 1. Matching rules unit tests ----
{
  // "listen now" positive matches (case-insensitive, optional "Hey Jarvis" / custom wake name)
  assert.deepEqual(matchVoiceKeyword('listen now'), { kind: 'listen_now', rest: '' });
  assert.deepEqual(matchVoiceKeyword('Listen now.'), { kind: 'listen_now', rest: '' });
  assert.deepEqual(matchVoiceKeyword('Hey Jarvis, listen now'), { kind: 'listen_now', rest: '' });
  assert.deepEqual(matchVoiceKeyword('HEY JARVIS listen now, check the logs'), { kind: 'listen_now', rest: 'check the logs' });
  assert.deepEqual(matchVoiceKeyword('Hey Nova, listen now fix the bug', { wakeWord: 'Nova' }), { kind: 'listen_now', rest: 'fix the bug' });

  // "listen now" non-matches (ordinary sentences containing "listen" or "listen now" mid-sentence)
  for (const s of [
    'can you listen now',
    'please listen now to what I say',
    'I want you to listen now',
    'listen carefully to this',
    'listen nowhere near that',
    'listening now works great',
    'Hey Jarvis, can you listen to me?',
  ]) assert.equal(matchVoiceKeyword(s), null, `should not match listen_now: ${s}`);

  // Closing phrase "I'm done" / "im done" / "i am done"
  assert.deepEqual(parseListenDone("I'm done"), { done: true, before: '' });
  assert.deepEqual(parseListenDone('im done.'), { done: true, before: '' });
  assert.deepEqual(parseListenDone('I am done!'), { done: true, before: '' });
  assert.deepEqual(parseListenDone('I’m done'), { done: true, before: '' });
  assert.deepEqual(parseListenDone("check the logs and restart, I'm done."), { done: true, before: 'check the logs and restart' });
  assert.deepEqual(parseListenDone('is it fixed? i am done'), { done: true, before: 'is it fixed?' });
  assert.deepEqual(parseListenDone('keep this sentence. im done'), { done: true, before: 'keep this sentence.' });
  assert.deepEqual(parseListenDone("I'm done with part one, now do part two"), { done: false, before: "I'm done with part one, now do part two" });
  assert.deepEqual(parseListenDone('trim done'), { done: false, before: 'trim done' });
  assert.deepEqual(parseListenDone("tell her I'm done later"), { done: false, before: "tell her I'm done later" });

  // "focus" positive matches
  assert.deepEqual(matchVoiceKeyword('focus'), { kind: 'focus', point: '' });
  assert.deepEqual(matchVoiceKeyword('Focus.'), { kind: 'focus', point: '' });
  assert.deepEqual(matchVoiceKeyword('Hey Jarvis, focus'), { kind: 'focus', point: '' });
  assert.deepEqual(matchVoiceKeyword('focus check why tests fail'), { kind: 'focus', point: 'check why tests fail' });
  assert.deepEqual(matchVoiceKeyword('Hey Jarvis, focus: fix the login bug'), { kind: 'focus', point: 'fix the login bug' });
  assert.deepEqual(matchVoiceKeyword('focus on the database error'), { kind: 'focus', point: 'Focus on the database error' });

  // "focus" non-matches: focus-block phrases (start_focus) and ordinary sentences with "focus"
  for (const s of [
    'focus for 45 minutes',
    'Hey Jarvis, focus for 45 minutes',
    'focus for an hour',
    'focus for 25 min on the slides',
    'focus on the slides for 45 minutes',
    'focus block 30 minutes',
    'focus session',
    'focus timer 20 minutes',
    'focus mode',
    'focus until 5pm',
    'focus 45 minutes',
    'focus without distractions',
    'please focus on the tests',
    'I need to focus right now',
    'can we focus on the UI?',
    'focusing on performance',
  ]) assert.equal(matchVoiceKeyword(s), null, `should not match focus keyword: ${s}`);
}

// ---- 2. Overlay (notch.js + host.js): steady listening lock survives idle re-arm; Esc cancels ----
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
  const calls = [];
  const agent = { visible: false, pos: { x: 0, y: 0, r: 10 }, hide: noop, setAuto: noop, show: () => false, act: noop, working: noop, hush: noop, typing: () => false, hand: { end: noop } };
  const window = {
    __TAURI__: { core: { invoke: (cmd, args) => { calls.push([cmd, args]); return Promise.resolve(true); } } },
    Jarvis: { safe: { top: 38, notch: { x: 666, w: 180, h: 38 } }, wake: noop, ptr: () => false, tiles: [{ creature: { agent } }] },
  };
  const ctx = {
    window, Jarvis: window.Jarvis, navigator: { platform: 'Win32' }, document, Math, performance, JSON, Promise, Set, Map, Array, Object, String, Number, RegExp, Date,
    innerWidth: 1512, innerHeight: 982, devicePixelRatio: 2,
    matchMedia: () => ({ matches: true, addEventListener: noop }), addEventListener: noop,
    requestAnimationFrame: noop, cancelAnimationFrame: noop, setTimeout: noop, clearTimeout: noop, setInterval: () => 0, clearInterval: noop,
    getComputedStyle: () => ({ getPropertyValue: () => '' }),
  };
  vm.runInNewContext(fs.readFileSync(new URL('../../../jarvis/notch.js', import.meta.url), 'utf8'), ctx);
  vm.runInNewContext(fs.readFileSync(new URL('../../../jarvis/host.js', import.meta.url), 'utf8'), ctx);
  const R = window.Jarvis;
  const host = window.__jarvisHost;
  const capsule = els.find((e) => e.className?.startsWith?.('nc '));
  const q = (s) => capsule.querySelector(s);

  host({ kind: 'notch', on: true, style: 'drop' });
  host({ kind: 'listen_now', on: true, text: '' });
  assert.equal(R.notch.listenLocked, true);
  assert.equal(capsule.dataset.mode, 'listen');
  assert.equal(capsule.dataset.listenLock, 'true');
  assert.equal(q('.nc-rbtn-stop').hidden, false, 'Cancel pill shows during listen now');

  // Segment idle/cancelled during silence re-arm does NOT close or unlock the bar.
  host({ kind: 'voice', type: 'state', state: 'idle', cancelled: true });
  assert.equal(R.notch.listenLocked, true, 'bar stays locked listening across helper segment re-arms');
  assert.equal(R.notch.active, true);
  assert.equal(capsule.dataset.mode, 'listen');

  // Pressing Esc ends listen_now and sends listen_cancel.
  calls.length = 0;
  host({ kind: 'esc' });
  assert.equal(R.notch.listenLocked, false);
  assert.ok(calls.some(([c, a]) => c === 'sidecar_send' && a.msg?.type === 'listen_cancel'), 'Esc sends listen_cancel');

  const css = document.head.children.map((c) => c.textContent || '').join('\n');
  assert.doesNotMatch(css, /\binfinite\b/i, 'steady listening state has zero infinite animations');
}

// ---- 3. Real spawned sidekick.mjs E2E: "listen now", Cancel, "focus", bare "focus", and "focus for 45 minutes" ----
{
  const SIDEKICK = fileURLToPath(new URL('../sidekick.mjs', import.meta.url));
  const FAKE_DEVIN = fileURLToPath(new URL('./fakedevin.mjs', import.meta.url));
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-voicekw-')));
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
    const settle = (ms) => new Promise((r) => setTimeout(r, ms));
    async function until(pred, what) {
      for (let i = 0; i < 240; i++) { if (pred()) return; await settle(50); }
      assert.fail(`timed out waiting for ${what}\nout:\n${JSON.stringify(out.slice(-20))}\nstderr:\n${err.slice(-1500)}`);
    }

    send({ type: 'ui_ready' });
    await until(() => out.some((o) => o.type === 'menu' && o.items?.some((i) => String(i.label).includes('Test Chat Slow'))), 'fake devin ready');

    // (a) "listen now" -> buffers across silence (nothing_heard + idle re-arm) until "I'm done", sends ONE combined request without closing words.
    send({ type: 'voice', text: 'Hey Jarvis, listen now' });
    await until(() => out.some((o) => o.type === 'ui' && o.msg?.kind === 'listen_now' && o.msg.on === true), 'listen_now UI on');
    await until(() => out.some((o) => o.type === 'listen'), 'initial hands-free listen armed');

    const listensBeforeSilence = out.filter((o) => o.type === 'listen').length;
    const saysBeforeSilence = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'say').length;
    send({ type: 'voice_error', code: 'nothing_heard', spoke: false });
    send({ type: 'voice_state', state: 'idle' });
    await until(() => out.filter((o) => o.type === 'listen').length > listensBeforeSilence, 're-armed after silence with no timeout');
    assert.equal(out.filter((o) => o.type === 'ui' && o.msg?.kind === 'say').length, saysBeforeSilence, 'nothing_heard suppressed during listen now');

    send({ type: 'voice', text: 'first check the logs' });
    send({ type: 'voice', text: 'then fix the bar' });
    await settle(150);
    assert.equal(fakeEntries().filter((e) => e.prompt).length, 0, 'nothing sent to model before I am done');

    send({ type: 'voice', text: "and verify tests, I'm done." });
    await until(() => fakeEntries().filter((e) => e.prompt).length === 1, 'combined request sent once on I am done');
    const combinedPrompt = fakeEntries().filter((e) => e.prompt)[0].prompt;
    assert.match(combinedPrompt, /first check the logs then fix the bar and verify tests/, 'all chunks combined into one request');
    assert.doesNotMatch(combinedPrompt, /i'm done|im done|i am done/i, 'closing phrase stripped from request');
    assert.ok(out.some((o) => o.type === 'ui' && o.msg?.kind === 'listen_now' && o.msg.on === false), 'listen_now UI off');

    // (b) "focus <point>" while slow job is running: stops foreground job immediately, no interrupt prompt, dispatches focus point.
    const promptsBeforeFocus = fakeEntries().filter((e) => e.prompt).length;
    send({ type: 'voice', text: 'Hey Jarvis, focus check why the build is red' });
    await until(() => fakeEntries().filter((e) => e.cancel).length >= 1, 'running foreground job stopped by focus');
    await until(() => fakeEntries().filter((e) => e.prompt).length > promptsBeforeFocus, 'focus point sent to model');
    const focusPrompt = fakeEntries().filter((e) => e.prompt).at(-1).prompt;
    assert.match(focusPrompt, /check why the build is red/, 'focus point reached model directly');
    assert.equal(out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask' && o.msg.choices?.includes('Interrupt now')).length, 0, 'focus bypasses interrupt card');

    // (c) "listen now" cancelled via Cancel pill (cancel_turn): discards buffered text cleanly.
    const promptsBeforeCancel = fakeEntries().filter((e) => e.prompt).length;
    send({ type: 'voice', text: 'listen now' });
    await until(() => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'listen_now' && o.msg.on === true).length >= 2, 'second listen_now on');
    send({ type: 'voice', text: 'abandoned draft words' });
    send({ type: 'cancel_turn' });
    await until(() => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'listen_now' && o.msg.on === false).length >= 2, 'listen_now off after cancel_turn');
    await settle(250);
    assert.equal(fakeEntries().filter((e) => e.prompt).length, promptsBeforeCancel, 'cancelled listen_now sends nothing');

    // (d) Bare "focus": stops foreground and opens hands-free listening for the focus point next.
    const listensBeforeBareFocus = out.filter((o) => o.type === 'listen').length;
    send({ type: 'voice', text: 'focus' });
    await until(() => out.filter((o) => o.type === 'listen').length > listensBeforeBareFocus, 'bare focus arms listen for the focus point');

    // (e) "focus for 45 minutes" is NOT hijacked as the foreground-interrupt keyword (reaches normal request path).
    // Cancel focusWaiting first so we test "focus for 45 minutes" from a clean idle state.
    send({ type: 'listen_cancel' });
    await settle(150);
    const promptsBeforeBlock = fakeEntries().filter((e) => e.prompt).length;
    send({ type: 'voice', text: 'focus for 45 minutes' });
    await until(() => fakeEntries().filter((e) => e.prompt).length > promptsBeforeBlock, 'focus for 45 minutes reached model normally');
    assert.match(fakeEntries().filter((e) => e.prompt).at(-1).prompt, /focus for 45 minutes/i);
  } finally {
    if (child) {
      child.stdin.end();
      child.kill();
      await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    }
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

console.log('voice keywords tests: passed');
