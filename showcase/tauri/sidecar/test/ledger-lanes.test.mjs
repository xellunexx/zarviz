// The ledger's second slice (ledger.mjs, lanes.mjs): lanes (every agent, session or run that works somewhere), work
// items with the lanes wired to them, and notifications that are told exactly once.
// Before this the ledger knew projects only: who was working where lived in three places that did not agree (the
// agents' own folders, the AgentOps runs folder, Claude Code's session files), and whether a finish had been told
// was kept in memory, so a restart could repeat it or lose it.
//   1. Schema: each new kind of event is accepted as specified and nothing else is.
//   2. Fold: a lane's life from registered to ended; registering twice is harmless; an end is final; a late look is dropped.
//   3. Exactly once: queued and delivered marks are in the journal, so reading it again never queues the same thing twice.
//   4. Items: at most four lanes on one, an agent's "done" is not done, and done needs evidence or the operator.
//   5. Kill and restart: the journal alone gives back the same lanes, items and notifications.
//   6. Reconcile with stand-in probes: a second identical scan writes "the same", not the facts again.
// Run: npm test
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ITEM_CLOSES, ITEM_STATUSES, LANE_ENDS, LANE_KINDS, LANE_STATES, MAX_ITEM_LANES, TTL_MS, TYPES,
  applyEvent, createLedger, emptyState, laneId, newId, newItemId, notifyKey, validateEvent,
} from '../ledger.mjs';

const T = 1_796_000_000_000, MIN = 60_000;
const P = 'p_abc12345', I = 'i_abc12345', L = 'jarvis-agent:acvt';
const DIR = process.platform === 'win32' ? 'C:/work/example' : '/work/example';
const FP = 'ab12cd34ef';
const ev = (type, data, over = {}) => ({ v: 1, id: newId(T), at: T, actor: { kind: 'probe', id: 'lanes' }, type, project: null, ev: { class: 'measured', source: 'jarvis-agents', at: T }, data, ...over });
const operator = (type, data, over = {}) => ev(type, data, { actor: { kind: 'operator', id: 'press' }, ev: { class: 'operator', source: 'trusted-press', at: T }, ...over });
const lane = (over = {}) => ({ lane: L, kind: 'jarvis-agent', title: 'Build the page', launchedBy: 'jarvis', where: { dir: DIR, project: null }, process: { pid: 4242, startedAt: T - 1000 }, item: null, parent: null, engine: 'maker', model: 'some-model', ...over });
const bad = (e, re, what) => { const v = validateEvent(e); assert.equal(v.ok, false, what); assert.match(v.error, re, what); };
const good = (e, what) => assert.deepEqual(validateEvent(e), { ok: true, event: e }, what ?? `${e.type} ${JSON.stringify(e.data).slice(0, 70)}`);

// ---- the constants the spec fixes ----
assert.deepEqual(TYPES, ['project.declared', 'project.updated', 'project.archived', 'project.observed', 'project.probe_failed',
  'item.opened', 'item.status', 'item.owner', 'item.closed', 'lane.registered', 'lane.observed', 'lane.ended', 'lane.adopted', 'lane.usage', 'notify.queued', 'notify.delivered']);
assert.deepEqual(LANE_KINDS, ['jarvis-agent', 'agentops', 'claude-code', 'manual']);
assert.deepEqual(LANE_STATES, ['planned', 'running', 'idle', 'waiting-input', 'blocked', 'stale-process', 'orphaned', 'unknown']);
assert.deepEqual(LANE_ENDS, ['finished', 'failed', 'quota-limited', 'stopped']);
assert.deepEqual(ITEM_STATUSES, ['proposed', 'ready', 'active', 'verifying', 'blocked', 'waiting-operator', 'failed']);
assert.deepEqual(ITEM_CLOSES, ['done', 'cancelled']);
assert.equal(MAX_ITEM_LANES, 4);
assert.equal(laneId('jarvis-agent', 'acvt'), L);
assert.equal(laneId('agentops', 'run 7/x'), 'agentops:run_7_x', 'what an id can not hold is replaced, never passed through');
assert.match(newItemId(), /^i_[0-9a-z]{8}$/);
assert.equal(notifyKey(L, 'finished', FP), `${L}|finished|${FP}`);
assert.equal(TTL_MS.git, 15 * MIN, 'the git look keeps its time-to-live');
for (const s of ['jarvis-agents', 'agentops', 'claude-sessions']) assert.equal(TTL_MS[s], 2 * MIN, `${s}: a registry of processes is current for two minutes`);

// ---------- 1. schema ----------
{
  for (const e of [
    ev('lane.registered', lane()),
    ev('lane.registered', lane({ process: null, engine: null, model: null })),
    ev('lane.registered', lane({ process: { pid: 7, startedAt: null } }), { lane: L }),
    ev('lane.registered', lane({ where: { dir: DIR, project: P }, item: I, parent: 'jarvis-agent:acvs' }), { project: P, item: I, lane: L }),
    ev('lane.adopted', { ...lane({ lane: 'agentops:run-1', kind: 'agentops', launchedBy: 'agentops' }), adoptedFrom: 'agentops-runs' }, { actor: { kind: 'migration', id: 'adopt' }, ev: { class: 'unverified', source: 'agentops', at: T } }),
    ev('lane.observed', { lane: L, state: 'running', detail: {} }),
    ev('lane.observed', { lane: L, state: 'waiting-input', detail: { alive: true, identity: 'unverified', why: 'ask' } }),
    ev('lane.observed', { lane: L, same: true }),
    ev('lane.ended', { lane: L, state: 'finished', evidence: 'agent=done' }),
    ev('lane.ended', { lane: L, state: 'quota-limited', evidence: 'quota=rate_limit' }),
    ev('item.opened', { item: I, title: 'Build the page', stepKey: 'plan:x1:1', project: null, doneWhen: null }),
    ev('item.opened', { item: I, title: 'Build the page', stepKey: null, project: P, doneWhen: 'The page opens in a browser' }, { project: P }),
    ev('item.status', { item: I, status: 'active', evidence: null }),
    ev('item.status', { item: I, status: 'verifying', evidence: 'agent=done' }),
    ev('item.owner', { item: I, lane: L, on: true }),
    ev('item.owner', { item: I, lane: L, on: false }),
    ev('item.closed', { item: I, status: 'done', evidence: 'commit=abc1234' }),
    operator('item.closed', { item: I, status: 'cancelled', evidence: 'operator' }),
    ev('notify.queued', { key: notifyKey(L, 'finished', FP), kind: 'finished', lane: L, subject: 'Build the page', fingerprint: FP }),
    ev('notify.delivered', { key: notifyKey(L, 'finished', FP) }),
  ]) good(e);

  // A lane (and a notification, and an item of the visible to-do) can belong to no project; a project event can not.
  good(ev('lane.registered', lane(), { project: null }), 'a lane may be unassigned');
  good(ev('lane.registered', lane(), { project: P }), 'or carry its project');
  bad(ev('project.updated', { name: 'x' }, { project: null, actor: { kind: 'operator', id: 'press' }, ev: { class: 'operator', source: 'trusted-press', at: T } }), /project must be a minted project id/, 'a project event still needs its project');
  bad(ev('lane.registered', lane(), { project: 'jarvis' }), /project/, 'a project id that was not minted');
  bad(ev('lane.registered', lane(), { item: 'step-1' }), /item/, 'an item id that was not minted');
  bad(ev('lane.registered', lane(), { lane: 'acvt' }), /lane/, 'a lane id without its kind');
  bad(ev('lane.registered', lane(), { lane: 'jarvis-agent:other' }), /different lanes/, "the event's lane and its data must be the same lane");
  bad(ev('item.status', { item: I, status: 'active', evidence: null }, { item: 'i_zzzzzzzz' }), /different items/, "the event's item and its data must be the same item");

  // Unknown fields are refused, at every level.
  bad(ev('lane.registered', { ...lane(), commandLine: 'node x.js --token abc' }), /commandLine/, 'a command line has nowhere to go');
  bad(ev('lane.registered', lane({ where: { dir: DIR, project: null, files: ['a.txt'] } })), /where/, 'nor have file names');
  bad(ev('lane.registered', lane({ process: { pid: 1, startedAt: T, cmd: 'x' } })), /process/);
  bad(ev('lane.observed', { lane: L, state: 'running', detail: { lastLine: 'npm test' } }), /lastLine/, 'what a lane printed is never kept');
  bad(ev('lane.observed', { lane: L, state: 'running', detail: {}, extra: 1 }), /extra/);
  bad(ev('lane.ended', { lane: L, state: 'finished', evidence: 'agent=done', report: 'long text' }), /report/);
  bad(ev('item.opened', { item: I, title: 'x', stepKey: null, project: null, doneWhen: null, files: [] }), /files/);
  bad(ev('item.owner', { item: I, lane: L, on: true, why: 'x' }), /why/);
  bad(ev('notify.queued', { key: notifyKey(L, 'finished', FP), kind: 'finished', lane: L, subject: 's', fingerprint: FP, text: 'x' }), /text/);
  bad(ev('notify.delivered', { key: notifyKey(L, 'finished', FP), at: T }), /at/);

  // Each field is what the spec says it is.
  bad(ev('lane.registered', lane({ kind: 'agentops' })), /kind/, "kind is the first part of the lane's id");
  bad(ev('lane.registered', lane({ title: 't'.repeat(81) })), /title/, 'a title over 80 characters');
  bad(ev('lane.registered', lane({ launchedBy: 'someone' })), /launchedBy/);
  bad(ev('lane.registered', lane({ where: { dir: '', project: null } })), /where/);
  bad(ev('lane.registered', lane({ process: { pid: 0, startedAt: T } })), /process/);
  bad(ev('lane.registered', (({ model, ...rest }) => rest)(lane())), /engine and model/, 'a field left out is not the same as null');
  bad(ev('lane.adopted', lane()), /adoptedFrom/, 'an adopted lane says what it was adopted from');
  bad(ev('lane.adopted', { ...lane(), adoptedFrom: 'agents-folder' }), /unverified/, 'adopted history is at best unverified');
  bad(ev('lane.observed', { lane: L, state: 'finished', detail: {} }), /lane\.ended/, 'an end is its own event, never an observation');
  bad(ev('lane.observed', { lane: L, state: 'running' }), /detail/);
  bad(ev('lane.observed', { lane: L, state: 'running', detail: { identity: 'sure' } }), /identity/);
  bad(ev('lane.observed', { lane: L, same: true, state: 'running' }), /same/);
  bad(ev('lane.ended', { lane: L, state: 'running', evidence: 'x' }), /state/);
  bad(ev('lane.ended', { lane: L, state: 'failed', evidence: 'rm -rf C:\\work' }), /evidence/, 'evidence is a short label: a command line or a path does not fit');
  bad(ev('lane.ended', { lane: L, state: 'failed', evidence: 'notes/secret plan.txt' }), /evidence/);
  bad(ev('item.opened', { item: I, title: '', stepKey: null, project: null, doneWhen: null }), /title/);
  bad(ev('item.opened', { item: I, title: 'x', stepKey: null, project: P, doneWhen: null }), /project/, "the item's project is the event's project");
  bad(ev('item.status', { item: I, status: 'done', evidence: 'x' }), /item\.closed/, 'done is a closing, never a status');
  bad(ev('item.closed', { item: I, status: 'verifying', evidence: 'x' }), /status/);
  bad(ev('item.closed', { item: I, status: 'done', evidence: null }), /evidence/, 'a closing always says on what evidence');
  bad(ev('item.owner', { item: I, lane: L, on: 'yes' }), /on/);
  bad(ev('notify.queued', { key: 'something', kind: 'finished', lane: L, subject: 's', fingerprint: FP }), /key/, 'the key is the lane, the kind and the fingerprint, and nothing else');
  bad(ev('notify.queued', { key: notifyKey(L, 'finished', 'xyz'), kind: 'finished', lane: L, subject: 's', fingerprint: 'xyz' }), /fingerprint/);
  console.log('ledger lanes: schema passed');
}

// ---------- 2. fold: a lane's life ----------
{
  const s = emptyState();
  assert.deepEqual([s.lanes, s.items, s.notifications], [{}, {}, {}], 'the new tables stand beside the projects');
  applyEvent(s, ev('lane.registered', lane()));
  let l = s.lanes[L];
  assert.deepEqual([l.id, l.kind, l.title, l.launchedBy, l.state, l.item, l.adopted, l.ended], [L, 'jarvis-agent', 'Build the page', 'jarvis', 'planned', null, false, null], 'registered: planned until it is seen doing something');
  assert.deepEqual([l.where, l.process, l.registered], [{ dir: DIR, project: null }, { pid: 4242, startedAt: T - 1000 }, { class: 'measured', source: 'jarvis-agents' }]);

  // Registering twice is harmless: the first record stands, and it is not an error.
  applyEvent(s, ev('lane.registered', lane({ title: 'Another title' })));
  assert.equal(s.lanes[L].title, 'Build the page');
  assert.deepEqual([Object.keys(s.lanes).length, s.counts.rejected], [1, 0], 'ignored, not refused');

  applyEvent(s, ev('lane.observed', { lane: L, state: 'running', detail: { alive: true } }, { ev: { class: 'measured', source: 'jarvis-agents', at: T + MIN } }));
  l = s.lanes[L];
  assert.deepEqual([l.state, l.stateAt, l.observed['jarvis-agents'].changedAt], ['running', T + MIN, T + MIN]);
  // "The same": the look is newer, the facts and when they last changed are not.
  applyEvent(s, ev('lane.observed', { lane: L, same: true }, { ev: { class: 'measured', source: 'jarvis-agents', at: T + 3 * MIN } }));
  assert.deepEqual([l.state, l.stateAt, l.observed['jarvis-agents'].at, l.observed['jarvis-agents'].changedAt, l.observed['jarvis-agents'].detail], ['running', T + 3 * MIN, T + 3 * MIN, T + MIN, { alive: true }]);
  // A late look (older than the one held for its source) is dropped and counted.
  applyEvent(s, ev('lane.observed', { lane: L, state: 'idle', detail: {} }, { ev: { class: 'measured', source: 'jarvis-agents', at: T + 2 * MIN } }));
  assert.deepEqual([l.state, s.counts.late], ['running', 1], 'the newer look stands');
  // Another source's newer look is the lane's state; an older one from it is not.
  applyEvent(s, ev('lane.observed', { lane: L, state: 'stale-process', detail: { why: 'no-output' } }, { ev: { class: 'measured', source: 'process', at: T + 4 * MIN } }));
  assert.equal(l.state, 'stale-process');
  applyEvent(s, ev('lane.observed', { lane: L, state: 'waiting-input', detail: { why: 'ask' } }, { ev: { class: 'measured', source: 'jarvis-agents', at: T + 5 * MIN } }));
  assert.deepEqual([l.state, l.stateAt], ['waiting-input', T + 5 * MIN]);
  // "The same" with nothing on record for that source confirms nothing.
  applyEvent(s, ev('lane.observed', { lane: L, same: true }, { ev: { class: 'measured', source: 'agentops', at: T + 6 * MIN } }));
  assert.match(s.rejected.at(-1).why, /nothing on record to confirm/);
  // A lane nobody registered.
  applyEvent(s, ev('lane.observed', { lane: 'agentops:nope', state: 'running', detail: {} }));
  assert.match(s.rejected.at(-1).why, /no such lane/);
  assert.equal(s.rejected.at(-1).lane, 'agentops:nope', 'what was refused says which lane it was about');

  // The end, and it is final.
  let refused = s.counts.rejected, late = s.counts.late;
  applyEvent(s, ev('lane.ended', { lane: L, state: 'finished', evidence: 'agent=done' }, { ev: { class: 'measured', source: 'jarvis-agents', at: T + 10 * MIN } }));
  assert.deepEqual([l.state, l.stateAt, l.ended.state, l.ended.evidence, l.ended.at, l.ended.class], ['finished', T + 10 * MIN, 'finished', 'agent=done', T + 10 * MIN, 'measured']);
  // Seen running after it ended: refused and counted, and nothing changes (finished never goes back to running).
  applyEvent(s, ev('lane.observed', { lane: L, state: 'running', detail: {} }, { ev: { class: 'measured', source: 'jarvis-agents', at: T + 11 * MIN } }));
  assert.deepEqual([l.state, s.counts.rejected], ['finished', refused + 1]);
  assert.match(s.rejected.at(-1).why, /ended as finished.*final/);
  // A look from before the end that is written after it: late, dropped, nothing changes.
  applyEvent(s, ev('lane.observed', { lane: L, state: 'running', detail: {} }, { ev: { class: 'measured', source: 'process', at: T + 9 * MIN } }));
  assert.deepEqual([l.state, s.counts.late, s.counts.rejected], ['finished', late + 1, refused + 1]);
  // The same end again is harmless; another end is refused.
  applyEvent(s, ev('lane.ended', { lane: L, state: 'finished', evidence: 'agent=done' }, { ev: { class: 'measured', source: 'jarvis-agents', at: T + 12 * MIN } }));
  assert.deepEqual([l.ended.at, s.counts.rejected], [T + 10 * MIN, refused + 1]);
  applyEvent(s, ev('lane.ended', { lane: L, state: 'failed', evidence: 'exit=1' }, { ev: { class: 'measured', source: 'jarvis-agents', at: T + 13 * MIN } }));
  assert.deepEqual([l.state, s.counts.rejected], ['finished', refused + 2]);

  // Adopted history: on record as adopted, unknown until its end is written.
  const A = 'agentops:run-1';
  applyEvent(s, ev('lane.adopted', { ...lane({ lane: A, kind: 'agentops', launchedBy: 'agentops', process: null }), adoptedFrom: 'agentops-runs' }, { actor: { kind: 'migration', id: 'adopt' }, ev: { class: 'unverified', source: 'agentops', at: T } }));
  assert.deepEqual([s.lanes[A].adopted, s.lanes[A].adoptedFrom, s.lanes[A].state, s.lanes[A].registered.class], [true, 'agentops-runs', 'unknown', 'unverified']);
  applyEvent(s, ev('lane.ended', { lane: A, state: 'stopped', evidence: 'status=stopped' }, { ev: { class: 'unverified', source: 'agentops', at: T } }));
  assert.deepEqual([s.lanes[A].state, s.lanes[A].ended.class], ['stopped', 'unverified'], 'its outcome is as well known as its evidence');

  // A lane that names a project or an item must name one that is on record.
  applyEvent(s, ev('lane.registered', lane({ lane: 'manual:x', kind: 'manual', where: { dir: DIR, project: P } }), { project: P }));
  assert.match(s.rejected.at(-1).why, /no such project/);
  applyEvent(s, ev('lane.registered', lane({ lane: 'manual:x', kind: 'manual', item: I })));
  assert.match(s.rejected.at(-1).why, /no such item/);
  assert.ok(!s.lanes['manual:x']);
  console.log('ledger lanes: fold passed');
}

// ---------- 3. exactly once ----------
{
  const where = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ledger-notify-')));
  try {
    let now = T;
    const ledger = createLedger({ dir: where, now: () => now });
    const add = (type, data, over = {}) => ledger.append({ actor: { kind: 'probe', id: 'lanes' }, type, project: null, ev: { class: 'measured', source: 'jarvis-agents' }, data, ...over });
    add('lane.registered', lane());
    add('lane.ended', { lane: L, state: 'finished', evidence: 'agent=done' });
    const key = notifyKey(L, 'finished', FP);
    add('notify.queued', { key, kind: 'finished', lane: L, subject: 'Build the page', fingerprint: FP });
    assert.deepEqual(ledger.notifications(), [{ key, kind: 'finished', lane: L, subject: 'Build the page', fingerprint: FP, queuedAt: T, deliveredAt: null }]);
    // Queued again (the same transition seen again): nothing new, not an error.
    now = T + MIN;
    add('notify.queued', { key, kind: 'finished', lane: L, subject: 'Build the page', fingerprint: FP });
    assert.deepEqual([ledger.notifications().length, ledger.notifications()[0].queuedAt, ledger.health().rejected], [1, T, 0]);
    now = T + 2 * MIN;
    add('notify.delivered', { key });
    assert.equal(ledger.notifications()[0].deliveredAt, T + 2 * MIN);
    // Read again from the journal by another process: delivered stays delivered, and the same key does not queue again.
    const again = createLedger({ dir: where, now: () => now });
    assert.deepEqual(again.notifications().map((n) => [n.key, n.deliveredAt]), [[key, T + 2 * MIN]]);
    again.append({ actor: { kind: 'probe', id: 'lanes' }, type: 'notify.queued', project: null, ev: { class: 'measured', source: 'jarvis-agents' }, data: { key, kind: 'finished', lane: L, subject: 'Build the page', fingerprint: FP } });
    assert.deepEqual(again.notifications().map((n) => [n.key, n.deliveredAt]), [[key, T + 2 * MIN]], 'told once: not queued again after a restart');
    now = T + 3 * MIN;
    again.append({ actor: { kind: 'probe', id: 'lanes' }, type: 'notify.delivered', project: null, ev: { class: 'measured', source: 'jarvis-agents' }, data: { key } });
    assert.equal(again.notifications()[0].deliveredAt, T + 2 * MIN, 'delivered twice is delivered once: the first mark stands');
    // New evidence for the same subject is a new notification.
    const key2 = notifyKey(L, 'finished', 'ffee001122');
    again.append({ actor: { kind: 'probe', id: 'lanes' }, type: 'notify.queued', project: null, ev: { class: 'measured', source: 'jarvis-agents' }, data: { key: key2, kind: 'finished', lane: L, subject: 'Build the page', fingerprint: 'ffee001122' } });
    assert.deepEqual(again.notifications().map((n) => [n.key, n.deliveredAt != null]), [[key, true], [key2, false]]);
    // A delivered mark for something never queued, and a notification about a lane nobody registered: refused.
    again.append({ actor: { kind: 'probe', id: 'lanes' }, type: 'notify.delivered', project: null, ev: { class: 'measured', source: 'jarvis-agents' }, data: { key: notifyKey(L, 'failed', FP) } });
    assert.match(again.health().rejectedLast.at(-1).why, /never queued/);
    again.append({ actor: { kind: 'probe', id: 'lanes' }, type: 'notify.queued', project: null, ev: { class: 'measured', source: 'jarvis-agents' }, data: { key: notifyKey('agentops:nope', 'failed', FP), kind: 'failed', lane: 'agentops:nope', subject: 's', fingerprint: FP } });
    assert.match(again.health().rejectedLast.at(-1).why, /no such lane/);
  } finally { fs.rmSync(where, { recursive: true, force: true, maxRetries: 5 }); }
  console.log('ledger lanes: exactly once passed');
}

// ---------- 4. items ----------
{
  const s = emptyState();
  const lanes = ['a1', 'a2', 'a3', 'a4', 'a5'].map((x) => laneId('jarvis-agent', x));
  for (const id of lanes) applyEvent(s, ev('lane.registered', lane({ lane: id })));
  applyEvent(s, ev('item.opened', { item: I, title: 'Build the page', stepKey: 'plan:x1:1', project: null, doneWhen: null }));
  let it = s.items[I];
  assert.deepEqual([it.id, it.title, it.stepKey, it.project, it.status, it.lanes, it.closed], [I, 'Build the page', 'plan:x1:1', null, 'proposed', [], null]);
  applyEvent(s, ev('item.opened', { item: I, title: 'Again', stepKey: null, project: null, doneWhen: null }));
  assert.match(s.rejected.at(-1).why, /already opened/);
  assert.equal(s.items[I].title, 'Build the page');

  // Lanes wired to it, one event per lane; the fifth is refused.
  for (const id of lanes.slice(0, 4)) applyEvent(s, ev('item.owner', { item: I, lane: id, on: true }));
  assert.deepEqual(it.lanes, lanes.slice(0, 4));
  assert.ok(lanes.slice(0, 4).every((id) => s.lanes[id].item === I), 'each wired lane says which item it serves');
  let refused = s.counts.rejected;
  applyEvent(s, ev('item.owner', { item: I, lane: lanes[4], on: true }));
  assert.deepEqual([it.lanes.length, s.counts.rejected, s.lanes[lanes[4]].item], [4, refused + 1, null]);
  assert.match(s.rejected.at(-1).why, /at most 4 lanes/);
  applyEvent(s, ev('item.owner', { item: I, lane: lanes[0], on: true }));
  assert.deepEqual([it.lanes.length, s.counts.rejected], [4, refused + 1], 'wired twice is wired once');
  applyEvent(s, ev('item.owner', { item: I, lane: lanes[0], on: false }));
  assert.deepEqual([it.lanes, s.lanes[lanes[0]].item], [lanes.slice(1, 4), null], 'unwired');
  applyEvent(s, ev('item.owner', { item: I, lane: lanes[4], on: true }));
  assert.equal(it.lanes.length, 4, 'and there is room for another');
  applyEvent(s, ev('item.owner', { item: I, lane: 'agentops:nope', on: true }));
  assert.match(s.rejected.at(-1).why, /no such lane/);

  // Its status follows the table; a move outside it is refused and said.
  applyEvent(s, ev('item.status', { item: I, status: 'active', evidence: null }));
  assert.equal(it.status, 'active');
  refused = s.counts.rejected;
  applyEvent(s, ev('item.status', { item: I, status: 'proposed', evidence: null }));
  assert.deepEqual([it.status, s.counts.rejected], ['active', refused + 1]);
  assert.match(s.rejected.at(-1).why, /does not go from active to proposed/);
  // An agent saying "done": verifying, never done.
  const agentSays = { actor: { kind: 'agent', id: 'acvt' }, ev: { class: 'unverified', source: 'jarvis-agents', at: T } };
  applyEvent(s, ev('item.status', { item: I, status: 'verifying', evidence: 'agent=done' }, agentSays));
  assert.deepEqual([it.status, it.evidence], ['verifying', 'agent=done']);
  applyEvent(s, ev('item.closed', { item: I, status: 'done', evidence: 'agent=done' }, agentSays));
  assert.deepEqual([it.status, it.closed], ['verifying', null], "an agent's word does not close it");
  assert.match(s.rejected.at(-1).why, /measured evidence or the operator/);
  applyEvent(s, ev('item.closed', { item: I, status: 'done', evidence: 'inferred' }, { ev: { class: 'inferred', source: 'rule', at: T } }));
  assert.equal(it.closed, null, 'nor does an inference');
  // Measured evidence closes it.
  applyEvent(s, ev('item.closed', { item: I, status: 'done', evidence: 'commit=abc1234' }, { ev: { class: 'measured', source: 'git', at: T + MIN } }));
  assert.deepEqual([it.status, it.closed.status, it.closed.evidence, it.closed.class, it.closed.at], ['done', 'done', 'commit=abc1234', 'measured', T + MIN]);
  // And a closed item stays closed.
  refused = s.counts.rejected;
  applyEvent(s, ev('item.status', { item: I, status: 'active', evidence: null }));
  applyEvent(s, ev('item.owner', { item: I, lane: lanes[0], on: true }));
  assert.deepEqual([it.status, s.counts.rejected], ['done', refused + 2]);
  assert.match(s.rejected.at(-1).why, /closed/);

  // The operator's own word closes one too, and anyone may cancel.
  const I2 = 'i_bbbbbbbb', I3 = 'i_cccccccc';
  applyEvent(s, ev('item.opened', { item: I2, title: 'Second', stepKey: null, project: null, doneWhen: null }));
  applyEvent(s, operator('item.closed', { item: I2, status: 'done', evidence: 'operator' }));
  assert.deepEqual([s.items[I2].status, s.items[I2].closed.class], ['done', 'operator']);
  applyEvent(s, ev('item.opened', { item: I3, title: 'Third', stepKey: null, project: null, doneWhen: null }));
  applyEvent(s, ev('item.closed', { item: I3, status: 'cancelled', evidence: 'skipped' }, agentSays));
  assert.equal(s.items[I3].status, 'cancelled');
  applyEvent(s, ev('item.status', { item: 'i_nopenope', status: 'active', evidence: null }));
  assert.match(s.rejected.at(-1).why, /no such item/);
  assert.equal(s.rejected.at(-1).item, 'i_nopenope');
  console.log('ledger lanes: items passed');
}

// ---------- 4b. a lane serves one open item at a time ----------
// Regression (1 Dec, independent review): the fold let one lane be wired to several open items while it kept a
// single "the item this lane serves" on the lane. When the lane ended only the item wired last was settled; the
// first stayed active for good. The rule is in the fold itself, so a writer that skips lanes.mjs can not get round it.
{
  const s = emptyState();
  const A = laneId('jarvis-agent', 'b1'), B = laneId('jarvis-agent', 'b2');
  const I1 = 'i_11111111', I2 = 'i_22222222', I3 = 'i_33333333';
  for (const id of [A, B]) applyEvent(s, ev('lane.registered', lane({ lane: id })));
  for (const [id, title] of [[I1, 'First step'], [I2, 'Second step'], [I3, 'Third step']]) applyEvent(s, ev('item.opened', { item: id, title, stepKey: null, project: null, doneWhen: null }));
  const serves = (id) => Object.values(s.items).filter((i) => !i.closed && i.lanes.includes(id)).map((i) => i.id);
  applyEvent(s, ev('item.owner', { item: I1, lane: A, on: true }));
  const refused = s.counts.rejected;
  // Wired to a second open item: refused and said, and nothing changes.
  applyEvent(s, ev('item.owner', { item: I2, lane: A, on: true }));
  assert.deepEqual([s.items[I1].lanes, s.items[I2].lanes, s.lanes[A].item, s.counts.rejected], [[A], [], I1, refused + 1], 'one lane, one open item');
  assert.match(s.rejected.at(-1).why, /already serves another open item \(i_11111111\).*one open item at a time/);
  assert.deepEqual([s.rejected.at(-1).lane, s.rejected.at(-1).item], [A, I2], 'what was refused says which lane and which item');
  assert.deepEqual(serves(A), [I1]);
  // Unwired there first, then wired here: accepted.
  applyEvent(s, ev('item.owner', { item: I1, lane: A, on: false }));
  applyEvent(s, ev('item.owner', { item: I2, lane: A, on: true }));
  assert.deepEqual([s.items[I1].lanes, s.items[I2].lanes, s.lanes[A].item, s.counts.rejected], [[], [A], I2, refused + 1]);
  // Unwiring it from an item it does not serve changes nothing, and does not free it.
  applyEvent(s, ev('item.owner', { item: I1, lane: A, on: false }));
  assert.deepEqual([s.items[I2].lanes, s.lanes[A].item], [[A], I2]);
  // Its item closes: the lane is free for another with no unwiring, and the closed item keeps its history.
  applyEvent(s, ev('item.closed', { item: I2, status: 'cancelled', evidence: 'skipped' }));
  applyEvent(s, ev('item.owner', { item: I3, lane: A, on: true }));
  assert.deepEqual([s.items[I3].lanes, s.lanes[A].item, s.items[I2].lanes, s.counts.rejected], [[A], I3, [A], refused + 1]);
  assert.deepEqual(serves(A), [I3]);
  // A lane registered as serving an item is wired to it by the same rules: the lane and the item both say so.
  const C = laneId('manual', 'c1'), D = laneId('manual', 'd1'), E = laneId('manual', 'e1');
  applyEvent(s, ev('lane.registered', lane({ lane: C, kind: 'manual', launchedBy: 'operator', item: I1 }), { item: I1, lane: C }));
  assert.deepEqual([s.lanes[C].item, s.items[I1].lanes], [I1, [C]]);
  applyEvent(s, ev('lane.registered', lane({ lane: D, kind: 'manual', launchedBy: 'operator', item: I2 }), { item: I2, lane: D }));
  assert.ok(!s.lanes[D], 'registered as serving a closed item: refused');
  assert.match(s.rejected.at(-1).why, /closed/);
  for (const x of ['f1', 'f2', 'f3']) applyEvent(s, ev('lane.registered', lane({ lane: laneId('manual', x), kind: 'manual', launchedBy: 'operator', item: I1 })));
  applyEvent(s, ev('lane.registered', lane({ lane: E, kind: 'manual', launchedBy: 'operator', item: I1 })));
  assert.deepEqual([!!s.lanes[E], s.items[I1].lanes.length], [false, MAX_ITEM_LANES], 'registered as the fifth lane of an item: refused');
  assert.match(s.rejected.at(-1).why, /at most 4 lanes/);
  // Whatever was tried: at most one open item names a lane, and it is the one the lane names.
  for (const l of Object.values(s.lanes)) {
    const open = serves(l.id);
    assert.ok(open.length <= 1, `${l.id} serves ${open.length} open items`);
    assert.equal(open[0] ?? null, l.item && !s.items[l.item].closed ? l.item : null, `${l.id}: the lane and the items agree`);
  }
  console.log('ledger lanes: one open item per lane passed');
}

// ---------- 5. kill and restart ----------
{
  const where = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ledger-lanes-restart-')));
  try {
    let now = T;
    const ledger = createLedger({ dir: where, now: () => now });
    const add = (type, data, over = {}) => { now += 1000; return ledger.append({ actor: { kind: 'probe', id: 'lanes' }, type, project: null, ev: { class: 'measured', source: 'jarvis-agents' }, data, ...over }); };
    const L2 = 'claude-code:11111111-2222-3333-4444-555555555555';
    add('lane.registered', lane());
    add('lane.registered', lane({ lane: L2, kind: 'claude-code', launchedBy: 'unknown', engine: 'claude-code', model: null }), { ev: { class: 'measured', source: 'claude-sessions' } });
    add('item.opened', { item: I, title: 'Build the page', stepKey: 'plan:x1:1', project: null, doneWhen: null });
    add('item.owner', { item: I, lane: L, on: true });
    add('item.owner', { item: I, lane: L2, on: true });
    add('item.status', { item: I, status: 'active', evidence: null });
    add('lane.observed', { lane: L, state: 'running', detail: { alive: true } });
    add('lane.observed', { lane: L2, state: 'idle', detail: { alive: true, identity: 'unverified' } }, { ev: { class: 'measured', source: 'claude-sessions' } });
    add('lane.ended', { lane: L, state: 'finished', evidence: 'agent=done' });
    add('item.status', { item: I, status: 'verifying', evidence: 'agent=done' }, { ev: { class: 'unverified', source: 'jarvis-agents' } });
    const key = notifyKey(L, 'finished', FP);
    add('notify.queued', { key, kind: 'finished', lane: L, subject: 'Build the page', fingerprint: FP });
    const written = add('lane.observed', { lane: L2, same: true }, { ev: { class: 'measured', source: 'claude-sessions' } });
    assert.ok(!('item' in written) && !('lane' in written), 'an event carries its item and lane ids only when it was given them');
    const before = { lanes: ledger.lanes(), items: ledger.items(), notifications: ledger.notifications(), health: ledger.health() };
    assert.deepEqual([before.lanes.length, before.items.length, before.notifications.length, before.health.rejected], [2, 1, 1, 0]);
    assert.deepEqual(before.lanes.map((l) => [l.id, l.state, l.item]), [[L, 'finished', I], [L2, 'idle', I]]);
    assert.deepEqual([before.items[0].status, before.items[0].lanes], ['verifying', [L, L2]]);
    await ledger.saveSnapshot();

    // Killed in the middle of a write: the last line is cut short, as a crash leaves it.
    const file = path.join(where, fs.readdirSync(where).find((f) => f.endsWith('.jsonl')));
    fs.appendFileSync(file, '{"v":1,"id":"0000000000aaaa","at":1,"type":"lane.ended","data":{"lane":"jarvis-ag');
    // From the journal alone (the snapshot thrown away): the same lanes, items and notifications.
    fs.rmSync(path.join(where, 'snapshot.json'));
    const cold = createLedger({ dir: where, now: () => now });
    assert.deepEqual({ lanes: cold.lanes(), items: cold.items(), notifications: cold.notifications() }, { lanes: before.lanes, items: before.items, notifications: before.notifications });
    assert.equal(cold.health().snapshot, 'none');
    // The next event starts on a line of its own, and the damaged one is counted once it is finished by that newline.
    now += 1000;
    cold.append({ actor: { kind: 'probe', id: 'lanes' }, type: 'notify.delivered', project: null, ev: { class: 'measured', source: 'jarvis-agents' }, data: { key } });
    assert.deepEqual([cold.notifications()[0].deliveredAt, cold.health().badLines], [now, 1]);

    // From a snapshot: believed, and the same again. One written before lanes existed (no such tables) is not.
    await cold.saveSnapshot();
    const warm = createLedger({ dir: where, now: () => now });
    assert.deepEqual([warm.health().snapshot, warm.lanes(), warm.items(), warm.notifications()], ['used', cold.lanes(), cold.items(), cold.notifications()]);
    const snapFile = path.join(where, 'snapshot.json');
    const snap = JSON.parse(fs.readFileSync(snapFile, 'utf8'));
    for (const k of ['lanes', 'items', 'notifications']) delete snap.state[k];
    // Its own checksum is right (as the earlier version wrote it), so only the missing tables can be the reason.
    snap.sum = createHash('sha256').update(JSON.stringify({ files: snap.files, state: snap.state, bad: snap.bad, badCount: snap.badCount })).digest('hex');
    fs.writeFileSync(snapFile, JSON.stringify(snap));
    const older = createLedger({ dir: where, now: () => now });
    assert.deepEqual([older.health().snapshot, older.lanes().length, older.items().length, older.notifications().length], ['ignored', 2, 1, 1], 'a snapshot without the new tables is thrown away and the journal is read');
  } finally { fs.rmSync(where, { recursive: true, force: true, maxRetries: 5 }); }
  console.log('ledger lanes: kill and restart passed');
}

// ---------- 6. reconcile with stand-in probes ----------
{
  const { createLanes } = await import('../lanes.mjs');
  const where = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ledger-lanes-scan-')));
  try {
    let now = T;
    const ledger = createLedger({ dir: where, now: () => now });
    const seen = { agents: [], agentops: [], sessions: [] }, logged = [];
    const view = (over = {}) => ({ id: L, kind: 'jarvis-agent', title: 'Build the page', launchedBy: 'jarvis', dir: DIR, process: null, engine: 'maker', model: null, parent: null, source: 'jarvis-agents', cls: 'measured', state: 'running', detail: { alive: true }, ...over });
    const lanes = createLanes({
      ledger, now: () => now, log: (kind, data) => logged.push([kind, data]),
      probes: { agents: async () => ({ ok: true, views: seen.agents }), agentops: async () => ({ ok: true, views: seen.agentops }), sessions: async () => ({ ok: true, views: seen.sessions }) },
    });
    const journal = () => fs.readdirSync(where).filter((f) => f.endsWith('.jsonl')).flatMap((f) => fs.readFileSync(path.join(where, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));

    seen.agents = [view()];
    let r = await lanes.reconcile();
    assert.deepEqual(journal().map((e) => [e.type, e.ev.class, e.ev.source]), [['lane.registered', 'measured', 'jarvis-agents'], ['lane.observed', 'measured', 'jarvis-agents']]);
    assert.deepEqual(journal()[1].data, { lane: L, state: 'running', detail: { alive: true } });
    assert.deepEqual([r.lanes, r.registered, r.observed, r.same, r.ended], [1, 1, 1, 0, 0]);

    // The second identical scan: the look is recorded, the facts are not written again.
    now += 15 * MIN;
    r = await lanes.reconcile();
    assert.equal(journal().length, 3);
    assert.deepEqual([journal()[2].type, journal()[2].data, journal()[2].ev.at], ['lane.observed', { lane: L, same: true }, now]);
    assert.deepEqual([r.registered, r.observed, r.same], [0, 0, 1]);
    assert.deepEqual([ledger.lanes()[0].state, ledger.lanes()[0].stateAt], ['running', now], 'and the knowledge is fresh again');
    // Measured: 260 bytes for this lane (the facts themselves, with their detail, are longer and grow with it).
    assert.ok(Buffer.byteLength(JSON.stringify(journal()[2])) <= 300, `a look that found nothing new is a short line: ${Buffer.byteLength(JSON.stringify(journal()[2]))} bytes`);

    // Something changed: the facts are written.
    seen.agents = [view({ state: 'waiting-input', detail: { alive: true, why: 'ask' } })];
    now += 15 * MIN;
    await lanes.reconcile();
    assert.deepEqual(journal().at(-1).data, { lane: L, state: 'waiting-input', detail: { alive: true, why: 'ask' } });
    // One line in the log per cycle, and nothing thrown at the caller whatever a probe does.
    assert.equal(logged.filter(([kind]) => kind === 'ledger_lanes').length, 3);
    const broken = createLanes({ ledger, now: () => now, log: (kind, data) => logged.push([kind, data]), probes: { agents: async () => { throw new Error('the manager fell over'); }, agentops: async () => ({ ok: false, error: 'runs folder unreadable' }), sessions: async () => ({ ok: true, views: [] }) } });
    const size = journal().length;
    r = await broken.reconcile();
    assert.deepEqual([r.failed, journal().length, ledger.lanes()[0].state], [2, size, 'waiting-input'], 'a probe that fails writes nothing and what was last seen stays');
  } finally { fs.rmSync(where, { recursive: true, force: true, maxRetries: 5 }); }
  console.log('ledger lanes: reconcile passed');
}
