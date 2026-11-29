// The coding tools on this computer (codetools.mjs): the user's own Claude Code and whether it's signed in, and
// Antigravity's command line. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { findAntigravity, findClaudeCode, parseAuthStatus } from '../codetools.mjs';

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
