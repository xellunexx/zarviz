// KMR turn-2 end-to-end contract: keyword triangle, rejection of incomplete entries, no memory caps, no stale lane alert.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';

const BASE = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-kmr-e2e-'));
process.env.JARVIS_DATA_DIR = BASE;
process.on('exit', () => fs.rmSync(BASE, { recursive: true, force: true }));
const ROOT = path.join(BASE, 'Jarvis'), DATA = path.join(ROOT, 'Data'), SKILLS = path.join(ROOT, 'Skills');
fs.mkdirSync(DATA, { recursive: true });
fs.mkdirSync(path.join(SKILLS, 'youtube-download'), { recursive: true });

const facts = [];
for (let i = 0; i < 160; i++) facts.push({ id: `f${i}`, text: i < 45 ? `Ochak uses YouTube channel workflow ${i} with full multi-channel upload checklist, thumbnail review, private staging, caption verification, scheduling notes, and release metadata archive ${'x'.repeat(80)}` : `Ordinary memory ${i}`, createdAt: i, updatedAt: i });
fs.writeFileSync(path.join(DATA, 'memory.json'), JSON.stringify({ version: 1, commitments: [], facts }));
const jobs = [];
for (let i = 0; i < 45; i++) jobs.push({ id: `j${i}`, title: i < 3 ? `YouTube routine ${i}` : `Routine ${i}`, brief: 'Check the YouTube channel workflow.', type: 'researcher', due: Date.now() + 86400000, repeat: 'daily' });
fs.writeFileSync(path.join(DATA, 'jobs.json'), JSON.stringify({ version: 1, jobs }));
fs.writeFileSync(path.join(SKILLS, 'youtube-download', 'SKILL.md'), '---\nname: "YouTube download"\ndescription: "When downloading or checking YouTube videos."\n---\n\n1. Open the video.\n2. Use the approved download flow.\n');

const store = await import('../store.mjs');
const jobsMod = await import('../jobs.mjs');
const skills = await import('../skills.mjs');
const K = await import('../knowledge.mjs');
assert.equal(store.listFacts().length, 160, 'more than 150 memories remain available');
assert.equal(jobsMod.listJobs().length, 45, 'more than 30 jobs remain available');

const entries = {};
for (const f of facts.slice(0, 45)) entries[`fact:${f.id}`] = { kind: 'fact', id: f.id, keywords: ['youtube'], memoryType: 'history', context: 'YouTube channel workflow history.' };
entries['skill:youtube-download'] = { kind: 'skill', id: 'youtube-download', keywords: ['youtube'], paths: [path.join(SKILLS, 'youtube-download')], project: 'youtube', howToSummary: 'Download or check a YouTube video.', context: 'YouTube video workflow.' };
for (const j of jobs.slice(0, 3)) entries[`job:${j.id}`] = { kind: 'job', id: j.id, keywords: ['youtube'], why: 'Keep the YouTube channel current.', when: 'daily', frequency: 'daily', service: 'researcher', accounts: ['YouTube'], access: 'background agent brief', context: 'YouTube channel routine.' };
// Q3: add filler distractor subjects so 'youtube' (49 entries) sits under the unconditional 5% explicit-keyword ceiling.
for (let i = 0; i < 950; i++) entries[`fact:kmrfill${i}`] = { kind: 'fact', id: `kmrfill${i}`, keywords: [`kmrfill${i}`], memoryType: 'history', context: `Filler ${i}.` };
const assembled = K.assembleKnowledge({ text: 'youtube', registry: { youtube: { aliases: ['youtube'] } }, entries, facts: store.listFacts(), skills: skills.listSkills(), jobs: jobsMod.listJobs() });
assert.equal(assembled.active.includes('youtube'), true, 'typed keyword activates youtube');
const memoryCardRows = assembled.text.split('Memories (keyword-linked; full fact ids are above or in memory):')[1]?.split(/\n(?:Skill cards|Routine cards|Skills catalog)/)[0] ?? '';
const memoryCardCount = (memoryCardRows.match(/^- f\d+:/gm) ?? []).length;
assert.equal(memoryCardCount > 0, true, 'keyword layer appends memory cards missing from the base layer');
assert.equal(memoryCardCount <= K.KEYWORD_CARD_CAP, true, `keyword-appended memory cards stay capped, got ${memoryCardCount}`);
const capProbe = K.assembleKnowledge({ text: 'youtube', registry: { youtube: { aliases: ['youtube'] } }, entries, facts: store.listFacts(), skills: skills.listSkills(), jobs: jobsMod.listJobs(), baseFacts: [] });
const capRows = (capProbe.text.split('Memories (keyword-linked; full fact ids are above or in memory):')[1]?.split(/\n(?:Skill cards|Routine cards|Skills catalog)/)[0] ?? '').match(/^- f\d+:/gm) ?? [];
assert.equal(capRows.length <= K.KEYWORD_CARD_CAP, true, `keyword memory cards stay capped even when none are in the base layer, got ${capRows.length}`);
assert.match(assembled.text, /Skill cards[\s\S]*youtube-download[\s\S]*paths:/, 'youtube skill card is injected lazily');
assert.equal((assembled.text.match(/- j\d+: why:/g) ?? []).length <= K.KEYWORD_CARD_CAP, true, 'keyword routine cards stay capped');
for (const j of jobs.slice(0, 3)) assert.ok(assembled.text.includes(j.id), `routine ${j.id} remains reachable through its card or the always-present catalog`);
assert.match(assembled.text, /Skill cards \(full bodies stay lazy through use_skill\)/, 'skill bodies stay behind use_skill');
assert.throws(() => K.validateEntry('fact', { text: 'No keyword', context: 'Missing keyword.', memoryType: 'history' }), /keyword/, 'an entry without keyword is rejected');

// Migration: reads only the copied fixture tree and writes outside it.
const OUT = path.join(BASE, 'migration-output');
const raw = execFileSync(process.execPath, [path.resolve('migrate-knowledge.mjs'), '--data', DATA, '--skills', SKILLS, '--out', OUT], { encoding: 'utf8' });
const mig = JSON.parse(raw);
assert.ok(mig.entries >= 206, 'migration covers all fixture facts, skills and jobs');
assert.ok(fs.existsSync(path.join(OUT, 'knowledge-index.json')), 'migration writes the triangle index to the output lane');
assert.ok(!fs.existsSync(path.join(DATA, 'knowledge-index.json')), 'migration never writes into the input Data copy');


const migIndex = JSON.parse(fs.readFileSync(path.join(OUT, 'knowledge-index.json'), 'utf8'));
const allKeywords = Object.values(migIndex.entries).flatMap((e) => e.keywords ?? []);
assert.ok(allKeywords.includes('youtube'), 'migration emits the curated youtube subject');
assert.ok(!allKeywords.includes('wants') && !allKeywords.includes('expects') && !allKeywords.includes('nothing') && !allKeywords.includes('anything'), 'migration does not emit junk filler keywords');
assert.ok(Object.keys(migIndex.subjects).length < 100, 'migration subjects stay curated instead of one subject per long word');

// Stale lane illness: no stale classification/notification path remains in the watcher source.
const monitor = fs.readFileSync(new URL('../agentmonitor.mjs', import.meta.url), 'utf8');
assert.doesNotMatch(monitor, /no output for|stale/i, 'no stale/no-output alert path remains');
console.log('KMR end-to-end tests passed');
