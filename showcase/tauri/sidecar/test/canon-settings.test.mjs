// AC7 Settings Law Tests (T-SET1..4, C3, F8):
// - T-SET1: normalizeMemoryConfig flips learnSkills true->false once (d3LearnSkillsMigrated:true),
//           normalizes ctxDeep.mcp {} -> [], and preserves subsequent explicit operator toggle learnSkills->true.
// - T-SET2 (C3 regression): With { learnSkills: false } and learnFacts omitted/undefined, fold & memoryPassNow
//           STILL queue facts (learnFacts defaults true), while skill learning (queueLearn/runLearn/learnAfter) is OFF.
// - T-SET3: With { learnSkills: true, learnFacts: false }, fold & memoryPassNow do NOT queue facts.
// - T-SET4 (F8): Live sidekick.mjs startup with { learnSkills: true, ctxDeep: { secondBrain: false, mcp: {} } }
//                persists learnSkills:false + ctxDeep.mcp:[], logs settings_migrated, AND shows a VISIBLE notice to Xel.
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

const memunify = await import(modUrl('memunify.mjs'));
const rq = await import(modUrl('reviewqueue.mjs'));
const brain = await import(modUrl('brain.mjs'));

// T-SET1: One-time D3 learnSkills true->false migration + ctxDeep.mcp {} -> [] normalization + idempotency.
function testTSET1NormalizeMemoryConfigAndIdempotency() {
  assert.equal(typeof memunify.normalizeMemoryConfig, 'function', 'T-SET1: memunify exports normalizeMemoryConfig');
  const logs = [];
  const cfg = { learnSkills: true, ctxDeep: { secondBrain: false, mcp: {} } };
  const res1 = memunify.normalizeMemoryConfig(cfg, { logLine: (k, d) => logs.push({ k, d }) });

  assert.equal(cfg.learnSkills, false, 'T-SET1: learnSkills migrated true -> false');
  assert.equal(cfg.d3LearnSkillsMigrated, true, 'T-SET1: d3LearnSkillsMigrated set true');
  assert.deepEqual(cfg.ctxDeep, { secondBrain: false, mcp: [] }, 'T-SET1: ctxDeep.mcp {} normalized to []');
  assert.equal(res1.changed, true);
  assert.equal(res1.migratedLearnSkills, true);
  assert.ok(typeof res1.notice === 'string' && res1.notice.length > 10, 'T-SET1(F8): returns visible notice text');
  assert.ok(logs.some((l) => l.k === 'settings_migrated' && l.d.from === true && l.d.to === false), 'T-SET1: logs settings_migrated');

  // Operator later explicitly toggles learnSkills back to true -> reload MUST preserve true!
  cfg.learnSkills = true;
  const res2 = memunify.normalizeMemoryConfig(cfg);
  assert.equal(cfg.learnSkills, true, 'T-SET1: subsequent operator toggle learnSkills=true preserved');
  assert.equal(res2.migratedLearnSkills, false, 'T-SET1: migration runs at most once');
  console.log('T-SET1 pass: learnSkills true->false once, ctxDeep.mcp {}->[], operator re-enable preserved');
}

// T-SET2 (C3 regression): Fact learning NEVER reads learnSkills; skill learning reads ONLY resolveCaptureSwitches(config).learnSkills.
function testTSET2C3FactLearningIndependentOfLearnSkills() {
  const src = fs.readFileSync(SIDEKICK, 'utf8');

  // Static proof that fold, memoryPassNow, and learnFacts never pass or read learnSkills (mutant m-set1 restores on: config.learnSkills !== false -> FAILS!)
  assert.doesNotMatch(
    src,
    /learnFacts\(out\.facts,\s*\{[^}]*learnSkills/,
    'T-SET2(C3): fold and memoryPassNow MUST NOT pass config.learnSkills to learnFacts',
  );
  assert.match(
    src,
    /async function learnFacts[\s\S]{0,220}const factOn = resolveCaptureSwitches\(config\)\.learnFacts;/,
    'T-SET2(C3): learnFacts reads strictly resolveCaptureSwitches(config).learnFacts',
  );
  assert.doesNotMatch(
    src,
    /function queueLearn[\s\S]{0,180}config\.learnSkills\s*!==\s*false/,
    'T-SET2(C3): queueLearn uses resolveCaptureSwitches(config).learnSkills, not !== false',
  );
  assert.doesNotMatch(
    src,
    /async function runLearn[\s\S]{0,180}config\.learnSkills\s*===\s*false/,
    'T-SET2(C3): runLearn uses resolveCaptureSwitches(config).learnSkills, not === false',
  );
  assert.doesNotMatch(
    src,
    /learnAfter\s*=\s*!config\.lite && shouldLearn\(\{\s*on:\s*config\.learnSkills\s*!==\s*false/,
    'T-SET2(C3): learnAfter uses resolveCaptureSwitches(config).learnSkills, not !== false',
  );
  assert.match(
    src,
    /else if \(id === 'learnskills'\)\s*\{\s*config\.learnSkills = !resolveCaptureSwitches\(config\)\.learnSkills;/,
    'T-SET2(C3): learnskills toggle flips resolveCaptureSwitches(config).learnSkills',
  );

  // Behavioral check: { learnSkills: false } with learnFacts omitted -> facts ON, skills OFF
  const sw = memunify.resolveCaptureSwitches({ learnSkills: false });
  assert.equal(sw.learnFacts, true, 'T-SET2: learnFacts defaults true when omitted even with learnSkills:false');
  assert.equal(sw.learnSkills, false, 'T-SET2: learnSkills is false');
  assert.equal(rq.mayQueueSource({ byVoice: false, text: 'typed fact', on: sw.learnFacts }), true, 'T-SET2: typed facts still allowed');
  assert.equal(brain.shouldLearn({ on: sw.learnSkills, okTools: 7, errors: 0, aborted: false, system: false, saved: false }), false, 'T-SET2: skills off');
  console.log('T-SET2 pass: C3 verified — fact learning independent of learnSkills; skill learning fail-closed');
}

// T-SET3: With { learnSkills: true, learnFacts: false }, fact learning is OFF while skill learning is ON.
function testTSET3LearnFactsFalseBlocksFactsEvenWhenLearnSkillsTrue() {
  const sw = memunify.resolveCaptureSwitches({ learnSkills: true, learnFacts: false });
  assert.equal(sw.learnFacts, false, 'T-SET3: learnFacts:false disables fact capture');
  assert.equal(sw.learnSkills, true, 'T-SET3: learnSkills:true enables skill capture independently');
  assert.equal(rq.mayQueueSource({ byVoice: false, text: 'typed fact', on: sw.learnFacts }), false, 'T-SET3: facts blocked when learnFacts:false');
  console.log('T-SET3 pass: { learnSkills: true, learnFacts: false } disables facts without touching skills');
}

// T-SET4 (F8): Live sidekick.mjs startup migrates learnSkills true->false + ctxDeep.mcp {}->[], saves settings.json,
// AND emits a VISIBLE notice (say / panelNote) to Xel on ui_ready (not only a log line).
async function testTSET4LiveStartupMigrationShowsVisibleNoticeF8() {
  const skHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-canon-set-')));
  try {
    const skDataRoot = path.join(skHome, 'data');
    const skDataDir = path.join(skDataRoot, 'Jarvis', 'Data');
    fs.mkdirSync(skDataDir, { recursive: true });
    const settingsPath = path.join(skDataDir, 'settings.json');
    fs.writeFileSync(settingsPath, JSON.stringify({
      onboarded: true,
      setupVersion: 2,
      introDone: true,
      learnSkills: true,
      ctxDeep: { secondBrain: false, mcp: {} },
    }, null, 2), 'utf8');

    const env = {
      ...process.env,
      HOME: skHome,
      USERPROFILE: skHome,
      JARVIS_DATA_DIR: skDataRoot,
      JARVIS_NO_UPDATE_CHECK: '1',
      JARVIS_DEVIN: path.join(skHome, 'no-devin.cmd'),
    };
    for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$|^AGENTOPS_/.test(k)) delete env[k];
    const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const uiMsgs = [];
    let buf = '', stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
        try {
          const m = JSON.parse(buf.slice(0, i));
          if (m?.type === 'ui' && m.msg) uiMsgs.push(m.msg);
        } catch {}
      }
    });
    const until = async (pred, label, ms = 10_000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const hit = pred();
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.fail(`T-SET4(F8): timed out waiting for ${label}\nuiMsgs=${JSON.stringify(uiMsgs.slice(-8))}\nstderr=${stderr.slice(-800)}`);
    };
    try {
      child.stdin.write(JSON.stringify({ type: 'ui_ready' }) + '\n');
      const notice = await until(
        () => uiMsgs.find((m) => m.kind === 'say' && typeof m.text === 'string' && /learn skills|auto-learning skills|f7399fb/i.test(m.text)),
        'visible learnSkills migration notice to Xel (F8)',
      );
      assert.ok(notice, 'T-SET4(F8): visible notice shown to Xel');

      await until(() => {
        try { return JSON.parse(fs.readFileSync(settingsPath, 'utf8')).d3LearnSkillsMigrated === true; } catch { return false; }
      }, 'persisted settings.json migration');
      const saved = JSON.parse(fs.readFileSync(settingsPath, 'utf8'));
      assert.equal(saved.learnSkills, false, 'T-SET4: persisted learnSkills=false');
      assert.equal(saved.d3LearnSkillsMigrated, true, 'T-SET4: persisted d3LearnSkillsMigrated=true');
      assert.deepEqual(saved.ctxDeep, { secondBrain: false, mcp: [] }, 'T-SET4: persisted ctxDeep.mcp=[]');
      console.log('T-SET4 pass: live startup migrated learnSkills + ctxDeep.mcp and showed visible notice to Xel');
    } finally {
      child.stdin.end();
      child.kill();
      await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    }
  } finally {
    fs.rmSync(skHome, { recursive: true, force: true, maxRetries: 5 });
  }
}

testTSET1NormalizeMemoryConfigAndIdempotency();
testTSET2C3FactLearningIndependentOfLearnSkills();
testTSET3LearnFactsFalseBlocksFactsEvenWhenLearnSkillsTrue();
await testTSET4LiveStartupMigrationShowsVisibleNoticeF8();
console.log('canon-settings AC7 tests (T-SET1..4): passed');
