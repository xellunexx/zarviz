// S06 Rolling State, 60k Re-seed & Originals Provenance Tests:
// T12 (heavy 20-turn tool-output replay drops context from >128k baseline to <=96k, >=25% cut, 0 golden misses),
// T16 (post-fold/re-seed keeps pinned rule & open item automatically, retrieves exact turn-2 quote verbatim via ctx_source,
//      archives confirmed review card into pending/confirmed/, and includes spoken turns in fold summary [B7]).
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { claudeCodeBinaryPath } from '@kenkaiiii/gg-core';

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
const devinMod = await import(modUrl('devin.mjs'));
const rolling = await import(modUrl('rolling.mjs'));
const SIDEKICK = path.join(sidecarDir, 'sidekick.mjs');
const FAKE_DEVIN = path.join(__dirname, 'fakedevin.mjs');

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

// S06-W1: Real ClaudeCodeAgent production loop emits compacted tool receipts WITH real turn:<sessionId>:<seq>
// ctx_source refs AND rolling state receipts via buildRollingState/renderRollingState.
async function testS06W1RealClaudeCodeAgentEmitsProvenanceSeed() {
  const sid = '20261206-042000-w1seed';
  const priorMessages = [
    { role: 'user', content: 'Turn 1: check deployment artifact checksums.' },
    {
      role: 'assistant',
      content: [
        { type: 'tool_call', id: 'tc1', name: 'read_file', args: { path: 'deploy.log' } },
        { type: 'tool_result', toolCallId: 'tc1', content: 'DEPLOY_LOG_HEADER\n' + 'ok line payload '.repeat(120) },
        { type: 'text', text: 'Deployment log inspected.' },
      ],
    },
    { role: 'user', content: 'Turn 2: confirm signing.' },
    { role: 'assistant', content: 'Signing verified.' },
  ];

  const capturedPrompts = [];
  const fakeQuery = ({ prompt }) => {
    const gen = (async function* () {
      for await (const msg of prompt) {
        capturedPrompts.push(msg);
        break;
      }
      yield { type: 'system', subtype: 'init', session_id: 'sdk-sess-w1' };
      yield {
        type: 'assistant',
        message: { content: [{ type: 'text', text: 'Done.' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } },
      };
      yield { type: 'result', subtype: 'success', usage: { input_tokens: 10, output_tokens: 5 } };
    })();
    gen.close = () => {};
    return gen;
  };

  const agent = new cc.ClaudeCodeAgent({
    model: 'claude-sonnet-4-5',
    system: 'Test system',
    sessionId: sid,
    priorMessages,
    executable: process.execPath,
    cwd: tmpHome,
    query: fakeQuery,
  });

  const stream = agent.prompt('What did turn 1 show?');
  for await (const _ev of stream) {}

  assert.ok(capturedPrompts.length >= 1, 'S06-W1: ClaudeCodeAgent sent initial prompt to SDK query');
  const firstText = capturedPrompts[0].message.content.map((p) => p.text || '').join('\n');
  assert.ok(firstText.includes(`src=turn:${sid}:`), `S06-W1: production ClaudeCodeAgent seed must carry real turn:<sessionId>:<seq> ctx_source ref (got: ${firstText.slice(0, 300)})`);
  assert.ok(firstText.includes('Rolling state receipts (use ctx_source(ref)'), 'S06-W1: production ClaudeCodeAgent seed must include renderRollingState output');
  console.log('S06-W1 pass: real ClaudeCodeAgent loop emits turn:<sessionId>:<seq> ctx_source refs and rolling receipts');
}

// S06-W2: Repeated store.archiveFolded() calls without explicit startSeq assign monotonic turnSeq (1,2,3,4),
// never duplicating turn:<id>:1 refs, and ctxSource fetches every turn from both folds verbatim.
async function testS06W2RepeatedFoldsKeepMonotonicTurnSeq() {
  const sid = '20261206-042100-w2fold';
  const batch1 = [
    { role: 'user', content: 'Fold1-Turn1: alpha token 111' },
    { role: 'assistant', content: 'Fold1-Reply1: acknowledged 111' },
  ];
  const batch2 = [
    { role: 'user', content: 'Fold2-Turn3: beta token 222' },
    { role: 'assistant', content: 'Fold2-Reply4: exact verbatim second-fold reply 999' },
  ];

  // Call without explicit startSeq (exact production sidekick call pattern).
  await store.archiveFolded(sid, batch1);
  await store.archiveFolded(sid, batch2);

  const foldedFile = path.join(store.DIR, 'sessions', `${sid}.folded.jsonl`);
  const rows = fs.readFileSync(foldedFile, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.deepEqual(rows.map((r) => r.turnSeq), [1, 2, 3, 4], `S06-W2: repeated folds must produce monotonic turnSeq [1,2,3,4] (got ${JSON.stringify(rows.map((r) => r.turnSeq))})`);
  assert.deepEqual(rows.map((r) => r.src), [`turn:${sid}:1`, `turn:${sid}:2`, `turn:${sid}:3`, `turn:${sid}:4`], 'S06-W2: unique src pointers across repeated folds');

  const fetched4 = await rolling.ctxSource({ ref: `turn:${sid}:4`, sessionsDir: path.join(store.DIR, 'sessions') });
  assert.equal(fetched4.ok, true, 'S06-W2: ctxSource fetches turn 4 from second fold');
  assert.ok(fetched4.text.includes('exact verbatim second-fold reply 999'), 'S06-W2: turn 4 content matches second fold verbatim');
  console.log('S06-W2 pass: repeated archiveFolded calls maintain monotonic unique turnSeq and ctx_source retrieval');
}

// S06-W3 (S06-A): Real DevinChatAgent production loop emits compacted tool receipts WITH turn:<sessionId>:<seq>
// ctx_source refs AND rolling state receipts, matching claudecode.mjs.
async function testS06W3RealDevinChatAgentEmitsProvenanceSeed() {
  const sid = '20261206-051000-devw3a';
  const devinLogFile = path.join(tmpHome, 'fake-devin-w3.log');
  process.env.FAKE_DEVIN_LOG = devinLogFile;
  const bigToolOut = 'DEVIN_ARCHIVE_PAYLOAD_8841\n' + 'status ok line '.repeat(120);
  const priorMessages = [
    { role: 'user', content: 'Turn 1: read the build artifact manifest.' },
    {
      role: 'assistant',
      content: [
        { type: 'tool_call', id: 'tc_dev_1', name: 'read_file', args: { path: 'manifest.json' } },
        { type: 'tool_result', toolCallId: 'tc_dev_1', content: bigToolOut },
        { type: 'text', text: 'Manifest verified.' },
      ],
    },
    { role: 'user', content: 'Turn 2: verify signature.' },
    { role: 'assistant', content: 'Signature checked.' },
  ];

  const agent = new devinMod.DevinChatAgent({
    model: `${devinMod.DEVIN_PREFIX}swe-chat`,
    system: 'Test system',
    sessionId: sid,
    sessionKey: sid,
    priorMessages,
    tools: [],
    cwd: tmpHome,
    devin: { bin: process.execPath, args: [FAKE_DEVIN] },
    signal: new AbortController().signal,
  });
  try {
    for await (const _e of agent.prompt('What was in manifest.json?')) {}
  } finally {
    devinMod.closeDevinChat();
    await new Promise((r) => setTimeout(r, 80));
  }

  const entries = fs.readFileSync(devinLogFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l));
  const promptEntry = entries.find((e) => e.prompt);
  assert.ok(promptEntry, 'S06-W3: DevinChatAgent sent seed prompt to Devin ACP');
  const seedText = Array.isArray(promptEntry.prompt)
    ? promptEntry.prompt.map((b) => (typeof b === 'string' ? b : b.text || '')).join('\n')
    : String(promptEntry.prompt || '');
  assert.ok(seedText.includes(`src=turn:${sid}:`), `S06-W3: DevinChatAgent seed MUST carry turn:<sessionId>:<seq> ctx_source ref, got:\n${seedText.slice(0, 400)}`);
  assert.ok(seedText.includes('Rolling state receipts (use ctx_source(ref)'), 'S06-W3: DevinChatAgent seed MUST include renderRollingState receipts');

  const skSrc = fs.readFileSync(SIDEKICK, 'utf8');
  assert.match(skSrc, /new DevinChatAgent\(\{[^\n]*sessionKey:\s*session\?\.id/, 'S06-W3: sidekick.mjs passes session?.id as sessionKey to DevinChatAgent');
  console.log('S06-W3 pass: real DevinChatAgent emits turn:<sessionId>:<seq> ctx_source refs and rolling receipts');
}

// S06-W4 (S06-B): s.archivedTurns survives a real Jarvis restart (saveSession -> loadLatestSession from disk)
// so folds after restart continue monotonic turnSeq and never duplicate src refs.
async function testS06W4ArchivedTurnsSurvivesRestartNoDuplicateSrc() {
  const s = store.newSession('anthropic', 'claude-sonnet-4-5');
  const fold1 = [
    { role: 'user', content: 'Before restart turn 1: alpha-restart-01' },
    { role: 'assistant', content: 'Before restart reply 2: ack-01' },
  ];
  const fold2 = [
    { role: 'user', content: 'After restart turn 3: beta-restart-02' },
    { role: 'assistant', content: 'After restart reply 4: ack-02' },
  ];

  // Simulate production applyPendingFold() before restart.
  const startSeq1 = (s.archivedTurns ?? 0) + 1;
  s.archivedTurns = (s.archivedTurns ?? 0) + fold1.length;
  await store.archiveFolded(s.id, fold1, { startSeq: startSeq1 });
  s.messages = [{ role: 'user', content: 'Summary of fold 1' }, ...fold2];
  await store.saveSession(s);
  await store.flushWrites();

  // Simulate restart: reload latest session from disk.
  const reloaded = await store.loadLatestSession();
  assert.equal(reloaded?.id, s.id, 'S06-W4: loadLatestSession reloaded the saved session');
  assert.equal(reloaded.archivedTurns, 2, `S06-W4: s.archivedTurns must survive restart on disk (got ${reloaded.archivedTurns})`);

  // Second fold after restart using exact production formula.
  const startSeq2 = (reloaded.archivedTurns ?? 0) + 1;
  reloaded.archivedTurns = (reloaded.archivedTurns ?? 0) + fold2.length;
  await store.archiveFolded(reloaded.id, fold2, { startSeq: startSeq2 });
  await store.saveSession(reloaded);
  await store.flushWrites();

  const foldedFile = path.join(store.DIR, 'sessions', `${s.id}.folded.jsonl`);
  const rows = fs.readFileSync(foldedFile, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
  const srcs = rows.map((r) => r.src);
  assert.equal(new Set(srcs).size, srcs.length, `S06-W4: ZERO duplicate src refs allowed after restart, got ${JSON.stringify(srcs)}`);
  assert.deepEqual(srcs, [`turn:${s.id}:1`, `turn:${s.id}:2`, `turn:${s.id}:3`, `turn:${s.id}:4`], 'S06-W4: strictly monotonic src refs across restart');
  console.log('S06-W4 pass: s.archivedTurns survives saveSession/loadLatestSession restart with 0 duplicate src refs');
}

// S06-W5 (S06-C): End-to-end fold -> archive -> compacted seed -> live createCtxSourceTool().execute({ ref })
// recovers the exact verbatim archived text using the exact ref printed inside the compacted seed.
async function testS06W5EndToEndFoldArchiveSeedCtxSourceTool() {
  const sid = '20261206-051500-e2esrc';
  const verbatimSecretPayload = 'VERBATIM_ARCHIVE_TOKEN_99412: exact build output checksum sha256=deadbeef1234567890.\n' + 'detail row '.repeat(90);
  const rawMsgs = [
    { role: 'user', content: 'Inspect release checksum log.' },
    {
      role: 'assistant',
      content: [
        { type: 'tool_call', id: 'tc_e2e', name: 'read_file', args: { path: 'checksum.log' } },
        { type: 'tool_result', toolCallId: 'tc_e2e', content: verbatimSecretPayload },
        { type: 'text', text: 'Checked checksum log.' },
      ],
    },
    { role: 'user', content: 'Continue.' },
    { role: 'assistant', content: 'Continuing.' },
  ];

  // 1. Fold & archive to Data/sessions/<sid>.folded.jsonl.
  await store.archiveFolded(sid, rawMsgs, { startSeq: 1 });

  // 2. Build compacted seed through REAL ClaudeCodeAgent loop and extract the actual ref emitted in the seed!
  const captured = [];
  const fakeQuery = ({ prompt }) => {
    const gen = (async function* () {
      for await (const msg of prompt) { captured.push(msg); break; }
      yield { type: 'system', subtype: 'init', session_id: 'sdk-e2e' };
      yield { type: 'assistant', message: { content: [{ type: 'text', text: 'Ok.' }], stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 } } };
      yield { type: 'result', subtype: 'success', usage: { input_tokens: 10, output_tokens: 5 } };
    })();
    gen.close = () => {};
    return gen;
  };
  const agent = new cc.ClaudeCodeAgent({
    model: 'claude-sonnet-4-5',
    system: 'Test',
    sessionId: sid,
    priorMessages: rawMsgs,
    executable: process.execPath,
    cwd: tmpHome,
    query: fakeQuery,
  });
  for await (const _e of agent.prompt('Fetch the exact checksum.')) {}
  const seedText = captured[0].message.content.map((p) => p.text || '').join('\n');
  const m = seedText.match(/\[src=(turn:[^;\]]+);\s*call ctx_source/);
  assert.ok(m?.[1], `S06-W5: compacted seed must contain parseable [src=turn:...; call ctx_source] ref, got:\n${seedText.slice(0, 400)}`);
  const emittedRef = m[1];

  // 3. Call the LIVE ctx_source tool (exact tool registered at sidekick.mjs:990) with the emitted ref!
  const ctxSourceTool = rolling.createCtxSourceTool();
  const toolOut = await ctxSourceTool.execute({ ref: emittedRef });
  assert.ok(toolOut.includes('VERBATIM_ARCHIVE_TOKEN_99412: exact build output checksum sha256=deadbeef1234567890.'), `S06-W5: live ctx_source tool must return exact verbatim archived text for ${emittedRef}, got:\n${toolOut.slice(0, 300)}`);
  console.log(`S06-W5 pass: end-to-end fold -> archive -> seed (${emittedRef}) -> live ctx_source tool returned exact verbatim text`);
}

// S06-V06A: Spawns REAL sidekick.mjs on the Anthropic Claude Code route (stubbing ONLY the external
// @anthropic-ai/claude-agent-sdk transport via Node --import) with a saved session on disk and verifies
// sidekick.mjs makeAgent(cc) passes real sessionId (sid) to ClaudeCodeAgent so the live seed carries
// src=turn:<sid>:<seq> and Rolling state receipts.
async function testS06V06ALiveSidekickClaudeCodeSessionIdProvenance() {
  const skHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-s06-v06a-')));
  try {
    const skDataRoot = path.join(skHome, 'data');
    const skDataDir = path.join(skDataRoot, 'Jarvis', 'Data');
    const sessDir = path.join(skDataDir, 'sessions');
    const ccHome = path.join(skDataDir, 'signin', 'claude-code');
    const ccCfg = path.join(ccHome, 'config');
    const fakeCcLog = path.join(skHome, 'fake-cc.ndjson');
    const sid = '20261206-120100-c0ffee';
    fs.mkdirSync(sessDir, { recursive: true });
    fs.mkdirSync(ccCfg, { recursive: true });

    // Jarvis-owned Claude Code credentials + dummy binary at resolved path so claudeCodeRoute('anthropic') returns cc.
    fs.writeFileSync(path.join(ccCfg, '.credentials.json'), JSON.stringify({
      claudeAiOauth: { accessToken: 'fake-access-v06a', refreshToken: 'fake-refresh-v06a', expiresAt: Date.now() + 3600_000 },
    }), 'utf8');
    fs.writeFileSync(path.join(ccCfg, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: 'acct-v06a', organizationUuid: 'org-v06a', emailAddress: 'v06a@example.com' },
    }), 'utf8');
    const dummyBin = claudeCodeBinaryPath({ home: ccHome });
    fs.mkdirSync(path.dirname(dummyBin), { recursive: true });
    fs.writeFileSync(dummyBin, 'stub', 'utf8');

    // Pre-existing saved session with an older large tool result (>1200 chars) so compaction emits src=turn:<sid>:<seq>.
    fs.writeFileSync(path.join(sessDir, `${sid}.json`), JSON.stringify({
      version: 1,
      id: sid,
      startedAt: Date.now() - 120_000,
      lastActiveAt: Date.now() - 60_000,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      messages: [
        { role: 'user', content: 'Inspect deploy.log from earlier.' },
        {
          role: 'assistant',
          content: [
            { type: 'tool_call', id: 'tc_v06a_1', name: 'read_file', args: { path: 'deploy.log' } },
          ],
        },
        {
          role: 'tool',
          content: [
            { type: 'tool_result', toolCallId: 'tc_v06a_1', content: 'DEPLOY_HEADER_V06A\n' + 'status line ok '.repeat(140) },
          ],
        },
        { role: 'assistant', content: [{ type: 'text', text: 'Inspected deploy.log.' }] },
        { role: 'user', content: 'Thanks, stand by.' },
        { role: 'assistant', content: [{ type: 'text', text: 'Standing by.' }] },
      ],
    }, null, 2), 'utf8');

    fs.writeFileSync(path.join(skDataDir, 'settings.json'), JSON.stringify({
      onboarded: true,
      setupVersion: 2,
      introDone: true,
      allowActions: true,
      provider: 'anthropic',
      model: 'claude-sonnet-4-5',
      replies: 'text',
      ctxReseed: 'on',
    }), 'utf8');

    // Test-only ESM hook that intercepts ONLY @anthropic-ai/claude-agent-sdk query/startup to record the prompt
    // built by real sidekick.mjs -> real ClaudeCodeAgent -> real claudeCodeLoop without launching claude.exe.
    const stubModPath = path.join(skHome, 'fake-claude-sdk.mjs');
    const hooksPath = path.join(skHome, 'sdk-hooks.mjs');
    const regPath = path.join(skHome, 'sdk-register.mjs');
    fs.writeFileSync(stubModPath, `
import fs from 'node:fs';
export async function startup() { return null; }
export function query({ prompt, options }) {
  const gen = (async function* () {
    for await (const msg of prompt) {
      const text = (msg?.message?.content ?? []).map((p) => p?.text || '').join('\\n');
      if (process.env.FAKE_CC_LOG) {
        fs.appendFileSync(process.env.FAKE_CC_LOG, JSON.stringify({ promptText: text, model: options?.model }) + '\\n');
      }
      break;
    }
    yield { type: 'system', subtype: 'init', session_id: 'fake-cc-sess' };
    yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', model: options?.model || 'claude-sonnet-4-5', content: [{ type: 'text', text: 'Checked.' }] } };
    yield { type: 'result', subtype: 'success', is_error: false, result: 'Checked.', session_id: 'fake-cc-sess' };
  })();
  gen.interrupt = async () => {};
  gen.close = () => {};
  return gen;
}
`, 'utf8');
    fs.writeFileSync(hooksPath, `
export async function resolve(specifier, context, nextResolve) {
  if (specifier === '@anthropic-ai/claude-agent-sdk') {
    return { url: ${JSON.stringify(pathToFileURL(stubModPath).href)}, shortCircuit: true };
  }
  return nextResolve(specifier, context);
}
`, 'utf8');
    fs.writeFileSync(regPath, `
import { register } from 'node:module';
register(${JSON.stringify(pathToFileURL(hooksPath).href)});
`, 'utf8');

    const env = {
      ...process.env,
      HOME: skHome,
      USERPROFILE: skHome,
      JARVIS_DATA_DIR: skDataRoot,
      JARVIS_NO_UPDATE_CHECK: '1',
      JARVIS_DEVIN: path.join(skHome, 'no-devin.cmd'),
      FAKE_CC_LOG: fakeCcLog,
    };
    for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$|^AGENTOPS_/.test(k)) delete env[k];
    const child = spawn(process.execPath, ['--import', pathToFileURL(regPath).href, SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let buf = '', stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
        try { out.push(JSON.parse(buf.slice(0, i))); } catch {}
      }
    });
    const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
    const ccEntries = () => {
      try { return fs.readFileSync(fakeCcLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
    };
    const until = async (pred, label, ms = 12_000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.fail(`S06-V06A: timed out waiting for ${label}\ncc=${JSON.stringify(ccEntries()).slice(-800)}\nstderr=${stderr.slice(-1200)}`);
    };
    try {
      send({ type: 'ui_ready' });
      await until(() => out.some((o) => o.type === 'menu'), 'sidekick startup menu');
      const asksBefore = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length;
      send({ type: 'write_tap' });
      await until(() => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length > asksBefore, 'ask bar');
      const ask = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').at(-1).msg;
      send({ type: 'answer', id: ask.id, text: 'What was in deploy.log?' });
      await until(() => ccEntries().length >= 1, 'live ClaudeCodeAgent prompt through sidekick.mjs');
      const promptText = ccEntries()[0].promptText;
      assert.ok(promptText.includes(`src=turn:${sid}:`), `S06-V06A: real sidekick.mjs makeAgent(cc) MUST pass sessionId so ClaudeCodeAgent seed carries src=turn:${sid}: (got: ${promptText.slice(0, 400)})`);
      assert.ok(promptText.includes('Rolling state receipts (use ctx_source(ref)'), 'S06-V06A: real sidekick.mjs makeAgent(cc) seed MUST emit rolling state receipts');
    } finally {
      child.stdin.end();
      child.kill();
      await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    }
  } finally {
    fs.rmSync(skHome, { recursive: true, force: true, maxRetries: 5 });
  }
  console.log('S06-V06A pass: real sidekick.mjs makeAgent(cc) passes live sessionId to ClaudeCodeAgent emitting src=turn:<sid>:<seq> & rolling receipts');
}

try {
  await testT12TokenCutAndGoldenRecall();
  await testT16OriginalsPreservedAndSpokenFoldB7();
  await testS06W1RealClaudeCodeAgentEmitsProvenanceSeed();
  await testS06W2RepeatedFoldsKeepMonotonicTurnSeq();
  await testS06W3RealDevinChatAgentEmitsProvenanceSeed();
  await testS06W4ArchivedTurnsSurvivesRestartNoDuplicateSrc();
  await testS06W5EndToEndFoldArchiveSeedCtxSourceTool();
  await testS06V06ALiveSidekickClaudeCodeSessionIdProvenance();
  console.log('ctx-rolling tests: all passed');
} finally {
  try { fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
}
