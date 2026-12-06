// T4C-2 Behaviour Tests:
// - T-T4C-CAT: Skills catalog never drops a skill even when the formatted catalog exceeds 2,500 chars (kills m3-catalog-char-budget).
// - T-T4C-FOLD: After a real applyPendingFold that retains an earlier bootstrap-carrying turn in history,
//               the very next turn still forces #skills_bootstrap resend (kills x9-v11-postfold-flag-never-set).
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
const FAKE_DEVIN = path.join(__dirname, 'fakedevin.mjs');

const knowledge = await import(modUrl('knowledge.mjs'));
const ctxlayers = await import(modUrl('ctxlayers.mjs'));

function testCatalogNeverDropsOver2500Chars() {
  const skills = [];
  for (let i = 1; i <= 45; i++) {
    const id = String(i).padStart(2, '0');
    skills.push({
      slug: `budget-skill-${id}`,
      name: `Budget Skill ${id}`,
      description: `Use when running specialized verification workflow number ${id} across isolated subsystems`,
      needsTrigger: false,
    });
  }
  const res = knowledge.assembleKnowledge({
    text: 'what is the weather today',
    registry: {},
    entries: {},
    facts: [],
    skills,
    jobs: [],
  });
  const catStart = res.text.indexOf('Skills catalog (');
  assert.ok(catStart >= 0, 'T-T4C-CAT: Skills catalog header must be present');
  const catBlock = res.text.slice(catStart);
  for (const s of skills) {
    assert.ok(catBlock.includes(`- ${s.slug}:`), `T-T4C-CAT: catalog must never drop ${s.slug} over char budget (len=${catBlock.length})`);
  }
  assert.ok(catBlock.length > 2600, `T-T4C-CAT: full 45-skill catalog exceeds 2,500 chars (got ${catBlock.length})`);
  console.log(`T-T4C-CAT pass: all ${skills.length} skills present in ${catBlock.length}-char catalog (no budget drop)`);
}

async function testPostFoldForcesBootstrapEvenWhenPriorCarrierSurvives() {
  const skHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-t4c-fold-')));
  try {
    const skDataRoot = path.join(skHome, 'data');
    const skDataDir = path.join(skDataRoot, 'Jarvis', 'Data');
    const fakeLog = path.join(skHome, 'fake-devin.ndjson');
    fs.mkdirSync(skDataDir, { recursive: true });
    fs.writeFileSync(path.join(skDataDir, 'settings.json'), JSON.stringify({
      onboarded: true,
      setupVersion: 2,
      introDone: true,
      allowActions: true,
      skipAllow: true,
      provider: 'devin',
      model: 'devin/swe-2-1',
      replies: 'text',
      ctxLayers: 'off',
      ctxWorkingSet: 'off',
      ctxReseed: 'off',
      learnSkills: false,
      learnFacts: false,
      lite: true,
    }), 'utf8');
    const env = {
      ...process.env,
      HOME: skHome,
      USERPROFILE: skHome,
      JARVIS_DATA_DIR: skDataRoot,
      JARVIS_NO_UPDATE_CHECK: '1',
      JARVIS_DEVIN: FAKE_DEVIN,
      FAKE_DEVIN_LOG: fakeLog,
      JARVIS_CLIPBOARD_MOCK: '',
      JARVIS_TEST_HOOKS: '1',
    };
    for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$|^AGENTOPS_/.test(k)) delete env[k];
    const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let buf = '', stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
        try { out.push(JSON.parse(buf.slice(0, i))); } catch {}
      }
    });
    const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
    const until = async (pred, label, ms = 15_000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.fail(`T-T4C-FOLD: timed out waiting for ${label}\nstderr=${stderr.slice(-800)}`);
    };
    const askTurn = async (text) => {
      const before = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length;
      send({ type: 'write_tap' });
      await until(() => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length > before, `ask bar for ${text}`);
      const ask = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').at(-1).msg;
      const doneBefore = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'agent' && o.msg?.e?.type === 'done').length;
      send({ type: 'answer', id: ask.id, text });
      await until(() => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'agent' && o.msg?.e?.type === 'done').length > doneBefore, `done for ${text}`);
    };
    try {
      send({ type: 'ui_ready' });
      await until(() => out.some((o) => o.type === 'menu' && o.items?.some((i) => String(i.label).includes('SWE-2.1'))), 'model registration');
      // Turn 1: no #skills_bootstrap (first turn). Turn 2: sends #skills_bootstrap (carried). Turn 3: carries Turn 2's sig.
      await askTurn('turn one alpha');
      await askTurn('turn two beta');
      await askTurn('turn three gamma');
      // Fold 1 folds Turn 1 and retains Turn 2 & Turn 3, so carriedSigs.skills_bootstrap is STILL present.
      // Only postFoldBootstrapPending=true causes Turn 4 to re-send #skills_bootstrap.
      send({ type: 'test_apply_fold' });
      await until(() => out.some((o) => o.type === 'test_fold_done' && o.ok === true), 'first real applyPendingFold');
      await askTurn('turn four right after fold');

      const entries = fs.readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const prompts = entries.filter((e) => e.prompt).map((e) => e.prompt);
      assert.equal(prompts.length, 4, `T-T4C-FOLD: expected 4 prompts, got ${prompts.length}`);
      assert.equal(prompts[0].includes('#skills_bootstrap:'), false, 'T-T4C-FOLD: turn 1 omits #skills_bootstrap');
      assert.equal(prompts[1].includes('#skills_bootstrap:'), true, 'T-T4C-FOLD: turn 2 establishes carried #skills_bootstrap');
      assert.equal(prompts[2].includes('#skills_bootstrap:'), false, 'T-T4C-FOLD: turn 3 relies on carried #skills_bootstrap');
      assert.equal(prompts[3].includes('#skills_bootstrap:'), true, 'T-T4C-FOLD: turn 4 right after fold MUST re-send #skills_bootstrap even though turn 2 survived fold');
      assert.ok(prompts[3].includes(ctxlayers.SKILL_BOOTSTRAP_BLOCK), 'T-T4C-FOLD: turn 4 right after fold MUST include full SKILL_BOOTSTRAP_BLOCK');
      console.log('T-T4C-FOLD pass: turn 4 right after fold forces #skills_bootstrap resend while prior carrier survives');
    } finally {
      child.stdin.end();
      child.kill();
      await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    }
  } finally {
    fs.rmSync(skHome, { recursive: true, force: true, maxRetries: 5 });
  }
}

testCatalogNeverDropsOver2500Chars();
await testPostFoldForcesBootstrapEvenWhenPriorCarrierSurvives();
console.log('canon-t4c tests (T4C-2): passed');
