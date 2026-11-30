// Operator-controlled in-house edit approval (selfedit.mjs + tools.mjs + overlay/helper anti-self-approval).
// Run: node showcase/tauri/sidecar/test/selfedit.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSelfEditGate, approvalChoices, formatApprovalPrompt, scrubAuditText } from '../selfedit.mjs';
import { createTools } from '../tools.mjs';
import { READ_ONLY_REASON, tempDiagDir } from '../safety.mjs';

const T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-selfedit-')));
const cleanup = () => fs.rmSync(T, { recursive: true, force: true });
process.on('exit', cleanup);

const HOME = path.join(T, 'home');
const REPO = path.join(T, 'jarvis');
const SIDECAR = path.join(REPO, 'showcase', 'tauri', 'sidecar');
const DATA = path.join(HOME, 'Jarvis', 'Data');
const RAW = path.join(HOME, 'Brain', '_raw');
const AUDIT = path.join(DATA, 'logs', 'self-edit-audit.jsonl');

for (const d of [SIDECAR, path.join(DATA, 'logs'), RAW, path.join(REPO, '.git'), path.join(REPO, '.githooks')]) {
  fs.mkdirSync(d, { recursive: true });
}
const sidekickFile = path.join(SIDECAR, 'sidekick.mjs');
const toolsFile = path.join(SIDECAR, 'tools.mjs');
const safetyFile = path.join(SIDECAR, 'safety.mjs');
const hookFile = path.join(REPO, '.githooks', 'commit-msg');
const logFile = path.join(DATA, 'logs', '2026-11-30.log');
fs.writeFileSync(sidekickFile, 'const version = "1.0.0";\nexport const x = 1;\n');
fs.writeFileSync(toolsFile, 'export const y = 2;\n');
fs.writeFileSync(safetyFile, 'export const SAFE = "safe";\n');
fs.writeFileSync(hookFile, '#!/bin/sh\nexit 0\n');
fs.writeFileSync(logFile, Array.from({ length: 50 }, (_, i) => `line ${i + 1}: event ok`).join('\n') + '\n');

// 1. Secret scrubbing in audit text & prompts
{
  const raw = 'Fix token=supersecret123 Bearer abcdefgh12345678 sk-ant-1234567890abcdef and password: mypassword99';
  const scrubbed = scrubAuditText(raw);
  assert.ok(!scrubbed.includes('supersecret123'), 'strips token=');
  assert.ok(!scrubbed.includes('abcdefgh12345678'), 'strips Bearer token');
  assert.ok(!scrubbed.includes('sk-ant-1234567890abcdef'), 'strips sk- token');
  assert.ok(!scrubbed.includes('mypassword99'), 'strips password:');
}

// 2. Stateful gate tests: disabled default, ask-first, once-only vs session, expiry, untrusted rejection, policy epoch
{
  let clock = 1_700_000_000_000;
  let enabled = false;
  const gate = createSelfEditGate({
    auditFile: AUDIT,
    home: HOME,
    selfDirs: () => [REPO, DATA],
    enabled: () => enabled,
    now: () => clock,
    requestTtlMs: 60_000,
    onceTtlMs: 120_000,
    sessionTtlMs: 600_000,
  });

  // Off by default
  assert.equal(gate.prepareRequest({ files: [sidekickFile], intendedChange: 'a', reason: 'b', testCommand: 'npm test', rollbackExpectation: 'git checkout' }).ok, false);
  assert.equal(gate.authorize([sidekickFile]).ok, false);

  // Enable ask-first
  enabled = true;
  assert.equal(gate.authorize([sidekickFile]).ok, false, 'default mode is ask-first even when enabled');

  // Reject non-self path
  assert.equal(gate.prepareRequest({ files: [path.join(HOME, 'Documents', 'x.txt')], intendedChange: 'a', reason: 'b', testCommand: 't', rollbackExpectation: 'r' }).ok, false);

  // Prepare request and verify prompt contains ALL required fields
  const prep = gate.prepareRequest({
    files: [sidekickFile],
    intendedChange: 'Bump version label (not token=secret999)',
    reason: 'Fix display bug',
    testCommand: 'node test/safety.test.mjs',
    rollbackExpectation: 'git checkout -- showcase/tauri/sidecar/sidekick.mjs',
  });
  assert.equal(prep.ok, true);
  assert.equal(gate.hasPending(), true);
  const promptText = formatApprovalPrompt(prep.request);
  assert.match(promptText, /Files:.*sidekick\.mjs/);
  assert.match(promptText, /Change:.*Bump version label/);
  assert.ok(!promptText.includes('secret999'), 'prompt scrubs secrets');
  assert.match(promptText, /Reason:.*Fix display bug/);
  assert.match(promptText, /Test:.*node test\/safety\.test\.mjs/);
  assert.match(promptText, /Rollback:.*git checkout/);
  assert.match(promptText, /Scope:.*Approve once or Approve session/);
  assert.deepEqual(approvalChoices(prep.request).choiceValues, ['once', 'session', 'deny']);

  // Anti-self-approval: untrusted decision MUST be rejected
  const badTrust = gate.resolveDecision({ id: prep.request.id, decision: 'once', trusted: false });
  assert.equal(badTrust.ok, false);
  assert.match(badTrust.error, /trusted human operator input/i);
  assert.equal(gate.authorize([sidekickFile]).ok, false, 'still not authorized after untrusted attempt');

  // Plain 'yes' MUST grant once-only, NEVER session scope
  const onceRes = gate.resolveDecision({ id: prep.request.id, decision: 'yes', trusted: true });
  assert.equal(onceRes.ok, true);
  assert.equal(onceRes.approved, true);
  assert.equal(onceRes.decision, 'once');
  assert.equal(onceRes.grant.scope, 'once');
  assert.equal(gate.hasPending(), false);
  assert.equal(gate.authorize([sidekickFile]).ok, true, 'approved file authorized');
  assert.equal(gate.authorize([toolsFile]).ok, false, 'sibling file NOT authorized by once grant');

  // Consuming once grant revokes it immediately
  gate.consume(onceRes.grant.id, [sidekickFile]);
  assert.equal(gate.authorize([sidekickFile]).ok, false, 'once grant cannot be reused');

  // Explicit session approval
  const prep2 = gate.prepareRequest({
    files: [sidekickFile],
    intendedChange: 'Refactor logging',
    reason: 'Speed up startup',
    testCommand: 'npm test',
    rollbackExpectation: 'git checkout -- .',
  });
  const sessRes = gate.resolveDecision({ id: prep2.request.id, decision: 'session', trusted: true });
  assert.equal(sessRes.ok, true);
  assert.equal(sessRes.decision, 'session');
  assert.equal(gate.authorize([sidekickFile]).ok, true);
  assert.equal(gate.authorize([toolsFile]).ok, true, 'session grant covers other non-policy files in scopeRoot');
  assert.equal(gate.authorize([path.join(DATA, 'settings.json')]).ok, false, 'session grant scoped to REPO does not cover DATA');
  assert.equal(gate.authorize([safetyFile]).ok, false, 'session grant NEVER covers safety policy files');
  assert.equal(gate.authorize([hookFile]).ok, false, 'session grant NEVER covers git hooks');

  // Safety policy edit: once-only only, rejects session, revokes ALL grants + bumps policyEpoch on consume
  const epochBefore = gate.getPolicyEpoch();
  const prepPolicy = gate.prepareRequest({
    files: [safetyFile],
    intendedChange: 'Add new diagnostic rule',
    reason: 'Allow dumpbin /headers',
    testCommand: 'node test/safety.test.mjs',
    rollbackExpectation: 'git checkout -- showcase/tauri/sidecar/safety.mjs',
  });
  assert.equal(prepPolicy.ok, true);
  assert.equal(prepPolicy.request.policyEdit, true);
  assert.deepEqual(approvalChoices(prepPolicy.request).choiceValues, ['once', 'deny'], 'policy edits offer no session choice');

  // Attempt to force session on policy edit -> rejected
  const badPolSess = gate.resolveDecision({ id: prepPolicy.request.id, decision: 'session', trusted: true });
  assert.equal(badPolSess.ok, false);
  assert.match(badPolSess.error, /once-only/i);

  // Also queue a second pending request BEFORE the policy change lands (must be invalidated by epoch bump)
  const staleReq = gate.prepareRequest({
    files: [toolsFile],
    intendedChange: 'Use newly added permission',
    reason: 'Same operation',
    testCommand: 'npm test',
    rollbackExpectation: 'git checkout',
  });
  assert.equal(staleReq.ok, true);

  // Approve policy edit once-only and apply/consume it
  const prepPolicy2 = gate.prepareRequest({
    files: [safetyFile],
    intendedChange: 'Add new diagnostic rule',
    reason: 'Allow dumpbin /headers',
    testCommand: 'node test/safety.test.mjs',
    rollbackExpectation: 'git checkout -- showcase/tauri/sidecar/safety.mjs',
  });
  const polRes = gate.resolveDecision({ id: prepPolicy2.request.id, decision: 'once', trusted: true });
  assert.equal(polRes.ok, true);
  assert.equal(gate.authorize([safetyFile]).ok, true);
  gate.consume(polRes.grant.id, [safetyFile]);

  // Verify post-policy-change invariants:
  assert.equal(gate.getPolicyEpoch(), epochBefore + 1, 'policyEpoch incremented');
  assert.equal(gate.authorize([toolsFile]).ok, false, 'prior session grant was immediately revoked');
  assert.equal(gate.authorize([safetyFile]).ok, false, 'policy once grant was consumed');
  const staleRes = gate.resolveDecision({ id: staleReq.request.id, decision: 'once', trusted: true });
  assert.equal(staleRes.ok, false, 'pending request from prior epoch cannot be approved after policy change');
  assert.match(staleRes.error, /invalidated by a safety policy change/i);

  // Expiration test for request + session grant
  const prepExp = gate.prepareRequest({ files: [sidekickFile], intendedChange: 'x', reason: 'y', testCommand: 't', rollbackExpectation: 'r' });
  clock += 61_000;
  const expRes = gate.resolveDecision({ id: prepExp.request.id, decision: 'once', trusted: true });
  assert.equal(expRes.ok, false, 'expired request rejected');

  const prepSessExp = gate.prepareRequest({ files: [sidekickFile], intendedChange: 'x', reason: 'y', testCommand: 't', rollbackExpectation: 'r' });
  const se2 = gate.resolveDecision({ id: prepSessExp.request.id, decision: 'session', trusted: true });
  assert.equal(se2.ok, true);
  assert.equal(gate.authorize([toolsFile]).ok, true);
  clock += 601_000;
  assert.equal(gate.authorize([toolsFile]).ok, false, 'session grant expired after TTL');

  // Operator revokeAll
  const prepRev = gate.prepareRequest({ files: [sidekickFile], intendedChange: 'x', reason: 'y', testCommand: 't', rollbackExpectation: 'r' });
  gate.resolveDecision({ id: prepRev.request.id, decision: 'session', trusted: true });
  assert.equal(gate.authorize([toolsFile]).ok, true);
  gate.revokeAll('toggled_off');
  assert.equal(gate.authorize([toolsFile]).ok, false, 'revokeAll clears active grants');

  // Verify audit log JSONL integrity and zero secret leakage
  const auditRaw = fs.readFileSync(AUDIT, 'utf8');
  assert.ok(!auditRaw.includes('secret999'), 'audit log never leaks scrubbed secret');
  const entries = auditRaw.trim().split('\n').map((l) => JSON.parse(l));
  const events = new Set(entries.map((e) => e.event));
  for (const ev of ['requested', 'rejected_untrusted', 'approved_once', 'consumed', 'approved_session', 'rejected_policy_session', 'policy_change_revoke', 'invalidated_epoch', 'expired', 'grant_expired', 'revoked']) {
    assert.ok(events.has(ev), `audit log records event "${ev}"`);
  }
  assert.ok(entries.every((e) => typeof e.ts === 'string' && !Number.isNaN(Date.parse(e.ts))), 'every audit entry is timestamped');
}

// 3. End-to-end tools integration (createTools + selfEditGate + skipAllow immunity + pending lock + _raw protection)
{
  let allowSelfEdit = false;
  let allowActions = true;
  let nextAnswer = null;
  const asked = [];
  const gate = createSelfEditGate({
    auditFile: AUDIT,
    home: HOME,
    selfDirs: () => [REPO, DATA],
    enabled: () => allowSelfEdit,
  });
  const readOnly = () => [
    RAW,
    { path: REPO, why: "That's Jarvis's own program." },
    { path: DATA, why: "That's Jarvis's own settings." },
  ];
  const noop = async () => {};
  const { tools } = createTools({
    allowActions: () => allowActions,
    skipAllow: () => true, // Skip Allow is ON — must NEVER bypass self-edit approval!
    allowSelfEdit: () => allowSelfEdit,
    selfDirs: () => [REPO, DATA],
    selfEditGate: gate,
    readOnly,
    workdir: HOME,
    ui: () => {},
    openUrl: noop,
    onCommitments: noop,
    showList: noop,
    fmtWhen: String,
    commitmentsText: () => '',
    userName: 'Operator',
    ask: async (opts) => { asked.push(opts); return typeof nextAnswer === 'function' ? nextAnswer(opts) : nextAnswer; },
  });
  const byName = (n) => tools.find((t) => t.name === n);

  // Read-only tools work even with allowSelfEdit = false
  const tail = await byName('read_file').execute({ path: logFile, tail_lines: 5 });
  assert.equal(tail.split('\n').length, 5);
  assert.ok(tail.includes('line 50: event ok'));

  const slice = await byName('read_file').execute({ path: sidekickFile, start_line: 1, end_line: 1 });
  assert.match(slice, /^1: const version = "1\.0\.0";$/);

  const found = await byName('find_files').execute({ pattern: 'safety.mjs', dir: REPO });
  assert.ok(found.includes('safety.mjs'));

  // self_execute_readonly runs even when allowActions = false!
  allowActions = false;
  const checkSyntax = await byName('run_command').execute({ command: `node --check "${sidekickFile}"`, cwd: SIDECAR });
  assert.equal(typeof checkSyntax, 'string');
  allowActions = true;

  // Namespaced temp diagnostic file writes cleanly without approval
  const diagFile = path.join(tempDiagDir(), `selfedit-test-${process.pid}.txt`);
  try {
    const wDiag = await byName('write_file').execute({ path: diagFile, content: 'diagnostic ok' });
    assert.match(wDiag, /Wrote/);
    assert.equal(asked.length, 0, 'temp diagnostic write does not ask');
  } finally {
    fs.rmSync(diagFile, { force: true });
  }

  // With allowSelfEdit = false, editing Jarvis source is BLOCKED (never asks)
  await assert.rejects(
    byName('edit_file').execute({ path: sidekickFile, old_text: '1.0.0', new_text: '1.0.1' }),
    /Blocked for safety/,
  );
  assert.equal(asked.length, 0);

  // Turn allowSelfEdit ON: skipAllow is STILL true, yet edit_file MUST prompt with trustedOnly: true!
  allowSelfEdit = true;

  // Untrusted string answer -> rejected!
  nextAnswer = 'once';
  await assert.rejects(
    byName('edit_file').execute({ path: sidekickFile, old_text: '1.0.0', new_text: '1.0.1', reason: 'bump' }),
    /trusted human operator input/i,
  );
  assert.equal(asked.length, 1);
  assert.equal(asked[0].trustedOnly, true, 'approval ask is marked trustedOnly');
  assert.ok(fs.readFileSync(sidekickFile, 'utf8').includes('1.0.0'), 'file unchanged after untrusted attempt');

  // Trusted once-only approval -> succeeds and consumes grant
  nextAnswer = { text: 'once', trusted: true };
  const editRes = await byName('edit_file').execute({
    path: sidekickFile,
    old_text: '1.0.0',
    new_text: '1.0.1',
    reason: 'bump patch',
    test_command: 'node test/selfedit.test.mjs',
    rollback: 'git checkout -- sidekick.mjs',
  });
  assert.match(editRes, /Edited/);
  assert.ok(fs.readFileSync(sidekickFile, 'utf8').includes('1.0.1'));

  // Second edit asks again (once-only was consumed)
  nextAnswer = { text: 'deny', trusted: true };
  await assert.rejects(
    byName('edit_file').execute({ path: sidekickFile, old_text: '1.0.1', new_text: '1.0.2' }),
    /denied/i,
  );

  // Second-brain _raw remains HARD-BLOCKED even when allowSelfEdit = true!
  await assert.rejects(
    byName('write_file').execute({ path: path.join(RAW, 'note.md'), content: 'tamper' }),
    new RegExp(READ_ONLY_REASON.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')),
  );

  // request_self_edit_approval prepares a plan & gets explicit trusted session approval
  nextAnswer = { text: 'session', trusted: true };
  const reqOut = await byName('request_self_edit_approval').execute({
    files: [sidekickFile, toolsFile],
    intended_change: 'Update version and helper export',
    reason: 'Maintenance',
    test_command: 'npm test',
    rollback: 'git checkout -- .',
  });
  assert.match(reqOut, /Approved for session/);

  // Now editing toolsFile runs without re-asking under the active session grant
  const askedBefore = asked.length;
  await byName('edit_file').execute({ path: toolsFile, old_text: 'y = 2', new_text: 'y = 3' });
  assert.equal(asked.length, askedBefore, 'session grant covers non-policy edit without re-prompting');

  // Editing safety.mjs STILL prompts once-only despite active session grant, and revokes session grant afterwards!
  nextAnswer = { text: 'once', trusted: true };
  await byName('edit_file').execute({ path: safetyFile, old_text: '"safe"', new_text: '"safe" /* audited */' });
  assert.equal(asked.length, askedBefore + 1, 'safety policy edit prompted despite active session');
  assert.deepEqual(asked.at(-1).choiceValues, ['once', 'deny'], 'policy prompt disallows session choice');
  assert.equal(gate.authorize([toolsFile]).ok, false, 'session grant revoked immediately after safety.mjs edit');
}

// 4. Static checks for anti-self-approval invariants across UI and native helpers
{
  const hostJs = fs.readFileSync(new URL('../../../jarvis/host.js', import.meta.url), 'utf8');
  const notchJs = fs.readFileSync(new URL('../../../jarvis/notch.js', import.meta.url), 'utf8');
  const winLogic = fs.readFileSync(new URL('../../src-tauri/hands-win/src/logic.rs', import.meta.url), 'utf8');
  const macHands = fs.readFileSync(new URL('../../src-tauri/hands/main.swift', import.meta.url), 'utf8');
  const panelJs = fs.readFileSync(new URL('../../../panel/panel.js', import.meta.url), 'utf8');
  assert.match(hostJs, /trustedOnly && !trusted/, 'overlay rejects untrusted approval input');
  assert.match(hostJs, /e\.isTrusted === true/, 'overlay keyboard approval checks event.isTrusted');
  assert.match(notchJs, /e\.isTrusted === true/, 'notch button click checks event.isTrusted');
  assert.match(winLogic, /"jarvis" \| "jarvis-voice" \| "jarvis-hands" => "Jarvis"/, 'Windows hands helper marks Jarvis hands-off');
  assert.match(macHands, /"com\.erictech\.jarvis": "Jarvis"/, 'macOS hands helper marks Jarvis hands-off');
  assert.match(panelJs, /Allow Jarvis in-house edits/, 'General settings panel exposes in-house edit toggle');
  assert.match(panelJs, /selfedit_revoke/, 'General settings panel exposes session revocation');
}

console.log('selfedit tests: passed');
