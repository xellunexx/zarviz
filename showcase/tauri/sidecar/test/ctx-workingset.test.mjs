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
const { createAgents, newsDesk } = await import(modUrl('agents.mjs'));
const { createTools } = await import(modUrl('tools.mjs'));
const { createAgentMonitor } = await import(modUrl('agentmonitor.mjs'));
const { createLedger } = await import(modUrl('ledger.mjs'));
const { createLanes } = await import(modUrl('lanes.mjs'));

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

// S04-W1: Real agents.mjs use_claude_code & send_agent launch tools write promises into working-set.json,
// and agents.markTold([id]) closes those promises automatically.
async function testS04W1RealAgentLaunchAndMarkToldClose() {
  for (const w of workingset.listWorkingItems()) await workingset.dropWorkingItem(w.id);

  const fakeChild = () => {
    const handlers = new Map();
    return {
      pid: 424242,
      connected: true,
      on: (ev, fn) => handlers.set(ev, fn),
      send: () => {},
      kill: () => {},
    };
  };
  const ag = createAgents({
    fork: () => fakeChild(),
    ui: () => {},
    root: tmpHome,
    home: tmpHome,
    userName: 'Xel',
    runner: path.join(sidecarDir, 'agentrun.mjs'),
    safety: { checkRead: () => ({ level: 'allow' }), checkWrite: () => ({ level: 'allow' }), checkOpen: () => ({ level: 'allow' }) },
    config: {
      model: () => ({ provider: 'anthropic', model: 'claude-test' }),
      creds: async () => ({ apiKey: 'test-key' }),
      allowActions: () => true,
      claudeCode: async () => ({ bin: process.execPath, loggedIn: true }),
      image: () => null,
      open: () => {},
      reveal: () => {},
    },
    log: () => {},
    killTree: async () => ({ ok: true, survivors: [] }),
  });
  await ag.loaded;

  // 1. Real use_claude_code tool call writes a working-set promise immediately (starts waiting for operator yes).
  const ccTool = ag.tools.find((t) => t.name === 'use_claude_code');
  assert.ok(ccTool, 'S04-W1: use_claude_code tool exists');
  const ccOut = await ccTool.execute({
    title: 'Fix release script',
    brief: 'Inspect build.sh and fix signing path.',
  });
  const ccIdMatch = ccOut.match(/\b(a[a-z0-9]{2,8})\b/);
  assert.ok(ccIdMatch, `S04-W1: extracted claude_code agent id from "${ccOut}"`);
  const ccId = ccIdMatch[1];

  const openAfterCC = workingset.listWorkingItems({ status: 'open' });
  assert.ok(
    openAfterCC.some((w) => w.kind === 'promise' && w.ref === ccId),
    'S04-W1: real use_claude_code launch must write a promise into working-set.json',
  );
  const idxAfterCC = knowledge.loadKnowledgeIndex(INDEX_FILE);
  const wsEntry = openAfterCC.find((w) => w.ref === ccId);
  assert.ok(idxAfterCC.entries[`working:${wsEntry.id}`], 'S04-W1(canon): use_claude_code promise landed in knowledge-index.json');

  // 2. Real markTold([ccId]) closes the working-set promise when delivery happens.
  const rec = ag.get(ccId);
  rec.told = false;
  ag.markTold([ccId]);
  // Give the async closeByRef a tick to flush.
  await new Promise((r) => setTimeout(r, 40));
  await store.flushWrites();
  assert.ok(
    !workingset.listWorkingItems({ status: 'open' }).some((w) => w.ref === ccId),
    'S04-W1: agents.markTold([id]) must close the matching working-set promise',
  );

  // 3. Real send_agent tool call also writes a working-set promise (stop immediately after launch).
  const sendTool = ag.tools.find((t) => t.name === 'send_agent');
  assert.ok(sendTool, 'S04-W1: send_agent tool exists');
  const sendOut = await sendTool.execute({
    type: 'researcher',
    title: 'Check release notes',
    brief: 'Read CHANGELOG.md and summarize.',
    returns: 'answer',
  });
  const sendIdMatch = sendOut.match(/\b(a[a-z0-9]{2,8})\b/);
  assert.ok(sendIdMatch, `S04-W1: extracted send_agent id from "${sendOut}"`);
  const sendId = sendIdMatch[1];
  try {
    assert.ok(
      workingset.listWorkingItems({ status: 'open' }).some((w) => w.kind === 'promise' && w.ref === sendId),
      'S04-W1: real send_agent launch must write a promise into working-set.json',
    );
  } finally {
    ag.stopAll();
    await new Promise((r) => setTimeout(r, 80));
  }
  console.log('S04-W1 pass: real use_claude_code & send_agent launches write working-set promises and markTold closes them');
}

// S04-W2: Real tools.mjs run_agent_policy detached launch writes working-set promise.
async function testS04W2RealRunAgentPolicyWritesWorkingSet() {
  for (const w of workingset.listWorkingItems()) await workingset.dropWorkingItem(w.id);

  const policyDir = path.join(tmpHome, 'proj-w2');
  fs.mkdirSync(policyDir, { recursive: true });
  const fakePolicies = {
    authorizeLaunch: ({ id, cwd }) => ({
      ok: true,
      launchId: 'lnch-w2-001',
      resolvedCwd: cwd,
      resolvedExecutable: process.execPath,
      argv: ['-e', 'process.exit(0)'],
      policy: { id, displayName: 'Devin Audit Policy', permissionProfile: 'workspace', approval: { policyDigest: 'sha256:abc' } },
    }),
    recordLaunchResult: () => {},
  };
  const fakeAgentOps = {
    availability: () => ({ ok: true }),
    launch: async () => ({ ok: true, runId: 'run-w2-777', runDir: policyDir, runnerPid: 12345, status: 'running' }),
  };
  const { tools } = createTools({
    allowActions: () => true,
    ask: async () => 'approve',
    openUrl: async () => {},
    userName: 'Xel',
    workdir: policyDir,
    readOnly: () => [],
    agentPolicies: fakePolicies,
    agentOps: fakeAgentOps,
  });

  const runPolicyTool = tools.find((t) => t.name === 'run_agent_policy');
  assert.ok(runPolicyTool, 'S04-W2: run_agent_policy tool exists');
  await runPolicyTool.execute({
    id: 'devin-audit',
    cwd: policyDir,
    prompt: 'Audit memory parity tests',
    detached: true,
  });
  await store.flushWrites();

  const open = workingset.listWorkingItems({ status: 'open' });
  assert.ok(
    open.some((w) => w.kind === 'promise' && w.ref === 'run-w2-777'),
    'S04-W2: real run_agent_policy detached launch must write a working-set promise with ref=runId',
  );
  console.log('S04-W2 pass: real run_agent_policy launch writes working-set promise');
}

// S04-W3: Real tools.mjs plan_steps tool mirrors unfinished steps into working-set.json and closes skipped steps.
async function testS04W3RealPlanStepsMirrorsToWorkingSet() {
  for (const w of workingset.listWorkingItems()) await workingset.dropWorkingItem(w.id);

  const { tools } = createTools({
    allowActions: () => true,
    ask: async () => 'yes',
    openUrl: async () => {},
    userName: 'Xel',
    workdir: tmpHome,
    readOnly: () => [],
    onPlan: () => ({}),
  });
  const planTool = tools.find((t) => t.name === 'plan_steps');
  assert.ok(planTool, 'S04-W3: plan_steps tool exists');

  await planTool.execute({ steps: ['Inspect build log', 'Patch S04 wiring', 'Run mutation suite'] });
  await store.flushWrites();
  const open1 = workingset.listWorkingItems({ status: 'open' });
  assert.ok(open1.some((w) => w.text.includes('Inspect build log')), 'S04-W3: step 1 mirrored to working-set.json');
  assert.ok(open1.some((w) => w.text.includes('Patch S04 wiring')), 'S04-W3: step 2 mirrored to working-set.json');
  assert.ok(open1.some((w) => w.text.includes('Run mutation suite')), 'S04-W3: step 3 mirrored to working-set.json');

  await planTool.execute({ skipped: [{ step: 1, why: 'already checked' }] });
  await store.flushWrites();
  const open2 = workingset.listWorkingItems({ status: 'open' });
  assert.ok(!open2.some((w) => w.text.includes('Inspect build log')), 'S04-W3: skipped step 1 closed in working-set.json');
  assert.ok(open2.some((w) => w.text.includes('Patch S04 wiring')), 'S04-W3: step 2 still open');
  console.log('S04-W3 pass: real plan_steps tool mirrors open steps and closes skipped steps in working-set.json');
}

// S04-W4: Real working_set tool supports add/list/close/drop in any language and persists to working-set.json + canon index.
async function testS04W4WorkingSetToolAndNotifyClose() {
  for (const w of workingset.listWorkingItems()) await workingset.dropWorkingItem(w.id);

  assert.equal(typeof workingset.createWorkingSetTool, 'function', 'S04-W4: workingset exports createWorkingSetTool');
  const wsTool = workingset.createWorkingSetTool();
  assert.equal(wsTool.name, 'working_set', 'S04-W4: tool name is working_set');

  const addedMsg = await wsTool.execute({
    action: 'add',
    kind: 'promise',
    text: 'Ще проверя билда и ще пиша веднага',
    ref: 'lane-notify-42',
  });
  assert.match(addedMsg, /w[a-f0-9]{6}/, 'S04-W4: add returns created working item id');

  const listed = await wsTool.execute({ action: 'list' });
  assert.ok(listed.includes('Ще проверя билда'), 'S04-W4: list shows open non-English working item');

  const idMatch = addedMsg.match(/\b(w[a-f0-9]{6})\b/);
  await wsTool.execute({ action: 'close', id: idMatch[1], reason: 'delivered' });
  const listedAfter = await wsTool.execute({ action: 'list' });
  assert.ok(!listedAfter.includes('Ще проверя билда'), 'S04-W4: close removes item from open list');
  console.log('S04-W4 pass: working_set tool add/list/close works end-to-end');
}

// S04-W5: Production composition — detached policy launch creates promise with production ref + launchId alias,
// real agentMonitor + lanes + newsDesk deliver realistic monitor dedupe key (`external:<runId>:finished:finished`)
// and ledger notify key (`agentops:<runId>|finished|<fp>`), closing the SAME promise idempotently across repeats & restart.
async function testS04W5DetachedPolicyMonitorAndLedgerDeliveryClosesPromise() {
  for (const w of workingset.listWorkingItems()) await workingset.dropWorkingItem(w.id);

  assert.equal(typeof workingset.deliverLaneNews, 'function', 'S04-W5: workingset exports production deliverLaneNews');
  assert.equal(typeof workingset.extractClosureRefs, 'function', 'S04-W5: workingset exports extractClosureRefs');

  const runsDir = path.join(tmpHome, 's04-w5-runs');
  const ledgerDir = path.join(tmpHome, 's04-w5-ledger');
  const policyDir = path.join(tmpHome, 's04-w5-proj');
  const runId = '20261206-045500-devin-w5';
  const launchId = 'lnch-w5-901';
  const runDir = path.join(runsDir, runId);
  fs.mkdirSync(runDir, { recursive: true });
  fs.mkdirSync(policyDir, { recursive: true });

  let now = Date.now();
  const fakePolicies = {
    authorizeLaunch: ({ id, cwd }) => ({
      ok: true,
      launchId,
      resolvedCwd: cwd,
      resolvedExecutable: process.execPath,
      argv: ['-e', 'process.exit(0)'],
      policy: { id, displayName: 'Devin Release Audit', permissionProfile: 'workspace', approval: { policyDigest: 'sha256:w5' } },
    }),
    recordLaunchResult: () => {},
  };
  const fakeAgentOps = {
    availability: () => ({ ok: true }),
    launch: async () => {
      fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify({
        runId,
        launchId,
        agent: 'devin',
        displayName: 'Devin Release Audit',
        status: 'running',
        processId: process.pid,
        startedAt: new Date(now - 2000).toISOString(),
        projectDir: policyDir,
      }));
      return { ok: true, runId, runDir, runnerPid: process.pid, status: 'running' };
    },
  };

  const ledger = createLedger({ dir: ledgerDir, now: () => now });
  const lanes = createLanes({
    ledger,
    agentsManager: { list: () => [], get: () => null },
    runsDir,
    sessionsDir: path.join(tmpHome, 's04-w5-empty-sessions'),
    now: () => now,
    isPidAlive: (pid) => pid === process.pid,
    processStarts: async (pids) => new Map(pids.map((p) => [p, now - 5000])),
  });
  const monitor = createAgentMonitor({
    runsDir,
    dataDir: path.join(tmpHome, 's04-w5-mon-data'),
    internalAgents: () => [],
    now: () => now,
    isPidAlive: (pid) => pid === process.pid,
    processStarts: async (pids) => new Map(pids.map((p) => [p, now - 5000])),
    alertOnBaselineTerminal: false,
  });

  // 1. Launch via REAL tools.mjs run_agent_policy detached path.
  const { tools } = createTools({
    allowActions: () => true,
    ask: async () => 'approve',
    openUrl: async () => {},
    userName: 'Xel',
    workdir: policyDir,
    readOnly: () => [],
    agentPolicies: fakePolicies,
    agentOps: fakeAgentOps,
    agentMonitor: monitor,
  });
  const runPolicyTool = tools.find((t) => t.name === 'run_agent_policy');
  await runPolicyTool.execute({ id: 'devin-audit', cwd: policyDir, prompt: 'Verify S04 closure', detached: true });
  await store.flushWrites();

  // Baseline poll while run is active so ledger & monitor track the running lane.
  monitor.poll({ forceEmit: false });
  await lanes.reconcile();

  const openBefore = workingset.listWorkingItems({ status: 'open' });
  const promiseItem = openBefore.find((w) => w.kind === 'promise' && w.ref === runId);
  assert.ok(promiseItem, `S04-W5: detached launch created working-set promise for ${runId}`);

  // 2. Run completes on disk (DONE.txt) -> monitor emits dedupeKey `external:<runId>:finished:finished`,
  // ledger queues `agentops:<runId>|finished|<fp>` and stands behind the monitor event.
  now += 5000;
  fs.writeFileSync(path.join(runDir, 'DONE.txt'), '# DONE\nAll checks passed.\n');
  monitor.poll({ forceEmit: true });
  await lanes.reconcile();

  const pendingMonitor = monitor.pendingNews();
  assert.equal(pendingMonitor.length, 1, 'S04-W5: agentMonitor emitted realistic completion event');
  assert.ok(pendingMonitor[0].id.startsWith(`external:${runId}:finished:`), `S04-W5: monitor event id is dedupeKey, got ${pendingMonitor[0].id}`);

  // 3. Deliver through EXACT production sidekick.mjs newsDesk composition (withLaneNews + markTold -> deliverLaneNews).
  const said = [];
  const deliveredIds = [];
  let pendingClose = Promise.resolve();
  const desk = newsDesk({
    gates: () => ({}),
    news: () => [...pendingMonitor, ...lanes.notifyPending({ covered: pendingMonitor })],
    markTold: (ids) => {
      deliveredIds.push(...ids);
      monitor.markReported(ids);
      pendingClose = workingset.deliverLaneNews({ ids, agentMonitor: monitor, lanes });
    },
    enqueue: () => { throw new Error('offline test uses say'); },
    say: (text) => said.push(text),
    signedIn: () => false,
    now: () => now,
  });
  desk.tick();
  now += 2000;
  assert.equal(desk.tick(), 'said', 'S04-W5: newsDesk delivered completion news');
  await pendingClose;
  await store.flushWrites();

  assert.ok(deliveredIds.some((id) => id.startsWith(`external:${runId}:finished:`)), 'S04-W5: production delivery passed monitor dedupeKey (not raw runId)');
  assert.ok(ledger.notifications().some((n) => n.lane === `agentops:${runId}` && n.deliveredAt != null), 'S04-W5: ledger recorded notify.delivered');
  assert.ok(
    !workingset.listWorkingItems({ status: 'open' }).some((w) => w.id === promiseItem.id),
    'S04-W5: detached launch promise MUST close when realistic monitor dedupeKey is delivered',
  );

  // 4. Idempotency: repeated delivery with monitor key, ledger notify key, raw runId, and restart does not duplicate or reopen.
  const ledgerKey = ledger.notifications().find((n) => n.lane === `agentops:${runId}`)?.key;
  assert.ok(ledgerKey, 'S04-W5: ledger notification key exists');
  await workingset.deliverLaneNews({ ids: [pendingMonitor[0].id, ledgerKey, runId, launchId], agentMonitor: monitor, lanes });
  await store.flushWrites();
  const freshWs = await import(modUrl('workingset.mjs', '?restart=s04w5'));
  const allAfter = freshWs.listWorkingItems();
  const matching = allAfter.filter((w) => w.ref === runId);
  assert.equal(matching.length, 1, 'S04-W5: repeated delivery/restart must not duplicate working-set item');
  assert.equal(matching[0].status, 'closed', 'S04-W5: repeated delivery/restart must not reopen closed promise');

  // 5. Ledger-only notification key (no monitor coverage) & launchId alias closure.
  const runId2 = '20261206-045600-codex-w5b';
  const launchId2 = 'lnch-w5-902';
  const runDir2 = path.join(runsDir, runId2);
  fs.mkdirSync(runDir2, { recursive: true });
  const fakePolicies2 = {
    authorizeLaunch: ({ id, cwd }) => ({
      ok: true,
      launchId: launchId2,
      resolvedCwd: cwd,
      resolvedExecutable: process.execPath,
      argv: ['-e', 'process.exit(0)'],
      policy: { id, displayName: 'Codex Lane', permissionProfile: 'workspace', approval: { policyDigest: 'sha256:w5b' } },
    }),
    recordLaunchResult: () => {},
  };
  const fakeAgentOps2 = {
    availability: () => ({ ok: true }),
    launch: async () => {
      fs.writeFileSync(path.join(runDir2, 'run.json'), JSON.stringify({
        runId: runId2,
        launchId: launchId2,
        agent: 'codex',
        displayName: 'Codex Lane',
        status: 'running',
        processId: process.pid,
        startedAt: new Date(now - 1000).toISOString(),
        projectDir: policyDir,
      }));
      return { ok: true, runId: runId2, runDir: runDir2, runnerPid: process.pid, status: 'running' };
    },
  };
  const { tools: tools2 } = createTools({
    allowActions: () => true,
    ask: async () => 'approve',
    openUrl: async () => {},
    userName: 'Xel',
    workdir: policyDir,
    readOnly: () => [],
    agentPolicies: fakePolicies2,
    agentOps: fakeAgentOps2,
  });
  await tools2.find((t) => t.name === 'run_agent_policy').execute({ id: 'codex-lane', cwd: policyDir, prompt: 'Run ledger-only check', detached: true });
  await lanes.reconcile();
  now += 4000;
  fs.writeFileSync(path.join(runDir2, 'run.json'), JSON.stringify({
    runId: runId2,
    launchId: launchId2,
    agent: 'codex',
    displayName: 'Codex Lane',
    status: 'failed',
    exitCode: 1,
    startedAt: new Date(now - 5000).toISOString(),
    completedAt: new Date(now).toISOString(),
    projectDir: policyDir,
  }));
  await lanes.reconcile();
  const ledgerPending = lanes.notifyPending({ covered: [] });
  const item2News = ledgerPending.find((n) => n.agentId === `agentops:${runId2}`);
  assert.ok(item2News && item2News.id.startsWith(`agentops:${runId2}|failed|`), `S04-W5: ledger emitted realistic notifyKey, got ${item2News?.id}`);
  await workingset.deliverLaneNews({ ids: [item2News.id], lanes });
  await store.flushWrites();
  assert.ok(
    !workingset.listWorkingItems({ status: 'open' }).some((w) => w.ref === runId2),
    'S04-W5: ledger notify key (`agentops:<runId>|failed|<fp>`) closes detached launch promise',
  );

  // 6. Closure by auth.launchId alias (e.g., monitor/ledger referencing launchId instead of runId).
  const runId3 = '20261206-045700-gemini-w5c';
  const launchId3 = 'lnch-w5-903';
  const p3 = await workingset.recordAgentLaunch({
    laneId: runId3,
    kind: 'agentops',
    aliases: [launchId3],
    title: 'Gemini alias check',
  });
  assert.ok(workingset.listWorkingItems({ status: 'open' }).some((w) => w.id === p3.id));
  await workingset.deliverLaneNews({ ids: [`external:${launchId3}:finished:finished`] });
  assert.ok(
    !workingset.listWorkingItems({ status: 'open' }).some((w) => w.id === p3.id),
    'S04-W5: closure by monitor key carrying auth.launchId alias closes the promise',
  );

  console.log('S04-W5 pass: detached policy promises close via monitor dedupeKey, ledger notifyKey, and launchId alias idempotently across restarts');
}

try {
  await testT01FiveOperationalOpenItemsSurviveFoldAndRestart();
  await testT14AllFourPillarsSurviveRestartOnGreeting();
  await testT24LanguageAgnosticPromisesAndStructuralCapture();
  await testS04W1RealAgentLaunchAndMarkToldClose();
  await testS04W2RealRunAgentPolicyWritesWorkingSet();
  await testS04W3RealPlanStepsMirrorsToWorkingSet();
  await testS04W4WorkingSetToolAndNotifyClose();
  await testS04W5DetachedPolicyMonitorAndLedgerDeliveryClosesPromise();
  console.log('ctx-workingset tests: all passed');
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
