// O9 Selection Tests (T5-1, T5-2, T5-3, Q4, Q5):
// - T5-1: Ambient facts picked by meaning (selectRelevantFacts), cap 8, minShared 2, docShare 0.05, no 40-fact or newest-8 fill, header "Memory (relevant)".
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const modUrl = (name) => pathToFileURL(path.join(sidecarDir, name)).href;

const store = await import(modUrl('store.mjs'));
const knowledge = await import(modUrl('knowledge.mjs'));
const toolsMod = await import(modUrl('tools.mjs'));

function testT51AmbientSelectionMeaningOnlyNo40Fill() {
  assert.equal(typeof store.selectRelevantFacts, 'function', 'T5-1: store.mjs must export selectRelevantFacts');

  // Fixture of 40 facts:
  // - factB shares 2 rare words ("zephyr", "telemetry") with the turn
  // - factA shares only 1 rare word ("zephyr") with the turn
  // - 30 background facts share common words ("ordinary", "project", "status")
  // - 8 newest facts have highest createdAt/updatedAt and share NO rare words with the turn
  const facts = [];
  for (let i = 0; i < 30; i++) {
    facts.push({
      id: `bg${String(i).padStart(2, '0')}`,
      text: `The ordinary project status note number ${i} for the daily operations.`,
      createdAt: 1_000 + i,
      updatedAt: 1_000 + i,
    });
  }
  facts.push({
    id: 'factA',
    text: 'Ordinary project note mentioning zephyr once without the second rare term.',
    createdAt: 2_000,
    updatedAt: 2_000,
  });
  facts.push({
    id: 'factB',
    text: 'Calibration guide for zephyr telemetry pipeline in the workshop.',
    createdAt: 2_001,
    updatedAt: 2_001,
  });
  for (let i = 0; i < 8; i++) {
    facts.push({
      id: `newest${i}`,
      text: `Brand new unrelated diary entry ${i} about cooking pasta tonight.`,
      createdAt: 9_000_000 + i,
      updatedAt: 9_000_000 + i,
    });
  }
  assert.equal(facts.length, 40, 'T5-1 setup: 40-fact fixture');

  const res = knowledge.assembleKnowledge({
    text: 'Check the zephyr telemetry dashboard for ordinary project status',
    registry: {},
    entries: {},
    facts,
    skills: [],
    jobs: [],
  });
  assert.ok(res.text.includes('Memory (relevant)'), 'T5-1: header must be "Memory (relevant)"');
  assert.ok(!res.text.includes('Memory fallback'), 'T5-1: legacy "Memory fallback" header must be gone');
  assert.ok(res.baseFactIds.includes('factB') && res.text.includes('factB'), 'T5-1: factB (2 rare shared words) MUST be in assembled text');
  assert.ok(!res.baseFactIds.includes('factA') && !res.text.includes('factA'), 'T5-1: factA (only 1 rare word) must NOT be loaded');
  for (let i = 0; i < 8; i++) {
    assert.ok(!res.baseFactIds.includes(`newest${i}`), `T5-1: newest unrelated fact newest${i} must NOT be auto-filled`);
  }

  // Garbled R2 speech turn -> 0 ambient facts
  const garbled = knowledge.assembleKnowledge({
    text: 'Uh wait what the heck bro no like whatever you know',
    registry: {},
    entries: {},
    facts,
    skills: [],
    jobs: [],
  });
  assert.equal(garbled.baseFactIds.length, 0, `T5-1: garbled turn must load 0 ambient facts (got ${garbled.baseFactIds.length})`);
  assert.ok(!garbled.text.includes('Memory (relevant)'), 'T5-1: empty ambient set emits no Memory (relevant) block');

  // Morph-tolerant matching + cap <= 8 even when 12 facts share 2+ rare tokens
  const morphFacts = Array.from({ length: 12 }, (_, i) => ({
    id: `mf${i}`,
    text: `Quantum telemetry deployment pipeline variant ${i}`,
    createdAt: 100 + i,
    updatedAt: 100 + i,
  })).concat(Array.from({ length: 28 }, (_, i) => ({
    id: `pad${i}`,
    text: `Unrelated pad record ${i} with ordinary filler words`,
    createdAt: 50 + i,
    updatedAt: 50 + i,
  })));
  // With 12/40 facts sharing "quantum" (>5%), use 200 pad facts so 12/212 = 5.6%? Use 250 pad facts -> ceil(0.05*262)=14 >= 12!
  const bigMorphFacts = Array.from({ length: 12 }, (_, i) => ({
    id: `mf${i}`,
    text: `Helios calibration deployment node ${i}`,
    createdAt: 100 + i,
    updatedAt: 100 + i,
  })).concat(Array.from({ length: 250 }, (_, i) => ({
    id: `pad${i}`,
    text: `Background ordinary record number ${i}`,
    createdAt: 50 + i,
    updatedAt: 50 + i,
  })));
  const capped = store.selectRelevantFacts(bigMorphFacts, 'We are calibrating helios deploying nodes', { cap: 8, minShared: 2, docShare: 0.05 });
  assert.equal(capped.length, 8, `T5-1: ambient selection must cap at 8 (got ${capped.length})`);
  assert.ok(capped.every((f) => f.id.startsWith('mf')), 'T5-1: morph-tolerant match (calibrating~calibration, deploying~deployment) selects only relevant facts');

  console.log('T5-1 pass: ambient facts picked by meaning only, cap 8, no 40-fact or newest-8 fill, header "Memory (relevant)"');
}

async function testT52ExplicitKeywordGateQ5AndListKeywordsTool() {
  assert.equal(typeof knowledge.computeKeywordStats, 'function', 'T5-2: knowledge.mjs must export computeKeywordStats');
  assert.equal(typeof knowledge.isExplicitKeyword, 'function', 'T5-2: knowledge.mjs must export isExplicitKeyword');
  assert.equal(typeof knowledge.formatKeywordList, 'function', 'T5-2: knowledge.mjs must export formatKeywordList');

  // 240-entry fixture (5% ceiling = ceil(0.05 * 240) = 12)
  const facts = [];
  const entries = {};
  const registry = {
    work: { aliases: ['work'] },
    fix: { aliases: ['fix'] },
    full: { aliases: ['full'] },
    job: { aliases: ['job'] },
    questions: { aliases: ['questions'] },
    plan: { aliases: ['plan'] },
    youtube: { aliases: ['youtube'] },
    prompts: { aliases: ['prompts'] }, // Q5: no 'prompt' alias in registry; DEFAULT_SUBJECT_ALIASES supplies it
    prompt: { aliases: ['prompt'] },
    overbroad: { aliases: ['overbroad'] },
    'price tag': { aliases: ['price tag'] },
  };
  // 11 youtube entries (11 of 15 texts -> ratio 0.733 >= 0.5, 11 <= 12 -> ACTIVE)
  for (let i = 0; i < 11; i++) {
    const id = `yt${i}`;
    facts.push({ id, text: `YouTube channel workflow step ${i} for work and fix.` });
    entries[`fact:${id}`] = { kind: 'fact', id, keywords: ['youtube'], context: `YouTube step ${i}` };
  }
  for (let i = 11; i < 15; i++) {
    const id = `ytm${i}`;
    facts.push({ id, text: `Mentioned youtube in passing during work fix full job ${i}.` });
    entries[`fact:${id}`] = { kind: 'fact', id, keywords: [`misc${i}`], context: `Misc ${i}` };
  }
  // 9 prompts entries (9 of 15 texts -> ratio 0.60 >= 0.5, 9 <= 12 -> ACTIVE)
  // 4 prompt entries (4 of 17 texts -> ratio 0.235 < 0.5 -> BLOCKED)
  for (let i = 0; i < 9; i++) {
    const id = `pr${i}`;
    facts.push({ id, text: `Saved prompts rule ${i} for delegation prompt handling.` });
    entries[`fact:${id}`] = { kind: 'fact', id, keywords: i < 4 ? ['prompts', 'prompt'] : ['prompts'], context: `Prompts rule ${i}` };
  }
  for (let i = 9; i < 15; i++) {
    const id = `prm${i}`;
    facts.push({ id, text: `Mentioned prompts and prompt while doing work fix full job ${i}.` });
    entries[`fact:${id}`] = { kind: 'fact', id, keywords: [`pmisc${i}`], context: `Misc ${i}` };
  }
  for (let i = 0; i < 2; i++) {
    const id = `pmx${i}`;
    facts.push({ id, text: `Extra prompt mention ${i} with questions and plan.` });
    entries[`fact:${id}`] = { kind: 'fact', id, keywords: [`px${i}`], context: `Extra ${i}` };
  }
  // Stopword-like keywords: work (1/20+), fix (1/10+), full (1/7+), job (1/6+), questions (2/6), plan (1/3)
  facts.push({ id: 'wk0', text: 'Work note about fix full job questions plan.' });
  entries['fact:wk0'] = { kind: 'fact', id: 'wk0', keywords: ['work', 'fix', 'full', 'job', 'questions', 'plan'], context: 'Work note' };
  facts.push({ id: 'q1', text: 'Another questions note with plan and work.' });
  entries['fact:q1'] = { kind: 'fact', id: 'q1', keywords: ['questions'], context: 'Questions note' };
  for (let i = 0; i < 4; i++) {
    const id = `qm${i}`;
    facts.push({ id, text: `Discussed questions and work and fix and full and job ${i}.` });
    entries[`fact:${id}`] = { kind: 'fact', id, keywords: [`qmisc${i}`], context: `Qmisc ${i}` };
  }
  // 15 overbroad entries (15 > 12 = 5% of 240 -> BLOCKED even though ratio=1.0)
  for (let i = 0; i < 15; i++) {
    const id = `ob${i}`;
    facts.push({ id, text: `Overbroad subject item ${i} with price tag.` });
    entries[`fact:${id}`] = { kind: 'fact', id, keywords: ['overbroad', 'price tag'], context: `Overbroad ${i}` };
  }
  // Pad to 240 entries with distinct filler keywords
  let padIdx = 0;
  while (Object.keys(entries).length < 240) {
    const id = `pad${padIdx}`;
    const kw = `topic${padIdx}`;
    registry[kw] = { aliases: [kw] };
    facts.push({ id, text: `Distinct archive record ${padIdx}${padIdx < 10 ? ' about work' : ''}.` });
    entries[`fact:${id}`] = { kind: 'fact', id, keywords: [kw], context: `Record ${padIdx}` };
    padIdx++;
  }

  const stats = knowledge.computeKeywordStats(entries, facts, []);
  assert.equal(knowledge.isExplicitKeyword('work', stats), false, 'T5-2: "work" (1/20+) must NOT be active');
  assert.equal(knowledge.isExplicitKeyword('youtube', stats), true, 'T5-2: "youtube" (11/15) MUST be active');
  assert.equal(knowledge.isExplicitKeyword('overbroad', stats), false, 'T5-2/Q3: "overbroad" (>5% of entries) must NOT be active');
  assert.equal(knowledge.isExplicitKeyword('price tag', stats), true, 'T5-2: multi-word subject "price tag" always passes');
  for (const blocked of ['questions', 'plan', 'work', 'fix', 'prompt']) {
    assert.equal(knowledge.isExplicitKeyword(blocked, stats), false, `T5-2/Q5: "${blocked}" must stay blocked by strict ratio gate`);
  }
  assert.equal(knowledge.isExplicitKeyword('prompts', stats), true, 'T5-2/Q5: "prompts" passes strict gate');

  // Distractor turn loads 0 items
  const dist = knowledge.assembleKnowledge({
    text: "Fix the full thing, it has to work, that's the job.",
    registry,
    entries,
    facts,
    skills: [],
    jobs: [],
  });
  assert.equal(dist.active.length, 0, `T5-2: distractor must activate 0 keywords (got ${JSON.stringify(dist.active)})`);
  assert.equal(dist.factIds.length, 0, `T5-2: distractor must load 0 facts (got ${dist.factIds.length})`);
  assert.ok(dist.gatedOutKeywords.includes('work') && dist.gatedOutKeywords.includes('fix'), 'T5-2: gatedOutKeywords records blocked keywords');

  // Q5: "prompt" resolves to "prompts" via merged DEFAULT_SUBJECT_ALIASES and passes strict gate
  const promptTurn = knowledge.assembleKnowledge({
    text: 'prompt',
    registry,
    entries,
    facts,
    skills: [],
    jobs: [],
  });
  assert.ok(promptTurn.active.includes('prompts'), `Q5: "prompt" must resolve to active "prompts" (got ${JSON.stringify(promptTurn.active)})`);
  assert.ok(!promptTurn.active.includes('prompt'), 'Q5: gated-out singular "prompt" stays out of active');

  // Blocked words questions / plan stay blocked on their own turns
  const qTurn = knowledge.assembleKnowledge({ text: 'I have questions about the plan', registry, entries, facts, skills: [], jobs: [] });
  assert.equal(qTurn.active.length, 0, `Q5: "questions" and "plan" must stay blocked (got ${JSON.stringify(qTurn.active)})`);

  // Q1=A: Keyword catalog leaves per-turn prompt, replaced by one pointer line
  assert.ok(!dist.text.includes('Keyword catalog ('), 'T5-2(Q1=A): per-turn Keyword catalog must be removed');
  assert.match(dist.text, /^Keywords: \d+; say one to load its items \(list_keywords\)$/m, 'T5-2(Q1=A): per-turn prompt carries the exact Keywords: N pointer line');

  // list_keywords tool registered in tools.mjs and returns keyword list
  const made = toolsMod.createTools({ allowActions: () => false, ui: () => {}, ask: async () => 'no', openUrl: async () => {}, onCommitments: () => {} });
  const lkTool = made.tools.find((t) => t.name === 'list_keywords');
  assert.ok(lkTool, 'T5-2(Q1=A): tools.mjs must register list_keywords tool');
  const lkOut = await lkTool.execute({});
  assert.equal(typeof lkOut, 'string', 'T5-2(Q1=A): list_keywords tool returns string');
  const formatted = knowledge.formatKeywordList({ version: 1, subjects: registry, entries }, { facts, skills: [] });
  assert.ok(formatted.includes('youtube:11') && formatted.includes('prompts:9'), `T5-2(Q1=A): formatKeywordList lists active explicit keywords (got ${formatted.slice(0, 120)})`);
  assert.ok(!formatted.includes('work:1'), 'T5-2(Q1=A): formatKeywordList omits gated-out keywords by default');

  console.log('T5-2 pass: explicit keyword gate, Q5 prompt->prompts alias merge, Q1 Keywords: N pointer + list_keywords tool');
}

function testT53ExplicitFullVsCardsAndQ4DelegationSubstitution() {
  // Build 240-entry fixture so single-word keywords sit cleanly under 5% (<=12 entries).
  const facts = [];
  const entries = {};
  const registry = {
    prompts: { aliases: ['prompts'] },
    close: { aliases: ['close'] },
    closeout: { aliases: ['closeout'] },
    'mega cluster': { aliases: ['mega cluster'] }, // multi-word always passes gate -> tests >2,500t card path
  };
  const skills = [
    {
      slug: 'file-agent-prompts-archive',
      name: 'File agent prompts archive',
      description: 'Use when filing agent prompts in Desktop PROMPTS.',
    },
    {
      slug: 'idle-closeout-job',
      name: 'Idle closeout job',
      description: 'Use when closing out idle background routines.',
    },
  ];
  const skillBodies = {
    'file-agent-prompts-archive': '1. Save prompt under Desktop\\PROMPTS.\n2. Record timestamp and agent.',
    'idle-closeout-job': '1. Sweep idle runs and write closeout note.',
  };
  const readSkill = (slug) => (skillBodies[slug] ? { slug, steps: skillBodies[slug] } : null);

  // Small explicit set for "prompts" (< 2,500 t): 2 facts + 1 skill
  facts.push({ id: 'pf1', text: 'Every agent prompts archive lives under Desktop PROMPTS folder with full unclipped history.' });
  facts.push({ id: 'pf2', text: 'Today prompts history is indexed chronologically by agent name and lane id.' });
  entries['fact:pf1'] = { kind: 'fact', id: 'pf1', keywords: ['prompts'], context: 'Prompts archive' };
  entries['fact:pf2'] = { kind: 'fact', id: 'pf2', keywords: ['prompts'], context: 'Prompts index' };
  entries['skill:file-agent-prompts-archive'] = {
    kind: 'skill',
    id: 'file-agent-prompts-archive',
    keywords: ['prompts'],
    paths: ['C:/Skills/file-agent-prompts-archive'],
    project: 'Jarvis skills',
    howToSummary: 'File prompts archive',
  };
  // Exact-only check: "close" links 1 fact, "closeout" links idle-closeout-job skill. Saying "close" must NEVER inline idle-closeout-job!
  facts.push({ id: 'cl1', text: 'Use close command to shut down the preview server cleanly.' });
  entries['fact:cl1'] = { kind: 'fact', id: 'cl1', keywords: ['close'], context: 'Close server' };
  entries['skill:idle-closeout-job'] = {
    kind: 'skill',
    id: 'idle-closeout-job',
    keywords: ['closeout'],
    paths: ['C:/Skills/idle-closeout-job'],
    project: 'Jarvis skills',
    howToSummary: 'Idle closeout',
  };
  // Broad explicit keyword "mega cluster" linking 30 long facts (> 2,500 tokens total -> all 30 as cards, 0 full, 0 dropped)
  for (let i = 0; i < 30; i++) {
    const id = `mc${String(i).padStart(2, '0')}`;
    facts.push({
      id,
      text: `Mega cluster specification item ${i}: ${'detailed architectural telemetry invariant '.repeat(10)}end-${i}.`,
    });
    entries[`fact:${id}`] = { kind: 'fact', id, keywords: ['mega cluster'], context: `Mega cluster ctx ${i}` };
  }
  // Pad to 240 entries with distinct filler keywords
  let padIdx = 0;
  while (Object.keys(entries).length < 240) {
    const id = `t3pad${padIdx}`;
    const kw = `t3topic${padIdx}`;
    registry[kw] = { aliases: [kw] };
    facts.push({ id, text: `Unrelated padded entry ${padIdx} with archive label.` });
    entries[`fact:${id}`] = { kind: 'fact', id, keywords: [kw], context: `Pad ${padIdx}` };
    padIdx++;
  }

  // 1) Explicit set <= 2,500 t -> full facts + inlined skill body
  const r1 = knowledge.assembleKnowledge({
    text: 'I need the history of all your prompts for today.',
    registry,
    entries,
    facts,
    skills,
    jobs: [],
    uncapped: true,
    readSkill,
  });
  assert.ok(r1.inlinedSkillSlugs.includes('file-agent-prompts-archive'), `T5-3: prompts <=2500t must inline file-agent-prompts-archive body (inlined=${JSON.stringify(r1.inlinedSkillSlugs)})`);
  assert.ok(r1.text.includes('### Skill: file-agent-prompts-archive') && r1.text.includes('Record timestamp and agent.'), 'T5-3: full skill body rendered in prompt');
  assert.ok(r1.text.includes('Every agent prompts archive lives under Desktop PROMPTS folder with full unclipped history.'), 'T5-3: linked facts rendered as full unclipped rows');

  // 2) Broad explicit keyword > 2,500 t -> all 30 items as cards, 0 full, 0 dropped
  const broad = knowledge.assembleKnowledge({
    text: 'Show me mega cluster',
    registry,
    entries,
    facts,
    skills,
    jobs: [],
    uncapped: true,
    readSkill,
  });
  assert.ok(broad.text.includes('Memories (keyword-linked'), 'T5-3: broad >2500t keyword renders compact cards section');
  assert.equal(broad.baseFactIds.filter((id) => id.startsWith('mc')).length, 0, 'T5-3: broad >2500t keyword loads 0 facts as full rows');
  const cardIds = broad.factIds.filter((id) => id.startsWith('mc'));
  assert.equal(cardIds.length, 30, `T5-3: broad >2500t keyword must keep all 30 cards with 0 dropped (got ${cardIds.length})`);
  for (let i = 0; i < 30; i++) {
    const id = `mc${String(i).padStart(2, '0')}`;
    assert.ok(broad.text.includes(`- ${id}:`), `T5-3: card for ${id} must be present`);
  }

  // 3) Exact keyword equality only (no morph linking): "close" must NOT inline "closeout" skill
  const closeRes = knowledge.assembleKnowledge({
    text: 'close',
    registry,
    entries,
    facts,
    skills,
    jobs: [],
    uncapped: true,
    readSkill,
  });
  assert.ok(!closeRes.inlinedSkillSlugs.includes('idle-closeout-job'), 'T5-3: exact-only explicit linking — "close" must NOT inline "closeout" skill');
  assert.ok(!closeRes.text.includes('Sweep idle runs'), 'T5-3: closeout skill body absent when only "close" was said');

  // 4) Q4=A: delegation_prompt attaches canon-lane-brief when present in skills, else keeps the 5 skills
  const fiveSkills = [
    'design-brief-for-agent',
    'powershell-clipboard-copy',
    'file-agent-prompts-archive',
    'stall-resilient-delegation',
    'agent-cli-control',
  ].map((slug) => ({ slug, name: slug, description: `Desc for ${slug}`, steps: `Steps for ${slug}` }));
  const readDeleg = (slug) => {
    if (slug === 'canon-lane-brief') return { slug, steps: '1. Build canon v4.2 brief.' };
    const hit = fiveSkills.find((s) => s.slug === slug);
    return hit ? { slug, steps: hit.steps } : null;
  };
  const withoutClb = knowledge.assembleKnowledge({
    text: 'Give me a prompt for Gemini to audit memory.',
    registry: {},
    entries: {},
    facts: [],
    skills: fiveSkills,
    jobs: [],
    uncapped: true,
    readSkill: readDeleg,
  });
  assert.ok(withoutClb.activeIntents.includes('delegation_prompt'), 'Q4: delegation_prompt fires');
  // kw-trigger-t8 (Xel f28d2e4): Q4=A retired; the kit is canon-lane-brief, powershell-clipboard-copy,
  // stall-resilient-delegation, shell-quote-discipline. Every kit skill with a body inlines (shell-quote-discipline has none here).
  assert.deepEqual(withoutClb.inlinedSkillSlugs, ['canon-lane-brief', 'powershell-clipboard-copy', 'stall-resilient-delegation'], `Q4(absent): the kit skills with a body inline (got ${JSON.stringify(withoutClb.inlinedSkillSlugs)})`);

  const withClb = knowledge.assembleKnowledge({
    text: 'Give me a prompt for Gemini to audit memory.',
    registry: {},
    entries: {},
    facts: [],
    skills: [...fiveSkills, { slug: 'canon-lane-brief', name: 'canon lane brief', description: 'How to build any delegation brief.' }],
    jobs: [],
    uncapped: true,
    readSkill: readDeleg,
  });
  assert.ok(withClb.activeIntents.includes('delegation_prompt'), 'Q4: delegation_prompt fires with canon-lane-brief');
  assert.deepEqual(withClb.inlinedSkillSlugs, ['canon-lane-brief', 'powershell-clipboard-copy', 'stall-resilient-delegation'], `Q4(present): with canon-lane-brief in skills, the kit skills with a body inline (got ${JSON.stringify(withClb.inlinedSkillSlugs)})`);

  console.log('T5-3 & Q4 pass: explicit <=2500t full+inlined, >2500t all 30 cards 0 dropped, exact-only no morph, Q4 canon-lane-brief substitution');
}

testT51AmbientSelectionMeaningOnlyNo40Fill();
await testT52ExplicitKeywordGateQ5AndListKeywordsTool();
testT53ExplicitFullVsCardsAndQ4DelegationSubstitution();
console.log('recall-select tests: passed');
