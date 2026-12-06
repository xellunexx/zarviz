// AC1 & AC2 Canon Trigger Tests:
// AC1 (T-FIL1..4): exact matching (no forward/reverse prefix), no raw-text keyword derivation on facts,
// working:/codemap: add 0 subjects, topic-scoped ACTIVE_TURNS carryover.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const modUrl = (name) => pathToFileURL(path.join(sidecarDir, name)).href;

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-canon-trig-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
delete process.env.JARVIS_DATA_DIR;
delete process.env.JARVIS_SKILLS_DIR;
process.on('exit', () => { try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {} });

const ctxtrigger = await import(modUrl('ctxtrigger.mjs'));
const ctxlayers = await import(modUrl('ctxlayers.mjs'));
const knowledge = await import(modUrl('knowledge.mjs'));
const memunify = await import(modUrl('memunify.mjs'));

// T-FIL1: Filler sweep + both prefix directions dead (reverse: cloud->cloudflare, actual->actually, watch->watchdog;
// forward: apollonian->apollo, understand->under).
function testTFIL1ExactMatchNoPrefixAndZeroFiller() {
  const registry = {
    cloudflare: { label: 'cloudflare', aliases: ['cloudflare'] },
    watchdog: { label: 'watchdog', aliases: ['watchdog'] },
    apollo: { label: 'apollo', aliases: ['apollo'] },
    watch: { label: 'watch', aliases: ['watch'] },
    under: { label: 'under', aliases: ['under'] },
    actual: { label: 'actual', aliases: ['actual'] },
    youtube: { label: 'youtube', aliases: ['youtube', 'you tube', 'yt'] },
  };
  // Reverse-prefix sweep (m-fil1 restores aliasNorm.startsWith(tok) -> cloud hits cloudflare!)
  const fillerHits = ctxtrigger.detectSubjectsUnicode(
    'cloud under entirely something give want check stop all actual creates make now real',
    {
      cloudflare: { label: 'cloudflare', aliases: ['cloudflare'] },
      watchdog: { label: 'watchdog', aliases: ['watchdog'] },
      youtube: { label: 'youtube', aliases: ['youtube'] },
      apollo: { label: 'apollo', aliases: ['apollo'] },
    },
  );
  assert.deepEqual(fillerHits, [], `T-FIL1: filler/prefix sweep must yield 0 hits, got ${JSON.stringify(fillerHits)}`);

  // Explicit reverse prefix check: "cloud" must NEVER match "cloudflare", "watch" must NEVER match "watchdog"
  assert.deepEqual(
    ctxtrigger.detectSubjectsUnicode('give me a prompt for cloud code', { cloudflare: registry.cloudflare }),
    [],
    'T-FIL1(reverse): "cloud" must not match "cloudflare"',
  );
  assert.deepEqual(
    ctxtrigger.detectSubjectsUnicode('watch the build output', { watchdog: registry.watchdog }),
    [],
    'T-FIL1(reverse): "watch" must not match "watchdog"',
  );

  // Explicit forward prefix check (Q2=B): "apollonian" must NOT match "apollo", "understand" must NOT match "under", "watchdog" must NOT match "watch"
  assert.deepEqual(
    ctxtrigger.detectSubjectsUnicode('apollonian check', { apollo: registry.apollo }),
    [],
    'T-FIL1(forward): "apollonian" must not match "apollo"',
  );
  assert.deepEqual(
    ctxtrigger.detectSubjectsUnicode('do you understand this', { under: registry.under }),
    [],
    'T-FIL1(forward): "understand" must not match "under"',
  );
  assert.deepEqual(
    ctxtrigger.detectSubjectsUnicode('actually excuse me', { actual: registry.actual }),
    [],
    'T-FIL1(forward): "actually" must not match "actual"',
  );
  // Positive exact check
  assert.deepEqual(
    ctxtrigger.detectSubjectsUnicode('deploy our cloudflare worker', { cloudflare: registry.cloudflare }),
    ['cloudflare'],
    'T-FIL1(exact): exact token "cloudflare" still matches',
  );
  console.log('T-FIL1 pass: filler sweep = 0 hits; both reverse and forward prefix matches dead');
}

// T-FIL2: ensureIndexParity with an unkeyworded fact adds 0 subjects to index.subjects and marks needsKeywords: true.
function testTFIL2UnkeywordedFactAddsZeroSubjectsAndNeedsKeywords() {
  const indexFile = path.join(tmpHome, 'idx-tfil2.json');
  memunify.ensureIndexParity({
    facts: [
      { id: 'f_nokw', text: 'Ochak wants something entirely different now for real tests under cloud.' },
    ],
    skills: [],
    jobs: [],
    indexFile,
  });
  const idx = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  assert.deepEqual(Object.keys(idx.subjects), [], `T-FIL2: unkeyworded fact must add 0 subjects, got ${JSON.stringify(Object.keys(idx.subjects))}`);
  const entry = idx.entries['fact:f_nokw'];
  assert.ok(entry, 'T-FIL2: fact entry still synced into knowledge-index.json');
  assert.deepEqual(entry.keywords, [], `T-FIL2: unkeyworded fact keywords must be [], got ${JSON.stringify(entry.keywords)}`);
  assert.equal(entry.needsKeywords, true, 'T-FIL2: unkeyworded fact must set needsKeywords: true');

  // Skill without explicit keywords uses slug ONLY (never derives raw tokens from description)
  memunify.ensureIndexParity({
    facts: [],
    skills: [
      { slug: 'deploy-helper', name: 'Deploy Helper', description: 'When ochak asked something to check stop make real tests' },
    ],
    jobs: [],
    indexFile,
  });
  const idxSk = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  assert.deepEqual(idxSk.entries['skill:deploy-helper'].keywords, ['deploy-helper'], 'T-FIL2: skill without explicit keywords uses slug only');
  assert.deepEqual(Object.keys(idxSk.subjects), ['deploy-helper'], 'T-FIL2: skill description words do not pollute subjects');
  console.log('T-FIL2 pass: unkeyworded fact adds 0 subjects + needsKeywords:true; skill uses slug only');
}

// T-FIL3: Syncing working-set items and codemap pointers adds 0 subjects to index.subjects.
function testTFIL3WorkingAndCodemapAddZeroSubjects() {
  const indexFile = path.join(tmpHome, 'idx-tfil3.json');
  memunify.syncWorkingItemToIndex({
    id: 'w1',
    kind: 'open',
    text: 'Check real test now on staging cluster',
    status: 'open',
  }, indexFile);
  memunify.syncWorkingBatchToIndex([
    { id: 'w1', kind: 'open', text: 'Check real test now on staging cluster', status: 'open' },
    { id: 'w2', kind: 'done', text: 'Finished old empty three files task', status: 'closed' },
  ], indexFile);
  memunify.syncCodemapPointerToIndex({
    id: 'jarvis',
    commit: '5c761a9',
    head: '96ac744',
    stale: true,
    dir: tmpHome,
  }, indexFile);
  memunify.ensureIndexParity({
    facts: [],
    skills: [],
    jobs: [],
    workingItems: [
      { id: 'w1', kind: 'open', text: 'Check real test now on staging cluster', status: 'open' },
      { id: 'w2', kind: 'done', text: 'Finished old empty three files task', status: 'closed' },
    ],
    codemapPointer: { id: 'jarvis', commit: '5c761a9', head: '96ac744', stale: true, dir: tmpHome },
    indexFile,
  });
  const idx = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
  assert.deepEqual(
    Object.keys(idx.subjects),
    [],
    `T-FIL3: working:* and codemap:* must add 0 subjects, got ${JSON.stringify(Object.keys(idx.subjects))}`,
  );
  assert.ok(idx.entries['working:w1'], 'T-FIL3: working:w1 entry still present in entries');
  assert.ok(idx.entries['codemap:jarvis'], 'T-FIL3: codemap:jarvis entry still present in entries');
  console.log('T-FIL3 pass: working:* and codemap:* add 0 subjects to index.subjects');
}

// T-FIL4: Topic-scoped ACTIVE_TURNS carryover — disjoint topic switch clears prior subjects immediately;
// short follow-up on same/no new subject carries over within ACTIVE_TURNS.
function testTFIL4TopicScopedCarryover() {
  const registry = {
    youtube: { label: 'youtube', aliases: ['youtube', 'yt'] },
    watchdog: { label: 'watchdog', aliases: ['watchdog'] },
    'claude-code': { label: 'claude-code', aliases: ['claude code', 'cloud code'] },
    prompts: { label: 'prompts', aliases: ['prompts', 'prompt'] },
  };
  const entries = {
    'fact:f_yt': { kind: 'fact', id: 'f_yt', keywords: ['youtube'], context: 'YouTube workflow' },
    'fact:f_wd': { kind: 'fact', id: 'f_wd', keywords: ['watchdog'], context: 'Watchdog config' },
    'fact:f_cc': { kind: 'fact', id: 'f_cc', keywords: ['claude-code'], context: 'Claude Code lane' },
  };
  const facts = [
    { id: 'f_yt', text: 'YouTube uploads stay private first.' },
    { id: 'f_wd', text: 'Watchdog checks every 5 minutes.' },
    { id: 'f_cc', text: 'Claude Code uses Opus 4.6 for briefs.' },
  ];
  const now = 1_800_000_000_000;

  // Turn 9: YouTube watchdog
  const t9 = knowledge.assembleKnowledge({
    text: 'stop the youtube watchdog',
    registry,
    entries,
    facts,
    skills: [],
    jobs: [],
    now,
  });
  assert.ok(t9.active.includes('youtube') && t9.active.includes('watchdog'), 'T-FIL4 setup: Turn 9 activates youtube + watchdog');

  // Short follow-up (<=10 tokens, 0 new subjects) carries over Turn 9 subjects
  const t9b = knowledge.assembleKnowledge({
    text: 'why did it stop?',
    registry,
    entries,
    facts,
    skills: [],
    jobs: [],
    now: now + 10_000,
    state: t9.state,
  });
  assert.ok(t9b.active.includes('youtube') && t9b.active.includes('watchdog'), 'T-FIL4: short follow-up carries over active topic');

  // Turn 10: disjoint topic switch -> "prompt for cloud code" MUST drop youtube & watchdog immediately!
  const t10 = knowledge.assembleKnowledge({
    text: 'give me a prompt for cloud code',
    registry,
    entries,
    facts,
    skills: [],
    jobs: [],
    now: now + 20_000,
    state: t9.state,
  });
  assert.ok(t10.active.includes('claude-code') && t10.active.includes('prompts'), 'T-FIL4: Turn 10 activates claude-code + prompts');
  assert.ok(!t10.active.includes('youtube'), `T-FIL4: disjoint topic switch must clear youtube (active=${JSON.stringify(t10.active)})`);
  assert.ok(!t10.active.includes('watchdog'), `T-FIL4: disjoint topic switch must clear watchdog (active=${JSON.stringify(t10.active)})`);
  console.log('T-FIL4 pass: disjoint topic switch clears stale carryover; short follow-up preserves topic');
}

// ---------- AC2: Alias table, delegation_prompt intent, continuation, and C2 Core refresh ----------

// T-INT1: Golden T1 ("Give me a prompt for cloud code...") -> "cloud code" resolves to claude-code (never cloudflare),
// delegation_prompt fires, attaches canon policy + 5 delegation skills + common facts; cloudflare does NOT fire.
function testTINT1GoldenT1CloudCodeDelegationIntent() {
  assert.equal(typeof ctxtrigger.detectIntents, 'function', 'T-INT1: ctxtrigger exports detectIntents');
  assert.ok(ctxtrigger.DEFAULT_SUBJECT_ALIASES?.['claude-code']?.aliases?.includes('cloud code'), 'T-INT1: alias table maps cloud code -> claude-code');
  assert.ok(ctxtrigger.DEFAULT_SUBJECT_ALIASES?.gemini?.aliases?.includes('jimmy'), 'T-INT1: alias table maps jimmy -> gemini');
  assert.ok(ctxtrigger.DEFAULT_SUBJECT_ALIASES?.devin?.aliases?.includes('devon'), 'T-INT1: alias table maps devon -> devin');

  const registry = {
    ...ctxtrigger.DEFAULT_SUBJECT_ALIASES,
    cloudflare: { label: 'cloudflare', aliases: ['cloudflare'] },
  };
  const entries = {
    'canon:agentops-v4-delegation-policy': {
      kind: 'canon',
      id: 'agentops-v4-delegation-policy',
      keywords: ['agentops', 'delegation', 'brief'],
      intents: ['delegation_prompt'],
      text: 'AgentOps v4.2 Delegation Brief Policy (LAW): use DELEGATION-BRIEF-v4.template.md and check-brief-v4.ps1.',
    },
    'fact:f_com1': { kind: 'fact', id: 'f_com1', keywords: ['delegation-common'], context: 'Delegation common fact 1' },
    'fact:f_cc1': { kind: 'fact', id: 'f_cc1', keywords: ['claude-code-lane'], context: 'Claude Code lane fact' },
    'fact:f_gem1': { kind: 'fact', id: 'f_gem1', keywords: ['gemini-lane'], context: 'Gemini lane fact' },
    'skill:design-brief-for-agent': { kind: 'skill', id: 'design-brief-for-agent', keywords: ['design-brief-for-agent'], paths: ['Skills'], project: 'AgentOps', howToSummary: 'Build brief' },
    'skill:powershell-clipboard-copy': { kind: 'skill', id: 'powershell-clipboard-copy', keywords: ['powershell-clipboard-copy'], paths: ['Skills'], project: 'AgentOps', howToSummary: 'Copy UTF-8' },
    'skill:file-agent-prompts-archive': { kind: 'skill', id: 'file-agent-prompts-archive', keywords: ['file-agent-prompts-archive'], paths: ['Skills'], project: 'AgentOps', howToSummary: 'File prompt' },
    'skill:stall-resilient-delegation': { kind: 'skill', id: 'stall-resilient-delegation', keywords: ['stall-resilient-delegation'], paths: ['Skills'], project: 'AgentOps', howToSummary: 'Stall handling' },
    'skill:agent-cli-control': { kind: 'skill', id: 'agent-cli-control', keywords: ['agent-cli-control'], paths: ['Skills'], project: 'AgentOps', howToSummary: 'CLI control' },
  };
  const facts = [
    { id: 'f_com1', text: 'Always check-brief-v4 before shipping a brief.' },
    { id: 'f_cc1', text: 'Claude Code uses Opus 4.6 for complex tasks.' },
    { id: 'f_gem1', text: 'Gemini Antigravity runs Gemini 4 NEON.' },
  ];
  const skills = [
    'design-brief-for-agent',
    'powershell-clipboard-copy',
    'file-agent-prompts-archive',
    'stall-resilient-delegation',
    'agent-cli-control',
  ].map((slug) => ({ slug, name: slug, description: `Steps for ${slug}` }));

  const t1 = knowledge.assembleKnowledge({
    text: "Give me a prompt for cloud code to create your harness to test in a as real possible environment the entire of all the slices for your memory that we did right now.",
    registry,
    entries,
    facts,
    skills,
    jobs: [],
    intents: ctxtrigger.DEFAULT_INTENTS,
    uncapped: true,
    baseFacts: [],
  });
  assert.ok(t1.active.includes('claude-code'), `T-INT1: "cloud code" must activate claude-code (active=${JSON.stringify(t1.active)})`);
  assert.ok(!t1.active.includes('cloudflare'), 'T-INT1: "cloud code" must NEVER activate cloudflare');
  assert.ok(t1.activeIntents.includes('delegation_prompt'), 'T-INT1: delegation_prompt intent must fire');
  assert.equal(t1.forceCoreResend, true, 'T-INT1: delegation_prompt must set forceCoreResend: true');
  assert.ok(t1.ids.includes('canon:agentops-v4-delegation-policy'), 'T-INT1: attaches canon policy');
  assert.ok(t1.factIds.includes('f_com1'), 'T-INT1: attaches delegation-common fact');
  assert.ok(t1.factIds.includes('f_cc1'), 'T-INT1: attaches target-agent (claude-code) fact');
  for (const slug of skills.map((s) => s.slug)) {
    assert.ok(t1.ids.includes(`skill:${slug}`) || t1.text.includes(slug), `T-INT1: attaches delegation skill ${slug}`);
  }
  console.log('T-INT1 pass: T1 "cloud code" -> claude-code (not cloudflare), delegation_prompt fires with canon + 5 skills + facts');

  // T-INT2: Golden T2 continuation ("Actually excuse me, make it for Jimmy.") after T1
  const t2 = knowledge.assembleKnowledge({
    text: 'Actually excuse me, make it for Jimmy.',
    registry,
    entries,
    facts,
    skills,
    jobs: [],
    intents: ctxtrigger.DEFAULT_INTENTS,
    state: t1.state,
    uncapped: true,
    baseFacts: [],
  });
  assert.ok(t2.active.includes('gemini'), `T-INT2: "Jimmy" must resolve to gemini (active=${JSON.stringify(t2.active)})`);
  assert.ok(t2.activeIntents.includes('delegation_prompt'), 'T-INT2: continuation keeps delegation_prompt active');
  assert.ok(t2.targetEntities.includes('gemini'), 'T-INT2: target entity switches to gemini');
  assert.ok(t2.factIds.includes('f_gem1'), 'T-INT2: attaches gemini-lane facts on continuation');
  assert.ok(t2.factIds.includes('f_com1'), 'T-INT2: keeps delegation-common facts on continuation');
  assert.ok(!t2.active.includes('cloudflare'), 'T-INT2: cloudflare stays absent');
  console.log('T-INT2 pass: T2 "make it for Jimmy" keeps delegation_prompt and switches target to gemini');
}

// T-INT3: Alias resolutions ("Devon" -> devin, "Opus" -> claude-code, "agy" -> gemini)
function testTINT3VoiceAndDomainAliases() {
  const reg = ctxtrigger.DEFAULT_SUBJECT_ALIASES;
  assert.ok(ctxtrigger.detectSubjectsUnicode('hand this brief to Devon', reg).includes('devin'), 'T-INT3: Devon -> devin');
  assert.ok(ctxtrigger.detectSubjectsUnicode('run Opus on this lane', reg).includes('claude-code'), 'T-INT3: Opus -> claude-code');
  assert.ok(ctxtrigger.detectSubjectsUnicode('open agy for this design', reg).includes('gemini'), 'T-INT3: agy -> gemini');
  assert.ok(ctxtrigger.detectSubjectsUnicode('make it for Jimmy', reg).includes('gemini'), 'T-INT3: Jimmy -> gemini');
  console.log('T-INT3 pass: Devon->devin, Opus->claude-code, agy/Jimmy->gemini');
}

// T-INT4: Negative test — "Deploy our Cloudflare worker" -> cloudflare fires; claude-code & delegation_prompt do NOT fire.
function testTINT4NegativeCloudflareNoDelegation() {
  const reg = {
    ...ctxtrigger.DEFAULT_SUBJECT_ALIASES,
    cloudflare: { label: 'cloudflare', aliases: ['cloudflare'] },
  };
  const res = ctxtrigger.detectIntents('Deploy our Cloudflare worker', {
    subjects: reg,
    intents: ctxtrigger.DEFAULT_INTENTS,
  });
  assert.ok(res.detectedSubjects.includes('cloudflare'), 'T-INT4: cloudflare fires on explicit cloudflare');
  assert.ok(!res.detectedSubjects.includes('claude-code'), 'T-INT4: claude-code does NOT fire');
  assert.deepEqual(res.activeIntents, [], 'T-INT4: delegation_prompt does NOT fire');
  console.log('T-INT4 pass: Cloudflare deploy hits cloudflare only, never claude-code or delegation_prompt');
}

// T-CORE1 (C2): composeMemorySections resends Core when forceKeys includes 'core' (on intent or every CORE_REFRESH_TURNS=6).
function testTCORE1CoreRefreshForceKeys() {
  assert.equal(ctxlayers.CORE_REFRESH_TURNS, 6, 'T-CORE1: CORE_REFRESH_TURNS === 6');
  const sections = [
    { key: 'core', label: 'Core memory', text: 'Core identity:\n- f1: Call him Xel.' },
    { key: 'knowledge', label: 'Knowledge', text: 'Knowledge block A' },
  ];
  // Turn 1: fresh send
  const c1 = ctxlayers.composeMemorySections(sections, {});
  assert.ok(c1.changedKeys.includes('core'), 'T-CORE1: turn 1 sends core');
  // Turn 2: unchanged, no forceKeys -> core suppressed (carried)
  const c2 = ctxlayers.composeMemorySections(sections, c1.nextSigs);
  assert.ok(!c2.changedKeys.includes('core'), 'T-CORE1: turn 2 suppresses unchanged core');
  assert.ok(c2.reliesSigs.core, 'T-CORE1: turn 2 records core in reliesSigs');
  // Turn 3 (or intent / 6th turn): unchanged core, forceKeys: ['core'] -> MUST resend core!
  const c3 = ctxlayers.composeMemorySections(sections, c1.nextSigs, undefined, { forceKeys: ['core'] });
  assert.ok(c3.changedKeys.includes('core'), 'T-CORE1: forceKeys:["core"] resends unchanged core');
  assert.ok(c3.block.includes('Call him Xel.'), 'T-CORE1: resent block contains core text');
  assert.equal(c3.reliesSigs.core, undefined, 'T-CORE1: forced section is sent, not deferred to reliesSigs');
  console.log('T-CORE1 pass: composeMemorySections respects forceKeys:["core"] and exports CORE_REFRESH_TURNS=6');
}

// T-CORE2 (R8 mut-no-core-refresh): Live sidekick.mjs resends Core memory on turn 7 (coreTurnSeq - coreLastSentTurn >= 6)
// across 7 ordinary non-delegation turns with unchanged Core.
async function testTCORE2LiveSidekickCoreRefreshEvery6Turns() {
  const SIDEKICK = path.join(sidecarDir, 'sidekick.mjs');
  const FAKE_DEVIN = path.join(__dirname, 'fakedevin.mjs');
  const skHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-core-refresh-')));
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
    fs.writeFileSync(path.join(skDataDir, 'memory.json'), JSON.stringify({
      version: 1,
      commitments: [],
      facts: [
        { id: 'f_core_id', text: 'Ochak prefers to be called Xel, never sir.', rule: true, createdAt: Date.now() - 10_000 },
      ],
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
      assert.fail(`T-CORE2: timed out waiting for ${label}\nstderr=${stderr.slice(-800)}`);
    };
    try {
      send({ type: 'ui_ready' });
      await until(() => out.some((o) => o.type === 'menu' && o.items?.some((i) => String(i.label).includes('SWE-2.1'))), 'model registration');

      for (let t = 1; t <= 7; t++) {
        const doneBefore = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'agent' && o.msg?.e?.type === 'done').length;
        const asksBefore = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length;
        send({ type: 'write_tap' });
        await until(() => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length > asksBefore, `ask bar turn ${t}`);
        const ask = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').at(-1).msg;
        send({ type: 'answer', id: ask.id, text: `plain ordinary turn number ${t} weather check` });
        await until(() => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'agent' && o.msg?.e?.type === 'done').length > doneBefore, `turn ${t} done`);
      }

      const logDir = path.join(skDataDir, 'logs');
      const traceFile = fs.readdirSync(logDir).find((n) => /^recall-trace-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n));
      assert.ok(traceFile, 'T-CORE2: recall-trace file written');
      const traces = fs.readFileSync(path.join(logDir, traceFile), 'utf8')
        .trim().split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l))
        .filter((r) => r.kind === 'recall_trace');
      assert.ok(traces.length >= 7, `T-CORE2: expected >=7 recall_trace records, got ${traces.length}`);
      assert.ok(traces[0].changedSections.includes('core'), 'T-CORE2: turn 1 sends core');
      assert.ok(!traces[1].changedSections.includes('core') && traces[1].carriedSections.includes('core'), 'T-CORE2: turn 2 carries core');
      assert.ok(!traces[5].changedSections.includes('core') && traces[5].carriedSections.includes('core'), 'T-CORE2: turn 6 still carries core');
      assert.ok(traces[6].changedSections.includes('core'), `T-CORE2: turn 7 MUST resend core after CORE_REFRESH_TURNS=6 (got changed=${JSON.stringify(traces[6].changedSections)}, carried=${JSON.stringify(traces[6].carriedSections)})`);
      console.log('T-CORE2 pass: live sidekick resends Core on turn 7 (CORE_REFRESH_TURNS=6)');
    } finally {
      child.stdin.end();
      child.kill();
      await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    }
  } finally {
    fs.rmSync(skHome, { recursive: true, force: true, maxRetries: 5 });
  }
}

testTFIL1ExactMatchNoPrefixAndZeroFiller();
testTFIL2UnkeywordedFactAddsZeroSubjectsAndNeedsKeywords();
testTFIL3WorkingAndCodemapAddZeroSubjects();
testTFIL4TopicScopedCarryover();
testTINT1GoldenT1CloudCodeDelegationIntent();
testTINT3VoiceAndDomainAliases();
testTINT4NegativeCloudflareNoDelegation();
testTCORE1CoreRefreshForceKeys();
await testTCORE2LiveSidekickCoreRefreshEvery6Turns();
console.log('canon-trigger AC1+AC2 tests: passed');
