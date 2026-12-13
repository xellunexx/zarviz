// "Sign in with Claude" runs replies through Claude Code: it drives the model loop with our system prompt, and our
// tools are served to it as an in-process MCP server. Ported from GG Coder's core/claude-code (loop, events,
// tool-bridge), cut to what Jarvis uses. ClaudeCodeAgent has the surface sidekick.mjs uses of gg-agent's Agent.
import { query as sdkQuery, startup as sdkStartup } from '@anthropic-ai/claude-agent-sdk';
import { AgentStream, argumentHints, capToolResults, unknownToolMessage } from '@kenkaiiii/gg-agent';
import { environmentSecrets, redactValue, resolveToolSchema } from '@kenkaiiii/gg-ai';
import { recordClaudeCodeRateLimit } from '@kenkaiiii/gg-core';
import { ZodError, prettifyError } from 'zod';
import crypto from 'node:crypto';
import { stripWorkspaceHeader } from './anthropicorg.mjs';
import { buildRollingState, renderRollingState } from './rolling.mjs';

export const MCP_SERVER = 'gg';
const TOOL_PREFIX = `mcp__${MCP_SERVER}__`;
const DEFAULT_TOOL_TIMEOUT_MS = 300_000;
// Our own per-tool timeout must fire first so its specific message reaches the model.
const SERVER_TIMEOUT_MARGIN_MS = 60_000;
export const MAX_SEED_CHARS = 60_000;
export const LEGACY_MAX_SEED_CHARS = 400_000;
const COMPACT_TOOL_RESULT_CHARS = 800;
const INTERRUPT_GRACE_MS = 5_000; // how long interrupt() gets before the process is killed
const INTERRUPTED_NOTE = 'Interrupted by the user before this tool call finished.';
const FAILED_NOTE = 'The request failed before this tool call finished.';
const STDERR_TAIL_CHARS = 4_000;
const SYNTHETIC_MODEL = '<synthetic>';
const SPARE_IDLE_MS = 5 * 60_000; // a warm process unused this long is let go (it holds ~250 MB)
// Steering (measured 7 Dec 2026 against Jarvis's own Claude Code sign-in): a user message pushed with priority 'next'
// while the turn runs is taken in at the next tool boundary, in the same turn (one result). One that lands after the
// model's last tool boundary becomes a new turn with its own init and result. So after a result with a steer the turn
// may not have taken in, the run waits this long for that follow-up turn to start before it ends.
const FOLLOW_MS = 3_000;
// Background tasks (ultracode's agents and workflows) outlive the turn that started them: the run stays open until
// each has reported back and Claude Code has answered with what they found, or this long at most.
const LINGER_MAX_MS = 60 * 60_000;
// After the last background task reports, how long Claude Code gets to start the turn that tells its result.
const NOTIFY_FOLLOW_MS = 15_000;
// Ultracode on the chat route: Claude Code's orchestration tools only. Every action they take still goes through
// Jarvis's own tools over the bridge (and their safety checks): no shell, file or web tool of Claude Code's is given.
export const ULTRA_TOOLS = ['Agent', 'Workflow', 'ToolSearch', 'TaskStop'];
const ULTRA_ALLOWED = new Set([...ULTRA_TOOLS, 'StructuredOutput']);
// Denied by name as well (review fix): a deny rule holds for subagents and workflow agents too, and for tools Claude
// Code would allow without asking canUseTool (reads inside the folder, read-only commands). Their work goes through
// our bridged tools instead (read_file, run_command, web_fetch…), with Jarvis's own checks and Allow prompts.
export const ULTRA_DENIED = ['Bash', 'PowerShell', 'BashOutput', 'KillShell', 'KillBash', 'Monitor', 'Read', 'Write', 'Edit', 'MultiEdit',
  'NotebookEdit', 'Glob', 'Grep', 'LSP', 'WebFetch', 'WebSearch', 'Skill', 'AskUserQuestion', 'SendUserFile', 'SendUserMessage',
  'PushNotification', 'EnterWorktree', 'ExitWorktree', 'Artifact', 'ClaudeDesign', 'Projects'];

export const stripToolPrefix = (name) => (name.startsWith(TOOL_PREFIX) ? name.slice(TOOL_PREFIX.length) : name);
export const effortForThinking = (level) => (!level ? undefined : level === 'ultra' ? 'max' : level);

// ---------- events: SDK messages → gg-agent events and our transcript ----------
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
export function toUsage(raw) {
  const u = raw ?? {};
  const usage = { inputTokens: num(u.input_tokens), outputTokens: num(u.output_tokens) };
  const reasoning = num(u.output_tokens_details?.thinking_tokens);
  if (reasoning) usage.reasoningTokens = reasoning;
  if (num(u.cache_read_input_tokens)) usage.cacheRead = num(u.cache_read_input_tokens);
  if (num(u.cache_creation_input_tokens)) usage.cacheWrite = num(u.cache_creation_input_tokens);
  return usage;
}
function addUsage(total, u) {
  total.inputTokens += u.inputTokens; total.outputTokens += u.outputTokens;
  for (const k of ['reasoningTokens', 'cacheRead', 'cacheWrite']) if (u[k]) total[k] = (total[k] ?? 0) + u[k];
}
const STOP_REASONS = new Set(['end_turn', 'tool_use', 'max_tokens', 'pause_turn', 'stop_sequence', 'refusal']);
const toStopReason = (raw) => (STOP_REASONS.has(raw) ? raw : 'end_turn');

function fromSdkBlock(b) {
  switch (b.type) {
    case 'text': return { type: 'text', text: String(b.text ?? '') };
    case 'thinking': return { type: 'thinking', text: String(b.thinking ?? ''), ...(typeof b.signature === 'string' ? { signature: b.signature } : {}) };
    case 'tool_use': return { type: 'tool_call', id: String(b.id), name: stripToolPrefix(String(b.name)), args: b.input ?? {} };
    case 'server_tool_use': return { type: 'server_tool_call', id: String(b.id), name: String(b.name), input: b.input };
    default:
      if (typeof b.tool_use_id === 'string') return { type: 'server_tool_result', toolUseId: b.tool_use_id, resultType: String(b.type), data: b };
      return { type: 'raw', data: b, origin: 'claude-code' };
  }
}
// A tool result Claude Code produced itself (the call never reached our bridge, e.g. it denied it).
function fromSdkToolResult(b) {
  const raw = b.content;
  const content = typeof raw === 'string' ? raw : Array.isArray(raw)
    ? raw.map((p) => (p.type === 'image' && p.source ? { type: 'image', mediaType: String(p.source.media_type ?? 'image/png'), data: String(p.source.data ?? '') } : { type: 'text', text: String(p.text ?? '') }))
    : '';
  return { type: 'tool_result', toolCallId: String(b.tool_use_id), content, ...(b.is_error ? { isError: true } : {}) };
}
const resultText = (c) => (typeof c === 'string' ? c : c.map((p) => (p.type === 'text' ? p.text : `[${p.type}]`)).join('\n'));

export function toSdkUserContent(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return content.map((p) => {
    if (p.type === 'text') return { type: 'text', text: p.text };
    if (p.type === 'image') return { type: 'image', source: { type: 'base64', media_type: p.mediaType, data: p.data } };
    return { type: 'text', text: `[${p.type} attachment omitted: not supported here]` };
  });
}
const toSdkUserMessage = (content) => ({ type: 'user', message: { role: 'user', content }, parent_tool_use_id: null });

// A tool call copied into a reply as text by an earlier session: not part of what was said.
const ECHOED = /^[ \t]*(?:\[called [\w.-]+(?: [^\n]*)?\]|Tool (?:use|result): [^\n]*)[ \t]*$/gm;
// One message as transcript entries: what was said under its role; each tool call and result as its own entry, never
// inside the assistant's words (models copied "[called …]" lines from there into their replies, and they were spoken).
// toolName: how this session's model must call a tool. Saved history keeps names without the MCP prefix; a seed for
// Claude Code must show the prefixed name, or the model copies the bare one and gets "No such tool available".
function messageEntries(m, { compactTools = false, src = null, toolName = (n) => n } = {}) {
  const label = ROLE_LABEL[m.role];
  if (typeof m.content === 'string') return [[label, m.content.replace(ECHOED, '')]];
  const out = [], said = [];
  const flush = () => { if (said.length) out.push([label, said.join('\n').replace(ECHOED, '')]); said.length = 0; };
  for (const p of m.content) {
    if (p.type === 'text') said.push(p.text);
    else if (p.type === 'image' || p.type === 'video') said.push(`(${p.type})`);
    else if (p.type === 'tool_call') { flush(); out.push(['Tool use', `${toolName(p.name)} ${JSON.stringify(p.args)}`]); }
    else if (p.type === 'tool_result') {
      flush();
      const raw = resultText(p.content);
      if (compactTools && raw.length > COMPACT_TOOL_RESULT_CHARS) {
        const preview = raw.slice(0, 220).replace(/\s+/g, ' ').trim();
        const refTag = src ? ` [src=${src}; call ctx_source for full ${raw.length} chars]` : ` [compacted ${raw.length} chars]`;
        out.push([p.isError ? 'Tool error' : 'Tool result', `${preview}…${refTag}`]);
      } else {
        out.push([p.isError ? 'Tool error' : 'Tool result', raw]);
      }
    }
  }
  flush();
  return out;
}
const ROLE_LABEL = { system: 'System', user: 'User', assistant: 'Assistant', tool: 'Tool' };
// Our history as one text block, for a fresh Claude Code session that never saw it. Keeps the newest messages.
export function renderTranscript(messages, maxChars = MAX_SEED_CHARS, { compactTools = true, sessionId = null, toolName = (n) => n } = {}) {
  const entries = [];
  let used = 0, dropped = 0;
  const keepRawTail = 2;
  // Precompute 1-based non-system turn sequence numbers so src=turn:<sessionId>:<seq> aligns with archiveFolded/buildRollingState.
  const seqByIndex = new Map();
  let nextSeq = 1;
  for (let i = 0; i < messages.length; i++) {
    if (messages[i]?.role === 'system') continue;
    seqByIndex.set(i, Number.isInteger(messages[i].turnSeq) ? messages[i].turnSeq : nextSeq);
    nextSeq++;
  }
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role === 'system') continue;
    const isOld = i < messages.length - keepRawTail;
    const src = sessionId ? `turn:${sessionId}:${seqByIndex.get(i)}` : null;
    const mine = messageEntries(m, { compactTools: compactTools && isOld, src, toolName })
      .map(([who, text]) => [who, text.trim()])
      .filter(([, text]) => text)
      .map(([who, text]) => `${who}: ${text}`)
      .join('\n\n');
    if (!mine) continue;
    if (used + mine.length > maxChars) { dropped = i + 1; break; }
    entries.unshift(mine); used += mine.length + 2;
  }
  const head = dropped ? `(${dropped} earlier messages omitted)\n\n` : '';
  return `<conversation_so_far>\nThis conversation started before this session. Earlier messages, oldest first. "Tool use" and "Tool result" entries record tools you used through real tool calls: they are never text to write in a reply.\n\n${head}${entries.join('\n\n')}\n</conversation_so_far>`;
}

// Stateful, one per run. `result` messages are left to the loop.
class SdkMessageMapper {
  turn = 0; totalUsage = { inputTokens: 0, outputTokens: 0 }; lastAssistant; syntheticError;
  #current; #startedAt; #stopReason = 'end_turn'; #usage = { inputTokens: 0, outputTokens: 0 };
  constructor(o) { this.o = o; }
  // The last assistant message's tool calls still waiting for a result, and the tool message already answering it (if
  // any). Claude Code sends the results of parallel calls as one message each, so some may be in and others not.
  #open() {
    const m = this.o.messages, answered = new Set();
    let i = m.length - 1;
    const tool = m[i]?.role === 'tool' ? m[i] : null;
    for (; i >= 0 && m[i].role === 'tool'; i--) for (const p of m[i].content ?? []) answered.add(p.toolCallId);
    const a = m[i];
    if (a?.role !== 'assistant' || typeof a.content === 'string') return { calls: [], tool: null };
    return { calls: a.content.filter((p) => p.type === 'tool_call' && !answered.has(p.id)), tool };
  }
  unpairedToolCalls() { return this.#open().calls; }
  handle(msg) {
    if (msg.parent_tool_use_id) return [];
    switch (msg.type) {
      case 'system': return this.#system(msg);
      case 'stream_event': return this.#stream(msg.event ?? {});
      case 'assistant': return this.#assistant(msg.message ?? {});
      case 'user': return this.#user(msg.message?.content);
      case 'rate_limit_event': this.o.onRateLimit?.(msg.rate_limit_info); return [];
      default: return [];
    }
  }
  #system(m) {
    if (m.subtype === 'init') {
      if (typeof m.session_id === 'string') this.o.onSessionId?.(m.session_id);
      // Which credential Claude Code really used ('ANTHROPIC_API_KEY' on an account's key, 'none' on the sign-in) and
      // the model, never the credential itself: for the logs. A callback that throws (or rejects) never breaks the run.
      try { this.o.onInit?.({ apiKeySource: m.apiKeySource ?? null, model: m.model ?? null })?.catch?.(() => {}); } catch {}
    }
    else if (m.subtype === 'status' && m.status === 'requesting') this.#startedAt ??= Date.now();
    else if (m.subtype === 'api_retry') {
      const reason = m.error_status === 429 ? 'rate_limit' : m.error_status === 529 ? 'overloaded' : 'provider_error';
      return [{ type: 'retry', reason, attempt: num(m.attempt), maxAttempts: num(m.max_retries), delayMs: num(m.retry_delay_ms) }];
    }
    return [];
  }
  #stream(e) {
    switch (e.type) {
      case 'message_start': this.#startedAt ??= Date.now(); this.#stopReason = 'end_turn'; this.#usage = toUsage(e.message?.usage); return [];
      case 'content_block_delta': {
        const d = e.delta ?? {};
        if (d.type === 'text_delta') return [{ type: 'text_delta', text: String(d.text) }];
        if (d.type === 'thinking_delta') return [{ type: 'thinking_delta', text: String(d.thinking) }];
        if (d.type === 'input_json_delta') { const chars = String(d.partial_json ?? '').length; return chars ? [{ type: 'toolcall_delta', chars }] : []; }
        return [];
      }
      case 'message_delta': this.#stopReason = toStopReason(e.delta?.stop_reason); this.#usage = toUsage(e.usage); return [];
      case 'message_stop': {
        this.turn++;
        const completedAt = Date.now(), startedAt = this.#startedAt ?? completedAt, usage = this.#usage;
        addUsage(this.totalUsage, usage);
        this.#startedAt = undefined;
        const out = [{ type: 'turn_end', turn: this.turn, stopReason: this.#stopReason, usage, timing: { startedAt, completedAt, providerDurationMs: completedAt - startedAt } }];
        if (this.#stopReason === 'max_tokens' || this.#stopReason === 'refusal') out.push({ type: 'truncated', reason: this.#stopReason, continued: false });
        return out;
      }
      default: return [];
    }
  }
  #assistant(message) {
    const blocks = Array.isArray(message.content) ? message.content : [];
    if (message.model === SYNTHETIC_MODEL) {
      const text = blocks.map((b) => (b.type === 'text' ? String(b.text) : '')).join('');
      if (text) this.syntheticError = text;
      return [];
    }
    const id = String(message.id ?? '');
    if (!this.#current || this.#current.id !== id) {
      const fresh = { role: 'assistant', content: [] };
      this.#current = { id, message: fresh };
      this.o.messages.push(fresh);
      this.lastAssistant = fresh;
    }
    const events = [];
    for (const b of blocks) {
      const part = fromSdkBlock(b);
      this.#current.message.content.push(part);
      if (part.type === 'server_tool_call') events.push({ type: 'server_tool_call', id: part.id, name: part.name, input: part.input });
      else if (part.type === 'server_tool_result') events.push({ type: 'server_tool_result', toolUseId: part.toolUseId, resultType: part.resultType, data: part.data });
    }
    return events;
  }
  #user(raw) {
    if (!Array.isArray(raw)) return [];
    const blocks = raw.filter((b) => b.type === 'tool_result');
    if (!blocks.length) return [];
    const open = this.#open();
    const calls = new Map(open.calls.map((c) => [c.id, c]));
    const events = [];
    const results = blocks.map((b) => {
      const id = String(b.tool_use_id);
      const bridged = this.o.takeResult(id);
      if (bridged) return bridged;
      const result = fromSdkToolResult(b), call = calls.get(id);
      events.push(
        { type: 'tool_call_start', toolCallId: id, name: call?.name ?? 'tool', args: call?.args ?? {} },
        { type: 'tool_call_end', toolCallId: id, result: resultText(result.content), isError: !!result.isError, durationMs: 0 },
      );
      return result;
    });
    if (open.tool) open.tool.content.push(...results); else this.o.messages.push({ role: 'tool', content: results });
    this.#current = undefined;
    events.push({ type: 'checkpoint', turn: this.turn });
    return events;
  }
  // After an abort: close dangling tool calls so the transcript stays paired.
  pairDanglingToolCalls(note) {
    const { calls: pending, tool } = this.#open();
    if (!pending.length) return;
    const results = pending.map((c) => this.o.takeResult(c.id) ?? { type: 'tool_result', toolCallId: c.id, content: note, isError: true });
    if (tool) tool.content.push(...results); else this.o.messages.push({ role: 'tool', content: results });
    this.#current = undefined;
  }
}

// ---------- tool bridge: our AgentTools as an in-process MCP server ----------
let redaction;
const redactOpts = () => (redaction ??= { secrets: environmentSecrets(process.env) });
function stripNulls(v) {
  if (Array.isArray(v)) return v.map(stripNulls);
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).filter(([, x]) => x !== null).map(([k, x]) => [k, stripNulls(x)]));
  return v;
}
const preview = (c) => (typeof c === 'string' ? c : c.map((b) => (b.type === 'text' ? b.text : `[${b.type} ${b.mediaType}]`)).join('\n'));
const toMcpContent = (c) => (typeof c === 'string' ? (c ? [{ type: 'text', text: c }] : [])
  : c.map((b) => (b.type === 'text' ? { type: 'text', text: b.text } : b.type === 'image' ? { type: 'image', data: b.data, mimeType: b.mediaType } : { type: 'text', text: `[${b.mediaType} omitted: not supported here]` })));

export function createToolBridge({ tools, signal, maxToolResultChars, onEvent }) {
  const results = new Map(), invalidCounts = new Map();
  async function callTool(name, args, toolCallId, cancel) {
    const t0 = Date.now();
    onEvent({ type: 'tool_call_start', toolCallId, name, args });
    let content, details, isError = false, invalidArgAttempt;
    const tool = tools.find((t) => t.name === name);
    if (!tool) { content = unknownToolMessage(name, tools.map((t) => t.name)); isError = true; }
    else {
      try {
        let parsed;
        try { parsed = tool.parameters.parse(args); } catch (first) {
          if (tool.rawInputSchema) throw first;
          try { parsed = tool.parameters.parse(stripNulls(args)); } catch { throw first; }
        }
        const sig = typeof signal === 'function' ? signal() : signal;
        const signals = [cancel, AbortSignal.timeout(tool.timeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS), ...(sig ? [sig] : [])];
        const raw = await tool.execute(parsed, { signal: AbortSignal.any(signals), toolCallId, onUpdate: (update) => onEvent({ type: 'tool_call_update', toolCallId, update }) });
        const out = typeof raw === 'string' ? { content: raw } : raw;
        content = out.content; details = out.details;
        for (const k of invalidCounts.keys()) if (k.startsWith(`${name}:`)) invalidCounts.delete(k);
      } catch (err) {
        isError = true;
        if (err instanceof ZodError) {
          const pretty = prettifyError(err), key = `${name}:${pretty}`;
          invalidArgAttempt = (invalidCounts.get(key) ?? 0) + 1;
          invalidCounts.set(key, invalidArgAttempt);
          const hints = argumentHints(tool, args);
          content = `Invalid arguments for tool \`${name}\`:\n${pretty}${hints ? `\n${hints}` : ''}\nRe-issue the call with each field as the correct type.`;
        } else content = err instanceof Error ? err.message : String(err);
      }
    }
    content = redactValue(content, redactOpts()); details = redactValue(details, redactOpts());
    onEvent({ type: 'tool_call_end', toolCallId, result: preview(content), details, isError, durationMs: Date.now() - t0, ...(invalidArgAttempt === undefined ? {} : { invalidArgAttempt }) });
    const result = { type: 'tool_result', toolCallId, content, isError };
    capToolResults([result], maxToolResultChars);
    return result;
  }

  let callCount = 0;
  const instance = {
    async connect(transport) {
      const inFlight = new Map();
      const reply = (id, body) => void transport.send({ jsonrpc: '2.0', id, ...body }).catch(() => {});
      transport.onclose = () => { for (const c of inFlight.values()) c.abort(); inFlight.clear(); };
      transport.onmessage = (message) => {
        const { id, method, params = {} } = message;
        if (method === 'notifications/cancelled') return void inFlight.get(params.requestId)?.abort();
        if (id === undefined || id === null || !method) return;
        if (method === 'initialize') {
          return reply(id, { result: { protocolVersion: params.protocolVersion ?? '2025-11-25', capabilities: { tools: { listChanged: true } }, serverInfo: { name: MCP_SERVER, version: '1.0.0' } } });
        }
        if (method === 'ping') return reply(id, { result: {} });
        if (method === 'tools/list') {
          const list = [];
          for (const tool of tools) {
            try { list.push({ name: tool.name, description: tool.description, inputSchema: resolveToolSchema(tool), _meta: { 'anthropic/alwaysLoad': true } }); } catch {} // unconvertible schema: left out
          }
          return reply(id, { result: { tools: list } });
        }
        if (method === 'tools/call') {
          const controller = new AbortController();
          inFlight.set(id, controller);
          const metaId = params._meta?.['claudecode/toolUseId'];
          const toolCallId = typeof metaId === 'string' ? metaId : `gg_call_${++callCount}`;
          void callTool(String(params.name), params.arguments ?? {}, toolCallId, controller.signal)
            .then((result) => { results.set(toolCallId, result); reply(id, { result: { content: toMcpContent(result.content), ...(result.isError ? { isError: true } : {}) } }); })
            .finally(() => inFlight.delete(id));
          return;
        }
        reply(id, { error: { code: -32601, message: `Method not found: ${method}` } });
      };
      await transport.start?.();
    },
  };
  const longest = Math.max(DEFAULT_TOOL_TIMEOUT_MS, ...tools.map((t) => t.timeoutMs ?? 0));
  return {
    config: { type: 'sdk', name: MCP_SERVER, instance, timeout: longest + SERVER_TIMEOUT_MARGIN_MS },
    allowedTools: () => tools.map((t) => TOOL_PREFIX + t.name),
    takeResult(id) { const r = results.get(id); results.delete(id); return r; },
  };
}

// ---------- loop ----------
class Channel {
  #items = []; #waiter; #closed = false;
  push(x) { if (this.#closed) return; this.#items.push(x); this.#waiter?.(); }
  end() { this.#closed = true; this.#waiter?.(); }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (this.#items.length) yield this.#items.shift();
      if (this.#closed) return;
      await new Promise((r) => (this.#waiter = r));
      this.#waiter = undefined;
    }
  }
}
const isAbortLike = (err) => /abort/i.test(err instanceof Error ? err.message : String(err)) || err?.name === 'AbortError';

// ---------- warm spare ----------
// Starting Claude Code costs ~0.7 s before the model is even asked (process, config, MCP handshake). A spare is
// started ahead of the next request with the same options and taken by it; anything that differs (model, system
// prompt, tools, session to resume) starts cold as before. At most one, let go after SPARE_IDLE_MS unused.
let spare = null;
const sha = (x) => crypto.createHash('sha256').update(typeof x === 'string' ? x : JSON.stringify(x)).digest('hex').slice(0, 16);
const spareKey = (o, resume) => sha([o.executable, o.cwd, o.model, sha(o.system ?? ''), (o.tools ?? []).map((t) => t.name), o.maxTurns ?? 0, o.thinking ?? null, resume ?? null, sha(o.env ?? {}), o.ultracode ? 1 : 0]);
export function closeSpare() {
  const s = spare; spare = null;
  if (!s) return;
  clearTimeout(s.timer);
  s.warm.then((w) => w?.close()).catch(() => {});
}
/** The chat route's Claude Code tools. Off: none (only ours, over the bridge). Ultracode: its orchestration tools
 *  (agents, workflows) and the session setting that turns ultracode on; the tools that set work going after the run
 *  stay refused, and anything else Claude Code has is denied, so every action still goes through our tools. */
export function chatToolPolicy(ultracode) {
  if (!ultracode) return { tools: [], disallowedTools: [], settings: null, allows: (name) => name.startsWith(TOOL_PREFIX) };
  return {
    tools: [...ULTRA_TOOLS],
    disallowedTools: [...LATER_TOOLS, ...ULTRA_DENIED],
    settings: { ultracode: true, enableWorkflows: true },
    allows: (name) => name.startsWith(TOOL_PREFIX) || ULTRA_ALLOWED.has(name),
  };
}
// Everything a query is started with; `link` carries what's only known once a request takes it.
function sdkOptions(o, resume, link) {
  const bridge = createToolBridge({ tools: o.tools ?? [], signal: () => link.signal, onEvent: (event) => link.onEvent?.(event) });
  const abortController = new AbortController();
  const effort = effortForThinking(o.thinking);
  const ultra = chatToolPolicy(o.ultracode);
  const options = {
    cwd: o.cwd,
    model: o.model,
    systemPrompt: { type: 'custom', prompt: o.system ?? '' },
    tools: ultra.tools, // none of Claude Code's own tools but, under ultracode, its orchestration ones: actions are ours, through the bridge
    settingSources: [],
    strictMcpConfig: true,
    mcpServers: { [MCP_SERVER]: bridge.config },
    allowedTools: bridge.allowedTools(),
    ...(ultra.disallowedTools.length ? { disallowedTools: ultra.disallowedTools } : {}),
    ...(ultra.settings ? { settings: ultra.settings } : {}),
    canUseTool: async (name, toolInput) => (ultra.allows(name) ? { behavior: 'allow', updatedInput: toolInput } : { behavior: 'deny', message: `${name} is not available in Jarvis.` }),
    includePartialMessages: true,
    pathToClaudeCodeExecutable: o.executable,
    env: o.env,
    abortController,
    stderr: (d) => link.stderr?.(d),
    ...(resume ? { resume } : {}),
    ...(o.maxTurns ? { maxTurns: o.maxTurns } : {}),
    ...(effort ? { thinking: { type: 'adaptive' }, effort } : { thinking: { type: 'disabled' } }),
  };
  return { bridge, abortController, options };
}
// ---------- Claude Code with its own tools (the claude_code agent type) ----------
// The user's own Claude Code does the task: its tools, its prompt, their skills, plugins, MCP servers and CLAUDE.md,
// signed in its own way. Jarvis adds only its plan and finish tools (through the bridge) and the guard hook
// (ccguard.mjs). access: 'edit' (edits go through, the shell is refused) or 'full' (every permission check skipped).
const SHELL_TOOLS = new Set(['Bash', 'PowerShell', 'BashOutput', 'KillShell', 'KillBash', 'Monitor']);
// Refused outright (review fix, 29 Nov): an allow rule in the user's or a trusted project's settings decides before
// canUseTool is asked. Both levels: the tools that set work going after the run.
const LATER_TOOLS = ['CronCreate', 'CronDelete', 'RemoteTrigger', 'ScheduleWakeup'];
// Strip credentials from Jarvis's environment; for ANTHROPIC_CUSTOM_HEADERS drop only a stray anthropic-workspace-id line.
const NOT_PASSED = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'CLAUDE_CODE_OAUTH_TOKEN', 'CLAUDE_CODE_OAUTH_REFRESH_TOKEN', 'CLAUDE_CONFIG_DIR'];
// Own Claude Code runs only on the user's own Claude sign-in (Decision D1): never inject an org key or org workspace.
export function ownSdkOptions({ access, cwd, model, append = '', trusted = false, guard = [], bridge, executable, abortController, stderr, resume }) {
  const env = { ...process.env };
  for (const k of NOT_PASSED) delete env[k];
  const kept = stripWorkspaceHeader(env.ANTHROPIC_CUSTOM_HEADERS);
  if (kept) env.ANTHROPIC_CUSTOM_HEADERS = kept; else delete env.ANTHROPIC_CUSTOM_HEADERS;
  const full = access === 'full';
  return {
    cwd,
    ...(model ? { model } : {}),
    tools: { type: 'preset', preset: 'claude_code' },
    systemPrompt: { type: 'preset', preset: 'claude_code', append },
    settingSources: trusted ? ['user', 'project', 'local'] : ['user'],
    mcpServers: { [MCP_SERVER]: bridge.config },
    allowedTools: bridge.allowedTools(),
    permissionMode: full ? 'bypassPermissions' : 'acceptEdits',
    disallowedTools: [...LATER_TOOLS, ...(full ? [] : [...SHELL_TOOLS])],
    ...(full ? { allowDangerouslySkipPermissions: true } : {}),
    canUseTool: async (name, toolInput) => (!full && SHELL_TOOLS.has(name)
      ? { behavior: 'deny', message: 'Commands are off for this run (Edit files only). Say so in finish if the task needs them.' }
      : { behavior: 'allow', updatedInput: toolInput }),
    hooks: { PreToolUse: guard },
    includePartialMessages: true,
    pathToClaudeCodeExecutable: executable,
    env,
    ...(abortController ? { abortController } : {}),
    ...(stderr ? { stderr } : {}),
    ...(resume ? { resume } : {}),
  };
}
/** Whether Claude Code already trusts this folder (its ~/.claude.json entry has the trust dialog accepted). */
export function trustedByClaudeCode(dir, claudeJson, platform = process.platform) {
  const key = (p) => { const s = String(p).replace(/\\/g, '/').replace(/(.)\/+$/, '$1'); return platform === 'win32' || platform === 'darwin' ? s.toLowerCase() : s; };
  const want = key(dir);
  return Object.entries(claudeJson?.projects ?? {}).some(([k, v]) => key(k) === want && v?.hasTrustDialogAccepted === true);
}
function ownOptions(o, resume, link) {
  const bridge = createToolBridge({ tools: o.tools ?? [], signal: () => link.signal, onEvent: (event) => link.onEvent?.(event) });
  const abortController = new AbortController();
  return { bridge, abortController, options: ownSdkOptions({ ...o.own, cwd: o.cwd, model: o.model, append: o.system ?? '', bridge, executable: o.executable, abortController, stderr: (d) => link.stderr?.(d), resume }) };
}

/** Starts a spare for a next request with these options, unless one is already waiting for exactly that. */
export function warmSpare(o, resume) {
  const key = spareKey(o, resume);
  if (spare?.key === key) { clearTimeout(spare.timer); spare.timer = setTimeout(closeSpare, SPARE_IDLE_MS); spare.timer.unref?.(); return; }
  closeSpare();
  const link = {}, made = sdkOptions(o, resume, link);
  const warm = Promise.resolve().then(() => (o.startup ?? sdkStartup)({ options: made.options })).catch(() => null);
  spare = { key, link, ...made, warm, timer: setTimeout(closeSpare, SPARE_IDLE_MS) };
  spare.timer.unref?.();
}
function takeSpare(o, resume) {
  const s = spare;
  if (!s) return null;
  spare = null; clearTimeout(s.timer);
  if (s.key === spareKey(o, resume)) return s;
  s.warm.then((w) => w?.close()).catch(() => {});
  return null;
}

// One run: `messages` ends with the pending user turn(s); assistant and tool messages are appended to it.
async function* claudeCodeLoop(messages, o) {
  const channel = new Channel();
  let aborted = !!o.signal?.aborted, stderrTail = '';
  let start = messages.length;
  // Resumed: the session already has everything but the last o.unsent messages (a steer recorded at the end of the
  // last run is in it already, and is not sent twice).
  const floor = o.resume && Number.isFinite(o.unsent) ? Math.max(0, messages.length - o.unsent) : 0;
  while (start > floor && messages[start - 1].role === 'user') start--;
  const prior = messages.slice(0, start);
  const first = messages.slice(start).flatMap((m) => toSdkUserContent(m.content));
  if (!o.resume && prior.some((m) => m.role !== 'system')) {
    const compactTools = o.compactTools !== false;
    const seedBudget = Number.isFinite(o.maxSeedChars) ? o.maxSeedChars : MAX_SEED_CHARS;
    const seedSid = o.sessionId ?? null;
    // Same naming rule as the bridge's allowedTools: our tools are called as TOOL_PREFIX + name in this session.
    const bridged = new Set((o.tools ?? []).map((t) => t.name));
    const toolName = (n) => (bridged.has(n) ? TOOL_PREFIX + n : n);
    const transcriptSeed = renderTranscript(prior, seedBudget, { compactTools, sessionId: seedSid, toolName });
    const rollingBlock = (compactTools && seedSid)
      ? renderRollingState(buildRollingState(prior, { sessionId: seedSid }))
      : '';
    first.unshift({ type: 'text', text: rollingBlock ? `${rollingBlock}\n\n${transcriptSeed}` : transcriptSeed });
  }
  if (!first.length) first.push({ type: 'text', text: 'Continue.' });

  // A warm spare if one was started for exactly this; else (or if it turns out dead) a fresh process.
  const link = { signal: o.signal, onEvent: (event) => channel.push({ kind: 'event', event }), stderr: (d) => { stderrTail = (stderrTail + d).slice(-STDERR_TAIL_CHARS); } };
  let run, input, q, warmUsed = false;
  // Steering: a message for the running turn goes into its input as Claude Code's own queued prompt does.
  // Order, not wall time (two can share a millisecond): one counter ticks when a steer is pushed and when the pump
  // reads an SDK message from Claude Code (begin below), never when this loop gets to it, so a slow reader of this
  // stream can't make a steer look taken in. carry: steers a failed attempt had taken (the fresh retry), sent again.
  let clock = 0;
  const tick = () => ++clock;
  const steered = [...(o.steerBox?.carry?.splice(0) ?? [])], unrecorded = steered.map((text) => ({ text, at: tick() }));
  let steerOpen = true, lastSteerAt = steered.length ? clock : 0;
  const steerMsg = (text) => ({ ...toSdkUserMessage([{ type: 'text', text }]), priority: 'next' });
  const steer = (raw) => {
    const text = String(raw ?? '').trim();
    if (!steerOpen || aborted || !input || !text) return false;
    input.push(steerMsg(text));
    const at = tick();
    steered.push(text); unrecorded.push({ text, at }); lastSteerAt = at;
    channel.push({ kind: 'steered' });
    return true;
  };
  // Into the transcript, steers pushed by `upTo`: only at a point where a user message is valid (a turn starting, right
  // after a tool result) and the model has had them, or at the very end. Returns what it recorded: at a turn start or
  // after a tool result the model really took those in, and the run says so (steering_message, as gg-agent does).
  const recordSteers = (upTo = Infinity) => {
    const taken = [];
    while (unrecorded.length && unrecorded[0].at <= upTo) { const { text } = unrecorded.shift(); messages.push({ role: 'user', content: text }); taken.push(text); }
    return taken;
  };
  if (o.steerBox) { o.steerBox.steer = steer; o.steerBox.lingering = false; }
  const begin = async (s) => {
    const fresh = {};
    run = s ?? { link: fresh, ...(o.own ? ownOptions(o, o.resume, fresh) : sdkOptions(o, o.resume, fresh)) };
    Object.assign(run.link, link);
    input = new Channel();
    input.push(toSdkUserMessage(first));
    for (const text of steered) input.push(steerMsg(text)); // a restart (the spare died) keeps what was steered in
    const w = s ? await s.warm : null;
    warmUsed = !!w;
    q = w ? w.query(input) : (o.query ?? sdkQuery)({ prompt: input, options: run.options });
    if (aborted) { input.end(); q.interrupt().catch(() => {}); }
    let seen = false;
    try { for await (const message of q) { seen = true; channel.push({ kind: 'sdk', message, at: tick() }); } channel.push({ kind: 'end' }); }
    catch (error) {
      if (warmUsed && !seen && !aborted) { try { q.close(); } catch {} return begin(null); } // the spare died while parked
      channel.push({ kind: 'error', error });
    }
  };
  const mapper = new SdkMessageMapper({ messages, takeResult: (id) => run.bridge.takeResult(id), onSessionId: o.onSessionId, onRateLimit: o.onRateLimit, onInit: o.onInit });
  void begin(o.keepWarm ? takeSpare(o, o.resume) : null);

  let killTimer;
  const onAbort = () => {
    aborted = true;
    input?.end();
    q?.interrupt().catch(() => {});
    killTimer = setTimeout(() => run?.abortController.abort(), INTERRUPT_GRACE_MS);
    channel.push({ kind: 'wake' });
  };
  if (aborted) onAbort(); else o.signal?.addEventListener('abort', onAbort, { once: true });

  let hitMaxTurns = false, costUsd = null, finished = false;
  // After a result the run may linger, because more is coming that belongs to this request:
  // - a steer pushed after the current turn started, which the turn may not have taken in (then Claude Code runs a
  //   follow-up turn for it at once): wait FOLLOW_MS for that turn to start;
  // - a background task still running, or one that reported during this turn (Claude Code then runs a turn to tell
  //   what it found): wait for it, LINGER_MAX_MS at most from the first result.
  // afterResult: lingering, and no new turn has started yet. A new top-level turn ends the wait; its result decides
  // again. Subagents' own messages (parent_tool_use_id) never count as a turn of ours.
  const tasks = new Map(); // task id → { t0, bg, toolUseId }
  let afterResult = false, lingerTimer = null, lingerArmedAt = 0, lingerUntil = 0, lingerEndAt = 0, turnStartAt = 0, lastBgNoticeAt = 0, prevResultAt = 0;
  const openBg = () => [...tasks.values()].some((t) => t.bg);
  // capped: the wait for background tasks, LINGER_MAX_MS at most from the first one. The short waits (a follow-up turn
  // for a steer or a task's report) each need a new event to be armed again, so they always run their full length.
  const linger = (ms, capped = false) => {
    clearTimeout(lingerTimer);
    if (capped) lingerUntil ||= Date.now() + LINGER_MAX_MS;
    lingerArmedAt = tick();
    const wait = Math.max(0, capped ? Math.min(ms, lingerUntil - Date.now()) : ms);
    lingerEndAt = Date.now() + wait;
    lingerTimer = setTimeout(() => channel.push({ kind: 'linger_end' }), wait);
  };
  const waitAfterResult = (notice) => (openBg() ? linger(LINGER_MAX_MS, true) : linger(notice ? NOTIFY_FOLLOW_MS : FOLLOW_MS));
  const stopLinger = () => { clearTimeout(lingerTimer); lingerTimer = null; };
  const topLevel = (m) => !m.parent_tool_use_id;
  try {
    for await (const item of channel) {
      if (item.kind === 'wake') { if (afterResult) break; continue; }
      if (item.kind === 'steered') { if (afterResult && !openBg()) linger(Math.max(FOLLOW_MS, lingerEndAt - Date.now())); continue; }
      if (item.kind === 'linger_end') {
        if (!afterResult) continue;
        // A steer that came in after the wait was armed (its 'steered' item may still be behind this one): wait for it.
        if (lastSteerAt > lingerArmedAt) { linger(FOLLOW_MS); continue; }
        steerOpen = false;
        break;
      }
      if (item.kind === 'event') { if (!aborted) yield item.event; continue; }
      if (item.kind === 'end') break;
      if (item.kind === 'error') {
        if (aborted || isAbortLike(item.error)) break;
        throw item.error instanceof Error ? item.error : new Error(String(item.error));
      }
      const message = item.message;
      // After Stop, keep the transcript in step until Claude Code reports the interrupted result, but stop emitting.
      if (aborted) { if (message.type === 'result') break; mapper.handle(message); continue; }
      if (message.type === 'system' && ['task_started', 'task_updated', 'task_notification'].includes(message.subtype)) {
        const wasBg = tasks.get(String(message.task_id ?? ''))?.bg;
        const ev = taskEvent(message, tasks);
        if (ev) yield ev;
        if (message.subtype === 'task_notification' && wasBg) {
          lastBgNoticeAt = item.at;
          if (afterResult) {
            if (o.steerBox) o.steerBox.lingering = openBg();
            waitAfterResult(true);
          }
        }
        continue;
      }
      const isTurnStart = topLevel(message) && message.type === 'system' && message.subtype === 'init';
      if (isTurnStart) { turnStartAt = item.at; for (const content of recordSteers(item.at)) yield { type: 'steering_message', content }; }
      if (afterResult && topLevel(message) && (isTurnStart || message.type === 'assistant' || message.type === 'stream_event')) {
        afterResult = false;
        if (o.steerBox) o.steerBox.lingering = false;
        stopLinger(); // the follow-up turn has started: its result decides again
      }
      if (message.type !== 'result') {
        yield* mapper.handle(message);
        if (message.type === 'user' && Array.isArray(message.message?.content)) {
          const ids = message.message.content.filter((b) => b.type === 'tool_result').map((b) => String(b.tool_use_id));
          if (ids.length) {
            // Right after the last result of a batch (where the model took them in), never between one call and its result.
            if (topLevel(message) && !mapper.unpairedToolCalls().length) for (const content of recordSteers(item.at)) yield { type: 'steering_message', content };
            // A foreground task (the tool call waited on it) is over when its tool call's result is in, notified or
            // not, at any depth: tool ids are unique, and a subagent's own foreground agent ends the same way.
            for (const [id, t] of tasks) if (!t.bg && ids.includes(t.toolUseId)) { const ev = taskEvent({ subtype: 'task_notification', task_id: id, status: 'completed' }, tasks); if (ev) yield ev; }
          }
        }
        continue;
      }
      if (message.subtype === 'error_max_turns') { hitMaxTurns = true; break; }
      if (message.subtype !== 'success') {
        const detail = (message.errors ?? []).join('\n') || mapper.syntheticError || stderrTail.trim();
        throw new Error(detail || `Claude Code stopped: ${message.subtype}`);
      }
      if (message.is_error) throw new Error(message.result || mapper.syntheticError || 'Claude Code request failed.');
      // A running total for the whole query (sdk.d.ts: "read the latest result rather than summing").
      if (typeof message.total_cost_usd === 'number') costUsd = message.total_cost_usd;
      // A steer stamped before this turn's start may still have missed it (it reached Claude Code just after the turn
      // was taken), so any steer since the previous result gets the short wait too.
      const steerPending = lastSteerAt > turnStartAt || lastSteerAt > prevResultAt, noticePending = lastBgNoticeAt > turnStartAt;
      prevResultAt = item.at;
      if (openBg() || steerPending || noticePending) {
        afterResult = true;
        if (o.steerBox) o.steerBox.lingering = openBg() && !unrecorded.length;
        waitAfterResult(noticePending);
        continue;
      }
      steerOpen = false;
      break;
    }
    finished = true;
  } finally {
    steerOpen = false;
    if (o.steerBox) {
      if (o.steerBox.steer === steer) o.steerBox.steer = null;
      o.steerBox.lingering = false;
    }
    if (!finished && o.steerBox) o.steerBox.carry = [...steered]; // a failed attempt: a retry sends them again
    // A failed attempt still keeps what it was told in the transcript, after closing any tool call left open (a fresh
    // retry drops this attempt's messages and sends the carried steers instead).
    if (!finished && !aborted) { mapper.pairDanglingToolCalls(FAILED_NOTE); recordSteers(); }
    stopLinger();
    o.signal?.removeEventListener('abort', onAbort);
    input?.end(); channel.end();
    if (killTimer) clearTimeout(killTimer);
    q?.close();
  }
  // Stop first closes any tool call left open (a tool call must be followed by its result), then what was steered in
  // but never followed by a reply of its own: still part of what was sent.
  if (aborted) mapper.pairDanglingToolCalls(INTERRUPTED_NOTE);
  // These no turn took in (no steering_message was said for them): the caller may run them as the next request
  // instead (ClaudeCodeAgent.releaseUntakenSteers), so what Jarvis said it would add is never silently left.
  const untaken = recordSteers();
  if (o.steerBox) o.steerBox.untaken = untaken;
  if (hitMaxTurns) yield { type: 'max_turns', totalTurns: mapper.turn, maxTurns: o.maxTurns ?? 0 };
  yield { type: 'agent_done', totalTurns: mapper.turn, totalUsage: { ...mapper.totalUsage }, ...(costUsd != null ? { costUsd } : {}) };
  return { message: mapper.lastAssistant ?? { role: 'assistant', content: [] }, totalTurns: mapper.turn, totalUsage: { ...mapper.totalUsage } };
}

// A background task's start and end as a tool call of the turn, so the request shows it running (and the chat's
// stall watch, which a running tool pauses, doesn't give up on a workflow that takes a while). Ambient tasks
// (watchers, ones that never show in a transcript) are left out: they aren't work and may never report back.
// open: task id → { t0, bg (runs in the background, so it outlives its tool call), toolUseId (the call that started it) }.
export function taskEvent(m, open) {
  const id = String(m.task_id ?? '');
  if (!id) return null;
  if (m.subtype === 'task_started') {
    if (m.ambient || m.skip_transcript) return null;
    // Foreground only when Claude Code says the spawning call blocks on it (is_backgrounded: false); a task that
    // doesn't say (a workflow, a remote agent: their call returns at once) runs in the background.
    open.set(id, { t0: Date.now(), bg: m.is_backgrounded !== false, toolUseId: m.tool_use_id ? String(m.tool_use_id) : null });
    return { type: 'tool_call_start', toolCallId: `task:${id}`, name: 'background_task', args: { description: String(m.description ?? '').slice(0, 200), ...(m.subagent_type ? { agent: String(m.subagent_type) } : {}) } };
  }
  const t = open.get(id);
  if (!t) return null;
  if (m.subtype === 'task_updated') { if (m.patch?.is_backgrounded === true) t.bg = true; return null; } // moved to the background
  if (m.subtype !== 'task_notification') return null;
  open.delete(id);
  return { type: 'tool_call_end', toolCallId: `task:${id}`, result: String(m.summary ?? m.status ?? ''), isError: m.status !== 'completed', durationMs: Date.now() - t.t0 };
}

// ---------- agent ----------
// Which message Claude Code saw last, as words and tool ids only: saving a session drops old images, and the
// fingerprint must still match after the agent is rebuilt from disk.
export function fingerprint(m) {
  const parts = typeof m?.content === 'string' ? [m.content] : (m?.content ?? []).map((p) => p.text ?? p.id ?? p.toolCallId ?? p.type);
  return crypto.createHash('sha256').update(JSON.stringify([m?.role, parts])).digest('hex').slice(0, 32);
}
// The Claude Code session to continue, or undefined when our history no longer matches it (trimmed, rewritten,
// or turns from another provider), so a fresh one is seeded with the transcript instead.
export function resumeId(state, messages) {
  if (!state?.count) return undefined;
  const history = messages.filter((m) => m.role !== 'system');
  if (history.length < state.count || fingerprint(history[state.count - 1]) !== state.anchor) return undefined;
  return history.slice(state.count).every((m) => m.role === 'user') ? state.sessionId : undefined;
}

/**
 * prompt(content) → AgentStream, getMessages(), setSignal(), steer(msg), running, setUltracode(on). Options: model, system, priorMessages, tools, maxTurns,
 * thinking, signal, transformContext, executable, cwd, env, resume ({ sessionId, count, anchor } or null),
 * onResume(state), onRateLimit, onInit({ apiKeySource, model }) (at each turn's init: which credential Claude Code
 * used, never its value), own ({ access, trusted, guard, authEnv? }: Claude Code's own tools, ownSdkOptions),
 * query (test seam).
 */
export class ClaudeCodeAgent {
  #running = false;
  #steerBox = { steer: null, carry: [], lingering: false };
  #liveTail = null;
  constructor(options) {
    this.options = options;
    this.resume = options.resume ?? null;
    this.messages = [...(options.system ? [{ role: 'system', content: options.system }] : []), ...(options.priorMessages ?? [])];
  }
  getMessages() { return this.#liveTail ? [...this.messages, ...this.#liveTail()] : [...this.messages]; }
  /** keepWarm only: start a Claude Code process now for the next prompt, so it doesn't wait for one to start. */
  warm() {
    if (!this.options.keepWarm || this.#running) return;
    warmSpare(this.options, resumeId(this.resume, [...this.messages, { role: 'user', content: '' }]));
  }
  setSignal(signal) { this.options = { ...this.options, signal }; }
  get running() { return this.#running; }
  get lingering() { return this.#running && this.#steerBox.lingering === true; }
  /** Ultracode for the next prompt(s): Claude Code's agents and workflows on this route (chatToolPolicy). */
  setUltracode(on) { this.options = { ...this.options, ultracode: !!on }; }
  /** A message for the turn that is running, taken in at its next step. msg: text or { content }. → true when the
   *  running turn took it; false when nothing is running that can (it has ended, or was stopped). */
  steer(msg) {
    const text = typeof msg === 'string' ? msg : typeof msg?.content === 'string' ? msg.content
      : Array.isArray(msg?.content) ? msg.content.filter((p) => p.type === 'text').map((p) => p.text).join('\n') : '';
    return this.#running && typeof this.#steerBox.steer === 'function' ? this.#steerBox.steer(text) === true : false;
  }
  /** Steers the last run accepted that no turn took in (it ended first): taken off the end of the transcript, where
   *  the run left them, so the caller can run them as the next request without the history holding them twice.
   *  → how many, the newest steers of the run. A shorter history only means the next run seeds a fresh session. */
  releaseUntakenSteers() {
    const left = this.#steerBox.untaken?.splice(0) ?? [];
    let n = 0;
    for (let i = left.length - 1; i >= 0; i--) {
      const m = this.messages.at(-1);
      if (m?.role !== 'user' || m.content !== left[i]) break;
      this.messages.pop(); n++;
    }
    return n;
  }
  prompt(content) {
    if (this.#running) throw new Error('Agent is already running');
    this.#running = true;
    this.messages.push({ role: 'user', content });
    return new AgentStream(this.#run(), () => { this.#running = false; });
  }
  async *#run() {
    const o = this.options;
    let resume = resumeId(this.resume, this.messages);
    // The live block and trimming apply to what's sent, not to the saved history.
    const loopMsgs = [...(o.transformContext ? await o.transformContext(this.messages, {}) : this.messages)];
    const base = loopMsgs.length;
    this.#liveTail = () => loopMsgs.slice(base);
    let sessionId = resume;
    // Resumed: how many of the last messages the session doesn't have yet (the new prompt; resumeId checked they're all
    // the user's).
    const unsent = this.messages.filter((m) => m.role !== 'system').length - (this.resume?.count ?? 0);
    const start = (r) => claudeCodeLoop(loopMsgs, {
      ...o, resume: r, unsent: r ? unsent : undefined, steerBox: this.#steerBox,
      onSessionId: (id) => { sessionId = id; },
      onRateLimit: o.onRateLimit ?? ((info) => void recordClaudeCodeRateLimit(info).catch(() => {})),
    });
    try {
      // A session kept from an earlier run (or an earlier Jarvis, from the session file) may be gone from Claude Code's
      // own store by now (it prunes old ones). Failing before anything came back, the run starts once more as a fresh
      // session seeded with the history, instead of failing the request.
      this.#steerBox.carry = []; this.#steerBox.untaken = [];
      let run = start(resume), yielded = false;
      for (;;) {
        let step;
        try { step = await run.next(); } catch (err) {
          if (!resume || yielded || o.signal?.aborted || !SESSION_GONE.test(String(err?.message ?? err))) { this.#steerBox.carry = []; throw err; }
          o.onResumeFailed?.(err);
          resume = undefined; sessionId = undefined; this.resume = null;
          loopMsgs.length = base;
          run = start(undefined);
          continue;
        }
        if (step.done) return step.value;
        yielded = true;
        yield step.value;
      }
    } finally {
      this.#liveTail = null;
      this.messages.push(...loopMsgs.slice(base));
      if (sessionId) {
        const history = this.messages.filter((m) => m.role !== 'system');
        this.resume = { sessionId, count: history.length, anchor: fingerprint(history.at(-1)) };
        o.onResume?.(this.resume);
      }
      if (o.keepWarm) warmSpare(o, resumeId(this.resume, [...this.messages, { role: 'user', content: '' }]));
    }
  }
}

// Claude Code's own words when asked to resume a session it no longer has. Anything else (sign-in, limits, network) is
// not a reason to throw the session away: it fails as it is.
export const SESSION_GONE = /no conversation found|conversation\b.*\bnot found|session\b.*\b(?:not found|does not exist|no longer exists)/i;
export const CLAUDE_CODE_UPDATING = 'Claude Code is updating. Ask me again in a minute.';
// An app update can move gg-core's pinned Claude Code version, leaving a signed-in user without the binary (#101):
// fetch the pinned one in the background instead of asking them to sign in again. resolve/ensure: gg-core's.
export function claudeCodeInstaller({ resolve, ensure, log = () => {} }) {
  let running = null, failed = null;
  const start = () => {
    if (running || resolve()) return running;
    failed = null;
    running = ensure().then(() => log({ ok: true }), (e) => { failed = e; log({ ok: false, error: String(e?.message ?? e) }); })
      .finally(() => { running = null; });
    return running;
  };
  return {
    start,
    // The binary, else an error to show: it's being fetched, or why the last try failed (asking again retries).
    binary() {
      const bin = resolve();
      if (bin) return bin;
      const last = running ? null : failed;
      start();
      throw new Error(last ? `Claude Code didn't update: ${last?.message ?? last}` : CLAUDE_CODE_UPDATING);
    },
  };
}
