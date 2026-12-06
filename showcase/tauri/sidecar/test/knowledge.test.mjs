// Keyword Memory Routines: subject-indexed memory/skill/routine loading without silent caps.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-kmr-test-'));
process.env.HOME = TMP; process.env.USERPROFILE = TMP; delete process.env.JARVIS_DATA_DIR;
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));

const K = await import('../knowledge.mjs');
const S = await import('../store.mjs');
const SK = await import('../skills.mjs');
const J = await import('../jobs.mjs');
const Q = await import('../reviewqueue.mjs');

const registry = {
  youtube: { label: 'YouTube', aliases: ['youtube', 'you tube', 'yt', 'price tag'] },
  erp: { label: 'ERP', aliases: ['erp'] },
  docautomate: { label: 'DocAutomate', aliases: ['docautomate', 'doc automate'] },
};
assert.equal(K.normalizeKeywordText('  You   Tube!!! '), 'you tube');
assert.deepEqual(K.detectKeywords('check today\'s Price Tag youtube upload', registry), ['youtube']);
assert.deepEqual(K.detectKeywords('you tube studio', registry, { voice: true }), ['youtube']);
assert.deepEqual(K.detectKeywords('doc automate please', registry), ['docautomate']);
assert.deepEqual(K.detectKeywords('the erp system', registry), ['erp']);
assert.deepEqual(K.detectKeywords('serpentine words', registry), [], 'word-boundary match: erp inside another word is not a hit');

const now = 1_800_000_000_000;
let active = K.activateSubjects(['youtube'], now);
assert.deepEqual(K.activeSubjects(active, now + 29 * 60_000), ['youtube'], 'subject remains active inside the carry-over window');
assert.deepEqual(K.activeSubjects(active, now + 31 * 60_000), [], 'subject decays after thirty minutes');
active = K.activateSubjects(['youtube'], now);
active = K.noteUserTurn(active, now + 1);
assert.deepEqual(K.activeSubjects(active, now + 1), ['youtube'], 'subject survives one unmentioned turn as the previous turn');
active = K.noteUserTurn(active, now + 2);
assert.deepEqual(K.activeSubjects(active, now + 2), [], 'subject expires after one turn without a mention');

for (const bad of [
  ['fact', { text: 'x', memoryType: 'goal', context: 'why it matters' }],
  ['fact', { text: 'x', keywords: ['youtube'], memoryType: 'goal' }],
  ['skill', { name: 'x', keywords: ['youtube'], paths: ['C:/x'], project: 'x' }],
  ['job', { id: 'j1', keywords: ['youtube'], why: 'x', when: 'daily', service: 'x', accounts: ['x'], access: 'x' }],
]) assert.throws(() => K.validateEntry(bad[0], bad[1]), /keyword|context|howToSummary|frequency/, `reject incomplete ${bad[0]}`);
assert.equal(K.validateEntry('fact', { id: 'f1', text: 'x', keywords: ['youtube'], memoryType: 'goal', context: 'why it matters' }).ok, true);
assert.equal(K.validateEntry('skill', { id: 's1', name: 'x', keywords: ['youtube'], paths: ['C:/x'], project: 'x', howToSummary: 'use x', context: 'when x' }).ok, true);
assert.equal(K.validateEntry('job', { id: 'j1', keywords: ['youtube'], why: 'x', when: 'daily', frequency: 'daily', service: 'x', accounts: ['x'], access: 'x', context: 'routine context' }).ok, true);

// Assembly is keyword-complete, not top-N: every tagged memory, skill card and routine appears; unrelated subjects stay out.
const facts = Array.from({ length: 45 }, (_, i) => ({ id: `fy${i}`, text: `YouTube fact ${i}` }))
  .concat([{ id: 'out1', text: 'outreach fact' }, { id: 'rule1', text: 'operator rule', rule: true }]);
const entries = Object.fromEntries([
  ...facts.slice(0, 45).map((f) => [`fact:${f.id}`, { kind: 'fact', id: f.id, keywords: ['youtube'], memoryType: 'history', context: 'YouTube context' }]),
  ['fact:out1', { kind: 'fact', id: 'out1', keywords: ['outreach'], memoryType: 'history', context: 'outreach context' }],
  ['skill:yt-card', { kind: 'skill', id: 'yt-card', keywords: ['youtube'], paths: ['C:/creator-tools'], project: 'creator-tools', howToSummary: 'Use Studio with the right channel.', context: 'YouTube upload work' }],
  ['job:jb32975', { kind: 'job', id: 'jb32975', keywords: ['youtube'], why: 'Daily Xelz Price Tag Short', when: 'daily', frequency: 'daily', service: 'creator-tools + YouTube', accounts: ['Xel'], access: 'private-first; never public early', context: 'Daily upload routine' }],
  // Q3: filler subjects so 'youtube' (47 entries) sits under the unconditional 5% explicit-keyword ceiling.
  ...Array.from({ length: 920 }, (_, i) => [`fact:kfill${i}`, { kind: 'fact', id: `kfill${i}`, keywords: [`kfilltopic${i}`], memoryType: 'history', context: `Filler topic ${i}` }]),
]);
const skills = [{ slug: 'yt-card', name: 'YouTube card', description: 'Upload flow' }];
const jobs = [{ id: 'jb32975', title: 'Xelz daily Short', brief: 'private first', repeat: 'daily' }];
const assembled = K.assembleKnowledge({ text: 'youtube price tag', registry, entries, facts, skills, jobs, now });
assert.equal(assembled.active.includes('youtube'), true);
const appendedMemoryRows = (assembled.text.split('Memories (keyword-linked; full fact ids are above or in memory):')[1] ?? '').match(/^- fy\d+:/gm) ?? [];
assert.ok(appendedMemoryRows.length <= K.KEYWORD_CARD_CAP, `keyword-appended memory cards are capped, got ${appendedMemoryRows.length}`);
assert.ok(assembled.text.includes('fy0'), 'keyword-linked facts still load');
assert.ok(assembled.text.includes('yt-card'));
assert.ok(assembled.text.includes('C:/creator-tools'));
assert.ok(assembled.text.includes('jb32975'), 'the keyword routine remains reachable through its card or the always-present catalog');
assert.ok(!assembled.text.includes('out1'), 'unrelated memory stays out while youtube is active');
assert.ok(!assembled.text.includes('outreach context'), 'unrelated full memory card stays lazy');
assert.ok(assembled.text.includes('rule1'), 'pinned rule still loads');
const idle = K.assembleKnowledge({ text: 'hello', registry, entries, facts, skills, jobs, now });
// O9 (T5-1/T5-2, Q3 OBSOLETE replacements): no 40-fact fallback on "hello"; per-turn keyword catalog replaced by Keywords: N line.
assert.equal(idle.baseFactIds.length, 0, 'O9 T5-1: "hello" loads 0 ambient facts (no 40-fact fill)');
assert.ok(!idle.text.includes('Memory fallback'), 'O9 T5-1: legacy Memory fallback header removed');
assert.ok(!idle.text.includes('YouTube context'), 'no active keyword: triangle cards are not injected');
assert.match(idle.text, /^Keywords: \d+; say one to load its items \(list_keywords\)$/m, 'O9 T5-2: per-turn prompt carries Keywords: N pointer line');
assert.ok(idle.text.includes('yt-card'), 'compact skill catalog is always present');
assert.ok(idle.text.includes('jb32975'), 'compact job catalog is always present');
assert.ok(idle.text.includes('rule1'), 'pinned rules load with no active keyword');


// A keyword adds its triangle on top of meaning-relevant ambient memory selection; it never replaces relevant matches.
{
  const smallFacts = [
    { id: 'pref1', text: 'ochak likes concise status replies' },
    { id: 'yt1', text: 'Price Tag uploads stay private first' },
    { id: 'order1', text: 'The order reference is kept in the usual place' },
    ...Array.from({ length: 40 }, (_, i) => ({ id: `padm${i}`, text: `The ordinary archive note number ${i} about daily routines.` })),
  ];
  const smallEntries = {
    'fact:yt1': { kind: 'fact', id: 'yt1', keywords: ['youtube'], memoryType: 'rule', context: 'Upload safety.' },
    ...Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`fact:padm${i}`, { kind: 'fact', id: `padm${i}`, keywords: [`padm${i}`], memoryType: 'history', context: `Pad ${i}` }])),
  };
  const mixed = K.assembleKnowledge({ text: 'check order reference youtube', registry, entries: smallEntries, facts: smallFacts, skills: [], jobs: [], now });
  assert.ok(mixed.active.includes('youtube'));
  assert.ok(mixed.text.includes('Memory (relevant):'), 'O9 T5-1: relevant facts render under Memory (relevant)');
  assert.ok(mixed.text.includes('order1'), 'meaning-relevant order fact loads alongside keyword hit');
  assert.ok(!mixed.text.includes('pref1'), 'O9 T5-1: unrelated pref1 stays out (no 40-fact fill)');
  assert.ok(mixed.text.includes('yt1'), 'the keyword-linked fact is added too');
}

// Relevant ambient facts render at full text, never clipped like keyword cards.
{
  const longFact = `telemetry calibration exact ${'x'.repeat(320)} with tail`;
  const longRule = `pinned rule exact ${'r'.repeat(320)} with tail`;
  const padFacts = Array.from({ length: 40 }, (_, i) => ({ id: `lp${i}`, text: `Ordinary archive note number ${i} about routine.` }));
  const out = K.assembleKnowledge({ text: 'telemetry calibration check', registry: {}, entries: {}, facts: [{ id: 'longfact', text: longFact }, { id: 'longrule', text: longRule, rule: true }, ...padFacts], skills: [], jobs: [], now });
  assert.ok(out.text.includes('Memory (relevant):'), 'O9 T5-1: relevant header used');
  assert.ok(out.text.includes(longFact), 'relevant ambient fact appears at full text');
  assert.ok(out.text.includes(longRule), 'pinned rule appears at full text');
  assert.ok(!/^- longfact: .{150,180}…$/m.test(out.text), 'relevant rows are not clipped like keyword cards');
  assert.ok(!/^- long(?:fact|rule): .{150,180}…$/m.test(out.text), 'base rows are not clipped like keyword cards');
}

// The assistant's own name is stripped anywhere in the message before keyword detection, so address/wake words
// can never pull a whole Jarvis triangle or make memory grow turn over turn.
{
  const wakeRegistry = { jarvis: { label: 'Jarvis', aliases: ['jarvis', 'hey jarvis'] } };
  assert.deepEqual(K.detectKeywords('Hey Jarvis, what time is it?', wakeRegistry), [], 'leading wake word is ignored');
  assert.deepEqual(K.detectKeywords('what time is it, Jarvis?', wakeRegistry), [], 'a later assistant-name mention is stripped too');
  assert.deepEqual(K.detectKeywords('thanks Jarvis', wakeRegistry), [], 'thanks + name is not a subject');
  assert.equal(K.stripAssistantNames('Good morning Jarvis, thanks Jarvis', ['jarvis']).trim(), 'Good morning , thanks');
}

// O9 (T5-1, Q3 OBSOLETE replacement): ambient selection uses selectRelevantFacts (cap 8, minShared 2, no newest-8 fill).
{
  const probeFacts = Array.from({ length: 45 }, (_, i) => ({ id: `base${i}`, text: `The ordinary fact ${i} about life`, createdAt: 1000 + i, updatedAt: 1000 + i }))
    .concat([{ id: 'order-hit', text: 'The status of my order reference lives in the orders note', createdAt: 1, updatedAt: 1 }]);
  const contexts = ['status of my order reference', 'hello', 'thanks Jarvis', 'Good morning Jarvis'];
  for (const text of contexts) {
    const want = S.selectRelevantFacts(probeFacts, text, { cap: 8, minShared: 2, docShare: 0.05 }).map((f) => f.id);
    const out = K.assembleKnowledge({ text, registry: {}, entries: {}, facts: probeFacts, skills: [], jobs: [], now });
    assert.deepEqual(out.baseFactIds, want, `ambient selection differs for ${JSON.stringify(text)}`);
    assert.ok(out.baseFactIds.length <= 8, `ambient cap <= 8 for ${JSON.stringify(text)}`);
  }
  const helloOut = K.assembleKnowledge({ text: 'hello', registry: {}, entries: {}, facts: probeFacts, skills: [], jobs: [], now });
  assert.equal(helloOut.baseFactIds.length, 0, 'O9 T5-1: "hello" selects 0 ambient facts (no newest-8 fill)');
  // selectFacts itself remains intact for other callers (pickFacts).
  const newestWanted = S.selectFacts(probeFacts, 'five newest facts', 40).map((f) => f.id);
  for (const id of probeFacts.filter((f) => /^base4[0-4]$/.test(f.id)).map((f) => f.id)) assert.ok(newestWanted.includes(id), `legacy selectFacts still keeps ${id}`);
}

// Five ordinary chat turns that address Jarvis do not activate a subject or grow the memory block turn over turn.
{
  let state = null;
  const sizes = [];
  for (const text of ['hello Jarvis', 'how are you Jarvis', 'thanks Jarvis', 'Good morning Jarvis', 'one more thing Jarvis']) {
    const out = K.assembleKnowledge({ text, registry, entries, facts, skills, jobs, state, now: now + sizes.length });
    state = out.state;
    sizes.push(out.chars);
    assert.deepEqual(out.active, [], `${text} activates nothing`);
  }
  assert.ok(sizes.every((n) => n === sizes[0]), `memory grew across assistant-name turns: ${sizes.join(',')}`);
}

// Keyword memory reports the base and keyword-appended parts separately. The appended part is capped, most-relevant
// first, and may not grow on a turn that names no new subject; the base layer may vary with the message, as base does.
{
  const growthEntries = { ...entries };
  for (let i = 0; i < 30; i++) growthEntries[`fact:agents${i}`] = { kind: 'fact', id: `agents${i}`, keywords: ['agents'], memoryType: 'history', context: 'agent workflow context' };
  const growthFacts = facts.map((f, i) => ({ ...f, text: f.rule ? f.text : `${f.text} ${'y'.repeat(200)}`, createdAt: f.createdAt ?? 1_600_000_000_000 + i, updatedAt: f.updatedAt ?? 1_600_000_000_000 + i })).concat(
    Array.from({ length: 30 }, (_, i) => ({ id: `agents${i}`, text: `agent workflow fact ${i} ${'a'.repeat(200)}`, createdAt: 1_600_000_000_100 + i, updatedAt: 1_600_000_000_100 + i })),
    Array.from({ length: 100 }, (_, i) => ({ id: `ordinary${i}`, text: `ordinary unrelated memory ${i} ${'x'.repeat(200)}`, createdAt: 1_700_000_000_000 + i, updatedAt: 1_700_000_000_000 + i })),
  );
  const growthRegistry = { ...registry, agents: { label: 'Agents', aliases: ['agents'] } };
  let state = null;
  const sizes = [], appended = [];
  const turns = ['hello', 'youtube Price Tag status', 'what about agents?', 'thanks Jarvis', 'status update'];
  for (const text of turns) {
    const out = K.assembleKnowledge({ text, registry: growthRegistry, entries: growthEntries, facts: growthFacts, skills, jobs, state, now: now + sizes.length });
    state = out.state;
    sizes.push(out.chars);
    appended.push(out.appendedChars);
    assert.equal(typeof out.appendedChars, 'number', `${text} reports the keyword-appended part separately`);
  }
  assert.equal(K.KEYWORD_CARD_CAP, 12, 'the keyword-appended part is capped at 12 cards');
  assert.ok(appended[3] <= appended[2], `no new subject on turn 4: appended part must not grow: ${appended.join(',')}`);
  assert.equal(appended[4], 0, `a turn with no active keyword has no appended part: ${appended.join(',')}`);
}

// Artificial storage caps are gone: 160 facts, 61 skills and 31 jobs all survive.
for (let i = 0; i < 160; i++) await S.addFact(`cap probe fact ${i}`);
assert.equal(S.listFacts().length, 160, '150-entry memory cap removed');
for (let i = 0; i < 61; i++) await SK.saveSkill({ name: `cap probe skill ${i}`, description: `cap probe ${i}`, steps: `steps ${i}` });
assert.equal(SK.ownSkills().length, 61, '60-skill cap removed');
for (let i = 0; i < 31; i++) await J.addJob({ title: `cap probe ${i}`, brief: `brief ${i}`, due: Date.now() + 86400_000 + i * 1000 });
assert.equal(J.listJobs().length, 31, '30-job cap removed');

// Review queue v2: no keyword + full context means rejection before the pending write; deny tombstones stop repeats.
const q = Q.createReviewQueue({ log: () => {} });
await assert.rejects(() => q.queue('fact', { text: 'no keyword here' }, { source: 'typed' }), /keyword|context/, 'fact without keyword/context rejects before queueing');
await assert.rejects(() => q.queue('skill', { name: 'No keyword', description: 'x', steps: 'x' }, { source: 'typed' }), /keyword|context|howToSummary/, 'skill without keyword/context rejects before queueing');
const good = { text: 'YouTube uploads stay private first.', keywords: ['youtube'], memoryType: 'rule', context: 'Upload safety rule.' };
const queued = await q.queue('fact', good, { source: 'typed' });
assert.equal(queued.status, 'queued');
const denied = await q.deny(queued.item.id);
assert.equal(denied.ok, true);
const again = await q.queue('fact', good, { source: 'typed' });
assert.equal(again.status, 'denied', 'denied tombstone prevents the same candidate returning');


// Automatic memory candidates with missing metadata still reach review as incomplete; they never crash compaction and cannot be confirmed until completed.
const incomplete = await q.queue('fact', { text: 'Automatic candidate without metadata.' }, { source: 'typed', allowIncomplete: true });
assert.equal(incomplete.status, 'queued', 'incomplete automatic fact is quarantined in review');
assert.equal(incomplete.item.incomplete, true);
const incompleteConfirm = await q.confirm(incomplete.item.id);
assert.equal(incompleteConfirm.ok, false, 'incomplete review item cannot enter trusted memory');

// O9 (T5-1, Q3 OBSOLETE replacement): missing index uses meaning-based Memory (relevant) without 40-fact fallback.
const relFacts = [
  ...facts,
  { id: 'rel1', text: 'Workshop calibration telemetry guide for ordinary memory checks.' },
];
const noIndex = K.assembleKnowledge({ text: 'workshop calibration telemetry', registry: {}, entries: {}, facts: relFacts, skills, jobs, now });
assert.ok(noIndex.text.includes('Memory (relevant):'), 'O9 T5-1: missing index renders Memory (relevant)');
assert.ok(noIndex.text.includes('rel1'), 'missing index still surfaces meaning-relevant facts');
assert.ok(noIndex.baseFactIds.length <= 8, 'O9 T5-1: missing index stays within cap 8');
console.log('knowledge/KMR tests: passed');
