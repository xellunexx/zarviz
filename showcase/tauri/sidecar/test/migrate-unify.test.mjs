// S10 Two-Pass Zero-Loss Migration Generator Tests (C03, D5, AC5):
// Runs ONLY on a copy of a store fixture under the isolated home directory (never writes a live store),
// produces timestamped backups keeping every original byte-identical, runs Pass A (deterministic script:*)
// + optional Pass B (explicitly tagged "PROPOSAL (model, non-deterministic)"), emits all 4 D5 category batches
// with per-item override slots, and verifies zero writes outside the staging output directory.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const modUrl = (name) => pathToFileURL(path.join(sidecarDir, name)).href;
const SIDEKICK = path.join(sidecarDir, 'sidekick.mjs');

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

  // 3b. S10-V10A: runMigrationStaging strictly refuses outDir equal to or inside dataDir or skillsDir
  //     and writes zero files/directories into source dirs when refused.
  {
    const badDataOut = path.join(srcData, 'nested-staging');
    const badSkillsOut = path.join(srcSkills, 'nested-staging');
    await assert.rejects(
      () => migrate.runMigrationStaging({ dataDir: srcData, skillsDir: srcSkills, outDir: badDataOut, runTime: now }),
      /Refusing to write staging output inside source dataDir/i,
      'S10-V10A: refuses staging outDir nested inside source dataDir',
    );
    await assert.rejects(
      () => migrate.runMigrationStaging({ dataDir: srcData, skillsDir: srcSkills, outDir: srcData, runTime: now }),
      /Refusing to write staging output inside source dataDir/i,
      'S10-V10A: refuses staging outDir equal to source dataDir',
    );
    await assert.rejects(
      () => migrate.runMigrationStaging({ dataDir: srcData, skillsDir: srcSkills, outDir: badSkillsOut, runTime: now }),
      /Refusing to write staging output inside source skillsDir/i,
      'S10-V10A: refuses staging outDir nested inside source skillsDir',
    );
    assert.equal(fs.existsSync(badDataOut), false, 'S10-V10A: zero files created inside source dataDir on refusal');
    assert.equal(fs.existsSync(badSkillsOut), false, 'S10-V10A: zero files created inside source skillsDir on refusal');
    console.log('S10-V10A pass: runMigrationStaging refuses outDir inside dataDir/skillsDir with zero writes');
  }

  // 4. S10-W1 (Devin F2): Production sidekick.mjs wires loadMigrationBatches(stagingDir) -> enqueues one batch
  //    at a time into reviewQueue as confirm cards with ZERO writes to live memory.json until operator confirms.
  {
    const skHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-s10-sk-')));
    try {
      const skDataRoot = path.join(skHome, 'data');
      const skDataDir = path.join(skDataRoot, 'Jarvis', 'Data');
      fs.mkdirSync(skDataDir, { recursive: true });
      const liveMemPath = path.join(skDataDir, 'memory.json');
      const liveMemRaw = JSON.stringify({ version: 1, commitments: [], facts: [] }, null, 2);
      fs.writeFileSync(liveMemPath, liveMemRaw, 'utf8');
      fs.writeFileSync(path.join(skDataDir, 'settings.json'), JSON.stringify({
        onboarded: true,
        introDone: true,
        migrationStagingDir: outDir,
      }), 'utf8');

      const env = { ...process.env, HOME: skHome, USERPROFILE: skHome, JARVIS_DATA_DIR: skDataRoot, JARVIS_NO_UPDATE_CHECK: '1', JARVIS_DEVIN: path.join(skHome, 'no-devin.cmd') };
      for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$|^AGENTOPS_/.test(k)) delete env[k];
      const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
      const uiMsgs = [];
      const panelStates = [];
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d; });
      createInterface({ input: child.stdout }).on('line', (line) => {
        try {
          const msg = JSON.parse(line);
          if (msg?.type === 'ui' && msg.msg) uiMsgs.push(msg.msg);
          if (msg?.type === 'panel' && msg?.msg?.kind === 'state' && msg.msg.state) panelStates.push(msg.msg.state);
        } catch {}
      });
      const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
      const waitFor = async (pred, label, ms = 6000) => {
        const deadline = Date.now() + ms;
        while (Date.now() < deadline) {
          const hit = pred();
          if (hit) return hit;
          await new Promise((r) => setTimeout(r, 40));
        }
        assert.fail(`S10-W1: timed out waiting for ${label}\nuiMsgs=${JSON.stringify(uiMsgs.slice(-6))}\nstderr=${stderr.slice(-800)}`);
      };

      try {
        send({ type: 'ui_ready' });
        await new Promise((r) => setTimeout(r, 250));
        // Enqueue Batch 1 (Rules/Identity) through the live sidekick production path!
        send({ type: 'migrate_batch', stagingDir: outDir, batch: 1 });
        const say = await waitFor(
          () => uiMsgs.find((m) => m.kind === 'say' && typeof m.text === 'string' && /migration batch 1/i.test(m.text)),
          'migration batch 1 queued say message',
        );
        assert.match(say.text, /confirm card/i, 'S10-W1: tells operator confirm cards are queued');

        send({ type: 'panel_open' });
        const st = await waitFor(
          () => panelStates.find((s) => Array.isArray(s.reviewQueue) && s.reviewQueue.length >= 2),
          'panel state with queued batch 1 confirm cards',
        );
        assert.ok(st.reviewQueue.some((c) => c.name.includes('Always verify every test')), 'S10-W1: Batch 1 rule item queued as confirm card');
        assert.ok(st.reviewQueue.some((c) => c.name.includes('called Xel')), 'S10-W1: Batch 1 identity item queued as confirm card');
        assert.ok(!st.reviewQueue.some((c) => c.name.includes('neon desk lamp')), 'S10-W1: Batch 3 items NOT queued when only Batch 1 requested');

        // ZERO writes to live memory.json before operator confirms!
        assert.equal(fs.readFileSync(liveMemPath, 'utf8'), liveMemRaw, 'S10-W1: live memory.json MUST remain byte-identical before confirm');
      } finally {
        child.stdin.end();
        child.kill();
        await new Promise((r) => child.once('exit', r));
      }
    } finally {
      fs.rmSync(skHome, { recursive: true, force: true, maxRetries: 5 });
    }
    console.log('S10-W1 pass: live sidekick.mjs loads migration batch 1 via loadMigrationBatches -> confirm cards with 0 live memory writes');
  }

  console.log('AC5/S10 pass: 4 D5 batches + byte-identical backups + Pass A/Pass B tags + zero live store writes verified');
} finally {
  fs.rmSync(workRoot, { recursive: true, force: true });
}
