// Review queue: automatic skill/fact candidates wait for the operator instead of entering trusted memory.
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

// Source gate: typed requests may produce candidates; voice without a written ask may not;
// voice with an explicit queue/save/remember ask may.
assert.equal(Q.mayQueueSource({ byVoice: false, text: 'please export these frames' }), true, 'typed item is queueable');
assert.equal(Q.mayQueueSource({ byVoice: true, text: 'please export these frames' }), false, 'voice without an ask is not queued');
assert.equal(Q.mayQueueSource({ byVoice: true, text: 'queue this export flow' }), true, 'voice with an ask is queued');
assert.equal(Q.mayQueueSource({ byVoice: true, text: 'save this as a skill' }), true, 'voice save ask is written');

// An explicit save still goes straight into Skills and creates no pending item.
const direct = await K.saveSkill({ name: 'Direct export flow', description: 'When explicitly asked to save export steps.', steps: '1. Select the frames.\n2. Export them.' });
assert.equal(K.readSkill(direct.slug)?.name, 'Direct export flow');
assert.equal(queue.list().length, 0, 'explicit save goes direct, not through review');

// A typed automatic skill candidate lands in the pending queue, not in Skills.
const candidate = {
  name: 'Export design frames', description: 'When exporting design frames as images.', steps: '1. Select the frames.\n2. Open export.\n3. Pick the scale and export.',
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
assert.ok(logs.some((x) => x.kind === 'review_duplicate'), 'duplicate noted in the log');

// Confirm moves the skill into Skills and removes its pending file.
const yes = await queue.confirm(q1.item.id);
assert.equal(yes.ok, true);
assert.equal(K.readSkill('export-design-frames')?.description, candidate.description);
assert.equal(queue.list().length, 0);
assert.ok(!fs.existsSync(path.join(S.DIR, 'pending', 'skills', `${q1.item.id}.json`)), 'confirmed file removed');

// A fact candidate queues separately; Confirm as rule pins it for every turn.
const f1 = await queue.queue('fact', { text: 'Xel prefers written review before memory is saved.' }, { turn: 'turn-3', why: 'memory', source: 'typed' });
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
const f2 = await queue.queue('fact', { text: 'Xel likes concise status lines.' }, { turn: 'turn-4', why: 'memory', source: 'typed' });
assert.equal(f2.status, 'queued');
const no = await queue.deny(f2.item.id);
assert.equal(no.ok, true);
assert.equal(queue.list().length, 0);
assert.equal(S.listFacts().some((f) => f.text.includes('concise status')), false, 'denied fact never enters memory');
assert.ok(logs.some((x) => x.kind === 'review_denied' && x.data.name.includes('concise status')), 'deny logged with name');

// Learn Skills off means callers can suppress all candidates at the same gate.
assert.equal(Q.mayQueueSource({ byVoice: false, text: 'anything', on: false }), false, 'switch off: no candidates');

console.log('review queue tests: passed');
