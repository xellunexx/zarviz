// The agents manager tells the lane registry when an agent starts and when it ends (agents.mjs hooks, lanes.mjs).
// Before this the ledger could only learn of an agent at its next look, up to 15 minutes later, and a start or an
// end between two looks left no record of when it happened.
//   - Every way an agent begins is told (started, or prepared and waiting for its Start), and every way one ends
//     (done, failed, stopped while working, stopped before it started, refused at its start question).
//   - A hook that throws never reaches the request: the agent starts, runs and ends exactly as before.
//   - With no hooks given the manager is what it always was.
//   - With the real registry behind the hooks, a start is a lane on record and an end is told once.
//   - Who stopped an agent is on its record, so the registry can tell the operator's own stop from every other.
// The manager with a stand-in fork (no process is started), the real ledger and the real registry.
// Run: npm test
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createAgents } from '../agents.mjs';
import { createLanes } from '../lanes.mjs';
import { createLedger } from '../ledger.mjs';
import { checkLink, checkOpen, checkRead, checkWrite } from '../safety.mjs';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-agenthooks-')));
const home = path.join(tmp, 'home'), root = path.join(home, 'Jarvis'), project = path.join(tmp, 'lab', 'app');
fs.mkdirSync(project, { recursive: true });
let T = new Date(2026, 11, 1, 17, 0).getTime();
const children = [];
const fork = () => {
  const c = new EventEmitter();
  Object.assign(c, { sent: [], connected: true, send(m) { c.sent.push(m); }, kill(sig) { if (sig === 'SIGTERM') setImmediate(() => c.emit('close', null, sig)); } });
  children.push(c);
  return c;
};
const config = {
  model: async () => ({ provider: 'anthropic', model: 'm1', route: 'api' }), creds: async () => ({}), allowActions: () => true, skipAllow: () => false,
  image: () => null, open: async () => {}, reveal: async () => {}, readOnly: () => [],
  claudeCode: async () => ({ executable: 'claude', loggedIn: true, version: '2.1.330' }), userYes: () => true, userWords: () => '',
};
const until = async (ok, ms = 5000) => { for (const t0 = Date.now(); !ok() && Date.now() - t0 < ms;) await new Promise((r) => setTimeout(r, 25)); assert.ok(ok(), 'it happened in time'); };
const mk = (hooks, where = root, log = () => {}) => createAgents({ fork, ui: () => {}, config, root: where, userName: 'Ken', runner: '/x/agentrun.mjs', safety: { checkRead, checkWrite, checkOpen, checkLink }, home, now: () => T, log, ...(hooks === undefined ? {} : { hooks }) });
const finishOk = (c) => { c.emit('message', { t: 'finish', result: { outcome: 'Made it', report: null, needs_you: null, files: [], place: null } }); c.emit('message', { t: 'end', ok: true }); c.emit('close', 0, null); };

try {
  // ---------- every start and every end is told ----------
  {
    const calls = [];
    const mgr = mk({ started: (a) => calls.push(['started', a.id, a.state]), finished: (a) => calls.push(['finished', a.id, a.state]) });
    // Started, then done.
    const a = await mgr.start({ type: 'maker', title: 'Build the page', brief: 'Make a page.' });
    assert.deepEqual(calls, [['started', a.id, 'working']]);
    finishOk(children.at(-1));
    await until(() => calls.length === 2);
    assert.deepEqual(calls[1], ['finished', a.id, 'done']);
    // Started, then it crashes.
    const b = await mgr.start({ type: 'researcher', title: 'Find it', brief: 'Find it.' });
    children.at(-1).emit('close', 1, null);
    await until(() => calls.length === 4);
    assert.deepEqual(calls.slice(2), [['started', b.id, 'working'], ['finished', b.id, 'failed']]);
    // Started, then stopped by the operator.
    const c = await mgr.start({ type: 'maker', title: 'Tidy up', brief: 'Tidy.' });
    assert.ok(mgr.stop(c.id));
    await until(() => calls.length === 6);
    assert.deepEqual(calls.slice(4), [['started', c.id, 'working'], ['finished', c.id, 'stopped']]);
    // A Claude Code run: prepared and waiting for its Start (told as it is), then started on the yes.
    const d = await mgr.start({ type: 'claude_code', title: 'Fix the build', brief: 'Fix the build.', folder: project });
    assert.deepEqual(calls.at(-1), ['started', d.id, 'waiting']);
    assert.deepEqual(await mgr.answer(d.id, true, { via: 'row' }), { started: true });
    assert.deepEqual(calls.slice(-2), [['started', d.id, 'waiting'], ['started', d.id, 'working']]);
    finishOk(children.at(-1));
    await until(() => calls.at(-1)[0] === 'finished');
    assert.deepEqual(calls.at(-1), ['finished', d.id, 'done']);
    // Prepared, then refused at its start question; and prepared, then stopped before it ever started.
    const e = await mgr.start({ type: 'claude_code', title: 'Second run', brief: 'Do it.', folder: project });
    assert.deepEqual(await mgr.answer(e.id, false, { via: 'row' }), { started: false });
    assert.deepEqual(calls.at(-1), ['finished', e.id, 'stopped']);
    const f = await mgr.start({ type: 'claude_code', title: 'Third run', brief: 'Do it.', folder: project });
    const n = calls.length;
    assert.ok(mgr.stop(f.id));
    await until(() => calls.length === n + 1);
    assert.deepEqual(calls.at(-1), ['finished', f.id, 'stopped']);
    mgr.stopAll();
    console.log('agent hooks: every start and end passed');
  }

  // ---------- a hook that throws never reaches the request ----------
  {
    const logged = [];
    const boom = () => { throw new Error('the ledger fell over'); };
    const mgr = mk({ started: boom, finished: boom }, path.join(home, 'Jarvis2'), (kind, data) => logged.push([kind, data]));
    const a = await mgr.start({ type: 'maker', title: 'Build the page', brief: 'Make a page.' });
    assert.equal(a.state, 'working', 'it started all the same');
    finishOk(children.at(-1));
    // (Its end is on record in its folder first, then reported, then the hook is told: wait for the last of those.)
    await until(() => logged.filter(([kind, data]) => kind === 'ledger_error' && /fell over/.test(data.error)).length === 2);
    assert.equal(mgr.get(a.id).state, 'done', 'and it ended as it would have');
    assert.deepEqual(mgr.news().map((x) => [x.id, x.kind]), [[a.id, 'done']], 'its end is news as it always was');
    assert.deepEqual(logged.filter(([kind]) => kind === 'ledger_error').map(([, data]) => data.what), ['agent started', 'agent finished'], 'each failure is logged, with which hook it was');
    // No hooks at all: the manager as it always was.
    const plain = mk(undefined, path.join(home, 'Jarvis3'));
    const b = await plain.start({ type: 'maker', title: 'Another page', brief: 'Make a page.' });
    finishOk(children.at(-1));
    await until(() => plain.get(b.id).state === 'done');
    mgr.stopAll(); plain.stopAll();
    console.log('agent hooks: a failing hook passed');
  }

  // ---------- with the real registry behind them ----------
  {
    const where = path.join(tmp, 'ledger');
    const ledger = createLedger({ dir: where, now: () => T });
    let lanes = null;
    const mgr = mk({ started: (a) => lanes?.laneStarted(a), finished: (a) => lanes?.laneFinished(a) }, path.join(home, 'Jarvis4'));
    lanes = createLanes({ ledger, agentsManager: mgr, now: () => T, probes: { agentops: async () => ({ ok: true, views: [] }), sessions: async () => ({ ok: true, views: [] }) } });
    const a = await mgr.start({ type: 'maker', title: 'Build the page', brief: 'Make a page with the key sk-live-0123456789abcdef.' });
    const id = `jarvis-agent:${a.id}`;
    assert.deepEqual(ledger.lanes().map((l) => [l.id, l.state, l.title, l.engine, l.model]), [[id, 'running', 'Build the page', 'maker', 'm1']], 'on record the moment it starts');
    T += 60_000;
    finishOk(children.at(-1));
    await until(() => ledger.lanes()[0].ended != null);
    assert.deepEqual([ledger.lanes()[0].state, ledger.lanes()[0].ended.evidence, ledger.lanes()[0].ended.at], ['finished', 'agent=done', T]);
    assert.deepEqual(ledger.notifications().map((n) => [n.lane, n.kind, n.deliveredAt]), [[id, 'finished', null]], 'queued once');
    // The news desk as sidekick.mjs wires it: the agents' own news tells it, and the ledger's mark follows.
    const news = () => { const own = mgr.news(); return [...own, ...lanes.notifyPending({ covered: own })]; };
    assert.deepEqual(news().map((n) => n.id), [a.id], 'told by one voice, not two');
    mgr.markTold([a.id]); lanes.delivered([a.id]);
    assert.ok(ledger.notifications()[0].deliveredAt != null);
    assert.deepEqual(news(), []);
    // After a restart (a new manager and a new registry over the same folders): nothing is told again.
    const mgr2 = mk({}, path.join(home, 'Jarvis4'));
    await mgr2.loaded;
    const lanes2 = createLanes({ ledger: createLedger({ dir: where, now: () => T }), agentsManager: mgr2, now: () => T, probes: { agentops: async () => ({ ok: true, views: [] }), sessions: async () => ({ ok: true, views: [] }) } });
    const r = await lanes2.reconcile();
    assert.deepEqual([r.ended, r.queued, lanes2.notifyPending({ covered: mgr2.news() })], [0, 0, []]);
    const text = fs.readdirSync(where).filter((f) => f.endsWith('.jsonl')).map((f) => fs.readFileSync(path.join(where, f), 'utf8')).join('');
    assert.ok(!/sk-live|Make a page|Made it/.test(text), "nothing of the brief or the agent's report is in the journal");
    mgr.stopAll(); mgr2.stopAll();
    console.log('agent hooks: the real registry passed');
  }

  // ---------- who stopped it ----------
  // Regression (1 Dec, independent review): a stop was never news, whoever made it. The operator's own stop (they
  // pressed Stop, said no to a start, or asked for it in their own words) is told apart from every other here, where
  // the stop happens, as a code on the agent's record. Nothing downstream reads the reason's wording.
  {
    let words = '';
    const where = path.join(tmp, 'ledger-stops'), rootStops = path.join(home, 'Jarvis6');
    const ledger = createLedger({ dir: where, now: () => T });
    let lanes = null;
    const mgr = createAgents({ fork, ui: () => {}, config: { ...config, userWords: () => words }, root: rootStops, userName: 'Ken', runner: '/x/agentrun.mjs', safety: { checkRead, checkWrite, checkOpen, checkLink }, home, now: () => T, hooks: { started: (a) => lanes?.laneStarted(a), finished: (a) => lanes?.laneFinished(a) } });
    lanes = createLanes({ ledger, agentsManager: mgr, now: () => T, probes: { agentops: async () => ({ ok: true, views: [] }), sessions: async () => ({ ok: true, views: [] }) } });
    const stopTool = mgr.tools.find((t) => t.name === 'stop_agent');
    const ended = (a) => ledger.lanes().find((l) => l.id === `jarvis-agent:${a.id}`)?.ended ?? null;
    const go = (title) => mgr.start({ type: 'maker', title, brief: 'Do it.' });
    // The operator presses Stop on its row.
    const a = await go('Pressed');
    assert.ok(mgr.stop(a.id));
    await until(() => ended(a));
    // The operator asks for it in their own words, and the assistant stops it for them.
    const b = await go('Asked for');
    words = 'stop the page agent';
    await stopTool.execute({ id: b.id });
    await until(() => ended(b));
    // The assistant stops one in a turn that is not the operator's (news, a system line): nobody asked.
    const c = await go('Not asked for');
    words = '';
    await stopTool.execute({ id: c.id });
    await until(() => ended(c));
    // A Claude Code run: no to its start question; stopped before its Start; stopped by the file-edits switch.
    const d = await mgr.start({ type: 'claude_code', title: 'Said no', brief: 'Do it.', folder: project });
    await mgr.answer(d.id, false, { via: 'row' });
    const e = await mgr.start({ type: 'claude_code', title: 'Before start', brief: 'Do it.', folder: project });
    assert.ok(mgr.stop(e.id));
    await until(() => ended(e));
    const f = await mgr.start({ type: 'claude_code', title: 'Switched off', brief: 'Do it.', folder: project });
    await mgr.answer(f.id, true, { via: 'row' });
    mgr.setAllow(false);
    await until(() => ended(f));
    // Jarvis closes under one that is working.
    const g = await go('Cut off');
    mgr.stopAll();
    await until(() => ended(g));
    assert.deepEqual([a, b, c, d, e, f, g].map((x) => [mgr.get(x.id).state, mgr.get(x.id).stoppedBy]), [['stopped', 'operator'], ['stopped', 'operator'], ['stopped', 'assistant'], ['stopped', 'declined'], ['stopped', 'operator'], ['stopped', 'setting'], ['stopped', 'jarvis-closed']]);
    assert.deepEqual([a, b, c, d, e, f, g].map((x) => ended(x).evidence), ['operator-stop', 'operator-stop', 'assistant-stop', 'operator-declined', 'operator-stop', 'edits-switched-off', 'jarvis-closed']);
    assert.deepEqual(ledger.notifications().map((n) => [n.lane, n.kind]), [c, f, g].map((x) => [`jarvis-agent:${x.id}`, 'stopped']), "told: the three nobody pressed. Not told: the operator's own four");
    // It is kept in the agent's own folder too, so it is still known after a restart.
    const again = createAgents({ fork, ui: () => {}, config, root: rootStops, userName: 'Ken', runner: '/x/agentrun.mjs', safety: { checkRead, checkWrite, checkOpen, checkLink }, home, now: () => T });
    await again.loaded;
    assert.deepEqual([again.get(a.id).stoppedBy, again.get(c.id).stoppedBy, again.get(g.id).stoppedBy], ['operator', 'assistant', 'jarvis-closed']);
    again.stopAll();
    console.log('agent hooks: who stopped it passed');
  }

  // ---------- an agent older than the manager keeps ----------
  // Regression (1 Dec, independent review): the manager lists the last 30 days of agents, and the registry asked
  // only the manager. An agent that ended 31 days ago still has its folder, and was never put on record.
  {
    const rootOld = path.join(home, 'Jarvis5'), agentsDir = path.join(rootOld, 'Agents'), DAY = 24 * 3600_000;
    const put = (name, a) => { fs.mkdirSync(path.join(agentsDir, name), { recursive: true }); fs.writeFileSync(path.join(agentsDir, name, '.agent.json'), JSON.stringify(a)); };
    const saved = (id, ended) => ({ id, type: 'maker', title: `Agent ${id}`, brief: 'a private brief', folder: 'x', runs: 1, state: 'done', started: ended - 60_000, ended, told: true, seen: true, model: { provider: 'p', model: 'm0', route: 'api' }, result: { outcome: 'a private outcome', files: [] } });
    put('2026-10-31 Old', saved('aold', T - 31 * DAY));
    put('2026-11-02 Kept', saved('akep', T - 29 * DAY));
    const mgr = mk({}, rootOld);
    await mgr.loaded;
    assert.deepEqual(mgr.list().map((a) => a.id), ['akep'], 'the manager keeps 30 days: the 31-day-old agent is not in its list');
    const where = path.join(tmp, 'ledger-old');
    const ledger = createLedger({ dir: where, now: () => T });
    const lanes = createLanes({ ledger, agentsManager: mgr, agentsDir, now: () => T, probes: { agentops: async () => ({ ok: true, views: [] }), sessions: async () => ({ ok: true, views: [] }) } });
    const r = await lanes.reconcile();
    assert.deepEqual(ledger.lanes().map((l) => [l.id, l.adopted, l.state, l.ended.at]).sort(), [['jarvis-agent:akep', true, 'finished', T - 29 * DAY], ['jarvis-agent:aold', true, 'finished', T - 31 * DAY]], 'both are on record: the folder is the evidence, not the list');
    assert.deepEqual([r.adopted, r.queued, lanes.notifyPending({ covered: mgr.news() })], [2, 0, []], 'adopted as history, and not announced');
    const text = fs.readdirSync(where).filter((f) => f.endsWith('.jsonl')).map((f) => fs.readFileSync(path.join(where, f), 'utf8')).join('');
    assert.ok(!/private/.test(text), 'what it was asked and what it said are not in the journal');
    mgr.stopAll();
    console.log('agent hooks: an agent older than the manager keeps passed');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
