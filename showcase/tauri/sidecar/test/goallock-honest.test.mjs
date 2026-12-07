// T2 Goal Lock honesty tests (H1, H3, H5, N1-N6):
// - Closed confirmation outcome set (yes | no | unanswered | blocked | aborted) across all 13 sites + loopguard + tools confirm/confirmTrusted
// - Never-started external run in agentmonitor.mjs (run.json mtime must not prove liveness)
// - sidekick.mjs takeSnap pending-map destructuring & abort outcome + host.js preempt/blur outcome
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP_ROOTS = [];
function makeTmp(prefix = 'goallock-t2-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TMP_ROOTS.push(dir);
  return dir;
}
process.on('exit', () => {
  for (const d of TMP_ROOTS) {
    try { fs.rmSync(d, { recursive: true, force: true }); } catch {}
  }
});

// Isolate HOME/USERPROFILE before importing store/mcp/tools so nothing touches ~/Jarvis.
const ISO_HOME = makeTmp('goallock-t2-home-');
process.env.HOME = ISO_HOME;
process.env.USERPROFILE = ISO_HOME;
delete process.env.JARVIS_DATA_DIR;

const {
  CONFIRM_OUTCOMES,
  classifyConfirmOutcome,
  confirmOutcomeError,
  resolveConfirm,
} = await import('../goallock-confirm.mjs');
const { inspectExternalRun } = await import('../agentmonitor.mjs');
const { createMcp, createMcpTools } = await import('../mcp.mjs');
const { createCodeTools } = await import('../codetools.mjs');
const { createAgents } = await import('../agents.mjs');
const { guardTools, errorText } = await import('../loopguard.mjs');
const { checkMcpCall, isYes, checkLink, checkOpen, checkRead, checkWrite } = await import('../safety.mjs');

// Temp fake hands helper so act_in_app & runAct OCR fallback execute real paths in tools.mjs.
const HANDS_DIR = makeTmp('goallock-t2-hands-');
const HANDS_FILE = path.join(HANDS_DIR, 'fake-hands.mjs');
fs.writeFileSync(
  HANDS_FILE,
  [
    'const cmd = process.argv[2];',
    "if (cmd === 'act') {",
    '  const plan = JSON.parse(process.argv[3] || "{}");',
    '  const first = plan.steps?.[0];',
    "  if (first?.do === 'click_text' && first.text === 'Proceed') {",
    '    console.log(JSON.stringify({ ok: false, error: \'Step 1: no visible text "Proceed"\' }));',
    '  } else {',
    "    console.log(JSON.stringify({ ok: true, done: ['ok'], window: { id: 1, app: 'TestApp', title: 'Test', bounds: [0, 0, 800, 600] }, controls: [], texts: [] }));",
    '  }',
    "} else if (cmd === 'ocr-find') {",
    "  console.log(JSON.stringify({ ok: true, matches: [{ text: 'Delete everything', bounds: [10, 10, 120, 30] }] }));",
    "} else if (cmd === 'locate') {",
    "  console.log(JSON.stringify({ ok: true, window: { id: 1, app: 'TestApp', title: 'Test', bounds: [0, 0, 800, 600] } }));",
    '} else {',
    '  console.log(JSON.stringify({ ok: true }));',
    '}',
  ].join('\n'),
  'utf8',
);
process.env.JARVIS_HANDS = HANDS_FILE;
const { createTools } = await import('../tools.mjs');

const NON_NO_INPUTS = [
  { label: 'aborted', value: { outcome: 'aborted', text: null, trusted: false } },
  { label: 'unanswered', value: { outcome: 'unanswered', text: null, trusted: false } },
  { label: 'blocked', value: { outcome: 'blocked', text: null, trusted: false } },
];

// =========================================================================
// H1a: Closed outcome helper unit tests (kills N1 and N2)
// =========================================================================
{
  assert.deepEqual([...CONFIRM_OUTCOMES], ['yes', 'no', 'unanswered', 'blocked', 'aborted']);

  // N2 kill: bare null in helper MUST map to 'unanswered', NEVER 'no'
  assert.equal(classifyConfirmOutcome(null), 'unanswered', 'bare null maps to unanswered in helper (kills N2)');
  assert.equal(classifyConfirmOutcome(undefined), 'unanswered', 'undefined maps to unanswered in helper');
  assert.equal(classifyConfirmOutcome({ outcome: 'aborted', text: null, trusted: false }), 'aborted');
  assert.equal(classifyConfirmOutcome({ outcome: 'unanswered', text: null, trusted: false }), 'unanswered');
  assert.equal(classifyConfirmOutcome({ outcome: 'blocked', text: null, trusted: false }), 'blocked');
  assert.equal(classifyConfirmOutcome({ outcome: 'no', text: null, trusted: true }), 'no');
  assert.equal(classifyConfirmOutcome({ outcome: 'yes', text: 'yes', trusted: true }), 'yes');
  assert.equal(classifyConfirmOutcome({ outcome: 'yes', text: 'yes', trusted: false }, { trustedOnly: true }), 'blocked');
  assert.equal(classifyConfirmOutcome({ text: 'yes', trusted: false }, { trustedOnly: true }), 'blocked');
  assert.equal(classifyConfirmOutcome('yes'), 'yes');
  assert.equal(classifyConfirmOutcome('no'), 'no');
  assert.equal(classifyConfirmOutcome(null, { aborted: true, legacyNullAsNo: true }), 'aborted');

  // N1 kill: aborted / unanswered / blocked error messages NEVER match /said no/i
  for (const out of ['aborted', 'unanswered', 'blocked']) {
    const msg = confirmOutcomeError(out, {
      userName: 'Xel',
      noMessage: "Xel said no, so the command didn't run.",
      actionDesc: "the command didn't run.",
    });
    assert.doesNotMatch(msg, /said no/i, `${out} error must never say "said no" (kills N1)`);
  }
  assert.equal(
    confirmOutcomeError('no', {
      userName: 'Xel',
      noMessage: "Xel said no, so the command didn't run.",
      actionDesc: "the command didn't run.",
    }),
    "Xel said no, so the command didn't run.",
  );

  // resolveConfirm integrates classification + error formatting
  const rAbort = resolveConfirm({ outcome: 'aborted' }, {
    userName: 'Xel',
    noMessage: "Xel said no, so it didn't run.",
    actionDesc: "it didn't run.",
  });
  assert.equal(rAbort.ok, false);
  assert.equal(rAbort.outcome, 'aborted');
  assert.doesNotMatch(rAbort.message, /said no/i);
}

// =========================================================================
// H1b: All 7 tools.mjs sites (authorizeSelfWrite :527, runAct :791,
//      act_in_app :1278, edit_file :1450, write_file :1479,
//      run_command :1507, install_skill :2070)
// =========================================================================
{
  const root = fs.mkdtempSync(path.join(os.homedir(), '.goallock-t2-tools-'));
  TMP_ROOTS.push(root);
  const repo = path.join(root, 'jarvis');
  const scDir = path.join(repo, 'showcase', 'tauri', 'sidecar');
  const outsideDir = path.join(root, 'outside');
  fs.mkdirSync(scDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  const selfFile = path.join(scDir, 'panel.js');
  const outsideFile = path.join(outsideDir, 'note.txt');
  const newOutsideFile = path.join(outsideDir, 'new-note.txt');
  fs.writeFileSync(selfFile, 'const a = 1;\n', 'utf8');
  fs.writeFileSync(outsideFile, 'hello world\n', 'utf8');

  let nextAnswer = null;
  const noop = async () => {};
  const fakeSkill = {
    slug: 'demo-skill',
    name: 'demo skill',
    description: 'Demo skill description',
    text: '---\nname: demo skill\n---\nsteps',
    files: [],
    skipped: 0,
    from: 'github.com/o/r/demo',
  };

  function makeToolHarness() {
    const made = createTools({
      allowActions: () => true,
      allowSelfEdit: () => true,
      skipAllow: () => false,
      selfDirs: () => [repo],
      sourceDirs: () => [repo],
      readOnly: () => [{ path: repo, why: 'Jarvis program' }],
      operatorDirect: () => null,
      workdir: outsideDir,
      ui: () => {},
      ask: async () => nextAnswer,
      openUrl: noop,
      onCommitments: noop,
      showList: noop,
      fmtWhen: String,
      commitmentsText: () => '',
      userName: 'Xel',
      skills: { changed: () => {}, fetch: async () => ({ skills: [fakeSkill] }) },
    });
    const byName = (n) => made.tools.find((t) => t.name === n);
    return { byName };
  }

  const { byName } = makeToolHarness();

  async function checkSite(siteName, runFn, expectedNoRe) {
    for (const tc of NON_NO_INPUTS) {
      nextAnswer = tc.value;
      await assert.rejects(
        runFn,
        (err) => !/said no/i.test(err.message),
        `${siteName} with ${tc.label} must NOT throw /said no/i`,
      );
    }
    // Untrusted yes on trustedOnly sites must never say "said no" either
    nextAnswer = { outcome: 'no', text: null, trusted: true };
    await assert.rejects(
      runFn,
      expectedNoRe,
      `${siteName} with explicit no must keep existing "said no" wording`,
    );
  }

  // Site 1: tools.mjs:527 authorizeSelfWrite (confirmTrusted)
  await checkSite(
    'tools.mjs:527 (authorizeSelfWrite)',
    () => byName('edit_file').execute({ path: selfFile, old_text: 'const a = 1;', new_text: 'const a = 2;' }, {}),
    /Xel said no, so I didn't edit /,
  );
  // Untrusted click on confirmTrusted -> blocked, never "said no"
  nextAnswer = { text: 'yes', trusted: false };
  await assert.rejects(
    () => byName('edit_file').execute({ path: selfFile, old_text: 'const a = 1;', new_text: 'const a = 2;' }, {}),
    (err) => !/said no/i.test(err.message) && /blocked|trusted/i.test(err.message),
    'confirmTrusted with untrusted yes must throw blocked, never said no',
  );

  // Site 2: tools.mjs:791 runAct OCR fallback risky click
  await checkSite(
    'tools.mjs:791 (runAct)',
    () => byName('act_in_app').execute({ target: 'front', steps: [{ do: 'click_text', text: 'Proceed' }] }, {}),
    /Xel said no, so I didn't click "Delete everything"/,
  );

  // Site 3: tools.mjs:1278 act_in_app risky click
  await checkSite(
    'tools.mjs:1278 (act_in_app)',
    () => byName('act_in_app').execute({ target: 'front', steps: [{ do: 'click_text', text: 'Delete account' }] }, {}),
    /Xel said no, so I didn't click "Delete account"/,
  );

  // Site 4: tools.mjs:1450 edit_file (outside HOME -> ASK)
  await checkSite(
    'tools.mjs:1450 (edit_file)',
    () => byName('edit_file').execute({ path: outsideFile, old_text: 'hello', new_text: 'bye' }, {}),
    /Xel said no, so I didn't edit /,
  );

  // Site 5: tools.mjs:1479 write_file (overwriting existing file -> ASK)
  await checkSite(
    'tools.mjs:1479 (write_file)',
    () => byName('write_file').execute({ path: outsideFile, content: 'abc' }, {}),
    /Xel said no, so I didn't write /,
  );

  // Site 6: tools.mjs:1507 run_command (confirm & confirmTrusted)
  await checkSite(
    'tools.mjs:1507 (run_command confirm)',
    () => byName('run_command').execute({ command: `node -e "require('fs').writeFileSync('z.txt','hi')"`, cwd: outsideDir }, {}),
    /Xel said no, so the command didn't run\./,
  );
  await checkSite(
    'tools.mjs:1507 (run_command confirmTrusted)',
    () => byName('run_command').execute({ command: 'git apply patch.diff', cwd: repo }, {}),
    /Xel said no, so the command didn't run\./,
  );

  // Site 7: tools.mjs:2070 install_skill
  await checkSite(
    'tools.mjs:2070 (install_skill)',
    () => byName('install_skill').execute({ source: 'o/r', skill: 'demo' }, {}),
    /Xel said no, so nothing was installed\./,
  );
}

// =========================================================================
// H1c: All 3 mcp.mjs sites (:253 add_connection [kills N3], :271 remove_connection, :315 use_connection)
// =========================================================================
{
  const mcpDir = makeTmp('goallock-t2-mcp-');
  let mcpAnswer = null;
  const fakeMgr = {
    async connectAllDetailed(cfgs) {
      return cfgs.map((c) => {
        const tools = [{
          name: `mcp__${c.name}__delete_note`,
          description: 'Deletes note',
          rawInputSchema: { type: 'object' },
          annotations: { destructiveHint: true },
          execute: async () => 'ok',
        }];
        return { name: c.name, ok: true, toolCount: tools.length, tools };
      });
    },
    async probe() { return { ok: true, toolCount: 1 }; },
    async disconnect() {},
  };
  const secrets = { get: async () => null, set: async () => {}, delete: async () => {} };
  const mcp = createMcp({
    secrets,
    manager: fakeMgr,
    paths: { gg: path.join(mcpDir, 'gg.json'), 'claude-desktop': path.join(mcpDir, 'cd.json') },
  });
  await mcp.add({ name: 'notes', command: 'npx', args: ['-y', '@acme/notes-mcp'] });
  const mcpTools = Object.fromEntries(
    createMcpTools({
      mcp,
      ask: async () => mcpAnswer,
      isYes,
      skipAllow: () => false,
      userName: 'Xel',
      checkCall: checkMcpCall,
    }).map((t) => [t.name, t]),
  );

  for (const [label, fn, noRe] of [
    ['mcp.mjs:253 (add_connection, kills N3)', () => mcpTools.add_connection.execute({ name: 'notes2', command: 'npx', args: ['-y', '@acme/notes-mcp'] }, {}), /Xel said no, so notes2 wasn't added\./],
    ['mcp.mjs:271 (remove_connection)', () => mcpTools.remove_connection.execute({ name: 'notes' }, {}), /Xel said no; notes stays\./],
    ['mcp.mjs:315 (use_connection)', () => mcpTools.use_connection.execute({ server: 'notes', tool: 'delete_note', args: '{}' }, {}), /Xel said no, so delete_note wasn't run\./],
  ]) {
    for (const tc of NON_NO_INPUTS) {
      mcpAnswer = tc.value;
      await assert.rejects(fn, (err) => !/said no/i.test(err.message), `${label} with ${tc.label} must NOT throw /said no/i`);
    }
    mcpAnswer = { outcome: 'no', text: null, trusted: true };
    await assert.rejects(fn, noRe, `${label} with explicit no must keep existing wording`);
  }
}

// =========================================================================
// H1d: Both codetools.mjs sites (:151 manage_coding_tool, :169 use_antigravity)
// =========================================================================
{
  const ctDir = makeTmp('goallock-t2-code-');
  let ctAnswer = null;
  const codeTools = Object.fromEntries(
    createCodeTools({
      allowActions: () => true,
      ask: async () => ctAnswer,
      isYes,
      userName: 'Xel',
      findClaude: async () => ({ executable: process.execPath }),
      findAntigravity: () => ({ exe: process.execPath, cli: 'fake-cli', env: {} }),
      checkFolder: (f) => ({ level: 'safe', path: f }),
      runCapture: async () => ({ code: 0, stdout: 'ok', stderr: '' }),
      spawnDetached: () => {},
    }).map((t) => [t.name, t]),
  );

  for (const [label, fn, noRe] of [
    ['codetools.mjs:151 (coding_tool)', () => codeTools.coding_tool.execute({ tool: 'claude', action: 'mcp_remove', name: 'demo' }, {}), /Xel said no, so nothing changed\./],
    ['codetools.mjs:169 (use_antigravity)', () => codeTools.use_antigravity.execute({ folder: ctDir, prompt: 'Inspect files' }, {}), /Xel said no, so nothing was opened\./],
  ]) {
    for (const tc of NON_NO_INPUTS) {
      ctAnswer = tc.value;
      await assert.rejects(fn, (err) => !/said no/i.test(err.message), `${label} with ${tc.label} must NOT throw /said no/i`);
    }
    ctAnswer = { outcome: 'no', text: null, trusted: true };
    await assert.rejects(fn, noRe, `${label} with explicit no must keep existing wording`);
  }
}

// =========================================================================
// H1e: agents.mjs:618 (answerStart) + loopguard.mjs:58,82
// =========================================================================
{
  const agDir = makeTmp('goallock-t2-agents-');
  const agHome = path.join(agDir, 'home');
  const agRoot = path.join(agHome, 'Jarvis');
  const projDir = path.join(agDir, 'proj');
  fs.mkdirSync(agRoot, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  const mgr = createAgents({
    fork: () => { throw new Error('should not spawn'); },
    ui: () => {},
    root: agRoot,
    home: agHome,
    runner: '/fake/agentrun.mjs',
    safety: { checkRead, checkWrite, checkOpen, checkLink },
    userName: 'Xel',
    checkEvery: 0,
    config: {
      model: async () => ({ provider: 'anthropic', model: 'm1', route: 'api' }),
      creds: async () => ({}),
      allowActions: () => true,
      skipAllow: () => false,
      image: () => null,
      open: async () => {},
      reveal: async () => {},
      readOnly: () => [],
      claudeCode: async () => ({ executable: process.execPath, loggedIn: true, version: '2.1.0' }),
      userYes: () => false,
      userWords: () => '',
    },
    log: () => {},
  });

  for (const tc of NON_NO_INPUTS) {
    const a = await mgr.start({ type: 'claude_code', title: `cc-${tc.label}`, brief: 'Check files', folder: projDir, access: 'edit' });
    await mgr.answer(a.id, tc.value, { via: 'row' });
    assert.equal(a.state, 'stopped');
    assert.doesNotMatch(a.reason, /said no/i, `agents.mjs:618 with ${tc.label} must NOT say "said no"`);
  }
  const aNo = await mgr.start({ type: 'claude_code', title: 'cc-no', brief: 'Check files', folder: projDir, access: 'edit' });
  assert.deepEqual(await mgr.answer(aNo.id, false, { via: 'row' }), { started: false });
  assert.equal(aNo.reason, 'Not started: you said no', 'explicit no keeps existing reason');

  // loopguard.mjs:58,82
  const abortMsg = confirmOutcomeError('aborted', {
    userName: 'SecretName',
    noMessage: "SecretName said no, so it didn't run.",
    actionDesc: "it didn't run.",
  });
  const unansMsg = confirmOutcomeError('unanswered', {
    userName: 'SecretName',
    noMessage: "SecretName said no, so it didn't run.",
    actionDesc: "it didn't run.",
  });
  const blockedMsg = confirmOutcomeError('blocked', {
    userName: 'SecretName',
    noMessage: "SecretName said no, so it didn't run.",
    actionDesc: "it didn't run.",
  });
  assert.equal(errorText(abortMsg).includes('SecretName'), false, 'loopguard scrubs userName from aborted message');
  assert.equal(errorText("SecretName said no, so it didn't run."), "… said no, so it didn't run.");
  // Verify loopguard distinguishes aborted/unanswered/blocked from declined
  const lgLogs = [];
  const fakeTools = guardTools(
    [
      { name: 'run_command', execute: async ({ which }) => { throw new Error(which === 'a' ? abortMsg : which === 'u' ? unansMsg : blockedMsg); } },
    ],
    { log: (ev, data) => lgLogs.push({ ev, data }) },
  );
  await assert.rejects(() => fakeTools[0].execute({ which: 'a' }, {}));
  await assert.rejects(() => fakeTools[0].execute({ which: 'u' }, {}));
  await assert.rejects(() => fakeTools[0].execute({ which: 'b' }, {}));
  const reasons = lgLogs.filter((x) => x.ev === 'tool_outcome').map((x) => x.data.reason);
  assert.deepEqual(reasons, ['aborted', 'unanswered', 'blocked']);
}

// =========================================================================
// H3: Never-started external run in agentmonitor.mjs (kills N4)
// =========================================================================
{
  const monDir = makeTmp('goallock-t2-mon-');
  const runDir = path.join(monDir, 'run-never-started');
  fs.mkdirSync(runDir, { recursive: true });
  const t0 = Date.now() - 60_000; // 60s ago, well past DEFAULT_START_GRACE_MS (20s)
  const meta = {
    runId: 'run-never-started',
    agent: 'devin',
    displayName: 'Devin',
    status: 'starting',
    createdAt: new Date(t0).toISOString(),
    startedAt: new Date(t0).toISOString(),
    processId: null,
    runnerPid: null,
  };
  const runJsonPath = path.join(runDir, 'run.json');
  fs.writeFileSync(runJsonPath, JSON.stringify(meta), 'utf8');
  // Touch run.json to 5s ago (fresh mtime inside 45m activityWindowMs, but NO PID and NO stdout/stderr!)
  const now = Date.now();
  const recent = new Date(now - 5_000);
  fs.utimesSync(runJsonPath, recent, recent);

  const neverStarted = inspectExternalRun(runDir, meta, { now, isPidAlive: () => false });
  assert.notEqual(neverStarted.state, 'running', 'run.json with no PID and no stdout past grace must NEVER be running (kills N4)');
  assert.equal(neverStarted.active, false, 'never-started run must not be active (kills N4)');

  // Positive control: a real run with a live PID MUST still show running
  const liveDir = path.join(monDir, 'run-live');
  fs.mkdirSync(liveDir, { recursive: true });
  const liveMeta = {
    runId: 'run-live',
    agent: 'devin',
    displayName: 'Devin Live',
    status: 'running',
    createdAt: new Date(t0).toISOString(),
    startedAt: new Date(t0).toISOString(),
    processId: 4242,
    runnerPid: 4241,
  };
  fs.writeFileSync(path.join(liveDir, 'run.json'), JSON.stringify(liveMeta), 'utf8');
  const liveRun = inspectExternalRun(liveDir, liveMeta, { now, isPidAlive: (pid) => pid === 4242 });
  assert.equal(liveRun.state, 'running', 'real run with live PID must still report running');
  assert.equal(liveRun.active, true, 'real run with live PID must still be active');
}

// =========================================================================
// H5: sidekick.mjs takeSnap pending-map destructuring & abort + host.js preempt/blur (kills N6)
// =========================================================================
{
  const sidekickSrc = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  const hostSrc = fs.readFileSync(new URL('../../../jarvis/host.js', import.meta.url), 'utf8');

  // Verify old buggy destructuring is gone from takeSnap (kills N6)
  assert.doesNotMatch(
    sidekickSrc,
    /for\s*\(\s*const\s*\[\s*id\s*,\s*resolve\s*\]\s*of\s*pending\s*\)/,
    'sidekick.mjs takeSnap must not destructure pending map values as bare resolve function (kills N6)',
  );

  // Execute the real exported cancelPendingAsks helper with sidekick's real pending map shape { resolve, trustedOnly }
  const { cancelPendingAsks } = await import('../goallock-confirm.mjs');
  const pending = new Map();
  const resolved = [];
  const uiSent = [];
  pending.set('a1', { resolve: (v) => resolved.push(['a1', v]), trustedOnly: false });
  pending.set('a2', { resolve: (v) => resolved.push(['a2', v]), trustedOnly: true });
  cancelPendingAsks(pending, (msg) => uiSent.push(msg));
  assert.equal(pending.size, 0, 'cancelPendingAsks drains pending map');
  assert.equal(uiSent.length, 2);
  assert.deepEqual(uiSent[0], { kind: 'cancel_ask', id: 'a1' });
  assert.equal(resolved.length, 2);
  assert.equal(resolved[0][1]?.outcome, 'unanswered');
  assert.equal(resolved[1][1]?.outcome, 'unanswered');

  // Verify sidekick.mjs abort handler sends outcome: 'aborted' and takeSnap uses cancelPendingAsks
  assert.match(sidekickSrc, /outcome:\s*'aborted'/, 'sidekick.mjs abort listener must tag outcome: aborted');
  assert.match(sidekickSrc, /cancelPendingAsks\s*\(\s*pending\s*,\s*ui\s*\)/, 'sidekick.mjs takeSnap must call cancelPendingAsks(pending, ui)');

  // Verify host.js tags preempt/blur/moved with 'unanswered' and explicit no with 'no'
  assert.match(hostSrc, /finishAsk\s*\(\s*null\s*,\s*false\s*,\s*'unanswered'\s*\)/, 'host.js preempt/blur/moved must tag outcome unanswered');
  assert.match(hostSrc, /outcome/, 'host.js finishAsk must forward outcome in answer IPC');
}

console.log('goallock-honest.test.mjs: all H1, H3, H5 checks passed');
