// Steering a running Claude Code turn, background tasks that outlive it, and ultracode's tool policy (claudecode.mjs).
// The SDK behaviour these fakes copy was measured on 7 Dec 2026 against Jarvis's own Claude Code sign-in: a message
// pushed with priority 'next' while a tool runs is taken in at that tool boundary, in the same turn (one result); one
// pushed after the model's last boundary becomes a new turn with its own init and result. Run: npm test
import assert from 'node:assert/strict';
import { z } from 'zod';
import { ClaudeCodeAgent, ULTRA_TOOLS, chatToolPolicy, taskEvent } from '../claudecode.mjs';
import { agentEvents } from '../agentstream.mjs';

const SESSION = 'sess-steer';
const ev = (event) => ({ type: 'stream_event', event, parent_tool_use_id: null, session_id: SESSION });
const textOf = (m) => (typeof m.content === 'string' ? m.content : m.content.map((p) => p.text ?? '').join(''));

function fakeQuery(script) {
  const calls = { options: null, inputs: [], interrupts: 0, closes: 0 };
  const query = ({ prompt, options }) => {
    calls.options = options;
    const inputs = prompt[Symbol.asyncIterator]();
    let rpc;
    const connect = async () => {
      const waiting = new Map();
      const transport = { onmessage: undefined, async send(msg) { waiting.get(msg.id)?.(msg); } };
      await options.mcpServers.gg.instance.connect(transport);
      let n = 0;
      return (method, params) => new Promise((resolve) => { const id = ++n; waiting.set(id, resolve); transport.onmessage({ jsonrpc: '2.0', id, method, params }); });
    };
    const ctx = {
      async nextInput() { const x = await inputs.next(); if (!x.done) calls.inputs.push(x.value); return x.done ? undefined : x.value; },
      async rpc(method, params) { rpc ??= await connect(); return rpc(method, params); },
    };
    return Object.assign(script(ctx), { interrupt: async () => { calls.interrupts++; }, close: () => { calls.closes++; } });
  };
  return { query, calls };
}
function* reply(id, text) {
  yield ev({ type: 'message_start', message: { id, usage: {} } });
  yield ev({ type: 'content_block_delta', delta: { type: 'text_delta', text } });
  yield { type: 'assistant', parent_tool_use_id: null, message: { id, model: 'claude-haiku-5-5', content: [{ type: 'text', text }] } };
  yield ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { input_tokens: 5, output_tokens: 3 } });
  yield ev({ type: 'message_stop' });
}
const base = { model: 'claude-haiku-5-5', system: 'You are Jarvis.', executable: '/bin/claude', cwd: '/', env: {}, onRateLimit: () => {} };

// ---------- a steer while a tool runs: taken in at that boundary, same turn, one result ----------
{
  let agent;
  const steerResults = [];
  const slow = { name: 'slow', description: 'slow', parameters: z.object({}), execute: async () => { steerResults.push(agent.steer('Also include the word BANANA.')); return 'done'; } };
  const fq = fakeQuery(async function* (ctx) {
    await ctx.nextInput();
    yield { type: 'system', subtype: 'init', session_id: SESSION };
    yield ev({ type: 'message_start', message: { id: 'm1', usage: {} } });
    yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', model: 'claude-haiku-5-5', content: [{ type: 'tool_use', id: 't1', name: 'mcp__gg__slow', input: {} }] } };
    yield ev({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: {} });
    yield ev({ type: 'message_stop' });
    await ctx.rpc('tools/call', { name: 'slow', arguments: {}, _meta: { 'claudecode/toolUseId': 't1' } });
    const steered = await ctx.nextInput(); // Claude Code reads the queued prompt at the tool boundary
    assert.equal(steered.priority, 'next', 'a steer is queued as priority next');
    assert.match(steered.message.content[0].text, /BANANA/);
    yield { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'done' }] } };
    yield* reply('m2', 'Done, BANANA.');
    yield { type: 'result', subtype: 'success', is_error: false, result: 'Done, BANANA.', session_id: SESSION };
  });
  agent = new ClaudeCodeAgent({ ...base, tools: [slow], query: fq.query });
  assert.equal(agent.running, false);
  assert.equal(agent.steer('nothing is running'), false, 'nothing running: not taken');
  const t0 = Date.now(), types = [];
  const taken = [];
  for await (const e of agentEvents(agent.prompt('run slow'))) { types.push(e.type); if (e.type === 'steering_message') taken.push(e.content); }
  assert.deepEqual(steerResults, [true], 'the running turn took it');
  assert.equal(taken.length, 1, 'the run says once that the model took it (steering_message), as gg-agent does');
  assert.match(taken[0], /BANANA/);
  assert.equal(agent.releaseUntakenSteers(), 0, 'taken in at the boundary: nothing left to run again');
  assert.ok(types.indexOf('steering_message') < types.lastIndexOf('text_delta'), 'at the boundary, before the reply to it');
  const ms = Date.now() - t0;
  assert.ok(ms < 5000, `one result: the run ends after at most a short wait (FOLLOW_MS) for a follow-up that doesn't come (${ms} ms)`);
  assert.equal(types.filter((t) => t === 'agent_done').length, 1);
  const msgs = agent.getMessages().filter((m) => m.role !== 'system');
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'tool', 'user', 'assistant'], 'the steer sits where the model took it in: after the tool result, before its reply');
  assert.match(textOf(msgs[3]), /BANANA/);
  assert.equal(agent.running, false);
  assert.equal(agent.steer('too late'), false, 'after the run: not taken, so nothing claims it was');
}

// ---------- a steer after the model's last boundary: a follow-up turn, and the run waits for it ----------
{
  let agent, steeredAt = null;
  const fq = fakeQuery(async function* (ctx) {
    await ctx.nextInput();
    yield { type: 'system', subtype: 'init', session_id: SESSION };
    yield* reply('m1', 'READY');
    await new Promise((r) => setTimeout(r, 20)); // the consumer steers on turn_end, before the result
    yield { type: 'result', subtype: 'success', is_error: false, result: 'READY', session_id: SESSION, total_cost_usd: 0.01 };
    const next = await ctx.nextInput();
    if (!next) return;
    yield { type: 'system', subtype: 'init', session_id: SESSION };
    yield* reply('m2', 'SECOND');
    yield { type: 'result', subtype: 'success', is_error: false, result: 'SECOND', session_id: SESSION, total_cost_usd: 0.03 };
  });
  agent = new ClaudeCodeAgent({ ...base, tools: [], query: fq.query });
  let text = '', done = null, takenAt = null;
  for await (const e of agentEvents(agent.prompt('say ready'))) {
    if (e.type === 'steering_message') { assert.equal(takenAt, null, 'once'); takenAt = text; }
    if (e.type === 'turn_end' && steeredAt == null) { steeredAt = Date.now(); assert.equal(agent.steer('Now say SECOND.'), true); }
    if (e.type === 'text_delta') text += e.text;
    if (e.type === 'agent_done') done = e;
  }
  assert.equal(text, 'READYSECOND', 'the follow-up turn answers the steer in the same run');
  assert.equal(takenAt, 'READY', 'taken when the follow-up turn started, before its reply');
  assert.ok(Math.abs(done.costUsd - 0.03) < 1e-9, 'the cost is the latest running total (sdk.d.ts: read the latest, never sum)');
  const msgs = agent.getMessages().filter((m) => m.role !== 'system');
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);
  assert.match(textOf(msgs[2]), /SECOND/);
  assert.equal(fq.calls.closes, 1);
}

// ---------- a steer that no follow-up turn answers: the run still ends, and the steer is on record ----------
{
  let agent;
  const fq = fakeQuery(async function* (ctx) {
    await ctx.nextInput();
    yield* reply('m1', 'OK');
    await new Promise((r) => setTimeout(r, 20));
    yield { type: 'result', subtype: 'success', is_error: false, result: 'OK', session_id: SESSION };
    await ctx.nextInput(); // read, but Claude Code starts no turn for it (merged elsewhere): nothing more comes
    await ctx.nextInput(); // until the input ends
  });
  agent = new ClaudeCodeAgent({ ...base, tools: [], query: fq.query });
  const t0 = Date.now();
  let steered = false;
  const kinds = [];
  for await (const e of agentEvents(agent.prompt('hi'))) { kinds.push(e.type); if (e.type === 'turn_end' && !steered) { steered = agent.steer('one more thing'); } }
  assert.ok(!kinds.includes('steering_message'), 'no turn took it in: never shown as taken');
  const ms = Date.now() - t0;
  assert.ok(steered);
  assert.ok(ms >= 2800 && ms < 6000, `waits about FOLLOW_MS for a follow-up, then ends (${ms} ms)`);
  assert.match(textOf(agent.getMessages().at(-1)), /one more thing/, 'what was steered in is still part of the transcript');
  // ...until the caller takes it to run as the next request: off the history, so it is never there twice.
  const before = agent.getMessages().length;
  assert.equal(agent.releaseUntakenSteers(), 1, 'one steer no turn took in');
  assert.equal(agent.getMessages().length, before - 1);
  assert.doesNotMatch(textOf(agent.getMessages().at(-1)), /one more thing/);
  assert.equal(agent.releaseUntakenSteers(), 0, 'only once');
}

// ---------- background tasks: the run stays open until they report and Claude Code answers ----------
{
  const fq = fakeQuery(async function* (ctx) {
    await ctx.nextInput();
    yield { type: 'system', subtype: 'init', session_id: SESSION };
    yield { type: 'system', subtype: 'task_started', task_id: 'w1', description: 'Research three vendors', is_backgrounded: true, session_id: SESSION, uuid: 'u1' };
    yield { type: 'system', subtype: 'task_started', task_id: 'amb', description: 'watcher', ambient: true, session_id: SESSION, uuid: 'u2' };
    yield* reply('m1', 'Started a workflow. ');
    yield { type: 'result', subtype: 'success', is_error: false, result: 'Started', session_id: SESSION };
    await new Promise((r) => setTimeout(r, 50));
    yield { type: 'system', subtype: 'task_summary', session_id: SESSION }; // not a new turn: the run keeps waiting
    yield { type: 'system', subtype: 'task_notification', task_id: 'w1', status: 'completed', summary: 'Vendor B is cheapest', output_file: '/x', session_id: SESSION, uuid: 'u3' };
    yield { type: 'system', subtype: 'init', session_id: SESSION };
    yield* reply('m2', 'Vendor B is cheapest.');
    yield { type: 'result', subtype: 'success', is_error: false, result: 'Vendor B', session_id: SESSION };
  });
  const agent = new ClaudeCodeAgent({ ...base, tools: [], query: fq.query });
  const seen = [];
  let text = '';
  for await (const e of agentEvents(agent.prompt('research vendors'))) {
    if (e.type === 'tool_call_start' || e.type === 'tool_call_end') seen.push([e.type, e.toolCallId, e.name ?? e.result]);
    if (e.type === 'text_delta') text += e.text;
  }
  assert.deepEqual(seen, [['tool_call_start', 'task:w1', 'background_task'], ['tool_call_end', 'task:w1', 'Vendor B is cheapest']], 'the task shows as a running tool; the ambient watcher does not');
  assert.equal(text, 'Started a workflow. Vendor B is cheapest.', 'the answer with what the task found comes in the same run');
}

// ---------- Stop while waiting on a background task ends the run at once ----------
{
  const ctl = new AbortController();
  const fq = fakeQuery(async function* (ctx) {
    await ctx.nextInput();
    yield { type: 'system', subtype: 'task_started', task_id: 'w2', description: 'Long workflow', is_backgrounded: true, session_id: SESSION, uuid: 'u' };
    yield* reply('m1', 'Working.');
    yield { type: 'result', subtype: 'success', is_error: false, result: 'Working.', session_id: SESSION };
    await ctx.nextInput(); // nothing more until the input ends
  });
  const agent = new ClaudeCodeAgent({ ...base, tools: [], query: fq.query, signal: ctl.signal });
  setTimeout(() => ctl.abort(), 100);
  const t0 = Date.now();
  for await (const _ of agentEvents(agent.prompt('go'))) { /* drain */ }
  assert.ok(Date.now() - t0 < 2000, 'Stop does not wait for the task');
  assert.equal(fq.calls.interrupts, 1, 'Claude Code is interrupted (which ends its background tasks)');
}

// ---------- taskEvent on its own ----------
{
  const open = new Map();
  assert.equal(taskEvent({ subtype: 'task_started', task_id: 'a', skip_transcript: true }, open), null, 'not activity');
  taskEvent({ subtype: 'task_started', task_id: 'wf', description: 'x', tool_use_id: 'w' }, open);
  assert.equal(open.get('wf').bg, true, 'a task that does not say (a workflow) runs in the background: its call returns at once');
  taskEvent({ subtype: 'task_notification', task_id: 'wf', status: 'completed' }, open);
  taskEvent({ subtype: 'task_started', task_id: 'fg', description: 'x', is_backgrounded: false }, open);
  assert.equal(open.get('fg').bg, false, 'foreground only when Claude Code says the call blocks on it');
  assert.equal(taskEvent({ subtype: 'task_updated', task_id: 'fg', patch: { is_backgrounded: true } }, open), null);
  assert.equal(open.get('fg').bg, true, 'moved to the background later');
  taskEvent({ subtype: 'task_notification', task_id: 'fg', status: 'completed' }, open);
  assert.equal(taskEvent({ subtype: 'task_notification', task_id: 'zzz', status: 'completed' }, open), null, 'a task we never saw start');
  assert.equal(taskEvent({ subtype: 'task_started', task_id: 'b', description: 'x', subagent_type: 'Explore' }, open).args.agent, 'Explore');
  assert.equal(taskEvent({ subtype: 'task_notification', task_id: 'b', status: 'failed', summary: 'boom' }, open).isError, true);
  assert.equal(open.size, 0);
}

// ---------- ultracode: Claude Code's orchestration tools, every action still through ours ----------
{
  const off = chatToolPolicy(false);
  assert.deepEqual(off.tools, []);
  assert.equal(off.settings, null);
  assert.equal(off.allows('mcp__gg__read_file'), true);
  assert.equal(off.allows('Agent'), false, 'off: no agents');
  const on = chatToolPolicy(true);
  assert.deepEqual(on.tools, ULTRA_TOOLS);
  assert.deepEqual(on.tools, ['Agent', 'Workflow', 'ToolSearch', 'TaskStop']);
  assert.deepEqual(on.settings, { ultracode: true, enableWorkflows: true });
  for (const t of ['Agent', 'Workflow', 'StructuredOutput', 'mcp__gg__run_command']) assert.equal(on.allows(t), true, `${t} allowed`);
  for (const t of ['Bash', 'PowerShell', 'Edit', 'Write', 'Read', 'WebFetch', 'CronCreate', 'ScheduleWakeup', 'RemoteTrigger']) assert.equal(on.allows(t), false, `${t} denied: actions go through Jarvis's tools`);
  assert.ok(['CronCreate', 'CronDelete', 'RemoteTrigger', 'ScheduleWakeup'].every((t) => on.disallowedTools.includes(t)), 'tools that set work going after the run stay refused');

  const fq = fakeQuery(async function* (ctx) { await ctx.nextInput(); yield* reply('m1', 'ok'); yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: SESSION }; });
  const agent = new ClaudeCodeAgent({ ...base, tools: [], query: fq.query });
  agent.setUltracode(true);
  for await (const _ of agentEvents(agent.prompt('ultracode: audit the repo'))) { /* drain */ }
  const o = fq.calls.options;
  assert.deepEqual(o.tools, ULTRA_TOOLS, 'the run gets the orchestration tools');
  assert.deepEqual(o.settings, { ultracode: true, enableWorkflows: true }, 'and the session setting that turns ultracode on');
  assert.equal((await o.canUseTool('Workflow', {})).behavior, 'allow');
  assert.equal((await o.canUseTool('Bash', {})).behavior, 'deny');
  agent.setUltracode(false);
  const fq2 = fakeQuery(async function* (ctx) { await ctx.nextInput(); yield* reply('m2', 'ok'); yield { type: 'result', subtype: 'success', is_error: false, result: 'ok', session_id: SESSION }; });
  agent.options = { ...agent.options, query: fq2.query };
  for await (const _ of agentEvents(agent.prompt('hi'))) { /* drain */ }
  assert.deepEqual(fq2.calls.options.tools, [], 'off again: none of Claude Code\'s tools');
  assert.equal(fq2.calls.options.settings, undefined);
}
// ---------- a kept session Claude Code no longer has: one fresh, seeded retry instead of a failed request ----------
{
  const prior = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: [{ type: 'text', text: 'hello!' }] }];
  const { fingerprint } = await import('../claudecode.mjs');
  const kept = { sessionId: 'gone-session', count: 2, anchor: fingerprint(prior[1]) };
  const seen = [], failed = [];
  const query = ({ prompt, options }) => {
    seen.push(options.resume);
    const inputs = prompt[Symbol.asyncIterator]();
    const gen = (async function* () {
      const first = await inputs.next();
      if (options.resume) throw new Error(`No conversation found with session ID: ${options.resume}`);
      seen.push(first.value.message.content.map((p) => p.text).join('\n'));
      yield { type: 'system', subtype: 'init', session_id: 'new-session' };
      yield* reply('m1', 'Back again.');
      yield { type: 'result', subtype: 'success', is_error: false, result: 'Back again.', session_id: 'new-session' };
    })();
    return Object.assign(gen, { interrupt: async () => {}, close: () => {} });
  };
  let saved = null;
  const agent = new ClaudeCodeAgent({ ...base, tools: [], priorMessages: prior, resume: kept, query, onResumeFailed: (e) => failed.push(String(e.message)), onResume: (s) => { saved = s; } });
  let text = '';
  for await (const e of agentEvents(agent.prompt('and now?'))) if (e.type === 'text_delta') text += e.text;
  assert.equal(seen[0], 'gone-session', 'the kept session is tried first');
  assert.equal(seen[1], undefined, 'then a fresh session');
  assert.match(seen[2], /<conversation_so_far>[\s\S]*User: hi/, 'seeded with the history, so nothing is lost');
  assert.equal(text, 'Back again.');
  assert.equal(failed.length, 1);
  assert.match(failed[0], /No conversation found/);
  assert.equal(saved.sessionId, 'new-session', 'the new session is the one kept from now on');
  assert.deepEqual(agent.getMessages().filter((m) => m.role !== 'system').map((m) => m.role), ['user', 'assistant', 'user', 'assistant'], 'no doubled turns from the failed try');
}
// ---------- review fixes ----------
// A foreground task (its tool call waits on it) never holds the run open, even if no notification comes for it.
{
  const fq = fakeQuery(async function* (ctx) {
    await ctx.nextInput();
    yield { type: 'system', subtype: 'init', session_id: SESSION };
    yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', model: 'claude-haiku-5-5', content: [{ type: 'tool_use', id: 'agent1', name: 'Agent', input: {} }] } };
    yield { type: 'system', subtype: 'task_started', task_id: 'f1', tool_use_id: 'agent1', description: 'Look around', is_backgrounded: false, session_id: SESSION };
    yield { type: 'stream_event', parent_tool_use_id: 'agent1', event: { type: 'message_start', message: { id: 'sub', usage: {} } }, session_id: SESSION }; // the subagent's own stream: not a turn of ours
    yield { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'agent1', content: 'found it' }] } };
    yield* reply('m2', 'Found it.');
    yield { type: 'result', subtype: 'success', is_error: false, result: 'Found it.', session_id: SESSION };
    await ctx.nextInput();
  });
  const agent = new ClaudeCodeAgent({ ...base, tools: [], query: fq.query });
  const t0 = Date.now(), ends = [];
  for await (const e of agentEvents(agent.prompt('look'))) if (e.type === 'tool_call_end') ends.push(e.toolCallId);
  assert.ok(Date.now() - t0 < 1500, 'no wait after the result');
  assert.ok(ends.includes('task:f1'), 'the foreground task is closed when its tool call\'s result is in');
}
// Stop right after a steer while a tool runs: the tool call still gets its result, before the steer (review #1).
{
  const ctl = new AbortController();
  let agent;
  const hang = { name: 'hang', description: 'hang', parameters: z.object({}), execute: async (_a, { signal }) => { agent.steer('actually stop'); ctl.abort(); if (!signal.aborted) await new Promise((r) => signal.addEventListener('abort', r)); return 'never'; } };
  const fq = fakeQuery(async function* (ctx) {
    await ctx.nextInput();
    yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', model: 'claude-haiku-5-5', content: [{ type: 'tool_use', id: 'h1', name: 'mcp__gg__hang', input: {} }] } };
    await ctx.rpc('tools/call', { name: 'hang', arguments: {}, _meta: { 'claudecode/toolUseId': 'h1' } });
  });
  agent = new ClaudeCodeAgent({ ...base, tools: [hang], query: fq.query, signal: ctl.signal });
  for await (const _ of agentEvents(agent.prompt('go'))) { /* drain */ }
  const roles = agent.getMessages().filter((m) => m.role !== 'system').map((m) => m.role);
  assert.deepEqual(roles, ['user', 'assistant', 'tool', 'user'], 'tool call, its (interrupted) result, then the steer');
}
// A steer read while a reply is still streaming, answered by a follow-up turn: recorded between the two replies, never
// before the reply that never saw it (review #2).
{
  let agent, steered = false;
  const fq = fakeQuery(async function* (ctx) {
    await ctx.nextInput();
    yield { type: 'system', subtype: 'init', session_id: SESSION };
    yield ev({ type: 'message_start', message: { id: 'x1', usage: {} } });
    yield ev({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'First ' } });
    await new Promise((r) => setTimeout(r, 30)); // the consumer steers on the first text, while the reply streams
    yield ev({ type: 'content_block_delta', delta: { type: 'text_delta', text: 'answer.' } });
    yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'x1', model: 'claude-haiku-5-5', content: [{ type: 'text', text: 'First answer.' }] } };
    yield ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} });
    yield ev({ type: 'message_stop' });
    yield { type: 'result', subtype: 'success', is_error: false, result: 'First answer.', session_id: SESSION };
    if (!(await ctx.nextInput())) return;
    yield { type: 'system', subtype: 'init', session_id: SESSION };
    yield* reply('x2', 'And the extra bit.');
    yield { type: 'result', subtype: 'success', is_error: false, result: 'And the extra bit.', session_id: SESSION };
  });
  agent = new ClaudeCodeAgent({ ...base, tools: [], query: fq.query });
  for await (const e of agentEvents(agent.prompt('answer'))) if (e.type === 'text_delta' && !steered) steered = agent.steer('add the extra bit');
  const msgs = agent.getMessages().filter((m) => m.role !== 'system');
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'user', 'assistant']);
  assert.equal(textOf(msgs[1]), 'First answer.');
  assert.match(textOf(msgs[2]), /extra bit/, 'the steer sits after the reply it came in during');
}
// A failure that isn't a lost session (sign-in, limits) is not retried, and the kept session is not thrown away (#6).
{
  const prior = [{ role: 'user', content: 'hi' }, { role: 'assistant', content: [{ type: 'text', text: 'hello!' }] }];
  const { fingerprint, SESSION_GONE } = await import('../claudecode.mjs');
  assert.ok(SESSION_GONE.test('No conversation found with session ID: abc'));
  assert.ok(!SESSION_GONE.test('API Error: 401 not logged in'));
  assert.ok(!SESSION_GONE.test("You've hit your limit"));
  let calls = 0;
  const failed = [];
  const query = ({ prompt }) => {
    calls++;
    const inputs = prompt[Symbol.asyncIterator]();
    const gen = (async function* () { await inputs.next(); throw new Error('API Error: 401 not logged in'); })();
    return Object.assign(gen, { interrupt: async () => {}, close: () => {} });
  };
  const agent = new ClaudeCodeAgent({ ...base, tools: [], priorMessages: prior, resume: { sessionId: 's', count: 2, anchor: fingerprint(prior[1]) }, query, onResumeFailed: (e) => failed.push(e) });
  await assert.rejects(async () => { for await (const _ of agentEvents(agent.prompt('x'))); }, /401/);
  assert.equal(calls, 1, 'no second, fully seeded try');
  assert.equal(failed.length, 0);
}
// ---------- review round 2 ----------
const toolUse = (id, name) => ({ type: 'tool_use', id, name, input: {} });
const resultMsg = (id, content, parent = null) => ({ type: 'user', parent_tool_use_id: parent, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content }] } });
// Parallel calls, results as one SDK message each, a steer during the first: never between a call and its result; one
// tool message per assistant turn; the second result keeps its real tool name.
{
  let agent;
  const a = { name: 'a', description: 'a', parameters: z.object({}), execute: async () => { agent.steer('STEER-P'); return 'A'; } };
  const fq = fakeQuery(async function* (ctx) {
    await ctx.nextInput();
    yield { type: 'system', subtype: 'init', session_id: SESSION };
    yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'p1', model: 'claude-haiku-5-5', content: [toolUse('ta', 'mcp__gg__a'), toolUse('tb', 'WebThing')] } };
    await ctx.rpc('tools/call', { name: 'a', arguments: {}, _meta: { 'claudecode/toolUseId': 'ta' } });
    await ctx.nextInput();
    yield resultMsg('ta', 'A');
    yield resultMsg('tb', 'B');
    yield* reply('p2', 'Both done.');
    yield { type: 'result', subtype: 'success', is_error: false, result: 'Both done.', session_id: SESSION };
  });
  agent = new ClaudeCodeAgent({ ...base, tools: [a], query: fq.query });
  const starts = [];
  for await (const e of agentEvents(agent.prompt('go'))) if (e.type === 'tool_call_start') starts.push(`${e.toolCallId}:${e.name}`);
  const msgs = agent.getMessages().filter((m) => m.role !== 'system');
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'tool', 'user', 'assistant'], 'one tool message, then the steer, then the reply');
  assert.deepEqual(msgs[2].content.map((p) => p.toolCallId), ['ta', 'tb']);
  assert.match(textOf(msgs[3]), /STEER-P/);
  assert.ok(starts.includes('tb:WebThing'), `the second result is named by its call (${starts})`);
}
// Stop after the first of two parallel results: the other call still gets its (interrupted) result.
{
  const ctl = new AbortController();
  const fq = fakeQuery(async function* (ctx) {
    await ctx.nextInput();
    yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'q1', model: 'claude-haiku-5-5', content: [toolUse('ua', 'X'), toolUse('ub', 'Y')] } };
    yield resultMsg('ua', 'A');
    ctl.abort();
    await new Promise((r) => setTimeout(r, 20));
  });
  const agent = new ClaudeCodeAgent({ ...base, tools: [], query: fq.query, signal: ctl.signal });
  for await (const _ of agentEvents(agent.prompt('go'))) { /* drain */ }
  const msgs = agent.getMessages().filter((m) => m.role !== 'system');
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'tool']);
  assert.deepEqual(msgs[2].content.map((p) => p.toolCallId), ['ua', 'ub'], 'ub paired too');
  assert.equal(msgs[2].content[1].isError, true);
}
// A steer recorded at the end of a run is in the resumed session already: the next prompt sends only itself.
{
  let agent, run = 0;
  const fq = fakeQuery(async function* (ctx) {
    run++;
    await ctx.nextInput();
    yield { type: 'system', subtype: 'init', session_id: SESSION };
    if (run === 1) {
      yield* reply('r1', 'Hello.');
      agent.steer('LATE-STEER'); // after the model's last boundary: no follow-up turn comes for it
      yield { type: 'result', subtype: 'success', is_error: false, result: 'Hello.', session_id: SESSION };
      await ctx.nextInput();
      return;
    }
    yield* reply('r2', 'Second.');
    yield { type: 'result', subtype: 'success', is_error: false, result: 'Second.', session_id: SESSION };
  });
  agent = new ClaudeCodeAgent({ ...base, tools: [], query: fq.query });
  for await (const _ of agentEvents(agent.prompt('hi'))) { /* drain */ }
  assert.match(textOf(agent.getMessages().at(-1)), /LATE-STEER/, 'recorded at the end');
  const before = fq.calls.inputs.length;
  for await (const _ of agentEvents(agent.prompt('second prompt'))) { /* drain */ }
  const sent = fq.calls.inputs[before];
  assert.equal(fq.calls.options.resume, SESSION, 'resumed');
  const words = sent.message.content.map((p) => p.text ?? '').join(' ');
  assert.match(words, /second prompt/);
  assert.doesNotMatch(words, /LATE-STEER/, 'not sent to the session twice');
}
// A failed run keeps what it was told in the transcript, after the open tool call is closed.
{
  let agent;
  const slow = { name: 'slow', description: 'slow', parameters: z.object({}), execute: async () => { agent.steer('KEEP-ME'); return 'ok'; } };
  const fq = fakeQuery(async function* (ctx) {
    await ctx.nextInput();
    yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'e1', model: 'claude-haiku-5-5', content: [toolUse('te', 'mcp__gg__slow')] } };
    await ctx.rpc('tools/call', { name: 'slow', arguments: {}, _meta: { 'claudecode/toolUseId': 'te' } });
    yield { type: 'result', subtype: 'error_during_execution', is_error: true, errors: ['boom'], session_id: SESSION };
  });
  agent = new ClaudeCodeAgent({ ...base, tools: [slow], query: fq.query });
  await assert.rejects(async () => { for await (const _ of agentEvents(agent.prompt('run slow'))); }, /boom/);
  const msgs = agent.getMessages().filter((m) => m.role !== 'system');
  assert.deepEqual(msgs.map((m) => m.role), ['user', 'assistant', 'tool', 'user']);
  assert.match(textOf(msgs[3]), /KEEP-ME/);
}
// A workflow (its task doesn't say is_backgrounded; its call returns "async_launched" at once) keeps the run open
// until it reports, and its report turn is part of this request.
{
  const fq = fakeQuery(async function* (ctx) {
    await ctx.nextInput();
    yield { type: 'system', subtype: 'init', session_id: SESSION };
    yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'w1', model: 'claude-haiku-5-5', content: [toolUse('wf1', 'Workflow')] } };
    yield { type: 'system', subtype: 'task_started', task_id: 'wt', task_type: 'local_workflow', tool_use_id: 'wf1', description: 'Audit', session_id: SESSION };
    yield resultMsg('wf1', '{"status":"async_launched"}');
    yield* reply('w2', 'Started the audit.');
    yield { type: 'result', subtype: 'success', is_error: false, result: 'Started the audit.', session_id: SESSION };
    await new Promise((r) => setTimeout(r, 300));
    yield { type: 'system', subtype: 'task_notification', task_id: 'wt', status: 'completed', summary: 'Audit done', session_id: SESSION };
    yield { type: 'system', subtype: 'init', session_id: SESSION };
    yield* reply('w3', 'The audit found two things.');
    yield { type: 'result', subtype: 'success', is_error: false, result: 'The audit found two things.', session_id: SESSION };
    await ctx.nextInput();
  });
  const agent = new ClaudeCodeAgent({ ...base, tools: [], query: fq.query });
  let text = '';
  for await (const e of agentEvents(agent.prompt('ultracode audit'))) if (e.type === 'text_delta') text += e.text;
  assert.match(text, /two things/, 'the report turn is read');
}
// A subagent's own foreground agent ends with its (nested) call result: nothing stays open, so the stall watch runs again.
{
  const fq = fakeQuery(async function* (ctx) {
    await ctx.nextInput();
    yield { type: 'system', subtype: 'init', session_id: SESSION };
    yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'n1', model: 'claude-haiku-5-5', content: [toolUse('ag1', 'Agent')] } };
    yield { type: 'system', subtype: 'task_started', task_id: 'f1', tool_use_id: 'ag1', description: 'outer', is_backgrounded: false, session_id: SESSION };
    yield { type: 'system', subtype: 'task_started', task_id: 'f2', tool_use_id: 'ag2', description: 'inner', is_backgrounded: false, session_id: SESSION };
    yield resultMsg('ag2', 'inner done', 'ag1');
    yield resultMsg('ag1', 'outer done');
    yield* reply('n2', 'Done.');
    yield { type: 'result', subtype: 'success', is_error: false, result: 'Done.', session_id: SESSION };
  });
  const agent = new ClaudeCodeAgent({ ...base, tools: [], query: fq.query });
  const open = new Set();
  for await (const e of agentEvents(agent.prompt('look'))) { if (e.type === 'tool_call_start') open.add(e.toolCallId); if (e.type === 'tool_call_end') open.delete(e.toolCallId); }
  assert.deepEqual([...open], [], 'every task closed');
}
console.log('claude code steering tests: passed');
