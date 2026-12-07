// T4 Goal Lock sweep, R-ID adoption/collision, missed-sweep catch-up,
// stalled/crashed classification, honest status guard, and lanes.mjs reconcile hook tests (W1-W7, M1-M6).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoalLock, turnId } from '../goallock.mjs';
import {
  ADOPTION_GRACE_MS,
  PID_ALIVE_VALUES,
  SWEEP_INTERVAL_MS,
  SWEEP_ROW_KEYS,
  SWEEP_VERDICTS,
  WATCH_DEBOUNCE_MS,
  createGoalLockSweep,
  enforceHonestJobStatus,
  parseProgressLine1,
  renderJobStatus,
} from '../goallock-sweep.mjs';
import { createLedger } from '../ledger.mjs';
import { createLanes } from '../lanes.mjs';

const TMP_ROOTS = [];
function makeTmp(prefix = 'goallock-t4-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_ROOTS.push(dir);
  return dir;
}
process.on('exit', () => {
  for (const d of TMP_ROOTS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

// Deterministic virtual clock + timer/interval harness (no real sleeps or real wall-clock timers).
function createVirtualClock(startMs = new Date(2026, 11, 7, 3, 0, 0).getTime()) {
  let current = startMs;
  let nextId = 1;
  const timers = new Map();

  const setTimeoutFn = (fn, delay = 0) => {
    const id = nextId++;
    timers.set(id, { id, fn, at: current + Math.max(0, Number(delay) || 0), interval: null });
    return { id, unref() {} };
  };
  const clearTimeoutFn = (handle) => {
    if (handle && typeof handle === 'object') timers.delete(handle.id);
    else timers.delete(handle);
  };
  const setIntervalFn = (fn, delay = 0) => {
    const ms = Math.max(1, Number(delay) || 1);
    const id = nextId++;
    timers.set(id, { id, fn, at: current + ms, interval: ms });
    return { id, unref() {} };
  };
  const clearIntervalFn = clearTimeoutFn;

  async function flushMicrotasks() {
    for (let i = 0; i < 6; i++) await Promise.resolve();
  }

  async function advance(ms) {
    const target = current + ms;
    while (true) {
      let earliest = null;
      for (const t of timers.values()) {
        if (t.at <= target && (!earliest || t.at < earliest.at || (t.at === earliest.at && t.id < earliest.id))) {
          earliest = t;
        }
      }
      if (!earliest) break;
      current = earliest.at;
      if (earliest.interval != null) {
        earliest.at = current + earliest.interval;
      } else {
        timers.delete(earliest.id);
      }
      await earliest.fn();
      await flushMicrotasks();
    }
    current = target;
    await flushMicrotasks();
  }

  return {
    now: () => current,
    setNow: (ms) => { current = ms; },
    setTimeoutFn,
    clearTimeoutFn,
    setIntervalFn,
    clearIntervalFn,
    advance,
  };
}

function createFakeWatcher() {
  const watchers = [];
  const watchFn = (dir, optsOrCb, maybeCb) => {
    const cb = typeof optsOrCb === 'function' ? optsOrCb : maybeCb;
    const entry = { dir: path.resolve(dir), cb, closed: false };
    watchers.push(entry);
    return {
      close() { entry.closed = true; },
      unref() {},
    };
  };
  function emit(dir, filename, eventType = 'change') {
    const target = path.resolve(dir);
    for (const w of watchers) {
      if (!w.closed && w.dir === target) w.cb(eventType, filename);
    }
  }
  return { watchFn, watchers, emit };
}

const SAMPLE_ORACLE = Object.freeze({
  goalSentence: 'Ensure sweep monitor detects every dead, stalled, or unadopted lane.',
  command: 'node test/goallock-sweep.test.mjs',
  expected: 'exit 0',
  cwd: 'C:\\work\\repo',
  targetType: 'git',
});

function setupLockedDispatchedJob(gl, {
  slug = 'sweep-demo',
  origin = 'devin-cli',
  laneDir,
  runDir = null,
  pid = 4100,
  pidStartMs = null,
  dispatchedAt = null,
  state = 'dispatched_cli',
} = {}) {
  const job = gl.createJob({ slug, projectRoot: 'C:\\work\\repo' });
  const c = gl.issueCard(job.id, 'goal_lock', { payload: { oracle: SAMPLE_ORACLE } });
  gl.resolveCard({ cardId: c.cardId, nonce: c.nonce, choice: 'confirm', trusted: true });
  if (state === 'dispatched_cli') {
    gl.transition(job.id, 'waking_jarvis', { type: 'wake.started', data: { wakeId: 'w1' } });
  }
  const tid = turnId(job.id, 1);
  gl.transition(job.id, state, {
    type: 'turn.dispatched',
    data: {
      turnId: tid,
      origin,
      laneDir,
      runDir,
      pid,
      pidStartMs,
      dispatchedAt,
    },
  });
  return { jobId: job.id, turnId: tid };
}

function readSweepsJsonl(dataDir) {
  const p = path.join(dataDir, 'goallock', 'sweeps.jsonl');
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

function assertValidSweepRow(row) {
  assert.deepEqual(Object.keys(row).sort(), [...SWEEP_ROW_KEYS].sort(), 'sweep row must have exact 12 schema keys');
  assert.ok(SWEEP_VERDICTS.includes(row.verdict), `verdict "${row.verdict}" must be in closed set`);
  assert.ok(PID_ALIVE_VALUES.includes(row.pidAlive), `pidAlive "${row.pidAlive}" must be in closed set`);
  assert.equal(typeof row.sweepId, 'string');
  assert.equal(typeof row.at, 'number');
  assert.equal(typeof row.missed, 'boolean');
}

function writeProgress(laneDir, text, mtimeMs) {
  fs.mkdirSync(laneDir, { recursive: true });
  const p = path.join(laneDir, 'PROGRESS.log');
  fs.writeFileSync(p, text, 'utf8');
  if (Number.isFinite(mtimeMs)) {
    const sec = mtimeMs / 1000;
    fs.utimesSync(p, sec, sec);
  }
  return p;
}

// =========================================================================
// W7a: Constants & pure parser checks
// =========================================================================
{
  assert.equal(SWEEP_INTERVAL_MS, 900_000, 'SWEEP_INTERVAL_MS must be exactly 900000 (15 minutes)');
  assert.equal(ADOPTION_GRACE_MS, 300_000, 'ADOPTION_GRACE_MS must be 5 minutes (Q1=A)');
  assert.equal(WATCH_DEBOUNCE_MS, 300, 'WATCH_DEBOUNCE_MS must be 300ms');
  assert.deepEqual([...SWEEP_VERDICTS], ['alive', 'stalled', 'ended', 'crashed', 'unadopted', 'not measured']);
  assert.deepEqual([...PID_ALIVE_VALUES], ['measured:alive', 'measured:dead', 'measured:pid-reused', 'not measured']);
  assert.equal(SWEEP_ROW_KEYS.length, 12);

  const parsed = parseProgressLine1('[lane-1] 03:10 START item 0: job=PJ-20261207-0310-demo turn=PJ-20261207-0310-demo.t1 native=agy-9 hi');
  assert.equal(parsed.jobId, 'PJ-20261207-0310-demo');
  assert.equal(parsed.turnId, 'PJ-20261207-0310-demo.t1');
  assert.equal(parsed.native, 'agy-9');
}

// =========================================================================
// W2: R-ID adoption, 5m grace (4m59s ok, 5m01s unadopted + 1 notice),
//     and duplicate turnId collision -> turn.collision + 1 notice + auto-dispatch halted
//     (kills M3 and M6)
// =========================================================================
{
  const root = makeTmp('goallock-t4-w2-');
  const dataDir = path.join(root, 'data');
  const lanesRoot = path.join(root, 'lanes');
  const laneA = path.join(lanesRoot, 'lane-a');
  fs.mkdirSync(laneA, { recursive: true });

  const clk = createVirtualClock();
  const gl = createGoalLock({ dataDir, now: clk.now });
  const tStart = clk.now();
  const { jobId, turnId: tid } = setupLockedDispatchedJob(gl, {
    slug: 'rid-grace',
    origin: 'agy-ide',
    laneDir: laneA,
    pid: null,
    dispatchedAt: tStart,
    state: 'dispatched_manual',
  });

  // Wrong ID written at start
  writeProgress(laneA, '[lane-a] 03:00 START item 0: job=PJ-WRONG turn=PJ-WRONG.t1 native=not-visible hi\n', tStart);

  const alerts = [];
  const sweep = createGoalLockSweep({
    goalLock: gl,
    dataDir,
    lanesRoot,
    now: clk.now,
    setIntervalFn: clk.setIntervalFn,
    clearIntervalFn: clk.clearIntervalFn,
    setTimeoutFn: clk.setTimeoutFn,
    clearTimeoutFn: clk.clearTimeoutFn,
    isPidAlive: () => false,
    processStarts: async () => new Map(),
    onAlert: (a) => alerts.push(a),
  });

  // At 4m59s (299,000 ms): inside 5m grace -> MUST NOT flag unadopted (kills M6)
  clk.setNow(tStart + 299_000);
  const rows459 = await sweep.sweepAll();
  assert.equal(rows459.length, 1);
  assertValidSweepRow(rows459[0]);
  assert.notEqual(rows459[0].verdict, 'unadopted', 'wrong/missing R-ID at 4m59s must NOT be flagged unadopted (kills M6)');
  assert.equal(alerts.length, 0, 'no unadopted alert inside 5m grace (kills M6)');

  // At 5m01s (301,000 ms): past 5m grace -> MUST flag unadopted with exactly 1 notice
  clk.setNow(tStart + 301_000);
  const rows501 = await sweep.sweepAll();
  assert.equal(rows501[0].verdict, 'unadopted', 'wrong R-ID at 5m01s must be flagged unadopted');
  assert.equal(alerts.filter((a) => a.kind === 'unadopted' || a.verdict === 'unadopted').length, 1, 'exactly 1 unadopted notice at 5m01s');

  // Re-sweeping while still unadopted must NOT emit a second notice (kills M1)
  clk.setNow(tStart + 360_000);
  const rows600 = await sweep.sweepAll();
  assert.equal(rows600[0].verdict, 'unadopted');
  assert.equal(alerts.length, 1, 'unchanged unadopted verdict must not re-alert');

  // Valid R-ID adoption -> transitions dispatched_manual -> running_turn
  const laneGood = path.join(lanesRoot, 'lane-good');
  const { jobId: goodJobId, turnId: goodTid } = setupLockedDispatchedJob(gl, {
    slug: 'rid-adopt',
    origin: 'devin-cli',
    laneDir: laneGood,
    pid: 5100,
    pidStartMs: clk.now() - 1000,
    dispatchedAt: clk.now(),
  });
  writeProgress(laneGood, `[lane-good] 03:06 START item 0: job=${goodJobId} turn=${goodTid} native=dev-99 hi\n`, clk.now());
  const sweepAdopt = createGoalLockSweep({
    goalLock: gl,
    dataDir,
    lanesRoot,
    now: clk.now,
    setIntervalFn: clk.setIntervalFn,
    clearIntervalFn: clk.clearIntervalFn,
    setTimeoutFn: clk.setTimeoutFn,
    clearTimeoutFn: clk.clearTimeoutFn,
    isPidAlive: (p) => p === 5100,
    processStarts: async () => new Map([[5100, clk.now() - 1000]]),
    onAlert: () => {},
  });
  await sweepAdopt.sweepJob(goodJobId);
  const adoptedJob = gl.getJob(goodJobId);
  assert.equal(adoptedJob.state, 'running_turn', 'matching R-ID line 1 adopts dispatched turn into running_turn');
  assert.equal(adoptedJob.activeTurn?.adopted, true);
  assert.equal(adoptedJob.activeTurn?.nativeSessionId, 'dev-99');

  // Duplicate turnId collision across two lanes -> turn.collision, 1 notice, auto-dispatch halted (kills M3)
  const colRoot = makeTmp('goallock-t4-collision-');
  const colData = path.join(colRoot, 'data');
  const colLanes = path.join(colRoot, 'lanes');
  const colLane1 = path.join(colLanes, 'lane-one');
  const colLane2 = path.join(colLanes, 'lane-two');
  const colClk = createVirtualClock();
  const colGl = createGoalLock({ dataDir: colData, now: colClk.now });
  const { jobId: colJobId, turnId: colTid } = setupLockedDispatchedJob(colGl, {
    slug: 'rid-collision',
    origin: 'devin-cli',
    laneDir: colLane1,
    pid: 5200,
    pidStartMs: colClk.now() - 500,
    dispatchedAt: colClk.now(),
  });
  writeProgress(colLane1, `[lane-one] 03:00 START item 0: job=${colJobId} turn=${colTid} native=d1 hi\n`, colClk.now());
  writeProgress(colLane2, `[lane-two] 03:00 START item 0: job=${colJobId} turn=${colTid} native=d2 hi\n`, colClk.now());

  const colAlerts = [];
  const colSweep = createGoalLockSweep({
    goalLock: colGl,
    dataDir: colData,
    lanesRoot: colLanes,
    now: colClk.now,
    setIntervalFn: colClk.setIntervalFn,
    clearIntervalFn: colClk.clearIntervalFn,
    setTimeoutFn: colClk.setTimeoutFn,
    clearTimeoutFn: colClk.clearTimeoutFn,
    isPidAlive: (p) => p === 5200,
    processStarts: async () => new Map([[5200, colClk.now() - 500]]),
    onAlert: (a) => colAlerts.push(a),
  });
  await colSweep.sweepAll();
  const afterCol = colGl.getJob(colJobId);
  assert.equal(afterCol.autoDispatchHalted, true, 'duplicate turnId must halt auto-dispatch (kills M3)');
  assert.equal(afterCol.autoDispatchHaltReason, 'turn.collision');
  assert.notEqual(afterCol.state, 'running_turn', 'duplicate turnId must NOT adopt into running_turn (kills M3)');
  const colNotices = colAlerts.filter((a) => a.kind === 'collision');
  assert.equal(colNotices.length, 1, 'duplicate turnId emits exactly 1 collision notice');
  // Second sweep does not duplicate collision notice
  colClk.setNow(colClk.now() + 60_000);
  await colSweep.sweepAll();
  assert.equal(colAlerts.filter((a) => a.kind === 'collision').length, 1, 'collision notice fires once');
}

// =========================================================================
// W3: Missed-sweep catch-up on boot (47m gap -> missedCount: 3 + immediate missed:true row)
//     (kills M4)
// =========================================================================
{
  const root = makeTmp('goallock-t4-w3-');
  const dataDir = path.join(root, 'data');
  const laneDir = path.join(root, 'lanes', 'lane-w3');
  const clk = createVirtualClock();
  const gl = createGoalLock({ dataDir, now: clk.now });
  const t0 = clk.now();
  const { jobId, turnId: tid } = setupLockedDispatchedJob(gl, {
    slug: 'missed-catchup',
    origin: 'claude-cli',
    laneDir,
    pid: 6100,
    pidStartMs: t0 - 1000,
    dispatchedAt: t0,
  });
  writeProgress(laneDir, `[lane-w3] 03:00 START item 0: job=${jobId} turn=${tid} native=cc-1 hi\n`, t0);

  const sweep1 = createGoalLockSweep({
    goalLock: gl,
    dataDir,
    now: clk.now,
    setIntervalFn: clk.setIntervalFn,
    clearIntervalFn: clk.clearIntervalFn,
    setTimeoutFn: clk.setTimeoutFn,
    clearTimeoutFn: clk.clearTimeoutFn,
    isPidAlive: (p) => p === 6100,
    processStarts: async () => new Map([[6100, t0 - 1000]]),
  });
  await sweep1.sweepAll();
  const beforeRows = readSweepsJsonl(dataDir);
  assert.equal(beforeRows.length, 1);
  assert.equal(beforeRows[0].missed, false);

  // Simulate Jarvis down for 47 minutes -> fresh sweeper starts at t0 + 47m
  clk.setNow(t0 + 47 * 60_000);
  const glBoot = createGoalLock({ dataDir, now: clk.now });
  const sweepBoot = createGoalLockSweep({
    goalLock: glBoot,
    dataDir,
    now: clk.now,
    setIntervalFn: clk.setIntervalFn,
    clearIntervalFn: clk.clearIntervalFn,
    setTimeoutFn: clk.setTimeoutFn,
    clearTimeoutFn: clk.clearTimeoutFn,
    isPidAlive: (p) => p === 6100,
    processStarts: async () => new Map([[6100, t0 - 1000]]),
  });
  const bootRes = await sweepBoot.start();
  sweepBoot.stop();

  const afterJob = glBoot.getJob(jobId);
  assert.ok(afterJob.lastMissedSweep, 'sweep.missed event must be recorded on job (kills M4)');
  assert.equal(afterJob.lastMissedSweep.missedCount, 3, '47m gap / 15m interval = missedCount 3 (kills M4)');
  assert.equal(afterJob.lastMissedSweep.fromAt, t0);
  assert.equal(afterJob.lastMissedSweep.toAt, t0 + 47 * 60_000);

  const allRows = readSweepsJsonl(dataDir);
  assert.equal(allRows.length, 2, 'immediate catch-up sweep row appended before anything else');
  assertValidSweepRow(allRows[1]);
  assert.equal(allRows[1].missed, true, 'catch-up sweep row must have missed: true (kills M4)');
  assert.equal(bootRes.missedCount, 3);
}

// =========================================================================
// W4: Stalled once (alive PID, silent 30m, 0 AC moved:
//     sweep 1 alive [0 alerts], sweep 2 stalled [1 alert], sweep 3 stalled [0 alerts])
//     (kills M1 and M5)
// =========================================================================
{
  const root = makeTmp('goallock-t4-w4-');
  const dataDir = path.join(root, 'data');
  const laneDir = path.join(root, 'lanes', 'lane-w4');
  const clk = createVirtualClock();
  const gl = createGoalLock({ dataDir, now: clk.now });
  const t0 = clk.now();
  const { jobId, turnId: tid } = setupLockedDispatchedJob(gl, {
    slug: 'stalled-once',
    origin: 'devin-cli',
    laneDir,
    pid: 6200,
    pidStartMs: t0 - 1000,
    dispatchedAt: t0,
  });
  writeProgress(laneDir, `[lane-w4] 03:00 START item 0: job=${jobId} turn=${tid} native=d-2 hi\n`, t0);

  const alerts = [];
  const sweep = createGoalLockSweep({
    goalLock: gl,
    dataDir,
    now: clk.now,
    setIntervalFn: clk.setIntervalFn,
    clearIntervalFn: clk.clearIntervalFn,
    setTimeoutFn: clk.setTimeoutFn,
    clearTimeoutFn: clk.clearTimeoutFn,
    isPidAlive: (p) => p === 6200,
    processStarts: async () => new Map([[6200, t0 - 1000]]),
    onAlert: (a) => alerts.push(a),
  });

  // Sweep 1 at +15m: alive, 0 alerts
  clk.setNow(t0 + 15 * 60_000);
  const s1 = await sweep.sweepAll();
  assert.equal(s1[0].verdict, 'alive', 'sweep 1 at 15m silent must still be alive');
  assert.equal(alerts.length, 0, 'sweep 1 alive emits 0 alerts');

  // Sweep 2 at +30m: stalled, 1 alert (kills M5)
  clk.setNow(t0 + 30 * 60_000);
  const s2 = await sweep.sweepAll();
  assert.equal(s2[0].verdict, 'stalled', 'sweep 2 at 30m silent with 0 AC moved must flip to stalled (kills M5)');
  assert.equal(alerts.length, 1, 'flipping alive -> stalled emits exactly 1 alert');
  assert.equal(alerts[0].verdict, 'stalled');

  // Sweep 3 at +45m: stays stalled, 0 new alerts (kills M1)
  clk.setNow(t0 + 45 * 60_000);
  const s3 = await sweep.sweepAll();
  assert.equal(s3[0].verdict, 'stalled', 'sweep 3 remains stalled');
  assert.equal(alerts.length, 1, 'unchanged stalled verdict must emit 0 new alerts (kills M1)');
}

// =========================================================================
// W5: Crashed vs Alive + PID reuse + Ended
// =========================================================================
{
  const root = makeTmp('goallock-t4-w5-');
  const dataDir = path.join(root, 'data');
  const laneDead = path.join(root, 'lanes', 'lane-dead');
  const laneLive = path.join(root, 'lanes', 'lane-live');
  const laneReused = path.join(root, 'lanes', 'lane-reused');
  const clk = createVirtualClock();
  const gl = createGoalLock({ dataDir, now: clk.now });
  const t0 = clk.now();

  const dead = setupLockedDispatchedJob(gl, {
    slug: 'dead-lane',
    origin: 'devin-cli',
    laneDir: laneDead,
    pid: 7001,
    pidStartMs: t0 - 2000,
    dispatchedAt: t0,
  });
  writeProgress(laneDead, `[lane-dead] 03:00 START item 0: job=${dead.jobId} turn=${dead.turnId} native=d-7 hi\n`, t0);

  const live = setupLockedDispatchedJob(gl, {
    slug: 'live-lane',
    origin: 'devin-cli',
    laneDir: laneLive,
    pid: 7002,
    pidStartMs: t0 - 2000,
    dispatchedAt: t0,
  });
  writeProgress(laneLive, `[lane-live] 03:00 START item 0: job=${live.jobId} turn=${live.turnId} native=d-8 hi\n[lane-live] 03:02 DONE item 1: ok\n`, t0 + 120_000);

  const reused = setupLockedDispatchedJob(gl, {
    slug: 'reused-lane',
    origin: 'devin-cli',
    laneDir: laneReused,
    pid: 7003,
    pidStartMs: t0 - 2000,
    dispatchedAt: t0,
  });
  writeProgress(laneReused, `[lane-reused] 03:00 START item 0: job=${reused.jobId} turn=${reused.turnId} native=d-9 hi\n`, t0);

  clk.setNow(t0 + 180_000);
  const sweep = createGoalLockSweep({
    goalLock: gl,
    dataDir,
    now: clk.now,
    isPidAlive: (p) => p === 7002 || p === 7003,
    processStarts: async () => new Map([
      [7002, t0 - 2000],        // exact match -> measured:alive
      [7003, t0 + 90_000],      // started much later -> measured:pid-reused
    ]),
  });

  const rows = await sweep.sweepAll();
  const byJob = new Map(rows.map((r) => [r.jobId, r]));
  assertValidSweepRow(byJob.get(dead.jobId));
  assertValidSweepRow(byJob.get(live.jobId));
  assertValidSweepRow(byJob.get(reused.jobId));

  assert.equal(byJob.get(dead.jobId).pidAlive, 'measured:dead');
  assert.equal(byJob.get(dead.jobId).verdict, 'crashed', 'dead PID with no DONE/HANDOFF -> crashed');

  assert.equal(byJob.get(live.jobId).pidAlive, 'measured:alive');
  assert.equal(byJob.get(live.jobId).verdict, 'alive', 'live PID with fresh progress -> alive');
  assert.equal(byJob.get(live.jobId).acMovedSinceLastSweep, 1);

  assert.equal(byJob.get(reused.jobId).pidAlive, 'measured:pid-reused');
  assert.equal(byJob.get(reused.jobId).verdict, 'crashed', 'reused PID with no DONE/HANDOFF -> crashed');

  // Once HANDOFF.md exists, verdict becomes ended
  fs.writeFileSync(path.join(laneLive, 'HANDOFF.md'), '# HANDOFF\nDONE\n', 'utf8');
  const rEnded = await sweep.sweepJob(live.jobId);
  assert.equal(rEnded.verdict, 'ended');
}

// =========================================================================
// W6: Honest status guard (renderJobStatus + enforceHonestJobStatus, kills M2)
// =========================================================================
{
  const fakeJob = {
    id: 'PJ-20261207-0310-demo',
    latestSweep: {
      sweepId: 'sw-1',
      at: Date.now(),
      jobId: 'PJ-20261207-0310-demo',
      turnId: 'PJ-20261207-0310-demo.t1',
      origin: 'devin-cli',
      pidAlive: 'measured:dead',
      lastProgressLine: 'START item 1',
      progressAgeSec: 1200,
      acMovedSinceLastSweep: 0,
      quotaEvidence: null,
      verdict: 'crashed',
      missed: false,
    },
  };

  assert.equal(
    renderJobStatus(fakeJob),
    '[VERIFIED STATUS | PJ-20261207-0310-demo | verdict=crashed | pid=measured:dead]',
  );
  assert.equal(
    renderJobStatus({ id: 'PJ-20261207-0310-none', latestSweep: null }),
    '[VERIFIED STATUS | PJ-20261207-0310-none | verdict=not measured | pid=not measured]',
  );

  const guarded = enforceHonestJobStatus('PJ-20261207-0310-demo is running smoothly right now.', fakeJob);
  assert.doesNotMatch(guarded, /running smoothly/i, 'contradictory prose must be removed/rewritten (kills M2)');
  assert.doesNotMatch(guarded, /\bis running\b/i, 'false "is running" claim must not remain (kills M2)');
  assert.ok(
    guarded.includes('[VERIFIED STATUS | PJ-20261207-0310-demo | verdict=crashed | pid=measured:dead]'),
    'verified status receipt must be attached (kills M2)',
  );

  // Honest non-contradicting reply still gets receipt attached without mangling honest wording
  const honest = enforceHonestJobStatus('PJ-20261207-0310-demo crashed before writing HANDOFF.', fakeJob);
  assert.match(honest, /crashed before writing HANDOFF/);
  assert.ok(honest.includes('[VERIFIED STATUS | PJ-20261207-0310-demo | verdict=crashed | pid=measured:dead]'));
}

// =========================================================================
// W7b: Virtual-clock 60m -> 4 sweeps (no events) AND 5 file events inside 300ms -> 1 sweep
// =========================================================================
{
  const root = makeTmp('goallock-t4-w7-');
  const dataDir = path.join(root, 'data');
  const laneDir = path.join(root, 'lanes', 'lane-w7');
  const clk = createVirtualClock();
  const fakeWatch = createFakeWatcher();
  const gl = createGoalLock({ dataDir, now: clk.now });
  const t0 = clk.now();
  const { jobId, turnId: tid } = setupLockedDispatchedJob(gl, {
    slug: 'timer-debounce',
    origin: 'devin-cli',
    laneDir,
    pid: 8100,
    pidStartMs: t0 - 1000,
    dispatchedAt: t0,
  });
  writeProgress(laneDir, `[lane-w7] 03:00 START item 0: job=${jobId} turn=${tid} native=d-81 hi\n`, t0);

  const sweep = createGoalLockSweep({
    goalLock: gl,
    dataDir,
    now: clk.now,
    setIntervalFn: clk.setIntervalFn,
    clearIntervalFn: clk.clearIntervalFn,
    setTimeoutFn: clk.setTimeoutFn,
    clearTimeoutFn: clk.clearTimeoutFn,
    watchFn: fakeWatch.watchFn,
    isPidAlive: (p) => p === 8100,
    processStarts: async () => new Map([[8100, t0 - 1000]]),
  });

  await sweep.start();
  // Advance 60m (4 * 15m) with zero file events -> exactly 4 sweeps
  await clk.advance(60 * 60_000);
  const timerRows = readSweepsJsonl(dataDir);
  assert.equal(timerRows.length, 4, '60m on virtual clock with no events must fire exactly 4 sweeps');
  for (const row of timerRows) assertValidSweepRow(row);

  // Now attach watcher and burst 5 file events inside 300ms -> exactly 1 debounced sweep
  sweep.watchLane(jobId, { laneDir });
  for (let i = 0; i < 5; i++) {
    fakeWatch.emit(laneDir, 'PROGRESS.log', 'change');
    await clk.advance(50); // 5 * 50ms = 250ms < 300ms total burst
  }
  // Not fired yet before final 300ms quiet window completes (only 50ms since 5th event)
  assert.equal(readSweepsJsonl(dataDir).length, 4, 'debounce must hold until 300ms after last event');
  await clk.advance(300);
  const afterBurst = readSweepsJsonl(dataDir);
  assert.equal(afterBurst.length, 5, '5 file events inside 300ms must coalesce into exactly 1 sweep');
  assertValidSweepRow(afterBurst[4]);
  sweep.stop();
}

// =========================================================================
// Item 6: lanes.mjs reconcile() hook — Goal Lock lane reaches onLaneEvent(),
//         non-Goal-Lock lane does NOT
// =========================================================================
{
  const root = makeTmp('goallock-t4-lanes-hook-');
  const dataDir = path.join(root, 'data');
  const ledgerDir = path.join(root, 'ledger');
  const ownedLaneDir = path.join(root, 'lanes', 'gl-owned-lane');
  const foreignLaneDir = path.join(root, 'lanes', 'other-lane');
  fs.mkdirSync(ownedLaneDir, { recursive: true });
  fs.mkdirSync(foreignLaneDir, { recursive: true });

  const clk = createVirtualClock();
  const gl = createGoalLock({ dataDir, now: clk.now });
  const t0 = clk.now();
  const { jobId, turnId: tid } = setupLockedDispatchedJob(gl, {
    slug: 'lanes-hook',
    origin: 'devin-cli',
    laneDir: ownedLaneDir,
    pid: 9101,
    pidStartMs: t0 - 1000,
    dispatchedAt: t0,
  });
  writeProgress(ownedLaneDir, `[gl-owned-lane] 03:00 START item 0: job=${jobId} turn=${tid} native=d-91 hi\n`, t0);

  const sweep = createGoalLockSweep({
    goalLock: gl,
    dataDir,
    now: clk.now,
    setIntervalFn: clk.setIntervalFn,
    clearIntervalFn: clk.clearIntervalFn,
    setTimeoutFn: clk.setTimeoutFn,
    clearTimeoutFn: clk.clearTimeoutFn,
    isPidAlive: (p) => p === 9101 || p === 9102,
    processStarts: async () => new Map([[9101, t0 - 1000], [9102, t0 - 1000]]),
  });

  const receivedEvents = [];
  const spiedSweep = {
    ownsLane: (lane) => sweep.ownsLane(lane),
    onLaneEvent: (ev) => {
      receivedEvents.push(ev);
      return sweep.onLaneEvent(ev);
    },
  };

  const ledger = createLedger({ dir: ledgerDir, now: clk.now });
  const lanes = createLanes({
    ledger,
    now: clk.now,
    isPidAlive: (p) => p === 9101 || p === 9102,
    processStarts: async () => new Map([[9101, t0 - 1000], [9102, t0 - 1000]]),
    goalLockSweep: spiedSweep,
    probes: {
      agents: async () => ({ ok: true, views: [] }),
      sessions: async () => ({ ok: true, views: [] }),
      agentops: async () => ({
        ok: true,
        views: [
          {
            id: 'agentops:gl-owned-lane',
            kind: 'agentops',
            title: 'Goal Lock Owned Lane',
            launchedBy: 'agentops',
            source: 'agentops',
            cls: 'measured',
            state: 'running',
            dir: ownedLaneDir,
            engine: 'devin',
            model: null,
            parent: null,
            process: { pid: 9101, startedAt: t0 - 1000 },
            detail: { alive: true },
          },
          {
            id: 'agentops:other-lane',
            kind: 'agentops',
            title: 'Non Goal Lock Lane',
            launchedBy: 'agentops',
            source: 'agentops',
            cls: 'measured',
            state: 'running',
            dir: foreignLaneDir,
            engine: 'devin',
            model: null,
            parent: null,
            process: { pid: 9102, startedAt: t0 - 1000 },
            detail: { alive: true },
          },
        ],
      }),
    },
  });

  await lanes.reconcile();
  assert.equal(receivedEvents.length, 1, 'reconcile() must hand ONLY the Goal Lock-owned lane to onLaneEvent()');
  assert.equal(receivedEvents[0].laneId, 'agentops:gl-owned-lane');
  assert.equal(path.resolve(receivedEvents[0].laneDir), path.resolve(ownedLaneDir));
  sweep.stop();
}

console.log('goallock-sweep.test.mjs: all W2-W7 and lanes.reconcile hook checks passed');
