// The General page's switches say what they do (toggles.mjs):
// - the file-edits switch has one name everywhere, and the model is told where it really is;
// - turning it off turns "Skip Allow prompts" off with it (it used to stay on, hidden, and come back by itself);
// - a Claude Code run in the background stops when the switch is turned off (it kept editing);
// - the panel says what each switch covers and what overrides it, word for word from toggles.mjs;
// - Game mode says what it is doing right now. Run: npm test
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgents } from '../agents.mjs';
import { checkLink, checkOpen, checkRead, checkWrite } from '../safety.mjs';
import { ACTIONS_COVERS, ACTIONS_LABEL, ACTIONS_NOT_COVERED, ACTIONS_WHERE, SKIP_LABEL, SKIP_STILL_ASKS, actionsOffLine, gameModeNow, setActions } from '../toggles.mjs';

// ---- off means off, and Skip Allow goes with it ----
{
  const c = { allowActions: true, skipAllow: true };
  assert.deepEqual(setActions(c, false), { on: false, skipCleared: true });
  assert.deepEqual(c, { allowActions: false, skipAllow: false }, 'Skip Allow prompts is switched off with it');
  assert.deepEqual(setActions(c, true), { on: true, skipCleared: false });
  assert.equal(c.skipAllow, false, 'back on: no-prompt mode does not come back by itself (before: it did)');
  const d = { allowActions: true, skipAllow: false };
  assert.deepEqual(setActions(d, false), { on: false, skipCleared: false });
}

// ---- one name, and where it really is ----
assert.equal(actionsOffLine('Ken'), `File edits and commands are switched off. Tell Ken to turn on "${ACTIONS_LABEL}" on the General page of the panel if they want this.`);
{
  const dir = new URL('../', import.meta.url);
  const old = [];
  for (const f of fs.readdirSync(dir).filter((n) => n.endsWith('.mjs'))) {
    const src = fs.readFileSync(new URL(f, dir), 'utf8');
    if (/Allow File Edits & Commands/.test(src)) old.push(`${f}: the old name`);
    if (/turn on [^\n]{0,80}(menu bar|system tray)[^\n]{0,20}menu if they want/.test(src)) old.push(`${f}: says the switch is in the tray menu`);
  }
  assert.deepEqual(old, [], 'every message names the switch as the panel does, and says where it is');
  const panel = fs.readFileSync(new URL('../../../panel/panel.js', import.meta.url), 'utf8');
  assert.ok(panel.includes(`toggle('${ACTIONS_LABEL}',`), 'the panel shows the same name');
  assert.ok(panel.includes(`toggle('${SKIP_LABEL}',`));
  // What each switch covers and what overrides it is on the panel, in the words of toggles.mjs.
  for (const what of [...ACTIONS_COVERS, ...ACTIONS_NOT_COVERED]) assert.ok(panel.toLowerCase().includes(what), `the panel says the file-edits switch and "${what}"`);
  for (const what of SKIP_STILL_ASKS) assert.ok(panel.includes(what.replace(/'/g, "\\'")) || panel.includes(what), `the panel says Skip Allow prompts still asks for: ${what}`);
  assert.match(panel, /Still asked every time/);
  assert.ok(!/state\.actions \? toggle\('Skip Allow prompts'/.test(panel) || /setActions|skipAllow/.test(panel), 'the Skip Allow row');
  // Game mode says what it triggers on and what it is doing now.
  assert.match(panel, /fullscreen window/i, 'Game mode says it is any fullscreen window, not only a game');
  assert.match(panel, /gameModeNow/);
  console.log('toggle wording tests: passed');
}
assert.match(ACTIONS_WHERE, /General page of the panel/);

// ---- Game mode, as it is right now ----
assert.equal(gameModeNow({ supported: false, enabled: true, active: false }), null);
assert.equal(gameModeNow({ supported: true, enabled: false, active: true }), 'off');
assert.equal(gameModeNow({ supported: true, enabled: true, active: false }), 'waiting');
assert.equal(gameModeNow({ supported: true, enabled: true, active: true }), 'active');

// ---- a Claude Code run stops when the switch is turned off ----
{
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-toggles-')));
  try {
    const children = [], events = [];
    let allow = true;
    const fork = () => { const c = new EventEmitter(); Object.assign(c, { sent: [], connected: true, signals: [], send(m) { c.sent.push(m); }, kill(sig) { c.signals.push(sig); if (sig === 'SIGTERM') setImmediate(() => c.emit('close', null, sig)); } }); children.push(c); return c; };
    const openRule = (p, h, o) => checkOpen(String(p).replace(home, '/Users/ken'), '/Users/ken', o);
    const mgr = createAgents({
      fork, ui: (m) => { if (m.kind === 'agents') events.push(m.e); }, root: path.join(home, 'Jarvis'), userName: 'Ken', runner: '/x/agentrun.mjs', home,
      safety: { checkRead, checkWrite, checkOpen: openRule, checkLink },
      config: { model: async () => ({ provider: 'anthropic', model: 'm1', route: 'api' }), creds: async () => ({}), allowActions: () => allow, image: () => null, claudeCode: async () => ({ loggedIn: true, executable: '/x/claude' }), userYes: () => true, open: async () => ({ ok: true }), reveal: async () => ({ ok: true }) },
    });
    const until = async (ok, what) => { for (const t0 = Date.now(); !ok();) { if (Date.now() - t0 > 5000) assert.fail(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 25)); } };
    // A Claude Code run, started with a yes on its row, and an ordinary agent beside it.
    const cc = await mgr.start({ type: 'claude_code', title: 'Fix the parser', brief: 'Fix the bug in the parser.' });
    assert.deepEqual(await mgr.answer(cc.id, true), { started: true });
    const maker = await mgr.start({ type: 'maker', title: 'Poem', brief: 'Write a poem.' });
    assert.equal(mgr.get(cc.id).state, 'working');
    const [ccChild, makerChild] = children;
    // The switch goes off.
    allow = false; mgr.setAllow(false);
    assert.deepEqual(makerChild.sent.at(-1), { t: 'allow', on: false }, 'an ordinary agent is told, and refuses its next edit or command itself');
    assert.deepEqual(makerChild.signals, [], 'so it is not stopped');
    assert.deepEqual(ccChild.signals, ['SIGTERM'], 'the Claude Code run is stopped: its own tools never ask the switch (before: it kept editing)');
    await until(() => mgr.get(cc.id).state === 'stopped', 'the run to stop');
    assert.match(mgr.get(cc.id).reason, /switched off/);
    assert.equal(mgr.get(maker.id).state, 'working');
    // Back on: nothing restarts by itself.
    allow = true; mgr.setAllow(true);
    assert.equal(mgr.get(cc.id).state, 'stopped');
    mgr.stopAll();
    console.log('toggle (Claude Code run stops) tests: passed');
  } finally { fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 }); }
}
console.log('toggles tests: passed');
