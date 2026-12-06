// S03 adversarial test: unconditional canonical parity (facts/rules/skills/jobs <-> knowledge-index.json),
// outside-edit (mtimeMs, size) reload without restart, corrupt backup recovery, two-phase "Jarvis, resync",
// and switchboard visibility. Covers T18, T19, T20, T25 + U1, U2, U3.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-mem-unify-s03-'));
process.env.JARVIS_DATA_DIR = tmpHome;

const { DATA_DIR, CONFIG_PATH } = await import('../datadir.mjs');
const store = await import('../store.mjs');
const jobs = await import('../jobs.mjs');
const skills = await import('../skills.mjs');
const knowledge = await import('../knowledge.mjs');

const MEMORY_FILE = path.join(DATA_DIR, 'memory.json');
const JOBS_FILE = path.join(DATA_DIR, 'jobs.json');
const INDEX_FILE = knowledge.KNOWLEDGE_FILE;

// Touch mtime forward cleanly so Windows filesystem timestamp granularity never hides an outside edit.
function writeExternalJson(file, data) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const prev = fs.existsSync(file) ? fs.statSync(file) : null;
  fs.writeFileSync(file, JSON.stringify(data, null, 2), 'utf8');
  if (prev) {
    const nextSec = Math.max(Date.now() / 1000, prev.mtimeMs / 1000 + 2);
    fs.utimesSync(file, nextSec, nextSec);
  }
}

async function importMemUnify() {
  return await import('../memunify.mjs');
}

// U1: a fact, a rule, a skill, and a job each written through their store land in knowledge-index.json
// in the same call, with NO setting able to skip it (even memAutoReload: false and ctxLayers: 'off').
async function testU1WriteTimeCanonicalParity() {
  await importMemUnify();
  writeExternalJson(CONFIG_PATH, { ctxLayers: 'off', memAutoReload: false, ledger: false });

  const fact = await store.addFact('Deployments target eu-central cluster', {
    memoryType: 'history',
    keywords: ['deployment', 'cluster'],
    context: 'Infrastructure target region',
  });
  let idx = knowledge.loadKnowledgeIndex(INDEX_FILE);
  assert.ok(idx.entries[`fact:${fact.id}`], 'U1: fact written via addFact must land in knowledge-index.json in the same call');

  const rule = await store.addFact('Never push directly to main without review', {
    rule: true,
    memoryType: 'rule',
    keywords: ['git', 'main'],
    context: 'Standing branch safety rule',
  });
  idx = knowledge.loadKnowledgeIndex(INDEX_FILE);
  assert.ok(idx.entries[`fact:${rule.id}`], 'U1: rule written via addFact(rule:true) must land in knowledge-index.json in the same call');
  assert.equal(idx.entries[`fact:${rule.id}`].memoryType, 'rule', 'U1: rule index entry preserves memoryType=rule');

  const sk = await skills.saveSkill({
    name: 'deploy-smoke-check',
    description: 'Run post-deploy health checks on eu-central',
    steps: '1. Check health endpoint.\n2. Verify error budget.',
  });
  idx = knowledge.loadKnowledgeIndex(INDEX_FILE);
  assert.ok(idx.entries[`skill:${sk.slug}`], 'U1: skill written via saveSkill must land in knowledge-index.json in the same call');

  const job = await jobs.addJob({
    title: 'Morning cluster digest',
    brief: 'Summarize overnight eu-central alerts',
    type: 'researcher',
    due: 'in 2h',
    repeat: 'daily',
  });
  idx = knowledge.loadKnowledgeIndex(INDEX_FILE);
  assert.ok(idx.entries[`job:${job.id}`], 'U1: job written via addJob must land in knowledge-index.json in the same call');

  // Verify deletes/updates also stay in parity in the same call.
  await jobs.updateJob(job.id, { title: 'Updated cluster digest' });
  idx = knowledge.loadKnowledgeIndex(INDEX_FILE);
  assert.match(String(idx.entries[`job:${job.id}`]?.why ?? idx.entries[`job:${job.id}`]?.title ?? ''), /Updated cluster digest/, 'U1: updateJob updates index entry in the same call');

  await skills.deleteSkill(sk.slug);
  idx = knowledge.loadKnowledgeIndex(INDEX_FILE);
  assert.equal(idx.entries[`skill:${sk.slug}`], undefined, 'U1: deleteSkill removes index entry in the same call');

  console.log('U1 pass: fact, rule, skill, and job writes/updates/deletes land in knowledge-index.json unconditionally in same call');
}

// T18: Externally edit memory.json (add pinned rule), jobs.json (change job title), and settings.json (toggle flag)
// while running -> next turn observes all three without restart AND does not clobber them on next write.
async function testT18ExternalEditsObservedAndNotClobbered() {
  const memunify = await importMemUnify();
  writeExternalJson(CONFIG_PATH, { ctxLayers: 'off', memAutoReload: true, ledger: true });
  const cfg = { ctxLayers: 'off', memAutoReload: true, ledger: true };
  const reloadCfg = memunify.createConfigReloader(CONFIG_PATH, cfg);

  // Seed initial job & fact through stores so RAM caches are populated.
  const j = await jobs.addJob({ title: 'Initial job title', brief: 'Check build status', type: 'researcher', due: 'in 3h' });
  await store.addFact('Seed fact before external edit');
  await store.flushWrites();

  // Externally mutate memory.json, jobs.json, and settings.json (simulating another process).
  const memDisk = JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'));
  memDisk.facts.push({
    id: 'fext99',
    text: 'Always run smoke checks before tagging a release',
    rule: true,
    memoryType: 'rule',
    keywords: ['release', 'smoke'],
    context: 'Release gate rule added externally',
    createdAt: Date.now(),
  });
  writeExternalJson(MEMORY_FILE, memDisk);

  const jobsDisk = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf8'));
  const targetJob = jobsDisk.jobs.find((x) => x.id === j.id);
  targetJob.title = 'Externally renamed build job';
  writeExternalJson(JOBS_FILE, jobsDisk);

  writeExternalJson(CONFIG_PATH, { ctxLayers: 'on', memAutoReload: true, ledger: false });

  // Next turn (no restart): reload changed config + read stores.
  reloadCfg();
  assert.equal(cfg.ctxLayers, 'on', 'T18: external settings.json edit observed without restart');
  assert.equal(cfg.ledger, false, 'T18: external settings.json flag toggle observed without restart');

  const rulesNow = store.listRules();
  assert.ok(rulesNow.some((r) => r.id === 'fext99' && r.rule === true), 'T18: externally added pinned rule in memory.json observed without restart');

  const jobNow = jobs.getJob(j.id);
  assert.equal(jobNow?.title, 'Externally renamed build job', 'T18: externally renamed job in jobs.json observed without restart');

  // Next write must NOT clobber the externally added rule or externally renamed job.
  await store.addFact('Another fact written after external edit');
  await jobs.addJob({ title: 'Second job after external edit', brief: 'Check logs', type: 'researcher', due: 'in 4h' });
  await store.flushWrites();

  const memAfter = JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'));
  assert.ok(memAfter.facts.some((f) => f.id === 'fext99'), 'T18: next store write must not clobber external rule');
  const jobsAfter = JSON.parse(fs.readFileSync(JOBS_FILE, 'utf8'));
  assert.equal(jobsAfter.jobs.find((x) => x.id === j.id)?.title, 'Externally renamed build job', 'T18: next jobs write must not clobber external job rename');

  console.log('T18 pass: external edits to memory.json, jobs.json, and settings.json observed without restart and never clobbered');
}

// U2: A store file edited from outside AND an index entry deleted from outside are both detected and repaired
// before the next prompt is built, with memAutoReload BOTH true AND false for the index case, and logged.
async function testU2PrePromptParityRepairAndLogging() {
  const memunify = await importMemUnify();
  const f = await store.addFact('Telemetry token rotates weekly', {
    memoryType: 'history',
    keywords: ['telemetry'],
    context: 'Security rotation',
  });
  await store.flushWrites();

  // Case A (memAutoReload: true): outside edit to memory.json + outside deletion from knowledge-index.json.
  const memDisk = JSON.parse(fs.readFileSync(MEMORY_FILE, 'utf8'));
  memDisk.facts.push({ id: 'fout01', text: 'Outside edited fact about billing', memoryType: 'history', keywords: ['billing'], context: 'Billing ops', createdAt: Date.now() });
  writeExternalJson(MEMORY_FILE, memDisk);

  const idxDisk1 = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
  delete idxDisk1.entries[`fact:${f.id}`];
  writeExternalJson(INDEX_FILE, idxDisk1);

  const logs1 = [];
  const res1 = memunify.prepareTurnParity({
    autoReload: true,
    reloadMemory: () => store.reloadMemory?.(),
    reloadJobs: () => jobs.reloadJobs?.(),
    listFacts: () => store.listFacts(),
    listSkills: () => skills.listSkills(),
    listJobs: () => jobs.listJobs(),
    indexFile: INDEX_FILE,
    logLine: (kind, payload) => logs1.push({ kind, payload }),
  });
  assert.ok(res1.rebuilt >= 2, `U2(autoReload=true): must rebuild deleted + outside-added entries (got ${res1.rebuilt})`);
  const idxAfter1 = knowledge.loadKnowledgeIndex(INDEX_FILE);
  assert.ok(idxAfter1.entries[`fact:${f.id}`], 'U2(autoReload=true): deleted index entry repaired before prompt');
  assert.ok(idxAfter1.entries['fact:fout01'], 'U2(autoReload=true): outside-edited store entry repaired before prompt');
  assert.ok(logs1.some((l) => l.kind === 'mem_parity_repaired'), 'U2(autoReload=true): parity repair reported in log');

  // Case B (memAutoReload: false): outside deletion from knowledge-index.json MUST STILL be repaired before prompt!
  const idxDisk2 = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8'));
  delete idxDisk2.entries[`fact:${f.id}`];
  writeExternalJson(INDEX_FILE, idxDisk2);

  const logs2 = [];
  const res2 = memunify.prepareTurnParity({
    autoReload: false,
    reloadMemory: () => store.reloadMemory?.(),
    reloadJobs: () => jobs.reloadJobs?.(),
    listFacts: () => store.listFacts(),
    listSkills: () => skills.listSkills(),
    listJobs: () => jobs.listJobs(),
    indexFile: INDEX_FILE,
    logLine: (kind, payload) => logs2.push({ kind, payload }),
  });
  assert.ok(res2.rebuilt >= 1, 'U2(autoReload=false): index parity MUST still run and repair deleted entry even when memAutoReload is false');
  const idxAfter2 = knowledge.loadKnowledgeIndex(INDEX_FILE);
  assert.ok(idxAfter2.entries[`fact:${f.id}`], 'U2(autoReload=false): deleted entry restored in knowledge-index.json');
  assert.ok(logs2.some((l) => l.kind === 'mem_parity_repaired'), 'U2(autoReload=false): repair logged even when memAutoReload is false');

  console.log('U2 pass: pre-prompt parity detects & repairs outside store edits and index deletions with memAutoReload on and off, and logs repair');
}

// T19: Corrupt memory.json with truncated JSON (valid memory.json.bak present) + delete knowledge-index.json ->
// corrupt preserved as memory.json.corrupt-*, live facts restore from .bak, knowledge-index.json auto-rebuilds
// so keyword query returns linked item, and 1-line warning is surfaced.
async function testT19CorruptMemoryRecoveryAndIndexRebuild() {
  const memunify = await importMemUnify();
  const f = await store.addFact('Quantum widget serial is QW-9000', {
    memoryType: 'history',
    keywords: ['quantum'],
    context: 'Hardware inventory',
  });
  await store.flushWrites();
  // Ensure memory.json.bak has the valid snapshot including our fact.
  fs.copyFileSync(MEMORY_FILE, `${MEMORY_FILE}.bak`);
  // Corrupt memory.json with truncated JSON and delete knowledge-index.json (+ its bak so rebuild is forced).
  fs.writeFileSync(MEMORY_FILE, '{"version":1,"commitments":[],"facts":[{TRUNCATED', 'utf8');
  const tNext = Date.now() / 1000 + 4;
  fs.utimesSync(MEMORY_FILE, tNext, tNext);
  fs.rmSync(INDEX_FILE, { force: true });
  fs.rmSync(`${INDEX_FILE}.bak`, { force: true });

  const logs = [];
  const res = await memunify.runResync({
    flushWrites: store.flushWrites,
    reloadMemory: () => store.reloadMemory({ force: true }),
    reloadJobs: () => jobs.reloadJobs({ force: true }),
    reloadConfig: () => {},
    getRecoveryInfo: () => store.getMemoryRecoveryInfo(),
    listFacts: () => store.listFacts(),
    listSkills: () => skills.listSkills(),
    listJobs: () => jobs.listJobs(),
    config: { ctxLayers: 'on', ledger: true, memAutoReload: true },
    indexFile: INDEX_FILE,
    logLine: (kind, payload) => logs.push({ kind, payload }),
  });

  const corruptFiles = fs.readdirSync(DATA_DIR).filter((n) => n.startsWith('memory.json.corrupt-'));
  assert.ok(corruptFiles.length >= 1, 'T19: corrupt memory.json preserved as memory.json.corrupt-*');
  assert.ok(store.listFacts().some((x) => x.id === f.id), 'T19: live facts restored cleanly from memory.json.bak');
  assert.ok(fs.existsSync(INDEX_FILE), 'T19: deleted knowledge-index.json auto-rebuilt');

  const rebuiltIdx = knowledge.loadKnowledgeIndex(INDEX_FILE);
  const assembled = knowledge.assembleKnowledge({
    text: 'what is the quantum serial',
    registry: rebuiltIdx.subjects,
    entries: rebuiltIdx.entries,
    facts: store.listFacts(),
    skills: skills.listSkills(),
    jobs: jobs.listJobs(),
  });
  assert.ok(assembled.factIds.includes(f.id), 'T19: keyword query returns linked item after auto-rebuild');
  assert.match(res.summary, /corrupt|restored|backup/i, 'T19: surfaces 1-line recovery warning in summary');

  console.log('T19 pass: corrupt memory.json set aside, restored from .bak, knowledge-index.json auto-rebuilt, keyword query hit');
}

// T20: ctxLayers: 'off' and ledger: false -> "Jarvis, resync" runs without crashing, visibly reports which
// protective switches are off, and offers re-enable hint.
async function testT20SwitchboardVisibilityOnResync() {
  const memunify = await importMemUnify();
  assert.equal(memunify.isResyncAsk('Jarvis, resync'), true, 'T20: recognizes "Jarvis, resync"');
  assert.equal(memunify.isResyncAsk('sync up'), true, 'T20: recognizes "sync up"');
  assert.equal(memunify.isResyncAsk('hello there'), false, 'T20: does not false-trigger on ordinary chat');

  const res = await memunify.runResync({
    flushWrites: store.flushWrites,
    reloadMemory: () => store.reloadMemory({ force: true }),
    reloadJobs: () => jobs.reloadJobs({ force: true }),
    reloadConfig: () => {},
    listFacts: () => store.listFacts(),
    listSkills: () => skills.listSkills(),
    listJobs: () => jobs.listJobs(),
    config: { ctxLayers: 'off', ledger: false, memAutoReload: true },
    indexFile: INDEX_FILE,
  });

  assert.ok(res.switchesOff.some((s) => /ctxLayers/i.test(s)), 'T20: reports ctxLayers off');
  assert.ok(res.switchesOff.some((s) => /ledger/i.test(s)), 'T20: reports ledger off');
  assert.match(res.summary, /ctxLayers.*off/i, 'T20: summary visibly mentions ctxLayers off');
  assert.match(res.summary, /ledger.*off|ledger.*false/i, 'T20: summary visibly mentions ledger off');
  assert.match(res.summary, /re-enable|Settings|Memory/i, 'T20: summary offers re-enable guidance');

  console.log('T20 pass: resync reports disabled protective switches (ctxLayers, ledger) without crashing');
}

// T25: Delete 10 entries from knowledge-index.json, insert 5 orphaned IDs, preserve operator aliases[] ->
// "Jarvis, resync" rebuilds 10, prunes 5, preserves aliases[], reports exact counts (+10 rebuilt, -5 pruned).
async function testT25IndexParityExactCountsAndAliasPreservation() {
  const memunify = await importMemUnify();
  // Ensure at least 10 distinct facts exist.
  const seededIds = [];
  for (let i = 0; i < 10; i++) {
    const f = await store.addFact(`Parity test fact number ${i} about alpha${i}`, {
      memoryType: 'history',
      keywords: [`alpha${i}`],
      context: `Parity context ${i}`,
    });
    seededIds.push(f.id);
  }
  await store.flushWrites();

  // Mutate knowledge-index.json directly: delete the 10 entries, insert 5 orphans, add custom operator alias[].
  const idx = knowledge.loadKnowledgeIndex(INDEX_FILE);
  for (const id of seededIds) delete idx.entries[`fact:${id}`];
  for (let i = 0; i < 5; i++) {
    idx.entries[`fact:orphan_${i}`] = { kind: 'fact', id: `orphan_${i}`, memoryType: 'history', keywords: ['ghost'], context: 'Deleted item' };
  }
  idx.subjects['alpha0'] = { label: 'alpha0', aliases: ['alpha0', 'custom-operator-alias'] };
  writeExternalJson(INDEX_FILE, idx);

  const res = await memunify.runResync({
    flushWrites: store.flushWrites,
    reloadMemory: () => store.reloadMemory({ force: true }),
    reloadJobs: () => jobs.reloadJobs({ force: true }),
    reloadConfig: () => {},
    listFacts: () => store.listFacts(),
    listSkills: () => skills.listSkills(),
    listJobs: () => jobs.listJobs(),
    config: { ctxLayers: 'on', ledger: true, memAutoReload: true },
    indexFile: INDEX_FILE,
  });

  assert.equal(res.parity.rebuilt, 10, `T25: expected exactly 10 rebuilt entries, got ${res.parity.rebuilt}`);
  assert.equal(res.parity.pruned, 5, `T25: expected exactly 5 pruned orphans, got ${res.parity.pruned}`);
  assert.match(res.summary, /\+10 rebuilt/i, 'T25: summary reports +10 rebuilt');
  assert.match(res.summary, /-5 pruned/i, 'T25: summary reports -5 pruned');

  const after = knowledge.loadKnowledgeIndex(INDEX_FILE);
  for (const id of seededIds) assert.ok(after.entries[`fact:${id}`], `T25: rebuilt entry fact:${id}`);
  for (let i = 0; i < 5; i++) assert.equal(after.entries[`fact:orphan_${i}`], undefined, `T25: pruned orphan_${i}`);
  assert.ok(after.subjects['alpha0']?.aliases?.includes('custom-operator-alias'), 'T25: operator aliases[] preserved');

  console.log('T25 pass: rebuilt +10 missing entries, pruned -5 orphans, preserved operator aliases[]');
}

// U3: Resync phrase returns Phase-1 diff summary within C08 budget (<=150 ms) on fixture and NEVER writes
// to store files it only needed to read (memory.json, jobs.json, settings.json).
async function testU3ResyncBudgetAndReadOnlyStores() {
  const memunify = await importMemUnify();
  await store.flushWrites();
  // Ensure clean parity first so even knowledge-index.json needs no rewrite.
  memunify.ensureIndexParity({
    facts: store.listFacts(),
    skills: skills.listSkills(),
    jobs: jobs.listJobs(),
    indexFile: INDEX_FILE,
  });

  const beforeMtimes = {
    memory: fs.statSync(MEMORY_FILE).mtimeMs,
    jobs: fs.statSync(JOBS_FILE).mtimeMs,
    config: fs.statSync(CONFIG_PATH).mtimeMs,
    index: fs.statSync(INDEX_FILE).mtimeMs,
  };

  let bgStarted = false;
  let bgFinished = false;
  const t0 = performance.now();
  const res = await memunify.runResync({
    flushWrites: store.flushWrites,
    reloadMemory: () => store.reloadMemory({ force: true }),
    reloadJobs: () => jobs.reloadJobs({ force: true }),
    reloadConfig: () => {},
    listFacts: () => store.listFacts(),
    listSkills: () => skills.listSkills(),
    listJobs: () => jobs.listJobs(),
    config: { ctxLayers: 'on', ledger: true, memAutoReload: true },
    indexFile: INDEX_FILE,
    backgroundProbe: async () => {
      bgStarted = true;
      await new Promise((r) => setTimeout(r, 80));
      bgFinished = true;
      return { drift: false, message: '' };
    },
  });
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs <= 150, `U3: Phase-1 resync must finish within C08 150ms budget (took ${elapsedMs.toFixed(1)}ms)`);
  assert.ok(res.phase1Ms <= 150, `U3: reported phase1Ms (${res.phase1Ms.toFixed(1)}ms) <= 150ms`);
  assert.equal(bgFinished, false, 'U3: Phase-1 returns immediately without blocking on Phase-2 background probe');
  assert.equal(fs.statSync(MEMORY_FILE).mtimeMs, beforeMtimes.memory, 'U3: resync never writes to memory.json when only reading');
  assert.equal(fs.statSync(JOBS_FILE).mtimeMs, beforeMtimes.jobs, 'U3: resync never writes to jobs.json when only reading');
  assert.equal(fs.statSync(CONFIG_PATH).mtimeMs, beforeMtimes.config, 'U3: resync never writes to settings.json when only reading');
  assert.equal(fs.statSync(INDEX_FILE).mtimeMs, beforeMtimes.index, 'U3: resync never writes to knowledge-index.json when already in parity');

  await res.phase2Promise;
  assert.equal(bgStarted && bgFinished, true, 'U3: Phase-2 background probe completes asynchronously');

  console.log(`U3 pass: Phase-1 resync completed in ${elapsedMs.toFixed(1)}ms (<=150ms) with 0 store writes and non-blocking Phase-2`);
}

// X1: jobs.takeDueJobs() writes jobs.json and MUST sync updated schedule to knowledge-index.json in the same call.
async function testX1TakeDueJobsSameCallParity() {
  const now = Date.now() + 600_000;
  const dueAt = now - 60_000;
  const j = await jobs.addJob({
    title: 'TakeDue parity check',
    brief: 'Verify takeDueJobs updates knowledge-index.json in the same call.',
    type: 'researcher',
    due: dueAt,
    repeat: 'daily',
  }, dueAt - 10_000);
  await store.flushWrites();

  const beforeIdx = knowledge.loadKnowledgeIndex(INDEX_FILE);
  const beforeWhen = beforeIdx.entries[`job:${j.id}`]?.when;
  assert.ok(beforeWhen, 'X1: baseline job entry exists');

  const fired = await jobs.takeDueJobs(now);
  assert.ok(fired.some((x) => x.id === j.id), 'X1: takeDueJobs fired the due job');
  const updatedJob = jobs.getJob(j.id);
  assert.ok(updatedJob.due > now, 'X1: repeating job moved to next due time');

  const afterIdx = knowledge.loadKnowledgeIndex(INDEX_FILE);
  const afterEntry = afterIdx.entries[`job:${j.id}`];
  assert.ok(afterEntry, 'X1: job entry still exists after takeDueJobs');
  assert.equal(afterEntry.when, new Date(updatedJob.due).toISOString(), 'X1: takeDueJobs must update job.when in knowledge-index.json in the same call');
  assert.notEqual(afterEntry.when, beforeWhen, 'X1: job.when in index must advance immediately');
  console.log('X1 pass: takeDueJobs updates knowledge-index.json in the same call');
}

// X2: jobs.markRun() writes jobs.json and MUST sync run metadata to knowledge-index.json in the same call.
async function testX2MarkRunSameCallParity() {
  const now = Date.now() + 1_200_000;
  const j = await jobs.addJob({
    title: 'MarkRun parity check',
    brief: 'Verify markRun updates knowledge-index.json in the same call.',
    type: 'researcher',
    due: now + 3_600_000,
  }, now - 5_000);
  await store.flushWrites();

  const ran = await jobs.markRun(j.id, { agentId: 'ag-x2', error: 'probe-timeout' }, now);
  assert.equal(ran.runs, 1);

  const afterIdx = knowledge.loadKnowledgeIndex(INDEX_FILE);
  const afterEntry = afterIdx.entries[`job:${j.id}`];
  assert.ok(afterEntry, 'X2: job entry exists after markRun');
  assert.equal(afterEntry.runs, 1, 'X2: markRun must sync runs count into knowledge-index.json in the same call');
  assert.equal(afterEntry.lastRunAt, new Date(now).toISOString(), 'X2: markRun must sync lastRunAt into knowledge-index.json in the same call');
  assert.equal(afterEntry.lastError, 'probe-timeout', 'X2: markRun must sync lastError into knowledge-index.json in the same call');
  console.log('X2 pass: markRun updates knowledge-index.json in the same call');
}

// F4: stampChanged kills rmu2 (size change at equal mtime) AND detects equal-size content edits with mtime restored.
async function testF4StampChangedSizeAndEqualSizeRestoredMtime() {
  const memunify = await importMemUnify();
  // Directly kill rmu2 (dropping prev.size !== next.size even when mtimeMs and hash match/are omitted).
  assert.equal(
    memunify.stampChanged(
      { exists: true, mtimeMs: 1_700_000_000_000, size: 100 },
      { exists: true, mtimeMs: 1_700_000_000_000, size: 108 },
    ),
    true,
    'F4(rmu2): stampChanged must return true when size changes at identical mtimeMs',
  );
  assert.equal(
    memunify.stampChanged(
      { exists: true, mtimeMs: 1_700_000_000_000, size: 100, hash: 'same' },
      { exists: true, mtimeMs: 1_700_000_000_000, size: 108, hash: 'same' },
    ),
    true,
    'F4(rmu2-hash): stampChanged must still check size even if hashes match',
  );

  // Equal-size content edit on disk with mtime restored verbatim: reload & parity MUST still detect it.
  const seeded = await store.addFact('Equal-size probe token AAAA-1111 for F4.', {
    memoryType: 'history',
    keywords: ['f4probe'],
    context: 'F4 equal-size check',
  });
  await store.flushWrites();
  const fixedSec = Math.floor(Date.now() / 1000) - 60;
  fs.utimesSync(MEMORY_FILE, fixedSec, fixedSec);
  memunify.setAutoReloadEnabled(true);
  store.reloadMemory({ force: true });

  const rawBefore = fs.readFileSync(MEMORY_FILE, 'utf8');
  const statBefore = fs.statSync(MEMORY_FILE);
  const rawAfter = rawBefore.replace('AAAA-1111', 'BBBB-2222');
  assert.equal(Buffer.byteLength(rawAfter, 'utf8'), Buffer.byteLength(rawBefore, 'utf8'), 'F4 setup: replacement must be exact same byte size');
  fs.writeFileSync(MEMORY_FILE, rawAfter, 'utf8');
  fs.utimesSync(MEMORY_FILE, fixedSec, fixedSec);

  const statAfter = fs.statSync(MEMORY_FILE);
  assert.equal(statAfter.size, statBefore.size, 'F4 setup: disk size identical');
  assert.equal(statAfter.mtimeMs, statBefore.mtimeMs, 'F4 setup: disk mtime restored');

  const reloaded = store.reloadMemory();
  assert.equal(reloaded, true, 'F4: reloadMemory MUST detect equal-size content change with restored mtime');
  assert.ok(
    store.listFacts().some((f) => f.id === seeded.id && f.text.includes('BBBB-2222')),
    'F4: reloaded fact contains the equal-size edited text',
  );

  const parity = memunify.prepareTurnParity({
    autoReload: true,
    reloadMemory: () => store.reloadMemory(),
    reloadJobs: () => jobs.reloadJobs(),
    listFacts: () => store.listFacts(),
    listSkills: () => skills.listSkills(),
    listJobs: () => jobs.listJobs(),
    indexFile: INDEX_FILE,
  });
  assert.ok(parity.updated >= 1 || parity.rebuilt >= 1, 'F4: prepareTurnParity updates knowledge-index.json for equal-size edit');
  const idx = knowledge.loadKnowledgeIndex(INDEX_FILE);
  assert.ok(idx.entries[`fact:${seeded.id}`]?.text?.includes('BBBB-2222'), 'F4: knowledge-index.json carries updated equal-size text');
  console.log('F4 pass: stampChanged detects size changes at equal mtime and equal-size edits with restored mtime');
}

const tests = [
  ['U1', testU1WriteTimeCanonicalParity],
  ['T18', testT18ExternalEditsObservedAndNotClobbered],
  ['U2', testU2PrePromptParityRepairAndLogging],
  ['T19', testT19CorruptMemoryRecoveryAndIndexRebuild],
  ['T20', testT20SwitchboardVisibilityOnResync],
  ['T25', testT25IndexParityExactCountsAndAliasPreservation],
  ['U3', testU3ResyncBudgetAndReadOnlyStores],
  ['X1', testX1TakeDueJobsSameCallParity],
  ['X2', testX2MarkRunSameCallParity],
  ['F4', testF4StampChangedSizeAndEqualSizeRestoredMtime],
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
  console.log('mem-unify-resync tests: all passed');
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
