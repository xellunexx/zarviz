// Regression tests for LAW gate fixes (AC1: defaultReadClipboard trailing newline; AC2: PowerShell scripts under agentops/briefs and agentops/lanes).
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const modUrl = (name, qs = '') => `${pathToFileURL(path.join(sidecarDir, name)).href}${qs}`;

const tmpHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-law-gate-fix-')));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
process.env.JARVIS_DATA_DIR = path.join(tmpHome, 'data-root');
process.env.JARVIS_HANDS = path.join(tmpHome, 'jarvis-hands-dummy.exe');
delete process.env.JARVIS_SKILLS_DIR;
process.on('exit', () => { try { fs.rmSync(tmpHome, { recursive: true, force: true, maxRetries: 5 }); } catch {} });

const agentops = await import(modUrl('agentops.mjs'));
const toolsMod = await import(modUrl('tools.mjs', '?lawfix=1'));

const fakeDesktopDir = path.join(tmpHome, 'FakeDesktop');
const fakeLedgerPath = path.join(tmpHome, 'data-root', 'Jarvis', 'Data', 'brief-ledger.jsonl');
const fakeCheckerPath = path.join(tmpHome, 'fake-check-brief-v4.ps1');
fs.mkdirSync(path.dirname(fakeLedgerPath), { recursive: true });
fs.mkdirSync(fakeDesktopDir, { recursive: true });
fs.writeFileSync(fakeCheckerPath, '# fake checker stub\n', 'utf8');

let activeIntents = [];
let fakeClipboardText = '';

function makeToolHarness() {
  const created = toolsMod.createTools({
    allowActions: () => true,
    skipAllow: () => true,
    ask: async () => 'yes',
    openUrl: async () => {},
    userName: 'Xel',
    workdir: tmpHome,
    readOnly: () => [],
    focus: { start: () => {}, stop: () => {} },
    jobs: { changed: () => {}, run: async () => {} },
    skills: { changed: () => {} },
    hands: {
      act: async () => ({ window: { id: 1, app: 'Antigravity', title: 'Chat' }, done: ['typed'] }),
      read: async () => ({ window: { id: 1, app: 'Antigravity', title: 'Chat' }, controls: [], texts: [] }),
    },
    getActiveIntents: () => activeIntents,
    recordGateResult: () => {},
    briefGate: {
      checkerPath: fakeCheckerPath,
      ledgerPath: fakeLedgerPath,
      desktopDir: fakeDesktopDir,
      copyToClipboard: (t) => { fakeClipboardText = String(t); },
      readClipboard: () => fakeClipboardText,
    },
  });
  return (name) => created.tools.find((t) => t.name === name);
}

const results = [];
async function runTest(name, fn) {
  try {
    await fn();
    results.push({ name, ok: true });
    console.log(`PASS: ${name}`);
  } catch (err) {
    results.push({ name, ok: false, err });
    console.error(`FAIL: ${name}: ${err?.message || err}`);
  }
}

// AC1: defaultReadClipboard strips exactly one trailing PowerShell line break.
await runTest('AC1 defaultReadClipboard strips exactly one trailing line break', () => {
  assert.equal(typeof agentops.defaultReadClipboard, 'function', 'defaultReadClipboard must be exported');
  assert.equal(agentops.defaultReadClipboard(() => 'abc\r\n'), 'abc', 'abc\\r\\n -> abc');
  assert.equal(agentops.defaultReadClipboard(() => 'abc\n\r\n'), 'abc\n', 'abc\\n\\r\\n -> abc\\n');
  assert.equal(agentops.defaultReadClipboard(() => 'abc'), 'abc', 'abc -> abc');
  assert.equal(agentops.defaultReadClipboard(() => 'abc\n'), 'abc', 'abc\\n -> abc');
  assert.equal(agentops.defaultReadClipboard(() => ''), '', 'empty -> empty');
});

// AC1 (integration): shipBrief round-trip passes when PowerShell Get-Clipboard appends \r\n,
// and still fails strictly when clipboard content has an extra newline or mismatch.
await runTest('AC1 shipBrief round-trip with defaultReadClipboard and strict compare', () => {
  const briefPath = path.join(tmpHome, 'ship-test-brief.md');
  const workerPath = path.join(tmpHome, 'ship-test-brief.worker.md');
  const workerBody = '# BRIEF v4.2 | test-lane | turn 1 | FIX\nBody line\n';
  fs.writeFileSync(briefPath, workerBody, 'utf8');

  let stored = '';
  const fakeExec = (_exe, args) => {
    const joined = Array.isArray(args) ? args.join(' ') : String(args || '');
    if (joined.includes('Get-Clipboard')) return `${stored}\r\n`;
    fs.writeFileSync(workerPath, workerBody, 'utf8');
    return `CANON OK | kind=FIX | worker=${workerPath}\r\n`;
  };

  const shipped = agentops.shipBrief({
    briefPath,
    agent: 'gemini',
    issue: 'clipfix',
    turn: 1,
    checkerPath: fakeCheckerPath,
    desktopDir: fakeDesktopDir,
    ledgerPath: fakeLedgerPath,
    copyToClipboard: (t) => { stored = String(t); },
    execFn: fakeExec,
  });
  assert.equal(shipped.ok, true, 'shipBrief succeeds when Get-Clipboard appends one \\r\\n');

  // Strict compare in shipBrief must still fail if clipboard truly has an extra blank line.
  const doubleNewlineExec = (_exe, args) => {
    const joined = Array.isArray(args) ? args.join(' ') : String(args || '');
    if (joined.includes('Get-Clipboard')) return `${stored}\r\n\r\n`;
    fs.writeFileSync(workerPath, workerBody, 'utf8');
    return `CANON OK | kind=FIX | worker=${workerPath}\r\n`;
  };
  assert.throws(
    () => agentops.shipBrief({
      briefPath,
      agent: 'gemini',
      issue: 'clipfix-strict',
      turn: 1,
      checkerPath: fakeCheckerPath,
      desktopDir: fakeDesktopDir,
      ledgerPath: fakeLedgerPath,
      copyToClipboard: (t) => { stored = String(t); },
      execFn: doubleNewlineExec,
    }),
    /ROUNDTRIP_EQUAL=False|round-trip/i,
    'shipBrief compare stays strict when clipboard has an extra newline beyond PowerShell terminator',
  );
});

// AC2 (allow): plain .ps1/.psm1/.psd1 writes/edits under agentops\briefs or agentops\lanes are allowed during delegation_prompt.
await runTest('AC2 allow plain .ps1/.psm1/.psd1 under agentops/briefs and agentops/lanes during delegation_prompt', async () => {
  const tool = makeToolHarness();
  activeIntents = ['delegation_prompt'];
  const scriptBody = 'param([string]$Name)\nWrite-Output "Hello $Name"\n';
  const scriptPaths = [
    path.join(tmpHome, 'agentops', 'briefs', 'helper.ps1'),
    path.join(tmpHome, 'agentops', 'briefs', 'mod.psm1'),
    path.join(tmpHome, 'agentops', 'briefs', 'manifest.psd1'),
    path.join(tmpHome, 'agentops', 'lanes', 'x', 'scripts', 'run.ps1'),
    path.join(tmpHome, 'agentops', 'lanes', 'x', 'nested', 'UPPER.PS1'),
  ];
  for (const p of scriptPaths) {
    const writeRes = await tool('write_file').execute({ path: p, content: scriptBody });
    assert.match(writeRes, /Wrote /, `AC2 allow write_file for ${p}`);
    assert.equal(fs.existsSync(p), true, `AC2 file exists after write: ${p}`);

    const editRes = await tool('edit_file').execute({
      path: p,
      old_text: 'Hello $Name',
      new_text: 'Updated $Name',
    });
    assert.match(editRes, /Edited|Updated|Replaced/i, `AC2 allow edit_file for ${p}`);
    assert.ok(fs.readFileSync(p, 'utf8').includes('Updated $Name'), `AC2 edit persisted: ${p}`);
  }
});

// AC2 (block): a .ps1/.psm1/.psd1 whose text starts with "# BRIEF v4" is still blocked during delegation_prompt.
await runTest('AC2 block .ps1/.psm1/.psd1 starting with # BRIEF v4 during delegation_prompt', async () => {
  const tool = makeToolHarness();
  activeIntents = ['delegation_prompt'];
  const disguisedBrief = '# BRIEF v4.2 | sneaky | turn 1 | FIX\nNot a valid canon brief.\n';
  const disguisedPaths = [
    path.join(tmpHome, 'agentops', 'briefs', 'disguised.ps1'),
    path.join(tmpHome, 'agentops', 'lanes', 'x', 'disguised.psm1'),
    path.join(tmpHome, 'agentops', 'lanes', 'x', 'disguised.psd1'),
  ];
  for (const p of disguisedPaths) {
    await assert.rejects(
      () => tool('write_file').execute({ path: p, content: disguisedBrief }),
      /AgentOps LAW gate|CANON FAIL/i,
      `AC2 block write_file for disguised brief script ${p}`,
    );
    assert.equal(fs.existsSync(p), false, `AC2 blocked disguised script not written: ${p}`);

    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, 'seed\n', 'utf8');
    await assert.rejects(
      () => tool('edit_file').execute({ path: p, old_text: 'seed', new_text: disguisedBrief }),
      /AgentOps LAW gate|CANON FAIL/i,
      `AC2 block edit_file for disguised brief script ${p}`,
    );
  }
});

// Prose guard: .md, .txt, extensionless, MixedCase.TxT under agentops/briefs and agentops/lanes remain blocked.
await runTest('AC2/AC3 prose files (.md, .txt, extensionless, MixedCase.TxT) stay blocked during delegation_prompt', async () => {
  const tool = makeToolHarness();
  activeIntents = ['delegation_prompt'];
  const prose = 'Non-canon delegation prose '.repeat(20);
  const prosePaths = [
    path.join(tmpHome, 'agentops', 'lanes', 'x', 'brief.md'),
    path.join(tmpHome, 'agentops', 'lanes', 'x', 'brief.txt'),
    path.join(tmpHome, 'agentops', 'lanes', 'x', 'brief_noext'),
    path.join(tmpHome, 'agentops', 'lanes', 'x', 'nested', 'MixedCase.TxT'),
    path.join(tmpHome, 'agentops', 'briefs', 'draft.txt'),
    path.join(tmpHome, 'agentops', 'briefs', 'nested', 'noext'),
  ];
  for (const p of prosePaths) {
    await assert.rejects(
      () => tool('write_file').execute({ path: p, content: prose }),
      /AgentOps LAW gate|CANON FAIL/i,
      `Prose write_file stays blocked: ${p}`,
    );
  }
});

const failed = results.filter((r) => !r.ok);
if (failed.length > 0) {
  console.error(`law-gate-fix tests: ${results.length - failed.length} passed, ${failed.length} failed`);
  process.exit(1);
}
console.log(`law-gate-fix tests: all ${results.length} passed`);
