// T1 Goal Lock core tests (B1-B5, M1-M8): append-only journal, replay/quarantine/corrupt,
// closed 16-state machine, R-ID/R-ORACLE, trusted single-use card guard, and tools.mjs click block.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_EVENT_BYTES,
  STATES,
  TRANSITIONS,
  canonicalJson,
  createGoalLock,
  mintJobId,
  oracleHash,
  turnId,
} from '../goallock.mjs';

const TMP_ROOTS = [];
function makeTempDataDir(prefix = 'goallock-t1-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_ROOTS.push(dir);
  return dir;
}
process.on('exit', () => {
  for (const d of TMP_ROOTS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

// Register a temp .mjs fake hands helper before importing tools.mjs so act_in_app & draw(type) run end-to-end.
const FAKE_HANDS_DIR = makeTempDataDir('goallock-hands-');
const FAKE_HANDS_FILE = path.join(FAKE_HANDS_DIR, 'fake-hands.mjs');
fs.writeFileSync(
  FAKE_HANDS_FILE,
  [
    'const cmd = process.argv[2];',
    "if (cmd === 'find-text') console.log(JSON.stringify({ ok: true, matches: [{ text: 'Confirm', bounds: [10, 10, 80, 30], role: 'textField' }] }));",
    "else if (cmd === 'locate') console.log(JSON.stringify({ ok: true, window: { id: 1, app: 'TestApp', title: 'Test', bounds: [0, 0, 800, 600] } }));",
    "else if (cmd === 'act') console.log(JSON.stringify({ ok: true, done: ['ok'], window: { id: 1, app: 'TestApp', title: 'Test', bounds: [0, 0, 800, 600] }, controls: [], texts: [] }));",
    'else console.log(JSON.stringify({ ok: true }));',
  ].join('\n'),
  'utf8',
);
process.env.JARVIS_HANDS = FAKE_HANDS_FILE;
const { createTools } = await import('../tools.mjs');

function walkFiles(dir) {
  const out = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

const SAMPLE_ORACLE = Object.freeze({
  goalSentence: 'Fix auth token refresh race so concurrent calls never double-refresh.',
  command: 'node test/auth-race.test.mjs',
  expected: 'exit 0; 0 failures',
  cwd: 'C:\\work\\repo',
  targetType: 'git',
});

function driveToAwaitingCloseout(gl, jobId, oracle = SAMPLE_ORACLE) {
  const lockCard = gl.issueCard(jobId, 'goal_lock', { payload: { oracle } });
  gl.resolveCard({ cardId: lockCard.cardId, nonce: lockCard.nonce, choice: 'confirm', trusted: true });
  gl.transition(jobId, 'waking_jarvis', { type: 'wake.started', data: { wakeId: 'w1' } });
  gl.transition(jobId, 'dispatched_cli', { type: 'turn.dispatched', data: { turnId: turnId(jobId, 1), origin: 'devin-cli' } });
  gl.transition(jobId, 'running_turn', { type: 'turn.adopted', data: { turnId: turnId(jobId, 1), native: 'dev-1' } });
  gl.transition(jobId, 'turn_ended', { type: 'turn.ended', data: { outcome: 'DONE' } });
  gl.transition(jobId, 'post_turn_eval', { type: 'eval.started' });
  gl.transition(jobId, 'review_pending', { type: 'review.queued' });
  gl.transition(jobId, 'waking_jarvis', { type: 'wake.started', data: { wakeId: 'w2' } });
  gl.transition(jobId, 'review_running', { type: 'review.dispatched', data: { turnId: turnId(jobId, 2) } });
  gl.transition(jobId, 'accept_running', { type: 'accept.started', data: { verdict: 'INSTALL' } });
  gl.transition(jobId, 'awaiting_closeout_card', { type: 'accept.passed', data: { exitCode: 0, matchedExpected: true } });
}

// =========================================================================
// B1: Required dataDir, append-only journal, replay, quarantine, corrupt
// =========================================================================
{
  assert.throws(() => createGoalLock(), /dataDir/i, 'dataDir is required');
  assert.throws(() => createGoalLock({}), /dataDir/i, 'empty options without dataDir throws');
  assert.throws(() => createGoalLock({ dataDir: '   ' }), /dataDir/i, 'blank dataDir throws');

  const dataDir = makeTempDataDir();
  const gl = createGoalLock({ dataDir });
  const job = gl.createJob({ slug: 'auth-race', projectRoot: 'C:\\work\\repo' });

  const jobsDir = path.join(dataDir, 'goallock', 'jobs');
  const journalPath = path.join(jobsDir, `${job.id}.events.jsonl`);
  const statePath = path.join(jobsDir, `${job.id}.state.json`);
  const quarantinePath = path.join(jobsDir, `${job.id}.quarantine.jsonl`);

  assert.ok(fs.existsSync(journalPath), 'journal file created');
  assert.ok(fs.existsSync(statePath), 'derived state cache created');

  // Verify UTF-8 without BOM and strict event fields
  const rawBytes = fs.readFileSync(journalPath);
  assert.notEqual(rawBytes[0], 0xef, 'journal must be UTF-8 without BOM');
  const firstEvent = JSON.parse(rawBytes.toString('utf8').trim().split('\n')[0]);
  for (const k of ['v', 'seq', 'at', 'jobId', 'type', 'actor', 'data']) {
    assert.ok(k in firstEvent, `event must contain field ${k}`);
  }
  assert.equal(firstEvent.seq, 1);

  // Event > 16 KiB must be rejected
  assert.throws(
    () => gl.createJob({ slug: 'too-big', projectRoot: 'x'.repeat(MAX_EVENT_BYTES + 100) }),
    /16|size|bytes|large/i,
    'oversized event (>16 KiB) must throw',
  );

  // Advance job and verify strict seq +1
  driveToAwaitingCloseout(gl, job.id);
  const expectedState = gl.getJob(job.id);
  const lines = fs.readFileSync(journalPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  lines.forEach((ev, idx) => assert.equal(ev.seq, idx + 1, `seq strictly +1 at index ${idx}`));

  // Deleting state.json rebuilds identical state from journal
  fs.unlinkSync(statePath);
  const glAfterDelete = createGoalLock({ dataDir });
  assert.deepEqual(glAfterDelete.getJob(job.id), expectedState, 'deleted state.json replays identically');

  // Corrupting state.json with tampered state + mismatched journalSha256 MUST rebuild from journal (kills M5)
  const tamperedCache = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  tamperedCache.state.state = 'closed';
  tamperedCache.journalSha256 = '0'.repeat(64);
  fs.writeFileSync(statePath, JSON.stringify(tamperedCache, null, 2), 'utf8');
  const glAfterTamper = createGoalLock({ dataDir });
  assert.equal(
    glAfterTamper.getJob(job.id).state,
    'awaiting_closeout_card',
    'tampered state.json with mismatched journalSha256 must NOT be trusted (kills M5)',
  );

  // Even when journalBytes matches but journalSha256 differs, cache must NOT be trusted (kills M5)
  const tamperedSameBytes = JSON.parse(fs.readFileSync(statePath, 'utf8'));
  tamperedSameBytes.state.state = 'abandoned';
  tamperedSameBytes.journalSha256 = tamperedSameBytes.journalSha256.replace(/^./, (c) => (c === 'a' ? 'b' : 'a'));
  fs.writeFileSync(statePath, JSON.stringify(tamperedSameBytes, null, 2), 'utf8');
  const glAfterShaFlip = createGoalLock({ dataDir });
  assert.equal(glAfterShaFlip.getJob(job.id).state, 'awaiting_closeout_card', '1-char sha mismatch must rebuild from journal');

  // Partial trailing line (simulated crash mid-write) is quarantined, counted, and logged as an event
  fs.appendFileSync(journalPath, '{"v":1,"seq":99,"type":"truncated', 'utf8');
  const glAfterPartial = createGoalLock({ dataDir });
  const recovered = glAfterPartial.getJob(job.id);
  assert.equal(recovered.state, 'awaiting_closeout_card', 'job recovers after partial trailing line');
  assert.equal(recovered.corrupt, false);
  assert.equal(recovered.quarantinedCount, 1, 'quarantined partial line counted');
  assert.ok(fs.existsSync(quarantinePath), 'quarantine file written');
  assert.match(fs.readFileSync(quarantinePath, 'utf8'), /truncated/);
  const postQuarantineEvents = fs.readFileSync(journalPath, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  assert.equal(postQuarantineEvents.at(-1).type, 'journal.quarantined', 'quarantine event logged in journal');

  // Middle bad line marks job read-only (journal.corrupt), never guessed past, blocks transitions
  const midDataDir = makeTempDataDir('goallock-midcorrupt-');
  const glMid = createGoalLock({ dataDir: midDataDir });
  const midJob = glMid.createJob({ slug: 'mid-bad' });
  const midCard = glMid.issueCard(midJob.id, 'goal_lock', { payload: { oracle: SAMPLE_ORACLE } });
  glMid.resolveCard({ cardId: midCard.cardId, nonce: midCard.nonce, choice: 'confirm', trusted: true });
  glMid.transition(midJob.id, 'waking_jarvis', { type: 'wake.started' });
  const midJournal = path.join(midDataDir, 'goallock', 'jobs', `${midJob.id}.events.jsonl`);
  const midLines = fs.readFileSync(midJournal, 'utf8').trim().split('\n');
  assert.equal(midLines.length, 3);
  const brokenMid = [midLines[0], '{NOT_VALID_JSON_IN_MIDDLE', midLines[2]].join('\n') + '\n';
  fs.writeFileSync(midJournal, brokenMid, 'utf8');
  const glMidReload = createGoalLock({ dataDir: midDataDir });
  const corruptJob = glMidReload.getJob(midJob.id);
  assert.equal(corruptJob.corrupt, true, 'middle bad line marks job corrupt');
  assert.equal(corruptJob.corruptStatus, 'journal.corrupt');
  assert.throws(() => glMidReload.transition(midJob.id, 'dispatched_cli'), /corrupt/i, 'corrupt job refuses transitions');
  assert.throws(() => glMidReload.issueCard(midJob.id, 'abandon'), /corrupt/i, 'corrupt job refuses cards');
}

// =========================================================================
// B2: Closed 16-state machine & card-only transitions
// =========================================================================
{
  assert.equal(STATES.length, 16, 'exact 16 states from v2 design');
  const expectedStates = [
    'grilling', 'oracle_locked', 'waking_jarvis', 'dispatched_cli', 'dispatched_manual',
    'running_turn', 'turn_ended', 'post_turn_eval', 'review_pending', 'review_running',
    'accept_running', 'awaiting_closeout_card', 'paused', 'waiting_operator_notice',
    'closed', 'abandoned',
  ];
  assert.deepEqual([...STATES], expectedStates);
  assert.ok(TRANSITIONS && typeof TRANSITIONS === 'object', 'transition table exported as data');

  const dataDir = makeTempDataDir('goallock-fsm-');
  const gl = createGoalLock({ dataDir });
  const job = gl.createJob({ slug: 'fsm-test' });

  // Invalid moves throw
  assert.throws(() => gl.transition(job.id, 'running_turn'), /invalid|not allowed|transition/i);
  assert.throws(() => gl.transition(job.id, 'nonexistent_state'), /invalid|unknown|transition/i);

  // transition() can NEVER reach oracle_locked, closed, abandoned, paused, or apply oracle.changed (kills M8)
  for (const forbidden of ['oracle_locked', 'closed', 'abandoned', 'paused']) {
    assert.throws(
      () => gl.transition(job.id, forbidden),
      /card|forbidden|not allowed/i,
      `transition() must never reach ${forbidden}`,
    );
  }
  assert.throws(
    () => gl.transition(job.id, 'grilling', { type: 'oracle.changed', data: { oracle: SAMPLE_ORACLE } }),
    /card|forbidden|not allowed/i,
    'transition() must never apply oracle.changed',
  );

  // Even from awaiting_closeout_card, transition() can NEVER reach closed (kills M8)
  driveToAwaitingCloseout(gl, job.id);
  assert.throws(
    () => gl.transition(job.id, 'closed', { type: 'job.closed' }),
    /card|forbidden|not allowed/i,
    'transition() from awaiting_closeout_card to closed must throw (kills M8)',
  );
  assert.equal(gl.getJob(job.id).state, 'awaiting_closeout_card');
}

// =========================================================================
// B3: R-ID minting & R-ORACLE freeze / change invalidation
// =========================================================================
{
  const ID_RE = /^PJ-\d{8}-\d{4}-[a-z0-9-]+(-[0-9a-f]{4})?$/;
  const fixedNow = new Date(2026, 11, 7, 1, 15, 0).getTime();
  const id1 = mintJobId('Auth Race!', fixedNow);
  assert.match(id1, ID_RE);
  assert.equal(id1, 'PJ-20261207-0115-auth-race');

  const id2 = mintJobId('Auth Race!', fixedNow, new Set([id1]));
  assert.match(id2, ID_RE);
  assert.notEqual(id2, id1);
  assert.match(id2, /^PJ-20261207-0115-auth-race-[0-9a-f]{4}$/, 'same-minute duplicate gets 4-hex suffix');
  assert.equal(turnId(id1, 1), `${id1}.t1`);
  assert.equal(turnId(id1, 3), `${id1}.t3`);

  // Same-minute createJob duplicate automatically gets hex suffix
  const dataDir = makeTempDataDir('goallock-rid-');
  const gl = createGoalLock({ dataDir, now: () => fixedNow });
  const j1 = gl.createJob({ slug: 'dup-slug' });
  const j2 = gl.createJob({ slug: 'dup-slug' });
  assert.match(j1.id, ID_RE);
  assert.match(j2.id, /^PJ-20261207-0115-dup-slug-[0-9a-f]{4}$/);
  assert.notEqual(j1.id, j2.id);

  // Canonical oracle sha is key-order independent
  const h1 = oracleHash(SAMPLE_ORACLE);
  const h2 = oracleHash({
    targetType: SAMPLE_ORACLE.targetType,
    cwd: SAMPLE_ORACLE.cwd,
    expected: SAMPLE_ORACLE.expected,
    command: SAMPLE_ORACLE.command,
    goalSentence: SAMPLE_ORACLE.goalSentence,
  });
  assert.equal(h1, h2);
  assert.equal(canonicalJson({ b: 1, a: 2 }), '{"a":2,"b":1}');

  // Drive j1 to awaiting_closeout_card, then apply oracle.changed via card
  driveToAwaitingCloseout(gl, j1.id, SAMPLE_ORACLE);
  const oldSha = gl.getJob(j1.id).goal.oracle.sha256;
  assert.equal(gl.getJob(j1.id).acceptance.passedForOracleSha, oldSha);

  const newOracle = { ...SAMPLE_ORACLE, expected: 'exit 0; 12/12 passed' };
  const chgCard = gl.issueCard(j1.id, 'goal_change', { payload: { oracle: newOracle } });
  gl.resolveCard({ cardId: chgCard.cardId, nonce: chgCard.nonce, choice: 'confirm', trusted: true });

  const afterChange = gl.getJob(j1.id);
  assert.notEqual(afterChange.goal.oracle.sha256, oldSha, 'oracle.changed produces a new sha');
  assert.equal(afterChange.acceptance.passedForOracleSha, null, 'oracle.changed invalidates accept.passed');
  assert.equal(afterChange.goal.history.length, 1);

  // Attempting to issue closeout before a new accept.passed must fail
  assert.throws(() => gl.issueCard(j1.id, 'closeout'), /awaiting_closeout_card|accept/i);
}

// =========================================================================
// B4: Card guard (R-CLOSE) — strict trusted, single-use nonce, disk secrecy,
//     restart invalidation, accept.passed requirement, no 30-day expiry
// =========================================================================
{
  let fakeNow = new Date(2026, 11, 7, 1, 20, 0).getTime();
  const dataDir = makeTempDataDir('goallock-card-');
  const gl = createGoalLock({ dataDir, now: () => fakeNow });
  const job = gl.createJob({ slug: 'card-guard' });

  // Without accept.passed, cannot close even with a tampered/forged closeout attempt (kills M6)
  const lockCard = gl.issueCard(job.id, 'goal_lock', { payload: { oracle: SAMPLE_ORACLE } });
  gl.resolveCard({ cardId: lockCard.cardId, nonce: lockCard.nonce, choice: 'confirm', trusted: true });
  assert.throws(() => gl.issueCard(job.id, 'closeout'), /awaiting_closeout_card|accept/i);

  // Reach awaiting_closeout_card with an acceptance event carrying a STALE oracleSha -> state IS awaiting_closeout_card,
  // so ONLY the accept.passed current-oracle-sha guard blocks closeout (direct kill of M6!)
  const m6Dir = makeTempDataDir('goallock-m6-');
  const glM6 = createGoalLock({ dataDir: m6Dir, now: () => fakeNow });
  const jM6 = glM6.createJob({ slug: 'm6-no-accept' });
  const m6Lock = glM6.issueCard(jM6.id, 'goal_lock', { payload: { oracle: SAMPLE_ORACLE } });
  glM6.resolveCard({ cardId: m6Lock.cardId, nonce: m6Lock.nonce, choice: 'confirm', trusted: true });
  glM6.transition(jM6.id, 'waking_jarvis', { type: 'wake.started' });
  glM6.transition(jM6.id, 'dispatched_cli', { type: 'turn.dispatched' });
  glM6.transition(jM6.id, 'running_turn', { type: 'turn.adopted' });
  glM6.transition(jM6.id, 'turn_ended', { type: 'turn.ended' });
  glM6.transition(jM6.id, 'post_turn_eval', { type: 'eval.started' });
  glM6.transition(jM6.id, 'review_pending', { type: 'review.queued' });
  glM6.transition(jM6.id, 'waking_jarvis', { type: 'wake.started' });
  glM6.transition(jM6.id, 'review_running', { type: 'review.dispatched' });
  glM6.transition(jM6.id, 'accept_running', { type: 'accept.started' });
  glM6.transition(jM6.id, 'awaiting_closeout_card', { type: 'accept.passed', data: { oracleSha: 'stale-old-sha', exitCode: 0 } });
  assert.equal(glM6.getJob(jM6.id).state, 'awaiting_closeout_card');
  assert.throws(
    () => glM6.issueCard(jM6.id, 'closeout'),
    /accept|oracle/i,
    'issueCard(closeout) must reject stale accept.passed oracleSha (kills M6)',
  );
  // Also test resolveCard directly: issue closeout while valid, then change oracle via goal_change -> stale closeCard MUST reject (kills M6)
  const m6Dir2 = makeTempDataDir('goallock-m6b-');
  const glM6b = createGoalLock({ dataDir: m6Dir2, now: () => fakeNow });
  const jM6b = glM6b.createJob({ slug: 'm6-post-change' });
  driveToAwaitingCloseout(glM6b, jM6b.id);
  const closeCardM6 = glM6b.issueCard(jM6b.id, 'closeout');
  const gChg = glM6b.issueCard(jM6b.id, 'goal_change', { payload: { oracle: { ...SAMPLE_ORACLE, expected: 'changed' } } });
  glM6b.resolveCard({ cardId: gChg.cardId, nonce: gChg.nonce, choice: 'confirm', trusted: true });
  assert.throws(
    () => glM6b.resolveCard({ cardId: closeCardM6.cardId, nonce: closeCardM6.nonce, choice: 'confirm', trusted: true }),
    /accept|oracle|awaiting_closeout_card/i,
    'closeout must be rejected without accept.passed for current oracle sha (kills M6)',
  );
  assert.notEqual(glM6b.getJob(jM6b.id).state, 'closed');

  // Full B4 rejection matrix on a fresh job at awaiting_closeout_card
  const b4Dir = makeTempDataDir('goallock-b4-');
  const glB4 = createGoalLock({ dataDir: b4Dir, now: () => fakeNow });
  const jB4 = glB4.createJob({ slug: 'b4-matrix' });
  driveToAwaitingCloseout(glB4, jB4.id);

  const card = glB4.issueCard(jB4.id, 'closeout');
  assert.match(card.nonce, /^[0-9a-f]{32}$/, '128-bit hex nonce');
  assert.equal(glB4.hasPendingCard(), true);

  // Nonce MUST be absent from every file under dataDir
  for (const file of walkFiles(b4Dir)) {
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(content.includes(card.nonce), false, `nonce leaked into file ${file}`);
  }

  // Reject non-strict trusted values (kills M3)
  for (const badTrusted of [false, 'true', 1, null, undefined, {}]) {
    assert.throws(
      () => glB4.resolveCard({ cardId: card.cardId, nonce: card.nonce, choice: 'confirm', trusted: badTrusted }),
      /trusted/i,
      `must reject trusted=${JSON.stringify(badTrusted)} (kills M3)`,
    );
  }
  assert.equal(glB4.getJob(jB4.id).state, 'awaiting_closeout_card');

  // Reject missing or wrong nonce (kills M2)
  assert.throws(
    () => glB4.resolveCard({ cardId: card.cardId, choice: 'confirm', trusted: true }),
    /nonce/i,
    'must reject missing nonce (kills M2)',
  );
  assert.throws(
    () => glB4.resolveCard({ cardId: card.cardId, nonce: '0'.repeat(32), choice: 'confirm', trusted: true }),
    /nonce/i,
    'must reject wrong nonce (kills M2)',
  );
  assert.equal(glB4.getJob(jB4.id).state, 'awaiting_closeout_card');

  // Advance virtual clock by 30 days: card MUST STILL be pending and resolvable (kills M7)
  fakeNow += 30 * 24 * 3600_000;
  assert.equal(glB4.hasPendingCard(), true, 'pending card must NOT expire after 30 virtual days (kills M7)');

  // Simulate restart: old nonce is dead on a fresh createGoalLock instance
  const glRestarted = createGoalLock({ dataDir: b4Dir, now: () => fakeNow });
  assert.equal(glRestarted.hasPendingCard(), false, 'restarted instance has no in-memory pending cards');
  assert.throws(
    () => glRestarted.resolveCard({ cardId: card.cardId, nonce: card.nonce, choice: 'confirm', trusted: true }),
    /card|nonce|pending|unknown/i,
    'old nonce must be dead after restart',
  );

  // Original instance still resolves the 30-day-old pending card with trusted:true + exact nonce
  const closedJob = glB4.resolveCard({ cardId: card.cardId, nonce: card.nonce, choice: 'confirm', trusted: true });
  assert.equal(closedJob.state, 'closed');
  assert.equal(glB4.hasPendingCard(), false);

  // Reusing the same nonce after resolution MUST fail (kills M4)
  assert.throws(
    () => glB4.resolveCard({ cardId: card.cardId, nonce: card.nonce, choice: 'confirm', trusted: true }),
    /card|nonce|pending|used/i,
    'reused nonce must be rejected (kills M4)',
  );

  // Also test M4 on a non-terminal card (pause) where job is still open: reusing nonce must STILL fail!
  const jReuse = glB4.createJob({ slug: 'reuse-check' });
  const pCard = glB4.issueCard(jReuse.id, 'pause');
  glB4.resolveCard({ cardId: pCard.cardId, nonce: pCard.nonce, choice: 'confirm', trusted: true });
  assert.equal(glB4.getJob(jReuse.id).state, 'paused');
  assert.throws(
    () => glB4.resolveCard({ cardId: pCard.cardId, nonce: pCard.nonce, choice: 'confirm', trusted: true }),
    /card|nonce|pending|used/i,
    'reused pause nonce must be rejected even while job is non-terminal (kills M4)',
  );

  // Double-check nonce absent from every file even after resolution
  for (const file of walkFiles(b4Dir)) {
    const content = fs.readFileSync(file, 'utf8');
    assert.equal(content.includes(card.nonce), false, `closed nonce leaked into ${file}`);
    assert.equal(content.includes(pCard.nonce), false, `pause nonce leaked into ${file}`);
  }
}

// =========================================================================
// B5: Click block in tools.mjs (act_in_app & draw type mark; kills M1)
// =========================================================================
{
  const GOAL_LOCK_MSG = 'Blocked for safety: a Goal Lock card is waiting for Xel. Never click or type on it yourself.';
  const POLICY_MSG = 'Blocked for safety: an operator approval prompt is waiting for human input. Never click or type to approve your own edit.';

  let goalPending = true;
  let policyPending = false;
  const noop = async () => {};
  const { tools } = createTools({
    allowActions: () => true,
    ui: () => {},
    ask: async () => 'yes',
    openUrl: noop,
    onCommitments: noop,
    showList: noop,
    fmtWhen: String,
    commitmentsText: () => '',
    userName: 'Xel',
    getActiveIntents: () => [],
    hands: { act: async () => ({ ok: true, done: ['ok'], window: { id: 1, app: 'TestApp', title: 'Test', bounds: [0, 0, 800, 600] }, controls: [], texts: [] }) },
    goalLock: { hasPendingCard: () => goalPending },
    agentPolicies: { hasPending: () => policyPending, listPolicies: () => [], getPolicy: () => null },
  });

  // Verify NO model-callable tool can close/pause/abandon/change a Goal Lock job (design P6).
  // Narrowed 2026-12-07 with Xel's approval: the goal_lock tool may exist, but only to open a job and raise its
  // goal-lock card (start), raise a waiting card again (show) and list jobs (status); a card is decided only by a
  // trusted click (goallock-card-wire.test.mjs proves an untrusted answer locks nothing).
  const names = tools.map((t) => t.name);
  for (const n of names) {
    assert.equal(/close_job|abandon_job|pause_job|resume_job|change_goal|goallock_(close|abandon|pause|resume|change|resolve)/i.test(n), false, `no model-callable Goal Lock close/pause/abandon/change tool allowed: ${n}`);
  }
  const goalTool = tools.find((t) => /goal_?lock/i.test(t.name));
  if (goalTool) {
    assert.equal(goalTool.name, 'goal_lock', 'the only Goal Lock tool is goal_lock');
    const shape = goalTool.parameters.shape;
    // verify added 2026-12-07 (Xel D4): it runs the locked proof; only a measured pass raises the closeout card.
    // link added 2026-12-07 (Xel): observation only, it ties a lane to a job for the lane check; never a close/pause/
    // abandon/change of the job or its goal.
    assert.deepEqual([...shape.action.options].sort(), ['link', 'show', 'start', 'status', 'verify'], 'goal_lock can only start, verify, show, status and link');
    for (const k of ['kind', 'choice', 'nonce', 'card_id', 'trusted', 'passed', 'result']) assert.equal(k in shape, false, `goal_lock takes no ${k}`);
  }

  const actTool = tools.find((t) => t.name === 'act_in_app');
  const drawTool = tools.find((t) => t.name === 'draw');
  assert.ok(actTool, 'act_in_app tool must exist');
  assert.ok(drawTool, 'draw tool must exist');

  // 1. goalLock.hasPendingCard() === true -> BOTH act_in_app and draw(type) throw exact Goal Lock message (kills M1)
  goalPending = true;
  policyPending = false;
  await assert.rejects(
    () => actTool.execute({ target: 'front', steps: [{ do: 'click_text', text: 'Confirm Close' }] }, {}),
    (err) => err.message === GOAL_LOCK_MSG,
    'act_in_app must throw exact Goal Lock message when card is pending (kills M1)',
  );
  await assert.rejects(
    () => drawTool.execute({
      target: 'front',
      beats: [{ say: 'typing', marks: [{ kind: 'type', at: { text: 'Confirm' }, text: 'yes' }] }],
    }, { toolCallId: 'tc-gl-1' }),
    (err) => err.message === GOAL_LOCK_MSG,
    'draw(type) must throw exact Goal Lock message when card is pending (kills M1)',
  );

  // 2. goalLock.hasPendingCard() === false -> Goal Lock message NEVER appears
  goalPending = false;
  policyPending = false;
  try {
    await actTool.execute({ target: 'front', steps: [{ do: 'click_text', text: 'Confirm Close' }] }, {});
  } catch (err) {
    assert.notEqual(err.message, GOAL_LOCK_MSG, 'act_in_app must not throw Goal Lock message when no card is pending');
  }
  try {
    await drawTool.execute({
      target: 'front',
      beats: [{ say: 'typing', marks: [{ kind: 'type', at: { text: 'Confirm' }, text: 'yes' }] }],
    }, { toolCallId: 'tc-gl-2', signal: AbortSignal.timeout(300) });
  } catch (err) {
    assert.notEqual(err.message, GOAL_LOCK_MSG, 'draw(type) must not throw Goal Lock message when no card is pending');
  }

  // 3. Existing policy-prompt message preserved byte-for-byte
  goalPending = false;
  policyPending = true;
  await assert.rejects(
    () => actTool.execute({ target: 'front', steps: [{ do: 'click_text', text: 'Approve' }] }, {}),
    (err) => err.message === POLICY_MSG,
    'existing policy approval message must stay byte-for-byte identical',
  );
}

console.log('goallock-core.test.mjs: all B1-B5 checks passed');
