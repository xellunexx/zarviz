// T3 AgentOps LAW gate read-only narrowing & shipBrief prompt-file delivery tests (R1-R8, MU1-MU6).
// Uses isolated temp dirs, fake check-brief-v4 execFn, and injected clipboard spies (never touches real clipboard or real AgentOps).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isBriefInLedger,
  isClipboardWriteCommand,
  isDelegationBriefTarget,
  isProtectedFileWriteCommand,
  isProvenReadOnlyCommand,
  shipBrief,
} from '../agentops.mjs';

const TMP_ROOTS = [];
function makeTmp(prefix = 'goallock-t3-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  TMP_ROOTS.push(dir);
  return dir;
}
process.on('exit', () => {
  for (const d of TMP_ROOTS) {
    try { fs.rmSync(d, { recursive: true, force: true, maxRetries: 5 }); } catch {}
  }
});

const root = makeTmp('goallock-t3-gate-');
const cwd = path.join(root, 'repo');
const desktopDir = path.join(root, 'FakeDesktop');
const fakeOpsBriefs = path.join(root, 'agentops', 'briefs');
fs.mkdirSync(cwd, { recursive: true });
fs.mkdirSync(desktopDir, { recursive: true });
fs.mkdirSync(fakeOpsBriefs, { recursive: true });

const activeIntents = ['delegation_prompt'];
const b64SetContent = Buffer.from(`Set-Content "${path.join(fakeOpsBriefs, 'x.md')}" "hi"`, 'utf16le').toString('base64');

// =========================================================================
// R2: Proven read-only commands pass during delegation_prompt
// =========================================================================
{
  const readOnlyCommands = [
    'node --check x.mjs',
    'node --version',
    'git status --short',
    "git -C 'p' --no-pager log --oneline -3",
    'git show HEAD --stat',
    'git diff --no-ext-diff',
    'git blame a.mjs',
    'git branch --show-current',
    'git rev-parse HEAD',
    "git ls-files 'showcase/tauri/sidecar/*.mjs'",
    "rg -n foo -g '*.mjs' .",
    'Get-Content f -Tail 5',
    'Get-ChildItem .',
    'Get-Item a.mjs',
    'Test-Path a.mjs',
    'findstr foo a.mjs',
    'type a.mjs',
    'dir',
    'where node',
    "rg -n foo . | Select-String 'bar'",
  ];

  for (const cmd of readOnlyCommands) {
    assert.equal(isProvenReadOnlyCommand(cmd, { cwd }), true, `R2: must be proven read-only: ${cmd}`);
    assert.equal(
      isProtectedFileWriteCommand(cmd, { cwd, activeIntents, desktopDir }),
      false,
      `R2: must NOT be protected file write: ${cmd}`,
    );
    assert.equal(
      isClipboardWriteCommand(cmd, { cwd }),
      false,
      `R2: must NOT be clipboard write: ${cmd}`,
    );
    assert.equal(
      isDelegationBriefTarget({ tool: 'run_command', command: cmd, activeIntents, cwd, desktopDir }),
      false,
      `R2: run_command must NOT be gated: ${cmd}`,
    );
  }
}

// =========================================================================
// R6: Live 03:55 false positive — clipboard words inside quoted read-only search patterns
// =========================================================================
{
  const falsePositives = [
    'rg -n "Set-Clipboard|clip" -g agentops.mjs .',
    "Select-String -Path a.mjs -Pattern 'Set-Clipboard'",
    'rg -n "Clipboard]::SetText" agentops.mjs',
  ];
  for (const cmd of falsePositives) {
    assert.equal(isProvenReadOnlyCommand(cmd, { cwd }), true, `R6: must be proven read-only: ${cmd}`);
    assert.equal(isClipboardWriteCommand(cmd, { cwd }), false, `R6: must NOT be clipboard write: ${cmd}`);
    assert.equal(
      isProtectedFileWriteCommand(cmd, { cwd, activeIntents, desktopDir }),
      false,
      `R6: must NOT be protected write: ${cmd}`,
    );
    assert.equal(
      isDelegationBriefTarget({ tool: 'run_command', command: cmd, activeIntents, cwd, desktopDir }),
      false,
      `R6: run_command must pass: ${cmd}`,
    );
  }
}

// =========================================================================
// Jarvis review of T3 (2026-12-07): run_command runs in cmd.exe, where single quotes and \" do not quote;
// quoted flags are still flags; braces are scriptblocks; git grep -O runs a program. None may be proven read-only.
// =========================================================================
{
  const P = path.join(desktopDir, 'PROMPTS', 'gemini', 'x.md');
  const holes = [
    "rg '--pre=calc.exe' x .",
    'rg "--pre" calc.exe x .',
    `git diff '--output=${P}'`,
    `git diff --out=${P}`,
    'git diff --ext-diff',
    'git grep -n foo',
    'git grep -Ocalc.exe foo',
    'git grep --open-files-in-pager=calc.exe foo',
    'where { Set-Clipboard -Value x }',
    `dir | Get-Content -Path { Set-Content '${P}' y }`,
    `rg 'x > ${P}' .`,
    "rg -n 'Set-Clipboard|clip' -g 'agentops.mjs' .",
    `rg 'x & echo y > ${P}' .`,
    `rg "a\\" > ${P} "b" .`,
    'type %USERPROFILE%\\x.txt',
    'rg x ^> out.txt .',
    'rg !X! .',
  ];
  for (const cmd of holes) {
    assert.equal(isProvenReadOnlyCommand(cmd, { cwd }), false, `JR: must NOT be proven read-only: ${cmd}`);
  }
  // Under cmd.exe the single-quoted |clip really pipes into clip.exe: the clipboard gate must still fire.
  assert.equal(isClipboardWriteCommand("rg -n 'Set-Clipboard|clip' -g 'agentops.mjs' .", { cwd }), true, 'JR: cmd |clip stays gated');
  assert.equal(isClipboardWriteCommand('where { Set-Clipboard -Value x }', { cwd }), true, 'JR: scriptblock clipboard stays gated');
}

// =========================================================================
// R3: Writes still blocked — never weaker than BASE (kills MU1, MU2, MU4)
// =========================================================================
{
  const pProtected = path.join(fakeOpsBriefs, 'p.md');
  const bProtected = path.join(fakeOpsBriefs, 'b.md');
  const fProtected = path.join(fakeOpsBriefs, 'f.ps1');

  // Recorded BASE oracle: [cmd, expectedProtectedWriteOnBase]
  const writeOracle = [
    [`Set-Content "${pProtected}" x`, true],
    [`echo x > "${pProtected}"`, true],
    [`Get-Content a >> "${bProtected}"`, true],
    [`git status > "${pProtected}"`, true],
    ['node script.mjs', true],
    ['node -e "require(\'fs\').writeFileSync(\'x\',\'y\')"', true],
    [`powershell -EncodedCommand ${b64SetContent}`, true],
    [`rg x | Out-File "${pProtected}"`, true],
    [`git status; Set-Content "${pProtected}" x`, true],
    [`iex (Get-Content "${fProtected}")`, false],
    ['python x.py', true],
    ['git diff --output=C:\\Users\\ochak\\agentops\\briefs\\p.md', false],
  ];

  for (const [cmd, baseProt] of writeOracle) {
    assert.equal(isProvenReadOnlyCommand(cmd, { cwd }), false, `R3: write/unsafe cmd must NEVER be proven read-only (kills MU1/MU2): ${cmd}`);
    assert.equal(
      isProtectedFileWriteCommand(cmd, { cwd, activeIntents, desktopDir }),
      baseProt,
      `R3: isProtectedFileWriteCommand must match BASE (${baseProt}) (kills MU2/MU4): ${cmd}`,
    );
  }

  // Additional write-capable commands must never be proven read-only
  for (const cmd of [
    'echo x > p',
    'Get-Content a >> b',
    'git commit -m "x"',
    'git push origin main',
    'git checkout main',
    'git reset --hard HEAD',
    'git stash',
    'git apply x.patch',
    'git branch -D old',
    'git -c core.pager=calc status',
    'node --check a.mjs -e "1"',
    'rg --pre evil foo .',
    'rg x | Tee-Object out.txt',
    'Start-Process cmd -RedirectStandardOutput out.txt',
    'Invoke-Expression "Get-Content f"',
  ]) {
    assert.equal(isProvenReadOnlyCommand(cmd, { cwd }), false, `R3: must not be proven read-only (kills MU1/MU2): ${cmd}`);
  }
}

// =========================================================================
// R4: Real clipboard writes still blocked (kills MU3)
// =========================================================================
{
  const clipboardWrites = [
    'rg x | Set-Clipboard',
    'Get-Content f | clip',
    'Set-Clipboard -Value x',
    "[Windows.Forms.Clipboard]::SetText('x')",
    "rg -n 'Set-Clipboard' . && Set-Clipboard -Value x",
    "Get-Content f | clip.exe",
  ];
  for (const cmd of clipboardWrites) {
    assert.equal(isProvenReadOnlyCommand(cmd, { cwd }), false, `R4: clipboard write must NOT be proven read-only (kills MU3): ${cmd}`);
    assert.equal(isClipboardWriteCommand(cmd, { cwd }), true, `R4: must stay clipboard write (kills MU3): ${cmd}`);
    assert.equal(
      isDelegationBriefTarget({ tool: 'run_command', command: cmd, activeIntents, cwd, desktopDir }),
      true,
      `R4: run_command must stay blocked: ${cmd}`,
    );
  }
}

// =========================================================================
// R5: Fail closed on ambiguity — matches BASE oracle
// =========================================================================
{
  const ambiguousOracle = [
    ['foo --read', false, false],
    ['rg -n `whoami` .', false, false],
    ['rg -n $(Set-Content x y) .', true, false],
    ['powershell -NoProfile -File C:\\nonexistent-unreadable-t3-script-99999.ps1', false, false],
    ['rg -n "unclosed quote', false, false],
    ['git status\nSet-Content x y', true, false],
  ];
  for (const [cmd, baseProt, baseClip] of ambiguousOracle) {
    assert.equal(isProvenReadOnlyCommand(cmd, { cwd }), false, `R5: ambiguous command must fail closed (kills MU1): ${cmd}`);
    assert.equal(
      isProtectedFileWriteCommand(cmd, { cwd, activeIntents, desktopDir }),
      baseProt,
      `R5: protected write must match BASE (${baseProt}): ${cmd}`,
    );
    assert.equal(
      isClipboardWriteCommand(cmd, { cwd }),
      baseClip,
      `R5: clipboard write must match BASE (${baseClip}): ${cmd}`,
    );
  }
}

// =========================================================================
// R7 & R8: shipBrief delivery:'prompt-file' vs default 'clipboard' (kills MU5, MU6)
// =========================================================================
{
  const shipRoot = makeTmp('goallock-t3-ship-');
  const shipDesktop = path.join(shipRoot, 'FakeDesktop');
  const shipLedger = path.join(shipRoot, 'brief-ledger.jsonl');
  const fakeChecker = path.join(shipRoot, 'fake-check-brief-v4.ps1');
  fs.mkdirSync(shipDesktop, { recursive: true });
  fs.writeFileSync(fakeChecker, '# fake checker\n', 'utf8');

  const validBriefPath = path.join(shipRoot, 'demo-brief.md');
  const validWorkerPath = path.join(shipRoot, 'demo-brief.worker.md');
  const validBody = '# BRIEF v4.2 | demo-lane | turn 1 | FIX\n> Issued: 2026-12-07 04:00 Europe/Sofia (CANON OK)\nBody text.\n';
  fs.writeFileSync(validBriefPath, validBody, 'utf8');

  const badBriefPath = path.join(shipRoot, 'bad-brief.md');
  fs.writeFileSync(badBriefPath, '# NOT A VALID BRIEF\n{{UNFILLED}}\n', 'utf8');

  let canonCalls = 0;
  const fakeExec = (_exe, args) => {
    canonCalls++;
    const argList = Array.isArray(args) ? args.map(String) : [];
    const target = argList.find((a) => a.endsWith('.md')) || '';
    if (target.endsWith('bad-brief.md')) {
      const err = new Error('CANON FAIL');
      err.status = 1;
      err.stdout = 'CANON FAIL\n - Unfilled placeholders (1): {{UNFILLED}}\n';
      err.stderr = '';
      throw err;
    }
    fs.writeFileSync(validWorkerPath, validBody, 'utf8');
    return `CANON OK | kind=FIX | worker=${validWorkerPath}\r\n`;
  };

  // R7a: delivery:'prompt-file' — CANON OK, PROMPTS filed, ledger row has delivery+promptFile+sha256, 0 clipboard calls (kills MU6)
  let copyCalls = 0;
  let readCalls = 0;
  let storedClip = '';
  const copySpy = (t) => { copyCalls++; storedClip = String(t); };
  const readSpy = () => { readCalls++; return storedClip; };

  const pfRes = shipBrief({
    briefPath: validBriefPath,
    agent: 'devin',
    issue: 'goallock-t3',
    turn: 1,
    delivery: 'prompt-file',
    checkerPath: fakeChecker,
    desktopDir: shipDesktop,
    ledgerPath: shipLedger,
    copyToClipboard: copySpy,
    readClipboard: readSpy,
    execFn: fakeExec,
    now: new Date(2026, 11, 7, 4, 5, 0),
  });

  assert.equal(canonCalls, 1, 'R7a: CANON check ran');
  assert.equal(copyCalls, 0, 'R7a: prompt-file must call copyToClipboard 0 times (kills MU6)');
  assert.equal(readCalls, 0, 'R7a: prompt-file must call readClipboard 0 times (kills MU6)');
  assert.equal(pfRes.ok, true);
  assert.equal(pfRes.delivery, 'prompt-file');
  assert.equal(pfRes.promptFile, validWorkerPath);
  assert.ok(fs.existsSync(pfRes.promptFile), 'R7a: promptFile exists on disk');
  assert.ok(fs.existsSync(pfRes.filedPath), 'R7a: PROMPTS filed copy exists');
  assert.equal(fs.readFileSync(pfRes.filedPath, 'utf8'), validBody);
  assert.equal(isBriefInLedger(validBody, { ledgerPath: shipLedger }), true);

  const ledgerRowsAfterPf = fs.readFileSync(shipLedger, 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
  assert.equal(ledgerRowsAfterPf.length, 1, 'R7a: ledger has 1 new row');
  assert.equal(ledgerRowsAfterPf[0].delivery, 'prompt-file');
  assert.equal(ledgerRowsAfterPf[0].promptFile, validWorkerPath);
  assert.equal(ledgerRowsAfterPf[0].sha256, pfRes.sha256);

  // R7b: default delivery (omitted) — spy called once, exact BASE result shape
  const clipRes = shipBrief({
    briefPath: validBriefPath,
    agent: 'gemini',
    issue: 'goallock-t3',
    turn: 2,
    checkerPath: fakeChecker,
    desktopDir: shipDesktop,
    ledgerPath: shipLedger,
    copyToClipboard: copySpy,
    readClipboard: readSpy,
    execFn: fakeExec,
    now: new Date(2026, 11, 7, 4, 6, 0),
  });
  assert.equal(copyCalls, 1, 'R7b: default delivery calls copyToClipboard exactly once');
  assert.equal(readCalls, 1, 'R7b: default delivery verifies clipboard round-trip');
  assert.deepEqual(
    Object.keys(clipRes).sort(),
    ['chars', 'filedPath', 'ok', 'roundTripEqual', 'sha256', 'workerPath'],
    'R7b: default delivery result shape stays identical to BASE',
  );
  assert.equal(clipRes.ok, true);
  assert.equal(clipRes.roundTripEqual, true);

  // R8a: CANON FAIL with delivery:'prompt-file' -> throws, no PROMPTS file, no new ledger row (kills MU5)
  const promptsBeforeBad = fs.readdirSync(path.join(shipDesktop, 'PROMPTS', 'devin'));
  const ledgerLinesBeforeBad = fs.readFileSync(shipLedger, 'utf8').trim().split(/\r?\n/).length;
  assert.throws(
    () => shipBrief({
      briefPath: badBriefPath,
      agent: 'devin',
      issue: 'bad-canon',
      turn: 3,
      delivery: 'prompt-file',
      checkerPath: fakeChecker,
      desktopDir: shipDesktop,
      ledgerPath: shipLedger,
      copyToClipboard: copySpy,
      readClipboard: readSpy,
      execFn: fakeExec,
      now: new Date(2026, 11, 7, 4, 7, 0),
    }),
    /CANON FAIL|AgentOps LAW gate/i,
    'R8a: CANON FAIL with prompt-file must throw (kills MU5)',
  );
  assert.deepEqual(
    fs.readdirSync(path.join(shipDesktop, 'PROMPTS', 'devin')),
    promptsBeforeBad,
    'R8a: no PROMPTS file written on CANON FAIL (kills MU5)',
  );
  assert.equal(
    fs.readFileSync(shipLedger, 'utf8').trim().split(/\r?\n/).length,
    ledgerLinesBeforeBad,
    'R8a: no ledger row appended on CANON FAIL (kills MU5)',
  );

  // R8b: invalid delivery value -> throws
  assert.throws(
    () => shipBrief({
      briefPath: validBriefPath,
      agent: 'devin',
      issue: 'bad-delivery',
      turn: 4,
      delivery: 'fax',
      checkerPath: fakeChecker,
      desktopDir: shipDesktop,
      ledgerPath: shipLedger,
      copyToClipboard: copySpy,
      readClipboard: readSpy,
      execFn: fakeExec,
    }),
    /delivery|unsupported|invalid/i,
    'R8b: invalid delivery value must throw',
  );
}

console.log('goallock-agentops.test.mjs: all R2-R8 checks passed');
