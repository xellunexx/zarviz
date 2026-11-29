// Jarvis's hard blocks inside a Claude Code run (ccguard.mjs): Claude Code's own permission rules decide what it may
// do, but reading secrets, writing into Jarvis's own folders and the never-run coding-tool commands stay refused at
// every access level, through a PreToolUse hook (hooks run in every permission mode). Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { guardClaudeTool, preToolUseHook } from '../ccguard.mjs';

const T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ccguard-')));
try {
  const home = path.join(T, 'home'), project = path.join(T, 'lab', 'app'), data = path.join(home, 'Jarvis', 'Data');
  for (const d of [project, data, path.join(home, '.ssh')]) fs.mkdirSync(d, { recursive: true });
  const OWN = 'OWN DATA';
  const opts = { home, cwd: project, readOnly: [{ path: data, why: OWN }] };
  const g = (name, input) => guardClaudeTool(name, input, opts);
  const slashed = (p) => p.split(path.sep).join('/');

  // Secrets are never read, by any tool that takes a path.
  assert.match(g('Read', { file_path: path.join(home, '.ssh', 'id_rsa') }) ?? '', /passwords or keys/);
  assert.match(g('Grep', { pattern: 'x', path: path.join(home, '.ssh') }) ?? '', /passwords or keys/);
  // Jarvis's own folders are never written, with that folder's own reason.
  for (const [name, key] of [['Write', 'file_path'], ['Edit', 'file_path'], ['MultiEdit', 'file_path'], ['NotebookEdit', 'notebook_path']]) {
    assert.equal(g(name, { [key]: path.join(data, 'settings.json') }), OWN, `${name} into Jarvis's settings`);
  }
  // A relative path is taken from the folder the run works in.
  assert.equal(g('Write', { file_path: 'notes.md' }), null, 'a relative path in the project');
  // Commands: only what classifyCommand blocks is refused (what it would merely ask about is Claude Code's call).
  assert.match(g('Bash', { command: 'claude auth logout' }) ?? '', /never run it/);
  assert.match(g('PowerShell', { command: 'antigravity-ide tunnel' }) ?? '', /never run it/);
  assert.equal(g('Bash', { command: `node -e "require('fs').writeFileSync('${slashed(data)}/x.json', '')"` }), OWN, 'code naming a locked folder');
  assert.equal(g('Bash', { command: 'npm test' }), null, 'an ordinary command');
  assert.equal(g('Bash', { command: 'rm -rf build' }), null, 'one classifyCommand would ask about: not ours to refuse');
  // Allowed: the project's own files; tools that take no path; tools Jarvis doesn't know.
  assert.equal(g('Edit', { file_path: path.join(project, 'src', 'a.js') }), null);
  assert.equal(g('Grep', { pattern: 'x', path: project }), null);
  assert.equal(g('WebSearch', { query: 'x' }), null);
  assert.equal(g('SomeMcpTool', { anything: 1 }), null);

  // The SDK hook: deny with the reason, or nothing; a crash in the guard blocks the call instead of letting it through.
  const [matcher] = preToolUseHook(opts);
  assert.equal(matcher.onFailure, 'block');
  const deny = await matcher.hooks[0]({ hook_event_name: 'PreToolUse', tool_name: 'Write', tool_input: { file_path: path.join(data, 'x') }, tool_use_id: 't1' }, 't1', { signal: new AbortController().signal });
  assert.deepEqual(deny, { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: OWN } });
  const pass = await matcher.hooks[0]({ hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: 'npm test' }, tool_use_id: 't2' }, 't2', { signal: new AbortController().signal });
  assert.deepEqual(pass, {});
} finally { fs.rmSync(T, { recursive: true, force: true }); }
console.log('ccguard ok');
