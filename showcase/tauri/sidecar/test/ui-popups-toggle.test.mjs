// UI-1: Xel's on/off toggle for pop-ups outside the Jarvis window.
// - Default ON (today's behaviour, no regression).
// - OFF stops agent cards, thoughts, outputs, text briefs and event pop-ups from showing outside the Jarvis window; Jarvis's
//   own reply, lines and ask field still show (F5: decided per event, test/ui-popups-f5.test.mjs).
// - The same items still reach the Jarvis panel (`type:'panel'`) and disk logs (`Data/logs/YYYY-MM-DD.log`).
// - The setting persists in settings.json and survives restart.
// - Manual-free render check verifies the toggle renders on panel.js General page.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const showcaseDir = path.resolve(sidecarDir, '..', '..');
const modUrl = (name) => pathToFileURL(path.join(sidecarDir, name)).href;
const SIDEKICK = path.join(sidecarDir, 'sidekick.mjs');
const FAKE_DEVIN = path.join(__dirname, 'fakedevin.mjs');

const uiwire = await import(modUrl('uiwire.mjs'));

// 1) Unit behaviour of shouldSuppressDesktopPopup + createUiWire set_desktop_popups
async function testUiWireDesktopPopupsContract() {
  assert.equal(typeof uiwire.shouldSuppressDesktopPopup, 'function', 'UI-1: uiwire.mjs must export shouldSuppressDesktopPopup');

  // F5 (Xel Q5): this list used to expect Jarvis's own reply ('agent', with event types the overlay never handles),
  // 'say', 'greet' and 'summon' to be suppressed, which the spec forbids (the speech bubble is NOT suppressed). Agent
  // cards, the monitor and activity are now sent and kept hidden in the overlay (test/ui-popups-f5.test.mjs T1, T5).
  // What the sidecar itself holds back is the real pop-up events, with the event types it really sends:
  const popupMsgs = [
    { kind: 'agent', e: { type: 'thinking', text: 'thought' } },
    { kind: 'agent', e: { type: 'trail', steps: [] } },
    { kind: 'agent', e: { type: 'draw', beats: [] } },
    { kind: 'agent', e: { type: 'list_items', items: [] } },
    { kind: 'aside', heard: 'hi', text: 'side reply' },
    { kind: 'list', items: [] },
    { kind: 'holo', op: 'spawn' },
    { kind: 'holo', op: 'update' },
  ];
  // Default ON (undefined or true): nothing suppressed
  for (const m of popupMsgs) {
    assert.equal(uiwire.shouldSuppressDesktopPopup(m, {}), false, `UI-1: default ON must allow ${m.kind}`);
    assert.equal(uiwire.shouldSuppressDesktopPopup(m, { desktopPopups: true }), false, `UI-1: explicit ON must allow ${m.kind}`);
  }
  // OFF: every visual popup suppressed
  for (const m of popupMsgs) {
    assert.equal(uiwire.shouldSuppressDesktopPopup(m, { desktopPopups: false }), true, `UI-1: OFF must suppress ${m.kind}`);
  }
  // Control / audio / interactive prompts still pass when OFF
  for (const keep of [
    { kind: 'ui_prefs', opacity: 1 },
    { kind: 'desktop_popups', on: false },
    { kind: 'speech', id: 's1' },
    { kind: 'ask', id: 'k1', prompt: 'Allow?' },
    { kind: 'cancel_ask', id: 'k1' },
    { kind: 'esc' },
    // F5 (Xel Q5): Jarvis's own speech, presence and turn handshakes always pass.
    { kind: 'agent', e: { type: 'text', text: 'reply' } },
    { kind: 'agent', e: { type: 'done' } },
    { kind: 'say', text: 'brief summary' },
    { kind: 'greet' },
    { kind: 'summon', show: true },
    { kind: 'live', state: 'listening' },
  ]) {
    assert.equal(uiwire.shouldSuppressDesktopPopup(keep, { desktopPopups: false }), false, `UI-1: OFF must still pass ${keep.kind}`);
  }

  // Wire toggle saves + notifies overlay + refreshes panel
  const config = {};
  const sent = [];
  let saves = 0, refreshes = 0;
  const w = uiwire.createUiWire({
    config,
    save: () => { saves++; },
    ui: (m) => sent.push(m),
    refresh: () => { refreshes++; },
    copy: async () => true,
    stop: () => {},
  });
  assert.equal(await w.handle({ type: 'set_desktop_popups', on: false }), true, 'UI-1: set_desktop_popups handled');
  assert.equal(config.desktopPopups, false, 'UI-1: config.desktopPopups saved as false');
  assert.equal(saves, 1, 'UI-1: toggle saves config');
  assert.equal(refreshes, 1, 'UI-1: toggle refreshes panel');
  assert.deepEqual(sent.at(-1), { kind: 'desktop_popups', on: false }, 'UI-1: toggle notifies overlay to dismiss open popups');
  assert.equal(await w.handle({ type: 'set_desktop_popups', on: true }), true);
  assert.equal(config.desktopPopups, true);
  console.log('UI-1a pass: shouldSuppressDesktopPopup + set_desktop_popups contract verified');
}

// 2) Live spawned sidekick.mjs test: default ON sends popups; toggle OFF suppresses popups while panel + logs keep receiving them; survives restart!
async function testLiveSidekickDesktopPopupsSuppressAndSurviveRestart() {
  const skHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ui1-')));
  const skDataRoot = path.join(skHome, 'data');
  const skDataDir = path.join(skDataRoot, 'Jarvis', 'Data');
  fs.mkdirSync(skDataDir, { recursive: true });
  const settingsFile = path.join(skDataDir, 'settings.json');
  fs.writeFileSync(settingsFile, JSON.stringify({
    onboarded: true,
    setupVersion: 2,
    introDone: true,
    allowActions: true,
    provider: 'devin',
    model: 'devin/swe-2-1',
    replies: 'text',
    showThoughts: true,
  }), 'utf8');

  const spawnSidekick = (fakeLog) => {
    const env = {
      ...process.env,
      HOME: skHome,
      USERPROFILE: skHome,
      JARVIS_DATA_DIR: skDataRoot,
      JARVIS_NO_UPDATE_CHECK: '1',
      JARVIS_DEVIN: FAKE_DEVIN,
      FAKE_DEVIN_LOG: fakeLog,
      JARVIS_CLIPBOARD_MOCK: '',
    };
    for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$|^AGENTOPS_/.test(k)) delete env[k];
    const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let buf = '', stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
        try { out.push(JSON.parse(buf.slice(0, i))); } catch {}
      }
    });
    const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
    const until = async (pred, label, ms = 15_000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.fail(`UI-1: timed out waiting for ${label}\nstderr=${stderr.slice(-800)}`);
    };
    const close = async () => {
      child.stdin.end();
      child.kill();
      await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    };
    return { out, send, until, close };
  };

  try {
    // Session 1: default ON -> toggle OFF -> send a turn -> verify 0 popup ui events, panel & logs STILL receive updates, settings.json persists false
    const log1 = path.join(skHome, 'fake-devin-1.ndjson');
    const s1 = spawnSidekick(log1);
    try {
      s1.send({ type: 'ui_ready' });
      await s1.until(() => s1.out.some((o) => o.type === 'menu' && o.items?.some((i) => String(i.label).includes('SWE-2.1'))), 'model registration');
      s1.send({ type: 'panel_open' });
      await s1.until(() => s1.out.some((o) => o.type === 'panel' && o.msg?.kind === 'state'), 'initial panel state');
      const initState = s1.out.filter((o) => o.type === 'panel' && o.msg?.kind === 'state').at(-1).msg.state;
      assert.equal(initState.desktopPopups, true, 'UI-1: default desktopPopups is ON (true)');

      // Toggle OFF via panel menu action
      const panelBefore = s1.out.filter((o) => o.type === 'panel' && o.msg?.kind === 'state').length;
      s1.send({ type: 'menu', id: 'desktop_popups' });
      await s1.until(() => s1.out.filter((o) => o.type === 'panel' && o.msg?.kind === 'state').length > panelBefore, 'panel state after toggle OFF');
      const offState = s1.out.filter((o) => o.type === 'panel' && o.msg?.kind === 'state').at(-1).msg.state;
      assert.equal(offState.desktopPopups, false, 'UI-1: panel state reflects desktopPopups=false after toggle');
      await s1.until(() => {
        try { return JSON.parse(fs.readFileSync(settingsFile, 'utf8')).desktopPopups === false; } catch { return false; }
      }, 'settings.json persisted desktopPopups=false');

      // Record index after toggle OFF, then trigger a real model turn + show list + summon
      const mark = s1.out.length;
      s1.send({ type: 'menu', id: 'list' });
      const asksBefore = s1.out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length;
      s1.send({ type: 'write_tap' });
      await s1.until(() => s1.out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length > asksBefore, 'ask bar still opens when needed');
      const ask = s1.out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').at(-1).msg;
      s1.send({ type: 'answer', id: ask.id, text: 'hello while desktop popups are off' });
      // Wait for request_done in the disk log (since overlay agent/done popups are suppressed!)
      const logDir = path.join(skDataDir, 'logs');
      const todayLog = () => {
        if (!fs.existsSync(logDir)) return '';
        const f = fs.readdirSync(logDir).find((n) => /^\d{4}-\d{2}-\d{2}\.log$/.test(n));
        return f ? fs.readFileSync(path.join(logDir, f), 'utf8') : '';
      };
      await s1.until(() => todayLog().includes('request_done'), 'request_done written to disk log while popups OFF');
      await new Promise((r) => setTimeout(r, 120));

      // F5 (Xel Q5): this used to forbid 'agent', 'say' and 'greet' (Jarvis's own reply and lines) and the agent and
      // activity kinds (now sent and kept hidden in the overlay). It now forbids the real pop-ups and requires the reply.
      await s1.until(() => s1.out.slice(mark).some((o) => o.type === 'ui' && o.msg?.kind === 'agent' && o.msg.e?.type === 'done'), 'the reply\'s done handshake on the overlay');
      const afterOffMsgs = s1.out.slice(mark).filter((o) => o.type === 'ui').map((o) => o.msg);
      const POPUP_EVENTS = ['thinking', 'trail', 'draw', 'list_items'];
      const leaked = afterOffMsgs.filter((m) => ['aside', 'list', 'holo'].includes(m?.kind) || (m?.kind === 'agent' && POPUP_EVENTS.includes(m.e?.type))).map((m) => `${m.kind}:${m.e?.type ?? m.op ?? ''}`);
      assert.deepEqual(leaked, [], `UI-1: OFF must suppress all desktop pop-up ui events (leaked=${JSON.stringify(leaked)})`);
      assert.ok(afterOffMsgs.some((m) => m?.kind === 'agent' && m.e?.type === 'text'), 'UI-1 (F5): Jarvis\'s reply still reaches the speech bubble while OFF');
      assert.ok(todayLog().includes('activity') && todayLog().includes('request_done'), 'UI-1: disk logs STILL record activity and request_done while popups OFF');
      assert.ok(s1.out.slice(mark).some((o) => o.type === 'panel'), 'UI-1: Jarvis panel STILL receives state updates while popups OFF');
    } finally {
      await s1.close();
    }

    // Session 2 (restart): verify desktopPopups=false survived restart!
    const log2 = path.join(skHome, 'fake-devin-2.ndjson');
    const s2 = spawnSidekick(log2);
    try {
      s2.send({ type: 'ui_ready' });
      await s2.until(() => s2.out.some((o) => o.type === 'menu'), 'restart ready');
      s2.send({ type: 'panel_open' });
      await s2.until(() => s2.out.some((o) => o.type === 'panel' && o.msg?.kind === 'state'), 'restart panel state');
      const restartedState = s2.out.filter((o) => o.type === 'panel' && o.msg?.kind === 'state').at(-1).msg.state;
      assert.equal(restartedState.desktopPopups, false, 'UI-1: desktopPopups=false MUST survive restart');
      const uiKindsOnBoot = s2.out.filter((o) => o.type === 'ui').map((o) => o.msg?.kind);
      // F5 (Xel Q5): this used to forbid 'greet' (Jarvis's own wave) and 'agent_monitor' (now sent and kept hidden in
      // the overlay, so the agents' boxes are current when the switch goes back on). It now forbids the boot pop-ups.
      assert.ok(!uiKindsOnBoot.some((k) => ['list', 'aside', 'holo'].includes(k)),
        `UI-1: restarted sidekick with OFF must not push boot popups (got ${JSON.stringify(uiKindsOnBoot)})`);
      assert.ok(s2.out.some((o) => o.type === 'ui' && o.msg?.kind === 'desktop_popups' && o.msg?.on === false),
        'UI-1: restarted sidekick informs overlay desktop_popups=false on ui_ready');
    } finally {
      await s2.close();
    }
    console.log('UI-1b pass: live sidekick suppresses overlay popups when OFF, keeps panel+logs active, and survives restart');
  } finally {
    fs.rmSync(skHome, { recursive: true, force: true, maxRetries: 5 });
  }
}

// 3) Manual-free render check of showcase/panel/panel.js General page toggle + host.js overlay guard
function testManualFreePanelRenderAndHostGuard() {
  const panelSrc = fs.readFileSync(path.join(showcaseDir, 'panel', 'panel.js'), 'utf8');
  assert.match(panelSrc, /Desktop pop-ups/, 'UI-1c: panel.js renders "Desktop pop-ups" toggle label');
  assert.match(panelSrc, /act\('desktop_popups'\)/, 'UI-1c: panel.js wires toggle click to act(\'desktop_popups\')');

  // Execute panel.js in a minimal DOM sandbox and render the General page to prove the toggle renders & wires cleanly.
  const created = [];
  const byId = new Map();
  class FakeEl {
    constructor(tag) {
      this.tagName = String(tag).toUpperCase();
      this._id = '';
      this.className = '';
      this.textContent = '';
      this.hidden = false;
      this.attrs = {};
      this.listeners = {};
      this.children = [];
      this.style = { setProperty() {}, removeProperty() {} };
      this.dataset = {};
      this.classList = { _set: new Set(), add: (...xs) => xs.forEach((x) => this.classList._set.add(x)), remove: (...xs) => xs.forEach((x) => this.classList._set.delete(x)), toggle() {}, contains: (x) => this.classList._set.has(x) };
      created.push(this);
    }
    get id() { return this._id; }
    set id(v) { this._id = String(v); if (this._id) byId.set(this._id, this); }
    setAttribute(k, v) { this.attrs[k] = String(v); if (k === 'id') this.id = v; }
    removeAttribute(k) { delete this.attrs[k]; }
    getAttribute(k) { return this.attrs[k] ?? null; }
    addEventListener(ev, fn) { this.listeners[ev] = fn; }
    append(...kids) { for (const k of kids) { if (k == null || k === false) continue; this.children.push(typeof k === 'string' ? { textContent: k, children: [] } : k); } }
    replaceChildren(...kids) { this.children = []; this.append(...kids); }
    replaceWith() {}
    remove() {}
    focus() {}
    getClientRects() { return [{ width: 100, height: 20 }]; }
    getBoundingClientRect() { return { top: 0, left: 0, width: 600, height: 400 }; }
    querySelectorAll() { return []; }
    querySelector() { return null; }
    closest() { return { scrollTop: 0 }; }
    get scrollTop() { return 0; }
    set scrollTop(_) {}
    get offsetHeight() { return 20; }
    get clientHeight() { return 400; }
    get scrollHeight() { return 200; }
  }
  const sentMsgs = [];
  const doc = {
    body: new FakeEl('body'),
    documentElement: new FakeEl('html'),
    activeElement: null,
    createElement: (t) => new FakeEl(t),
    getElementById: (id) => { if (!byId.has(id)) { const n = new FakeEl('div'); n.id = id; } return byId.get(id); },
    querySelector: () => new FakeEl('div'),
    querySelectorAll: () => [],
    addEventListener: () => {},
  };
  const win = {
    document: doc,
    location: { search: '' },
    __TAURI__: { core: { invoke: async (cmd, arg) => { sentMsgs.push({ cmd, arg }); return null; } } },
    addEventListener: () => {},
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    matchMedia: () => ({ matches: true, addEventListener: () => {} }),
    getComputedStyle: () => ({ rowGap: '0px', getPropertyValue: () => '' }),
    navigator: { clipboard: { writeText: async () => {} } },
    fetch: async () => ({ json: async () => ({ updates: [] }) }),
    CSS: { escape: (s) => String(s) },
    URLSearchParams,
    setTimeout: () => 0,
    clearTimeout: () => {},
    setInterval: () => 0,
    clearInterval: () => {},
    console, Date, Math, JSON, Object, Array, Set, Map, RegExp, Number, String, Boolean, Promise, Error,
  };
  win.window = win;
  win.globalThis = win;
  vm.runInContext(panelSrc, vm.createContext(win), { filename: 'panel.js' });
  assert.equal(typeof win.__panel, 'function', 'UI-1c: panel.js registers window.__panel');
  win.__panel({
    kind: 'state',
    state: {
      version: '0.2.12', status: { state: 'ready', line: 'Ready' }, update: { available: null, checking: false, result: null },
      name: 'JARVIS', look: 'jarvis', looks: [['jarvis', 'JARVIS']], size: 'default', sizes: [['default', 'Default']],
      sound: true, actions: false, skipAllow: false, selfEdit: false,
      thoughts: false, activity: true, desktopPopups: true, opacity: 1,
      providers: [], localServers: [], facts: [], rules: [], ruleStatus: { count: 0, cap: 30, tokens: 0, tokenCap: 2500, over: false },
      reviewQueue: [], jobs: [], connections: [], memorySinks: [], skills: [], commitments: [], recent: [],
      learnSkills: false, learnFacts: true, ctxLayers: true, keywordSplitHint: null, tab: 'general',
    },
  });
  const popupSwitch = created.find((n) => n.attrs?.['data-k'] === 'desktop_popups');
  assert.ok(popupSwitch, 'UI-1c: General page rendered the desktop_popups switch element');
  assert.equal(popupSwitch.attrs['aria-checked'], 'true', 'UI-1c: rendered switch defaults ON (aria-checked=true)');
  popupSwitch.listeners.click();
  assert.ok(sentMsgs.some((m) => m.cmd === 'sidecar_send' && m.arg?.msg?.type === 'menu' && m.arg?.msg?.id === 'desktop_popups'),
    'UI-1c: clicking rendered switch sends menu desktop_popups to sidecar');

  const hostSrc = fs.readFileSync(path.join(showcaseDir, 'jarvis', 'host.js'), 'utf8');
  assert.match(hostSrc, /m\.kind === 'desktop_popups'/, 'UI-1c: host.js handles desktop_popups overlay sync');
  console.log('UI-1c pass: manual-free panel.js General render shows Desktop pop-ups switch (default ON) and host.js handles overlay suppression');
}

await testUiWireDesktopPopupsContract();
await testLiveSidekickDesktopPopupsSuppressAndSurviveRestart();
testManualFreePanelRenderAndHostGuard();
console.log('ui-popups-toggle tests (UI-1): passed');
