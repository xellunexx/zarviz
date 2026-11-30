// Background agents (agents.mjs), three gates that used to fail without a word:
// (1) An operator killed while it was acting in another app (a timeout, Stop, a crash) never sent "done acting", so
//     the overlay stayed click-through and every control on it was dead. The manager says it for the dead agent.
// (2) Stop on a Claude Code run that is still waiting for its Start did nothing (there is no process to stop yet), and
//     its row sat on "Stopping…" for good. Stop now ends it.
// (3) "Open folder" on a finished job: an agent the manager didn't know (yet), or an open that failed, returned
//     quietly, with nothing shown and nothing logged. Every press now gets an answer and a log line.
// Run: npm test
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgents } from '../agents.mjs';
import { checkLink, checkOpen, checkRead, checkWrite } from '../safety.mjs';

const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-agentgates-')));
const root = path.join(home, 'Jarvis');
const children = [], sent = [], logs = [], opened = [];
let openResult = () => ({ ok: true });
const fork = () => {
  const c = new EventEmitter();
  Object.assign(c, { sent: [], connected: true, signals: [], send(m) { c.sent.push(m); }, kill(sig) { c.signals.push(sig); if (sig === 'SIGTERM') setImmediate(() => c.emit('close', null, sig)); } });
  children.push(c);
  return c;
};
const config = {
  model: async () => ({ provider: 'anthropic', model: 'm1', route: 'api' }), creds: async () => ({ accessToken: 'k' }),
  allowActions: () => true, image: () => null, claudeCode: async () => ({ loggedIn: true, executable: '/x/claude' }),
  open: async (p) => { opened.push(p); return openResult(p); }, reveal: async () => ({ ok: true }),
};
// A temp folder is a system path to the open rule on some machines: the rule sees it under a plain home.
const openRule = (p, h, o) => checkOpen(String(p).replace(home, '/Users/ken'), '/Users/ken', o);
const mk = () => createAgents({
  fork, ui: (m) => sent.push(m), config, root, userName: 'Ken', runner: '/x/agentrun.mjs', home,
  safety: { checkRead, checkWrite, checkOpen: openRule, checkLink }, log: (ev, d) => logs.push([ev, d]),
});
const until = async (ok, what, ms = 5000) => { for (const t0 = Date.now(); !ok();) { if (Date.now() - t0 > ms) assert.fail(`timed out waiting for ${what}`); await new Promise((r) => setTimeout(r, 25)); } };
const agentEvents = (type) => sent.filter((m) => m.kind === 'agents' && m.e.type === type).map((m) => m.e);
const hands = () => sent.filter((m) => m.kind === 'hands').map((m) => m.on);

try {
  const mgr = mk();

  // ---- (1) an operator killed mid-action releases the screen ----
  const op = await mgr.start({ type: 'operator', title: 'Fill the form', brief: 'Fill in the form in the browser.' });
  const oc = children.at(-1);
  oc.emit('message', { t: 'ui', m: { kind: 'hands', on: true } });
  assert.deepEqual(hands(), [true], 'acting: the overlay is told to let clicks through');
  // It is killed while acting (here: Stop; a timeout or a crash ends the same way). Its own "done" never comes.
  assert.equal(mgr.stop(op.id), true);
  await until(() => agentEvents('gone').some((e) => e.agent.id === op.id), 'the operator to end');
  assert.deepEqual(hands(), [true, false], 'the manager says "done acting" for it (before: never, and every overlay control stayed dead)');
  // One that finished its action itself is not told twice.
  const op2 = await mgr.start({ type: 'operator', title: 'Second form', brief: 'Another one.' });
  const oc2 = children.at(-1);
  oc2.emit('message', { t: 'ui', m: { kind: 'hands', on: true } });
  oc2.emit('message', { t: 'ui', m: { kind: 'hands', on: false } });
  mgr.stop(op2.id);
  await until(() => agentEvents('gone').some((e) => e.agent.id === op2.id), 'the second operator to end');
  assert.deepEqual(hands(), [true, false, true, false], 'no extra "done" when it already said so');
  console.log('agent gates (hands released): passed');

  // ---- (2) Stop on a run that is waiting for its Start ----
  const forks = children.length;
  const cc = await mgr.start({ type: 'claude_code', title: 'Fix the bug', brief: 'Fix the bug in the parser.' });
  assert.equal(mgr.get(cc.id).state, 'waiting');
  assert.equal(children.length, forks, 'nothing is running yet: it waits for a yes');
  assert.equal(mgr.stop(cc.id), true, 'Stop takes it (before: false, and the row stuck on "Stopping…")');
  await until(() => agentEvents('gone').some((e) => e.agent.id === cc.id), 'the waiting run to go');
  assert.equal(mgr.get(cc.id).state, 'stopped');
  assert.equal(mgr.get(cc.id).reason, 'Stopped by you');
  assert.equal(children.length, forks, 'and still nothing was started');
  assert.equal(mgr.stop(cc.id), false, 'a second Stop has nothing left to stop');
  console.log('agent gates (stop while waiting to start): passed');

  // ---- (3) Open folder always answers ----
  const done = await mgr.start({ type: 'maker', title: 'Poem', brief: 'Write a poem.' });
  const dc = children.at(-1);
  fs.writeFileSync(path.join(done.dir, 'files', 'poem.md'), 'roses');
  dc.emit('message', { t: 'finish', result: { outcome: 'Wrote a poem.', report: null, place: null, needs_you: null, files: [{ path: path.join(done.dir, 'files', 'poem.md'), rel: 'files/poem.md', name: 'poem.md', what: 'the poem' }] } });
  dc.emit('message', { t: 'end', ok: true }); dc.emit('close', 0, null);
  await until(() => agentEvents('done').some((e) => e.agent.id === done.id), 'the maker to finish');

  // It opened.
  assert.equal(await mgr.openFolder(done.id), true);
  assert.ok(opened.at(-1).endsWith(`${path.sep}files`));
  assert.deepEqual({ ok: agentEvents('opened').at(-1).ok, id: agentEvents('opened').at(-1).agent.id }, { ok: true, id: done.id }, 'the box hears that it opened');
  assert.deepEqual(logs.at(-1), ['agent_open', { id: done.id, what: 'folder', ok: true, reason: null }], 'and the log has the press');

  // The open itself failed (Explorer wouldn't start, the folder is gone): said, with why.
  openResult = () => ({ ok: false, error: 'Unable to find application' });
  assert.equal(await mgr.openFolder(done.id), false);
  assert.equal(agentEvents('opened').at(-1).ok, false);
  assert.match(agentEvents('opened').at(-1).reason, /Unable to find application/);
  assert.deepEqual(logs.at(-1)[0], 'agent_open');
  assert.equal(logs.at(-1)[1].ok, false);
  openResult = () => ({ ok: true });

  // An agent the manager doesn't know (its box outlived it): said, not silence.
  const n = agentEvents('opened').length;
  assert.equal(await mgr.openFolder('zzzz'), false);
  assert.equal(agentEvents('opened').length, n + 1, 'an answer for a box whose agent is gone');
  assert.equal(agentEvents('opened').at(-1).ok, false);
  assert.equal(agentEvents('opened').at(-1).agent.id, 'zzzz');
  assert.match(agentEvents('opened').at(-1).reason, /no longer/);

  // Right after a restart, before the saved agents are read back in: the press waits for them instead of failing.
  const mgr2 = mk();
  assert.equal(await mgr2.openFolder(done.id), true, 'a press during start-up still opens (before: nothing happened)');

  // A file tile answers the same way.
  assert.ok(await mgr.openFile(done.id, 'files/poem.md'));
  assert.equal(agentEvents('opened').at(-1).ok, true);
  assert.equal(logs.at(-1)[1].what, 'file');
  assert.ok(!(await mgr.openFile(done.id, '../../outside.txt')), 'nothing outside its folder');
  assert.equal(agentEvents('opened').at(-1).ok, false);
  console.log('agent gates (open folder answers): passed');

  // ---- (4) an agent that was running when Jarvis stopped is on record, to resume or not ----
  const w = await mgr.start({ type: 'maker', title: 'Slides', brief: 'Make ten slides about tides.' });
  assert.deepEqual(mgr.interrupted(), [], 'nothing cut off while everything runs');
  // Jarvis is killed here: no stop, no close. The next launch reads the saved agents back.
  const mgr3 = mk();
  await mgr3.loaded;
  assert.deepEqual(mgr3.interrupted().map((a) => a.id), [w.id], 'the cut-off agent is listed (before: marked stopped and never mentioned again)');
  assert.equal(mgr3.get(w.id).state, 'stopped');
  assert.equal(mgr3.get(done.id).interrupted, undefined, 'one that had finished is not');
  // The operator says no: it stays stopped and is not asked about again.
  assert.equal(mgr3.forget(w.id), true);
  assert.deepEqual(mgr3.interrupted(), []);
  const mgr4 = mk(); await mgr4.loaded;
  assert.deepEqual(mgr4.interrupted(), [], 'a "no" is remembered across launches');
  // The operator says yes (from a launch where it is still on record): the same agent carries on in its own folder.
  mgr4.get(w.id).interrupted = true;
  const forksBefore = children.length;
  const again = await mgr4.resume(w.id);
  assert.equal(again.id, w.id, 'the same agent');
  assert.equal(again.state, 'working');
  assert.equal(children.length, forksBefore + 1, 'a process is started for it');
  assert.match(children.at(-1).sent[0].content, /Make ten slides about tides\./, 'with its own brief');
  assert.match(children.at(-1).sent[0].content, /cut off when Jarvis stopped/);
  assert.deepEqual(mgr4.interrupted(), [], 'resumed: nothing left to ask about');
  await assert.rejects(mgr4.resume(done.id), /wasn't cut off/);
  // A clean close stops what is running and says why; those are asked about at the next launch too.
  mgr4.stopAll();
  await until(() => mgr4.get(w.id).state === 'stopped', 'the close to stop it');
  assert.equal(mgr4.get(w.id).reason, 'Jarvis closed');
  assert.deepEqual(mgr4.interrupted().map((a) => a.id), [w.id], 'closed mid-job: on record as cut off');
  mgr.stopAll(); mgr2.stopAll(); mgr3.stopAll();
  // Records written by a version from before this existed say only "stopped, Jarvis closed": a recent one is still
  // offered (the restart that brings this in must not lose what it stopped); an old one, or one already decided, is not.
  {
    const legacy = (name, id, over) => { const d = path.join(root, 'Agents', name); fs.mkdirSync(path.join(d, 'files'), { recursive: true }); fs.writeFileSync(path.join(d, '.agent.json'), JSON.stringify({ id, type: 'maker', title: name, brief: 'x', folder: name, runs: 1, state: 'stopped', reason: 'Jarvis closed', started: Date.now() - 2 * 3600_000, ...over })); };
    legacy('2026-11-30 Recent one', 'lrec', { ended: Date.now() - 3600_000 });
    legacy('2026-11-27 Old one', 'lold', { ended: Date.now() - 3 * 24 * 3600_000 });
    legacy('2026-11-30 Decided one', 'ldec', { ended: Date.now() - 3600_000, interrupted: false });
    legacy('2026-11-30 Stopped by them', 'lusr', { ended: Date.now() - 3600_000, reason: 'Stopped by you' });
    const mgr5 = mk(); await mgr5.loaded;
    const ids = mgr5.interrupted().map((a) => a.id);
    assert.ok(ids.includes('lrec'), 'closed an hour ago by an older version: offered');
    assert.ok(!ids.includes('lold'), 'closed days ago: not brought back');
    assert.ok(!ids.includes('ldec'), 'already decided: not asked again');
    assert.ok(!ids.includes('lusr'), 'stopped by the operator: never offered');
    mgr5.stopAll();
  }
  console.log('agent gates (cut-off agents on record): passed');
} finally {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
