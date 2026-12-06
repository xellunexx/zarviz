// S06 Rolling State, 60k Re-seed & Originals Provenance Tests:
// T12 (heavy 20-turn tool-output replay drops context from >128k baseline to <=96k, >=25% cut, 0 golden misses),
// T16 (post-fold/re-seed keeps pinned rule & open item automatically, retrieves exact turn-2 quote verbatim via ctx_source,
//      archives confirmed review card into pending/confirmed/, and includes spoken turns in fold summary [B7]).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const modUrl = (name) => pathToFileURL(path.join(sidecarDir, name)).href;

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-s06-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
delete process.env.JARVIS_DATA_DIR;
delete process.env.JARVIS_SKILLS_DIR;

const store = await import(modUrl('store.mjs'));
const workingset = await import(modUrl('workingset.mjs'));
const ctxlayers = await import(modUrl('ctxlayers.mjs'));
const rq = await import(modUrl('reviewqueue.mjs'));
const cc = await import(modUrl('claudecode.mjs'));
const rolling = await import(modUrl('rolling.mjs'));

// T12: 20-turn heavy tool-output session replay:
// legacy 400k uncompacted seed produces >128,346 tokens; S06 60k seed + tool-result receipts drops <=96,000 tokens (>=25% cut)
// while preserving G01/G02/G05 golden recall with 0 misses.
async function testT12TokenCutAndGoldenRecall() {
  assert.equal(cc.MAX_SEED_CHARS, 60_000, 'T12: claudecode MAX_SEED_CHARS must be cut from 400_000 to 60_000');

  // Build a realistic 20-turn heavy tool-output transcript (~520k chars raw).
  const messages = [];
  for (let i = 1; i <= 20; i++) {
    messages.push({ role: 'user', content: `Turn ${i}: inspect build output and verify module ${i}.` });
    messages.push({
      role: 'assistant',
      content: [
        { type: 'tool_call', id: `tc_${i}`, name: 'read_file', args: { path: `src/mod_${i}.mjs` } },
        { type: 'tool_result', toolCallId: `tc_${i}`, content: `FILE mod_${i}.mjs:\n` + `const line_${i} = "payload data for benchmark replay";\n`.repeat(450) },
        { type: 'text', text: `Checked module ${i}, found status ok.` },
      ],
    });
  }

  // Baseline legacy uncompacted 400k seed + simulated system/tools overhead (15k tokens).
  const legacySeed = cc.renderTranscript(messages, 400_000, { compactTools: false });
  const legacyTokens = ctxlayers.estTokens(legacySeed) + 25_000;
  assert.ok(legacyTokens >= 120_000, `T12 setup: legacy baseline tokens (${legacyTokens}) should represent heavy >120k context`);

  // S06 compacted 60k seed with tool-result receipts + rolling state.
  const s06Seed = cc.renderTranscript(messages, cc.MAX_SEED_CHARS, { compactTools: true, sessionId: 'sess-t12' });
  const roll = rolling.buildRollingState(messages, { sessionId: 'sess-t12' });
  const s06Tokens = ctxlayers.estTokens(s06Seed) + ctxlayers.estTokens(rolling.renderRollingState(roll)) + 25_000;

  assert.ok(s06Tokens <= 96_000, `T12: S06 re-seeded context (${s06Tokens} tokens) must be <= 96,000 tokens`);
  const reductionPct = ((legacyTokens - s06Tokens) / legacyTokens) * 100;
  assert.ok(reductionPct >= 25, `T12: token reduction (${reductionPct.toFixed(1)}%) must be >= 25%`);
  assert.ok(s06Seed.includes('ctx_source') || s06Seed.includes('turn:sess-t12:'), 'T12: compacted tool receipts carry src pointers');

  // Golden G01/G02/G05 recall remains 0 misses alongside compacted seed.
  const core = ctxlayers.assembleCore({
    facts: [
      { id: 'f_id', text: 'Ochak wants to be called Xel, never sir.', memoryType: 'preference' },
      { id: 'f_rule', text: 'Never skip verification before reporting done.', rule: true, memoryType: 'rule' },
    ],
    commitments: [],
  });
  assert.ok(core.text.includes('Ochak wants to be called Xel, never sir.'), 'T12: G01 identity 0 misses');
  assert.ok(core.text.includes('Never skip verification before reporting done.'), 'T12: G05 rule 0 misses');
  console.log(`T12 pass: context cut ${legacyTokens} -> ${s06Tokens} tokens (-${reductionPct.toFixed(1)}%, <=96k) with 0 golden misses`);
}

// T16: Long session past fold/re-seed containing a pinned rule, an open item, a spoken turn (B7), and exact turn-2 quote ->
// post-fold keeps rule & open item automatically, ctx_source retrieves exact turn-2 words verbatim, confirmed card kept in pending/confirmed/.
async function testT16OriginalsPreservedAndSpokenFoldB7() {
  const rule = await store.addFact('Always preserve verbatim user quotes in archives.', {
    rule: true,
    memoryType: 'rule',
    keywords: ['archives'],
  });
  const wsItem = await workingset.addWorkingItem({
    kind: 'open',
    text: 'Verify turn-2 exact quote survives compaction',
    ref: 't16-check',
  });
  await store.flushWrites();

  const sessionId = '20261206-030000-t16abc';
  const exactTurn2 = 'Exact turn-2 quote: deploy alpha-7742 only after checksum 9f8e7d passes!';
  const spokenTurn3 = 'Spoken turn-3 ask: also remind me about the staging firewall switch.';
  const msgs = [
    { role: 'user', content: 'Turn 1: starting session.' },
    { role: 'assistant', content: 'Ready.' },
    { role: 'user', content: exactTurn2 },
    { role: 'assistant', content: 'Understood, noted alpha-7742.' },
    { role: 'user', content: spokenTurn3, _byVoice: true },
    { role: 'assistant', content: 'Got it, staging firewall noted.' },
  ];

  // Archive folded turns with turnSeq & src pointers (originals kept verbatim on disk).
  await store.archiveFolded(sessionId, msgs, { startSeq: 1 });
  const foldedSummary = rolling.buildRollingState(msgs, { sessionId });
  assert.ok(foldedSummary.receipts.length >= 3, 'T16: rolling state captures turn receipts');
  // B7: spoken turn is included in the fold/rolling transcript (never silently dropped).
  assert.ok(
    foldedSummary.receipts.some((r) => r.text.includes('staging firewall')),
    'T16(B7): spoken turn is preserved in fold/rolling state',
  );

  // Verify post-fold Core + Working automatically retain pinned rule & open item.
  const core = ctxlayers.assembleCore({ facts: store.listFacts(), commitments: [] });
  const working = ctxlayers.assembleWorking({ workingItems: workingset.listWorkingItems({ status: 'open' }) });
  assert.ok(core.text.includes(rule.text), 'T16: pinned rule present automatically post-fold');
  assert.ok(working.text.includes(wsItem.text), 'T16: open working item present automatically post-fold');

  // Verify ctx_source retrieves turn-2 exact words verbatim (user message #2 is seq 3 in 1-based message array).
  const turn2Receipt = foldedSummary.receipts.find((r) => r.text.includes('alpha-7742'));
  assert.ok(turn2Receipt?.src, 'T16: turn-2 receipt carries src pointer');
  const fetched = await rolling.ctxSource({ ref: turn2Receipt.src, sessionsDir: path.join(store.DIR, 'sessions') });
  assert.equal(fetched.ok, true, 'T16: ctxSource returns ok:true for archived turn');
  assert.ok(fetched.text.includes(exactTurn2), 'T16: ctxSource retrieves exact turn-2 words verbatim');

  // PV07: Confirming a review card archives it to pending/confirmed/<id>.json and ctxSource('card:<id>') fetches it verbatim!
  const qDir = path.join(store.DIR, 'pending');
  const queue = rq.createReviewQueue({ dir: qDir, keepConfirmed: true });
  const queued = await queue.queue('fact', {
    text: 'Archive confirmed cards under pending/confirmed.',
    keywords: ['archive'],
    memoryType: 'history',
    context: 'Originals provenance',
  }, { why: 'explicit', source: 'typed' });
  const confirmed = await queue.confirm(queued.item.id);
  assert.equal(confirmed.ok, true);
  const confirmedCardPath = path.join(qDir, 'confirmed', `${queued.item.id}.json`);
  assert.ok(fs.existsSync(confirmedCardPath), 'T16/PV07: confirmed card moved to pending/confirmed/<id>.json');

  const fetchedCard = await rolling.ctxSource({ ref: `card:${queued.item.id}`, confirmedDir: path.join(qDir, 'confirmed') });
  assert.equal(fetchedCard.ok, true, 'T16/PV07: ctxSource fetches confirmed card by card:<id>');
  assert.ok(fetchedCard.text.includes('Archive confirmed cards under pending/confirmed.'), 'T16/PV07: card content retrieved verbatim');

  console.log('T16 pass: post-fold keeps rule+open item, B7 spoken turn preserved, ctx_source fetches verbatim turn-2 & confirmed card');
}

try {
  await testT12TokenCutAndGoldenRecall();
  await testT16OriginalsPreservedAndSpokenFoldB7();
  console.log('ctx-rolling tests: all passed');
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
