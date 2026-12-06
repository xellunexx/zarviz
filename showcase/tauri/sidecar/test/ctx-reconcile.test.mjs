// S05 Reconcile Tests: T13 (RC01 ERP forge c7393c1 no-touch + disputed launch question + zero memory writes),
// RC02-RC04, T15 (RC06 cut inflight claimed write missing on disk), RC07 (<=50ms, <=20 stats), RC08, RC09,
// and T21 (dead background lane PID detected, marked ended in ledger, single report with last progress line).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const modUrl = (name) => pathToFileURL(path.join(sidecarDir, name)).href;
const SIDEKICK = path.join(sidecarDir, 'sidekick.mjs');

const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-s05-'));
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
delete process.env.JARVIS_DATA_DIR;
delete process.env.JARVIS_SKILLS_DIR;

const { createInflight, resumeQuestion } = await import(modUrl('inflight.mjs'));
const reconcile = await import(modUrl('reconcile.mjs'));
const store = await import(modUrl('store.mjs'));
const memunify = await import(modUrl('memunify.mjs'));
const { createLedger } = await import(modUrl('ledger.mjs'));
const { createLanes } = await import(modUrl('lanes.mjs'));

const results = [];
async function run(id, fn) {
  if (only && only !== id) return;
  await fn();
  results.push(id);
}

try {
  // T13 / RC01: Golden ERP forge c7393c1 case.
  await run('RC01', async () => {
    const fakeLab = path.join(tmp, 'lab');
    const fakeHome = path.join(tmp, 'home');
    fs.mkdirSync(fakeLab, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });

    const memFile = path.join(tmp, 'memory.json');
    const now = Date.now();
    const commitment = {
      id: 'c7393c1',
      text: 'ERP forge step 0: copy of oneidiottwoidiots into erp-forge',
      status: 'done',
      doneBy: 'model',
      createdAt: now - 2 * 86_400_000,
      doneAt: now - 86_400_000,
    };
    const memPayload = JSON.stringify({ version: 1, commitments: [commitment], facts: [] }, null, 2);
    fs.writeFileSync(memFile, memPayload, 'utf8');

    const touchedPaths = [];
    const spyStat = (p) => {
      touchedPaths.push(String(p));
      return fs.statSync(p);
    };

    const res = reconcile.reconcileState({
      commitments: [
        commitment,
        { id: 'c_notouch', text: `Moved notes into ${path.join(fakeLab, 'oneidiottwoidiots', 'secret')}`, status: 'done', doneBy: 'model', createdAt: now - 10_000, doneAt: now - 5_000 },
      ],
      roots: [fakeLab, fakeHome],
      noTouch: [path.join(fakeLab, 'oneidiottwoidiots'), 'oneidiottwoidiots'],
      now,
      statSync: spyStat,
    });

    const flag = res.commitments.find((x) => x.id === 'c7393c1');
    assert.ok(flag, 'T13/RC01: c7393c1 must be evaluated');
    assert.equal(flag.state, 'disputed', 'T13/RC01: missing erp-forge target must be marked disputed');
    assert.ok(flag.why.includes(path.join(fakeLab, 'erp-forge')), 'T13/RC01: why names missing lab path');
    assert.ok(flag.why.includes(path.join(fakeHome, 'erp-forge')), 'T13/RC01: why names missing home path');

    // RC01 no-touch invariant: ZERO fs calls on any path containing oneidiottwoidiots!
    const badTouch = touchedPaths.filter((p) => p.toLowerCase().includes('oneidiottwoidiots'));
    assert.deepEqual(badTouch, [], `T13/RC01: ZERO fs calls may touch oneidiottwoidiots, saw: ${badTouch.join(', ')}`);

    // Single launch question carries the disputed commitment.
    const q = resumeQuestion([], [], now, { disputed: res.disputed, missingFiles: res.missingFiles });
    assert.ok(q.includes('c7393c1'), 'T13/RC01: single launch question names c7393c1');
    assert.ok(q.includes('erp-forge'), 'T13/RC01: single launch question names missing erp-forge');

    // RC08: memory.json is byte-identical (zero silent rewrites).
    assert.equal(fs.readFileSync(memFile, 'utf8'), memPayload, 'T13/RC08: memory.json must remain byte-identical');
    console.log('T13/RC01 pass: c7393c1 flagged disputed in single launch question, 0 touches on oneidiottwoidiots, memory.json untouched');
  });

  // RC02-RC04: Target exists -> inferred (not verified); no claim -> unverified; operator done -> verified.
  await run('RC02', async () => {
    const fakeLab = path.join(tmp, 'lab-rc02');
    const targetDir = path.join(fakeLab, 'erp-forge');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'README.md'), 'ready', 'utf8');
    const now = Date.now();
    const cExists = { id: 'c02', text: 'Copy of oneidiottwoidiots into erp-forge', status: 'done', doneBy: 'model', createdAt: now - 60_000, doneAt: now - 10_000 };
    const cNoClaim = { id: 'c03', text: 'Talked through architecture ideas', status: 'done', doneBy: 'model', createdAt: now - 60_000, doneAt: now - 10_000 };
    const cOperator = { id: 'c04', text: 'Copy of oneidiottwoidiots into missing-op-dir', status: 'done', doneBy: 'operator', createdAt: now - 60_000, doneAt: now - 10_000 };

    const res = reconcile.reconcileState({
      commitments: [cExists, cNoClaim, cOperator],
      roots: [fakeLab],
      noTouch: ['oneidiottwoidiots'],
      now,
    });
    assert.equal(res.commitments.find((x) => x.id === 'c02')?.state, 'inferred', 'RC02: existing non-empty target -> inferred (never verified)');
    assert.equal(res.commitments.find((x) => x.id === 'c03')?.state, 'unverified', 'RC03: no checkable claim -> unverified');
    assert.equal(res.commitments.find((x) => x.id === 'c04')?.state, 'verified', 'RC04: operator tick -> verified, never flagged');
    assert.equal(res.disputed.length, 0, 'RC02-04: none disputed');
    console.log('RC02-RC04 pass: inferred / unverified / verified states accurate');
  });

  // T15 / RC06: Cut inflight request logged "wrote <path>/out.md" without creating out.md ->
  // single launch question warns both that request was cut off AND that out.md is missing; no auto re-run.
  await run('T15', async () => {
    const inflightFile = path.join(tmp, 'inflight-t15.json');
    const missingOut = path.join(tmp, 'out.md');
    let now = Date.now();
    const inf1 = createInflight({ file: inflightFile, now: () => now });
    inf1.begin({ text: 'Generate release report to out.md' });
    inf1.step(`wrote ${missingOut}`);
    // Simulate sidecar crash (no end() called, missingOut never created).

    now += 10_000;
    const inf2 = createInflight({ file: inflightFile, now: () => now });
    const pending = inf2.pending();
    assert.equal(pending.length, 1, 'T15: cut request persisted across restart');

    const res = reconcile.reconcileState({
      inflightPending: pending,
      now,
    });
    assert.equal(res.missingFiles.length, 1, 'T15: missing claimed file detected');
    assert.equal(res.missingFiles[0].path, missingOut);
    assert.equal(fs.existsSync(missingOut), false, 'T15: reconciler never creates or re-runs side effects');

    const q = resumeQuestion(pending, [], now, { disputed: res.disputed, missingFiles: res.missingFiles });
    assert.ok(q.includes('cut off'), 'T15: launch question mentions cut-off request');
    assert.ok(q.includes('out.md'), 'T15: launch question explicitly warns out.md is missing on disk');
    assert.match(q, /Resume/i, 'T15: waits for operator Resume choice');
    console.log('T15/RC06 pass: cut inflight request with missing claimed out.md warned in single launch question with 0 auto side effects');
  });

  // T21: Dead background agent/lane PID with no HANDOFF.md -> reconciler detects dead PID,
  // records lane.ended in ledger, stops showing as working, reports once with last progress line.
  await run('T21', async () => {
    const ledgerEvents = [];
    const lanes = [
      { id: 'lane-dead-77', name: 'Audit build lane', pid: 999999, state: 'working', lastProgress: 'STILL item 3: running unit tests', handoffExists: false },
      { id: 'lane-live-88', name: 'Healthy worker', pid: 424242, state: 'working', lastProgress: 'STILL item 1: building', handoffExists: false },
    ];
    const reported = new Set();
    const first = reconcile.reconcileDeadLanes({
      lanes,
      isPidAlive: (pid) => pid === 424242,
      recordLedgerEnd: (evt) => ledgerEvents.push(evt),
      alreadyReportedIds: reported,
    });
    assert.equal(first.deadLanes.length, 1, 'T21: detects the single dead-PID lane');
    assert.equal(first.deadLanes[0].id, 'lane-dead-77');
    assert.equal(first.deadLanes[0].state, 'failed', 'T21: dead lane no longer marked working');
    assert.ok(first.notifications[0].includes('STILL item 3: running unit tests'), 'T21: report includes last progress line');
    assert.equal(ledgerEvents.length, 1, 'T21: records lane.ended in ledger');
    assert.equal(ledgerEvents[0].id, 'lane-dead-77');

    // Second cycle must NOT re-report the same dead lane.
    const second = reconcile.reconcileDeadLanes({
      lanes,
      isPidAlive: (pid) => pid === 424242,
      recordLedgerEnd: (evt) => ledgerEvents.push(evt),
      alreadyReportedIds: reported,
    });
    assert.equal(second.notifications.length, 0, 'T21: tells operator once only');
    console.log('T21 pass: dead PID lane detected, marked ended in ledger, reported once with last progress line');
  });

  // RC07 + RC09: Budget <=50ms and <=20 stat calls on 200 commitments + 40 working items + 20 lanes; off/shadow modes.
  await run('RC07', async () => {
    const now = Date.now();
    const commitments = Array.from({ length: 200 }, (_, i) => ({
      id: `c${i}`,
      text: `Copy of src into target-${i}`,
      status: 'done',
      doneBy: 'model',
      createdAt: now - 3600_000,
      doneAt: now - 1000,
    }));
    let statCalls = 0;
    const t0 = performance.now();
    const res = reconcile.reconcileState({
      commitments,
      roots: [path.join(tmp, 'r1'), path.join(tmp, 'r2')],
      now,
      statSync: (p) => { statCalls++; return fs.statSync(p); },
    });
    const ms = performance.now() - t0;
    assert.ok(statCalls <= 20, `RC07: stat calls (${statCalls}) must be <= 20`);
    assert.ok(ms <= 50, `RC07: runtime (${ms.toFixed(1)}ms) must be <= 50ms`);

    const off = reconcile.reconcileState({ mode: 'off', commitments, roots: [tmp], statSync: () => { throw new Error('must not stat when off'); } });
    assert.equal(off.skipped, true, 'RC09: mode off skips reconcile cleanly');
    const shadow = reconcile.reconcileState({ mode: 'shadow', commitments: [commitments[0]], roots: [tmp], now });
    assert.equal(shadow.shadow, true, 'RC09: mode shadow runs but suppresses user-facing question');
    assert.equal(shadow.visibleDisputed.length, 0, 'RC09: shadow mode shows nothing to operator');
    console.log(`RC07/RC09 pass: ${statCalls} stats in ${ms.toFixed(1)}ms (<=20 stats, <=50ms), off/shadow respected`);
  });

  // S05-W1: Manual resync production composition (runResync Phase 1 + real spawned sidekick.mjs "Jarvis, resync")
  // MUST include disk-disputed "done" flags in immediate summary, preserve C08 budget (<=20 stats, <=50ms, 0 memory writes),
  // and NEVER stat any no-touch path (C:\lab\oneidiottwoidiots or configured ctxNoTouch).
  await run('S05-W1', async () => {
    const fakeLab = path.join(tmp, 'w1-lab');
    const fakeHome = path.join(tmp, 'w1-home');
    const forbiddenDir = path.join(fakeLab, 'oneidiottwoidiots');
    fs.mkdirSync(fakeLab, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(forbiddenDir, { recursive: true });

    const now = Date.now();
    const memData = {
      version: 1,
      facts: [],
      commitments: [
        {
          id: 'c_w1_disp',
          text: 'ERP forge step 0: copy of oneidiottwoidiots into erp-forge-missing',
          status: 'done',
          doneBy: 'model',
          createdAt: now - 3600_000,
          doneAt: now - 120_000,
        },
        {
          id: 'c_w1_notouch',
          text: `Saved report into ${path.join(forbiddenDir, 'report.md')}`,
          status: 'done',
          doneBy: 'model',
          createdAt: now - 3600_000,
          doneAt: now - 60_000,
        },
      ],
    };
    fs.mkdirSync(store.DIR, { recursive: true });
    const memFile = path.join(store.DIR, 'memory.json');
    const memRaw = JSON.stringify(memData, null, 2);
    fs.writeFileSync(memFile, memRaw, 'utf8');
    store.reloadMemory({ force: true });

    const statPaths = [];
    const res = await memunify.runResync({
      flushWrites: store.flushWrites,
      reloadMemory: () => store.reloadMemory({ force: true }),
      listFacts: () => store.listAllFacts(),
      listSkills: () => [],
      listJobs: () => [],
      listCommitments: () => store.listCommitments(),
      config: {
        ctxLayers: 'on',
        ledger: true,
        ctxReconcile: 'on',
        ctxReconcileRoots: [fakeLab, fakeHome],
        ctxNoTouch: [forbiddenDir, 'oneidiottwoidiots'],
      },
      reconcileStatSync: (p) => { statPaths.push(String(p)); return fs.statSync(p); },
      reconcileNow: now,
    });

    assert.ok(res.reconciliation, 'S05-W1: runResync Phase 1 returns reconciliation result');
    assert.ok(res.reconciliation.visibleDisputed.some((d) => d.id === 'c_w1_disp'), 'S05-W1: disputed commitment detected in Phase 1');
    assert.ok(res.summary.includes('c_w1_disp'), `S05-W1: immediate resync summary must include disputed id c_w1_disp, got:\n${res.summary}`);
    assert.ok(res.summary.includes('erp-forge-missing'), `S05-W1: immediate resync summary must name missing target, got:\n${res.summary}`);
    assert.ok(statPaths.length <= 20, `S05-W1: Phase 1 stat budget <= 20 (used ${statPaths.length})`);
    assert.ok(res.reconcileMs <= 50, `S05-W1: Phase 1 reconcile portion <= 50ms (took ${res.reconcileMs.toFixed(1)}ms)`);
    assert.deepEqual(
      statPaths.filter((p) => p.toLowerCase().includes('oneidiottwoidiots')),
      [],
      'S05-W1: no-touch path must NEVER be statted during manual resync',
    );
    assert.equal(fs.readFileSync(memFile, 'utf8'), memRaw, 'S05-W1: memory.json stays byte-identical');

    // End-to-end real sidekick.mjs manual "Jarvis, resync" verification!
    const skHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-s05-sk-')));
    try {
      const skDataRoot = path.join(skHome, 'data');
      const skDataDir = path.join(skDataRoot, 'Jarvis', 'Data');
      fs.mkdirSync(skDataDir, { recursive: true });
      fs.writeFileSync(path.join(skDataDir, 'settings.json'), JSON.stringify({
        onboarded: true,
        introDone: true,
        ctxLayers: 'on',
        ctxReconcile: 'on',
        ctxReconcileRoots: [fakeLab, fakeHome],
        ctxNoTouch: [forbiddenDir, 'oneidiottwoidiots'],
      }));
      fs.writeFileSync(path.join(skDataDir, 'memory.json'), memRaw, 'utf8');

      const env = { ...process.env, HOME: skHome, USERPROFILE: skHome, JARVIS_DATA_DIR: skDataRoot, JARVIS_DEVIN: path.join(skHome, 'no-devin.cmd') };
      for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$|^AGENTOPS_/.test(k)) delete env[k];
      const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      let buf = '';
      let stderr = '';
      const uiMsgs = [];
      child.stderr.on('data', (d) => { stderr += d; });
      child.stdout.on('data', (d) => {
        buf += d;
        for (let idx = buf.indexOf('\n'); idx >= 0; idx = buf.indexOf('\n')) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line);
            if (msg.type === 'ui' && msg.msg) uiMsgs.push(msg.msg);
          } catch {}
        }
      });
      const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
      const waitFor = async (pred, label, ms = 10_000) => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          const hit = pred();
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 40));
        }
        assert.fail(`S05-W1(sidekick): timed out waiting for ${label}\nuiMsgs=${JSON.stringify(uiMsgs.slice(-10))}\nstderr=${stderr.slice(-1000)}`);
      };
      try {
        send({ type: 'ui_ready' });
        await new Promise((r) => setTimeout(r, 300));
        send({ type: 'write_tap' });
        const askMsg = await waitFor(() => uiMsgs.find((m) => m.kind === 'ask' && m.bar === true), 'ask bar');
        send({ type: 'answer', id: askMsg.id, text: 'Jarvis, resync', trusted: true });
        const sayMsg = await waitFor(
          () => uiMsgs.find((m) => m.kind === 'say' && typeof m.text === 'string' && m.text.includes('Resynced local state')),
          'resync say summary',
        );
        assert.ok(sayMsg.text.includes('c_w1_disp'), `S05-W1(sidekick): real sidekick resync summary must report disputed c_w1_disp, got:\n${sayMsg.text}`);
        assert.ok(sayMsg.text.includes('erp-forge-missing'), `S05-W1(sidekick): real sidekick resync summary must name missing target, got:\n${sayMsg.text}`);
      } finally {
        child.stdin.end();
        child.kill();
        await new Promise((r) => child.once('exit', r));
      }
    } finally {
      fs.rmSync(skHome, { recursive: true, force: true, maxRetries: 5 });
    }
    console.log('S05-W1 pass: manual resync Phase 1 + real sidekick.mjs report disputed done commitments within budget and no-touch guard');
  });

  // S05-W2: Production composition — dead-PID working lane detected via real createLanes/lanes.reconcile()
  // (and runResync Phase 2 backgroundProbe), flipped to failed in ledger ONCE, emits ONE operator-visible
  // notification with last progress line, idempotent across repeated polls & restarts, and respects no-touch guard.
  await run('S05-W2', async () => {
    const ledgerDir = path.join(tmp, 'w2-ledger');
    const runsDir = path.join(tmp, 'w2-runs');
    const runId = 'dead-worker-w2';
    const runDir = path.join(runsDir, runId);
    const noTouchDir = path.join(tmp, 'w2-lab', 'oneidiottwoidiots');
    fs.mkdirSync(runDir, { recursive: true });
    fs.mkdirSync(noTouchDir, { recursive: true });

    let now = Date.now();
    let workerAlive = true;
    const DEAD_PID = 998877;
    const NOTOUCH_PID = 998878;

    fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({
      runId,
      agent: 'devin',
      displayName: 'Nightly Release Audit',
      status: 'running',
      processId: DEAD_PID,
      startedAt: new Date(now - 5000).toISOString(),
      projectDir: runDir,
    }));
    fs.writeFileSync(path.join(runDir, 'PROGRESS.log'), [
      '04:10 START item 1: lint',
      '04:12 STILL item 2: compiling release bundle',
      '',
    ].join('\n'), 'utf8');

    const touched = [];
    const spyStat = (p) => { touched.push(String(p)); return fs.statSync(p); };
    const spyRead = (p, enc) => { touched.push(String(p)); return fs.readFileSync(p, enc); };
    const notifications = [];

    const makeLanes = (dir = ledgerDir) => {
      const ledger = createLedger({ dir, now: () => now });
      const lanes = createLanes({
        ledger,
        agentsManager: { list: () => [], get: () => null },
        runsDir,
        sessionsDir: path.join(tmp, 'w2-empty-sessions'),
        now: () => now,
        isPidAlive: (pid) => (pid === DEAD_PID ? workerAlive : false),
        processStarts: async (pids) => new Map(pids.map((p) => [p, now - 6000])),
        noTouch: () => [noTouchDir, 'oneidiottwoidiots'],
        onDeadLaneNotification: (msg) => notifications.push(msg),
        statSync: spyStat,
        readFileSync: spyRead,
      });
      return { ledger, lanes };
    };

    const { ledger, lanes } = makeLanes();
    // 1. Cycle 1 while worker PID is alive -> lane is registered and running.
    await lanes.reconcile();
    const liveRec = ledger.lanes().find((l) => l.id === `agentops:${runId}`);
    assert.ok(liveRec && !liveRec.ended && liveRec.state === 'running', 'S05-W2: lane registered as running while PID alive');

    // Also register a manual working lane pointing inside the forbidden no-touch path with a dead PID.
    ledger.append({
      actor: { kind: 'jarvis', id: 'manual' },
      type: 'lane.registered',
      project: null,
      ev: { class: 'measured', source: 'manual', at: now },
      data: {
        lane: 'manual:notouch-dead',
        kind: 'manual',
        title: 'Forbidden Dir Lane',
        launchedBy: 'operator',
        where: { dir: noTouchDir, project: null },
        process: { pid: NOTOUCH_PID, startedAt: now - 5000 },
        item: null,
        parent: null,
        engine: null,
        model: null,
      },
    });
    ledger.append({
      actor: { kind: 'jarvis', id: 'manual' },
      type: 'lane.observed',
      project: null,
      ev: { class: 'measured', source: 'manual', at: now + 100 },
      data: { lane: 'manual:notouch-dead', state: 'running', detail: { alive: true } },
    });

    // 2. Worker PID dies silently without HANDOFF.md or DONE.txt.
    now += 30_000;
    workerAlive = false;
    const cycle2 = await lanes.reconcile();

    const deadRec = ledger.lanes().find((l) => l.id === `agentops:${runId}`);
    assert.ok(deadRec?.ended, 'S05-W2: dead-PID lane must be ended in ledger');
    assert.equal(deadRec.state, 'failed', 'S05-W2: dead-PID lane must flip from working/running to failed');
    assert.equal(deadRec.ended.state, 'failed', 'S05-W2: ledger lane.ended state is failed');

    const manualDeadRec = ledger.lanes().find((l) => l.id === 'manual:notouch-dead');
    assert.equal(manualDeadRec?.ended?.state, 'failed', 'S05-W2: dead-PID manual lane also flips to failed');

    const journalEvents = fs.readdirSync(ledgerDir)
      .filter((f) => f.endsWith('.jsonl'))
      .sort()
      .flatMap((f) => fs.readFileSync(path.join(ledgerDir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    const endedForWorker = journalEvents.filter((e) => e.type === 'lane.ended' && e.data.lane === `agentops:${runId}`);
    assert.equal(endedForWorker.length, 1, 'S05-W2: ledger records lane.ended exactly once');

    const workerNotifs = notifications.filter((m) => m.includes(runId) || m.includes('Nightly Release Audit'));
    assert.equal(workerNotifs.length, 1, `S05-W2: emits exactly one operator-visible notification, got ${workerNotifs.length}`);
    assert.ok(workerNotifs[0].includes('STILL item 2: compiling release bundle'), `S05-W2: notification includes last progress line, got: ${workerNotifs[0]}`);
    assert.ok(Array.isArray(cycle2.deadNotifications) && cycle2.deadNotifications.length >= 1, 'S05-W2: reconcile returns deadNotifications for Phase 2 drift');

    // No-touch guard regression: ZERO stat/read calls ever touched oneidiottwoidiots!
    assert.deepEqual(
      touched.filter((p) => p.toLowerCase().includes('oneidiottwoidiots')),
      [],
      'S05-W2: dead-lane reconciler must NEVER stat or read no-touch paths',
    );

    // 3. Repeated poll in same process + fresh restart produce ZERO duplicate ledger writes or notifications.
    const notifCountBefore = notifications.length;
    now += 15_000;
    await lanes.reconcile();
    const restarted = makeLanes();
    now += 15_000;
    await restarted.lanes.reconcile();

    const journalAfter = fs.readdirSync(ledgerDir)
      .filter((f) => f.endsWith('.jsonl'))
      .sort()
      .flatMap((f) => fs.readFileSync(path.join(ledgerDir, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));
    assert.equal(
      journalAfter.filter((e) => e.type === 'lane.ended' && e.data.lane === `agentops:${runId}`).length,
      1,
      'S05-W2: repeated polls & restart must NOT write duplicate lane.ended events',
    );
    assert.equal(
      notifications.length,
      notifCountBefore,
      'S05-W2: repeated polls & restart must NOT emit duplicate notifications',
    );

    // 4. Also verify Phase 2 runResync backgroundProbe surfaces dead-lane drift once via onDrift.
    const driftMessages = [];
    const runIdB = 'dead-worker-phase2';
    const runDirB = path.join(runsDir, runIdB);
    fs.mkdirSync(runDirB, { recursive: true });
    fs.writeFileSync(path.join(runDirB, 'run.json'), JSON.stringify({
      runId: runIdB,
      agent: 'codex',
      displayName: 'Phase2 Dead Lane',
      status: 'running',
      processId: DEAD_PID,
      startedAt: new Date(now - 5000).toISOString(),
      projectDir: runDirB,
    }));
    fs.writeFileSync(path.join(runDirB, 'PROGRESS.log'), '04:30 STILL item 9: verifying phase2\n', 'utf8');
    workerAlive = true;
    await restarted.lanes.reconcile();
    workerAlive = false;
    now += 20_000;
    const resyncRes = await memunify.runResync({
      listFacts: () => [],
      listSkills: () => [],
      listJobs: () => [],
      config: { ctxLayers: 'on', ledger: true },
      backgroundProbe: async () => {
        const lr = await restarted.lanes.reconcile({ silent: true });
        return { drift: (lr?.deadNotifications?.length ?? 0) > 0, message: (lr?.deadNotifications ?? []).join('; ') };
      },
      onDrift: (msg) => driftMessages.push(msg),
    });
    await resyncRes.phase2Promise;
    assert.equal(driftMessages.length, 1, 'S05-W2: Phase 2 manual resync surfaces dead lane drift once');
    assert.ok(driftMessages[0].includes('STILL item 9: verifying phase2'), `S05-W2: Phase 2 drift carries last progress line: ${driftMessages[0]}`);
    console.log('S05-W2 pass: dead-PID lanes reconciled through production lanes.reconcile + Phase 2 resync, once-only across polls & restarts, no-touch preserved');
  });

  console.log('ctx-reconcile tests: all passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
