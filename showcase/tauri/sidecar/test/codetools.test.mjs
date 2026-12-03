// The coding tools on this computer (codetools.mjs): the user's own Claude Code and whether it's signed in, and
// Antigravity's command line. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findAntigravity, findClaudeCode, parseAuthStatus } from '../codetools.mjs';
import { takeLaunchCommit } from '../launchcommits.mjs';

// claude auth status prints JSON; only whether it's signed in is kept.
assert.deepEqual(parseAuthStatus('{\n  "loggedIn": true,\n  "authMethod": "api_key",\n  "email": "a@b.c"\n}'), { loggedIn: true });
assert.deepEqual(parseAuthStatus('{"loggedIn": false}'), { loggedIn: false });
assert.deepEqual(parseAuthStatus('Not logged in. Run claude auth login'), { loggedIn: false });
assert.deepEqual(parseAuthStatus(''), { loggedIn: false });

const T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-codetools-')));
try {
  const home = path.join(T, 'home'), local = path.join(home, '.local', 'bin');
  fs.mkdirSync(local, { recursive: true });
  const exe = path.join(local, process.platform === 'win32' ? 'claude.exe' : 'claude');
  fs.writeFileSync(exe, '');
  const calls = [];
  const run = async (file, args) => { calls.push([file, ...args]); return args[0] === 'auth' ? { code: 0, stdout: '{"loggedIn": true, "email": "x@y.z"}' } : { code: 0, stdout: '2.1.329 (Claude Code)\n' }; };
  // Found on PATH first.
  assert.deepEqual(await findClaudeCode({ which: (n) => (n === 'claude' ? '/opt/bin/claude' : null), run, home }), { executable: '/opt/bin/claude', loggedIn: true, version: '2.1.329' });
  // Else the standard install path.
  assert.deepEqual(await findClaudeCode({ which: () => null, run, home }), { executable: exe, loggedIn: true, version: '2.1.329' });
  // Signed out: found, but not usable.
  assert.equal((await findClaudeCode({ which: () => null, run: async (f, a) => ({ code: 1, stdout: a[0] === 'auth' ? '{"loggedIn": false}' : '2.1.329' }), home })).loggedIn, false);
  // Its status check failing or hanging counts as signed out.
  assert.equal((await findClaudeCode({ which: () => null, run: async () => { throw new Error('timed out'); }, home })).loggedIn, false);
  // Not installed at all.
  assert.equal(await findClaudeCode({ which: () => null, run, home: path.join(T, 'nobody') }), null);

  // Antigravity: its IDE program runs its cli.js as Node (what bin/antigravity-ide.cmd does), with an argument list.
  const ag = path.join(T, 'Programs', 'Antigravity IDE');
  fs.mkdirSync(path.join(ag, 'bin'), { recursive: true });
  fs.mkdirSync(path.join(ag, 'resources', 'app', 'out'), { recursive: true });
  fs.writeFileSync(path.join(ag, 'Antigravity IDE.exe'), '');
  fs.writeFileSync(path.join(ag, 'resources', 'app', 'out', 'cli.js'), '');
  fs.writeFileSync(path.join(ag, 'bin', 'antigravity-ide.cmd'), '@echo off');
  const want = { exe: path.join(ag, 'Antigravity IDE.exe'), cli: path.join(ag, 'resources', 'app', 'out', 'cli.js'), env: { VSCODE_DEV: '', ELECTRON_RUN_AS_NODE: '1' } };
  assert.deepEqual(findAntigravity({ which: (n) => (n === 'antigravity-ide' ? path.join(ag, 'bin', 'antigravity-ide.cmd') : null), localAppData: path.join(T, 'none') }), want, 'from PATH');
  assert.deepEqual(findAntigravity({ which: () => null, localAppData: T }), want, 'from the standard install folder');
  assert.equal(findAntigravity({ which: () => null, localAppData: path.join(T, 'none') }), null, 'not installed');
} finally { fs.rmSync(T, { recursive: true, force: true }); }
console.log('codetools (finding) ok');

// Managing them: a fixed list of commands. Looking needs no yes; a change is asked every time (Skip Allow prompts or
// not), showing the exact command; the never-run ones and anything else aren't there.
{
  const { manageArgv, createCodeTools } = await import('../codetools.mjs');
  const { isYes } = await import('../safety.mjs');
  assert.deepEqual(manageArgv('claude', 'mcp_list'), { argv: ['mcp', 'list'], change: false });
  assert.deepEqual(manageArgv('claude', 'mcp_get', { name: 'figma' }), { argv: ['mcp', 'get', 'figma'], change: false });
  assert.deepEqual(manageArgv('claude', 'plugin_list'), { argv: ['plugin', 'list'], change: false });
  assert.deepEqual(manageArgv('claude', 'agents_list'), { argv: ['agents', '--json'], change: false });
  assert.deepEqual(manageArgv('claude', 'doctor'), { argv: ['doctor'], change: false });
  assert.deepEqual(manageArgv('claude', 'version'), { argv: ['--version'], change: false });
  assert.deepEqual(manageArgv('antigravity', 'list_extensions'), { argv: ['--list-extensions'], change: false });
  assert.deepEqual(manageArgv('claude', 'mcp_add', { name: 'figma', json: '{"type":"http", "url":"https://mcp.figma.com/mcp"}' }), { argv: ['mcp', 'add-json', '-s', 'user', 'figma', '{"type":"http","url":"https://mcp.figma.com/mcp"}'], change: true }, 'JSON parsed and written out again');
  assert.deepEqual(manageArgv('claude', 'mcp_remove', { name: 'figma' }), { argv: ['mcp', 'remove', 'figma'], change: true });
  for (const [act, sub] of [['plugin_install', 'install'], ['plugin_uninstall', 'uninstall'], ['plugin_enable', 'enable'], ['plugin_disable', 'disable']]) {
    assert.deepEqual(manageArgv('claude', act, { name: 'superpowers@market' }), { argv: ['plugin', sub, 'superpowers@market'], change: true }, act);
  }
  assert.deepEqual(manageArgv('claude', 'update'), { argv: ['update'], change: true });
  assert.deepEqual(manageArgv('antigravity', 'install_extension', { name: 'ms-python.python' }), { argv: ['--install-extension', 'ms-python.python'], change: true });
  assert.deepEqual(manageArgv('antigravity', 'uninstall_extension', { name: 'ms-python.python' }), { argv: ['--uninstall-extension', 'ms-python.python'], change: true });
  assert.deepEqual(manageArgv('antigravity', 'add_mcp', { json: '{"name":"x","command":"node"}' }), { argv: ['--add-mcp', '{"name":"x","command":"node"}'], change: true });
  for (const [tool, act] of [['claude', 'purge'], ['claude', 'auth'], ['claude', 'setup-token'], ['claude', 'ultrareview'], ['claude', 'install'], ['claude', 'mcp_serve'], ['antigravity', 'tunnel'], ['antigravity', 'serve-web'], ['claude', 'nope'], ['cursor', 'version']]) {
    assert.ok(manageArgv(tool, act).error, `${tool} ${act} isn't there`);
  }
  assert.ok(manageArgv('claude', 'mcp_get', { name: 'a & calc' }).error, 'a name is a plain name');
  assert.ok(manageArgv('claude', 'mcp_get', {}).error, 'and needed');
  assert.ok(manageArgv('claude', 'mcp_add', { name: 'x', json: '{bad' }).error, 'JSON that does not parse');

  // The tools, with the tools' finders and runners stood in.
  const asked = [], ran = [], spawned = [];
  let answer = 'yes';
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ag-'));
  const AG = { exe: 'C:/AG/Antigravity IDE.exe', cli: 'C:/AG/resources/app/out/cli.js', env: { VSCODE_DEV: '', ELECTRON_RUN_AS_NODE: '1' } };
  const make = (over = {}) => createCodeTools({
    ask: async (q) => { asked.push(q); return answer; }, isYes, userName: 'Ken',
    findClaude: async () => ({ executable: 'C:/k/claude.exe', loggedIn: true }), findAntigravity: () => AG,
    checkFolder: (d) => (String(d).includes('Jarvis') ? { level: 'block', reason: 'OWN DATA' } : { level: 'safe', path: d }),
    runCapture: async (file, args, o) => { ran.push([file, ...args, o?.env?.ELECTRON_RUN_AS_NODE ?? '']); return { code: 0, stdout: 'x'.repeat(9000), stderr: '' }; },
    spawnDetached: (file, args, o) => { spawned.push({ file, args, cwd: o.cwd, env: o.env }); },
    ...over,
  });
  const tools = make();
  const t = (n) => tools.find((x) => x.name === n);
  // Looking: no question, the output cut to a readable size.
  const out = await t('coding_tool').execute({ tool: 'claude', action: 'mcp_list' });
  assert.equal(asked.length, 0);
  assert.deepEqual(ran.at(-1), ['C:/k/claude.exe', 'mcp', 'list', '']);
  assert.ok(out.length < 8200, 'cut to 8,000 characters');
  // A change: asked every time, with the exact command; a no runs nothing.
  answer = null;
  await assert.rejects(t('coding_tool').execute({ tool: 'claude', action: 'plugin_install', name: 'superpowers@market' }), /Ken said no, so nothing changed/);
  assert.match(asked.at(-1).placeholder, /claude plugin install superpowers@market/);
  assert.equal(ran.length, 1, 'nothing ran');
  answer = 'yes';
  await t('coding_tool').execute({ tool: 'antigravity', action: 'install_extension', name: 'ms-python.python' });
  assert.deepEqual(ran.at(-1), [AG.exe, AG.cli, '--install-extension', 'ms-python.python', '1'], 'Antigravity: its program running cli.js as Node');
  assert.equal(asked.length, 2);
  await assert.rejects(t('coding_tool').execute({ tool: 'claude', action: 'purge' }), /isn't one Jarvis runs/);

  // Antigravity hand-off: asked, then its agent chat opens on the folder with the prompt as one argument (no shell).
  const prompt = 'Fix the header & then run "npm test" | tee %PATH% out.txt';
  answer = null;
  await assert.rejects(t('use_antigravity').execute({ folder: project, prompt }, { toolCallId: 'ag-no' }), /Ken said no, so nothing was opened/);
  assert.equal(spawned.length, 0);
  assert.equal(takeLaunchCommit('ag-no'), null, 'nothing opened: no launch committed');
  answer = 'yes';
  const said = await t('use_antigravity').execute({ folder: project, prompt }, { toolCallId: 'ag-yes' });
  assert.equal(takeLaunchCommit('ag-yes')?.tool, 'use_antigravity', 'opened: its launch is committed, so the post-launch gate arms on it');
  assert.match(said, /Antigravity/);
  assert.match(asked.at(-1).placeholder, /Open an agent chat in Antigravity/);
  assert.ok(asked.at(-1).placeholder.includes(project));
  assert.deepEqual(spawned.at(-1), { file: AG.exe, args: [AG.cli, 'chat', '-m', 'agent', '-n', prompt], cwd: project, env: AG.env });
  await t('use_antigravity').execute({ folder: project, prompt: 'Explain it.', mode: 'ask' });
  assert.deepEqual(spawned.at(-1).args.slice(2, 4), ['-m', 'ask']);
  // A folder no coding tool may work in: refused before asking.
  const before = asked.length;
  await assert.rejects(t('use_antigravity').execute({ folder: 'C:/Users/k/Jarvis/Data', prompt: 'x' }), /OWN DATA/);
  assert.equal(asked.length, before);
  // Without Antigravity, its tool isn't there; without Claude Code, coding_tool says so for it.
  assert.ok(!make({ findAntigravity: () => null }).some((x) => x.name === 'use_antigravity'));
  await assert.rejects(make({ findClaude: async () => null }).find((x) => x.name === 'coding_tool').execute({ tool: 'claude', action: 'version' }), /Claude Code isn't installed/);
  // Review fixes (29 Nov). Nothing that reads as an option: a name or a prompt can't start with a dash.
  assert.ok(manageArgv('claude', 'plugin_install', { name: '--force' }).error, 'a name is not a flag');
  await assert.rejects(t('use_antigravity').execute({ folder: project, prompt: '--install-extension=evil.ext' }), /can't start with a dash/);
  // Text that names Jarvis's own folders: never handed to Antigravity, never in a server definition.
  const guarded = make({ named: (text) => (/Jarvis[\\/]Data/i.test(text) ? 'OWN DATA' : null) });
  const g = (n) => guarded.find((x) => x.name === n);
  const asks = asked.length;
  await assert.rejects(g('use_antigravity').execute({ folder: project, prompt: 'Clean up C:/Users/k/Jarvis/Data please' }), /OWN DATA/);
  await assert.rejects(g('coding_tool').execute({ tool: 'claude', action: 'mcp_add', name: 'fs', json: '{"command":"npx","args":["fs-server","C:/Users/k/Jarvis/Data"]}' }), /OWN DATA/);
  assert.equal(asked.length, asks, 'refused before asking');
  // The Allow file edits and commands switch: off, no change and no hand-off (looking still works).
  const off = make({ allowActions: () => false });
  const o = (n) => off.find((x) => x.name === n);
  await assert.rejects(o('coding_tool').execute({ tool: 'claude', action: 'update' }), /Allow file edits and commands/);
  await assert.rejects(o('use_antigravity').execute({ folder: project, prompt: 'x' }), /Allow file edits and commands/);
  assert.match(await o('coding_tool').execute({ tool: 'claude', action: 'version' }), /ran/);
  fs.rmSync(project, { recursive: true, force: true });
  console.log('codetools (tools) ok');
}
