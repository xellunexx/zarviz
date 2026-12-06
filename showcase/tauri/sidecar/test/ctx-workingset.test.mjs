// S04 Working Set & Promises Tests: T01 (5 operational open items survive fold & restart),
// T14 (rules + commitments + working-set + active lane survive restart on first greeting turn),
// T24 (language-agnostic structural capture + folded prose promises across English & non-English).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const modUrl = (name, bust = '') => `${pathToFileURL(path.join(sidecarDir, name)).href}${bust}`;

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-s04-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
delete process.env.JARVIS_DATA_DIR;
delete process.env.JARVIS_SKILLS_DIR;

const store = await import(modUrl('store.mjs'));
const knowledge = await import(modUrl('knowledge.mjs'));
const ctxlayers = await import(modUrl('ctxlayers.mjs'));
const brain = await import(modUrl('brain.mjs'));
const workingset = await import(modUrl('workingset.mjs'));

const INDEX_FILE = path.join(store.DIR, 'knowledge-index.json');
const WORKING_FILE = path.join(store.DIR, 'working-set.json');

// T01: 5 operational open items (pending review, bug found, install needed, switch to flip, promised follow-up)
// survive fold and sidecar restart with 0 commitments and empty inflight.json.
async function testT01FiveOperationalOpenItemsSurviveFoldAndRestart() {
  const items = [
    { kind: 'review', text: 'Pending review: confirm memory parity PR #42' },
    { kind: 'bug', text: 'Bug found: takeDueJobs skipped index write' },
    { kind: 'install', text: 'Install needed: build and install Jarvis 0.2.12 setup exe' },
    { kind: 'switch', text: 'Switch to flip: enable ctxLayers on after restart' },
    { kind: 'promise', text: 'Promised follow-up: report release build exit code to Xel', ref: 'lane-rel-1' },
  ];
  const created = [];
  for (const it of items) {
    created.push(await workingset.addWorkingItem(it));
  }
  await store.flushWrites();
  assert.ok(fs.existsSync(WORKING_FILE), 'T01: working-set.json persisted to Data/');
  assert.equal(store.openCommitments().length, 0, 'T01: commitments are 0');

  // Verify every working item landed in canonical knowledge-index.json in the same call.
  const idx = knowledge.loadKnowledgeIndex(INDEX_FILE);
  for (const c of created) {
    const entry = idx.entries[`working:${c.id}`];
    assert.ok(entry, `T01(canon): working:${c.id} present in knowledge-index.json`);
    assert.ok(Array.isArray(entry.keywords) && entry.keywords.length > 0, `T01(canon): working:${c.id} has keywords`);
    assert.ok(entry.context && entry.source && entry.confidence, `T01(canon): working:${c.id} has context/source/confidence`);
  }

  // Simulate fold + fresh restart (fresh module import reading only from disk, empty chat history).
  const freshWs = await import(modUrl('workingset.mjs', '?restart=t01'));
  const afterRestart = freshWs.listWorkingItems({ status: 'open' });
  assert.equal(afterRestart.length, 5, 'T01: all 5 open items survive restart');
  for (const it of items) {
    assert.ok(afterRestart.some((x) => x.text === it.text), `T01: "${it.text}" survived fold & restart`);
  }

  const workingBlock = ctxlayers.assembleWorking({ workingItems: afterRestart });
  assert.ok(workingBlock.text.includes('Pending review: confirm memory parity PR #42'), 'T01: item 1 rendered in L1 Working');
  assert.ok(workingBlock.text.includes('Bug found: takeDueJobs skipped index write'), 'T01: item 2 rendered in L1 Working');
  assert.ok(workingBlock.text.includes('Install needed: build and install Jarvis 0.2.12 setup exe'), 'T01: item 3 rendered in L1 Working');
  assert.ok(workingBlock.text.includes('Switch to flip: enable ctxLayers on after restart'), 'T01: item 4 rendered in L1 Working');
  assert.ok(workingBlock.text.includes('Promised follow-up: report release build exit code to Xel'), 'T01: item 5 rendered in L1 Working');

  console.log('T01 pass: 5 operational open items survive fold and restart in working-set.json + L1 Working + canon index');
}

// T14: Populate 2 pinned rules, 2 open commitments, 3 working-set open items, and 1 active lane;
// reload fresh after restart and verify all 4 pillars reach the prompt on a simple greeting ("hey").
async function testT14AllFourPillarsSurviveRestartOnGreeting() {
  // Clean working set first so counts are exact.
  for (const w of workingset.listWorkingItems()) await workingset.dropWorkingItem(w.id);

  await store.addFact('Always verify tests before committing.', { rule: true, memoryType: 'rule', keywords: ['tests'] });
  await store.addFact('Never write directly to live Data from tests.', { rule: true, memoryType: 'rule', keywords: ['safety'] });
  await store.addCommitment('Review build3 handoff with Xel', Date.now() + 3_600_000);
  await store.addCommitment('Check CI workflow green badge', Date.now() + 7_200_000);
  await workingset.addWorkingItem({ kind: 'open', text: 'Finish S04 working set verification' });
  await workingset.addWorkingItem({ kind: 'promise', text: 'Notify when nightly lane finishes', ref: 'lane-active-99' });
  await workingset.addWorkingItem({ kind: 'install', text: 'Swap Jarvis exe after release build' });
  await store.flushWrites();

  // Fresh reload simulating restart.
  const freshStore = await import(modUrl('store.mjs', '?restart=t14'));
  const freshWs = await import(modUrl('workingset.mjs', '?restart=t14'));
  const core = ctxlayers.assembleCore({
    facts: freshStore.listFacts(),
    commitments: freshStore.openCommitments(),
    text: 'hey',
  });
  const activeLanes = [{ id: 'lane-active-99', name: 'Nightly build lane', state: 'working' }];
  const working = ctxlayers.assembleWorking({
    workingItems: freshWs.listWorkingItems({ status: 'open' }),
    activeLanes,
  });

  const combined = `${core.text}\n${working.text}`;
  assert.ok(combined.includes('Always verify tests before committing.'), 'T14: rule 1 survives restart on greeting');
  assert.ok(combined.includes('Never write directly to live Data from tests.'), 'T14: rule 2 survives restart on greeting');
  assert.ok(combined.includes('Review build3 handoff with Xel'), 'T14: commitment 1 survives restart');
  assert.ok(combined.includes('Check CI workflow green badge'), 'T14: commitment 2 survives restart');
  assert.ok(combined.includes('Finish S04 working set verification'), 'T14: working item 1 survives restart');
  assert.ok(combined.includes('Notify when nightly lane finishes'), 'T14: working item 2 survives restart');
  assert.ok(combined.includes('Swap Jarvis exe after release build'), 'T14: working item 3 survives restart');
  assert.ok(combined.includes('lane-active-99'), 'T14: active lane survives restart');
  console.log('T14 pass: 2 rules, 2 commitments, 3 working items, and 1 active lane survive restart on greeting');
}

// T24 (C06): Language-agnostic structural capture (agent launch + plan_steps) + folded prose promises
// across two languages (English + non-English) with zero language-specific regexes; persists until delivered/dropped.
async function testT24LanguageAgnosticPromisesAndStructuralCapture() {
  for (const w of workingset.listWorkingItems()) await workingset.dropWorkingItem(w.id);

  // 1. Verify brain.mjs foldPrompt & memoryPrompt instruct open[] extraction and parseBrain parses English + non-English open[].
  assert.match(brain.foldPrompt('Xel'), /"open"/, 'T24: foldPrompt requests open[] array');
  assert.match(brain.memoryPrompt('Xel'), /"open"/, 'T24: memoryPrompt requests open[] array');

  const parsedFold = brain.parseBrain(JSON.stringify({
    summary: 'Xel and Jarvis checked build logs and discussed checking the release review in two languages.',
    facts: [],
    open: [
      { kind: 'promise', text: 'Check the build log and report when the review finishes', ref: 'review-1' },
      { kind: 'promise', text: 'Ще проверя лога на билда и ще кажа като приключи ревюто', ref: 'review-bg' },
      { kind: 'open', text: '確認が必要なリリースノートを更新する', ref: 'rel-jp' },
    ],
  }), { wantSummary: true });

  assert.equal(parsedFold.open.length, 3, 'T24: parseBrain preserves English and non-English open[] items');
  await workingset.ingestOpenItems(parsedFold.open, { source: 'fold' });

  // 2. Deterministic structural capture: agent launch -> auto-tracked promise, closed when delivered.
  const launched = await workingset.recordAgentLaunch({ laneId: 'ag-launch-7', title: 'Audit release bundle' });
  assert.equal(launched.kind, 'promise');
  assert.equal(launched.ref, 'ag-launch-7');

  // 3. Deterministic structural capture: plan_steps -> unfinished steps mirrored as open.
  await workingset.syncPlanSteps([
    { title: 'Step A done', status: 'done' },
    { title: 'Step B still running', status: 'in_progress' },
    { title: 'Step C pending', status: 'pending' },
  ], { ref: 'plan-1' });

  await store.flushWrites();

  // Survive restart!
  const freshWs = await import(modUrl('workingset.mjs', '?restart=t24'));
  const openAfter = freshWs.listWorkingItems({ status: 'open' });
  assert.ok(openAfter.some((x) => x.text.includes('Check the build log')), 'T24: English prose promise survives restart');
  assert.ok(openAfter.some((x) => x.text.includes('Ще проверя лога на билда')), 'T24: non-English (Cyrillic) prose promise survives restart');
  assert.ok(openAfter.some((x) => x.text.includes('リリースノート')), 'T24: non-English (CJK) open item survives restart');
  assert.ok(openAfter.some((x) => x.ref === 'ag-launch-7'), 'T24: structural agent launch promise survives restart');
  assert.ok(openAfter.some((x) => x.text.includes('Step B still running')), 'T24: unfinished plan step mirrored');
  assert.ok(!openAfter.some((x) => x.text.includes('Step A done')), 'T24: finished plan step not mirrored as open');

  // Closing by delivery (notify.delivered / told = true) removes the promise from open items.
  await freshWs.closeByRef('ag-launch-7', { reason: 'notify.delivered' });
  assert.ok(!freshWs.listWorkingItems({ status: 'open' }).some((x) => x.ref === 'ag-launch-7'), 'T24: closed promise no longer open');

  // Verify zero language-specific regexes in workingset.mjs (D2).
  const wsSrc = fs.readFileSync(path.join(sidecarDir, 'workingset.mjs'), 'utf8');
  assert.doesNotMatch(wsSrc, /[\u0400-\u04ff]/, 'T24(D2): workingset.mjs contains zero Cyrillic/language-specific regex literals');

  console.log('T24 pass: language-agnostic structural capture + English/non-English open[] promises survive restart until closed');
}

try {
  await testT01FiveOperationalOpenItemsSurviveFoldAndRestart();
  await testT14AllFourPillarsSurviveRestartOnGreeting();
  await testT24LanguageAgnosticPromisesAndStructuralCapture();
  console.log('ctx-workingset tests: all passed');
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
