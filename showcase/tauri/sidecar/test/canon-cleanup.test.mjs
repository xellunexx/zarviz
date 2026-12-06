// AC8 S10 4-Batch Junk Cleanup Tests (T-CLN1..4):
// Zero silent deletes anywhere. Every cleanup lands in batches 1-4 -> confirm cards -> mutates ONLY on explicit confirm.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const modUrl = (name) => pathToFileURL(path.join(sidecarDir, name)).href;

const tmpHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-canon-cln-')));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
process.env.JARVIS_DATA_DIR = path.join(tmpHome, 'live-root');
delete process.env.JARVIS_SKILLS_DIR;
process.on('exit', () => { try { fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 5 }); } catch {} });

const migrate = await import(modUrl('migrate-unify.mjs'));
const rq = await import(modUrl('reviewqueue.mjs'));
const store = await import(modUrl('store.mjs'));
const workingset = await import(modUrl('workingset.mjs'));
const memunify = await import(modUrl('memunify.mjs'));

const sha = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');

// T-CLN1: runMigrationStaging stages all 4 batches covering rules/unpin, stale working items, completed one-off jobs,
// numeric-word duplicates ("tenfold" vs "10x"), filler keyword strips, D1-blocked sinks, shadowed SB skills, and builtin canon
// while leaving ALL source files byte-identical!
async function testTCLN1FourBatchStagingZeroSilentMutation() {
  const srcData = path.join(tmpHome, 'src-data');
  const srcSkills = path.join(tmpHome, 'src-skills');
  const srcSbSkills = path.join(tmpHome, 'src-sb-skills');
  const outDir = path.join(tmpHome, 'staging-out');
  fs.mkdirSync(srcData, { recursive: true });
  fs.mkdirSync(path.join(srcSkills, 'continuous-orchestration'), { recursive: true });
  fs.mkdirSync(path.join(srcSbSkills, 'continuous-orchestration'), { recursive: true });

  const now = Date.parse('2026-12-06T06:00:00Z');
  const memDoc = {
    version: 1,
    commitments: [],
    facts: [
      { id: 'f72bc6b', text: 'Jarvis improved memory recall speed tenfold after S08 rewrite.', rule: true, createdAt: now - 500_000 },
      { id: 'f97a2c0', text: 'Jarvis improved memory recall speed 10x after S08 rewrite.', rule: true, createdAt: now - 400_000 },
      { id: 'f_exp', text: 'One-off quota note valid on 2026-12-04 only.', createdAt: now - 300_000 },
      { id: 'f_filler', text: 'Cloudflare worker handles edge routing.', keywords: ['actually', 'something', 'cloudflare'], createdAt: now - 200_000 },
    ],
  };
  const wsDoc = {
    version: 1,
    items: [
      { id: 'w8445b0', kind: 'open', text: 'ctxLayers is currently off and needs enabling.', status: 'open', createdAt: now - 500_000 },
      { id: 'w_closed1', kind: 'open', text: 'Old finished task.', status: 'closed', createdAt: now - 900_000 },
    ],
  };
  const jobsDoc = {
    version: 1,
    jobs: [
      { id: 'j0263d3', title: 'One-off check', brief: 'Run once', repeat: null, due: null, runs: 1 },
      { id: 'j484c75', title: 'Idle closeout', brief: 'Every 2 hours closeout', repeat: 'every 2 hours', due: now + 3600_000, runs: 5 },
    ],
  };
  const settingsDoc = {
    ctxLayers: 'on',
    memorySinks: ['agent-memory', 'knowledge-graph-memory', 'hindsight-memory'],
  };
  const idxDoc = { version: 1, subjects: {}, entries: {} };

  const files = {
    mem: path.join(srcData, 'memory.json'),
    ws: path.join(srcData, 'working-set.json'),
    jobs: path.join(srcData, 'jobs.json'),
    settings: path.join(srcData, 'settings.json'),
    idx: path.join(srcData, 'knowledge-index.json'),
  };
  fs.writeFileSync(files.mem, JSON.stringify(memDoc, null, 2), 'utf8');
  fs.writeFileSync(files.ws, JSON.stringify(wsDoc, null, 2), 'utf8');
  fs.writeFileSync(files.jobs, JSON.stringify(jobsDoc, null, 2), 'utf8');
  fs.writeFileSync(files.settings, JSON.stringify(settingsDoc, null, 2), 'utf8');
  fs.writeFileSync(files.idx, JSON.stringify(idxDoc, null, 2), 'utf8');
  fs.writeFileSync(path.join(srcSkills, 'continuous-orchestration', 'SKILL.md'), '---\nname: continuous-orchestration\ndescription: short\n---\nshort\n', 'utf8');
  fs.writeFileSync(path.join(srcSbSkills, 'continuous-orchestration', 'SKILL.md'), '---\nname: continuous-orchestration\ndescription: full\n---\n' + 'full orchestration guide\n'.repeat(30), 'utf8');

  const before = Object.fromEntries(Object.entries(files).map(([k, p]) => [k, sha(p)]));

  const res = await migrate.runMigrationStaging({
    dataDir: srcData,
    skillsDir: srcSkills,
    secondBrainSkillsDir: srcSbSkills,
    outDir,
    runTime: now,
  });

  // Source stores MUST stay byte-identical!
  for (const [k, p] of Object.entries(files)) {
    assert.equal(sha(p), before[k], `T-CLN1: source ${k} MUST remain byte-identical`);
  }

  const [b1, b2, b3, b4] = res.batches;
  assert.ok(b2.items.some((x) => x.id === 'w8445b0' && x.override?.action === 'close_working'), 'T-CLN1: Batch 2 stages contradictory open working item w8445b0');
  assert.ok(b2.items.some((x) => x.id === 'w_closed1' && x.override?.action === 'prune_closed_working'), 'T-CLN1: Batch 2 stages closed working item prune');
  assert.ok(b2.items.some((x) => x.id === 'j0263d3' && x.override?.action === 'archive_job'), 'T-CLN1: Batch 2 stages completed one-off job j0263d3');
  assert.ok(b3.items.some((x) => x.id === 'f97a2c0' && x.category === 'duplicate' && x.proposed?.duplicateOf === 'f72bc6b'), 'T-CLN1: Batch 3 catches tenfold/10x numeric duplicate');
  assert.ok(b3.items.some((x) => x.category === 'prune_sink' && x.id === 'agent-memory'), 'T-CLN1: Batch 3 stages D1-blocked memory sinks');
  assert.ok(b4.items.some((x) => x.kind === 'canon' && x.id === 'agentops-v4-delegation-policy'), 'T-CLN1: Batch 4 seeds missing builtin canon:agentops-v4-delegation-policy');
  assert.ok(b4.items.some((x) => x.category === 'shadowed_skill' && x.id === 'continuous-orchestration'), 'T-CLN1: Batch 4 flags shadowed second-brain skill');
  console.log('T-CLN1 pass: 4 batches cover working/jobs/numeric-dupes/sinks/shadowed-skill/canon with source stores byte-identical');
  return outDir;
}

// T-CLN2: Confirming a Batch 2 close_working card closes w8445b0; denying leaves it untouched and tombstoned.
async function testTCLN2CloseWorkingConfirmAndDeny() {
  const wConfirm = await workingset.addWorkingItem({ kind: 'open', text: 'Stale ctxLayers off item (to confirm close)', ref: 'cln2-a' });
  const wDeny = await workingset.addWorkingItem({ kind: 'open', text: 'Stale item (to deny close)', ref: 'cln2-b' });

  const qDir = path.join(tmpHome, 'pending-cln2');
  const queue = rq.createReviewQueue({
    dir: qDir,
    closeWorking: (id) => workingset.closeWorkingItem(id, { reason: 'migration-confirmed' }),
    log: () => {},
  });

  const q1 = await queue.queue('cleanup', {
    text: `Close stale working item ${wConfirm.id}`,
    action: 'close_working',
    targetId: wConfirm.id,
    keywords: ['workingset'],
    context: 'Batch 2 stale working item cleanup',
  }, { source: 'migration:batch-2' });
  const q2 = await queue.queue('cleanup', {
    text: `Close stale working item ${wDeny.id}`,
    action: 'close_working',
    targetId: wDeny.id,
    keywords: ['workingset'],
    context: 'Batch 2 stale working item cleanup',
  }, { source: 'migration:batch-2' });
  assert.equal(q1.status, 'queued');
  assert.equal(q2.status, 'queued');

  // Confirm q1 -> closes wConfirm; Deny q2 -> wDeny stays open and tombstoned!
  const cRes = await queue.confirm(q1.item.id);
  assert.equal(cRes.ok, true, `T-CLN2: confirm close_working succeeds (${JSON.stringify(cRes)})`);
  const dRes = await queue.deny(q2.item.id);
  assert.equal(dRes.ok, true, 'T-CLN2: deny close_working succeeds');

  const openAfter = workingset.listWorkingItems({ status: 'open' }).map((w) => w.id);
  assert.ok(!openAfter.includes(wConfirm.id), 'T-CLN2: confirmed close_working closed the item');
  assert.ok(openAfter.includes(wDeny.id), 'T-CLN2: denied close_working left item open and untouched');

  // Re-queueing denied item is blocked by denied.json tombstone
  const repeat = await queue.queue('cleanup', {
    text: `Close stale working item ${wDeny.id}`,
    action: 'close_working',
    targetId: wDeny.id,
    keywords: ['workingset'],
    context: 'Batch 2 stale working item cleanup',
  }, { source: 'migration:batch-2' });
  assert.equal(repeat.status, 'denied', 'T-CLN2: denied cleanup card tombstoned in denied.json');
  console.log('T-CLN2 pass: confirm closes working item; deny leaves untouched and tombstoned');
}

// T-CLN3: Confirming Batch 3 supersede_duplicate sets confidence='replaced' & replacedBy=keepId (never hard-deleted).
async function testTCLN3SupersedeDuplicateNoHardDelete() {
  const keep = await store.addFact('Jarvis improved memory recall speed tenfold after S08 rewrite.', { keywords: ['recall'] });
  const dup = await store.addFact('Jarvis improved memory recall speed 10x after S08 rewrite.', { keywords: ['recall'] });
  await store.flushWrites();

  // Verify C01 numeric-word normalization detects tenfold <-> 10x
  const sc = rq.scoreDedupe(keep.text, dup.text, { kind: 'fact' });
  assert.ok(sc.decision === 'block' || sc.decision === 'warn', `T-CLN3: tenfold vs 10x caught by C01 (got ${JSON.stringify(sc)})`);

  const qDir = path.join(tmpHome, 'pending-cln3');
  const queue = rq.createReviewQueue({ dir: qDir, log: () => {} });
  const q = await queue.queue('cleanup', {
    text: `Supersede duplicate ${dup.id} with ${keep.id}`,
    action: 'supersede_duplicate',
    targetId: dup.id,
    replaceWithId: keep.id,
    keywords: ['recall'],
    context: 'Batch 3 numeric-word duplicate cleanup',
  }, { source: 'migration:batch-3' });
  assert.equal(q.status, 'queued');

  const cRes = await queue.confirm(q.item.id);
  assert.equal(cRes.ok, true, `T-CLN3: confirm supersede_duplicate succeeds (${JSON.stringify(cRes)})`);
  await store.flushWrites();

  const all = store.listAllFacts();
  const afterDup = all.find((f) => f.id === dup.id);
  assert.ok(afterDup, 'T-CLN3: superseded duplicate is NEVER hard-deleted from memory.json');
  assert.equal(afterDup.confidence, 'replaced', 'T-CLN3: duplicate confidence marked replaced');
  assert.equal(afterDup.replacedBy, keep.id, 'T-CLN3: duplicate replacedBy points to kept fact');
  console.log('T-CLN3 pass: supersede_duplicate marks confidence=replaced + replacedBy (zero hard delete)');
}

// T-CLN4: Confirming Batch 4 confirm_canon writes Data/canon.json and syncs canon:agentops-v4-delegation-policy to knowledge-index.json.
async function testTCLN4ConfirmCanonCardWritesAndSyncs() {
  const canonFile = path.join(tmpHome, 'cln4-canon.json');
  const indexFile = path.join(tmpHome, 'cln4-index.json');
  const qDir = path.join(tmpHome, 'pending-cln4');
  const queue = rq.createReviewQueue({
    dir: qDir,
    confirmCanon: (entry) => memunify.upsertCanonEntry(entry, { canonFile, indexFile }),
    log: () => {},
  });
  const builtin = memunify.BUILTIN_CANON_ENTRIES[0];
  const q = await queue.queue('canon', {
    ...builtin,
    canonId: builtin.id,
    context: 'Batch 4 canon policy confirmation',
  }, { source: 'migration:batch-4' });
  assert.equal(q.status, 'queued', `T-CLN4: canon card queued (${JSON.stringify(q)})`);

  // Before confirm: canon.json does NOT exist yet!
  assert.equal(fs.existsSync(canonFile), false, 'T-CLN4: canon.json untouched before confirm');

  const cRes = await queue.confirm(q.item.id);
  assert.equal(cRes.ok, true, `T-CLN4: confirm canon card succeeds (${JSON.stringify(cRes)})`);
  assert.equal(fs.existsSync(canonFile), true, 'T-CLN4: Data/canon.json written on confirm');
  const idx = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  assert.ok(idx.entries['canon:agentops-v4-delegation-policy'], 'T-CLN4: canon:agentops-v4-delegation-policy synced immediately to knowledge-index.json');
  console.log('T-CLN4 pass: confirming Batch 4 canon card writes Data/canon.json and syncs index immediately');
}

await testTCLN1FourBatchStagingZeroSilentMutation();
await testTCLN2CloseWorkingConfirmAndDeny();
await testTCLN3SupersedeDuplicateNoHardDelete();
await testTCLN4ConfirmCanonCardWritesAndSyncs();
console.log('canon-cleanup AC8 tests (T-CLN1..4): passed');
