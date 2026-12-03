// The Claude Code lane (claudecode-lane.mjs): one process and one session for the whole Jarvis run, driven by a
// stubbed SDK query() and a fake process table. No real Claude Code is started here. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { z } from 'zod';
import { LANE_KEY, getClaudeLane } from '../claudecode-lane.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-lane-'));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (fn, what = 'the condition', ms = 3000) => { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error(`timed out waiting for ${what}`); await wait(5); } };
const textOf = (input) => { const c = input?.message?.content; return typeof c === 'string' ? c : (c ?? []).map((b) => b.text ?? '').join(''); };
const newFile = () => path.join(fs.mkdtempSync(path.join(tmp, 'w-')), 'claude-lane.json');
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

// What the stub puts on the wire: Claude Code's messages for one short reply, then the turn's result.
function channel() {
  const items = [];
  let wake = null, done = false, err = null;
  const kick = () => { const w = wake; wake = null; w?.(); };
  return {
    push(x) { if (!done) { items.push(x); kick(); } },
    end() { done = true; kick(); },
    fail(e) { if (!done) { err = e; done = true; kick(); } },
    iterate() { return (async function* () { for (;;) { while (items.length) yield items.shift(); if (err) throw err; if (done) return; await new Promise((r) => { wake = r; }); } })(); },
  };
}
const ev = (event, session) => ({ type: 'stream_event', event, parent_tool_use_id: null, session_id: session });
let msgSeq = 0;
function say(out, q, text, usage = { input_tokens: 10, output_tokens: 5 }) {
  const id = `msg_${++msgSeq}`;
  out.push(ev({ type: 'message_start', message: { id, usage: { input_tokens: usage.input_tokens } } }, q.session));
  out.push(ev({ type: 'content_block_delta', delta: { type: 'text_delta', text } }, q.session));
  out.push({ type: 'assistant', parent_tool_use_id: null, message: { id, model: 'claude-test', content: [{ type: 'text', text }] } });
  out.push(ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage }, q.session));
  out.push(ev({ type: 'message_stop' }, q.session));
}
// Claude Code reports its cost as a running total for the process (measured live, 3 Dec 2026): each turn here costs 0.01.
const done = (out, q, text, extra = {}) => { q.cost = Math.round(((q.cost ?? 0) + 0.01) * 100) / 100; out.push({ type: 'result', subtype: 'success', is_error: false, result: text, session_id: q.session, total_cost_usd: q.cost, ...extra }); };
const reply = (text) => async ({ q, out }) => { say(out, q, text); done(out, q, text); };

// Our MCP server, called the way Claude Code calls it.
async function connect(options) {
  const waiting = new Map();
  const transport = { onmessage: undefined, async send(msg) { const r = waiting.get(msg.id); waiting.delete(msg.id); r?.(msg); } };
  await options.mcpServers.gg.instance.connect(transport);
  let n = 0;
  return (method, params) => new Promise((resolve) => { const id = ++n; waiting.set(id, resolve); transport.onmessage({ jsonrpc: '2.0', id, method, params }); });
}

// A fake machine: a process table, a query() that "spawns" through the lane's own spawner, and what the lane is given.
let pidSeq = 5000;
function world({ onTurn = reply('ok'), file = newFile() } = {}) {
  const w = { procs: [], queries: [], logs: [], alive: new Set(), order: [], killed: [], onTurn, stateFile: file,
    account: { apiKeySource: 'none' }, found: { executable: '/bin/claude', loggedIn: true, version: '2.1.333' }, lifetime: { pid: 77, startedAt: 1000 }, catalog: [] };
  w.readState = () => JSON.parse(fs.readFileSync(w.stateFile, 'utf8'));
  const spawn = () => {
    const c = Object.assign(new EventEmitter(), {
      pid: ++pidSeq, stdin: { write() {}, end() {}, on() {} }, stdout: new EventEmitter(), stderr: new EventEmitter(),
      onDisk: fs.existsSync(w.stateFile) ? w.readState() : null, // what the state file said when this process started
      aliveThen: new Set(w.alive), // and which processes were there
      kill() { c.die(); return true; },
      die(code = 1) { if (w.alive.delete(c.pid)) c.emit('exit', code, null); },
    });
    w.alive.add(c.pid); w.procs.push(c); w.order.push(`spawn:${c.pid}`);
    return c;
  };
  const query = ({ prompt, options }) => {
    const out = channel();
    const q = { options, inputs: [], interrupts: 0, closed: false, model: null, mode: options.permissionMode, session: options.resume ?? options.sessionId };
    w.queries.push(q);
    const child = options.spawnClaudeCodeProcess({ command: options.pathToClaudeCodeExecutable, args: [], cwd: options.cwd, env: options.env, signal: new AbortController().signal });
    child.once('exit', () => out.fail(new Error('Claude Code process exited with code 1')));
    let rpc;
    q.rpc = async (method, params) => { rpc ??= await connect(options); return rpc(method, params); };
    (async () => {
      let first = true;
      for await (const input of prompt) {
        q.inputs.push(input);
        if (first) { first = false; out.push({ type: 'system', subtype: 'init', session_id: q.session, apiKeySource: w.account.apiKeySource }); }
        await w.onTurn({ w, q, out, child, text: textOf(input) });
      }
    })().catch((e) => out.fail(e));
    return Object.assign(out.iterate(), {
      interrupt: async () => { q.interrupts++; q.onInterrupt?.(); },
      close: () => { q.closed = true; child.die(0); out.end(); },
      setModel: async (m) => { q.model = m; },
      setPermissionMode: async (m) => { q.mode = m; },
      initializationResult: async () => ({ account: w.account }),
    });
  };
  w.deps = {
    stateFile: file, resolve: async () => w.found, cwd: tmp, system: 'You work for Jarvis.', catalog: async () => w.catalog,
    query, spawn, isPidAlive: (p) => w.alive.has(p), processStart: async (p) => (w.alive.has(p) ? 10_000 + p : null),
    killPid: (p) => { w.killed.push(p); w.onKill?.(p); }, lifetime: async () => w.lifetime, deadWaitMs: 150, interruptGraceMs: 150,
    log: (kind, data) => w.logs.push({ kind, ...data }),
  };
  // The lane's own word on its life, next to the spawns, so their order can be read off.
  w.watch = (lane) => lane.subscribe((e) => { if (e.type === 'registered') w.order.push(`registered:${e.lane.incarnation}`); else if (e.type === 'retired') w.order.push(`retired:${e.why}`); });
  return w;
}
const openState = (file, over = {}) => fs.writeFileSync(file, JSON.stringify({
  v: 1, key: LANE_KEY, lifetime: { pid: 77, startedAt: 1000 }, openedAt: 1, sessionId: '11111111-2222-4333-8444-555555555555', incarnation: 1,
  process: { pid: 4242, startedAt: 14_242 }, closed: null, usage: { turns: 3, inputTokens: 30, outputTokens: 15, costUsd: 0.03 }, rateLimit: null, pending: [], ...over,
}));

// ---------- one lane, one process ----------
{
  const w = world();
  const lane = getClaudeLane(w.deps);
  assert.equal(getClaudeLane(world().deps), lane, 'whoever asks for the lane gets the one that exists');
  assert.equal(lane.view().state, 'cold', 'nothing is started until there is work');
  assert.equal(w.procs.length, 0);
  await Promise.all([lane.start(), lane.start(), getClaudeLane(w.deps).start()]);
  assert.equal(w.procs.length, 1, 'starts asked for at the same moment: one process');
  assert.equal(w.queries.length, 1);
  await lane.start();
  assert.equal(w.procs.length, 1, 'a start while it is alive starts nothing');
  await lane.retire('jarvis-closed');
}

// ---------- work waits its turn in the one conversation ----------
{
  let open;
  const hold = new Promise((r) => { open = r; });
  const w = world({ onTurn: async ({ q, out, text }) => { if (text.includes('first')) await hold; say(out, q, `did ${text}`); done(out, q, `did ${text}`); } });
  const lane = getClaudeLane(w.deps);
  const seenA = [], started = [];
  const a = lane.enqueue({ text: 'first job', requestedBy: 'agent:a1', onEvent: (e) => seenA.push(e.type), onStart: () => started.push('a') });
  const b = lane.enqueue({ text: 'second job', requestedBy: 'agent:b2', onStart: () => started.push('b') });
  await until(() => w.queries[0]?.inputs.length === 1, 'the first turn to be sent');
  const v = lane.view();
  assert.equal(v.state, 'busy');
  assert.equal(v.current.id, a.id);
  assert.equal(v.current.requestedBy, 'agent:a1');
  assert.deepEqual(v.queue.map((x) => [x.id, x.requestedBy]), [[b.id, 'agent:b2']], 'the queue can be looked at');
  assert.ok(Number.isFinite(v.queue[0].enqueuedAt));
  assert.deepEqual(w.readState().pending.map((p) => p.text), ['first job', 'second job'], 'what is not finished yet is on disk as text');
  await wait(30);
  assert.equal(w.queries[0].inputs.length, 1, 'the second waits: its text has not been sent');
  assert.deepEqual(started, ['a'], 'an asker is told when its own turn starts, not before');
  open();
  const [ra, rb] = await Promise.all([a.done, b.done]);
  assert.deepEqual([ra.ok, ra.text, rb.ok, rb.text], [true, 'did first job', true, 'did second job']);
  assert.equal(w.procs.length, 1);
  assert.equal(w.queries.length, 1, 'one conversation');
  assert.deepEqual(w.queries[0].inputs.map(textOf), ['first job', 'second job'], 'in the order they were asked');
  assert.ok(seenA.includes('text_delta') && seenA.includes('turn_end'), 'the asker hears its own turn as it runs');
  assert.deepEqual(started, ['a', 'b']);
  const idle = lane.view();
  assert.equal(idle.state, 'idle');
  assert.equal(idle.current, null);
  assert.deepEqual(idle.queue, []);
  assert.deepEqual(w.readState().pending, []);
  assert.equal(idle.pid, w.procs[0].pid);
  assert.ok(idle.uptimeMs >= 0);
  await lane.retire('jarvis-closed');
}

// ---------- the session id is on disk before the process exists; a clean close ends the session ----------
{
  const w = world();
  const lane = getClaudeLane(w.deps);
  await lane.start();
  const seen = w.procs[0].onDisk;
  assert.match(seen?.sessionId ?? '', UUID, 'the session id was on disk before the process started');
  assert.equal(seen.closed, null);
  assert.deepEqual(seen.lifetime, { pid: 77, startedAt: 1000 }, 'and which Jarvis it belongs to');
  assert.equal(w.queries[0].options.sessionId, seen.sessionId, 'the process is started on that id');
  assert.equal(w.queries[0].options.resume, undefined);
  assert.equal(lane.view().sessionId, seen.sessionId);
  await until(() => w.readState().process?.pid === w.procs[0].pid, 'the pid to be on disk');
  assert.equal(w.readState().process.startedAt, 10_000 + w.procs[0].pid, 'with when the process started, so its number alone is never trusted');
  await lane.retire('jarvis-closed');
  assert.equal(w.readState().closed.why, 'jarvis-closed');
  assert.ok(!w.alive.has(w.procs[0].pid), 'its process is ended');
  assert.equal(lane.view().state, 'retired');

  const next = world({ file: w.stateFile });
  const lane2 = getClaudeLane(next.deps);
  assert.notEqual(lane2, lane, 'a retired lane is over: the next one is new');
  await lane2.start();
  assert.equal(next.queries[0].options.resume, undefined, 'a clean close ended the session: nothing is resumed');
  assert.notEqual(next.queries[0].options.sessionId, seen.sessionId);
  assert.equal(next.readState().usage.turns, 0, 'and its counts start again');
  await lane2.retire('jarvis-closed');
}

// ---------- a dead process is replaced, in the same session, and the old lane is retired first ----------
{
  const w = world();
  const lane = getClaudeLane(w.deps);
  w.watch(lane);
  assert.equal((await lane.enqueue({ text: 'one', requestedBy: 'test' }).done).ok, true);
  const sid = lane.view().sessionId, [p1] = w.procs;
  p1.die();
  await until(() => lane.view().state === 'dead', 'the lane to see its process is gone');
  assert.equal(w.procs.length, 1, 'a dead process is not replaced until there is work');
  assert.equal((await lane.enqueue({ text: 'two', requestedBy: 'test' }).done).ok, true);
  assert.equal(w.procs.length, 2);
  assert.equal(w.queries[1].options.resume, sid, 'the new process resumes the same session');
  assert.equal(w.queries[1].options.sessionId, undefined);
  assert.deepEqual(w.order, [`spawn:${p1.pid}`, 'registered:1', 'retired:process-gone', `spawn:${w.procs[1].pid}`, 'registered:2'], 'retired before the new process starts');
  assert.equal(lane.view().sessionId, sid);
  assert.equal(lane.view().incarnation, 2);
  await lane.retire('jarvis-closed');
}

// ---------- the sidecar came back inside the same Jarvis: its old process is ended and confirmed dead first ----------
{
  const file = newFile();
  openState(file);
  const w = world({ file });
  w.alive.add(4242); // still there, and it started when the record says: it is the lane's own
  w.onKill = (p) => setTimeout(() => w.alive.delete(p), 30);
  const lane = getClaudeLane(w.deps);
  w.watch(lane);
  await lane.start();
  assert.deepEqual(w.killed, [4242], 'the process on record is ended');
  assert.ok(!w.procs[0].aliveThen.has(4242), 'and gone before the new one starts');
  assert.equal(w.queries[0].options.resume, '11111111-2222-4333-8444-555555555555', 'same Jarvis: the session is resumed');
  assert.deepEqual(w.order, ['retired:sidecar-restarted', `spawn:${w.procs[0].pid}`, 'registered:2']);
  assert.equal(lane.view().usage.turns, 3, 'the lane keeps its counts across the restart');
  await lane.retire('jarvis-closed');
}
{
  const file = newFile();
  openState(file);
  const w = world({ file });
  w.alive.add(4242); // and it will not die
  const lane = getClaudeLane(w.deps);
  await assert.rejects(lane.start(), /still running/, 'it says why it did not start');
  assert.equal(w.procs.length, 0, 'never a second process while the first is alive');
  const r = await lane.enqueue({ text: 'work', requestedBy: 'test' }).done;
  assert.equal(r.ok, false);
  assert.match(r.error, /still running/);
  assert.equal(w.procs.length, 0);
  w.alive.delete(4242);
  await lane.retire('jarvis-closed');
}
{
  // The number on record now belongs to another process (it started at another time): the lane's own is gone.
  const file = newFile();
  openState(file, { process: { pid: 4242, startedAt: 999 } });
  const w = world({ file });
  w.alive.add(4242);
  const lane = getClaudeLane(w.deps);
  await lane.start();
  assert.deepEqual(w.killed, [], "another program's process is never touched");
  assert.equal(w.procs.length, 1);
  w.alive.delete(4242);
  await lane.retire('jarvis-closed');
}

// ---------- a state file left open by another Jarvis is retired, never resumed ----------
{
  const file = newFile();
  openState(file, { lifetime: { pid: 55, startedAt: 900 }, process: { pid: 4243, startedAt: 1 } });
  const w = world({ file });
  const lane = getClaudeLane(w.deps);
  w.watch(lane);
  await lane.start();
  assert.equal(w.queries[0].options.resume, undefined, 'a new Jarvis start is a new session');
  assert.notEqual(w.queries[0].options.sessionId, '11111111-2222-4333-8444-555555555555');
  assert.deepEqual(w.order, ['retired:jarvis-ended-unclean', `spawn:${w.procs[0].pid}`, 'registered:1']);
  assert.equal(lane.view().usage.turns, 0);
  await lane.retire('jarvis-closed');
}

// ---------- pending text items come back after the sidecar restarts, as turns of the one session ----------
{
  const file = newFile();
  openState(file, { process: { pid: 4244, startedAt: 1 }, pending: [{ id: 'q1', text: 'left over', requestedBy: 'agent:a1', enqueuedAt: 5 }] });
  const w = world({ file });
  const lane = getClaudeLane(w.deps);
  await lane.start();
  await until(() => w.queries[0]?.inputs.length === 1 && lane.view().state === 'idle', 'the left-over item to run');
  assert.match(textOf(w.queries[0].inputs[0]), /left over/);
  assert.equal(w.procs.length, 1, 'as a turn, never as a session of its own');
  assert.deepEqual(w.readState().pending, []);
  await lane.retire('jarvis-closed');
}

// ---------- a crash in the middle of a turn: the item is tried once more, and only once ----------
{
  let crashes = 0;
  const w = world({ onTurn: async ({ w: me, q, out, child, text }) => { if (text.includes('fragile') && crashes < me.crashFor) { crashes++; child.die(); return; } say(out, q, 'done'); done(out, q, 'done'); } });
  w.crashFor = 1;
  const lane = getClaudeLane(w.deps);
  const r = await lane.enqueue({ text: 'fragile job', requestedBy: 'test' }).done;
  assert.equal(r.ok, true, 'one crash: the item is run again');
  assert.equal(w.procs.length, 2);
  assert.equal(w.queries[1].options.resume, lane.view().sessionId, 'in the same session');
  const again = textOf(w.queries[1].inputs[0]);
  assert.match(again, /stopped while you were working/, 'with a note saying what happened');
  assert.match(again, /fragile job/);

  crashes = 0; w.crashFor = 2;
  const twice = lane.enqueue({ text: 'fragile again', requestedBy: 'test' });
  const after = lane.enqueue({ text: 'sturdy', requestedBy: 'test' });
  const rr = await twice.done;
  assert.equal(rr.ok, false, 'a second crash on the same item fails it');
  assert.match(rr.error, /twice/);
  assert.equal((await after.done).ok, true, 'and the lane goes on with the next item');
  assert.equal(w.procs.length, 4, 'one process per crash, none for the item that gave up');
  assert.equal(new Set(w.queries.slice(1).map((q) => q.options.resume)).size, 1, 'always the same session');
  await lane.retire('jarvis-closed');
}

// ---------- a turn that fails at the provider leaves the lane up ----------
{
  const w = world({ onTurn: async ({ q, out, text }) => {
    if (text.includes('limit')) return void out.push({ type: 'result', subtype: 'success', is_error: true, result: "You've hit your usage limit", session_id: q.session });
    say(out, q, 'fine'); done(out, q, 'fine');
  } });
  const lane = getClaudeLane(w.deps);
  const r = await lane.enqueue({ text: 'over the limit', requestedBy: 'test' }).done;
  assert.equal(r.ok, false);
  assert.match(r.error, /usage limit/);
  assert.equal(lane.view().state, 'idle', 'the lane stays alive and says so');
  assert.match(lane.view().lastError, /usage limit/);
  assert.equal((await lane.enqueue({ text: 'next', requestedBy: 'test' }).done).ok, true);
  assert.equal(w.procs.length, 1, 'a provider error starts no new process');
  assert.equal(w.queries.length, 1);
  await lane.retire('jarvis-closed');
}

// ---------- Stop interrupts the turn and keeps the session ----------
{
  const w = world({ onTurn: async ({ q, out, text }) => {
    if (text.includes('long')) { q.onInterrupt = () => out.push({ type: 'result', subtype: 'error_during_execution', is_error: true, result: '', session_id: q.session }); return; }
    say(out, q, 'quick'); done(out, q, 'quick');
  } });
  const lane = getClaudeLane(w.deps);
  const long = lane.enqueue({ text: 'long job', requestedBy: 'test' });
  const waiting = lane.enqueue({ text: 'never sent', requestedBy: 'test' });
  const last = lane.enqueue({ text: 'quick job', requestedBy: 'test' });
  await until(() => w.queries[0]?.inputs.length === 1, 'the long turn to start');
  assert.equal(lane.interrupt(waiting.id), true, 'an item still waiting is taken out of the queue');
  assert.deepEqual(await waiting.done, { ok: false, aborted: true, error: 'Stopped before it started.' });
  assert.equal(lane.interrupt(long.id), true);
  const r = await long.done;
  assert.equal(r.ok, false);
  assert.equal(r.aborted, true);
  assert.equal(w.queries[0].interrupts, 1, 'the turn is interrupted, the process is not killed');
  assert.equal((await last.done).text, 'quick');
  assert.equal(w.procs.length, 1, 'the session goes on');
  assert.deepEqual(w.queries[0].inputs.map(textOf), ['long job', 'quick job']);
  assert.equal(lane.interrupt('nobody'), false);
  await lane.retire('jarvis-closed');
}

// ---------- Claude Code's own tools: on for a run that is given them, off for every other turn ----------
// The operator's rule (4 Dec 2026): a Claude Code run works with Claude Code's own tools and the user's own setup, so
// it can orchestrate. A job of Jarvis's own kinds (maker, researcher, ...) is not given them: it works through
// Jarvis's tools, as before. Which it is, is decided per turn, by the hook (final in every permission mode).
{
  const seen = { guard: [] };
  const ask = async (o, name, input) => {
    const said = await o.canUseTool(name, input, { signal: new AbortController().signal, toolUseID: 't1' });
    const hooked = await o.hooks.PreToolUse[0].hooks[0]({ hook_event_name: 'PreToolUse', tool_name: name, tool_input: input, tool_use_id: 't1' }, 't1', { signal: new AbortController().signal });
    return [said.behavior, hooked.hookSpecificOutput?.permissionDecision ?? 'pass', hooked.hookSpecificOutput?.permissionDecisionReason ?? ''];
  };
  const got = {};
  const w = world({ onTurn: async ({ q, out, text }) => {
    const o = q.options;
    got[text] = { mode: q.mode, write: await ask(o, 'Write', { file_path: 'a.txt', content: 'x' }), bash: await ask(o, 'Bash', { command: 'echo hi' }), secret: await ask(o, 'Read', { file_path: '~/.ssh/id_rsa' }), ours: await ask(o, 'mcp__gg__finish', {}) };
    say(out, q, 'ok'); done(out, q, 'ok');
  } });
  const lane = getClaudeLane(w.deps);
  await lane.start();
  const o = w.queries[0].options;
  assert.deepEqual(o.tools, { type: 'preset', preset: 'claude_code' }, "Claude Code's own tools are in the session");
  assert.deepEqual(o.settingSources, ['user'], "with the user's own setup: skills, plugins, MCP servers, CLAUDE.md");
  assert.equal(o.systemPrompt.type, 'preset');
  assert.equal(o.systemPrompt.preset, 'claude_code');
  assert.match(o.systemPrompt.append, /You work for Jarvis\./, "Claude Code's own prompt, with the lane's note added");
  assert.ok('gg' in o.mcpServers, "and Jarvis's tools beside them");
  assert.ok(!o.strictMcpConfig, "the user's own MCP servers are part of their setup");
  for (const t of ['CronCreate', 'RemoteTrigger', 'ScheduleWakeup']) assert.ok(o.disallowedTools.includes(t), `${t} would set work going after the turn: off`);
  for (const k of ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CONFIG_DIR']) assert.ok(!(k in o.env), `${k} is not passed on`);
  assert.equal(o.allowedTools, undefined, 'nothing is allowed ahead of the callback: every tool call is asked about');
  assert.equal(o.permissionMode, 'default', 'it starts with no permission given; a run raises it for its own turn only');
  // With no turn in progress nothing of its own runs.
  assert.deepEqual((await ask(o, 'Bash', { command: 'echo hi' })).slice(0, 2), ['deny', 'deny'], 'between turns: refused');

  const guard = (name, input) => { seen.guard.push(name); return name === 'Read' && String(input?.file_path).includes('.ssh') ? 'That file holds keys.' : null; };
  await lane.enqueue({ text: 'a maker job', requestedBy: 'agent:m1' }).done;
  await lane.enqueue({ text: 'edit run', requestedBy: 'agent:c1', own: { access: 'edit', guard } }).done;
  await lane.enqueue({ text: 'full run', requestedBy: 'agent:c2', own: { access: 'full', guard } }).done;
  await lane.enqueue({ text: 'another maker job', requestedBy: 'agent:m2' }).done;

  // A job of Jarvis's own kinds: only Jarvis's tools, whatever the session holds.
  assert.equal(got['a maker job'].mode, 'default');
  assert.deepEqual(got['a maker job'].write.slice(0, 2), ['deny', 'deny']);
  assert.deepEqual(got['a maker job'].bash.slice(0, 2), ['deny', 'deny']);
  assert.deepEqual(got['a maker job'].ours.slice(0, 2), ['allow', 'pass'], "Jarvis's own tools go through (they check safety themselves)");
  // Edit files: Claude Code's own tools, edits go through, no commands. Jarvis's hard blocks still hold.
  assert.equal(got['edit run'].mode, 'acceptEdits');
  assert.deepEqual(got['edit run'].write.slice(0, 2), ['allow', 'pass']);
  assert.deepEqual(got['edit run'].bash.slice(0, 2), ['deny', 'deny'], 'Edit files: commands are off, by the callback and by the hook');
  assert.deepEqual(got['edit run'].secret.slice(1), ['deny', 'That file holds keys.'], "the run's guard is asked, and its no is final");
  assert.deepEqual(got['edit run'].ours.slice(0, 2), ['allow', 'pass']);
  // Full access: commands too. The guard is still asked about every call.
  assert.equal(got['full run'].mode, 'bypassPermissions');
  assert.deepEqual(got['full run'].bash.slice(0, 2), ['allow', 'pass']);
  assert.equal(got['full run'].secret[1], 'deny');
  assert.ok(seen.guard.includes('Bash') && seen.guard.includes('Write'), 'every call of its own tools passes the guard');
  // The next job of Jarvis's own kind is back to Jarvis's tools only: a run's access never leaks into another turn.
  assert.equal(got['another maker job'].mode, 'default');
  assert.deepEqual(got['another maker job'].bash.slice(0, 2), ['deny', 'deny']);
  assert.deepEqual((await ask(o, 'Write', { file_path: 'a.txt', content: 'x' })).slice(0, 2), ['deny', 'deny'], 'and after the last turn: refused again');
  await lane.retire('jarvis-closed');
}

// ---------- a tool call runs with the tools of the item whose turn it is ----------
{
  const tool = (name, says) => ({ name, description: name, parameters: z.object({ path: z.string() }), ...(says ? { execute: async () => says } : {}) });
  const got = {};
  const w = world({ onTurn: async ({ q, out, text }) => {
    got.listed ??= (await q.rpc('tools/list', {})).result.tools.map((t) => t.name);
    const call = async (name) => { const r = (await q.rpc('tools/call', { name, arguments: { path: 'a.txt' }, _meta: { 'claudecode/toolUseId': `${text}-${name}` } })).result; return [r.content?.[0]?.text ?? '', !!r.isError]; };
    got[text] = { write: await call('write_file'), run: await call('run_command') };
    say(out, q, 'ok'); done(out, q, 'ok');
  } });
  w.catalog = [tool('write_file'), tool('run_command')];
  const lane = getClaudeLane(w.deps);
  const tools = [];
  await lane.enqueue({ text: 'job A', requestedBy: 'agent:a', tools: [tool('write_file', 'A wrote')], onEvent: (e) => { if (e.type === 'tool_call_start') tools.push(e.name); } }).done;
  await lane.enqueue({ text: 'job B', requestedBy: 'agent:b', tools: [tool('write_file', 'B wrote'), tool('run_command', 'B ran')] }).done;
  assert.deepEqual(got.listed, ['write_file', 'run_command'], 'the session is told every tool once, at its start');
  assert.deepEqual(got['job A'].write, ['A wrote', false]);
  assert.equal(got['job A'].run[1], true, "a tool the item was not given is refused, not run with someone else's");
  assert.match(got['job A'].run[0], /not available/);
  assert.deepEqual(got['job B'], { write: ['B wrote', false], run: ['B ran', false] });
  assert.deepEqual(tools, ['write_file', 'run_command'], 'and the asker sees its own tool calls');
  await lane.retire('jarvis-closed');
}

// ---------- what it used adds up over the lane's life ----------
{
  const w = world({ onTurn: async ({ q, out, text }) => {
    if (text.includes('warned')) out.push({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed_warning', rateLimitType: 'five_hour', utilization: 0.8, resetsAt: 1_900_000_000 } });
    say(out, q, 'ok', { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 4, cache_creation_input_tokens: 2 }); done(out, q, 'ok');
  } });
  const lane = getClaudeLane(w.deps);
  const usage = [];
  lane.subscribe((e) => { if (e.type === 'usage') usage.push(e); });
  const r = await lane.enqueue({ text: 'one', requestedBy: 'agent:a1' }).done;
  assert.deepEqual(r.usage, { turns: 1, inputTokens: 10, outputTokens: 5, cacheRead: 4, cacheWrite: 2, costUsd: 0.01 }, 'each item is told what it used');
  assert.equal(lane.view().rateLimit, null, 'no limit has been reported yet: not measured, and not made up');
  await lane.enqueue({ text: 'two, warned', requestedBy: 'agent:b2' }).done;
  const v = lane.view();
  assert.deepEqual(v.usage, { turns: 2, inputTokens: 20, outputTokens: 10, cacheRead: 8, cacheWrite: 4, costUsd: 0.02 });
  assert.deepEqual({ status: v.rateLimit.status, type: v.rateLimit.rateLimitType, utilization: v.rateLimit.utilization, resetsAt: v.rateLimit.resetsAt }, { status: 'allowed_warning', type: 'five_hour', utilization: 0.8, resetsAt: 1_900_000_000 });
  assert.deepEqual(w.readState().usage, v.usage, 'and it is on disk');
  assert.deepEqual(usage.map((u) => [u.requestedBy, u.usage.inputTokens, u.total.inputTokens]), [['agent:a1', 10, 10], ['agent:b2', 10, 20]], 'one cost record per turn, with who it was for');
  await lane.retire('jarvis-closed');
}

// ---------- it will not run on a metered sign-in, or signed out ----------
{
  const w = world();
  w.account = { apiKeySource: 'ANTHROPIC_API_KEY' };
  const lane = getClaudeLane(w.deps);
  const r = await lane.enqueue({ text: 'work', requestedBy: 'test' }).done;
  assert.equal(r.ok, false);
  assert.match(r.error, /API key/);
  assert.equal(w.queries[0].inputs.length, 0, 'nothing was sent to it');
  assert.ok(!w.alive.has(w.procs[0].pid), 'and its process is ended');
  assert.equal(lane.view().state, 'retired');
}
{
  const w = world();
  w.found = { executable: '/bin/claude', loggedIn: false, version: '2.1.333' };
  const lane = getClaudeLane(w.deps);
  const r = await lane.enqueue({ text: 'work', requestedBy: 'test' }).done;
  assert.equal(r.ok, false);
  assert.match(r.error, /signed out/i);
  assert.equal(w.procs.length, 0, 'signed out: nothing is started');
  w.found = null;
  assert.match((await lane.enqueue({ text: 'work', requestedBy: 'test' }).done).error, /not found/i);
  await lane.retire('jarvis-closed');
}

// ---------- the operator's reset: retired, confirmed dead, then a new session ----------
{
  const w = world();
  const lane = getClaudeLane(w.deps);
  w.watch(lane);
  await lane.enqueue({ text: 'one', requestedBy: 'test' }).done;
  const sid = lane.view().sessionId, [p1] = w.procs;
  await lane.reset({ by: 'operator' });
  assert.ok(!w.alive.has(p1.pid), 'the old process is gone');
  assert.equal(w.procs.length, 2, 'and a new one is up');
  assert.equal(w.queries[1].options.resume, undefined, 'a reset is a new session');
  assert.notEqual(lane.view().sessionId, sid);
  assert.deepEqual(w.order, [`spawn:${p1.pid}`, 'registered:1', 'retired:operator-reset', `spawn:${w.procs[1].pid}`, 'registered:1']);
  assert.equal(getClaudeLane(world().deps), lane, 'it is still the one lane');
  assert.equal(lane.view().usage.turns, 0, 'a new session counts from nothing');
  await lane.retire('jarvis-closed');
}

// ---------- the ledger (lanes.mjs): Jarvis's own Claude Code session is one lane there, known as Jarvis's ----------
{
  const { createLedger } = await import('../ledger.mjs');
  const { createLanes } = await import('../lanes.mjs');
  const w = world();
  const lane = getClaudeLane(w.deps);
  const subs = new Set();
  lane.subscribe((e) => { for (const fn of subs) fn(e); });
  // What the agents manager gives the observer (agents.mjs): which session is the lane's, and its life as it happens.
  const manager = { list: () => [], get: () => null, loaded: Promise.resolve(), claudeLaneOwned: () => lane.owned(), onClaudeLane: (fn) => { subs.add(fn); return () => subs.delete(fn); } };
  const dir = fs.mkdtempSync(path.join(tmp, 'ledger-')), sessionsDir = path.join(dir, 'sessions');
  fs.mkdirSync(sessionsDir);
  const ledger = createLedger({ dir: path.join(dir, 'ledger') });
  const lanes = createLanes({ ledger, agentsManager: manager, agentsDir: null, home: dir, runsDir: path.join(dir, 'runs'), sessionsDir, platform: 'linux',
    isPidAlive: (p) => w.alive.has(p) || p === 9001, processStarts: async (pids) => new Map(pids.map((p) => [p, 10_000 + p])) });
  // Someone's own Claude Code session is open before the lane ever starts (and the ledger has looked once).
  const theirs = { pid: 9001, sessionId: 'their-own-session', cwd: tmp, name: 'Their own', status: 'busy', updatedAt: Date.now() };
  fs.writeFileSync(path.join(sessionsDir, '9001.json'), JSON.stringify(theirs));
  await lanes.reconcile();
  const claude = () => Object.values(ledger.state().lanes).filter((l) => l.kind === 'claude-code');
  assert.deepEqual(claude().map((l) => l.launchedBy), ['unknown'], 'a session the operator started is on record as before');

  await lane.enqueue({ text: 'one', requestedBy: 'test' }).done;
  const sid = lane.view().sessionId, [p1] = w.procs;
  const mine = () => claude().filter((l) => l.id.includes(sid));
  assert.equal(mine().length, 1, 'the lane is on record from the moment it starts, without waiting for a look');
  // Claude Code writes a session file for the lane's process too: the observer would see it as one more session.
  fs.writeFileSync(path.join(sessionsDir, `${p1.pid}.json`), JSON.stringify({ pid: p1.pid, sessionId: sid, cwd: tmp, status: 'idle', updatedAt: Date.now() }));
  const look = await lanes.reconcile();
  assert.equal(look.registered, 0, 'a look registers nothing new for it');
  assert.equal(mine().length, 1, 'one lane for the lane, however many places show it');
  assert.equal(claude().length, 2);
  assert.deepEqual([mine()[0].launchedBy, mine()[0].process.pid, mine()[0].engine, mine()[0].state], ['jarvis', p1.pid, 'claude-code', 'idle'], "and it is known as Jarvis's own, with its process");
  assert.equal(mine()[0].title, 'Jarvis Claude Code lane');

  // Its process dies and is replaced: the old lane has ended on record before the new one is there, and names it.
  p1.die();
  await until(() => lane.view().state === 'dead', 'the lane to see its process is gone');
  assert.equal(mine()[0].ended?.evidence, 'process-gone', 'retired on record when its process went');
  await lane.enqueue({ text: 'two', requestedBy: 'test' }).done;
  const p2 = w.procs[1];
  fs.writeFileSync(path.join(sessionsDir, `${p2.pid}.json`), JSON.stringify({ pid: p2.pid, sessionId: sid, cwd: tmp, status: 'idle', updatedAt: Date.now() }));
  await lanes.reconcile();
  const both = mine().sort((a, b) => a.registeredAt - b.registeredAt);
  assert.equal(both.length, 2, 'a new process is a new lane on record: an end is final');
  assert.deepEqual(both.map((l) => !!l.ended), [true, false], 'exactly one of them is live');
  assert.equal(both[1].parent, both[0].id, 'and it names the one before it');
  assert.equal(both[1].process.pid, p2.pid);
  assert.ok(both.every((l) => l.launchedBy === 'jarvis'), 'never a second, unlinked lane of unknown origin');
  const told = () => Object.values(ledger.state().notifications).filter((n) => n.lane.includes(sid)).map((n) => ledger.state().lanes[n.lane].ended.evidence);
  assert.deepEqual(told(), ['process-gone'], 'a process that died under the lane is news');

  // What the lane used is on record with it: one cost record per turn, counts only, and who the turn was for.
  const used = (l) => { const { at, ...rest } = l.usage ?? {}; return rest; };
  assert.deepEqual(used(both[0]), { turns: 1, inputTokens: 10, outputTokens: 5, cacheRead: 0, cacheWrite: 0, costMicroUsd: 10_000, records: 1 }, "the first process's turn is on its lane");
  assert.deepEqual(used(both[1]), { turns: 1, inputTokens: 10, outputTokens: 5, cacheRead: 0, cacheWrite: 0, costMicroUsd: 10_000, records: 1 }, "and the second's on its own");
  assert.match(await lanes.status(both[1].id), /Used: 1 turn, 10 tokens in, 5 out/, 'and the lane says so when it is asked about');
  // A cost record holds counts and a coded label, nothing a lane said or read.
  const usage = (data) => ({ actor: { kind: 'jarvis', id: 'claude-lane' }, type: 'lane.usage', project: null, ev: { class: 'measured', source: 'claude-lane', at: Date.now() }, data: { lane: both[1].id, turns: 1, inputTokens: 1, outputTokens: 1, cacheRead: 0, cacheWrite: 0, costMicroUsd: null, for: 'agent:a1b2', ...data } });
  assert.throws(() => ledger.append(usage({ text: 'what it said' })), /usage record has no "text"/);
  assert.throws(() => ledger.append(usage({ for: 'Fix the login bug in app.js' })), /short label/);
  assert.throws(() => ledger.append(usage({ inputTokens: -5 })), /must be a count/);
  ledger.append(usage({}));
  assert.equal(ledger.state().lanes[both[1].id].usage.records, 2);
  assert.equal(ledger.state().lanes[both[1].id].usage.costMicroUsd, 10_000, 'a cost that was not measured adds nothing, and is not made up');

  // Jarvis closing: the lane ends on record, and that is not news (the operator closed Jarvis themselves).
  await lane.retire('jarvis-closed');
  assert.deepEqual(mine().map((l) => l.ended?.evidence).sort(), ['jarvis-closed', 'process-gone']);
  assert.deepEqual(told(), ['process-gone']);
  await lanes.reconcile();
  assert.equal(mine().length, 2, 'and a look afterwards brings nothing back');
  assert.equal(claude().find((l) => l.id.includes('their-own-session')).ended, null, "the operator's own session is untouched");
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log('claudecode-lane: ok');
