// The lane registry over the ledger (lanes.mjs): every agent, run and session that works somewhere goes on record
// when it starts, is looked at again by code (no model call), and is told about exactly once when it ends.
// Before this a finished agent was told from a flag in its own folder, an AgentOps run from a list kept in memory
// (so one that finished while Jarvis was closed was never told), and a Claude Code session was not on record at all.
//   A. The agents' own start and finish reach the record when they happen, and nothing an agent was asked, said
//      or made is ever written: only its title, its state and a coded label for the evidence.
//   B. History found on disk is adopted without being announced; what ends on the ledger's watch is announced once.
//   C. A lane that is no longer found ends only when its process is gone; a probe that fails ends nothing.
//   D. The real probes, on real folders: an AgentOps runs folder and Claude Code session files.
//   E. The visible to-do's steps are items; lanes are wired to a step (at most four); an agent's done is "verifying".
//   F. The view and the live line.  G. Switched off or broken: nothing written, nothing thrown.
//   H. A stop nobody pressed is news, told once; the operator's own stop is not.
// Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { newsDesk, newsText } from '../agents.mjs';
import { createLedger, notifyKey } from '../ledger.mjs';
import { agentView, createLanes } from '../lanes.mjs';

const T = 1_796_000_000_000, MIN = 60_000, DAY = 24 * 60 * MIN;
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-lanes-')));
const slash = (p) => p.split(path.sep).join('/');
const journalOf = (where) => { try { return fs.readdirSync(where).filter((f) => f.endsWith('.jsonl')).flatMap((f) => fs.readFileSync(path.join(where, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))); } catch { return []; } };
const textOf = (where) => { try { return fs.readdirSync(where).filter((f) => f.endsWith('.jsonl')).map((f) => fs.readFileSync(path.join(where, f), 'utf8')).join(''); } catch { return ''; } };
const none = async () => ({ ok: true, views: [] });
const view = (id, over = {}) => ({ id, kind: id.slice(0, id.indexOf(':')), title: 'Fix the tests', launchedBy: 'agentops', dir: slash(tmp), process: null, engine: 'agy', model: null, parent: null, source: 'agentops', cls: 'measured', state: 'running', detail: { alive: true }, ...over });

try {
  // ---------- A. the agents' own start and finish ----------
  {
    const where = path.join(tmp, 'a');
    let now = T;
    const logged = [], list = [];
    const ledger = createLedger({ dir: where, now: () => now });
    const manager = { list: () => list, get: (id) => list.find((a) => a.id === id) ?? null };
    const make = () => createLanes({ ledger, agentsManager: manager, now: () => now, log: (kind, data) => logged.push([kind, data]), probes: { agentops: none, sessions: none } });
    const lanes = make();
    const dir = slash(path.join(tmp, 'Agents', 'build-the-page'));
    const a = {
      id: 'acvt', type: 'maker', title: 'Build the page', dir, folder: 'build-the-page', runs: 1, state: 'working', started: T, told: true,
      model: { provider: 'someone', model: 'some-model', route: 'api' }, step: 'Reading notes-private.txt',
      brief: 'Use the key sk-live-1234567890abcdef and run deploy.cmd --force', request: 'my own private words',
    };
    list.push(a);
    lanes.laneStarted(a);
    let j = journalOf(where);
    assert.deepEqual(j.map((e) => [e.type, e.actor.kind, e.ev.class, e.ev.source]), [['lane.registered', 'jarvis', 'measured', 'jarvis-agents'], ['lane.observed', 'jarvis', 'measured', 'jarvis-agents']]);
    assert.deepEqual(j[0].data, { lane: 'jarvis-agent:acvt', kind: 'jarvis-agent', title: 'Build the page', launchedBy: 'jarvis', where: { dir, project: null }, process: null, item: null, parent: null, engine: 'maker', model: 'some-model' });
    assert.deepEqual(j[1].data, { lane: 'jarvis-agent:acvt', state: 'running', detail: { alive: true } });
    // Started twice (the hook, then the next scan): one lane, and the scan only confirms what the hook wrote.
    now += MIN;
    await lanes.reconcile();
    j = journalOf(where);
    assert.deepEqual([j.length, j[2].data], [3, { lane: 'jarvis-agent:acvt', same: true }]);

    // It asks something: waiting for input. The question itself is not kept.
    Object.assign(a, { state: 'waiting', ask: { id: 'q1', question: 'May I delete old-drafts-private?' } });
    now += MIN;
    await lanes.reconcile();
    assert.deepEqual(journalOf(where).at(-1).data, { lane: 'jarvis-agent:acvt', state: 'waiting-input', detail: { alive: true, why: 'ask' } });

    // It finishes: an end, and one notification queued. Its own "done" is a claim, so the end is unverified.
    Object.assign(a, { state: 'done', ask: null, ended: now + MIN, told: false, result: { outcome: 'Made the landing page', report: 'A long private report', needs_you: null, files: [{ name: 'index-private.html', rel: 'files/index-private.html' }] } });
    now += MIN;
    lanes.laneFinished(a);
    j = journalOf(where);
    const ended = j.at(-2), queued = j.at(-1);
    assert.deepEqual([ended.type, ended.data, ended.ev.class], ['lane.ended', { lane: 'jarvis-agent:acvt', state: 'finished', evidence: 'agent=done' }, 'unverified']);
    assert.equal(queued.type, 'notify.queued');
    assert.deepEqual([queued.data.kind, queued.data.lane, queued.data.subject, queued.data.key], ['finished', 'jarvis-agent:acvt', 'Build the page', notifyKey('jarvis-agent:acvt', 'finished', queued.data.fingerprint)]);
    // Seen again (the next scan, and a restart): nothing more is written, so nothing is queued twice.
    let size = j.length;
    now += 15 * MIN;
    await lanes.reconcile();
    await make().reconcile();
    assert.equal(journalOf(where).length, size, 'a finished lane that is seen again adds nothing');
    assert.equal(ledger.notifications().length, 1);

    // What an agent was asked, said, made or is doing never reaches the file.
    const text = textOf(where);
    for (const secret of ['sk-live', 'deploy.cmd', 'private', 'Made the landing page', 'May I delete', 'Reading notes']) assert.ok(!text.includes(secret), `"${secret}" is not in the journal`);

    // ---- told exactly once ----
    // The agents' own news tells a finished agent (it is not told yet), so the ledger does not tell it a second time.
    assert.deepEqual(lanes.notifyPending({ covered: [{ id: 'acvt' }] }), [], 'covered by the news that is already going out');
    lanes.delivered(['acvt']);
    assert.ok(ledger.notifications()[0].deliveredAt != null, 'and marked delivered when that news is told');
    assert.deepEqual(lanes.notifyPending(), []);
    size = journalOf(where).length;
    lanes.delivered(['acvt']);
    assert.equal(journalOf(where).length, size, 'marked once');

    // A continued run is a new lane that names the one before it, so the first one's end stays final.
    Object.assign(a, { state: 'working', runs: 2, result: null, ended: null, told: true });
    now += MIN;
    lanes.laneStarted(a);
    let l2 = ledger.lanes().find((l) => l.id === 'jarvis-agent:acvt.2');
    assert.deepEqual([l2.parent, l2.state, ledger.lanes().find((l) => l.id === 'jarvis-agent:acvt').state], ['jarvis-agent:acvt', 'running', 'finished']);
    // It fails on a burst rate limit: failed and retryable, never the final "quota-limited" (a limit that passes by
    // itself is not quota running out, 3 Dec), and the provider's own words are not kept.
    Object.assign(a, { state: 'failed', ended: now, told: false, reason: 'Error 429: rate limit exceeded for key sk-live-1234567890abcdef' });
    now += MIN;
    lanes.laneFinished(a);
    l2 = ledger.lanes().find((l) => l.id === 'jarvis-agent:acvt.2');
    assert.deepEqual([l2.state, l2.ended.evidence, l2.ended.class], ['failed', 'burst-rate-limit:retryable:reset=unmeasured', 'measured']);
    assert.ok(!textOf(where).includes('sk-live'));
    // Nothing covers it this time (say the agents' news is gone): the ledger's own item is what gets told, once.
    let pending = lanes.notifyPending();
    assert.deepEqual(pending.map((n) => [n.kind, n.title, n.id]), [['failed', 'Build the page', notifyKey('jarvis-agent:acvt.2', 'failed', l2 && ledger.notifications().at(-1).fingerprint)]]);
    assert.match(pending[0].evidence, /Ended as failed \(evidence burst-rate-limit:retryable:reset=unmeasured, measured\)/);
    lanes.delivered([pending[0].id]);
    assert.deepEqual(lanes.notifyPending(), []);
    // Its next run stops on a billing limit: that is a hard quota, and quota-limited.
    Object.assign(a, { state: 'working', runs: 3, result: null, ended: null, told: true, reason: null });
    now += MIN;
    lanes.laneStarted(a);
    Object.assign(a, { state: 'failed', ended: now, told: false, reason: 'Error: You exceeded your current quota, please check your plan and billing details (insufficient_quota)' });
    now += MIN;
    lanes.laneFinished(a);
    const l3 = ledger.lanes().find((l) => l.id === 'jarvis-agent:acvt.3');
    assert.deepEqual([l3.state, l3.ended.evidence], ['quota-limited', 'quota=hard']);
    lanes.delivered(lanes.notifyPending().map((n) => n.id));
    // The rollback switch reads it as before (every limit is quota-limited).
    assert.deepEqual(agentView({ ...a, reason: 'Error 429: rate limit exceeded' }, 'failed', { conditions: false }).end.state, 'quota-limited');
    // An agent the manager already told about (its own flag says so): the ledger's mark follows, nothing is said again.
    const b = { id: 'abcd', type: 'researcher', title: 'Find the numbers', dir, runs: 1, state: 'failed', started: now, ended: now, told: true, reason: 'It crashed (1)', model: { model: 'm' } };
    list.push(b);
    lanes.laneFinished(b);
    assert.deepEqual(ledger.lanes().find((l) => l.id === 'jarvis-agent:abcd').ended.evidence, 'agent=failed');
    assert.deepEqual(lanes.notifyPending(), [], 'already told by the manager');
    assert.ok(ledger.notifications().at(-1).deliveredAt != null);

    // Stopped by the operator, and a run that waits for its Start: on record, and neither is news.
    const c = { id: 'astp', type: 'maker', title: 'Tidy up', dir, runs: 1, state: 'stopped', started: now, ended: now, told: true, reason: 'Stopped by you', stoppedBy: 'operator', model: { model: 'm' } };
    const d = { id: 'acc1', type: 'claude_code', title: 'Refactor it', dir, project: slash(tmp), runs: 1, state: 'waiting', started: now, told: false, ask: { id: 'start', start: true, question: 'Start Claude Code on ...?' }, model: { model: 'default' } };
    list.push(c, d);
    const before = ledger.notifications().length;
    lanes.laneFinished(c);
    lanes.laneStarted(d);
    assert.deepEqual(ledger.lanes().filter((l) => ['jarvis-agent:astp', 'jarvis-agent:acc1'].includes(l.id)).map((l) => [l.state, l.ended?.evidence ?? null, l.where.dir]), [['stopped', 'operator-stop', dir], ['planned', null, slash(tmp)]]);
    assert.equal(ledger.notifications().length, before, "the operator's own stop is not news");
    assert.equal(logged.filter(([kind]) => kind === 'ledger_error').length, 0);
    console.log('lanes: agents passed');
  }

  // ---------- B. history is adopted, what ends on the ledger's watch is told ----------
  {
    const where = path.join(tmp, 'b');
    let now = T;
    const seen = { agentops: [], sessions: [] };
    const ledger = createLedger({ dir: where, now: () => now });
    const lanes = createLanes({ ledger, now: () => now, probes: { agents: none, agentops: async () => ({ ok: true, views: seen.agentops }), sessions: async () => ({ ok: true, views: seen.sessions }) }, isPidAlive: () => true });
    const done = (cls = 'measured', at = T - DAY) => ({ state: undefined, detail: undefined, end: { state: 'finished', evidence: 'marker=done', cls }, endedAt: at });
    seen.agentops = [view('agentops:old-1', done()), view('agentops:old-2', { end: { state: 'stopped', evidence: 'status=stopped', cls: 'unverified' }, endedAt: T - 2 * DAY }), view('agentops:live-1')];
    seen.sessions = [view('claude-code:aaaa1111', { launchedBy: 'unknown', engine: 'claude-code', source: 'claude-sessions', state: 'idle', detail: { alive: true, identity: 'unverified' } })];
    let r = await lanes.reconcile();
    const j = journalOf(where);
    assert.deepEqual(j.map((e) => `${e.type} ${e.data.lane} ${e.ev.class}`), [
      'lane.adopted agentops:old-1 unverified', 'lane.ended agentops:old-1 measured',
      'lane.adopted agentops:old-2 unverified', 'lane.ended agentops:old-2 unverified',
      'lane.registered agentops:live-1 measured', 'lane.observed agentops:live-1 measured',
      'lane.registered claude-code:aaaa1111 measured', 'lane.observed claude-code:aaaa1111 measured',
    ]);
    assert.deepEqual([j[0].actor.kind, j[0].data.adoptedFrom, r.adopted, r.queued], ['migration', 'agentops', 2, 0]);
    assert.deepEqual(ledger.notifications(), [], 'history is on record and is not announced');

    // The live run finishes: an end and one notification.
    now += 15 * MIN;
    seen.agentops[2] = view('agentops:live-1', done('measured', now - MIN));
    r = await lanes.reconcile();
    assert.deepEqual([r.ended, r.queued, ledger.notifications().map((n) => [n.lane, n.kind, n.deliveredAt])], [1, 1, [['agentops:live-1', 'finished', null]]]);
    // A run that started and finished while nobody looked (first seen already ended, after the ledger began): told.
    now += 15 * MIN;
    seen.agentops.push(view('agentops:quick-1', { title: 'Quick one', ...done('unverified', now - 5 * MIN) }));
    // And one from before the ledger began that an earlier scan had not reached: history, not told.
    seen.agentops.push(view('agentops:old-3', done('measured', T - 3 * DAY)));
    r = await lanes.reconcile();
    assert.deepEqual([r.registered, r.adopted, r.ended, r.queued], [1, 1, 2, 1]);
    assert.deepEqual(ledger.notifications().map((n) => n.lane), ['agentops:live-1', 'agentops:quick-1']);
    // The ledger's own news items, as the news desk takes them; a run the monitor is already telling is left to it.
    let pending = lanes.notifyPending({ covered: [{ id: 'evt-1', agentId: 'live-1', source: 'external' }] });
    assert.deepEqual(pending.map((n) => [n.kind, n.title, n.old]), [['done', 'Quick one', false]]);
    assert.match(pending[0].outcome, /finished.*marker=done.*unverified/i, 'it says how well the outcome is known');
    lanes.delivered(['evt-1', pending[0].id]);
    assert.ok(ledger.notifications().every((n) => n.deliveredAt != null), 'both marked: the one told by the monitor, and its own');
    assert.deepEqual(lanes.notifyPending(), []);
    console.log('lanes: adoption passed');
  }

  // ---------- B2. every agent that ever worked: its folder is the evidence ----------
  // Regression (1 Dec, independent review): the registry learned of Jarvis's own agents only from the agents manager,
  // which keeps the last 30 days. An agent that ended 31 days ago still has its folder on disk, and was never adopted.
  {
    const where = path.join(tmp, 'b2'), agentsDir = path.join(tmp, 'b2-Jarvis', 'Agents');
    let now = T;
    const at = (name) => path.join(agentsDir, name, '.agent.json');
    const folder = (name, a, written = T - 100 * DAY) => { fs.mkdirSync(path.join(agentsDir, name), { recursive: true }); fs.writeFileSync(at(name), JSON.stringify(a)); fs.utimesSync(at(name), new Date(written), new Date(written)); };
    const saved = (id, over = {}) => ({
      id, type: 'maker', title: `Agent ${id}`, brief: 'the private brief with sk-live-0123456789abcdef', request: 'my private words', folder: 'x', dir: 'C:/somewhere/else', runs: 1,
      state: 'done', started: T - 40 * DAY, ended: T - 31 * DAY, told: true, model: { provider: 'p', model: 'old-model', route: 'api' }, result: { outcome: 'A private outcome', files: [{ name: 'private.txt' }] }, ...over,
    });
    folder('2026-10-29 Old page', saved('aold'));                                                                    // 31 days ago: one day past what the manager keeps
    folder('2026-09-01 Older notes', saved('aol2', { type: 'researcher', state: 'failed', reason: 'It crashed (1)', ended: T - 90 * DAY, runs: 3 }));
    folder('2026-11-27 Recent', saved('anew', { started: T - 2 * DAY - MIN, ended: T - 2 * DAY }));                   // the manager has this one
    folder('2026-08-01 Cut off', saved('acut', { state: 'working', ended: undefined }), T - 120 * DAY);              // its file still says working, and nothing runs it
    folder('2026-07-01 No end', saved('anoe', { state: 'stopped', reason: 'Stopped by you', ended: undefined }), T - 150 * DAY); // from before "ended" was kept
    folder('2026-06-01 Odd', saved('aodd', { type: 'a type this version does not know', ended: T - 180 * DAY }));
    folder('not an agent', { hello: 'there' });
    fs.mkdirSync(path.join(agentsDir, 'empty folder'), { recursive: true });
    fs.writeFileSync(path.join(agentsDir, 'index.md'), '# Jarvis agents\n');
    const recent = { ...saved('anew', { started: T - 2 * DAY - MIN, ended: T - 2 * DAY }), dir: slash(path.join(agentsDir, '2026-11-27 Recent')) };
    const manager = { loaded: Promise.resolve(), list: () => [recent], get: (id) => (id === 'anew' ? recent : null) };
    const ledger = createLedger({ dir: where, now: () => now });
    const logged = [];
    const make = () => createLanes({ ledger, agentsManager: manager, agentsDir, now: () => now, log: (kind, data) => logged.push([kind, data]), probes: { agentops: none, sessions: none } });
    let r = await make().reconcile();
    assert.equal(r.failed, 0, JSON.stringify(logged));
    const by = () => Object.fromEntries(ledger.lanes().map((l) => [l.id, l]));
    assert.deepEqual(Object.keys(by()).sort(), ['jarvis-agent:acut', 'jarvis-agent:anew', 'jarvis-agent:anoe', 'jarvis-agent:aodd', 'jarvis-agent:aol2.3', 'jarvis-agent:aold'], 'every agent folder is a lane, however old');
    const old = by()['jarvis-agent:aold'], older = by()['jarvis-agent:aol2.3'], cut = by()['jarvis-agent:acut'], noEnd = by()['jarvis-agent:anoe'];
    assert.deepEqual([old.adopted, old.adoptedFrom, old.registered.class, old.state, old.ended.evidence, old.ended.class, old.ended.at, old.title, old.engine, old.model, slash(old.where.dir)],
      [true, 'jarvis-agents', 'unverified', 'finished', 'agent=done', 'unverified', T - 31 * DAY, 'Agent aold', 'maker', 'old-model', slash(path.join(agentsDir, '2026-10-29 Old page'))], 'the 31-day-old one: adopted, ended when it ended, in the folder it is really in');
    assert.deepEqual([older.state, older.ended.evidence, older.ended.at, older.parent, older.engine], ['failed', 'agent=failed', T - 90 * DAY, 'jarvis-agent:aol2.2', 'researcher']);
    assert.deepEqual([cut.state, cut.ended.evidence, cut.ended.class, cut.ended.at], ['stopped', 'jarvis-closed', 'inferred', T - 120 * DAY], 'a file that still says working, with nothing running it: cut off, as of when the file was last written');
    assert.deepEqual([noEnd.state, noEnd.ended.at], ['stopped', T - 150 * DAY], 'no end on record: when its file was last written');
    assert.equal(by()['jarvis-agent:aodd'].engine, 'a type this version does not know');
    assert.deepEqual([r.adopted, r.registered, r.queued, ledger.notifications()], [6, 0, 0, []], 'history: on record, never announced');
    const text = textOf(where);
    for (const secret of ['private', 'sk-live', 'somewhere/else', 'It crashed']) assert.ok(!text.includes(secret), `"${secret}" is not in the journal`);

    // The next launch reads the folders again and finds every one on record: nothing more is written.
    const size = journalOf(where).length;
    now += 15 * MIN;
    r = await make().reconcile();
    assert.deepEqual([r.adopted, r.ended, journalOf(where).length], [0, 0, size]);
    // A folder that turns up later (the ledger was off when it ran) and that the manager does not list: history too,
    // adopted on the launch that finds it, and still not news.
    folder('2026-10-20 Later found', saved('alat', { ended: T - 35 * DAY }));
    now += 15 * MIN;
    r = await make().reconcile();
    assert.deepEqual([r.adopted, r.queued, by()['jarvis-agent:alat'].adopted, ledger.notifications().length], [1, 0, true, 0]);
    // The folder can not be read at all: said in the log line, nothing ends, and the manager's own agents still count.
    const blocked = createLanes({ ledger, agentsManager: manager, agentsDir: at('2026-10-29 Old page'), now: () => now, log: (kind, data) => logged.push([kind, data]), probes: { agentops: none, sessions: none } });
    r = await blocked.reconcile();
    assert.deepEqual([r.failed, r.ended], [1, 0]);
    assert.ok(logged.some(([kind, data]) => kind === 'ledger_lanes' && /agent folders could not be read/.test(JSON.stringify(data))));
    // No such folder (Jarvis never ran an agent): nothing to see, and not a failure.
    const none2 = createLanes({ ledger: createLedger({ dir: path.join(tmp, 'b2-none') }), agentsManager: { list: () => [] }, agentsDir: path.join(tmp, 'b2-nope', 'Agents'), probes: { agentops: none, sessions: none } });
    assert.deepEqual(await none2.reconcile().then((x) => [x.lanes, x.failed]), [0, 0]);
    console.log('lanes: agent folders passed');
  }

  // ---------- C. gone, and probes that fail ----------
  {
    const where = path.join(tmp, 'c');
    let now = T, alive = true, sessions = { ok: true, views: [] }, runs = { ok: true, views: [] };
    const ledger = createLedger({ dir: where, now: () => now });
    const lanes = createLanes({ ledger, now: () => now, probes: { agents: none, agentops: async () => runs, sessions: async () => sessions }, isPidAlive: () => alive, processStarts: async (pids) => new Map(pids.map((p) => [p, T - MIN])) });
    const S = 'claude-code:bbbb2222', R = 'agentops:run-9';
    sessions = { ok: true, views: [view(S, { launchedBy: 'unknown', engine: 'claude-code', source: 'claude-sessions', process: { pid: 4321, startedAt: T - MIN }, detail: { alive: true, identity: 'unverified' } })] };
    runs = { ok: true, views: [view(R, { process: { pid: 4322, startedAt: T - MIN } })] };
    await lanes.reconcile();
    // The probe fails: nothing ends, what was last seen stays (and ages).
    now += 15 * MIN;
    sessions = { ok: false, error: 'not measured (the session file format changed)' };
    runs = { ok: true, views: [], partial: true };
    let r = await lanes.reconcile();
    assert.deepEqual([r.failed, ledger.lanes().map((l) => l.state)], [1, ['running', 'running']], 'a failed probe, and a scan that ran out of time, end nothing');
    // Its record is gone but its process is still there (the same number and the same start): not ended, and it says so.
    now += 15 * MIN;
    sessions = { ok: true, views: [] };
    runs = { ok: true, views: [] };
    await lanes.reconcile();
    let s = ledger.lanes().find((l) => l.id === S), run = ledger.lanes().find((l) => l.id === R);
    assert.deepEqual([s.state, s.observed['claude-sessions'].detail, s.ended], ['unknown', { alive: true, identity: 'verified', why: 'record-gone' }, null]);
    assert.deepEqual([run.state, run.observed.agentops.detail], ['orphaned', { alive: true, identity: 'verified', why: 'record-gone' }]);
    // The process is gone too: ended as stopped (the outcome was not measured). Nobody pressed stop: that is news.
    now += 15 * MIN;
    alive = false;
    r = await lanes.reconcile();
    s = ledger.lanes().find((l) => l.id === S);
    assert.deepEqual([s.state, s.ended.evidence, s.ended.class, r.ended, r.queued], ['stopped', 'process-gone', 'measured', 2, 2]);
    assert.deepEqual(ledger.notifications().map((n) => [n.lane, n.kind, n.deliveredAt]).sort(), [[R, 'stopped', null], [S, 'stopped', null]]);
    console.log('lanes: gone passed');
  }

  // ---------- D. the real probes, on real folders ----------
  {
    const where = path.join(tmp, 'd'), runsDir = path.join(tmp, 'agentops', 'runs'), sessionsDir = path.join(tmp, 'claude', 'sessions'), proj = path.join(tmp, 'proj');
    let now = Date.now();
    const STARTED = now - 60 * MIN, PROC_START = String((BigInt(STARTED) + 11_644_473_600_000n) * 10_000n); // when this process 'started', and that as Claude Code writes it
    for (const d of [path.join(runsDir, 'agy-run-1'), path.join(runsDir, 'agy-run-2'), path.join(runsDir, 'not a run'), sessionsDir, proj]) fs.mkdirSync(d, { recursive: true });
    const iso = (t) => new Date(t).toISOString();
    fs.writeFileSync(path.join(runsDir, 'agy-run-1', 'run.json'), JSON.stringify({ runId: 'agy-run-1', agent: 'agy', displayName: 'Fix the tests', status: 'running', processId: process.pid, startedAt: iso(now - 5000), projectDir: proj, model: 'some-model' }));
    fs.writeFileSync(path.join(runsDir, 'agy-run-1', 'stdout.log'), 'running npm run deploy --token sk-live-abcdef0123456789\nediting secret-plan.txt\n');
    fs.writeFileSync(path.join(runsDir, 'agy-run-2', 'run.json'), JSON.stringify({ runId: 'agy-run-2', agent: 'agy', displayName: 'Write the notes', status: 'running', processId: 999999, startedAt: iso(now - 3 * 3600_000), projectDir: proj }));
    fs.writeFileSync(path.join(runsDir, 'agy-run-2', 'DONE.txt'), '# DONE\nWrote notes-private.md\n');
    const session = (pid, id, over = {}) => fs.writeFileSync(path.join(sessionsDir, `${pid}.json`), JSON.stringify({ pid, sessionId: id, cwd: proj, startedAt: now - 60_000, procStart: PROC_START, name: 'ledger work', status: 'busy', updatedAt: now - 1000, entrypoint: 'cli', messagingSocketPath: 'secret-socket-path', ...over }));
    session(process.pid, '11111111-aaaa-bbbb-cccc-000000000001');
    session(999998, '11111111-aaaa-bbbb-cccc-000000000002', { status: 'idle' });
    fs.writeFileSync(path.join(sessionsDir, 'garbage.json'), '{ not json');
    const ledger = createLedger({ dir: where, now: () => now });
    const logged = [];
    const lanes = createLanes({ ledger, agentsManager: { list: () => [], get: () => null }, now: () => now, log: (kind, data) => logged.push([kind, data]), runsDir, sessionsDir, platform: 'win32', isPidAlive: (pid) => pid === process.pid, processStarts: async (pids) => new Map(pids.map((p) => [p, STARTED])) });
    const r = await lanes.reconcile();
    assert.equal(r.failed, 0, JSON.stringify(logged));
    const by = Object.fromEntries(ledger.lanes().map((l) => [l.id, l]));
    assert.deepEqual(Object.keys(by).sort(), ['agentops:agy-run-1', 'agentops:agy-run-2', 'claude-code:11111111-aaaa-bbbb-cccc-000000000001', 'claude-code:11111111-aaaa-bbbb-cccc-000000000002']);
    const run1 = by['agentops:agy-run-1'], run2 = by['agentops:agy-run-2'], live = by['claude-code:11111111-aaaa-bbbb-cccc-000000000001'], dead = by['claude-code:11111111-aaaa-bbbb-cccc-000000000002'];
    assert.deepEqual([run1.state, run1.title, run1.launchedBy, run1.engine, run1.model, run1.process, slash(run1.where.dir)], ['running', 'Fix the tests', 'agentops', 'agy', 'some-model', { pid: process.pid, startedAt: STARTED }, slash(proj)]);
    assert.deepEqual(run1.observed.agentops.detail, { alive: true, identity: 'unverified' }, "a run records no start of its own: the system's answer is kept, and confirmed from the next look on");
    assert.deepEqual([run2.state, run2.adopted, run2.ended.evidence, run2.ended.class], ['finished', true, 'marker=done', 'measured'], 'a DONE marker is measured evidence, whatever the status field still says');
    assert.deepEqual([live.state, live.title, live.launchedBy, live.engine, live.observed['claude-sessions'].detail, live.process], ['running', 'ledger work', 'unknown', 'claude-code', { alive: true, identity: 'verified' }, { pid: process.pid, startedAt: STARTED }]);
    assert.deepEqual([dead.state, dead.adopted, dead.ended.evidence], ['stopped', true, 'process-gone'], 'a session file whose process is gone: ended, outcome not measured');
    const text = textOf(where);
    for (const secret of ['deploy', 'sk-live', 'secret', 'private', 'socket', 'procStart', PROC_START]) assert.ok(!text.includes(secret), `"${secret}" is not in the journal`);

    // Session files that no longer look like session files: not measured, said, and nothing ends because of it.
    for (const f of fs.readdirSync(sessionsDir)) fs.writeFileSync(path.join(sessionsDir, f), JSON.stringify({ id: 'x', path: proj }));
    now += 15 * MIN;
    const r2 = await lanes.reconcile();
    assert.equal(r2.failed, 1);
    assert.ok(logged.some(([kind, data]) => kind === 'ledger_lanes' && /format changed/.test(JSON.stringify(data))), 'the cycle\'s log line says which probe did not measure');
    assert.equal(ledger.lanes().find((l) => l.id === live.id).ended, null);
    // No AgentOps and no Claude Code on this machine at all: nothing to see, and not a failure.
    const bare = createLanes({ ledger: createLedger({ dir: path.join(tmp, 'd2') }), agentsManager: { list: () => [] }, runsDir: path.join(tmp, 'nope', 'runs'), sessionsDir: path.join(tmp, 'nope', 'sessions') });
    assert.deepEqual(await bare.reconcile().then((x) => [x.lanes, x.failed]), [0, 0]);
    console.log('lanes: real probes passed');
  }

  // ---------- D2. the process on record, not only its number ----------
  // Regression (1 Dec, independent review): whether a lane's process was there was asked by its number alone. The
  // system hands a dead process's number to a new one, so a lane that had ended read as alive (running, unknown or
  // orphaned) for as long as anything carried its old number. Now the number and the start time are compared.
  {
    const where = path.join(tmp, 'd3'), runsDir = path.join(tmp, 'd3-agentops', 'runs'), sessionsDir = path.join(tmp, 'd3-claude', 'sessions'), proj = path.join(tmp, 'd3-proj');
    let now = Date.now();
    for (const d of [path.join(runsDir, 'run-a'), path.join(runsDir, 'run-b'), sessionsDir, proj]) fs.mkdirSync(d, { recursive: true });
    const iso = (t) => new Date(t).toISOString();
    const fileTime = (ms) => String((BigInt(ms) + 11_644_473_600_000n) * 10_000n); // as Claude Code writes procStart on Windows
    // The processes that are there: number → when the one that has it now started (null: the system will not say).
    const there = new Map(), asked = [];
    const sid = (n) => `33333333-aaaa-bbbb-cccc-00000000000${n}`, S = (n) => `claude-code:${sid(n)}`;
    const session = (pid, n, over = {}) => fs.writeFileSync(path.join(sessionsDir, `${pid}.json`), JSON.stringify({ pid, sessionId: sid(n), cwd: proj, startedAt: now - 9 * MIN, name: `session ${n}`, status: 'busy', updatedAt: now - 1000, ...over }));
    const t1 = now - 10 * MIN;
    session(5001, 1, { procStart: fileTime(t1) }); there.set(5001, t1);                 // its own record of its start, and the system agrees
    session(5002, 2); there.set(5002, now - 5 * MIN);                                    // no start in its file: the system's answer is recorded at first sight
    session(5003, 3, { procStart: fileTime(now - 2 * DAY) }); there.set(5003, now - MIN); // its number already belongs to another process
    session(5004, 4, { procStart: 'Tue Dec  1 13:52:10 2026' }); there.set(5004, null);   // a start this can not read, and a process the system will not describe
    fs.writeFileSync(path.join(runsDir, 'run-a', 'run.json'), JSON.stringify({ runId: 'run-a', agent: 'agy', displayName: 'Run A', status: 'running', processId: 6001, startedAt: iso(now - 3 * MIN), projectDir: proj }));
    fs.writeFileSync(path.join(runsDir, 'run-a', 'stdout.log'), 'working\n');
    there.set(6001, now - 3 * MIN);
    // A run whose record was last written two hours ago, and whose number is now a process that started a minute ago.
    fs.writeFileSync(path.join(runsDir, 'run-b', 'run.json'), JSON.stringify({ runId: 'run-b', agent: 'agy', displayName: 'Run B', status: 'running', processId: 6002, startedAt: iso(now - 3 * 3600_000), projectDir: proj }));
    fs.utimesSync(path.join(runsDir, 'run-b', 'run.json'), new Date(now - 2 * 3600_000), new Date(now - 2 * 3600_000));
    there.set(6002, now - MIN);
    const ledger = createLedger({ dir: where, now: () => now });
    const lanes = createLanes({
      ledger, agentsManager: { list: () => [], get: () => null }, now: () => now, runsDir, sessionsDir, platform: 'win32',
      isPidAlive: (pid) => there.has(pid), processStarts: async (pids) => { asked.push([...pids]); return new Map(pids.map((p) => [p, there.get(p) ?? null])); },
    });
    const lane = (id) => ledger.lanes().find((l) => l.id === id);
    const seen = (id) => { const l = lane(id); return l.ended ? [l.state, l.ended.evidence, l.ended.class] : [l.state, Object.values(l.observed)[0]?.detail ?? null]; };

    // The first look.
    let r = await lanes.reconcile();
    assert.equal(r.failed, 0);
    assert.deepEqual(seen(S(1)), ['running', { alive: true, identity: 'verified' }], 'the same number and the same start: the same process');
    assert.deepEqual(lane(S(1)).process, { pid: 5001, startedAt: t1 }, 'its start is kept as a time');
    assert.deepEqual(seen(S(2)), ['running', { alive: true, identity: 'unverified' }], 'no start on record yet: alive, and not confirmed');
    assert.deepEqual(lane(S(2)).process, { pid: 5002, startedAt: there.get(5002) }, "the system's answer is what is recorded");
    assert.deepEqual([lane(S(3)).adopted, ...seen(S(3))], [true, 'stopped', 'pid-reused', 'measured'], 'its number belongs to another process: it has ended');
    assert.deepEqual(seen(S(4)), ['running', { alive: true, identity: 'unverified' }]);
    assert.deepEqual(lane(S(4)).process, { pid: 5004, startedAt: null }, 'what the system would not say is not made up');
    assert.deepEqual(seen('agentops:run-a'), ['running', { alive: true, identity: 'unverified' }]);
    assert.deepEqual(lane('agentops:run-a').process, { pid: 6001, startedAt: there.get(6001) });
    assert.deepEqual([lane('agentops:run-b').adopted, lane('agentops:run-b').state], [true, 'failed'], 'a process that started after the record naming it was written is not that run: the run is over');
    assert.ok(asked.length >= 1 && asked.length <= 3 && asked.flat().every((p) => there.has(p)), `the system is asked in a few questions, and only about processes that are there (${JSON.stringify(asked)})`);
    const text = textOf(where);
    assert.ok(!text.includes('procStart') && !text.includes(fileTime(t1)), "Claude Code's own field is not copied: only the time it stands for");

    // The next look, nothing changed: what was recorded at first sight is now confirmed against the system.
    now += 3 * MIN;
    await lanes.reconcile();
    assert.deepEqual([seen(S(1))[1].identity, seen(S(2))[1].identity, seen(S(4))[1].identity, seen('agentops:run-a')[1].identity], ['verified', 'verified', 'unverified', 'verified']);
    assert.match(await lanes.status(S(1), { refresh: false }), /Process: pid 5001, alive, the same process \(its start time matches the record\)/);
    assert.match(await lanes.status(S(4), { refresh: false }), /Process: pid 5004, alive, not verified \(its start time could not be compared\)/);

    // Session 1 dies and its number goes to another process, while its file is still there. The same for run A.
    now += 3 * MIN;
    there.set(5001, now - 1000);
    there.set(6001, now - 500);
    r = await lanes.reconcile();
    assert.deepEqual(seen(S(1)), ['stopped', 'pid-reused', 'measured'], 'a recycled number is not read as the session');
    assert.equal(lane('agentops:run-a').ended?.state, 'failed', 'nor as the run: its process is gone without a marker');
    assert.equal(r.ended, 2);
    // Session 2's file is removed and its number goes to another process: ended, not "unknown, still alive".
    now += 3 * MIN;
    fs.rmSync(path.join(sessionsDir, '5002.json'));
    there.set(5002, now - 100);
    // Session 4's file is removed too. Its process can not be told apart: still there as far as anyone can say.
    fs.rmSync(path.join(sessionsDir, '5004.json'));
    await lanes.reconcile();
    assert.deepEqual(seen(S(2)), ['stopped', 'pid-reused', 'measured']);
    assert.deepEqual(seen(S(4)), ['unknown', { alive: true, identity: 'unverified', why: 'record-gone' }], 'not confirmed either way, and it says so');
    assert.match(await lanes.status(S(2), { refresh: false }), /stopped .*evidence pid-reused \(measured\)/);
    // Its process goes: ended.
    now += 3 * MIN;
    there.delete(5004);
    await lanes.reconcile();
    assert.deepEqual(seen(S(4)), ['stopped', 'process-gone', 'measured']);
    console.log('lanes: process identity passed');
  }

  // ---------- E. the to-do's steps, and the lanes wired to a step ----------
  {
    const where = path.join(tmp, 'e');
    let now = T;
    const list = [], runs = [];
    const ledger = createLedger({ dir: where, now: () => now });
    const lanes = createLanes({ ledger, agentsManager: { list: () => list, get: (id) => list.find((a) => a.id === id) ?? null }, now: () => now, probes: { agentops: async () => ({ ok: true, views: runs }), sessions: none } });
    const agent = (id, over = {}) => ({ id, type: 'maker', title: `Agent ${id}`, dir: slash(tmp), runs: 1, state: 'working', started: now, told: true, model: { model: 'm' }, ...over });
    for (const id of ['aaa1', 'aaa2', 'aaa3', 'aaa4', 'aaa5']) { list.push(agent(id)); lanes.laneStarted(list.at(-1)); }
    runs.push(view('agentops:run-1'));
    await lanes.reconcile();

    // The plan: each step is an item. The model's plan is a claim, not a measurement.
    let out = lanes.recordPlan({ steps: ['Build the page', 'Check it in a browser', 'Ship it'] });
    assert.deepEqual(out.refused, []);
    let items = ledger.items();
    assert.deepEqual(items.map((i) => [i.title, i.status, i.project, /^plan:[0-9a-z]+:[123]$/.test(i.stepKey), i.opened.class]), [['Build the page', 'proposed', null, true, 'unverified'], ['Check it in a browser', 'proposed', null, true, 'unverified'], ['Ship it', 'proposed', null, true, 'unverified']]);
    lanes.recordPlan({ now: [1] });
    assert.equal(ledger.items()[0].status, 'active');

    // Lanes wired to the step being done: by a lane's id, or by an agent's own id. One event per lane.
    out = lanes.recordPlan({ lanes: [{ step: 1, lanes: ['aaa1', 'agentops:run-1'] }] });
    assert.deepEqual(out.refused, []);
    assert.deepEqual(ledger.items()[0].lanes, ['jarvis-agent:aaa1', 'agentops:run-1']);
    assert.deepEqual(journalOf(where).filter((e) => e.type === 'item.owner').map((e) => [e.data.lane, e.data.on, e.item, e.lane]), [['jarvis-agent:aaa1', true, items[0].id, 'jarvis-agent:aaa1'], ['agentops:run-1', true, items[0].id, 'agentops:run-1']]);
    assert.deepEqual(lanes.stepLanes(1), [{ id: 'jarvis-agent:aaa1', state: 'running' }, { id: 'agentops:run-1', state: 'running' }]);
    assert.deepEqual(lanes.stepLanes(2), []);
    // The fifth lane on one step is refused, and so is more than four at once; a lane nobody knows is refused too.
    out = lanes.recordPlan({ lanes: [{ step: 1, lanes: ['aaa2', 'aaa3', 'aaa4'] }] });
    assert.equal(out.refused.length, 1);
    assert.match(out.refused[0], /step 1.*at most 4 lanes/i);
    assert.deepEqual(ledger.items()[0].lanes.length, 4, 'two more fit, the fifth does not');
    out = lanes.recordPlan({ lanes: [{ step: 2, lanes: ['aaa1', 'aaa2', 'aaa3', 'aaa4', 'aaa5'] }] });
    assert.match(out.refused[0], /step 2.*at most 4 lanes.*5 given/i);
    assert.deepEqual(ledger.items()[1].lanes, [], 'five at once: none is wired');
    out = lanes.recordPlan({ lanes: [{ step: 2, lanes: ['zzzz', 'aaa5'] }] });
    assert.match(out.refused[0], /no lane "zzzz" on record/);
    assert.deepEqual(ledger.items()[1].lanes, ['jarvis-agent:aaa5'], 'the one that is known is wired');
    out = lanes.recordPlan({ lanes: [{ step: 9, lanes: ['aaa1'] }] });
    assert.match(out.refused[0], /no step 9/);

    // Step 2: its only lane finishes. The agent's "done" makes the item verifying, never done.
    lanes.recordPlan({ now: [2] });
    Object.assign(list[4], { state: 'done', ended: now, told: false, result: { outcome: 'ok', files: [] } });
    lanes.laneFinished(list[4]);
    let two = ledger.items()[1];
    assert.deepEqual([two.status, two.evidence, two.closed], ['verifying', 'lanes=finished', null]);
    assert.equal(journalOf(where).filter((e) => e.type === 'item.status' && e.data.status === 'verifying').at(-1).ev.class, 'unverified');
    // Step 1 has four lanes: one finishing changes nothing while the others still work.
    Object.assign(list[0], { state: 'done', ended: now, told: false, result: { outcome: 'ok', files: [] } });
    lanes.laneFinished(list[0]);
    assert.equal(ledger.items()[0].status, 'active', 'the others are still working');
    // The turn's tool calls succeeded (the trail ticks the step): verifying, on that evidence. A failed one: failed.
    lanes.stepSettled(1, true);
    assert.deepEqual([ledger.items()[0].status, ledger.items()[0].evidence], ['verifying', 'tools-ok']);
    lanes.recordPlan({ now: [3] });
    lanes.stepSettled(3, false);
    assert.deepEqual([ledger.items()[2].status, ledger.items()[2].evidence], ['failed', 'tool-error']);
    // Skipped: closed as cancelled. Why, in the model's words, is not kept.
    lanes.recordPlan({ skipped: [{ step: 3, why: 'the private reason in free words' }] });
    assert.deepEqual([ledger.items()[2].status, ledger.items()[2].closed.evidence], ['cancelled', 'skipped']);
    assert.ok(!textOf(where).includes('private reason'));
    assert.ok(ledger.items().every((i) => i.status !== 'done'), 'nothing here is done: nobody measured it and the operator did not say so');
    assert.equal(ledger.health().rejected, 0, 'and nothing was written that the ledger had to refuse');
    // A new plan is a new set of items; the earlier ones stay on record as they were.
    lanes.recordPlan({ steps: ['One', 'Two'] });
    assert.equal(ledger.items().length, 5);
    assert.deepEqual(lanes.stepLanes(1), []);
    console.log('lanes: plan steps passed');
  }

  // ---------- E2. a lane serves one open step at a time ----------
  // Regression (1 Dec, independent review, measured there): the same lane wired to step 1 and to step 2, then
  // finished. Step 2 went to verifying and step 1 stayed "active" for good: its only lane was over and nothing was
  // left to settle it. The fold kept one "the item this lane serves" while it let several items name the lane.
  {
    const where = path.join(tmp, 'e2');
    let now = T;
    const list = [];
    const ledger = createLedger({ dir: where, now: () => now });
    const lanes = createLanes({ ledger, agentsManager: { list: () => list, get: (id) => list.find((a) => a.id === id) ?? null }, now: () => now, probes: { agentops: none, sessions: none } });
    const agent = (id, over = {}) => ({ id, type: 'maker', title: `Agent ${id}`, dir: slash(tmp), runs: 1, state: 'working', started: now, told: true, model: { model: 'm' }, ...over });
    const finish = (a) => { Object.assign(a, { state: 'done', ended: now, told: false, result: { outcome: 'ok', files: [] } }); lanes.laneFinished(a); };
    const A1 = 'jarvis-agent:aaa1', A2 = 'jarvis-agent:aaa2', A3 = 'jarvis-agent:aaa3', A4 = 'jarvis-agent:aaa4';
    for (const id of ['aaa1', 'aaa2', 'aaa3', 'aaa4', 'aaa5', 'aaa6']) { list.push(agent(id)); lanes.laneStarted(list.at(-1)); }
    const shape =() => ledger.items().slice(-3).map((i) => [i.title, i.status, i.lanes]);
    // An open item whose lanes are all over and that nothing settled: what the bug left behind.
    const orphaned = () => ledger.items().filter((i) => !i.closed && i.lanes.length && i.lanes.every((id) => ledger.lanes().find((l) => l.id === id)?.ended) && !['verifying', 'failed', 'blocked'].includes(i.status)).map((i) => i.title);

    lanes.recordPlan({ steps: ['First step', 'Second step', 'Third step'] });
    lanes.recordPlan({ now: [1, 2], lanes: [{ step: 1, lanes: ['aaa1'] }] });
    // The same lane to step 2, then it finishes.
    let out = lanes.recordPlan({ lanes: [{ step: 2, lanes: ['aaa1'] }] });
    finish(list[0]);
    assert.deepEqual(shape(), [['First step', 'verifying', [A1]], ['Second step', 'active', []], ['Third step', 'proposed', []]], 'step 1 is settled by its lane; step 2 never had it');
    assert.deepEqual(orphaned(), [], 'no open step is left with only ended lanes and nothing to settle it');
    // The second wiring was refused in words that say how to move the lane, and nothing was written for it.
    assert.equal(out.refused.length, 1);
    assert.match(out.refused[0], /^Step 2: lane jarvis-agent:aaa1 already serves step 1 \("First step"\).*one open step at a time.*unwire: \["jarvis-agent:aaa1"\]/);
    assert.equal(journalOf(where).filter((e) => e.type === 'item.owner').length, 1);
    assert.equal(ledger.health().rejected, 0, 'refused at the gate, so the ledger had nothing to refuse');

    // Written straight into the journal, past recordPlan: the ledger itself refuses it.
    lanes.recordPlan({ lanes: [{ step: 2, lanes: ['aaa2'] }] });
    const three = ledger.items().at(-1);
    ledger.append({ actor: { kind: 'jarvis', id: 'plan_steps' }, type: 'item.owner', project: null, item: three.id, lane: A2, ev: { class: 'unverified', source: 'plan_steps', at: now }, data: { item: three.id, lane: A2, on: true } });
    assert.deepEqual([ledger.health().rejected, ledger.items().at(-1).lanes, lanes.stepLanes(2).map((l) => l.id)], [1, [], [A2]]);
    assert.match(ledger.health().rejectedLast.at(-1).why, /one open item at a time/);
    finish(list[1]);
    assert.deepEqual(shape().map((x) => x[1]), ['verifying', 'verifying', 'proposed']);
    assert.deepEqual(orphaned(), []);

    // Moving a lane is said out loud: unwired where it is, then wired where it goes (one call may do both).
    out = lanes.recordPlan({ lanes: [{ step: 3, lanes: ['aaa3'] }] });
    assert.deepEqual([out.refused, lanes.stepLanes(3)], [[], [{ id: A3, state: 'running' }]]);
    lanes.recordPlan({ steps: ['Fourth step', 'Fifth step', 'Sixth step'] });
    out = lanes.recordPlan({ lanes: [{ step: 1, lanes: ['aaa3'] }] });
    assert.match(out.refused[0], /^Step 1: lane jarvis-agent:aaa3 already serves "Third step" \(a step of an earlier to-do\).*unwire: \["jarvis-agent:aaa3"\]/, 'a step of a to-do that was replaced is still open, and says so');
    out = lanes.recordPlan({ unwire: ['aaa3'], lanes: [{ step: 1, lanes: ['aaa3'] }] });
    assert.deepEqual([out.refused, lanes.stepLanes(1)], [[], [{ id: A3, state: 'running' }]]);
    assert.deepEqual(journalOf(where).filter((e) => e.type === 'item.owner' && e.data.lane === A3).map((e) => e.data.on), [true, false, true], 'the unwiring is an event of its own');
    assert.equal(ledger.items().find((i) => i.title === 'Third step').lanes.length, 0);
    // Unwiring what serves nothing, or what nobody knows: said, and nothing written.
    out = lanes.recordPlan({ unwire: ['aaa4', 'zzzz'] });
    assert.equal(out.refused.length, 2);
    assert.match(out.refused[0], /jarvis-agent:aaa4 serves no open step/);
    assert.match(out.refused[1], /no lane "zzzz" on record/i);

    // A lane that is already over when it is wired: the step is settled then, not left waiting on an end that has been.
    finish(list[3]);
    lanes.recordPlan({ now: [2], lanes: [{ step: 2, lanes: ['aaa4'] }] });
    assert.deepEqual(shape()[1], ['Fifth step', 'verifying', [A4]]);
    // Two lanes on a step, one finishes, the one still working is unwired: what is left is all over, so it settles.
    lanes.recordPlan({ now: [3], lanes: [{ step: 3, lanes: ['aaa5', 'aaa6'] }] });
    finish(list[4]);
    assert.equal(shape()[2][1], 'active', 'the other lane is still working');
    lanes.recordPlan({ unwire: ['aaa6'] });
    assert.deepEqual(shape()[2], ['Sixth step', 'verifying', ['jarvis-agent:aaa5']]);
    // The last lane still wired anywhere finishes: its step is settled too, and nothing is left hanging.
    finish(list[2]);
    assert.deepEqual([shape()[0][1], orphaned()], ['verifying', []]);
    assert.equal(ledger.health().rejected, 1, 'only the write that went past the gate was ever refused');
    console.log('lanes: one open step per lane passed');
  }

  // ---------- F. the view and the live line ----------
  {
    const where = path.join(tmp, 'f');
    let now = T;
    const list = [], runs = [];
    const ledger = createLedger({ dir: where, now: () => now });
    const lanes = createLanes({ ledger, agentsManager: { list: () => list, get: (id) => list.find((a) => a.id === id) ?? null }, now: () => now, userName: 'Sam', probes: { agentops: async () => ({ ok: true, views: runs }), sessions: none } });
    assert.equal(lanes.liveLine(), '', 'no lane on record: nothing in the live state');
    assert.deepEqual(lanes.tools.map((t) => t.name), ['lane_status']);
    const tool = lanes.tools[0];
    assert.match(await tool.execute({}), /No lane is on record yet/);
    list.push({ id: 'aaa1', type: 'maker', title: 'Build the page', dir: slash(tmp), runs: 1, state: 'working', started: now, told: true, model: { model: 'm' } });
    list.push({ id: 'aaa2', type: 'researcher', title: 'Find the numbers', dir: slash(tmp), runs: 1, state: 'waiting', ask: { id: 'q', question: 'ok?' }, started: now, told: false, model: { model: 'm' } });
    runs.push(view('agentops:run-1'), view('agentops:run-2', { title: 'Old run', end: { state: 'failed', evidence: 'exit=1', cls: 'measured' }, endedAt: T - DAY - MIN }));
    await lanes.reconcile();
    lanes.recordPlan({ steps: ['Build the page', 'Check it'] });
    lanes.recordPlan({ now: [1], lanes: [{ step: 1, lanes: ['aaa1'] }] });
    now += 5 * MIN;
    runs[0] = view('agentops:run-1', { end: { state: 'finished', evidence: 'marker=done', cls: 'measured' }, endedAt: now - MIN });
    let text = await tool.execute({});
    assert.match(text, /^LANES/);
    assert.match(text, /Working:\n- jarvis-agent:aaa1 "Build the page" \(maker\): running, seen just now; serves "Build the page"/);
    assert.match(text, /Waiting or blocked:\n- jarvis-agent:aaa2 "Find the numbers" \(researcher\): waiting-input, seen just now; serves no item/);
    assert.match(text, /Ended in the last day:\n- agentops:run-1 "Fix the tests" \(agy\): finished 1 min ago, evidence marker=done \(measured\); not told yet/);
    assert.match(text, /Earlier: 1 more ended lane on record/);
    assert.match(text, /Items with lanes:\n- "Build the page" \(active\): jarvis-agent:aaa1 running/);
    assert.match(text, /Not measured: .*Codex.*Devin/);
    assert.equal(ledger.lanes().find((l) => l.id === 'agentops:run-1').state, 'finished', 'asking looks again first');
    // Answered from the record alone, and what is old says so.
    now += 20 * MIN;
    text = await tool.execute({ refresh: false });
    assert.match(text, /jarvis-agent:aaa1 "Build the page" \(maker\): running, STALE, seen 20 min ago/);
    assert.match(text, /agentops:run-1 .*finished 21 min ago/);
    // One lane by its id, or by an agent's id.
    assert.match(await tool.execute({ lane: 'aaa2', refresh: false }), /^LANE jarvis-agent:aaa2 "Find the numbers"/);
    assert.match(await tool.execute({ lane: 'nope', refresh: false }), /No lane "nope" on record/);
    assert.match(lanes.liveLine(), /^- Lanes on record \(the ledger; lane_status gives the full view\): 1 running, 1 waiting-input; ended in the last day: 1 finished \(1 not told yet\)\.$/);
    console.log('lanes: view passed');
  }

  // ---------- H. a stop nobody pressed is news; the operator's own stop is not ----------
  // Regression (1 Dec, independent review): no stop was ever told. A session that simply disappeared, or a process
  // that died, went on record and nobody heard of it. Only a stop the operator made themselves is left out: they
  // were there. Where the cause is not known, it is told (better one line too many than an end nobody hears of).
  {
    const where = path.join(tmp, 'h');
    let now = T, alive = true, sessions = { ok: true, views: [] }, runs = { ok: true, views: [] };
    const list = [];
    const ledger = createLedger({ dir: where, now: () => now });
    const manager = { list: () => list, get: (id) => list.find((a) => a.id === id) ?? null };
    const make = () => createLanes({ ledger, agentsManager: manager, now: () => now, probes: { agentops: async () => runs, sessions: async () => sessions }, isPidAlive: () => alive, processStarts: async (pids) => new Map(pids.map((p) => [p, T - MIN])) });
    const lanes = make();
    const agent = (id) => ({ id, type: 'maker', title: `Agent ${id}`, dir: slash(tmp), runs: 1, state: 'working', started: now, told: true, model: { model: 'm' } });
    // As the agents manager leaves a stopped agent: its own "told" flag is true (a stop was never its news).
    const stopAs = (a, stoppedBy, reason, more = {}) => { Object.assign(a, { state: 'stopped', ended: now, told: true, reason, ...(stoppedBy ? { stoppedBy } : {}), ...more }); lanes.laneFinished(a); };
    const ids = ['aop1', 'adec', 'acls', 'aset', 'aast', 'aunk'];
    for (const id of ids) { list.push(agent(id)); lanes.laneStarted(list.at(-1)); }
    const S = 'claude-code:cccc3333', RS = 'agentops:run-s', RC = 'agentops:run-c';
    sessions = { ok: true, views: [view(S, { title: 'A session', launchedBy: 'unknown', engine: 'claude-code', source: 'claude-sessions', process: { pid: 4321, startedAt: T - MIN }, detail: { alive: true, identity: 'verified' } })] };
    runs = { ok: true, views: [view(RS, { title: 'Run S', process: { pid: 4322, startedAt: T - MIN } }), view(RC, { title: 'Run C' })] };
    await lanes.reconcile();
    assert.equal(ledger.notifications().length, 0);

    now += MIN;
    stopAs(list[0], 'operator', 'Stopped by you');                               // the operator pressed Stop on its row (or asked for it in their own words)
    stopAs(list[1], 'declined', 'Not started: you said no');                     // the operator said no to its start
    stopAs(list[2], 'jarvis-closed', 'Jarvis closed', { interrupted: true });    // Jarvis closed under it: quit or crash, nobody can tell which
    stopAs(list[3], 'setting', 'File edits and commands were switched off');     // stopped as a consequence of a switch
    stopAs(list[4], 'assistant', 'Stopped by you');                              // the assistant stopped it in a turn nobody asked for
    stopAs(list[5], null, 'Stopped by you');                                     // a record that does not say who stopped it
    const ended = (id) => ledger.lanes().find((l) => l.id === id).ended;
    assert.deepEqual(ids.map((id) => ended(`jarvis-agent:${id}`).evidence), ['operator-stop', 'operator-declined', 'jarvis-closed', 'edits-switched-off', 'assistant-stop', 'stopped'], 'why it stopped is on record as a coded label');
    assert.deepEqual(ledger.notifications().map((n) => [n.lane, n.kind]), [['jarvis-agent:acls', 'stopped'], ['jarvis-agent:aset', 'stopped'], ['jarvis-agent:aast', 'stopped'], ['jarvis-agent:aunk', 'stopped']],
      "the operator's own stop and their own no are not news; every other stop is, and so is one whose cause is not known");
    assert.ok(!textOf(where).includes('Stopped by you') && !textOf(where).includes('switched off'), "the manager's own words for the reason are not kept");

    // A session that disappears (its file and its process are gone), a run whose folder and process are gone, and a
    // run its own status calls cancelled (by whom is not on record).
    now += 15 * MIN;
    alive = false;
    sessions = { ok: true, views: [] };
    runs = { ok: true, views: [view(RC, { title: 'Run C', state: undefined, detail: undefined, end: { state: 'stopped', evidence: 'status=cancelled', cls: 'unverified' }, endedAt: now - MIN })] };
    const r = await lanes.reconcile();
    assert.deepEqual([r.ended, r.queued], [3, 3]);
    assert.deepEqual([S, RS, RC].map((id) => [ended(id).state, ended(id).evidence]), [['stopped', 'process-gone'], ['stopped', 'process-gone'], ['stopped', 'status=cancelled']]);
    assert.equal(ledger.notifications().length, 7);

    // As the news desk takes them: its own kind, in plain words, and saying that the outcome was not measured. The
    // manager's "told" flag (true for every stopped agent) does not swallow them.
    let pending = lanes.notifyPending({ covered: [] });
    assert.deepEqual(pending.map((n) => [n.kind, n.old, n.outcome]), Array(7).fill(['stopped', false, null]));
    // Other news about the same agent or run (its later result, a monitor event) does not stand for its stop: those
    // voices never say a stop, so it would be marked told without ever being said.
    const covered = [{ id: 'acls' }, { id: 'evt-9', agentId: 'run-c', source: 'external' }, { id: 'evt-10', agentId: 'aset', monitorEvent: true, source: 'internal' }];
    assert.equal(lanes.notifyPending({ covered }).length, 7, 'a stop is left to nobody else');
    lanes.delivered(['acls', 'evt-9', 'evt-10']);
    assert.ok(ledger.notifications().every((n) => n.deliveredAt == null), 'and telling that other news marks no stop as told');
    const said = Object.fromEntries(pending.map((n) => [n.agentId, n.evidence]));
    assert.equal(said[S], 'its process is gone (evidence process-gone, measured)');
    assert.equal(said['jarvis-agent:acls'], 'it was cut off when Jarvis closed (evidence jarvis-closed, measured)');
    assert.equal(said['jarvis-agent:aset'], 'it was stopped when file edits and commands were switched off (evidence edits-switched-off, measured)');
    assert.equal(said['jarvis-agent:aast'], 'the assistant stopped it (evidence assistant-stop, measured)');
    assert.equal(said['jarvis-agent:aunk'], 'it stopped (evidence stopped, measured)');
    assert.equal(said[RC], 'it stopped (evidence status=cancelled, unverified)');
    const turn = newsText(pending.filter((n) => n.agentId === S), 'Sam');
    assert.match(turn, /"A session" \(claude-code\): ended, and how it went was not measured: its process is gone \(evidence process-gone, measured\)/);
    assert.ok(!/couldn't finish|: done:/.test(turn), 'a stop is told as a stop: neither a failure nor a success');

    // Told once, through the news desk itself (no model signed in: a plain line), and never again, restart or not.
    const lines = [];
    const desk = newsDesk({ gates: () => ({}), news: () => lanes.notifyPending({ covered: [] }), markTold: (told) => lanes.delivered(told), enqueue: () => { throw new Error('nobody is signed in'); }, say: (text, mood) => lines.push([text, mood]), signedIn: () => false, now: () => now });
    desk.tick();
    now += 2000;
    assert.equal(desk.tick(), 'said');
    assert.equal(lines.length, 1);
    assert.match(lines[0][0], /A session ended, and how it went was not measured: its process is gone/);
    assert.match(lines[0][0], /Agent acls ended, and how it went was not measured: it was cut off when Jarvis closed/);
    assert.equal(lines[0][1], 'concerned');
    assert.ok(ledger.notifications().every((n) => n.deliveredAt != null));
    now += 60_000;
    assert.equal(desk.tick(), null, 'nothing is said a second time');
    assert.deepEqual([lanes.notifyPending(), make().notifyPending(), (await make().reconcile()).queued], [[], [], 0], 'nor after a restart');
    assert.equal(journalOf(where).filter((e) => e.type === 'notify.delivered').length, 7);
    assert.match(await lanes.status(S, { refresh: false }), /stopped .*evidence process-gone \(measured\); told/);
    assert.match(await lanes.status('aop1', { refresh: false }), /stopped .*evidence operator-stop \(measured\); not news/);
    console.log('lanes: stops passed');
  }

  // ---------- G. switched off, or the record is broken ----------
  {
    const where = path.join(tmp, 'g');
    const logged = [];
    const ledger = createLedger({ dir: where });
    const a = { id: 'aaa1', type: 'maker', title: 'Build the page', dir: slash(tmp), runs: 1, state: 'working', started: T, told: true, model: { model: 'm' } };
    const off = createLanes({ ledger, agentsManager: { list: () => [a] }, enabled: () => false, probes: { agentops: none, sessions: none } });
    off.laneStarted(a); off.laneFinished(a); off.stepSettled(1, true);
    assert.deepEqual(off.recordPlan({ steps: ['a', 'b'] }), { refused: [] });
    assert.deepEqual([(await off.reconcile()).off, off.liveLine(), off.notifyPending(), off.stepLanes(1), fs.existsSync(where)], [true, '', [], [], false], 'off: nothing is looked at and nothing is written');
    assert.match(await off.tools[0].execute({}), /switched off/);
    off.delivered(['x']);
    // The record can not be written: no hook throws, each failure is logged, and the request goes on.
    const broken = createLanes({ ledger: { ...ledger, append: () => { throw new Error('disk full'); } }, agentsManager: { list: () => [a] }, log: (kind, data) => logged.push([kind, data]), probes: { agentops: none, sessions: none } });
    broken.laneStarted(a);
    broken.laneFinished({ ...a, state: 'done', result: { outcome: 'x', files: [] } });
    assert.deepEqual(broken.recordPlan({ steps: ['a', 'b'] }).refused, []);
    broken.stepSettled(1, true);
    const r = await broken.reconcile();
    assert.ok(r && !r.off);
    assert.ok(logged.some(([kind, data]) => kind === 'ledger_error' && /disk full/.test(data.error)));
    // The record can not even be read.
    const unreadable = createLanes({ ledger: { append: () => { throw new Error('gone'); }, state: () => { throw new Error('gone'); }, lanes: () => { throw new Error('gone'); }, items: () => { throw new Error('gone'); }, notifications: () => { throw new Error('gone'); }, health: () => { throw new Error('gone'); }, saveSnapshot: async () => false }, agentsManager: { list: () => [a] }, log: (kind, data) => logged.push([kind, data]), probes: { agentops: none, sessions: none } });
    unreadable.laneStarted(a);
    assert.deepEqual([unreadable.liveLine(), unreadable.notifyPending(), unreadable.stepLanes(1)], ['', [], []]);
    await unreadable.reconcile();
    console.log('lanes: off and broken passed');
  }
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
