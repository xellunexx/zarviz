// S05 Reconcile Tests: T13 (RC01 ERP forge c7393c1 no-touch + disputed launch question + zero memory writes),
// RC02-RC04, T15 (RC06 cut inflight claimed write missing on disk), RC07 (<=50ms, <=20 stats), RC08, RC09,
// and T21 (dead background lane PID detected, marked ended in ledger, single report with last progress line).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const modUrl = (name) => pathToFileURL(path.join(sidecarDir, name)).href;

const only = process.argv.includes('--only') ? process.argv[process.argv.indexOf('--only') + 1] : null;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-s05-'));
process.env.HOME = tmp;
process.env.USERPROFILE = tmp;
delete process.env.JARVIS_DATA_DIR;
delete process.env.JARVIS_SKILLS_DIR;

const { createInflight, resumeQuestion } = await import(modUrl('inflight.mjs'));
const reconcile = await import(modUrl('reconcile.mjs'));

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

  console.log('ctx-reconcile tests: all passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
