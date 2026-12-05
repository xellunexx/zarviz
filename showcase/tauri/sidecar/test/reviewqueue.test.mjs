// Review queue: every skill/fact candidate waits for the operator instead of entering trusted memory.
// Runs against a throwaway HOME. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-reviewqueue-test-'));
process.env.HOME = TMP; process.env.USERPROFILE = TMP; delete process.env.JARVIS_DATA_DIR;
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));

const Q = await import('../reviewqueue.mjs');
const K = await import('../skills.mjs');
const S = await import('../store.mjs');

const logs = [];
const log = (kind, data) => logs.push({ kind, data });
const queue = Q.createReviewQueue({ log });

// Source gate: typed requests may produce candidates; voice without an explicit memory/review ask may not.
assert.equal(Q.mayQueueSource({ byVoice: false, text: 'please export these frames' }), true, 'typed item is queueable');
assert.equal(Q.mayQueueSource({ byVoice: true, text: 'please export these frames' }), false, 'voice without an ask is not queued');
assert.equal(Q.mayQueueSource({ byVoice: true, text: 'queue this export flow' }), true, 'voice queue ask is written');
assert.equal(Q.mayQueueSource({ byVoice: true, text: 'remember this' }), true, 'voice remember ask is written');
assert.equal(Q.mayQueueSource({ byVoice: true, text: 'save this as a skill' }), true, 'voice save-as-skill ask is written');
assert.equal(Q.mayQueueSource({ byVoice: true, text: 'save that as a fact' }), true, 'voice save-as-fact ask is written');
assert.equal(Q.mayQueueSource({ byVoice: true, text: 'make this a rule' }), true, 'voice rule ask is written');

// Loose uses of the same words are not memory consent: the ask must be one of the explicit memory phrases.
for (const text of [
  'save the document',
  'save the file',
  'remember the milk',
  'remember to buy milk',
  "what's in the print queue",
  'queue the print job',
  'remembered password',
  'save this skill',
]) assert.equal(Q.mayQueueSource({ byVoice: true, text }), false, `not an explicit memory ask: ${text}`);

// Whole-turn check: an explicit ask anywhere in the spoken turn permits candidates from that turn.
assert.equal(Q.mayQueueSource({ byVoice: true, text: 'first export these frames, and remember this' }), true, 'explicit ask may be later in the same spoken turn');

// Memory-pass input is filtered by turn provenance: unknown provenance is unsafe, voice without an ask is unsafe,
// typed turns and explicitly asked voice turns may be read. The rest of a blocked turn goes with its user message.
assert.equal(typeof Q.filterReviewableTurns, 'function', 'reviewqueue exposes the memory-turn filter');
const provenance = new Map([
  ['typed turn', { byVoice: false }],
  ['voice without ask', { byVoice: true }],
  ['voice with ask: remember this', { byVoice: true }],
]);
const filtered = Q.filterReviewableTurns([
  { role: 'user', content: 'typed turn' },
  { role: 'assistant', content: [{ type: 'text', text: 'typed answer' }] },
  { role: 'user', content: 'voice without ask' },
  { role: 'assistant', content: [{ type: 'text', text: 'voice answer' }] },
  { role: 'user', content: 'voice with ask: remember this' },
  { role: 'assistant', content: [{ type: 'text', text: 'asked answer' }] },
], (m) => provenance.get(m.content));
assert.deepEqual(filtered.filter((m) => m.role === 'user').map((m) => m.content), ['typed turn', 'voice with ask: remember this'], 'only typed or explicitly asked voice user turns remain');
assert.equal(filtered.some((m) => m.content?.[0]?.text === 'voice answer'), false, 'assistant output from blocked voice turn is filtered too');
assert.equal(filtered.some((m) => m.content?.[0]?.text === 'typed answer'), true, 'assistant output from typed turn remains');
assert.deepEqual(Q.filterReviewableTurns([{ role: 'user', content: 'old typed turn' }], () => null), [], 'unknown provenance is treated as unsafe');

// An overwrite candidate is not a duplicate merely because the skill already exists: rewriting a skill also waits for review.
const direct = await K.saveSkill({ name: 'Direct export flow', description: 'When explicitly asked to save export steps.', steps: '1. Select the frames.\n2. Export them.' });
assert.equal(K.readSkill(direct.slug)?.name, 'Direct export flow');
const overwrite = await queue.queue('skill', { name: 'Direct export flow', description: 'When explicitly asked to save export steps.', steps: '1. Select the frames.\n2. Export them at 2x.', keywords: ['export'], paths: ['C:/export-flow'], project: 'export-flow', howToSummary: 'Export selected frames.', context: 'Export workflow review.' }, { turn: 'turn-overwrite', why: 'explicit', source: 'typed' });
assert.equal(overwrite.status, 'queued', 'same-name skill rewrite is queued, not dropped as a duplicate');
assert.match(K.readSkill(direct.slug).steps, /Export them\./, 'queued rewrite does not touch trusted skill yet');
assert.doesNotMatch(K.readSkill(direct.slug).steps, /at 2x/, 'queued rewrite does not touch trusted skill yet');
const overwriteYes = await queue.confirm(overwrite.item.id);
assert.equal(overwriteYes.ok, true);
assert.match(K.readSkill(direct.slug).steps, /at 2x/, 'confirmed rewrite replaces the trusted skill');

// A typed automatic skill candidate lands in the pending queue, not in Skills.
const candidate = {
  name: 'Export design frames', description: 'When exporting design frames as images.', steps: '1. Select the frames.\n2. Open export.\n3. Pick the scale and export.', keywords: ['export'], paths: ['C:/export-flow'], project: 'export-flow', howToSummary: 'Export selected design frames.', context: 'Design export workflow.',
};
const q1 = await queue.queue('skill', candidate, { turn: 'turn-1', why: 'quiet', source: 'typed' });
assert.equal(q1.status, 'queued');
assert.equal(K.readSkill('export-design-frames'), null, 'queued skill is not trusted yet');
assert.equal(queue.list().length, 1);
assert.equal(queue.list()[0].source, 'typed');
assert.equal(queue.list()[0].turn, 'turn-1');
assert.ok(fs.existsSync(path.join(S.DIR, 'pending', 'skills', `${q1.item.id}.json`)), 'candidate persisted');

// Near-duplicates of existing skills are dropped and logged.
const dupe = await queue.queue('skill', { ...candidate, name: 'Export design frame', steps: candidate.steps }, { turn: 'turn-2', why: 'quiet', source: 'typed' });
assert.equal(dupe.status, 'duplicate');
assert.equal(queue.list().length, 1, 'duplicate is not queued');
assert.ok(logs.some((x) => x.kind === 'review_duplicate'), 'duplicate noted in the injected test log');

// Confirm moves the skill into Skills and removes its pending file.
const yes = await queue.confirm(q1.item.id);
assert.equal(yes.ok, true);
assert.equal(K.readSkill('export-design-frames')?.description, candidate.description);
assert.equal(queue.list().length, 0);
assert.ok(!fs.existsSync(path.join(S.DIR, 'pending', 'skills', `${q1.item.id}.json`)), 'confirmed file removed');

// A fact candidate queues separately; Confirm as rule pins it for every turn.
const f1 = await queue.queue('fact', { text: 'Xel prefers written review before memory is saved.', keywords: ['jarvis'], memoryType: 'rule', context: 'Memory review preference.' }, { turn: 'turn-3', why: 'memory', source: 'typed' });
assert.equal(f1.status, 'queued');
assert.equal(S.listFacts().length, 0, 'queued fact is not trusted yet');
const ruled = await queue.confirm(f1.item.id, { rule: true });
assert.equal(ruled.ok, true);
assert.equal(S.listFacts()[0]?.rule, true, 'Rule button pins the fact');
assert.deepEqual(S.pickFacts('unrelated words', 1).map((f) => f.id), [S.listFacts()[0].id], 'pinned rule is sent even when irrelevant and over the normal limit');

// The rule budget is visible and never silently drops rules; Unpin returns one to ordinary memory.
for (let i = 0; i < S.RULE_CAP; i++) await S.addFact(`Rule budget probe ${i}.`, { rule: true });
const st = S.ruleStatus();
assert.equal(st.over, true, 'rule cap warns when exceeded');
assert.equal(st.count, S.RULE_CAP + 1);
assert.equal(S.pickFacts('nothing', 0).length, S.RULE_CAP + 1, 'rules are never dropped silently');
const firstRule = S.listRules()[0];
await S.unpinRule(firstRule.id);
assert.equal(S.listFacts().find((f) => f.id === firstRule.id).rule, undefined, 'unpinned rule becomes an ordinary fact');
await S.pinRule(firstRule.id);
assert.equal(S.listFacts().find((f) => f.id === firstRule.id).rule, true, 'pinning restores the rule');
for (let i = 0; i < 130; i++) await S.addFact(`Ordinary memory pressure probe ${i}.`);
assert.equal(S.listFacts().some((f) => f.id === firstRule.id && f.rule === true), true, 'the fact cap never evicts a pinned rule');

// Deny deletes a pending item for good and logs the name/time.
const f2 = await queue.queue('fact', { text: 'Xel likes concise status lines.', keywords: ['jarvis'], memoryType: 'preference', context: 'Status style preference.' }, { turn: 'turn-4', why: 'memory', source: 'typed' });
assert.equal(f2.status, 'queued');
const no = await queue.deny(f2.item.id);
assert.equal(no.ok, true);
assert.equal(queue.list().length, 0);
assert.equal(S.listFacts().some((f) => f.text.includes('concise status')), false, 'denied fact never enters memory');
assert.ok(logs.some((x) => x.kind === 'review_denied' && x.data.name.includes('concise status')), 'deny logged with name');

// Learn Skills off means callers can suppress automatic candidates at the same gate.
assert.equal(Q.mayQueueSource({ byVoice: false, text: 'anything', on: false }), false, 'switch off: no candidates');

// The real app uses the module singleton without an injected logger. Its queue/deny/duplicate audit lines still reach
// ~/Jarvis/Data/logs/YYYY-MM-DD.log, so denials and duplicates are visible after the fact.
const auditProbe = await Q.reviewQueue.queue('fact', { text: 'audit probe survives the real app logger', keywords: ['jarvis'], memoryType: 'history', context: 'Audit logging probe.' }, { turn: 'turn-audit', why: 'memory', source: 'typed' });
assert.equal(auditProbe.status, 'queued');
await Q.reviewQueue.deny(auditProbe.item.id);
const auditDupe = await Q.reviewQueue.queue('fact', { text: 'Xel prefers written review before memory is saved.', keywords: ['jarvis'], memoryType: 'rule', context: 'Memory review preference.' }, { turn: 'turn-audit-dupe', why: 'memory', source: 'typed' });
assert.equal(auditDupe.status, 'duplicate');
const day = new Date().toLocaleDateString('en-CA');
const logFile = path.join(S.DIR, 'logs', `${day}.log`);
let auditText = '';
for (let i = 0; i < 30 && !auditText.includes('review_denied'); i++) {
  await new Promise((r) => setTimeout(r, 25));
  if (fs.existsSync(logFile)) auditText = fs.readFileSync(logFile, 'utf8');
}
assert.ok(auditText.includes('review_queued'), 'real queue write is logged');
assert.ok(auditText.includes('review_denied'), 'real deny is logged');
assert.ok(auditText.includes('review_duplicate'), 'real duplicate is logged');
assert.ok(auditText.includes('audit probe survives the real app logger'), 'real audit line includes the item name');

console.log('review queue tests: passed');
