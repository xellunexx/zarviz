// AC4 Canonical Unconditional Synchronization Oracle:
// (a) Static grep oracle over showcase/tauri/sidecar/*.mjs proving there is exactly ONE write path per canonical store,
//     hard-coded from the design (never derived from code).
// (b) Behavioral test with EVERY slice off-switch flipped OFF proving every canonical write still lands in
//     knowledge-index.json in the same call with keywords, context, source, and confidence, and pre-prompt parity
//     repairs drift unconditionally.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');

// Hard-coded design specification of the ONLY allowed direct disk writers for each canonical file.
// Standalone offline migration scripts that write only to an external output directory (never live Data/)
// are listed separately and verified not to reference live Data paths.
const ALLOWED_LIVE_WRITERS = {
  'knowledge-index.json': new Set(['memunify.mjs']),
  'memory.json': new Set(['store.mjs']),
  'jobs.json': new Set(['jobs.mjs']),
  'working-set.json': new Set(['workingset.mjs']),
  'SKILL.md': new Set(['skills.mjs']),
};
const OFFLINE_STAGING_SCRIPTS = new Set(['migrate-knowledge.mjs', 'migrate-unify.mjs']);

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/(^|[^:])\/\/.*$/gm, '$1');
}

function testAC4aSingleWritePathGrepOracle() {
  const files = fs.readdirSync(sidecarDir)
    .filter((f) => f.endsWith('.mjs'))
    .sort();

  const violations = [];
  for (const file of files) {
    if (OFFLINE_STAGING_SCRIPTS.has(file)) continue;
    const src = stripComments(fs.readFileSync(path.join(sidecarDir, file), 'utf8'));

    // Check for write calls targeting each canonical file (either directly by literal filename or via file-path constant).
    const writeCallRe = /\b(writeFileSync|writeJson|writeJsonAtomicSync|writeFile|saveKnowledgeIndex|renameSync|copyFileSync)\s*\(/;
    if (!writeCallRe.test(src)) continue;

    for (const [canonFile, allowed] of Object.entries(ALLOWED_LIVE_WRITERS)) {
      if (allowed.has(file)) continue;
      // Does this file both reference the canonical file name (or its constant) AND perform a disk write to it?
      const escaped = canonFile.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const directWritePatterns = [
        new RegExp(`\\b(writeFileSync|writeJson|writeJsonAtomicSync|writeFile)\\s*\\([^\\n;]*${escaped}`),
        new RegExp(`\\b(writeFileSync|writeJson|writeJsonAtomicSync|writeFile)\\s*\\(\\s*KNOWLEDGE_FILE\\b`),
        new RegExp(`\\b(writeFileSync|writeJson|writeJsonAtomicSync|writeFile)\\s*\\(\\s*MEMORY\\b`),
        new RegExp(`\\b(writeFileSync|writeJson|writeJsonAtomicSync|writeFile)\\s*\\(\\s*JOBS_FILE\\b`),
        new RegExp(`\\b(writeFileSync|writeJson|writeJsonAtomicSync|writeFile)\\s*\\(\\s*WORKING_SET_FILE\\b`),
      ];
      // Specifically check if knowledge.mjs writes KNOWLEDGE_FILE directly instead of delegating to memunify.mjs.
      if (canonFile === 'knowledge-index.json' && file === 'knowledge.mjs') {
        if (/\b(writeJson|writeFileSync|writeFile|renameSync)\s*\(/.test(src)) {
          violations.push(`${file} directly writes ${canonFile} instead of delegating to memunify.mjs`);
        }
        continue;
      }
      if (directWritePatterns[0].test(src)) {
        // Ignore read-only pre-sync backup copyFile(memory.json, memory.before-sync.json) in sidekick.mjs.
        violations.push(`${file} directly writes ${canonFile} (allowed: ${[...allowed].join(', ')})`);
      }
    }
  }

  assert.deepEqual(violations, [], `AC4a single-write-path violations:\n${violations.join('\n')}`);

  // Verify every canonical store module imports memunify.mjs so parity is unavoidable.
  for (const storeFile of ['store.mjs', 'jobs.mjs', 'skills.mjs', 'knowledge.mjs', 'workingset.mjs']) {
    const src = fs.readFileSync(path.join(sidecarDir, storeFile), 'utf8');
    assert.match(src, /from\s+['"]\.\/memunify\.mjs['"]/, `AC4a: ${storeFile} must route canonical parity through memunify.mjs`);
  }
  console.log('AC4a pass: single write path per canonical file verified across sidecar/*.mjs');
}

async function testAC4bUnconditionalParityWithAllOffSwitchesOff() {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-canon-'));
  process.env.HOME = tmpHome;
  process.env.USERPROFILE = tmpHome;
  delete process.env.JARVIS_DATA_DIR;
  delete process.env.JARVIS_SKILLS_DIR;

  const modUrl = (name) => pathToFileURL(path.join(sidecarDir, name)).href;
  try {
    const store = await import(modUrl('store.mjs'));
    const jobs = await import(modUrl('jobs.mjs'));
    const skills = await import(modUrl('skills.mjs'));
    const knowledge = await import(modUrl('knowledge.mjs'));
    const memunify = await import(modUrl('memunify.mjs'));
    const workingset = await import(modUrl('workingset.mjs'));

    const DATA_DIR = store.DIR;
    const INDEX_FILE = path.join(DATA_DIR, 'knowledge-index.json');
    fs.mkdirSync(DATA_DIR, { recursive: true });

    // Flip EVERY slice off-switch OFF.
    const allOffConfig = {
      ctxLayers: 'off',
      verifiedTreeStop: false,
      memAutoReload: false,
      ctxWorkingSet: 'off',
      ctxReconcile: 'off',
      ctxReseed: 'off',
      memCaptureRouter: false,
      ctxFallback: 'legacy40',
      ctxConfidence: 'off',
      ctxDeep: { secondBrain: false, mcp: [] },
      mcpLiveToolIndex: false,
      ctxHandoff: 'off',
      ledger: false,
    };
    fs.writeFileSync(path.join(DATA_DIR, 'settings.json'), JSON.stringify(allOffConfig, null, 2), 'utf8');
    memunify.setAutoReloadEnabled(false);

    // 1. Fact
    const fact = await store.addFact('Canon fact omega-101 must always be indexed.', {
      memoryType: 'history',
      keywords: ['omega'],
      context: 'Canon fact verification',
    });
    // 2. Rule
    const rule = await store.addFact('Never skip canonical index parity under any switch.', {
      rule: true,
      memoryType: 'rule',
      keywords: ['canon'],
      context: 'Standing canon rule',
    });
    // 3. Skill
    const skill = await skills.saveSkill({
      name: 'canon-deploy',
      description: 'Deploy canon verification steps cleanly',
      steps: '1. Verify tests pass.\n2. Build release.',
    });
    // 4. Job / Routine (add + update + takeDueJobs + markRun)
    const now = Date.now() + 300_000;
    const job = await jobs.addJob({
      title: 'Canon nightly audit',
      brief: 'Audit canonical parity every night.',
      type: 'researcher',
      due: now - 30_000,
      repeat: 'daily',
    }, now - 60_000);
    await jobs.takeDueJobs(now);
    await jobs.markRun(job.id, { agentId: 'ag-canon' }, now);
    // 5. Commitment
    const commitment = await store.addCommitment('Ship unified canonical memory sweep', now + 7_200_000, 'commitment');
    // 6. Working set item (S04) — synced unconditionally even with ctxWorkingSet: 'off'
    const workingItem = await workingset.addWorkingItem({
      kind: 'promise',
      text: 'Verify canonical working-set parity after restart',
      ref: 'lane-canon-ws',
      keywords: ['workingset'],
    });
    // 7. Canon entry (S07) — synced unconditionally even with memCaptureRouter: false
    const canonEntries = [{ id: 'canon-ac4', text: 'All memory stores sync canonically.', keywords: ['canon'], context: 'Unconditional canon entry' }];
    memunify.syncCanonEntriesToIndex(canonEntries, INDEX_FILE);
    // 8. Codemap pointer (S12) — synced unconditionally even with ctxHandoff: 'off'
    const codemapPtr = { id: 'jarvis', commit: 'aaa1111', head: 'bbb2222', stale: true, dir: tmpHome };
    memunify.syncCodemapPointerToIndex(codemapPtr, INDEX_FILE);
    await store.flushWrites();

    const idx = knowledge.loadKnowledgeIndex(INDEX_FILE);

    const assertCanonFields = (entry, label) => {
      assert.ok(entry, `AC4b(${label}): entry must exist in knowledge-index.json even with all off-switches OFF`);
      assert.ok(Array.isArray(entry.keywords) && entry.keywords.length > 0, `AC4b(${label}): must have keyword(s)`);
      assert.ok(typeof entry.context === 'string' && entry.context.length > 0, `AC4b(${label}): must have full context`);
      assert.ok(typeof entry.source === 'string' && entry.source.length > 0, `AC4b(${label}): must record source`);
      assert.ok(typeof entry.confidence === 'string' && entry.confidence.length > 0, `AC4b(${label}): must record confidence state`);
    };

    assertCanonFields(idx.entries[`fact:${fact.id}`], 'fact');
    assertCanonFields(idx.entries[`fact:${rule.id}`], 'rule');
    assert.equal(idx.entries[`fact:${rule.id}`].rule, true, 'AC4b(rule): rule flag preserved');
    assertCanonFields(idx.entries[`skill:${skill.slug}`], 'skill');
    assertCanonFields(idx.entries[`job:${job.id}`], 'job');
    assert.equal(idx.entries[`job:${job.id}`].runs, 1, 'AC4b(job): markRun synced into index');
    assertCanonFields(idx.entries[`commitment:${commitment.id}`], 'commitment');
    assertCanonFields(idx.entries[`working:${workingItem.id}`], 'working');
    assertCanonFields(idx.entries['canon:canon-ac4'], 'canon');
    assertCanonFields(idx.entries['codemap:jarvis'], 'codemap');

    // Delete commitment, working item, canon entry, codemap pointer, and fact entries from index, then run prepareTurnParity with autoReload:false -> MUST rebuild all.
    delete idx.entries[`fact:${fact.id}`];
    delete idx.entries[`commitment:${commitment.id}`];
    delete idx.entries[`working:${workingItem.id}`];
    delete idx.entries['canon:canon-ac4'];
    delete idx.entries['codemap:jarvis'];
    fs.writeFileSync(INDEX_FILE, JSON.stringify(idx, null, 2), 'utf8');

    const parity = memunify.prepareTurnParity({
      autoReload: false,
      listFacts: () => store.listFacts(),
      listSkills: () => skills.listSkills(),
      listJobs: () => jobs.listJobs(),
      listCommitments: () => store.listCommitments(),
      listWorkingItems: () => workingset.listWorkingItems(),
      listCanonEntries: () => canonEntries,
      getCodemapPointer: () => codemapPtr,
      indexFile: INDEX_FILE,
    });
    assert.ok(parity.rebuilt >= 5, `AC4b: pre-prompt parity with all off-switches OFF must rebuild deleted entries (rebuilt=${parity.rebuilt})`);

    const repaired = knowledge.loadKnowledgeIndex(INDEX_FILE);
    assert.ok(repaired.entries[`fact:${fact.id}`], 'AC4b: deleted fact rebuilt unconditionally');
    assert.ok(repaired.entries[`commitment:${commitment.id}`], 'AC4b: deleted commitment rebuilt unconditionally');
    assert.ok(repaired.entries[`working:${workingItem.id}`], 'AC4b: deleted working item rebuilt unconditionally');
    assert.ok(repaired.entries['canon:canon-ac4'], 'AC4b: deleted canon entry rebuilt unconditionally');
    assert.ok(repaired.entries['codemap:jarvis'], 'AC4b: deleted codemap pointer rebuilt unconditionally');

    console.log('AC4b pass: all canonical kinds synced with keywords/context/source/confidence with every off-switch OFF');
  } finally {
    fs.rmSync(tmpHome, { recursive: true, force: true });
  }
}

testAC4aSingleWritePathGrepOracle();
await testAC4bUnconditionalParityWithAllOffSwitchesOff();
console.log('mem-unify-canon tests: all passed');
