// remember_fact and save_skill: even explicit asks now wait in the review queue, and their tool results say so.
// Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-remember-test-'));
process.env.JARVIS_DATA_DIR = TMP;
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const HERE = path.dirname(fileURLToPath(import.meta.url));

const { createTools } = await import('../tools.mjs');
const { flushWrites, listFacts } = await import('../store.mjs');
const { SCREEN_TOOLS } = await import('../agents.mjs');
const { LITE_TOOLS } = await import('../lite.mjs');
const { reviewQueue } = await import('../reviewqueue.mjs');
const { readSkill } = await import('../skills.mjs');

const told = [];
const noop = async () => {};
const { tools } = createTools({ allowActions: () => false, ui: () => {}, ask: async () => false, openUrl: noop, onCommitments: noop, onFacts: (f) => told.push(...f), showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Ken', skills: {} });
const factMeta = { keywords: ['family'], memoryType: 'history', context: 'Family details Ken asked Jarvis to remember.' };
const skillMeta = { keywords: ['export'], paths: ['C:/design-export'], project: 'design export', howToSummary: 'Export selected frames as images.', context: 'Reusable design export workflow.' };
const remember = tools.find((t) => t.name === 'remember_fact'), forget = tools.find((t) => t.name === 'forget_fact'), saveSkillTool = tools.find((t) => t.name === 'save_skill');
assert.ok(remember, 'the chat has remember_fact');
assert.match(remember.description, /when they ask you to remember something/, 'it says when to use it');
assert.match(remember.description, /Not for reminders or to-dos \(remember_commitment\), how to do something \(save_skill\)/, 'and what goes elsewhere');

// Explicitly asked facts are queued, never written straight into trusted memory.
const a = await remember.execute({ ...factMeta, text: '  Ken\'s sister is called   Mila ' });
assert.match(a, /queued for Ken's confirmation/i, 'the tool says honestly that nothing is saved yet');
assert.doesNotMatch(a, /^Saved /, 'the tool never claims a queued fact is saved');
assert.equal(listFacts().length, 0, 'explicit fact is not in memory before review');
assert.equal(reviewQueue.list().length, 1, 'explicit fact is waiting in review');
assert.equal(reviewQueue.list()[0].kind, 'fact');
assert.equal(reviewQueue.list()[0].text, "Ken's sister is called Mila");
assert.equal(told.length, 0, 'Sidekick is not told a fact landed before confirmation');

// Confirming the review item is the only path into facts; a replacement keeps its replaces link through the queue.
const firstPending = reviewQueue.list()[0];
const yes = await reviewQueue.confirm(firstPending.id);
assert.equal(yes.ok, true);
assert.deepEqual(listFacts().map((f) => f.text), ["Ken's sister is called Mila"], 'confirmed fact lands in memory');
const id = listFacts()[0].id;
const b = await remember.execute({ ...factMeta, text: 'Ken\'s sister is called Mila and lives in Varna', replaces: id });
assert.match(b, /queued for Ken's confirmation/i);
assert.equal(listFacts()[0].text, "Ken's sister is called Mila", 'queued replacement does not alter the old fact yet');
const replacement = reviewQueue.list().find((x) => x.kind === 'fact');
assert.equal(replacement.replaces, id, 'replacement survives queueing');
assert.equal((await reviewQueue.confirm(replacement.id)).ok, true);
assert.deepEqual(listFacts().map((f) => f.text), ["Ken's sister is called Mila and lives in Varna"], 'confirmed replacement replaces the old fact');

await remember.execute({ ...factMeta, text: 'Ken\'s sister is called Mila and lives in Varna.' });
assert.equal(reviewQueue.list().length, 0, 'a near-duplicate of trusted memory is not queued again');
assert.equal(listFacts().length, 1, 'a near-duplicate does not pile up');

await assert.rejects(remember.execute({ ...factMeta, text: 'Ken\'s password is hunter2' }), /never a password, key, code, card or account number/, 'secrets are never queued');
await assert.rejects(remember.execute({ ...factMeta, text: 'ok' }), /3 to 240 characters/);
assert.equal(listFacts().length, 1, 'nothing queued from a refused one');
assert.match(await forget.execute({ id: listFacts()[0].id }), /^Forgot: /);

// Explicitly asked skills, including rewrites, are queued too; only confirmation writes Skills/.
assert.ok(saveSkillTool, 'the chat has save_skill');
const sk1 = await saveSkillTool.execute({ ...skillMeta, name: 'Export design frames', description: 'When exporting design frames as images.', steps: '1. Select the frames.\n2. Export them.' });
assert.match(sk1, /queued for Ken's confirmation/i, 'save_skill honestly says queued');
assert.doesNotMatch(sk1, /^(Learned|Updated) the skill/, 'save_skill never claims it landed');
assert.equal(readSkill('export-design-frames'), null, 'explicit skill is not trusted before review');
const sp1 = reviewQueue.list().find((x) => x.kind === 'skill');
assert.equal(sp1.name, 'Export design frames');
assert.equal((await reviewQueue.confirm(sp1.id)).ok, true);
assert.equal(readSkill('export-design-frames')?.description, 'When exporting design frames as images.', 'confirmed skill lands');

const sk2 = await saveSkillTool.execute({ ...skillMeta, name: 'Export design frames', description: 'When exporting design frames as images.', steps: '1. Select the frames.\n2. Export them at 2x.' });
assert.match(sk2, /queued for Ken's confirmation/i, 'a rewrite is queued too');
assert.match(readSkill('export-design-frames').steps, /Export them\./, 'queued rewrite does not overwrite trusted skill');
assert.doesNotMatch(readSkill('export-design-frames').steps, /at 2x/, 'queued rewrite does not overwrite trusted skill');
const sp2 = reviewQueue.list().find((x) => x.kind === 'skill');
assert.equal((await reviewQueue.confirm(sp2.id)).ok, true);
assert.match(readSkill('export-design-frames').steps, /at 2x/, 'confirmed rewrite replaces the skill');

// It's the chat's own (not a background agent's), and in Lite mode too.
assert.ok(SCREEN_TOOLS.includes('remember_fact') && LITE_TOOLS.has('remember_fact'));

// The prompt tells the model memory writes wait for review, and never tells it to save unasked facts itself.
const src = fs.readFileSync(path.join(HERE, '..', 'sidekick.mjs'), 'utf8');
assert.doesNotMatch(src, /save it with remember_fact in that same turn, one call per fact \(it isn't saved until you do\)/, 'the old same-turn direct-save rule is gone');
assert.doesNotMatch(src, /or when a skill you used had a step that was wrong or missing \(save it again under the same name, corrected\)/, 'the self-correction rewrite clause is gone');
assert.match(src, /only when explicitly asked/i, 'facts are saved only on explicit asks');
assert.match(src, /queued for .*confirmation/i, 'the prompt says memory writes wait for confirmation');

// Voice provenance is per turn, and memory extraction is filtered before the fact/skill readers see it.
assert.match(src, /filterReviewableTurns/, 'memory input passes through the reviewable-turn filter');
assert.doesNotMatch(src, /lastWrittenSource/, 'no single latest-request provenance leaks across turns');
assert.match(src, /onEnd:\s*\(messages, why\)[\s\S]{0,180}voice/i, 'Live-call memory is marked as voice');

// D3 split (Q1=A / C3): fact learning reads only resolveCaptureSwitches(config).learnFacts, independent of learnSkills.
assert.match(src, /async function learnFacts[\s\S]{0,220}const factOn = resolveCaptureSwitches\(config\)\.learnFacts;/, 'fact candidates honor resolveCaptureSwitches(config).learnFacts');
assert.doesNotMatch(src, /learnFacts\(out\.facts, \{[\s\S]{0,220}learnSkills/, 'fact learning never reads config.learnSkills');

// Quiet review-count notices must not steal focus by opening the panel.
const offer = src.slice(src.indexOf('function offerReviewQueue'), src.indexOf('function dropLearn'));
assert.doesNotMatch(offer, /openPanel\(/, 'review notice never auto-opens the panel');

// The project map documents the Learn Skills path, but its summary is not repeated in every prompt.
const mapSrc = fs.readFileSync(path.join(HERE, '..', 'projectmap.mjs'), 'utf8');
assert.match(mapSrc, /Learn Skills/i, 'project map documents the Learn Skills flow');
const localStart = src.indexOf('const localContextBlock');
const localEnd = src.indexOf('// The second brain', localStart);
const localContext = src.slice(localStart, localEnd);
assert.doesNotMatch(localContext, /\+ \[pm, cap\]|lines\.join/, 'project-map details are not in every-turn prompts');

await flushWrites();
console.log('remember_fact tests passed');
