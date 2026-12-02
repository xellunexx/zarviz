// A stand-in for the Devin CLI (`devin --config <file> acp …`), in Node so it runs on Windows CI too. It speaks ACP
// (JSON-RPC, one message per line) on stdio the way devin 3000.15 does: initialize, session/new (starting the MCP
// server it was given, as Devin does), session/set_config_option, session/prompt with session/update chunks, and
// session/request_permission before a tool runs. The model picks the script: 'swe-ok' plans, writes through our
// write_file, tries its own shell (asking first, as Devin does) and finishes; 'swe-nope' is refused; 'swe-slow' works
// until cancelled; 'swe-twoturn' ends its first turn without finishing once FAKE_DEVIN_GO exists, and finishes on the next.
// The chat's scripts: 'swe-chat' answers "Echo: <the last line of its last text block>" in two chunks; 'swe-chatslow'
// streams dots until cancelled (then one LATE chunk), and answers the next prompt like swe-chat; 'swe-chatfail' fails
// its first prompt. FAKE_DEVIN_CHAT=1 makes every model answer like 'swe-chat' (the sidecar's own tests pick a model
// from `models` below, which has no chat script of its own). A chat request that reads "call <tool> <json>" makes the
// chat model call that tool of ours first, then answer (for tests of what a tool call sets off). FAKE_DEVIN_HOLD=<text>
// makes any prompt containing that text run until it is cancelled (dots, like 'swe-chatslow'), whatever the model.
// FAKE_DEVIN_DELAY_MS=<n> makes the chat model think that long before its first chunk (for timing tests).
// `--version`, `auth status` and `models` answer like the real one; FAKE_DEVIN_SIGNED_OUT=1 makes it signed out.
// Everything worth checking goes to FAKE_DEVIN_LOG, one JSON object per line.
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const argv = process.argv.slice(2);
const log = (o) => { if (process.env.FAKE_DEVIN_LOG) fs.appendFileSync(process.env.FAKE_DEVIN_LOG, `${JSON.stringify(o)}\n`); };
if (argv[0] === '--version') { console.log('devin 3000.15.14 (cfa79668e1a5)'); process.exit(0); }
if (argv[0] === 'auth' && argv[1] === 'status') {
  if (process.env.FAKE_DEVIN_SIGNED_OUT) { console.error('Not logged in. Run `devin auth login`.'); process.exit(1); }
  console.log('Logged in (via Devin).'); process.exit(0);
}
if (argv[0] === 'models') {
  console.log(['Available models (3 families)', '', 'Adaptive (adaptive)',
    '  adaptive                     Adaptive  [$0.5 / 1M Input]', '',
    'SWE-2.1 (swe-2.1)',
    '  swe-2-1                      SWE-2.1  [262K context, Free]',
    '  swe-2-1-medium               SWE-2.1 Medium  [262K context, Free]',
    '  swe-2-1-high                 SWE-2.1 High  [262K context, Free]', '',
    'Claude Opus 5.5 (claude-opus-5-5)',
    '  claude-opus-5-5-high         Claude Opus 5.5 High  [200K context, $5 / 1M Input]'].join('\n'));
  process.exit(0);
}
const config = argv[argv.indexOf('--config') + 1];
log({ argv, pid: process.pid, config: JSON.parse(fs.readFileSync(config, 'utf8')) });

const out = (m) => process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
let seq = 1000, sessionId = null, model = 'swe-2-high', mcp = null, mcpSeq = 0, turns = 0, cancelled = false, level = 'high';
const LEVELS = ['medium', 'high', 'max'];
// The session's settings as session/new and set_config_option give them: values listed in groups, like Devin's.
const options = () => [
  { id: 'mode', currentValue: 'accept-edits' },
  { id: 'model', currentValue: model, options: [{ group: 'all', options: ['swe-2-high', 'swe-lv-medium', 'swe-chat', 'swe-ok'].map((value) => ({ value })) }] },
  { id: 'thought_level', currentValue: level, options: LEVELS.map((value) => ({ value })) },
];
const asked = new Map(), mcpPending = new Map();
const update = (u) => out({ method: 'session/update', params: { sessionId, update: u } });
// Devin asks the client before a tool runs; resolves to the option picked.
const ask = (rule) => new Promise((resolve) => {
  const id = ++seq;
  asked.set(id, (r) => { const picked = r.result?.outcome?.optionId ?? r.result?.outcome?.outcome; log({ permission: rule, picked }); resolve(picked); });
  out({ id, method: 'session/request_permission', params: { sessionId, toolCall: { toolCallId: `t${id}`, _meta: { 'cognition.ai/permissionRule': rule } },
    options: [{ optionId: 'allow_once', name: 'Allow', kind: 'allow_once' }, { optionId: 'allow_session', name: 'Allow (session)', kind: 'allow_always' }, { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }] } });
});
const rpc = (method, params) => new Promise((resolve) => { const id = ++mcpSeq; mcpPending.set(id, resolve); mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`); });
// One of our tools, as Devin calls it: a tool_call tagged as an MCP call, a permission ask, then the MCP call.
const call = async (tool, args) => {
  const toolCallId = `mcp_${++seq}`;
  update({ sessionUpdate: 'tool_call', toolCallId, title: `Calling ${tool} from jarvis`, rawInput: args, _meta: { 'cognition.ai/toolName': `mcp__jarvis__${tool}`, 'cognition.ai/eventType': 'mcp_tool_call' } });
  if ((await ask(`mcp__jarvis__${tool}`)) !== 'allow_once') { update({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' }); return null; }
  const r = await rpc('tools/call', { name: tool, arguments: args });
  update({ sessionUpdate: 'tool_call_update', toolCallId, status: r.result?.isError ? 'failed' : 'completed' });
  return r.result;
};
// Its own shell: shown, asked about, run only if allowed (here it never really runs anything).
const ownShell = async (command) => {
  const toolCallId = `exec_${++seq}`;
  update({ sessionUpdate: 'tool_call', toolCallId, title: `Ran ${command}`, kind: 'execute', rawInput: { command } });
  const picked = await ask(`Exec(${command})`);
  update({ sessionUpdate: 'tool_call_update', toolCallId, status: picked === 'allow_once' ? 'completed' : 'failed' });
  return picked;
};
const usage = { totalTokens: 1300, inputTokens: 1200, outputTokens: 80, cachedReadTokens: 200 };

async function prompt(id, params) {
  turns++;
  const text = params.prompt.map((p) => p.text).join('\n');
  const blocks = params.prompt.map((b) => (b.type === 'image' ? { type: 'image', mimeType: b.mimeType, bytes: b.data.length } : { type: b.type, text: b.text }));
  log({ prompt: text, blocks, turn: turns, pid: process.pid });
  const lastText = [...params.prompt].reverse().find((b) => b.type === 'text')?.text ?? '';
  // Fails once in all (a marker beside the log), so the Devin started after the failure answers.
  const failed = `${process.env.FAKE_DEVIN_LOG}.failed`;
  if (model === 'swe-chatfail' && !fs.existsSync(failed)) { fs.writeFileSync(failed, ''); out({ id, error: { code: -32603, message: 'Internal error: upstream exploded' } }); return; }
  const held = !!process.env.FAKE_DEVIN_HOLD && text.includes(process.env.FAKE_DEVIN_HOLD);
  if (held) cancelled = false;
  if ((model === 'swe-chatslow' || held) && !cancelled) {
    const t = setInterval(() => {
      if (!cancelled) { update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: '.' } }); return; }
      clearInterval(t);
      update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'LATE' } }); // after the cancel, as Devin may
      setTimeout(() => out({ id, result: { stopReason: 'cancelled' } }), 150);
    }, 100);
    return;
  }
  if (/^swe-chat/.test(model) || process.env.FAKE_DEVIN_CHAT) {
    const asked = /^call (\w+) (\{.*\})$/.exec(lastText.split('\n').at(-1).replace(/^\[[^\]]*\]\s*/, ''));
    if (asked) log({ called: asked[1], result: await call(asked[1], JSON.parse(asked[2])) });
    if (+process.env.FAKE_DEVIN_DELAY_MS > 0) await new Promise((r) => setTimeout(r, +process.env.FAKE_DEVIN_DELAY_MS));
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'thinking' } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Echo: ' } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: lastText.split('\n').at(-1) } });
    out({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 500, outputTokens: 7, cachedReadTokens: 400 } } });
    return;
  }
  if (model === 'swe-twoturn' && turns === 1) {
    await call('plan', { now: 'First turn' });
    while (!fs.existsSync(process.env.FAKE_DEVIN_GO)) await new Promise((r) => setTimeout(r, 50));
    out({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 1 } } });
  } else if (model === 'swe-twoturn') {
    await call('finish', { outcome: 'Done on the second turn.' });
    out({ id, result: { stopReason: 'end_turn', usage: { inputTokens: 10, outputTokens: 1 } } });
  } else if (model === 'swe-slow') {
    await call('plan', { now: 'Working for a long time' });
    const t = setInterval(() => { if (cancelled) { clearInterval(t); out({ id, result: { stopReason: 'cancelled' } }); } else update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: '…' } }); }, 200);
  } else {
    await call('plan', { now: 'Writing the note' });
    await new Promise((r) => setTimeout(r, 500)); // the row shows it (updates are batched for 300 ms)
    const w = await call('write_file', { path: 'files/note.md', content: '# Hi\n' });
    log({ write: w });
    log({ shell: await ownShell('mkdir made_by_devin') });
    update({ sessionUpdate: 'agent_thought_chunk', content: { type: 'text', text: 'Note written.' } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Do' } });
    update({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ne.' } });
    await call('finish', { outcome: 'Wrote a short note.', files: [{ path: 'files/note.md', what: 'the note' }] });
    out({ id, result: { stopReason: 'end_turn', usage } });
  }
}

let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('end', () => { mcp?.kill(); process.exit(0); });
process.stdin.on('data', (c) => {
  buf += c;
  for (let i; (i = buf.indexOf('\n')) >= 0;) {
    const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
    if (!line) continue;
    const m = JSON.parse(line);
    if (m.id !== undefined && !m.method) { asked.get(m.id)?.(m); asked.delete(m.id); continue; }
    if (m.method === 'initialize') out({ id: m.id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true, mcpCapabilities: { http: true, sse: true } } } });
    else if (m.method === 'session/new') {
      sessionId = 'fake-session';
      log({ sessionNew: m.params });
      const s = m.params.mcpServers[0];
      mcp = spawn(s.command, s.args, { stdio: ['pipe', 'pipe', 'inherit'] });
      let mb = '';
      mcp.stdout.on('data', (d) => {
        mb += d;
        for (let j; (j = mb.indexOf('\n')) >= 0;) { const r = JSON.parse(mb.slice(0, j)); mb = mb.slice(j + 1); mcpPending.get(r.id)?.(r); mcpPending.delete(r.id); }
      });
      rpc('initialize', { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'fake-devin', version: '0' } }).then(async () => {
        mcp.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
        const { result: { tools } } = await rpc('tools/list', {});
        log({ tools: tools.map((t) => t.name) });
        out({ id: m.id, result: { sessionId, configOptions: options() } });
      });
    } else if (m.method === 'session/set_config_option') {
      log({ setConfig: m.params });
      const { configId, value } = m.params;
      // As devin 3000.15 does: one model id per family is accepted (swe-lv-medium, not swe-lv-max), and the effort is
      // its own option, thought_level, with the levels that model has.
      const refused = configId === 'model' ? value === 'swe-nope' || (/^swe-lv-/.test(value) && value !== 'swe-lv-medium')
        : configId === 'thought_level' ? !LEVELS.includes(value) : false;
      if (refused) out({ id: m.id, error: { code: -32602, message: value === 'swe-nope' ? 'Invalid params: model swe-nope is not allowed for this account' : 'Invalid params' } });
      else { if (configId === 'model') model = value; if (configId === 'thought_level') level = value; out({ id: m.id, result: { configOptions: options() } }); }
    } else if (m.method === 'session/prompt') void prompt(m.id, m.params);
    else if (m.method === 'session/cancel') { log({ cancel: true }); cancelled = true; }
    else if (m.id !== undefined) out({ id: m.id, error: { code: -32601, message: `unknown method ${m.method}` } });
  }
});
