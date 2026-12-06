// S08 Generic Unicode Trigger (D2), Uncapped Keyword Triangle (D4), >2,500-tok Split Hint & B8 Sig Fix Tests:
// T07: 160 facts, 20 skills, 6 jobs; tag 15 facts + 3 skills + 2 jobs under "apollo" (plus non-Latin alias);
//      "apollo status" and non-Latin alias both load ALL 20 items (0 dropped by 40-fact or 12-card cap),
//      >2,500-token keyword emits splitHint without dropping any item, ctxtrigger.mjs has zero language-specific code,
//      and B8: latestActivity log churn does not alter #work prompt signature.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const modUrl = (name) => pathToFileURL(path.join(sidecarDir, name)).href;

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-s08-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
delete process.env.JARVIS_DATA_DIR;
delete process.env.JARVIS_SKILLS_DIR;

const ctxtrigger = await import(modUrl('ctxtrigger.mjs'));
const knowledge = await import(modUrl('knowledge.mjs'));
const agentmonitor = await import(modUrl('agentmonitor.mjs'));

// T07: 160 facts, 20 skills, 6 jobs; 15 facts + 3 skills + 2 jobs tagged "apollo" + non-Latin alias.
function testT07UncappedKeywordTriangleAndGenericUnicodeTrigger() {
  const facts = Array.from({ length: 160 }, (_, i) => ({
    id: `f${i}`,
    text: i < 15
      ? `Apollo operational detail #${i}: orbital telemetry verification step ${i}`
      : `Ordinary background fact #${i} about miscellaneous daily errands`,
    memoryType: 'history',
    keywords: i < 15 ? ['apollo'] : ['misc'],
    context: i < 15 ? `Apollo context #${i}` : `Misc ${i}`,
    createdAt: 1000 + i,
  }));
  const skills = Array.from({ length: 20 }, (_, i) => ({
    slug: i < 3 ? `apollo-skill-${i}` : `other-skill-${i}`,
    name: i < 3 ? `Apollo Skill ${i}` : `Other Skill ${i}`,
    description: i < 3 ? `How to execute apollo workflow ${i}` : `Other workflow ${i}`,
  }));
  const jobs = Array.from({ length: 6 }, (_, i) => ({
    id: `j${i}`,
    title: i < 2 ? `Apollo Routine ${i}` : `Other Routine ${i}`,
    brief: i < 2 ? `Check apollo cluster ${i}` : `Other job ${i}`,
    repeat: 'daily',
    type: 'researcher',
  }));

  const registry = {
    apollo: { label: 'apollo', aliases: ['apollo', 'аполо', 'アポロ'] },
    misc: { label: 'misc', aliases: ['misc'] },
  };
  const entries = {};
  for (let i = 0; i < 15; i++) {
    entries[`fact:f${i}`] = { kind: 'fact', id: `f${i}`, keywords: ['apollo'], context: `Apollo context #${i}` };
  }
  for (let i = 0; i < 3; i++) {
    entries[`skill:apollo-skill-${i}`] = {
      kind: 'skill',
      id: `apollo-skill-${i}`,
      keywords: ['apollo'],
      project: 'Apollo',
      paths: [`scripts/apollo-${i}.sh`],
      howToSummary: `Run apollo skill ${i}`,
    };
  }
  for (let i = 0; i < 2; i++) {
    entries[`job:j${i}`] = {
      kind: 'job',
      id: `j${i}`,
      keywords: ['apollo'],
      why: `Apollo check ${i}`,
      when: '08:00',
      frequency: 'daily',
      service: 'researcher',
      accounts: ['local'],
      access: 'active',
    };
  }

  // Test English query AND non-Latin alias queries (Cyrillic & Katakana data aliases — zero hardcoded language code).
  for (const query of ['apollo status', 'аполо статус', 'アポロ status', 'apollonian check']) {
    const out = knowledge.assembleKnowledge({
      text: query,
      registry,
      entries,
      facts,
      skills,
      jobs,
      uncapped: true,
    });
    assert.ok(out.active.includes('apollo'), `T07(${query}): apollo keyword must trigger`);
    // All 15 facts, 3 skills, and 2 jobs = 20 items MUST appear — ZERO silently dropped by 40-fact or 12-card cap!
    for (let i = 0; i < 15; i++) {
      assert.ok(out.factIds.includes(`f${i}`) && out.text.includes(`f${i}:`), `T07(${query}): apollo fact f${i} must appear (never cut by 12-card/40-fact cap)`);
    }
    for (let i = 0; i < 3; i++) {
      assert.ok(out.text.includes(`apollo-skill-${i}`), `T07(${query}): apollo skill ${i} must appear`);
    }
    for (let i = 0; i < 2; i++) {
      assert.ok(out.text.includes(`j${i}:`), `T07(${query}): apollo job j${i} must appear`);
    }
  }

  // D4: Broad keyword exceeding 2,500 tokens loads EVERY item as compact 1-line cards (never drops) + emits splitHint!
  const megaFacts = Array.from({ length: 120 }, (_, i) => ({
    id: `mf${i}`,
    text: `Platform architecture detail number ${i}: comprehensive operational specification for subsystem ${i} with full provenance and safety invariants`,
    memoryType: 'history',
    keywords: ['platform'],
    context: `Subsystem ${i} specification context`,
    createdAt: 2000 + i,
  }));
  const megaEntries = Object.fromEntries(megaFacts.map((f) => [
    `fact:${f.id}`,
    { kind: 'fact', id: f.id, keywords: ['platform'], context: f.context },
  ]));
  const megaOut = knowledge.assembleKnowledge({
    text: 'platform overview',
    registry: { platform: { label: 'platform', aliases: ['platform'] } },
    entries: megaEntries,
    facts: megaFacts,
    skills: [],
    jobs: [],
    uncapped: true,
    baseFacts: [],
  });
  assert.equal(megaOut.factIds.length, 120, 'T07(D4): ALL 120 mega-keyword facts loaded, zero dropped');
  assert.ok(megaOut.splitHint && /split/i.test(megaOut.splitHint), 'T07(D4): >2,500-token keyword emits panel split hint');

  // Off-switch: legacy40 mode restores 12-card cap cleanly.
  const legacyOut = knowledge.assembleKnowledge({
    text: 'platform overview',
    registry: { platform: { label: 'platform', aliases: ['platform'] } },
    entries: megaEntries,
    facts: megaFacts,
    skills: [],
    jobs: [],
    uncapped: false,
    baseFacts: [],
  });
  assert.ok(legacyOut.factIds.length <= 12, `T07(legacy40): legacy mode caps cards at 12 (got ${legacyOut.factIds.length})`);

  // D2: Verify ctxtrigger.mjs contains zero language-specific regexes or hardcoded non-Latin characters.
  const trigSrc = fs.readFileSync(path.join(sidecarDir, 'ctxtrigger.mjs'), 'utf8');
  assert.doesNotMatch(trigSrc, /[\u0400-\u04ff]/, 'T07(D2): ctxtrigger.mjs contains zero Cyrillic literals');
  assert.doesNotMatch(trigSrc, /bulgarian|cyrillic/i, 'T07(D2): ctxtrigger.mjs contains zero language-specific code');

  console.log('T07 pass: 15 facts + 3 skills + 2 jobs all loaded uncapped across English/Unicode/prefix, >2500-tok splitHint emitted, zero language-specific code');
}

// B8: latestActivity log churn on a running agent must NOT change #work prompt signature.
function testB8StableWorkSignatureIgnoresLatestActivityChurn() {
  assert.equal(typeof agentmonitor.stableWorkSignature, 'function', 'B8: agentmonitor exports stableWorkSignature');
  const a1 = [{ id: 'ag1', source: 'external', state: 'running', active: true, needsAttention: false, latestActivity: 'compiling file 1/200...' }];
  const a2 = [{ id: 'ag1', source: 'external', state: 'running', active: true, needsAttention: false, latestActivity: 'compiling file 142/200...' }];
  const a3 = [{ id: 'ag1', source: 'external', state: 'failed', active: false, needsAttention: true, latestActivity: 'exit code 1' }];

  assert.equal(
    agentmonitor.stableWorkSignature(a1),
    agentmonitor.stableWorkSignature(a2),
    'B8: changing latestActivity on steady running agent must NOT change #work signature',
  );
  assert.notEqual(
    agentmonitor.stableWorkSignature(a1),
    agentmonitor.stableWorkSignature(a3),
    'B8: actual state change (running -> failed) MUST change #work signature',
  );
  console.log('B8 pass: #work signature ignores volatile latestActivity churn and reacts to state changes');
}

try {
  testT07UncappedKeywordTriangleAndGenericUnicodeTrigger();
  testB8StableWorkSignatureIgnoresLatestActivityChurn();
  console.log('ctx-trigger tests: all passed');
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
