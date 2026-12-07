// kw-trigger-t8: a skill's own trigger word (or a word form of it) loads that skill on any turn, prompt turns
// included; the prompt/kit trigger loads Xel's kit skills in full; broad words stay gated for facts.
// Oracles read the assembled prompt text (skill headers and body lines taken from the SKILL.md files themselves),
// never internal variables. Two parts:
//   A (portable, always runs): real built-in systematic-debugging + synthetic kit skills in a temp HOME.
//   B (real stores): copies of the frozen live stores (<FIX>: knowledge-index.json, memory.json, Xel's skills)
//     into an isolated temp HOME. Needs the private fixture folder; without it part B prints SKIP (counted apart).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const BUILTIN_DIR = path.join(sidecarDir, 'skills-builtin');
const FIX = process.env.KW_TRIGGER_FIXTURE || 'C:\\Users\\ochak\\agentops\\fixtures\\kw-trigger-t8';
const hasFix = ['knowledge-index.json', 'memory.json', 'skills-user'].every((n) => fs.existsSync(path.join(FIX, n)));

const tmpHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-kw-t8-')));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
process.env.JARVIS_DATA_DIR = tmpHome;
delete process.env.JARVIS_SKILLS_DIR;
const skillsDir = path.join(tmpHome, 'Jarvis', 'Skills');
const dataDir = path.join(tmpHome, 'Jarvis', 'Data');
fs.mkdirSync(skillsDir, { recursive: true });
fs.mkdirSync(dataDir, { recursive: true });

const failures = [];
let checks = 0;
const check = (name, ok, detail = '') => {
  checks++;
  if (!ok) failures.push(`${name}${detail ? ` :: ${detail}` : ''}`);
};

const KIT = ['canon-lane-brief', 'powershell-clipboard-copy', 'stall-resilient-delegation', 'shell-quote-discipline'];
const RETIRED = ['design-brief-for-agent', 'file-agent-prompts-archive', 'agent-cli-control'];

// Distinctive line of a SKILL.md body: the longest non-heading line, first 50 chars (oracle from the file itself).
function bodyProbe(file) {
  const raw = fs.readFileSync(file, 'utf8');
  const m = /^---\r?\n[^]*?\r?\n---\r?\n?([^]*)$/.exec(raw);
  const body = (m ? m[1] : raw).split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length >= 20 && !l.startsWith('#'));
  body.sort((a, b) => b.length - a.length);
  return (body[0] ?? '').slice(0, 50);
}
const headerLines = (text) => String(text).split('\n').filter((l) => l.startsWith('### Skill: '));
const headerNames = (text, slug) => headerLines(text).some((l) => l.slice('### Skill: '.length).split(/[^a-z0-9-]+/).includes(slug));
const count = (hay, needle) => (needle ? String(hay).split(needle).length - 1 : 0);

try {
  // Part B data goes in before any sidecar module is imported (store paths are fixed at import time).
  if (hasFix) {
    fs.cpSync(path.join(FIX, 'skills-user'), skillsDir, { recursive: true });
    fs.copyFileSync(path.join(FIX, 'knowledge-index.json'), path.join(dataDir, 'knowledge-index.json'));
    fs.copyFileSync(path.join(FIX, 'memory.json'), path.join(dataDir, 'memory.json'));
  }
  const knowledge = await import(pathToFileURL(path.join(sidecarDir, 'knowledge.mjs')).href);
  const ctxtrigger = await import(pathToFileURL(path.join(sidecarDir, 'ctxtrigger.mjs')).href);
  const skillsMod = await import(pathToFileURL(path.join(sidecarDir, 'skills.mjs')).href);
  check('setup: SKILLS_DIR is the temp HOME', path.resolve(skillsMod.SKILLS_DIR) === path.resolve(skillsDir), skillsMod.SKILLS_DIR);
  skillsMod.setBuiltinSkillsDir(BUILTIN_DIR);
  const debugProbe = bodyProbe(path.join(BUILTIN_DIR, 'systematic-debugging', 'SKILL.md'));

  // ---------------- Part A: portable ----------------
  const synthBodies = {
    'canon-lane-brief': 'KIT_CLB_STEP build the canon v4.2 brief with every section filled.',
    'powershell-clipboard-copy': 'KIT_CLIP_STEP copy the brief as UTF-8 and verify the roundtrip.',
    'shell-quote-discipline': 'KIT_QUOTE_STEP write multi-line PowerShell to a ps1 file first.',
    'design-brief-for-agent': 'RETIRED_DESIGN_STEP investigate an app design for a redesign prompt.',
    'file-agent-prompts-archive': 'RETIRED_ARCHIVE_STEP file prompts under Desktop PROMPTS.',
  };
  const builtins = skillsMod.builtinSkills(new Set(), BUILTIN_DIR);
  const synth = Object.keys(synthBodies).map((slug) => ({ slug, name: slug, description: `Desc for ${slug}`, steps: synthBodies[slug] }));
  const portableSkills = [...synth, ...builtins];
  const readPortable = (slug) => {
    const s = synth.find((x) => x.slug === slug);
    if (s) return { slug, steps: s.steps };
    const b = builtins.find((x) => x.slug === slug);
    return b ? skillsMod.parseSkillFile(fs.readFileSync(b.path, 'utf8'), slug) : null;
  };
  const runA = (text, extra = {}) => knowledge.assembleKnowledge({ text, registry: {}, entries: {}, facts: [], skills: portableSkills, jobs: [], uncapped: true, readSkill: readPortable, ...extra });
  const trig = (r, slug) => (r.triggeredSkills ?? []).find((t) => t.slug === slug);

  // K2 (A): word forms of the declared trigger `debug` load systematic-debugging; `debugger` is a different word.
  for (const [text, by] of [['debug', 'trigger'], ['debugged', 'stem'], ['debugging this', 'trigger'], ['can you debug it', 'trigger'], ['debugs', 'stem']]) {
    const r = runA(text);
    check(`K2(A) "${text}" inlines systematic-debugging`, headerNames(r.text, 'systematic-debugging') && r.text.includes(debugProbe), JSON.stringify(r.inlinedSkillSlugs));
    check(`K5(A) "${text}" trace by=${by}`, trig(r, 'systematic-debugging')?.by === by, JSON.stringify(r.triggeredSkills));
  }
  const dbgr = runA('the debugger window');
  check('R2(A) "debugger" does not load systematic-debugging (stem debugger != debug)', !headerNames(dbgr.text, 'systematic-debugging'), JSON.stringify(dbgr.inlinedSkillSlugs));

  // K2/R3 (A): kit aliases load the kit (code-level, no stored intents needed); retired skills never ride on kit words.
  for (const [text, by, token] of [['kit', 'trigger', 'kit'], ['prompt', 'trigger', 'prompt'], ['prompting', 'stem', 'prompting'], ['prompt kit', 'trigger', 'prompt kit'], ['brief', 'trigger', 'brief']]) {
    const r = runA(text);
    for (const slug of ['canon-lane-brief', 'powershell-clipboard-copy', 'shell-quote-discipline']) {
      check(`K2(A) "${text}" inlines ${slug}`, headerNames(r.text, slug) && r.text.includes(synthBodies[slug]), JSON.stringify(r.inlinedSkillSlugs));
    }
    for (const slug of RETIRED) check(`R3(A) "${text}" does not load ${slug}`, !headerNames(r.text, slug) && !(r.requiredSkillSlugs ?? []).includes(slug), JSON.stringify({ i: r.inlinedSkillSlugs, q: r.requiredSkillSlugs }));
    check(`K5(A) "${text}" kit trace by=${by} token=${token}`, trig(r, 'canon-lane-brief')?.by === by && trig(r, 'canon-lane-brief')?.token === token, JSON.stringify(r.triggeredSkills));
    check(`R3(A) "${text}" missing kit skill stall-resilient-delegation skipped with a note`, (r.skillNotes ?? []).some((n) => n.slug === 'stall-resilient-delegation' && /missing/.test(n.note)), JSON.stringify(r.skillNotes));
  }

  // K4 (A): a prompt-intent turn that also says a skill trigger loads both; order intent first, then trigger.
  const both = runA('write a prompt for gemini to debug the parser', { intents: ctxtrigger.DEFAULT_INTENTS });
  check('K4(A) delegation_prompt fires', both.activeIntents.includes('delegation_prompt'), JSON.stringify(both.activeIntents));
  check('K4(A) kit + systematic-debugging both inlined', headerNames(both.text, 'canon-lane-brief') && headerNames(both.text, 'systematic-debugging') && both.text.includes(debugProbe), JSON.stringify(both.inlinedSkillSlugs));
  check('K4(A) intent skills come before trigger skills', both.inlinedSkillSlugs.indexOf('canon-lane-brief') > -1 && both.inlinedSkillSlugs.indexOf('canon-lane-brief') < both.inlinedSkillSlugs.indexOf('systematic-debugging'), JSON.stringify(both.inlinedSkillSlugs));
  check('K5(A) intent turn trace by=intent for kit, trigger for debug', trig(both, 'canon-lane-brief')?.by === 'intent' && trig(both, 'systematic-debugging')?.by === 'trigger' && trig(both, 'systematic-debugging')?.token === 'debug', JSON.stringify(both.triggeredSkills));
  const tight = runA('write a prompt for gemini to debug the parser', { intents: ctxtrigger.DEFAULT_INTENTS, intentSkillBudgetTokens: 60 });
  const want = ['canon-lane-brief', 'powershell-clipboard-copy', 'shell-quote-discipline', 'systematic-debugging'];
  const lost = want.filter((s) => !tight.inlinedSkillSlugs.includes(s) && !tight.requiredSkillSlugs.includes(s));
  check('K4(A) overflow beyond the budget lands in requiredSkillSlugs, none vanish', lost.length === 0 && tight.requiredSkillSlugs.includes('systematic-debugging'), JSON.stringify({ lost, i: tight.inlinedSkillSlugs, q: tight.requiredSkillSlugs }));

  // K5 (A): byte-identical bodies are inlined once, under one header naming both slugs, and the trace says so.
  const dupSkills = [...portableSkills, { slug: 'stall-resilient-delegation', name: 'stall-resilient-delegation', description: 'Desc' }];
  const dup = knowledge.assembleKnowledge({ text: 'kit', registry: {}, entries: {}, facts: [], skills: dupSkills, jobs: [], uncapped: true, readSkill: (slug) => (slug === 'stall-resilient-delegation' ? { slug, steps: synthBodies['canon-lane-brief'] } : readPortable(slug)) });
  check('K5(A) duplicate body inlined once', count(dup.text, synthBodies['canon-lane-brief']) === 1, String(count(dup.text, synthBodies['canon-lane-brief'])));
  check('K5(A) one header names both slugs', headerLines(dup.text).some((l) => l.includes('canon-lane-brief') && l.includes('stall-resilient-delegation')), JSON.stringify(headerLines(dup.text)));
  check('K5(A) duplicate recorded in trace notes', (dup.skillNotes ?? []).some((n) => n.slug === 'stall-resilient-delegation' && /canon-lane-brief/.test(n.note)), JSON.stringify(dup.skillNotes));

  // K5 (A): sidekick copies triggeredSkills and skillNotes into the recall_trace record (wiring check on the trace object).
  const sk = fs.readFileSync(path.join(sidecarDir, 'sidekick.mjs'), 'utf8');
  check('K5(A) recall_trace carries triggeredSkills', /triggeredSkills:\s*knowledge\.triggeredSkills/.test(sk));
  check('K5(A) recall_trace carries skillNotes', /skillNotes:\s*knowledge\.skillNotes/.test(sk));

  // ---------------- Part B: real stores ----------------
  if (!hasFix) {
    console.log(`SKIP part B (real stores): fixture folder absent (${FIX})`);
  } else {
    const idx = knowledge.loadKnowledgeIndex(path.join(dataDir, 'knowledge-index.json'));
    const facts = JSON.parse(fs.readFileSync(path.join(dataDir, 'memory.json'), 'utf8')).facts ?? [];
    const realSkills = skillsMod.listSkills();
    check('setup(B): 17 own + 16 built-in skills listed', realSkills.length === 33, String(realSkills.length));
    const probeOf = (slug) => {
      const s = realSkills.find((x) => x.slug === slug);
      return s ? bodyProbe(s.path) : null;
    };
    const runB = (text, skills = realSkills) => knowledge.assembleKnowledge({ text, registry: idx.subjects, entries: idx.entries, facts, skills, jobs: [], state: null, assistantNames: ['jarvis'], uncapped: true, intents: idx.intents ?? null, readSkill: skillsMod.readSkill });
    const loaded = (r, slug) => headerNames(r.text, slug) && r.text.includes(probeOf(slug));
    const standingIds = new Set(knowledge.standingMemory(facts, idx.entries).ids);
    const factBodies = (r) => r.factIds.filter((id) => !standingIds.has(id));

    // K1: Xel's exact turn.
    const k1 = runB('debugging, kit, prompt.');
    for (const slug of ['systematic-debugging', 'canon-lane-brief', 'powershell-clipboard-copy', 'shell-quote-discipline']) {
      check(`K1 inlines ${slug}`, loaded(k1, slug), JSON.stringify(k1.inlinedSkillSlugs));
    }
    if (probeOf('stall-resilient-delegation')) check('K1 inlines stall-resilient-delegation', loaded(k1, 'stall-resilient-delegation'), JSON.stringify(k1.inlinedSkillSlugs));
    else check('K1 stall-resilient-delegation (no SKILL.md in <FIX>) skipped with a trace note', (k1.skillNotes ?? []).some((n) => n.slug === 'stall-resilient-delegation' && /missing/.test(n.note)), JSON.stringify(k1.skillNotes));
    check('K1 canon policy present', k1.text.includes('Canon policy (LAW') && k1.text.includes('- agentops-v4-delegation-policy:'), JSON.stringify(k1.canonIds));
    for (const slug of ['design-brief-for-agent', 'file-agent-prompts-archive']) {
      check(`K1 ${slug} NOT inlined`, !headerNames(k1.text, slug) && !k1.text.includes(probeOf(slug)), JSON.stringify(k1.inlinedSkillSlugs));
      check(`K1/Q3 ${slug} not required by kit words`, !(k1.requiredSkillSlugs ?? []).includes(slug), JSON.stringify(k1.requiredSkillSlugs));
    }
    // K5 on the real turn: every loaded skill has a trace row with by + token.
    for (const slug of k1.inlinedSkillSlugs) {
      const t = trig(k1, slug);
      check(`K5 trace row for ${slug}`, Boolean(t && ['intent', 'trigger', 'stem', 'keyword'].includes(t.by) && t.token), JSON.stringify(t));
    }
    check('K5 systematic-debugging traced to the word "debugging"', trig(k1, 'systematic-debugging')?.token === 'debugging', JSON.stringify(trig(k1, 'systematic-debugging')));

    // K2: word forms and kit aliases on the real stores.
    for (const text of ['debug', 'debugged', 'debugging this', 'can you debug it']) {
      const r = runB(text);
      check(`K2 "${text}" loads systematic-debugging`, loaded(r, 'systematic-debugging'), JSON.stringify(r.inlinedSkillSlugs));
    }
    for (const text of ['kit', 'prompt']) {
      const r = runB(text);
      for (const slug of ['canon-lane-brief', 'powershell-clipboard-copy', 'shell-quote-discipline']) check(`K2 "${text}" loads ${slug}`, loaded(r, slug), JSON.stringify(r.inlinedSkillSlugs));
      for (const slug of ['design-brief-for-agent', 'file-agent-prompts-archive']) check(`K2 "${text}" does not inline ${slug}`, !headerNames(r.text, slug), JSON.stringify(r.inlinedSkillSlugs));
    }

    // K3: broad words stay gated for facts; a trigger word does not open the fact gate (debugging is gated for facts).
    const work = runB('work');
    check('K3 "work" alone loads no fact bodies', factBodies(work).length === 0, JSON.stringify(factBodies(work)));
    const fix = runB('fix');
    // a5e45da (Xel 2026-12-07) made "fix" a systematic-debugging trigger: that one skill may inline, nothing else, and facts still only via the breadth gate.
    check('K3/Q1 "fix" loads facts only through the breadth gate (keyword:fix); only systematic-debugging from skill triggers', fix.triangleTrace.filter((t) => t.kind === 'fact').every((t) => t.trigger === 'keyword:fix') && fix.inlinedSkillSlugs.every((s) => s === 'systematic-debugging'), JSON.stringify({ t: fix.triangleTrace, i: fix.inlinedSkillSlugs }));
    const dbg = runB('debugging');
    check('K3 "debugging" stays gated for facts', !dbg.explicitKeywords.includes('debugging') && !dbg.triangleTrace.some((t) => t.kind === 'fact' && /debugging/.test(t.trigger)), JSON.stringify({ e: dbg.explicitKeywords, t: dbg.triangleTrace.filter((t) => t.kind === 'fact') }));
    check('K3 "debugging" still loads its skill', loaded(dbg, 'systematic-debugging'), JSON.stringify(dbg.inlinedSkillSlugs));

    // K4: the prompt-intent turn (stored intents) keeps skill triggers on; overflow goes to requiredSkillSlugs.
    check('K4 prompt-intent turn fired', k1.activeIntents.includes('delegation_prompt'), JSON.stringify(k1.activeIntents));
    const k4tight = knowledge.assembleKnowledge({ text: 'debugging, kit, prompt.', registry: idx.subjects, entries: idx.entries, facts, skills: realSkills, jobs: [], state: null, uncapped: true, intents: idx.intents ?? null, readSkill: skillsMod.readSkill, intentSkillBudgetTokens: 900 });
    const wantB = ['canon-lane-brief', 'powershell-clipboard-copy', 'shell-quote-discipline', 'systematic-debugging'];
    const lostB = wantB.filter((s) => !k4tight.inlinedSkillSlugs.includes(s) && !k4tight.requiredSkillSlugs.includes(s));
    check('K4 overflow beyond budget in requiredSkillSlugs, none vanish', lostB.length === 0 && k4tight.requiredSkillSlugs.length > 0, JSON.stringify({ lostB, i: k4tight.inlinedSkillSlugs, q: k4tight.requiredSkillSlugs }));

    // K5 on a real-store copy: stall-resilient-delegation filled with canon-lane-brief's content (fact f5118f6 case).
    const dupDir = path.join(skillsDir, 'stall-resilient-delegation');
    fs.mkdirSync(dupDir, { recursive: true });
    fs.copyFileSync(path.join(skillsDir, 'canon-lane-brief', 'SKILL.md'), path.join(dupDir, 'SKILL.md'));
    const dupReal = runB('debugging, kit, prompt.', skillsMod.listSkills());
    const clbProbe = bodyProbe(path.join(skillsDir, 'canon-lane-brief', 'SKILL.md'));
    check('K5 real copy: duplicate body inlined once', count(dupReal.text, clbProbe) === 1, String(count(dupReal.text, clbProbe)));
    check('K5 real copy: header names both slugs', headerLines(dupReal.text).some((l) => l.includes('canon-lane-brief') && l.includes('stall-resilient-delegation')), JSON.stringify(headerLines(dupReal.text)));
    check('K5 real copy: duplicate in trace notes', (dupReal.skillNotes ?? []).some((n) => n.slug === 'stall-resilient-delegation'), JSON.stringify(dupReal.skillNotes));
  }
} catch (err) {
  failures.push(`threw: ${err?.stack ?? err}`);
} finally {
  try { fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 5 }); } catch {}
}

if (failures.length) {
  console.error(`kw-trigger-t8: ${failures.length}/${checks} checks FAILED`);
  for (const f of failures) console.error(`  FAIL ${f}`);
  process.exitCode = 1;
} else {
  console.log(`kw-trigger-t8 tests: passed (${checks} checks${hasFix ? '' : ', part B skipped'})`);
}
