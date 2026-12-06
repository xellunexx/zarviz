// S09 Calibrated Dedupe (C01), Two-Stage Contradiction Detector (C02), Confidence States & Supersede-Not-Delete Tests:
// T03: paraphrase at jaccard=0.55, overlap=0.71 (>=3 shared content words) misses legacy 0.72 max-denom check;
//      S09 surfaces the existing fact on the confirm card with Keep existing / Replace (keep old hidden) / Keep both,
//      and calibration fixture test/ctx/dedupe-cal.json achieves 100% duplicate recall and <10% FP on >=20 distinct pairs.
// T04: confirm Fact A ("always do X"), queue contradicting Fact B ("never do X") without replaces ->
//      Stage 1 flags conflictIds:[A.id], reason:'polarity', confidence:'disputed' (plus value_mismatch test and
//      Stage 2 brain.mjs contradicts[]), keep-both renders visible [DISPUTED] clash marker in Core,
//      choosing Replace hides Fact A as confidence:'replaced' + replacedBy:B.id (never deleted) and updates canon index.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const modUrl = (name) => pathToFileURL(path.join(sidecarDir, name)).href;

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-s09-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
delete process.env.JARVIS_DATA_DIR;
delete process.env.JARVIS_SKILLS_DIR;

const store = await import(modUrl('store.mjs'));
const knowledge = await import(modUrl('knowledge.mjs'));
const ctxlayers = await import(modUrl('ctxlayers.mjs'));
const brain = await import(modUrl('brain.mjs'));
const rq = await import(modUrl('reviewqueue.mjs'));

const INDEX_FILE = path.join(store.DIR, 'knowledge-index.json');

// T03: C01 calibrated dedupe catches paraphrase with jaccard=0.55, overlap=0.71 (>=3 shared content words)
// and calibration fixture test/ctx/dedupe-cal.json passes 100% recall & <10% FP.
async function testT03CalibratedDedupeAndCalibrationFixture() {
  assert.equal(typeof rq.scoreDedupe, 'function', 'T03: reviewqueue exports C01 scoreDedupe');
  assert.equal(typeof rq.detectContradictions, 'function', 'T04: reviewqueue exports C02 detectContradictions');

  // Exact C01 T03 oracle: 7 content words vs 9 content words, 5 shared -> overlap=5/7=0.714, jaccard=5/11=0.455..0.55
  const existingText = 'Jarvis staging gateway runs nightly backup pipeline verification script';
  const paraphraseText = 'Jarvis staging gateway runs nightly backup pipeline audit tool alpha';
  const score = rq.scoreDedupe(existingText, paraphraseText);
  assert.ok(score.shared >= 3 && score.overlap >= 0.60 && score.jaccard >= 0.45 && score.jaccard < 0.80,
    `T03 setup: expected C01 warn band (got shared=${score.shared}, overlap=${score.overlap.toFixed(2)}, jaccard=${score.jaccard.toFixed(2)})`);

  const f = await store.addFact(existingText, {
    memoryType: 'history',
    keywords: ['staging'],
    context: 'Nightly backup setup',
  });
  await store.flushWrites();

  const queue = rq.createReviewQueue({ dir: path.join(tmpHome, 'pending-t03') });
  const res = await queue.queue('fact', {
    text: paraphraseText,
    keywords: ['staging'],
    memoryType: 'history',
    context: 'Nightly backup audit',
  }, { why: 'memory', source: 'typed' });

  assert.equal(res.status, 'queued', 'T03: possible duplicate is surfaced on confirm card instead of silently dropped or added blindly');
  assert.ok(res.item.possibleDuplicate, 'T03: confirm card item carries possibleDuplicate metadata');
  assert.equal(res.item.possibleDuplicate.id, f.id, 'T03: possibleDuplicate points to existing fact id');
  assert.equal(res.item.possibleDuplicate.text, existingText, 'T03: possibleDuplicate carries existing fact text');

  // Calibration fixture check (test/ctx/dedupe-cal.json): 100% recall on duplicates, <10% FP on >=20 distinct pairs.
  const calPath = path.join(__dirname, 'ctx', 'dedupe-cal.json');
  assert.ok(fs.existsSync(calPath), 'T03: calibration fixture test/ctx/dedupe-cal.json must exist');
  const cal = JSON.parse(fs.readFileSync(calPath, 'utf8'));
  assert.ok(Array.isArray(cal.duplicates) && cal.duplicates.length >= 5, 'T03: calibration has duplicate pairs');
  assert.ok(Array.isArray(cal.distinct) && cal.distinct.length >= 20, 'T03: calibration has >=20 same-subject distinct pairs');

  let dupHits = 0;
  for (const [a, b] of cal.duplicates) {
    const s = rq.scoreDedupe(a, b);
    if (s.decision === 'block' || s.decision === 'warn') dupHits++;
  }
  const recall = dupHits / cal.duplicates.length;
  assert.equal(recall, 1.0, `T03 calibration: duplicate recall must be 100% (got ${(recall * 100).toFixed(1)}%)`);

  let fp = 0;
  for (const [a, b] of cal.distinct) {
    const s = rq.scoreDedupe(a, b);
    if (s.decision === 'block' || s.decision === 'warn') fp++;
  }
  const fpRate = fp / cal.distinct.length;
  assert.ok(fpRate < 0.10, `T03 calibration: false positive rate must be <10% (got ${(fpRate * 100).toFixed(1)}%, ${fp}/${cal.distinct.length})`);
  console.log(`T03 pass: paraphrase surfaced with possibleDuplicate; calibration recall=100%, FP=${(fpRate * 100).toFixed(1)}% (${fp}/${cal.distinct.length})`);
}

// T04: Two-stage contradiction detection (polarity + value mismatch + Stage 2 contradicts[]),
// side-by-side disputed confirm card, keep-both disputed badge in Core, and Replace -> replaced/replacedBy (never deleted).
async function testT04ContradictionDetectionAndSupersedeNotDelete() {
  const factA = await store.addFact('Always deploy release builds through the signed pipeline.', {
    rule: true,
    memoryType: 'rule',
    keywords: ['release'],
    context: 'Deployment rule',
  });
  const factPort = await store.addFact('Local staging server listens on port 7200.', {
    memoryType: 'history',
    keywords: ['staging'],
    context: 'Port config',
  });
  await store.flushWrites();

  const queue = rq.createReviewQueue({ dir: path.join(tmpHome, 'pending-t04') });

  // 1. Stage 1 Polarity Opposition: "Always deploy..." vs "Never deploy..." without passing replaces.
  const qClash = await queue.queue('fact', {
    text: 'Never deploy release builds through the signed pipeline.',
    keywords: ['release'],
    memoryType: 'rule',
    context: 'Conflicting rule',
  }, { why: 'memory', source: 'typed' });
  assert.equal(qClash.status, 'queued');
  assert.ok(Array.isArray(qClash.item.conflictIds) && qClash.item.conflictIds.includes(factA.id), 'T04: Stage 1 polarity clash flags conflictIds:[factA.id]');
  assert.equal(qClash.item.conflictReason, 'polarity', 'T04: clash reason is polarity');
  assert.equal(qClash.item.confidence, 'disputed', 'T04: clashing candidate marked disputed');

  // 2. Stage 1 Value Mismatch: port 7200 vs port 7300.
  const qVal = await queue.queue('fact', {
    text: 'Local staging server listens on port 7300.',
    keywords: ['staging'],
    memoryType: 'history',
    context: 'Updated port config',
  }, { why: 'memory', source: 'typed' });
  assert.ok(Array.isArray(qVal.item.conflictIds) && qVal.item.conflictIds.includes(factPort.id), 'T04: Stage 1 value mismatch flags port 7200 vs 7300');
  assert.equal(qVal.item.conflictReason, 'value_mismatch', 'T04: clash reason is value_mismatch');

  // 3. Stage 2 brain.mjs parseBrain parses optional contradicts[] validated against knownIds.
  const parsedStage2 = brain.parseBrain(JSON.stringify({
    facts: [{ text: 'Open the IDE for all edits instead of CLI.', keywords: ['ide'], memoryType: 'preference', context: 'Editor choice', contradicts: [factA.id, 'f_unknown'] }],
  }), { knownIds: [factA.id] });
  assert.deepEqual(parsedStage2.facts[0].contradicts, [factA.id], 'T04: Stage 2 parseBrain validates contradicts[] against knownIds');

  // 4. Keep both (disputed): both facts carry visible [DISPUTED] clash marker in Core!
  const keptBoth = await queue.confirm(qClash.item.id, { mode: 'keep_both', rule: true });
  assert.equal(keptBoth.ok, true);
  assert.equal(keptBoth.saved.confidence, 'disputed', 'T04: keep_both saves new fact as disputed');
  const factAAfterBoth = store.listFacts().find((x) => x.id === factA.id);
  assert.equal(factAAfterBoth.confidence, 'disputed', 'T04: keep_both marks existing clashing fact disputed too');
  const coreDisputed = ctxlayers.assembleCore({ facts: store.listFacts(), commitments: [] });
  assert.match(coreDisputed.text, /\[DISPUTED\]/i, 'T04: unresolved clash shows visible [DISPUTED] marker in Core');

  // 5. Replace (supersede-not-delete, Fixed Decision E1): hides old fact as replaced with replacedBy: newId!
  const replacedRes = await queue.confirm(qVal.item.id, { mode: 'replace', replaceId: factPort.id });
  assert.equal(replacedRes.ok, true);
  assert.ok(!store.listFacts().some((x) => x.id === factPort.id), 'T04(E1): replaced fact is hidden from default visible listFacts()');
  const oldPortFact = store.listAllFacts().find((x) => x.id === factPort.id);
  assert.ok(oldPortFact, 'T04(E1): replaced fact is KEPT in memory.json / listAllFacts(), NOT deleted');
  assert.equal(oldPortFact.confidence, 'replaced', 'T04(E1): old fact confidence set to replaced');
  assert.equal(oldPortFact.replacedBy, replacedRes.saved.id, 'T04(E1): old fact points to replacedBy: newFact.id');
  assert.ok(store.listReplacedFacts().some((x) => x.id === factPort.id), 'T04(E1): replaced fact findable via listReplacedFacts()');
  assert.ok(!store.listActiveFacts().some((x) => x.id === factPort.id), 'T04(E1): replaced fact hidden from active prompt selection');
  assert.ok(store.listActiveFacts().some((x) => x.id === replacedRes.saved.id), 'T04(E1): replacement fact active');

  // Canon index reflects replaced state & replacedBy pointer!
  const idx = knowledge.loadKnowledgeIndex(INDEX_FILE);
  assert.equal(idx.entries[`fact:${factPort.id}`]?.confidence, 'replaced', 'T04(canon): replaced confidence synced to knowledge-index.json');
  assert.equal(idx.entries[`fact:${factPort.id}`]?.replacedBy, replacedRes.saved.id, 'T04(canon): replacedBy synced to knowledge-index.json');

  console.log('T04 pass: two-stage clash detection, disputed Core markers, and supersede-not-delete (replaced/replacedBy) verified');
}

try {
  await testT03CalibratedDedupeAndCalibrationFixture();
  await testT04ContradictionDetectionAndSupersedeNotDelete();
  console.log('ctx-confidence tests: all passed');
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
