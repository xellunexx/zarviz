// Claude Code with its own tools (the claude_code agent type): the SDK options for a run, and which folders Claude
// Code already trusts. The brain route (sdkOptions, Sign in with Claude) is untouched. Run: npm test
import assert from 'node:assert/strict';
import { ownSdkOptions, trustedByClaudeCode } from '../claudecode.mjs';

const bridge = { config: { type: 'sdk', name: 'gg' }, allowedTools: () => ['mcp__gg__plan', 'mcp__gg__finish'] };
const guard = [{ onFailure: 'block', hooks: [async () => ({})] }];
const base = { cwd: 'C:/lab/app', append: 'Report with finish.', bridge, guard, trusted: false, executable: 'C:/Users/k/.local/bin/claude.exe' };
const allow = (o, name) => o.canUseTool(name, { x: 1 }, { signal: new AbortController().signal });

// Edit files: edits go through by themselves, the shell tools are refused.
{
  const o = ownSdkOptions({ ...base, access: 'edit' });
  assert.equal(o.permissionMode, 'acceptEdits');
  assert.notEqual(o.allowDangerouslySkipPermissions, true);
  for (const t of ['Bash', 'PowerShell', 'BashOutput', 'KillShell', 'KillBash']) assert.equal((await allow(o, t)).behavior, 'deny', t);
  for (const t of ['Edit', 'Write', 'WebFetch', 'Task', 'mcp__figma__get_file']) assert.deepEqual(await allow(o, t), { behavior: 'allow', updatedInput: { x: 1 } }, t);
}
// Full access: every permission check skipped (Jarvis's hard blocks still run as the hook).
{
  const o = ownSdkOptions({ ...base, access: 'full' });
  assert.equal(o.permissionMode, 'bypassPermissions');
  assert.equal(o.allowDangerouslySkipPermissions, true);
}
// Both: Claude Code's own tools and prompt, the user's settings, Jarvis's plan and finish, the guard.
for (const access of ['edit', 'full']) {
  const o = ownSdkOptions({ ...base, access });
  assert.deepEqual(o.tools, { type: 'preset', preset: 'claude_code' });
  assert.deepEqual(o.systemPrompt, { type: 'preset', preset: 'claude_code', append: 'Report with finish.' });
  assert.equal(o.hooks.PreToolUse, guard);
  assert.deepEqual(o.mcpServers, { gg: bridge.config });
  assert.ok(o.allowedTools.includes('mcp__gg__finish'));
  assert.equal(o.cwd, 'C:/lab/app');
  assert.equal(o.pathToClaudeCodeExecutable, base.executable);
  assert.deepEqual(o.settingSources, ['user'], 'an untrusted folder: only the user settings');
  assert.equal('model' in o, false, "Claude Code's own default model");
}
assert.deepEqual(ownSdkOptions({ ...base, access: 'edit', trusted: true }).settingSources, ['user', 'project', 'local'], 'a trusted folder: its settings too');
assert.equal(ownSdkOptions({ ...base, access: 'edit', model: 'claude-sonnet-5-5' }).model, 'claude-sonnet-5-5');
// Its own sign-in: no key or config folder from Jarvis's environment reaches it.
{
  const saved = { ...process.env };
  Object.assign(process.env, { ANTHROPIC_API_KEY: 'sk-test', ANTHROPIC_AUTH_TOKEN: 't', CLAUDE_CODE_OAUTH_TOKEN: 'o', CLAUDE_CONFIG_DIR: 'C:/x', PATH_TEST: 'kept' });
  try {
    const env = ownSdkOptions({ ...base, access: 'edit' }).env;
    for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR']) assert.equal(k in env, false, k);
    assert.equal(env.PATH_TEST, 'kept');
  } finally { for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); }
}

// Trust, as Claude Code records it in ~/.claude.json (keys with / separators, in their own letter case).
{
  const j = { projects: { 'C:/lab/app': { hasTrustDialogAccepted: true }, 'C:/lab/other': { hasTrustDialogAccepted: false }, '/Users/k/site': { hasTrustDialogAccepted: true } } };
  assert.equal(trustedByClaudeCode('c:\\lab\\app\\', j, 'win32'), true, 'backslashes, a trailing one, other case');
  assert.equal(trustedByClaudeCode('C:/lab/other', j, 'win32'), false);
  assert.equal(trustedByClaudeCode('C:/lab/new', j, 'win32'), false);
  assert.equal(trustedByClaudeCode('/Users/k/site', j, 'darwin'), true);
  assert.equal(trustedByClaudeCode('/users/k/site', j, 'linux'), false, 'case counts where the disk says it does');
  assert.equal(trustedByClaudeCode('C:/lab/app', null, 'win32'), false);
}
// A run through ClaudeCodeAgent with `own`: these options reach the SDK, and the run's cost comes out with its end.
{
  const { ClaudeCodeAgent } = await import('../claudecode.mjs');
  const { agentEvents } = await import('../agentstream.mjs');
  let seen = null;
  const query = ({ options }) => {
    seen = options;
    const it = (async function* () { yield { type: 'result', subtype: 'success', is_error: false, result: 'Done.', total_cost_usd: 0.0123, session_id: 's1' }; })();
    return Object.assign(it, { interrupt: async () => {}, close: () => {} });
  };
  const a = new ClaudeCodeAgent({ model: undefined, system: 'Report with finish.', tools: [], executable: base.executable, cwd: 'C:/lab/app', query, own: { access: 'full', trusted: false, guard } });
  const events = [];
  for await (const e of agentEvents(a.prompt('Fix the build.'))) events.push(e);
  assert.equal(seen.permissionMode, 'bypassPermissions', 'the own options were used');
  assert.deepEqual(seen.tools, { type: 'preset', preset: 'claude_code' });
  assert.equal(events.at(-1).type, 'agent_done');
  assert.equal(events.at(-1).costUsd, 0.0123, 'the cost comes out with the end');
}
// Review fixes (29 Nov). Tools refused outright, not only asked about: an allow rule in the user's or a trusted
// project's settings would let them past canUseTool. Edit files: the shell tools and Monitor; both levels: the tools
// that schedule work for after the run.
{
  const later = ['CronCreate', 'CronDelete', 'RemoteTrigger', 'ScheduleWakeup'];
  const e = ownSdkOptions({ ...base, access: 'edit' }), f = ownSdkOptions({ ...base, access: 'full' });
  for (const t of ['Bash', 'PowerShell', 'Monitor', ...later]) assert.ok(e.disallowedTools.includes(t), `edit: ${t}`);
  for (const t of later) assert.ok(f.disallowedTools.includes(t), `full: ${t}`);
  assert.ok(!f.disallowedTools.includes('Bash'), 'full access keeps the shell');
  assert.equal((await allow(e, 'Monitor')).behavior, 'deny');
  assert.equal(ownSdkOptions({ ...base, access: 'edit', resume: 's9' }).resume, 's9', 'a session to carry on');
}
// A second turn of the same run (a message sent to it, or the nudge to call finish) carries on in the same session.
{
  const { ClaudeCodeAgent } = await import('../claudecode.mjs');
  const { agentEvents } = await import('../agentstream.mjs');
  const seen = [];
  const query = ({ options }) => {
    seen.push(options);
    const it = (async function* () {
      yield { type: 'system', subtype: 'init', session_id: 'sess-1' };
      yield { type: 'assistant', parent_tool_use_id: null, message: { id: `m${seen.length}`, model: 'm', content: [{ type: 'text', text: 'ok' }] } };
      yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: 'sess-1' };
    })();
    return Object.assign(it, { interrupt: async () => {}, close: () => {} });
  };
  const a = new ClaudeCodeAgent({ system: 'Report with finish.', tools: [], executable: base.executable, cwd: 'C:/lab/app', query, own: { access: 'edit', trusted: false, guard } });
  for await (const _ of agentEvents(a.prompt('Fix the build.'))) { /* drain */ }
  for await (const _ of agentEvents(a.prompt('(Message from the user while you work: also fix the docs)'))) { /* drain */ }
  assert.equal(seen.length, 2);
  assert.equal(seen[0].resume, undefined, 'the first turn starts a session');
  assert.equal(seen[1].resume, 'sess-1', 'the second carries on in it');
}
console.log('claude code own tools ok');
