// O9 (T5-4): Skill trigger matcher precision tests.
// Clause match requires >= 2 shared distinctive tokens (df <= 10% over skill+fact docs) AND coverage >= 0.5,
// or a declared multi-word `triggers:` phrase contained in the turn; single-token and cross-clause paths removed.
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const modUrl = (name) => pathToFileURL(path.join(sidecarDir, name)).href;

const skillsMod = await import(modUrl('skills.mjs'));

const builtins = skillsMod.builtinSkills(new Set(), path.join(sidecarDir, 'skills-builtin'));
assert.ok(builtins.length >= 16, `T5-4 setup: expected >=16 built-in skills, got ${builtins.length}`);

// Real R1-R7 turns must match 0 skill bodies
const R_TURNS = [
  ['R1', 'I need the history of all your prompts for today.'],
  ['R2', 'Fix fix all cnome keep issues shows books manglings everything that you just mentioned'],
  ['R3', "Why is is the design sound? Is it gonna work now? Already? 48 hours later, for fuck's sake, I'm I'm mad at you. I'm I'm full bunker's crazy at you."],
  ['R4', "Not asking if the fixes are in, I'm asking you if the design is going to do the job."],
  ['R5', "Why are you issuing job to fix the design if you haven't measured if it's gonna do the job? What is the point of what you're doing right now?"],
  ['R6', "(System, not ochak: these commitments are due now. Nudge ochak about them in one or two sentences, in character.) - c82ab53: Watchdog 10 (till 14:51): close every card and box I open on Xel's screen once he's seen it, so nothing blocks his mouse."],
  ['R7', 'Fixing your memory in the future.'],
];

for (const [id, text] of R_TURNS) {
  const hits = skillsMod.matchSkillTriggers(text, builtins);
  assert.equal(hits.length, 0, `T5-4: ${id} must match 0 skills (got ${JSON.stringify(hits)})`);
}

// Tonight's false-firing live turns must match 0 skill bodies
for (const [id, text] of [
  ['L1-1', 'Make me a prompt for uh whatever and tell me what uh what skills and memories and hooks are trigger driver.'],
  ['L1-5', "I don't understand Jiminy's questions. Can you translate it to an idiot for me, please?"],
]) {
  const hits = skillsMod.matchSkillTriggers(text, builtins);
  assert.equal(hits.length, 0, `T5-4: ${id} must match 0 skills (got ${JSON.stringify(hits)})`);
}

// Positive precision rows
const debugHits = skillsMod.matchSkillTriggers('the test is failing, fix it', builtins);
assert.ok(debugHits.some((h) => h.slug === 'systematic-debugging'), `T5-4: "the test is failing, fix it" must match systematic-debugging (got ${JSON.stringify(debugHits)})`);

const worktreeHits = skillsMod.matchSkillTriggers('set up an isolated git worktree for this feature', builtins);
assert.ok(worktreeHits.some((h) => h.slug === 'using-git-worktrees'), `T5-4: worktree turn must match using-git-worktrees (got ${JSON.stringify(worktreeHits)})`);

// Non-English (Cyrillic) unrelated turn -> 0 skills matched
const cyrHits = skillsMod.matchSkillTriggers('Не питам дали поправките са вътре, питам дали дизайнът ще свърши работа.', builtins);
assert.equal(cyrHits.length, 0, `T5-4: Cyrillic unrelated turn must match 0 skills (got ${JSON.stringify(cyrHits)})`);

// Coverage === 1 single-token clause must NOT fire (kills coverage===1 mutant directly even with 1-word clause)
const singleWordSkill = {
  slug: 'single-word-trap',
  description: 'Use when fixes, verification, or completion',
};
const r4TrapHits = skillsMod.matchSkillTriggers(
  "Not asking if the fixes are in, I'm asking you if the design is going to do the job.",
  [...builtins, singleWordSkill],
);
assert.equal(r4TrapHits.length, 0, `T5-4: single-token coverage=1 clause ("fixes") must NOT fire on R4 (got ${JSON.stringify(r4TrapHits)})`);

// Declared multi-word triggers: phrase still fires in any script
const declaredBg = {
  slug: 'bg-declared',
  description: 'Автоматична проверка',
  triggers: ['грешка в теста'],
};
const bgHits = skillsMod.matchSkillTriggers('имам грешка в теста сега', [...builtins, declaredBg]);
assert.equal(bgHits[0]?.slug, 'bg-declared', 'T5-4: declared multi-word trigger phrase matches in any script');

console.log('T5-4 pass: R1-R7 -> 0 bodies, L1-1/5 -> 0 bodies, systematic-debugging & using-git-worktrees HIT, Cyrillic -> 0, single-token cov=1 blocked');
