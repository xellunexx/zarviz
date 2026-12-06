// S02 adversarial test (T26): pressing Stop on an agent/lane card must end the whole process tree
// within 5 seconds, mark stopped & ledger ended only after verified exit, surface stop_failed when
// kill cannot succeed, never swallow agentOps.stop { ok: false }, and honor verifiedTreeStop: false.
import assert from 'node:assert/strict';
import { execFileSync, fork, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { createAgents } from '../agents.mjs';
import { normalizeInternalAgent } from '../agentmonitor.mjs';
import { agentView, savedAgentView } from '../lanes.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(here, '..');

function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function forceCleanup(pids) {
  for (const pid of pids) {
    if (!isAlive(pid)) continue;
    try {
      if (process.platform === 'win32') execFileSync('taskkill.exe', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' });
      else process.kill(pid, 'SIGKILL');
    } catch {}
  }
}

async function waitFor(fn, ms = 5000, step = 50) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, step));
  }
  return await fn();
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-stop-tree-'));
const cleanupPids = new Set();

// Fake agent runner that spawns a detached grandchild carrying the 'agent-stop-tree' marker.
const fakeRunner = path.join(tmp, 'fake-runner.mjs');
fs.writeFileSync(fakeRunner, `
import { spawn } from 'node:child_process';
import fs from 'node:fs';
const pidFile = process.env.STOP_TREE_PID_FILE;
const gc = spawn(process.execPath, ['-e', '/* agent-stop-tree grandchild */ setInterval(() => {}, 10000);'], {
  detached: true,
  stdio: 'ignore',
  windowsHide: true,
});
gc.unref();
fs.writeFileSync(pidFile, JSON.stringify({ runnerPid: process.pid, grandchildPid: gc.pid }));
process.on('message', () => {});
setInterval(() => { try { process.send?.({ t: 'beat' }); } catch {} }, 500);
`);

async function testT26RealGrandchildTree() {
  const pidFile = path.join(tmp, 'pids-1.json');
  const root = path.join(tmp, 'agents-1');
  fs.mkdirSync(root, { recursive: true });
  const events = [];
  const laneEvents = [];
  let finishedAt = null;
  let gcAliveAtFinish = null;

  const mgr = createAgents({
    fork: (r, args, opts) => {
      const c = fork(r, args, { ...opts, env: { ...opts.env, STOP_TREE_PID_FILE: pidFile } });
      if (c.pid) cleanupPids.add(c.pid);
      return c;
    },
    ui: (m) => events.push(m),
    root,
    runner: fakeRunner,
    config: {
      ready: () => Promise.resolve(),
      model: async () => ({ provider: 'anthropic', model: 'claude-sonnet-4-5', route: 'api' }),
      allowActions: () => true,
      skipAllow: () => false,
    },
    safety: { checkRead: () => ({ level: 'safe' }), checkWrite: () => ({ level: 'safe' }), checkOpen: () => ({ level: 'safe' }), checkLink: () => ({ level: 'safe' }) },
    hooks: {
      started: (a) => laneEvents.push({ kind: 'started', id: a.id, state: a.state }),
      finished: (a) => {
        finishedAt = Date.now();
        if (fs.existsSync(pidFile)) {
          const { grandchildPid } = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
          gcAliveAtFinish = isAlive(grandchildPid);
        }
        laneEvents.push({ kind: 'finished', id: a.id, state: a.state });
      },
    },
  });

  await mgr.loaded;
  const sendTool = mgr.tools.find((t) => t.name === 'send_agent');
  await sendTool.execute({ title: 'Tree stop test', brief: 'Spawn grandchild for stop test', type: 'maker' });
  const a = mgr.list()[0];
  assert.ok(a, 'T26a: agent launched');

  const ready = await waitFor(() => fs.existsSync(pidFile), 4000);
  assert.ok(ready, 'T26a: fake runner wrote grandchild PID');
  const { runnerPid, grandchildPid } = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  cleanupPids.add(runnerPid);
  cleanupPids.add(grandchildPid);
  assert.equal(isAlive(grandchildPid), true, 'T26a: grandchild is alive before Stop');

  const stopStarted = Date.now();
  assert.equal(mgr.stop(a.id), true, 'T26a: Stop accepted');

  const settled = await waitFor(() => laneEvents.some((e) => e.kind === 'finished') && mgr.list().find((x) => x.id === a.id && x.state === 'stopped'), 5000);
  const elapsed = Date.now() - stopStarted;
  const gcStillAlive = isAlive(grandchildPid);
  const runnerStillAlive = isAlive(runnerPid);

  assert.equal(gcStillAlive, false, `T26a: grandchild PID ${grandchildPid} MUST be dead after Stop (was still alive!)`);
  assert.equal(runnerStillAlive, false, `T26a: runner PID ${runnerPid} MUST be dead after Stop`);
  assert.ok(settled, 'T26a: agent transitioned to stopped within 5s');
  assert.ok(elapsed <= 5000, `T26a: stop completed within 5s (took ${elapsed}ms)`);
  assert.equal(gcAliveAtFinish, false, 'T26a: ledger lane.finished must fire ONLY AFTER grandchild is confirmed dead');
  assert.ok(laneEvents.some((e) => e.kind === 'finished' && e.state === 'stopped'), 'T26a: ledger recorded stopped');
  console.log(`T26a pass: runner ${runnerPid} and detached grandchild ${grandchildPid} ended in ${elapsed}ms before stopped/ledger`);
}

async function testT26RunWithChildViaProckill() {
  const { killTreeVerified } = await import('../prockill.mjs');
  const childPidFile = path.join(tmp, 'pids-2.json');
  const parent = spawn(process.execPath, ['-e', `
    /* agent-stop-tree parent */
    const { spawn } = require('node:child_process');
    const fs = require('node:fs');
    const c = spawn(process.execPath, ['-e', '/* agent-stop-tree child */ setInterval(() => {}, 10000);'], { stdio: 'ignore', windowsHide: true });
    fs.writeFileSync(${JSON.stringify(childPidFile)}, JSON.stringify({ parentPid: process.pid, childPid: c.pid }));
    setInterval(() => {}, 10000);
  `], { stdio: 'ignore', windowsHide: true });
  cleanupPids.add(parent.pid);
  assert.ok(await waitFor(() => fs.existsSync(childPidFile), 4000), 'T26b: child spawned');
  const { parentPid, childPid } = JSON.parse(fs.readFileSync(childPidFile, 'utf8'));
  cleanupPids.add(childPid);
  assert.equal(isAlive(childPid), true, 'T26b: child alive before killTreeVerified');
  const res = await killTreeVerified(parentPid, { timeoutMs: 5000 });
  assert.equal(res.ok, true, `T26b: killTreeVerified succeeded (${res.error ?? 'ok'})`);
  assert.equal(isAlive(parentPid), false, 'T26b: parent dead');
  assert.equal(isAlive(childPid), false, 'T26b: child dead');
  console.log(`T26b pass: killTreeVerified ended parent ${parentPid} + child ${childPid} with 0 survivors`);
}

async function testT26KillCannotSucceed() {
  const pidFile = path.join(tmp, 'pids-3.json');
  const root = path.join(tmp, 'agents-3');
  fs.mkdirSync(root, { recursive: true });
  const uiEvents = [];
  const laneFinished = [];
  let spawnedChild = null;

  const mgr = createAgents({
    fork: (r, args, opts) => {
      const c = fork(r, args, { ...opts, env: { ...opts.env, STOP_TREE_PID_FILE: pidFile } });
      spawnedChild = c;
      if (c.pid) cleanupPids.add(c.pid);
      return c;
    },
    ui: (m) => uiEvents.push(m),
    root,
    runner: fakeRunner,
    killTree: async (pid) => ({ ok: false, survivors: [pid], error: `Access denied killing PID ${pid}` }),
    config: {
      ready: () => Promise.resolve(),
      model: async () => ({ provider: 'anthropic', model: 'claude-sonnet-4-5', route: 'api' }),
      allowActions: () => true,
      skipAllow: () => false,
    },
    safety: { checkRead: () => ({ level: 'safe' }), checkWrite: () => ({ level: 'safe' }), checkOpen: () => ({ level: 'safe' }), checkLink: () => ({ level: 'safe' }) },
    hooks: {
      started: () => {},
      finished: (a) => laneFinished.push(a),
    },
  });

  await mgr.loaded;
  const sendTool = mgr.tools.find((t) => t.name === 'send_agent');
  await sendTool.execute({ title: 'Unkillable test', brief: 'Simulate kill refusal', type: 'maker' });
  const a = mgr.list()[0];
  assert.ok(await waitFor(() => fs.existsSync(pidFile), 4000));
  const { runnerPid, grandchildPid } = JSON.parse(fs.readFileSync(pidFile, 'utf8'));
  cleanupPids.add(runnerPid);
  cleanupPids.add(grandchildPid);

  assert.equal(mgr.stop(a.id), true);
  const failed = await waitFor(() => mgr.list().find((x) => x.id === a.id && x.state === 'stop_failed'), 3000);
  assert.ok(failed, 'T26c: failed kill must set state=stop_failed, never stopped');
  assert.notEqual(failed.state, 'stopped', 'T26c: state must never be stopped when kill failed');
  assert.ok(String(failed.reason ?? '').includes(String(runnerPid)), 'T26c: reason includes surviving PID');
  assert.equal(laneFinished.length, 0, 'T26c: ledger must NOT record lane finished when kill failed');
  assert.ok(uiEvents.some((e) => e.kind === 'agent_stop_failed' && e.id === a.id), 'T26c: UI receives agent_stop_failed so Stop button is usable again');
  // Stop button must remain usable (calling stop again is accepted, not stuck in p.stopping).
  assert.equal(mgr.stop(a.id), true, 'T26c: Stop can be retried after stop_failed');
  forceCleanup([grandchildPid, runnerPid]);
  console.log('T26c pass: failed kill sets stop_failed with surviving PID, never stopped, and keeps Stop usable');
}

async function testT26AgentOpsFailureSurfacedAndOffSwitch() {
  const { stopResultFailed, handleAgentStop } = await import('../agentops.mjs');
  assert.equal(typeof stopResultFailed, 'function', 'T26d: agentops exports stopResultFailed helper');
  assert.equal(typeof handleAgentStop, 'function', 'R2: agentops exports handleAgentStop helper');
  assert.equal(stopResultFailed({ ok: false, error: 'still alive' }), 'still alive');
  assert.equal(stopResultFailed({ ok: true, stopped: false, noop: false, reason: 'survivors remain' }), 'survivors remain');
  assert.equal(stopResultFailed({ ok: true, stopped: true }), null);
  assert.equal(stopResultFailed({ ok: true, stopped: false, noop: true }), null);

  // R2a: fake agentOps.stop returning { ok: false } emits agent_stop_failed with reason & survivors + logs failure.
  {
    const uiEvents = [], logEvents = [];
    let polled = 0;
    const res = await handleAgentStop('ext-1', {
      agents: { stop: () => false },
      agentMonitor: {
        inspectAgent: () => ({ id: 'ext-1', source: 'external', runDir: 'C:\\runs\\ext-1' }),
        poll: async () => { polled++; },
      },
      agentOps: {
        ownsRunDir: () => true,
        stop: async () => ({ ok: false, error: 'still alive', survivorsAlive: [7777] }),
      },
      ui: (m) => uiEvents.push(m),
      logLine: (kind, payload) => logEvents.push({ kind, payload }),
    });
    assert.equal(res.ok, false, 'R2a: handleAgentStop returns ok:false');
    assert.equal(polled, 1, 'R2a: handleAgentStop polls agentMonitor');
    assert.equal(uiEvents.filter((e) => e.kind === 'agent_stop_failed').length, 1, 'R2a: emits one agent_stop_failed UI event');
    assert.equal(uiEvents[0].id, 'ext-1');
    assert.match(uiEvents[0].error, /still alive/);
    assert.deepEqual(uiEvents[0].survivors, [7777]);
    assert.ok(logEvents.some((l) => l.kind === 'agentops_stop_failed' && l.payload.id === 'ext-1'), 'R2a: logs agentops_stop_failed');
  }

  // R2b: fake agentOps.stop that rejects emits agent_stop_failed + logs error.
  {
    const uiEvents = [], logEvents = [];
    let polled = 0;
    const res = await handleAgentStop('ext-2', {
      agents: { stop: () => false },
      agentMonitor: {
        inspectAgent: () => ({ id: 'ext-2', source: 'external', runDir: 'C:\\runs\\ext-2' }),
        poll: async () => { polled++; },
      },
      agentOps: {
        ownsRunDir: () => true,
        stop: async () => { throw new Error('EPERM killing tree'); },
      },
      ui: (m) => uiEvents.push(m),
      logLine: (kind, payload) => logEvents.push({ kind, payload }),
    });
    assert.equal(res.ok, false, 'R2b: rejected stop returns ok:false');
    assert.equal(polled, 1, 'R2b: polls agentMonitor after rejection');
    assert.equal(uiEvents.filter((e) => e.kind === 'agent_stop_failed').length, 1, 'R2b: emits agent_stop_failed on rejection');
    assert.match(uiEvents[0].error, /EPERM killing tree/);
    assert.ok(logEvents.some((l) => l.kind === 'agentops_stop_failed' && l.payload.id === 'ext-2'), 'R2b: logs agentops_stop_failed on rejection');
  }

  // R2c: unowned external row emits agent_stop_failed and never calls agentOps.stop.
  {
    const uiEvents = [], logEvents = [];
    let stopCalled = false;
    const res = await handleAgentStop('ext-unowned', {
      agents: { stop: () => false },
      agentMonitor: {
        inspectAgent: () => ({ id: 'ext-unowned', source: 'external', runDir: 'C:\\other\\run' }),
        poll: async () => {},
      },
      agentOps: {
        ownsRunDir: () => false,
        stop: async () => { stopCalled = true; return { ok: true }; },
      },
      ui: (m) => uiEvents.push(m),
      logLine: (kind, payload) => logEvents.push({ kind, payload }),
    });
    assert.equal(stopCalled, false, 'R2c: unowned external row must not call agentOps.stop');
    assert.equal(res.ok, false, 'R2c: unowned external row returns ok:false');
    assert.equal(uiEvents.filter((e) => e.kind === 'agent_stop_failed').length, 1, 'R2c: emits agent_stop_failed for unowned row');
    assert.match(uiEvents[0].error, /not owned/i);
    assert.ok(logEvents.some((l) => l.kind === 'agent_stop_failed' && l.payload.id === 'ext-unowned'), 'R2c: logs agent_stop_failed');
  }
  // Off-switch: verifiedTreeStop: false bypasses killTree and uses legacy single-PID SIGTERM.
  const rootOff = path.join(tmp, 'agents-off');
  fs.mkdirSync(rootOff, { recursive: true });
  let killTreeCalled = false;
  let legacySignals = [];
  const mgrOff = createAgents({
    fork: () => {
      const listeners = new Map();
      const c = {
        pid: 999999,
        connected: true,
        stdout: null,
        stderr: null,
        on(ev, fn) { listeners.set(ev, fn); },
        send() {},
        kill(sig) { legacySignals.push(sig); if (sig === 'SIGTERM') setImmediate(() => listeners.get('close')?.(null, sig)); },
      };
      return c;
    },
    ui: () => {},
    root: rootOff,
    runner: fakeRunner,
    killTree: async () => { killTreeCalled = true; return { ok: true, killed: [], survivors: [] }; },
    config: {
      ready: () => Promise.resolve(),
      model: async () => ({ provider: 'anthropic', model: 'claude-sonnet-4-5', route: 'api' }),
      allowActions: () => true,
      skipAllow: () => false,
      verifiedTreeStop: () => false,
    },
    safety: { checkRead: () => ({ level: 'safe' }), checkWrite: () => ({ level: 'safe' }), checkOpen: () => ({ level: 'safe' }), checkLink: () => ({ level: 'safe' }) },
  });
  await mgrOff.loaded;
  await mgrOff.tools.find((t) => t.name === 'send_agent').execute({ title: 'Off-switch test', brief: 'Legacy stop check', type: 'maker' });
  const aOff = mgrOff.list()[0];
  assert.equal(mgrOff.stop(aOff.id), true);
  assert.ok(await waitFor(() => mgrOff.list().find((x) => x.id === aOff.id && x.state === 'stopped'), 2000));
  assert.equal(killTreeCalled, false, 'T26d: verifiedTreeStop:false must not call killTree');
  assert.deepEqual(legacySignals, ['SIGTERM'], 'T26d: verifiedTreeStop:false restores legacy single-PID SIGTERM');

  // T26e: Even when child exits immediately before killTree finishes, finish() MUST await verification
  // and must NEVER mark stopped or call lane.finished if killTree reports surviving descendants.
  const rootRace = path.join(tmp, 'agents-race');
  fs.mkdirSync(rootRace, { recursive: true });
  const raceFinished = [];
  let raceEmitClose = null;
  const mgrRace = createAgents({
    fork: () => {
      const listeners = new Map();
      const c = {
        pid: 888888,
        connected: true,
        stdout: null,
        stderr: null,
        on(ev, fn) { listeners.set(ev, fn); },
        send() {},
        kill() {},
      };
      raceEmitClose = () => listeners.get('close')?.(0, null);
      return c;
    },
    ui: () => {},
    root: rootRace,
    runner: fakeRunner,
    killTree: async (pid) => {
      // Child closes immediately while a detached descendant survives verification.
      setImmediate(() => raceEmitClose?.());
      await new Promise((r) => setTimeout(r, 150));
      return { ok: false, survivors: [pid + 1], error: `Descendant PID ${pid + 1} survived` };
    },
    config: {
      ready: () => Promise.resolve(),
      model: async () => ({ provider: 'anthropic', model: 'claude-sonnet-4-5', route: 'api' }),
      allowActions: () => true,
      skipAllow: () => false,
    },
    safety: { checkRead: () => ({ level: 'safe' }), checkWrite: () => ({ level: 'safe' }), checkOpen: () => ({ level: 'safe' }), checkLink: () => ({ level: 'safe' }) },
    hooks: { started: () => {}, finished: (a) => raceFinished.push(a) },
  });
  await mgrRace.loaded;
  await mgrRace.tools.find((t) => t.name === 'send_agent').execute({ title: 'Race verify test', brief: 'Parent exits before verify', type: 'maker' });
  const aRace = mgrRace.list()[0];
  assert.equal(mgrRace.stop(aRace.id), true);
  const raceSettled = await waitFor(() => mgrRace.list().find((x) => x.id === aRace.id && x.state === 'stop_failed'), 2000);
  assert.ok(raceSettled, 'T26e: finish() must await stopVerify and mark stop_failed when descendant survives');
  assert.equal(raceFinished.length, 0, 'T26e: ledger must NOT record finished before verify passes');
  console.log('T26d+e pass: handleAgentStop behavioural checks, verifiedTreeStop:false works, finish() awaits verify');
}

function createOverlayHarness() {
  const jarvisDir = path.resolve(sidecarDir, '../../jarvis');
  const loadSrc = (name) => fs.readFileSync(path.join(jarvisDir, name), 'utf8');
  const noop = () => {};
  const allNodes = [], sent = [];
  function makeNode(tag) {
    const attrs = {}, kids = [], listeners = {};
    const node = {
      tagName: tag.toUpperCase(),
      attrs,
      dataset: {},
      style: { set: [], setProperty(k, v) { this.set.push([k, v]); } },
      _style: { position: 'fixed', display: 'block', visibility: 'visible', opacity: '1', paddingLeft: '0', paddingRight: '0', fontWeight: '400', fontSize: '11px', fontFamily: 'monospace' },
      textContent: '',
      innerHTML: '',
      title: '',
      hidden: false,
      disabled: false,
      tabIndex: -1,
      isConnected: true,
      width: 0,
      height: 0,
      offsetWidth: 420,
      offsetHeight: 280,
      scrollWidth: 0,
      scrollHeight: 0,
      scrollTop: 0,
      clientWidth: 200,
      clientHeight: 120,
      rect: { left: 500, top: 44, width: 420, height: 280 },
      get className() { return [...this.classList.set].join(' '); },
      set className(v) { this.classList.set = new Set(String(v).split(/\s+/).filter(Boolean)); },
      classList: {
        set: new Set(),
        add(...c) { c.forEach((x) => this.set.add(x)); },
        remove(...c) { c.forEach((x) => this.set.delete(x)); },
        contains(c) { return this.set.has(c); },
        toggle(c, on) { if (on ?? !this.set.has(c)) this.set.add(c); else this.set.delete(c); return this.set.has(c); },
      },
      setAttribute(k, v) { attrs[k] = String(v); },
      getAttribute(k) { return attrs[k] ?? null; },
      getBoundingClientRect() { const r = this.rect; return { ...r, right: r.left + r.width, bottom: r.top + r.height }; },
      appendChild(c) { kids.push(c); c.parentElement = node; return c; },
      append(...c) { for (const x of c) { if (typeof x === 'object' && x) { kids.push(x); x.parentElement = node; } } },
      prepend(...c) { for (const x of c.reverse()) { if (typeof x === 'object' && x) { kids.unshift(x); x.parentElement = node; } } },
      replaceChildren(...c) { kids.length = 0; for (const x of c) { if (typeof x === 'object' && x) { kids.push(x); x.parentElement = node; } } },
      get children() { return kids; },
      querySelector(sel) {
        const cls = sel.startsWith('.') ? sel.slice(1) : null;
        const walk = (n) => {
          for (const ch of n.children) {
            if (cls && ch.classList?.contains(cls)) return ch;
            const d = walk(ch);
            if (d) return d;
          }
          return null;
        };
        const hit = walk(node);
        if (hit) return hit;
        node._stub ??= {};
        if (!node._stub[sel]) {
          const s = makeNode('div');
          if (cls) s.classList.add(cls);
          node._stub[sel] = s;
        }
        return node._stub[sel];
      },
      querySelectorAll(sel) {
        const out = [];
        const cls = sel.startsWith('.') ? sel.slice(1) : null;
        const walk = (n) => {
          for (const ch of n.children) {
            if (cls && ch.classList?.contains(cls)) out.push(ch);
            walk(ch);
          }
        };
        walk(node);
        return out;
      },
      contains(other) { return other === node || kids.some((k) => k.contains?.(other)); },
      closest: () => null,
      addEventListener(t, f) { (listeners[t] ??= []).push(f); },
      fire(t, ev = {}) { (listeners[t] ?? []).forEach((f) => f({ button: 0, pointerId: 1, stopPropagation: noop, preventDefault: noop, target: node, currentTarget: node, ...ev })); },
      animate: () => ({ cancel: noop }),
      getAnimations: () => [],
      getContext: () => new Proxy({ measureText: () => ({ width: 10 }) }, { get: (t, k) => (k in t ? t[k] : noop) }),
      setPointerCapture: noop,
      focus: noop,
      blur: noop,
      remove: noop,
    };
    allNodes.push(node);
    return node;
  }

  const head = makeNode('head');
  const body = makeNode('body');
  const document = { head, body, documentElement: makeNode('html'), createElement: makeNode, addEventListener: noop, fonts: null, hidden: false };
  const storage = new Map();
  const localStorage = {
    getItem: (k) => (storage.has(k) ? storage.get(k) : null),
    setItem: (k, v) => { storage.set(k, String(v)); },
    removeItem: (k) => { storage.delete(k); },
  };
  const fakeAgent = { visible: false, pos: { x: 100, y: 100, r: 10 }, hide: noop, setAuto: noop, show: () => false, act: noop, working: noop, hush: noop, typing: () => false, say: noop };
  const window = {
    __TAURI__: { core: { invoke: (cmd, args) => { if (cmd === 'sidecar_send') sent.push(JSON.parse(JSON.stringify(args.msg))); return Promise.resolve(true); } } },
    Jarvis: {
      opacity: 1,
      safe: { top: 30, right: 0, bottom: 48, left: 0 },
      ptr: () => false,
      wake: noop,
      tiles: [{ creature: { agent: fakeAgent } }],
      send: (m) => sent.push(JSON.parse(JSON.stringify(m))),
      copyText: noop,
    },
  };
  const ctx = {
    window, Jarvis: window.Jarvis, document, navigator: { platform: 'Win32' },
    Math, Map, Set, Array, Object, String, Number, Error, JSON, Date, RegExp, Promise, performance,
    innerWidth: 1440, innerHeight: 900, devicePixelRatio: 2, localStorage,
    matchMedia: () => ({ matches: true, addEventListener: noop }),
    addEventListener: noop,
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: noop,
    setTimeout: () => 0,
    clearTimeout: noop,
    setInterval: () => ({ unref: noop }),
    clearInterval: noop,
    getComputedStyle: (e) => ({ ...e._style, getPropertyValue: () => '' }),
  };
  for (const file of ['surface.js', 'process-card.js', 'agent-home.js', 'notch.js', 'agent-box.js', 'host.js']) {
    vm.runInNewContext(loadSrc(file), ctx);
  }
  const R = ctx.window.Jarvis;
  R.agentHome.send = R.send;
  R.agentBox.send = R.send;
  const host = ctx.window.__jarvisHost;
  const byClass = (cls) => allNodes.filter((n) => n.classList.contains(cls));
  return { R, host, sent, byClass, allNodes };
}

async function testR1CardsHandleStopFailedViaHost() {
  const { R, host, sent, byClass } = createOverlayHarness();
  const id = 'ag-r1';
  const pid = 4242;
  const errMsg = `Access denied killing PID ${pid}`;

  // 1. Bring up the agent across agent-home, notch, and agent-box/process-card via host.js.
  host({ kind: 'agents', e: { type: 'launch', agent: { id, title: 'R1 Worker', type: 'maker', state: 'working', step: 'Running task' } } });
  host({
    kind: 'agent_monitor',
    now: Date.now(),
    summary: { activeCount: 1, attentionCount: 0, unreadCount: 0, totalCount: 1, highestSeverity: null, compactText: '1 active' },
    dashboard: { available: false },
    notifications: [],
    agents: [{
      id, source: 'internal', name: 'R1 Worker', lane: 'maker', state: 'running', active: true,
      canStop: true, canAnswer: false, canOpenFolder: false, latestActivity: 'Running task', evidence: 'Running task',
      elapsedMs: 1000, unreadEventIds: [],
    }],
  });
  // Expand agent-box so process-card renders with its Stop button.
  const bar = byClass('agb-bar')[0];
  bar?.fire('click');

  // 2. Press Stop on all three cards and verify they enter Stopping… state.
  const homeStopBtn = byClass('ah-x').at(-1);
  assert.ok(homeStopBtn, 'R1: agent-home row has Stop button');
  homeStopBtn.fire('click'); // arm
  homeStopBtn.fire('click'); // confirm stop
  assert.equal(homeStopBtn.disabled, true, 'R1: agent-home Stop button disables on click');

  const pcardStopBtn = byClass('pcard-stop').at(-1);
  assert.ok(pcardStopBtn, 'R1: process-card has Stop button');
  pcardStopBtn.fire('click'); // arm
  pcardStopBtn.fire('click'); // confirm stop
  assert.equal(pcardStopBtn.disabled, true, 'R1: process-card Stop button disables on click');
  assert.equal(pcardStopBtn.textContent, 'Stopping…');

  const notchRow = byClass('nc-agent-row').at(-1);
  assert.ok(notchRow, 'R1: notch renders agent row');
  const notchStopBtn = notchRow.children.find((c) => c.tagName === 'BUTTON');
  assert.ok(notchStopBtn, 'R1: notch row has Cancel/Stop button');
  notchStopBtn.fire('click');
  assert.equal(notchStopBtn.disabled, true, 'R1: notch Stop button disables on click');
  assert.equal(notchStopBtn.textContent, 'Stopping…');

  const stopsBefore = sent.filter((m) => m.type === 'agent_stop' && m.id === id).length;
  assert.equal(stopsBefore, 3, 'R1: all three cards emitted agent_stop');

  // 3. Deliver failed stop through host.js dispatcher (both agent_stop_failed and agents update with stop_failed).
  host({ kind: 'agent_stop_failed', id, error: errMsg, survivors: [pid] });
  host({ kind: 'agents', e: { type: 'update', agent: { id, title: 'R1 Worker', type: 'maker', state: 'stop_failed', reason: errMsg, survivors: [pid] } } });

  // Assert Card 1: agent-home.js
  const homeStatus = byClass('ah-status').at(-1);
  assert.match(homeStatus.textContent, /Stop failed/i, 'R1(agent-home): shows Stop failed');
  assert.match(homeStatus.textContent, /Access denied/i, 'R1(agent-home): shows failure reason');
  assert.match(homeStatus.textContent, new RegExp(String(pid)), 'R1(agent-home): shows surviving PID');
  assert.equal(homeStopBtn.disabled, false, 'R1(agent-home): Stop button is re-enabled');
  homeStopBtn.fire('click'); // re-arm
  homeStopBtn.fire('click'); // retry stop
  assert.equal(sent.filter((m) => m.type === 'agent_stop' && m.id === id).length, stopsBefore + 1, 'R1(agent-home): re-enabled Stop button sends agent_stop again');

  // Assert Card 2: process-card.js
  const pcardTitle = byClass('pcard-title').at(-1);
  const pcardEvidence = byClass('pcard-evidence').at(-1);
  const pcardStopAfter = byClass('pcard-stop').at(-1);
  const pcardText = `${pcardTitle?.textContent ?? ''}\n${pcardEvidence?.textContent ?? ''}`;
  assert.match(pcardText, /Stop failed/i, 'R1(process-card): shows Stop failed');
  assert.match(pcardText, /Access denied/i, 'R1(process-card): shows failure reason');
  assert.match(pcardText, new RegExp(String(pid)), 'R1(process-card): shows surviving PID');
  assert.ok(pcardStopAfter, 'R1(process-card): Stop button still rendered');
  assert.equal(pcardStopAfter.disabled, false, 'R1(process-card): Stop button is re-enabled');
  assert.notEqual(pcardStopAfter.textContent, 'Stopping…', 'R1(process-card): button no longer stuck on Stopping…');
  pcardStopAfter.fire('click'); // re-arm
  const pcardStopConfirm = byClass('pcard-stop').at(-1);
  pcardStopConfirm.fire('click'); // retry stop
  assert.equal(sent.filter((m) => m.type === 'agent_stop' && m.id === id).length, stopsBefore + 2, 'R1(process-card): re-enabled Stop button sends agent_stop again');

  // Assert Card 3: notch.js (must NOT be deleted from liveAgents by host.js!)
  const notchRowAfter = byClass('nc-agent-row').at(-1);
  assert.ok(notchRowAfter, 'R1(notch): row must remain visible on stop_failed');
  const notchStep = notchRowAfter.querySelector('.nc-agent-step');
  const notchStopAfter = notchRowAfter.children.find((c) => c.tagName === 'BUTTON');
  assert.match(notchStep.textContent, /Stop failed/i, 'R1(notch): shows Stop failed');
  assert.match(notchStep.textContent, /Access denied/i, 'R1(notch): shows failure reason');
  assert.match(notchStep.textContent, new RegExp(String(pid)), 'R1(notch): shows surviving PID');
  assert.equal(notchStopAfter.disabled, false, 'R1(notch): Stop button is re-enabled');
  assert.notEqual(notchStopAfter.textContent, 'Stopping…', 'R1(notch): button no longer stuck on Stopping…');
  notchStopAfter.fire('click');
  assert.equal(sent.filter((m) => m.type === 'agent_stop' && m.id === id).length, stopsBefore + 3, 'R1(notch): re-enabled Stop button sends agent_stop again');

  console.log('R1 pass: host.js forwards agent_stop_failed + stop_failed to agent-home, process-card, and notch with reason, PID, and usable Stop button');
}

async function testR3SingleEventAndStopFailedLifecycle() {
  // R3a: Child exits while killTree fails -> exactly ONE agent_stop_failed UI event (never fired twice).
  {
    const root = path.join(tmp, 'agents-r3a');
    fs.mkdirSync(root, { recursive: true });
    const uiEvents = [];
    let emitClose = null;
    const mgr = createAgents({
      fork: () => {
        const listeners = new Map();
        const c = { pid: 777001, connected: true, stdout: null, stderr: null, on(ev, fn) { listeners.set(ev, fn); }, send() {}, kill() {} };
        emitClose = () => listeners.get('close')?.(0, null);
        return c;
      },
      ui: (m) => uiEvents.push(m),
      root,
      runner: fakeRunner,
      killTree: async (pid) => {
        setImmediate(() => emitClose?.());
        await new Promise((r) => setTimeout(r, 40));
        return { ok: false, survivors: [pid + 1], error: `Descendant PID ${pid + 1} survived` };
      },
      config: { ready: () => Promise.resolve(), model: async () => ({ provider: 'anthropic', model: 'claude-sonnet-4-5', route: 'api' }), allowActions: () => true, skipAllow: () => false },
      safety: { checkRead: () => ({ level: 'safe' }), checkWrite: () => ({ level: 'safe' }), checkOpen: () => ({ level: 'safe' }), checkLink: () => ({ level: 'safe' }) },
    });
    await mgr.loaded;
    await mgr.tools.find((t) => t.name === 'send_agent').execute({ title: 'R3a single event', brief: 'Verify single fail event', type: 'maker' });
    const a = mgr.list()[0];
    assert.equal(mgr.stop(a.id), true);
    assert.ok(await waitFor(() => mgr.list().find((x) => x.id === a.id && x.state === 'stop_failed'), 2000));
    await new Promise((r) => setTimeout(r, 120));
    const failCount = uiEvents.filter((e) => e.kind === 'agent_stop_failed' && e.id === a.id).length;
    assert.equal(failCount, 1, `R3a: expected exactly 1 agent_stop_failed event, got ${failCount}`);
  }

  // R3b + R3c: Root survives failed stop -> later worker messages do NOT overwrite stop_failed; late exit transitions to failed (never stopped) with no second stop_failed event.
  {
    const root = path.join(tmp, 'agents-r3bc');
    fs.mkdirSync(root, { recursive: true });
    const uiEvents = [], laneFinished = [], sentToChild = [];
    const listeners = new Map();
    const mgr = createAgents({
      fork: () => ({
        pid: 777002, connected: true, stdout: null, stderr: null,
        on(ev, fn) { listeners.set(ev, fn); },
        send(m) { sentToChild.push(m); },
        kill() {},
      }),
      ui: (m) => uiEvents.push(m),
      root,
      runner: fakeRunner,
      killTree: async (pid) => ({ ok: false, survivors: [pid], error: `Access denied killing PID ${pid}` }),
      config: { ready: () => Promise.resolve(), model: async () => ({ provider: 'anthropic', model: 'claude-sonnet-4-5', route: 'api' }), allowActions: () => true, skipAllow: () => false },
      safety: { checkRead: () => ({ level: 'safe' }), checkWrite: () => ({ level: 'safe' }), checkOpen: () => ({ level: 'safe' }), checkLink: () => ({ level: 'safe' }) },
      hooks: { started: () => {}, finished: (a) => laneFinished.push(a) },
    });
    await mgr.loaded;
    await mgr.tools.find((t) => t.name === 'send_agent').execute({ title: 'R3bc surviving root', brief: 'Surviving worker lifecycle', type: 'maker' });
    const a = mgr.list()[0];
    assert.equal(mgr.stop(a.id), true);
    assert.ok(await waitFor(() => mgr.list().find((x) => x.id === a.id && x.state === 'stop_failed'), 2000));

    // R3b: Send worker messages after stop_failed.
    const onMsg = listeners.get('message');
    onMsg({ t: 'step', text: 'Trying to overwrite step' });
    onMsg({ t: 'plan', text: 'Trying to overwrite plan' });
    onMsg({ t: 'ask', id: 'ask-9', question: 'Should not flip to waiting' });
    const afterMsg = mgr.list().find((x) => x.id === a.id);
    assert.equal(afterMsg.state, 'stop_failed', 'R3b: later worker messages must NOT overwrite stop_failed state');
    assert.match(String(afterMsg.reason ?? ''), /777002/, 'R3b: later worker messages must preserve failure reason');
    assert.ok(sentToChild.some((m) => m.t === 'reply' && m.id === 'ask-9' && m.value === false), 'R3b: ask while stop_failed is safely declined');

    // R3c: Late exit of surviving root after stop_failed.
    listeners.get('close')(1, null);
    const afterLateExit = await waitFor(() => laneFinished.length > 0 && mgr.list().find((x) => x.id === a.id && x.state === 'failed'), 2000);
    assert.ok(afterLateExit, 'R3c: late exit after stop_failed transitions to failed (never stopped)');
    assert.notEqual(afterLateExit.state, 'stopped', 'R3c: late exit must never be recorded as stopped');
    assert.equal(laneFinished[0].state, 'failed', 'R3c: lane ledger records failed on late exit');
    const failEvents = uiEvents.filter((e) => e.kind === 'agent_stop_failed' && e.id === a.id).length;
    assert.equal(failEvents, 1, `R3c: late exit must not emit a second agent_stop_failed (got ${failEvents})`);
  }
  console.log('R3 pass: single stop_failed event, late worker messages guarded, late exit transitions cleanly to failed');
}

async function testR4RestartLedgerAndMonitor() {
  const root = path.join(tmp, 'agents-r4');
  fs.mkdirSync(root, { recursive: true });
  const mgr1 = createAgents({
    fork: () => ({
      pid: 666001, connected: true, stdout: null, stderr: null,
      on() {}, send() {}, kill() {},
    }),
    ui: () => {},
    root,
    runner: fakeRunner,
    killTree: async (pid) => ({ ok: false, survivors: [pid], error: `Access denied killing PID ${pid}` }),
    config: { ready: () => Promise.resolve(), model: async () => ({ provider: 'anthropic', model: 'claude-sonnet-4-5', route: 'api' }), allowActions: () => true, skipAllow: () => false },
    safety: { checkRead: () => ({ level: 'safe' }), checkWrite: () => ({ level: 'safe' }), checkOpen: () => ({ level: 'safe' }), checkLink: () => ({ level: 'safe' }) },
  });
  await mgr1.loaded;
  await mgr1.tools.find((t) => t.name === 'send_agent').execute({ title: 'R4 restart', brief: 'Persist stop_failed across restart', type: 'maker' });
  const a1 = mgr1.list()[0];
  assert.equal(mgr1.stop(a1.id), true);
  assert.ok(await waitFor(() => mgr1.list().find((x) => x.id === a1.id && x.state === 'stop_failed'), 2000));

  // R4a: Simulate Jarvis restart by booting a fresh createAgents over the same root.
  const mgr2 = createAgents({
    fork: () => { throw new Error('no fork on reload'); },
    ui: () => {},
    root,
    runner: fakeRunner,
    config: { ready: () => Promise.resolve(), model: async () => ({ provider: 'anthropic', model: 'claude-sonnet-4-5', route: 'api' }), allowActions: () => true, skipAllow: () => false },
    safety: { checkRead: () => ({ level: 'safe' }), checkWrite: () => ({ level: 'safe' }), checkOpen: () => ({ level: 'safe' }), checkLink: () => ({ level: 'safe' }) },
  });
  await mgr2.loaded;
  const reloaded = mgr2.list().find((x) => x.id === a1.id);
  assert.ok(reloaded, 'R4a: stop_failed agent survives Jarvis restart');
  assert.equal(reloaded.state, 'stop_failed', 'R4a: restart must NOT convert stop_failed to stopped or finished');
  assert.match(String(reloaded.reason ?? ''), /666001/, 'R4a: restart preserves failure reason');
  assert.deepEqual(reloaded.survivors, [666001], 'R4a: restart preserves surviving PIDs');

  // R4b: lanes.mjs live agentView and historical savedAgentView never read stop_failed as stopped or finished.
  const liveLane = agentView(reloaded);
  assert.equal(liveLane.state, 'blocked', 'R4b: live agentView classifies stop_failed as blocked');
  assert.equal(liveLane.detail?.why, 'stop-failed', 'R4b: live agentView records stop-failed detail');
  assert.equal(liveLane.end, undefined, 'R4b: live agentView does not mark stop_failed ended/stopped');

  const savedLane = savedAgentView(reloaded, path.join(root, reloaded.folder || reloaded.id), Date.now());
  assert.ok(savedLane?.end, 'R4b: savedAgentView returns ended historical view without crashing');
  assert.equal(savedLane.end.state, 'failed', 'R4b: savedAgentView maps stop_failed to failed, NEVER stopped or finished');
  assert.equal(savedLane.end.evidence, 'agent=stop_failed', 'R4b: savedAgentView preserves agent=stop_failed evidence');

  // R4c: agentmonitor.mjs normalizeInternalAgent keeps stop_failed active, never stopped, with Stop usable and survivors carried.
  const mon = normalizeInternalAgent(reloaded);
  assert.equal(mon.state, 'stop_failed', 'R4c: normalizeInternalAgent returns state=stop_failed (never stopped)');
  assert.equal(mon.active, true, 'R4c: normalizeInternalAgent keeps stop_failed active');
  assert.equal(mon.canStop, true, 'R4c: normalizeInternalAgent keeps Stop button usable');
  assert.deepEqual(mon.survivors, [666001], 'R4c: normalizeInternalAgent carries surviving PIDs');

  console.log('R4 pass: stop_failed survives restart, lanes.mjs live/saved views, and agentmonitor.mjs without being read as stopped');
}

const tests = [
  ['T26a', testT26RealGrandchildTree],
  ['T26b', testT26RunWithChildViaProckill],
  ['T26c', testT26KillCannotSucceed],
  ['T26d+R2', testT26AgentOpsFailureSurfacedAndOffSwitch],
  ['R1', testR1CardsHandleStopFailedViaHost],
  ['R3', testR3SingleEventAndStopFailedLifecycle],
  ['R4', testR4RestartLedgerAndMonitor],
];
const failures = [];
try {
  for (const [name, fn] of tests) {
    try {
      await fn();
    } catch (err) {
      console.error(`FAIL ${name}: ${err?.message ?? err}`);
      failures.push([name, err]);
    }
  }
  if (failures.length) {
    throw new Error(`${failures.length} test(s) failed: ${failures.map(([n]) => n).join(', ')}`);
  }
  console.log('agent-stop-tree tests: all passed');
} finally {
  forceCleanup([...cleanupPids]);
  fs.rmSync(tmp, { recursive: true, force: true });
}
