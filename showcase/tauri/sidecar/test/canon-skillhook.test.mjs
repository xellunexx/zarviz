// Part B Skill Hook Tests (SK1..SK5: T-HK1..5):
// - T-HK1 (SK1): Skills without a trigger ("Use when/for/before/after") are flagged needsTrigger: true, never silently dropped.
// - T-HK2 (SK2): Per-turn skills catalog lists `name: trigger` (1 line per skill, clipped at 200 chars with ellipsis) for ALL 60 skills, never dropped by budget.
// - T-HK3 (SK3): Unconditional skill bootstrap block is injected at session start AND after every simulated fold/compaction with every toggle off (rule f5af9aa).
// - T-HK4 (SK4): A "test is failing / bug" turn matches systematic-debugging's trigger, loads its full body before reply, and records it in recall_trace.
// - T-HK5 (SK5): Read-only skills-builtin/ holds 16 copied skills (15 Superpowers + test-vector) + LICENSE, each with a trigger, at lowest precedence (own > extra > builtin).
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const modUrl = (name) => pathToFileURL(path.join(sidecarDir, name)).href;
const SIDEKICK = path.join(sidecarDir, 'sidekick.mjs');
const FAKE_DEVIN = path.join(__dirname, 'fakedevin.mjs');

const tmpHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-skillhook-')));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
process.env.JARVIS_DATA_DIR = path.join(tmpHome, 'data-root');
delete process.env.JARVIS_SKILLS_DIR;
process.on('exit', () => { try { fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 5 }); } catch {} });

const skillsMod = await import(modUrl('skills.mjs'));
const knowledge = await import(modUrl('knowledge.mjs'));
const ctxlayers = await import(modUrl('ctxlayers.mjs'));
const storeMod = await import(modUrl('store.mjs'));

// T-HK1 (SK1): Trigger flag detection; skills missing "Use when/for/before/after" get needsTrigger: true and are never silently dropped.
async function testTHK1TriggerFlagNeverDrops() {
  assert.equal(typeof skillsMod.hasSkillTrigger, 'function', 'T-HK1: skills.mjs exports hasSkillTrigger');
  assert.equal(skillsMod.hasSkillTrigger('Use when encountering any bug or test failure'), true);
  assert.equal(skillsMod.hasSkillTrigger('Use for testing, debugging, or verifying fixes'), true);
  assert.equal(skillsMod.hasSkillTrigger('Use before committing any code'), true);
  assert.equal(skillsMod.hasSkillTrigger('Use after deploying a service'), true);
  assert.equal(skillsMod.hasSkillTrigger('Summarizes recent logs into a table.'), false);
  assert.equal(skillsMod.hasSkillTrigger(''), false);

  await skillsMod.saveSkill({
    name: 'has-trigger-skill',
    description: 'Use when checking API health endpoints.',
    steps: '1. Call /health.',
  });
  await skillsMod.saveSkill({
    name: 'summary-only-skill',
    description: 'How to archive old reports in plain markdown.',
    steps: '1. Move reports.',
  });

  const list = skillsMod.listSkills();
  const sWith = list.find((s) => s.slug === 'has-trigger-skill');
  const sWithout = list.find((s) => s.slug === 'summary-only-skill');
  assert.ok(sWith, 'T-HK1: triggered skill present');
  assert.ok(sWithout, 'T-HK1: skill without trigger MUST NOT be silently dropped');
  assert.equal(sWith.needsTrigger, false, 'T-HK1: skill starting with "Use when" has needsTrigger=false');
  assert.equal(sWithout.needsTrigger, true, 'T-HK1: skill without trigger is flagged needsTrigger=true');
  console.log('T-HK1 pass: trigger detection flags needsTrigger=true without dropping skills');
}

// T-HK2 (SK2): Per-turn skills catalog lists `name: trigger` (1 line per skill, max 200 chars w/ ellipsis) for 60 skills, never dropped by budget.
function testTHK2SixtySkillCatalogAllListedWithTriggers() {
  const sixty = [];
  for (let i = 1; i <= 60; i++) {
    const slug = `synth-skill-${String(i).padStart(2, '0')}`;
    const desc = i === 1
      ? `Use when running an extremely long scenario ${'detail '.repeat(40)}that exceeds two hundred characters.`
      : `Use when handling synthetic workflow ${i} cleanly.`;
    sixty.push({ slug, name: slug, description: desc, needsTrigger: false });
  }
  const assembled = knowledge.assembleKnowledge({
    text: "what's the weather",
    registry: {},
    entries: {},
    facts: [],
    skills: sixty,
    jobs: [],
    uncapped: false,
    baseFacts: [],
  });
  const catStart = assembled.text.indexOf('Skills catalog (use_skill reads the full steps):');
  assert.ok(catStart >= 0, 'T-HK2: Skills catalog header present');
  const catLines = assembled.text.slice(catStart).split('\n').slice(1).filter((l) => l.startsWith('- '));
  assert.equal(catLines.length, 60, `T-HK2: ALL 60 skills must appear one line each (got ${catLines.length})`);
  for (let i = 1; i <= 60; i++) {
    const slug = `synth-skill-${String(i).padStart(2, '0')}`;
    const row = catLines.find((l) => l.startsWith(`- ${slug}: `));
    assert.ok(row, `T-HK2: missing catalog line for ${slug}`);
    assert.ok(row.length <= 200, `T-HK2: line for ${slug} exceeds 200 chars (${row.length})`);
  }
  const longRow = catLines.find((l) => l.startsWith('- synth-skill-01: '));
  assert.ok(longRow.endsWith('…'), `T-HK2: >200 char catalog line must end with ellipsis (got ${longRow.slice(-20)})`);
  assert.ok(catLines[1].includes('handling synthetic workflow 2'), 'T-HK2: extracted trigger clause included in catalog line');
  assert.equal(catLines[1].includes('Use when'), false, 'T-HK2/Y9: catalog uses the extracted clause, not the whole description');
  console.log('T-HK2 pass: 60-skill catalog renders all 60 `slug: trigger` lines (<=200 chars w/ ellipsis), zero dropped');
}

// T-HK2b (V19): the catalog itself must never filter out a skill only because its trigger is missing.
function testTHK2bCatalogIncludesUntriggeredSkills() {
  const rows = knowledge.formatSkillsCatalog([
    { slug: 'triggered-skill', description: 'Use when testing catalog rows.', needsTrigger: false },
    { slug: 'untriggered-skill', description: 'A useful skill with no explicit trigger yet.', needsTrigger: true },
    { slug: 'bare', description: '', needsTrigger: true },
  ]);
  assert.equal(rows.length, 3, 'T-HK2b: formatSkillsCatalog never drops rows');
  assert.ok(rows.some((l) => l.startsWith('- untriggered-skill: ')), 'T-HK2b: needsTrigger skill still listed');
  assert.ok(rows.includes('- bare: (no trigger)'), 'T-HK2b: description-less bare fixture gets the exact (no trigger) row');
  assert.ok(rows.every((l) => l.length <= 120), 'T-HK2b: catalog rows clipped at 120 chars');
  console.log('T-HK2b pass: untriggered skills remain visible in the catalog');
}

// T-HK3 (SK3): Unconditional skill bootstrap block present at session start AND after simulated fold with EVERY toggle off.
async function testTHK3BootstrapUnconditionalStartAndPostFold() {
  assert.ok(typeof ctxlayers.SKILL_BOOTSTRAP_BLOCK === 'string' && /check the skills catalog/i.test(ctxlayers.SKILL_BOOTSTRAP_BLOCK) && /use_skill/i.test(ctxlayers.SKILL_BOOTSTRAP_BLOCK), 'T-HK3: ctxlayers exports SKILL_BOOTSTRAP_BLOCK');

  const skHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-hk3-')));
  try {
    const skDataRoot = path.join(skHome, 'data');
    const skDataDir = path.join(skDataRoot, 'Jarvis', 'Data');
    const sessionsDir = path.join(skDataDir, 'sessions');
    const fakeLog = path.join(skHome, 'fake-devin.ndjson');
    fs.mkdirSync(sessionsDir, { recursive: true });
    // Pre-seed a session whose latest message is a folded compaction summary!
    const foldedSession = {
      version: 1,
      id: '20261206-100000-hk3abc',
      startedAt: Date.now() - 60_000,
      lastActiveAt: Date.now() - 5_000,
      provider: 'devin',
      model: 'devin/swe-2-1',
      messages: [
        { role: 'user', content: `${storeMod.SUMMARY_HEAD} User discussed setup.` },
        { role: 'assistant', content: [{ type: 'text', text: 'Understood, continuing from the summary.' }] },
      ],
    };
    fs.writeFileSync(path.join(sessionsDir, `${foldedSession.id}.json`), JSON.stringify(foldedSession, null, 2), 'utf8');
    // Every toggle OFF!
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
      assert.fail(`T-HK3: timed out waiting for ${label}\nstderr=${stderr.slice(-800)}`);
    };
    try {
      send({ type: 'ui_ready' });
      await until(() => out.some((o) => o.type === 'menu' && o.items?.some((i) => String(i.label).includes('SWE-2.1'))), 'model registration');
      const asksBefore = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length;
      send({ type: 'write_tap' });
      await until(() => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length > asksBefore, 'ask bar');
      const ask = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').at(-1).msg;
      send({ type: 'answer', id: ask.id, text: 'hello after fold' });
      await until(() => out.some((o) => o.type === 'ui' && o.msg?.kind === 'agent' && o.msg?.e?.type === 'done'), 'turn done');

      const entries = fs.readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const promptText = entries.find((e) => e.prompt)?.prompt || '';
      assert.ok(promptText.includes(ctxlayers.SKILL_BOOTSTRAP_BLOCK), 'T-HK3: SKILL_BOOTSTRAP_BLOCK MUST be present after simulated fold even with every toggle off + lite=true');
      assert.ok(promptText.includes('#skills_bootstrap:'), 'T-HK3: #skills_bootstrap section injected in live-state after fold');
      console.log('T-HK3 pass: unconditional SKILL_BOOTSTRAP_BLOCK present after simulated fold with all toggles off + lite=true');
    } finally {
      child.stdin.end();
      child.kill();
      await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    }
  } finally {
    fs.rmSync(skHome, { recursive: true, force: true, maxRetries: 5 });
  }
}

// T-HK3b (V11): a real applyPendingFold in one running sidekick re-sends the bootstrap on the next turn,
// after the first-turn send no longer explains it. The fold is driven through the product's test-only
// test_apply_fold control message, which sidekick answers only when JARVIS_TEST_HOOKS=1 is set by the harness.
async function testTHK3bRealApplyPendingFoldResendsBootstrap() {
  const skHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-hk3b-')));
  try {
    const skDataRoot = path.join(skHome, 'data');
    const skDataDir = path.join(skDataRoot, 'Jarvis', 'Data');
    const fakeLog = path.join(skHome, 'fake-devin.ndjson');
    fs.mkdirSync(skDataDir, { recursive: true });
    fs.writeFileSync(path.join(skDataDir, 'settings.json'), JSON.stringify({
      onboarded: true, setupVersion: 2, introDone: true, allowActions: true, skipAllow: true,
      provider: 'devin', model: 'devin/swe-2-1', replies: 'text', ctxLayers: 'off', ctxWorkingSet: 'off', ctxReseed: 'off', learnSkills: false, learnFacts: false, lite: true,
    }), 'utf8');
    const env = { ...process.env, HOME: skHome, USERPROFILE: skHome, JARVIS_DATA_DIR: skDataRoot, JARVIS_NO_UPDATE_CHECK: '1', JARVIS_DEVIN: FAKE_DEVIN, FAKE_DEVIN_LOG: fakeLog, JARVIS_CLIPBOARD_MOCK: '', JARVIS_TEST_HOOKS: '1' };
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
      assert.fail(`T-HK3b: timed out waiting for ${label}\nstderr=${stderr.slice(-800)}`);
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
      for (const text of ['first turn', 'second turn', 'third turn']) await askTurn(text);
      send({ type: 'test_apply_fold' });
      await until(() => out.some((o) => o.type === 'test_fold_done' && o.ok === true), 'real applyPendingFold');
      await askTurn('after first fold');
      send({ type: 'test_apply_fold' });
      await until(() => out.filter((o) => o.type === 'test_fold_done' && o.ok === true).length === 2, 'second real applyPendingFold');
      await askTurn('after second fold');
      const entries = fs.readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const prompts = entries.filter((e) => e.prompt).map((e) => e.prompt);
      assert.ok(prompts.length >= 5, 'T-HK3b: prompts recorded for the measured turns');
      assert.equal(prompts[0].includes('#skills_bootstrap:'), false, 'T-HK3b/Y10: first turn must not force the skills_bootstrap live section');
      const promptText = prompts.at(-1) || '';
      assert.ok(promptText.includes(ctxlayers.SKILL_BOOTSTRAP_BLOCK), 'T-HK3b: bootstrap re-sent after a real fold even when the previous bootstrap carrier survives in history');
      assert.ok(promptText.includes('#skills_bootstrap:'), 'T-HK3b: #skills_bootstrap section present after second real fold');
      console.log('T-HK3b pass: real applyPendingFold re-sends bootstrap even when the earlier carrier survives');
    } finally {
      child.stdin.end();
      child.kill();
      await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    }
  } finally {
    fs.rmSync(skHome, { recursive: true, force: true, maxRetries: 5 });
  }
}

// T-HK4 (SK4): A "test is failing / bug" turn matches systematic-debugging's trigger, loads its full body before reply, and records it in recall_trace.
async function testTHK4TriggerFiresLoadsSystematicDebuggingAndTraces() {
  const skHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-hk4-')));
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
      ctxLayers: 'on',
      learnSkills: false,
      learnFacts: false,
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
      assert.fail(`T-HK4: timed out waiting for ${label}\nstderr=${stderr.slice(-800)}`);
    };
    try {
      send({ type: 'ui_ready' });
      await until(() => out.some((o) => o.type === 'menu' && o.items?.some((i) => String(i.label).includes('SWE-2.1'))), 'model registration');
      const asksBefore = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length;
      send({ type: 'write_tap' });
      await until(() => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length > asksBefore, 'ask bar');
      const ask = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').at(-1).msg;
      send({ type: 'answer', id: ask.id, text: 'The unit test is failing with a bug in login, please fix it.' });
      await until(() => out.some((o) => o.type === 'ui' && o.msg?.kind === 'agent' && o.msg?.e?.type === 'done'), 'turn done');
      await new Promise((r) => setTimeout(r, 120));

      const entries = fs.readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const promptText = entries.find((e) => e.prompt)?.prompt || '';
      assert.ok(promptText.includes('Active skills (FULL STEPS LOADED'), 'T-HK4: full skill body section injected before reply');
      assert.ok(promptText.includes('systematic-debugging') && /root cause/i.test(promptText), 'T-HK4: systematic-debugging full body loaded into prompt');

      const logDir = path.join(skDataDir, 'logs');
      const traceFile = fs.readdirSync(logDir).find((n) => /^recall-trace-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n));
      assert.ok(traceFile, 'T-HK4: recall-trace file written');
      const traces = fs.readFileSync(path.join(logDir, traceFile), 'utf8').trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
      const rt = traces.find((r) => r.kind === 'recall_trace');
      assert.ok(rt?.skillsInlined?.includes('systematic-debugging'), `T-HK4: recall_trace records systematic-debugging in skillsInlined (got ${JSON.stringify(rt?.skillsInlined)})`);
      console.log('T-HK4 pass: "test is failing / bug" turn loads systematic-debugging full body and logs it in recall_trace');
    } finally {
      child.stdin.end();
      child.kill();
      await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    }
  } finally {
    fs.rmSync(skHome, { recursive: true, force: true, maxRetries: 5 });
  }
}

// T-HK5 (SK5): skills-builtin/ holds 16 copied skills (15 Superpowers + test-vector) + LICENSE, each with a trigger,
// loaded as lowest precedence (own > extra > builtin), read-only, copied files (not symlinks).
async function testTHK5BuiltinSkillsSixteenCopiedLowestPrecedence() {
  assert.ok(typeof skillsMod.BUILTIN_SKILLS_DIR === 'string', 'T-HK5: skills.mjs exports BUILTIN_SKILLS_DIR');
  assert.ok(fs.existsSync(path.join(skillsMod.BUILTIN_SKILLS_DIR, 'LICENSE')), 'T-HK5: LICENSE copied into skills-builtin/');
  assert.equal(fs.lstatSync(skillsMod.BUILTIN_SKILLS_DIR).isSymbolicLink(), false, 'T-HK5: skills-builtin is a real directory, not symlink');

  const builtins = skillsMod.builtinSkills();
  assert.equal(builtins.length, 16, `T-HK5: built-in count MUST be 16 (got ${builtins.length})`);
  for (const b of builtins) {
    assert.equal(b.readonly, true, `T-HK5: built-in ${b.slug} is read-only`);
    assert.equal(b.builtin, true, `T-HK5: built-in ${b.slug} tagged builtin=true`);
    assert.equal(b.needsTrigger, false, `T-HK5: built-in ${b.slug} MUST have a trigger (desc=${JSON.stringify(b.description)})`);
    assert.equal(fs.lstatSync(b.path).isSymbolicLink(), false, `T-HK5: ${b.slug}/SKILL.md is a copied file, not symlink`);
  }
  assert.ok(builtins.some((b) => b.slug === 'systematic-debugging'), 'T-HK5: systematic-debugging present');
  assert.ok(builtins.some((b) => b.slug === 'test-vector'), 'T-HK5: test-vector present');

  // Enable built-in source and verify precedence: own > extra > builtin!
  skillsMod.setBuiltinSkillsDir(skillsMod.BUILTIN_SKILLS_DIR);
  const extraDir = path.join(tmpHome, 'extra-skills');
  fs.mkdirSync(path.join(extraDir, 'writing-plans'), { recursive: true });
  fs.writeFileSync(path.join(extraDir, 'writing-plans', 'SKILL.md'), '---\nname: writing-plans\ndescription: Use when testing extra override.\n---\nEXTRA_WINS\n', 'utf8');
  skillsMod.setExtraSkillsDir(extraDir);
  await skillsMod.saveSkill({
    name: 'systematic-debugging',
    description: 'Use when testing own override.',
    steps: 'OWN_WINS',
  });

  try {
    const ownWin = skillsMod.readSkill('systematic-debugging');
    assert.equal(ownWin.steps, 'OWN_WINS', 'T-HK5: ~/Jarvis/Skills wins over built-in');
    const extraWin = skillsMod.readSkill('writing-plans');
    assert.equal(extraWin.steps, 'EXTRA_WINS', 'T-HK5: extra skills dir wins over built-in');
    const builtinRead = skillsMod.readSkill('test-vector');
    assert.ok(builtinRead && builtinRead.steps.includes('Test Vector'), 'T-HK5: built-in test-vector readable');
    await assert.rejects(() => skillsMod.deleteSkill('test-vector'), /built-in|readonly|read-only/i, 'T-HK5: built-in skills cannot be deleted');
  } finally {
    skillsMod.setExtraSkillsDir('');
    skillsMod.setBuiltinSkillsDir('');
  }
  console.log('T-HK5 pass: 16 built-in skills + LICENSE copied (no symlinks), all with triggers, lowest precedence verified');
}

// T-HK6 (V12): language-neutral trigger matching is data-driven: frontmatter triggers work in any language,
// router skills stay bootstrap-only, and no English stem/stop lists or router slug literal remain in skills.mjs.
function testTHK6UnicodeFrontmatterTriggersAndRouterMetadata() {
  const bg = skillsMod.parseSkillFile('---\nname: bg-debug\ndescription: РђСѓС‚РѕРјР°С‚РёС‡РЅР° РїСЂРѕРІРµСЂРєР°\ntriggers:\n  - РіСЂРµС€РєР° РІ С‚РµСЃС‚Р°\n---\nBODY\n', 'bg-debug');
  assert.deepEqual(bg.triggers, ['РіСЂРµС€РєР° РІ С‚РµСЃС‚Р°'], 'T-HK6: YAML list frontmatter triggers parsed');
  const hits = skillsMod.matchSkillTriggers('РёРјР°Рј РіСЂРµС€РєР° РІ С‚РµСЃС‚Р° СЃРµРіР°', [{ ...bg, slug: 'bg-debug' }]);
  assert.equal(hits[0]?.slug, 'bg-debug', 'T-HK6: non-English exact trigger phrase matches without stemming');
  const router = skillsMod.parseSkillFile('---\nname: router-skill\ndescription: Use when testing router metadata\nrouter: true\n---\nBODY\n', 'router-skill');
  assert.equal(router.router, true, 'T-HK6: router:true frontmatter parsed');
  assert.equal(skillsMod.matchSkillTriggers('testing router metadata', [{ ...router, slug: 'router-skill' }]).length, 0, 'T-HK6: router skill never trigger-inlined');
  const src = fs.readFileSync(path.join(sidecarDir, 'skills.mjs'), 'utf8');
  for (const banned of ['TRIGGER_STOP', 'STRONG_SINGLE_TRIGGER_STEMS', 'TRIGGER_STEM_MAP', "'using-superpowers'"]) assert.ok(!src.includes(banned), `T-HK6: forbidden language/router literal remains: ${banned}`);
  console.log('T-HK6 pass: Unicode frontmatter triggers and router metadata are data-driven');
}

// T-HK8 (R-SK6): language-neutral morphological tolerance bridges Unicode inflections such as failing~failure,
// while short unrelated tokens stay exact-only.
function testTHK8MorphologicalTriggerTolerance() {
  const raw = fs.readFileSync(path.join(sidecarDir, 'skills-builtin', 'systematic-debugging', 'SKILL.md'), 'utf8');
  const parsed = skillsMod.parseSkillFile(raw, 'systematic-debugging');
  const skill = { ...parsed, slug: 'systematic-debugging' };
  const hits = skillsMod.matchSkillTriggers('the test is failing, fix it', [skill]);
  assert.equal(hits[0]?.slug, 'systematic-debugging', 'T-HK8: "the test is failing, fix it" selects systematic-debugging through failing~failure');

  const shortCounter = { slug: 'short-counter', description: 'Use when short token fixture runs', triggers: ['tent'] };
  assert.equal(skillsMod.matchSkillTriggers('test', [shortCounter]).length, 0, 'T-HK8 counter-row: unrelated short pair test/tent stays unmatched');
  console.log('T-HK8 pass: failing~failure morphology matches; short unrelated tokens stay unmatched');
}

// T-HK7 (V9): bundle.sh copies skills-builtin into dist and fails loudly when missing; running the copy-step
// semantics on a temp dir lands all 16 built-ins; the loader flags a missing or short built-in dir.
function testTHK7BundleCopyStepAndLoaderFlag() {
  const bundleSrc = fs.readFileSync(path.join(sidecarDir, 'bundle.sh'), 'utf8');
  assert.ok(/cp -R skills-builtin\/\. dist\/skills-builtin\//.test(bundleSrc), 'T-HK7: bundle.sh must copy skills-builtin into dist');
  assert.ok(/dist\/skills-builtin\/using-superpowers\/SKILL\.md/.test(bundleSrc), 'T-HK7: bundle.sh must fail loudly when the copy is missing');

  // Run bundle.sh lines 61-64 themselves in a temp dir through Git Bash (no full bundle).
  const tmpDist = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-bundle-step-'));
  try {
    fs.cpSync(skillsMod.BUILTIN_SKILLS_DIR, path.join(tmpDist, 'skills-builtin'), { recursive: true });
    const bash = ['C:\\Program Files\\Git\\bin\\bash.exe', 'C:\\Program Files\\Git\\usr\\bin\\bash.exe'].find((p) => fs.existsSync(p));
    assert.ok(bash, 'T-HK7: Git Bash is available for the real copy-step run');
    const snippet = bundleSrc.split(/\r?\n/).slice(60, 64).join('\n');
    assert.ok(snippet.includes('cp -R skills-builtin/. dist/skills-builtin/'), 'T-HK7 setup: extracted lines 61-64 contain the real copy step');
    const bashRun = spawnSync(bash, ['-lc', snippet], { cwd: tmpDist, encoding: 'utf8' });
    assert.equal(bashRun.status, 0, `T-HK7: real bundle copy-step exits green\n${bashRun.stderr || ''}`);
    const target = path.join(tmpDist, 'dist', 'skills-builtin');
    assert.ok(fs.existsSync(path.join(target, 'using-superpowers', 'SKILL.md')), 'T-HK7: copy step lands using-superpowers in temp dist');
    const count = fs.readdirSync(target).filter((d) => {
      try { return fs.statSync(path.join(target, d, 'SKILL.md')).isFile(); } catch { return false; }
    }).length;
    assert.equal(count, skillsMod.EXPECTED_BUILTIN_SKILLS, `T-HK7: copy step lands all ${skillsMod.EXPECTED_BUILTIN_SKILLS} built-in skills in temp dist, got ${count}`);

    // Loader flags a missing dir and a short dir instead of silently returning [].
    const warnings = [];
    const origWarn = console.warn;
    console.warn = (m) => warnings.push(String(m));
    try {
      const missing = skillsMod.builtinSkills(new Set(), path.join(tmpDist, 'does-not-exist'));
      assert.equal(missing.length, 0, 'T-HK7: missing dir still yields no skills');
      assert.ok(warnings.some((w) => /missing or unreadable/.test(w)), 'T-HK7: missing dir is flagged, not silent');
      warnings.length = 0;
      const shortDir = path.join(tmpDist, 'short-builtin');
      fs.mkdirSync(path.join(shortDir, 'only-one'), { recursive: true });
      fs.writeFileSync(path.join(shortDir, 'only-one', 'SKILL.md'), '---\nname: only-one\ndescription: "Use when testing short catalogs."\n---\n', 'utf8');
      const short = skillsMod.builtinSkills(new Set(), shortDir);
      assert.equal(short.length, 1, 'T-HK7: short dir loads what exists');
      assert.ok(warnings.some((w) => new RegExp(`1/${skillsMod.EXPECTED_BUILTIN_SKILLS}`).test(w)), 'T-HK7: short built-in count is flagged');
    } finally {
      console.warn = origWarn;
    }
  } finally {
    fs.rmSync(tmpDist, { recursive: true, force: true });
  }
  console.log('T-HK7 pass: bundle copy step lands 16 built-ins in temp dist; missing/short built-in dir flagged');
}

await testTHK1TriggerFlagNeverDrops();
testTHK2SixtySkillCatalogAllListedWithTriggers();
testTHK2bCatalogIncludesUntriggeredSkills();
await testTHK3BootstrapUnconditionalStartAndPostFold();
await testTHK3bRealApplyPendingFoldResendsBootstrap();
await testTHK4TriggerFiresLoadsSystematicDebuggingAndTraces();
await testTHK5BuiltinSkillsSixteenCopiedLowestPrecedence();
testTHK6UnicodeFrontmatterTriggersAndRouterMetadata();
testTHK8MorphologicalTriggerTolerance();
testTHK7BundleCopyStepAndLoaderFlag();
console.log('canon-skillhook Part B tests (T-HK1..8): passed');
