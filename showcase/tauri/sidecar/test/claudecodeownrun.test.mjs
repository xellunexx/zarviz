// The runner's side of a claude_code run (agentrun.mjs): what ClaudeCodeAgent is built with for the route
// 'claude-own', and the result when Claude Code ends without calling finish. Importing agentrun.mjs starts its idle
// heartbeat, so this file exits itself at the end. Run: npm test
import assert from 'node:assert/strict';
import path from 'node:path';
import { claudeOwnOptions, textResult } from '../agentrun.mjs';
import { steersAfterTurn } from '../agents.mjs';

const home = path.resolve('/home/ken'), project = path.resolve('/lab/app'), DATA = path.join(home, 'Jarvis', 'Data');
const a = { id: 'a1', type: 'claude_code', dir: path.join(home, 'Jarvis', 'Agents', 'x'), project, access: 'full', userName: 'Ken', readOnly: [{ path: DATA, why: 'OWN DATA' }], returns: 'answer' };
const md = { provider: 'anthropic', model: undefined, route: 'claude-own', cc: { executable: 'C:/k/claude.exe' }, own: { trusted: true } };
const common = { model: undefined, system: 'the usual agent prompt', tools: [{ name: 'plan' }, { name: 'finish' }], maxTurns: 80, transformContext: (m) => m };
const o = claudeOwnOptions({ a, md, common, home });
assert.equal(o.cwd, project, 'it works in the project folder');
assert.equal(o.executable, 'C:/k/claude.exe');
assert.equal(o.maxTurns, undefined, 'no turn cap of ours');
assert.equal(o.transformContext, undefined, 'its context is its own');
assert.deepEqual(o.tools.map((t) => t.name), ['plan', 'finish'], "of Jarvis's tools, only plan and finish");
assert.match(o.system, /Ken said yes to this run/);
assert.match(o.system, /call the finish tool once/);
assert.doesNotMatch(o.system, /Commands are off/, 'full access: commands are on');
assert.equal(o.own.access, 'full');
assert.equal(o.own.trusted, true);
// The guard sees the same folder and Jarvis's own folders.
const deny = await o.own.guard[0].hooks[0]({ tool_name: 'Write', tool_input: { file_path: path.join(DATA, 'x.json') } });
assert.equal(deny.hookSpecificOutput.permissionDecision, 'deny');
assert.equal(deny.hookSpecificOutput.permissionDecisionReason, 'OWN DATA');
// Edit files: told so, and anything but full counts as edit.
const e = claudeOwnOptions({ a: { ...a, access: 'edit' }, md, common, home });
assert.equal(e.own.access, 'edit');
assert.match(e.system, /Commands are off for this run/);
assert.equal(claudeOwnOptions({ a: { ...a, access: 'root' }, md, common, home }).own.access, 'edit');
// The guard knows the access level and the project folder (review fix, 29 Nov).
const hook = (opts, name, input) => opts.own.guard[0].hooks[0]({ tool_name: name, tool_input: input });
assert.match((await hook(e, 'Bash', { command: 'npm test' })).hookSpecificOutput?.permissionDecisionReason ?? '', /Commands are off/);
assert.deepEqual(await hook(o, 'Bash', { command: 'npm test' }), {}, 'full access: an ordinary command runs');
assert.match((await hook(e, 'Write', { file_path: path.join(home, 'elsewhere.txt') })).hookSpecificOutput?.permissionDecisionReason ?? '', /only inside the project folder/);
// It takes messages after its turn, like the other CLI routes.
assert.equal(steersAfterTurn('claude-own'), true);

// Ended without finish: its last words become the result, cut to what a result can hold.
assert.deepEqual(textResult('Fixed the build. The test script needed the new path.\nAll 40 tests pass.'), { outcome: 'Fixed the build.', report: 'Fixed the build. The test script needed the new path.\nAll 40 tests pass.' });
const long = textResult(`${'x'.repeat(200)}. More.`);
assert.ok(long.outcome.length < 90 && long.outcome.endsWith('…'), long.outcome);
assert.ok(textResult('y'.repeat(5000)).report.length <= 1200);
assert.equal(textResult('   '), null, 'nothing said: no result');
console.log('claude code own run ok');
process.exit(0);
