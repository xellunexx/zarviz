// S10 Two-Pass Zero-Loss Migration Generator Tests (C03, D5, AC5):
// Runs ONLY on a copy of a store fixture under the isolated home directory (never writes a live store),
// produces timestamped backups keeping every original byte-identical, runs Pass A (deterministic script:*)
// + optional Pass B (explicitly tagged "PROPOSAL (model, non-deterministic)"), emits all 4 D5 category batches
// with per-item override slots, and verifies zero writes outside the staging output directory.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const modUrl = (name) => pathToFileURL(path.join(sidecarDir, name)).href;

const baseHome = process.env.HOME || process.env.USERPROFILE || os.tmpdir();
const workRoot = fs.mkdtempSync(path.join(baseHome, 'jarvis-s10-fixture-'));
const srcData = path.join(workRoot, 'source-data');
const srcSkills = path.join(workRoot, 'source-skills');
const outDir = path.join(workRoot, 'staging-out');

const shaFile = (p) => createHash('sha256').update(fs.readFileSync(p)).digest('hex');

try {
  fs.mkdirSync(srcData, { recursive: true });
  fs.mkdirSync(path.join(srcSkills, 'deploy-app'), { recursive: true });

  const now = Date.parse('2026-12-06T03:00:00Z');
  const memoryFixture = {
    version: 1,
    commitments: [],
    facts: [
      { id: 'f_id1', text: 'Ochak wants to be called Xel, never sir.', createdAt: now - 10_000_000 },
      { id: 'f_rule1', text: 'Always verify every test before claiming green.', createdAt: now - 9_000_000 },
      { id: 'f_exp1', text: 'Quota limit resets on 2026-12-01 for staging API.', createdAt: now - 8_000_000 },
      { id: 'f_clash1', text: 'Always deploy release builds through signed pipeline.', keywords: ['release'], createdAt: now - 7_000_000 },
      { id: 'f_clash2', text: 'Never deploy release builds through signed pipeline.', keywords: ['release'], createdAt: now - 6_000_000 },
      { id: 'f_dup1', text: 'Jarvis staging gateway runs nightly backup pipeline verification script', keywords: ['staging'], createdAt: now - 5_000_000 },
      { id: 'f_dup2', text: 'Jarvis staging gateway runs nightly backup pipeline audit tool alpha', keywords: ['staging'], createdAt: now - 4_000_000 },
      { id: 'f_ambig', text: 'Short note about neon desk lamp color.', createdAt: now - 3_000_000 },
    ],
  };
  const indexFixture = {
    version: 1,
    subjects: { release: { label: 'release', aliases: ['release'] }, staging: { label: 'staging', aliases: ['staging'] } },
    entries: {
      'fact:f_rule1': { kind: 'fact', id: 'f_rule1', memoryType: 'rule', keywords: ['testing'], context: 'Always test first' },
    },
  };
  const jobsFixture = {
    version: 1,
    jobs: [{ id: 'j1', title: 'Nightly audit', brief: 'Check build logs', repeat: 'daily', due: now + 3600_000 }],
  };
  const canonFixture = {
    version: 1,
    entries: [{ id: 'canon-01', text: 'All stores sync canonically into knowledge-index.json.', keywords: ['canon'], context: 'Core canon invariant' }],
  };

  const srcMemFile = path.join(srcData, 'memory.json');
  const srcIdxFile = path.join(srcData, 'knowledge-index.json');
  const srcJobsFile = path.join(srcData, 'jobs.json');
  const srcCanonFile = path.join(srcData, 'canon.json');
  const srcSkillFile = path.join(srcSkills, 'deploy-app', 'SKILL.md');

  fs.writeFileSync(srcMemFile, JSON.stringify(memoryFixture, null, 2), 'utf8');
  fs.writeFileSync(srcIdxFile, JSON.stringify(indexFixture, null, 2), 'utf8');
  fs.writeFileSync(srcJobsFile, JSON.stringify(jobsFixture, null, 2), 'utf8');
  fs.writeFileSync(srcCanonFile, JSON.stringify(canonFixture, null, 2), 'utf8');
  fs.writeFileSync(srcSkillFile, '---\nname: Deploy App\ndescription: Build and ship release bundle\n---\n1. Run npm test.\n2. Run build.sh.\n', 'utf8');

  const beforeHashes = {
    memory: shaFile(srcMemFile),
    index: shaFile(srcIdxFile),
    jobs: shaFile(srcJobsFile),
    canon: shaFile(srcCanonFile),
    skill: shaFile(srcSkillFile),
  };

  const migrate = await import(modUrl('migrate-unify.mjs'));
  const rq = await import(modUrl('reviewqueue.mjs'));
  assert.equal(typeof migrate.runMigrationStaging, 'function', 'AC5: migrate-unify exports runMigrationStaging');
  assert.equal(typeof rq.loadMigrationBatches, 'function', 'AC5: reviewqueue exports loadMigrationBatches');

  // Run two-pass migration: Pass A deterministic + Pass B optional model proposal on ambiguous items ONLY.
  let passBInputCount = 0;
  const result = await migrate.runMigrationStaging({
    dataDir: srcData,
    skillsDir: srcSkills,
    canonFile: srcCanonFile,
    outDir,
    runTime: now,
    askModel: async (ambiguousItems) => {
      passBInputCount = ambiguousItems.length;
      return ambiguousItems.map((it) => ({
        id: it.id,
        keywords: ['desk'],
        memoryType: 'preference',
        context: 'Workspace lighting note',
        rationale: 'Mentions neon desk lamp preference',
      }));
    },
  });

  // 1. AC5 ZERO WRITES OUTSIDE STAGING OUTPUT: every single source file hash is byte-identical!
  assert.equal(shaFile(srcMemFile), beforeHashes.memory, 'AC5: source memory.json NEVER modified');
  assert.equal(shaFile(srcIdxFile), beforeHashes.index, 'AC5: source knowledge-index.json NEVER modified');
  assert.equal(shaFile(srcJobsFile), beforeHashes.jobs, 'AC5: source jobs.json NEVER modified');
  assert.equal(shaFile(srcCanonFile), beforeHashes.canon, 'AC5: source canon.json NEVER modified');
  assert.equal(shaFile(srcSkillFile), beforeHashes.skill, 'AC5: source SKILL.md NEVER modified');
  assert.equal(fs.readdirSync(srcData).sort().join(','), 'canon.json,jobs.json,knowledge-index.json,memory.json', 'AC5: zero extra files written into source Data dir');

  // 2. Timestamped backup exists and preserves byte-identical originals.
  assert.ok(result.backupDir && fs.existsSync(result.backupDir), 'AC5: timestamped backup dir created');
  assert.equal(shaFile(path.join(result.backupDir, 'memory.json')), beforeHashes.memory, 'AC5: backup memory.json matches original');
  assert.equal(shaFile(path.join(result.backupDir, 'knowledge-index.json')), beforeHashes.index, 'AC5: backup knowledge-index.json matches original');
  assert.equal(shaFile(path.join(result.backupDir, 'jobs.json')), beforeHashes.jobs, 'AC5: backup jobs.json matches original');
  assert.equal(shaFile(path.join(result.backupDir, 'Skills', 'deploy-app', 'SKILL.md')), beforeHashes.skill, 'AC5: backup SKILL.md matches original');

  // 3. All 4 D5 category batches exist and load via reviewqueue.loadMigrationBatches(outDir).
  const loaded = rq.loadMigrationBatches(outDir);
  assert.equal(loaded.batches.length, 4, 'D5/AC5: produces exactly 4 category batches');
  const [b1, b2, b3, b4] = loaded.batches;
  assert.match(b1.title, /Rules.*Identity/i, 'D5: Batch 1 is Rules/Identity');
  assert.match(b2.title, /Contradictions.*Expired/i, 'D5: Batch 2 is Contradictions/Expired');
  assert.match(b3.title, /Duplicates.*Keywords/i, 'D5: Batch 3 is Duplicates/Keywords');
  assert.match(b4.title, /Skills.*Canon/i, 'D5: Batch 4 is Skills/Canon');

  // Verify Pass A deterministic classifications landed in right batches with verbatim original text & script:* sourceMethod.
  assert.ok(b1.items.some((x) => x.id === 'f_id1' && x.sourceMethod.startsWith('script:') && x.originalText === memoryFixture.facts[0].text), 'C03: identity fact in Batch 1 with script:*');
  assert.ok(b1.items.some((x) => x.id === 'f_rule1' && x.proposed.rule === true), 'C03: rule fact in Batch 1 with rule:true');
  assert.ok(b2.items.some((x) => x.id === 'f_exp1' && x.category === 'expired'), 'C03: expired date fact in Batch 2');
  assert.ok(b2.items.some((x) => (x.id === 'f_clash2' || x.id === 'f_clash1') && x.category === 'contradiction'), 'C03: contradicting fact in Batch 2');
  assert.ok(b3.items.some((x) => (x.id === 'f_dup2' || x.id === 'f_dup1') && x.category === 'duplicate'), 'C03: duplicate paraphrase in Batch 3');
  assert.ok(b4.items.some((x) => x.kind === 'skill' && x.id === 'deploy-app'), 'D5: skill in Batch 4');
  assert.ok(b4.items.some((x) => x.kind === 'canon' && x.id === 'canon-01'), 'D5: canon entry in Batch 4');

  // Verify Pass B ran ONLY on ambiguous items and explicitly labels proposals as non-deterministic.
  assert.ok(passBInputCount >= 1 && passBInputCount < memoryFixture.facts.length, `C03: Pass B reviewed only ambiguous subset (${passBInputCount})`);
  const ambigStaged = b3.items.find((x) => x.id === 'f_ambig');
  assert.ok(ambigStaged, 'C03: ambiguous item staged in Batch 3');
  assert.equal(ambigStaged.sourceMethod, 'model-proposal', 'C03: Pass B sourceMethod is model-proposal');
  assert.equal(ambigStaged.tag, 'PROPOSAL (model, non-deterministic)', 'C03: Pass B explicitly tagged PROPOSAL (model, non-deterministic)');
  assert.ok(ambigStaged.rationale && ambigStaged.override !== undefined, 'C03/D5: carries rationale and per-item override slot');

  console.log('AC5/S10 pass: 4 D5 batches + byte-identical backups + Pass A/Pass B tags + zero live store writes verified');
} finally {
  fs.rmSync(workRoot, { recursive: true, force: true });
}
