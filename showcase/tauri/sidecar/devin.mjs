// Devin (the local Devin CLI, headless) as an engine for background agents: `devin acp` runs the model loop and talks
// the Agent Client Protocol (JSON-RPC 2.0, one message per line) over its stdio. Our tools reach it as an MCP server
// given at session/new, so every file, command and URL still goes through safety.mjs and the Allow prompts, and plan
// and finish work as on the other routes. DevinAgent has the surface agentrun.mjs uses of gg-agent's Agent.
//
// Devin's own tools are kept away from the user's machine twice over:
// - It runs on a config of ours (--config, one fixed file rewritten before every start): deny rules for its shell, edits, writes,
//   web fetch, browser and computer tools, no permission bypass, no hooks, and nothing imported from Claude, Windsurf,
//   Cursor or Codex. The user's own Devin config (~/.config/devin or %APPDATA%\devin\config.json) is never read or
//   changed. Measured Nov 2026 with devin 3000.15.14: `mkdir` and a file write were refused by Devin itself
//   ("auto-decided Deny"); without this config the user's local_tools_bypass_permissions let them run unasked.
// - Whatever it still asks about (session/request_permission) is allowed only for our own MCP tools, which check
//   safety themselves, and rejected otherwise; never "allow always".
// Devin still loads its own global rules and skills (its AGENTS.md and skills folder): those live in its home folder
// with the sign-in, which this doesn't move.
//
// The MCP server Devin starts is the same small relay Codex uses (`node -e RELAY <socket>`), piping to a socket this
// worker listens on, where the tools run (createToolBridge, shared with the Claude Code route). One Devin process and
// one session last for the agent's whole run, so a later turn keeps the conversation.
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AgentStream } from '@kenkaiiii/gg-agent';
import { createToolBridge, fingerprint, renderTranscript, resumeId } from './claudecode.mjs';
import { RELAY, eventQueue, listenBridge, ndjson } from './codex.mjs';

export const MCP_SERVER = 'jarvis';
// The models offered when `devin models` gives nothing to read: Devin's own default and its free coding model.
export const DEVIN_MODELS = [{ id: 'adaptive', name: 'Adaptive' }, { id: 'swe-2-1-medium', name: 'SWE-2.1 Medium' }];
/** The models to offer: the account's own from the probe, else DEVIN_MODELS. */
export const devinModels = (state) => (state?.models?.length ? state.models : DEVIN_MODELS);

// Devin's permission rule kinds (from its binary: Exec, ExecExact, Edit, Write, Fetch, WriteToProcess, Computer,
// BrowserTab, Chrome). Reading stays allowed, as Codex's read-only sandbox allows it.
export const DENY = ['Exec', 'Edit', 'Write', 'Fetch', 'WriteToProcess', 'Computer', 'BrowserTab', 'Chrome'];
/** The config Devin runs on for us. */
export const DEVIN_CONFIG = Object.freeze({
  version: 1,
  permissions: { allow: [], deny: DENY },
  local_tools_bypass_permissions: false,
  read_config_from: { claude: false, windsurf: false, cursor: false, codex: false },
});
/** Writes DEVIN_CONFIG to one fixed file and returns its path. Rewritten (atomically: a temp file renamed over it)
 *  before every start, so it is always exactly ours, and nothing is left per run: a worker stopped on Windows is
 *  terminated with no chance to clean up. */
export function writeDevinConfig(dir = os.tmpdir()) {
  const file = path.join(dir, 'jarvis-devin-config.json');
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(DEVIN_CONFIG, null, 1));
  fs.renameSync(tmp, file);
  return file;
}
const STDERR_TAIL_CHARS = 4_000;
const KILL_GRACE_MS = 3_000;
const START_TIMEOUT_MS = 60_000;

export const NOT_FOUND = 'Devin CLI not found. Install the Devin app (it puts devin on your PATH).';
export const SIGNED_OUT = 'Devin is signed out. Run devin auth login in a terminal.';

const run = (bin, args, timeout = 15_000) => new Promise((resolve) => {
  execFile(bin, args, { timeout, windowsHide: true }, (error, stdout, stderr) => resolve({ error, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }));
});

/** The Devin CLI to run: { bin, args }. On Windows the PATH entry is a devin.cmd (and a sh script) that only call
 *  the real devin.exe, which can't be spawned without a shell; the .exe it names is run directly instead. */
export function resolveDevin(env = process.env) {
  // JARVIS_DEVIN: another Devin CLI to run (an install off the PATH); a .js/.mjs file is run with this Node (tests).
  const own = env.JARVIS_DEVIN;
  if (own) return /\.m?js$/i.test(own) ? { bin: process.execPath, args: [own] } : { bin: own, args: [] };
  if (process.platform !== 'win32') return { bin: 'devin', args: [] };
  for (const dir of String(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)) {
    const exe = path.join(dir, 'devin.exe');
    if (fs.existsSync(exe)) return { bin: exe, args: [] };
    const cmd = path.join(dir, 'devin.cmd');
    if (!fs.existsSync(cmd)) continue;
    let named; try { named = fs.readFileSync(cmd, 'utf8').match(/"([^"]+\.exe)"/i)?.[1]; } catch {}
    if (named && fs.existsSync(named)) return { bin: named, args: [] };
  }
  const local = env.LOCALAPPDATA && path.join(env.LOCALAPPDATA, 'Programs', 'Devin', 'resources', 'app', 'extensions', 'windsurf', 'devin', 'bin', 'devin.exe');
  return { bin: local && fs.existsSync(local) ? local : 'devin.exe', args: [] };
}

/** `devin models`: one model per family, its medium effort when it has one (else the family's first), in Devin's order. */
export function parseModels(text) {
  const out = [];
  let family = null;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    if (/^\S.*\([^)]+\)\s*$/.test(line)) { family = { picked: false }; continue; }
    const m = line.match(/^\s{2,}(\S+)\s{2,}(.+?)\s{2,}\[/);
    if (!m || !family) continue;
    // "[262K context, Free]": its context window and whether it's free on the account (the chat's Model page uses both).
    const tail = line.slice(line.indexOf('[')), k = tail.match(/(\d+(?:\.\d+)?)\s*([KM])\s+context/i);
    const entry = { id: m[1], name: m[2].trim(), ...(k ? { contextWindow: Math.round(Number(k[1]) * (k[2].toUpperCase() === 'M' ? 1e6 : 1e3)) } : {}), ...(/\bFree\b/.test(tail) ? { free: true } : {}) };
    if (!family.picked) { out.push(entry); family.picked = true; family.at = out.length - 1; } else if (/-medium$/.test(entry.id) && !/-medium$/.test(out[family.at].id)) out[family.at] = entry;
  }
  return out;
}

/** Whether Devin can run here: { ok: true, version, models? } or { ok: false, reason } (shown on the disabled option). */
export async function probeDevin({ bin, args = [] } = resolveDevin()) {
  const v = await run(bin, [...args, '--version']);
  if (v.error?.code === 'ENOENT' || (v.error && !v.stdout)) return { ok: false, reason: NOT_FOUND };
  const s = await run(bin, [...args, 'auth', 'status']);
  if (s.error || /not logged in|signed out/i.test(s.stdout)) return { ok: false, reason: SIGNED_OUT };
  const m = await run(bin, [...args, 'models'], 30_000);
  const models = m.error ? [] : parseModels(m.stdout);
  return { ok: true, version: v.stdout.match(/\d+\.\d+\.\d+\S*/)?.[0] ?? v.stdout.trim(), ...(models.length ? { models } : {}) };
}

/** A Devin failure in words that say what to do. */
export function devinError(text, model) {
  const t = String(text ?? '').trim();
  if (/model.{0,80}(not (supported|allowed|available)|unknown|does not exist)|unknown model|invalid model/i.test(t)) {
    return `Devin can't use the model ${model} on this account. Pick another Devin model on the Subagents page.`;
  }
  if (/not logged in|signed out|auth(entication)? (required|failed)|devin auth login|401|unauthori[sz]ed/i.test(t)) return SIGNED_OUT;
  return `Devin stopped: ${t.slice(-300) || 'it exited without a reason'}`;
}

/** The answer to a session/request_permission: our own MCP tools yes (they check safety), everything else no. */
export function permissionAnswer(params) {
  const rule = String(params?.toolCall?._meta?.['cognition.ai/permissionRule'] ?? '');
  const ours = rule.startsWith(`mcp__${MCP_SERVER}__`);
  const options = params?.options ?? [];
  const pick = ours ? options.find((o) => o.kind === 'allow_once') : options.find((o) => o.kind === 'reject_once') ?? options.find((o) => /^reject/.test(o.kind ?? ''));
  return pick ? { outcome: { outcome: 'selected', optionId: pick.optionId } } : { outcome: { outcome: 'cancelled' } };
}

// Every Devin link this process started: its Devin process and socket go when this process goes (the run ended, it
// was stopped, or the sidecar quit).
const live = new Set();
const killAll = () => { for (const l of live) l.close({ now: true }); };
let hooked = false;
function hookExit() {
  if (hooked) return;
  hooked = true;
  process.on('exit', killAll);
  process.once('SIGTERM', () => { killAll(); process.exit(143); });
}

/** The first thing every new Devin session reads. Its built-in tools are refused by our config, but it doesn't know
 *  that and tries them first (measured Nov 2026: a chat turn spent 48 s on two refused shell calls), so it's told. */
export const DEVIN_TOOL_NOTE = 'Note from Jarvis, the app running you: your own built-in tools (shell commands, file edits and writes, web fetch, browser and computer use) are switched off here, and every call to them is refused. To run a command, read or change a file, or reach the web, use the tools of the "jarvis" MCP server; if none of them fits, say so instead of trying your own.';

// Devin's own tool calls are only shown as tool tags here (by their kind); calls to our MCP server are reported by
// the bridge itself, and its bookkeeping (listing MCP tools, loading a skill) isn't shown.
const TOOL_OF_KIND = { execute: 'run_command', edit: 'write_file', delete: 'write_file', move: 'write_file', fetch: 'web_fetch' };
const textOf = (c) => (typeof c === 'string' ? c : c?.text ?? '');

/** Our message content as ACP prompt blocks: text and images (Devin takes images); anything else is named, not sent. */
export function acpBlocks(content) {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  return (content ?? []).map((p) => {
    if (p?.type === 'text') return { type: 'text', text: p.text };
    if (p?.type === 'image') return { type: 'image', mimeType: p.mediaType ?? p.mimeType, data: p.data };
    return { type: 'text', text: `[${p?.type ?? 'unknown'} attachment omitted: not supported here]` };
  }).filter((b) => b.type !== 'text' || b.text);
}

/**
 * One Devin process with one ACP session, and our tools on a socket as its MCP server. Options: model, tools, signal
 * (a function: the signal our tools run under now), cwd, devin ({ bin, args }). Its events go to `sink` (set per turn).
 */
export class DevinLink {
  sink = null;
  #o; #proc = null; #sock = null; #sessionId = null; #seq = 0; #waiters = new Map(); #tags = new Set();
  #stderr = ''; #dead = null; #starting = null; #last = Promise.resolve();
  // The model as Devin names it: a chat model's "devin/<id>" or a subagent's bare id.
  constructor(options) { this.#o = { ...options, model: options.model ? devinModelOf(options.model) : options.model }; }
  get alive() { return !!this.#sessionId && !this.#dead; }
  get started() { return !!this.#starting; }
  /** Failed or closed: it can't take another turn. (Started and still connecting is not dead.) */
  get dead() { return !!this.#dead; }

  #send(m) { try { this.#proc?.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`); } catch {} }
  #request(method, params, timeoutMs = 0) {
    return new Promise((resolve) => {
      if (this.#dead) { resolve({ error: { message: this.#dead } }); return; }
      const id = ++this.#seq;
      const t = timeoutMs ? setTimeout(() => { this.#waiters.delete(id); resolve({ error: { message: `${method} got no answer in ${timeoutMs / 1000} s` } }); }, timeoutMs) : null;
      this.#waiters.set(id, (m) => { if (t) clearTimeout(t); resolve(m); });
      this.#send({ id, method, params });
    });
  }
  #push(e) { this.sink?.(e); }

  #onMessage(m) {
    if (m.id !== undefined && m.method) { // Devin asking us: permission, or anything we don't offer
      if (m.method === 'session/request_permission') this.#send({ id: m.id, result: permissionAnswer(m.params) });
      else this.#send({ id: m.id, error: { code: -32601, message: `unsupported client method: ${m.method}` } });
      return;
    }
    if (m.id !== undefined) { const w = this.#waiters.get(m.id); this.#waiters.delete(m.id); w?.(m); return; }
    if (m.method !== 'session/update') return;
    const u = m.params?.update ?? {};
    if (u.sessionUpdate === 'agent_message_chunk') this.#push({ type: 'text_delta', text: textOf(u.content) });
    else if (u.sessionUpdate === 'agent_thought_chunk') this.#push({ type: 'thinking_delta', text: textOf(u.content) });
    else if (u.sessionUpdate === 'tool_call' && TOOL_OF_KIND[u.kind] && !String(u._meta?.['cognition.ai/toolName'] ?? '').startsWith('mcp__')) {
      this.#tags.add(u.toolCallId);
      this.#push({ type: 'tool_call_start', toolCallId: u.toolCallId, name: TOOL_OF_KIND[u.kind], args: {} });
      if (/^(completed|failed)$/.test(u.status ?? '')) this.#endTag(u);
    } else if (u.sessionUpdate === 'tool_call_update' && this.#tags.has(u.toolCallId) && /^(completed|failed)$/.test(u.status ?? '')) this.#endTag(u);
  }
  #endTag(u) {
    this.#tags.delete(u.toolCallId);
    this.#push({ type: 'tool_call_end', toolCallId: u.toolCallId, result: '', isError: u.status === 'failed' });
  }

  /** Starts the process, the socket and the session (once; later calls wait on the first). Throws in words. */
  start() { this.#starting ??= this.#start(); return this.#starting; }
  async #start() {
    const o = this.#o;
    const bridge = createToolBridge({ tools: o.tools, signal: o.signal, onEvent: (e) => this.#push(e) });
    this.#sock = await listenBridge(bridge);
    const config = writeDevinConfig();
    const { bin, args: pre = [] } = o.devin ?? resolveDevin();
    hookExit();
    const child = spawn(bin, [...pre, '--config', config, 'acp', '--process-model', 'in-process'], { cwd: o.cwd, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
    this.#proc = child;
    live.add(this);
    child.on('error', (e) => { this.#dead ??= e.code === 'ENOENT' ? NOT_FOUND : String(e.message); });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d) => { this.#stderr = (this.#stderr + d).slice(-STDERR_TAIL_CHARS); });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', ndjson((m) => this.#onMessage(m)));
    child.stdin.on('error', () => {});
    child.on('close', (code, sig) => {
      live.delete(this);
      this.#dead ??= devinError(this.#lastError() || `exit ${code ?? sig}`, o.model);
      for (const w of this.#waiters.values()) w({ error: { message: this.#dead } });
      this.#waiters.clear();
    });
    const init = await this.#request('initialize', { protocolVersion: 1, clientCapabilities: {} }, START_TIMEOUT_MS);
    if (init.error) throw new Error(devinError(init.error.message, o.model));
    const ses = await this.#request('session/new', { cwd: o.cwd, mcpServers: [{ name: MCP_SERVER, command: process.execPath, args: ['-e', RELAY, this.#sock.where], env: [] }] }, START_TIMEOUT_MS);
    if (ses.error) throw new Error(devinError(ses.error.message, o.model));
    const id = ses.result?.sessionId;
    const current = (ses.result?.configOptions ?? []).find((c) => c.id === 'model')?.currentValue;
    if (o.model && o.model !== current) {
      const set = await this.#request('session/set_config_option', { sessionId: id, configId: 'model', value: o.model }, START_TIMEOUT_MS);
      if (set.error) throw new Error(devinError(`model ${o.model} not available: ${set.error.message}`, o.model));
    }
    this.#sessionId = id;
  }
  #lastError() { return this.#stderr.split(/\r?\n/).filter((l) => /\b(ERROR|error:)/.test(l)).at(-1) ?? ''; }

  /** One turn: blocks in, events to sink while it runs. → { stopReason, usage } in gg-agent's terms. Throws in words.
   *  Turns go one after another: a cancelled one ends (its last chunks with it) before the next one listens. */
  async prompt(blocks, sink) {
    const prev = this.#last;
    let done;
    this.#last = new Promise((r) => { done = r; });
    try {
      await prev;
      await this.start();
      this.sink = sink;
      const r = await this.#request('session/prompt', { sessionId: this.#sessionId, prompt: blocks });
      if (r.error) throw new Error(devinError(r.error.message, this.#o.model));
      const u = r.result?.usage ?? {}, cached = u.cachedReadTokens ?? 0;
      return { stopReason: r.result?.stopReason, usage: { inputTokens: Math.max(0, (u.inputTokens ?? 0) - cached), outputTokens: u.outputTokens ?? 0, ...(cached ? { cacheRead: cached } : {}) } };
    } finally {
      if (this.sink === sink) this.sink = null;
      done();
    }
  }
  /** Asks Devin to stop the turn in progress; the session stays for the next one. */
  cancel() { if (this.#sessionId) this.#send({ method: 'session/cancel', params: { sessionId: this.#sessionId } }); }

  /** Ends the Devin process and closes our tools' socket. now: at exit, no grace (nothing waits). */
  close({ now = false } = {}) {
    live.delete(this);
    this.#dead ??= 'Devin was closed.';
    const p = this.#proc;
    if (p && p.exitCode === null && p.signalCode === null) {
      try { p.stdin.end(); } catch {}
      try { p.kill(now ? 'SIGKILL' : 'SIGTERM'); } catch {}
      if (!now) setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, KILL_GRACE_MS).unref();
    }
    try { this.#sock?.close(); } catch {}
    this.#sock = null;
    for (const w of this.#waiters.values()) w({ error: { message: this.#dead } });
    this.#waiters.clear();
  }
}

// A turn on a link as a stream of events: the link's events while it runs, then turn_end, or an error.
// onAbort: what stopping does to the link (a subagent closes it; the chat only cancels the turn).
async function* turnOn(link, blocks, signal, onAbort) {
  const q = eventQueue();
  let failure = null, end = null;
  const abort = () => { onAbort(); q.close(); };
  if (signal?.aborted) abort(); else signal?.addEventListener('abort', abort, { once: true });
  const turn = link.prompt(blocks, (e) => { if (!signal?.aborted) q.push(e); }).then((r) => { end = r; }, (e) => { failure = e.message; }).finally(() => q.close());
  try {
    for await (const e of q.drain()) yield e;
    if (!signal?.aborted) await turn;
  } finally {
    signal?.removeEventListener('abort', abort);
  }
  if (signal?.aborted) return { aborted: true };
  if (failure) return { failure };
  yield { type: 'turn_end', stopReason: end?.stopReason, usage: end?.usage };
  return {};
}

/** A background agent's engine. prompt(content) → AgentStream. Options: model, system, tools, signal, cwd, devin. */
export class DevinAgent {
  #running = false;
  #link = null;
  constructor(options) { this.options = options; }
  get running() { return this.#running; }
  steer() {} // no mid-run steering: agentrun queues it as the next turn
  prompt(content) {
    if (this.#running) throw new Error('Agent is already running');
    this.#running = true;
    return new AgentStream(this.#run(content), () => { this.#running = false; });
  }
  close(opts) { this.#link?.close(opts); }
  async *#run(content) {
    const o = this.options;
    const first = !this.#link;
    this.#link ??= new DevinLink({ model: o.model, tools: o.tools, signal: () => o.signal, cwd: o.cwd, devin: o.devin });
    const text = typeof content === 'string' ? content : (content ?? []).map((p) => p?.text ?? '').filter(Boolean).join('\n');
    const input = first ? [DEVIN_TOOL_NOTE, o.system, text].filter(Boolean).join('\n\n') : text;
    const link = this.#link;
    const r = yield* turnOn(link, [{ type: 'text', text: input }], o.signal, () => { link.cancel(); link.close(); });
    if (r.failure) { link.close(); yield { type: 'error', error: new Error(r.failure) }; }
    return {};
  }
}

// ---------- the chat's brain ----------
// Devin as the main model of the chat (Classic): provider 'devin', its models registered with gg-core under ids
// "devin/<Devin's id>" so the Model page, ensureModel, hybrid models and backups treat it like any provider, and none
// of its ids can collide with another provider's (gg-core finds models by bare id).
export const DEVIN_PROVIDER = 'devin';
export const DEVIN_PREFIX = 'devin/';
export const devinModelOf = (id) => (String(id ?? '').startsWith(DEVIN_PREFIX) ? String(id).slice(DEVIN_PREFIX.length) : String(id ?? ''));
/** A Devin model's name as menus show it: Devin resells other companies' models under their own names ("GPT-6 Astra
 *  Medium"), so each says it goes through Devin, and on Devin's quota or not ("free"), wherever the name appears. */
export const devinModelName = (m) => `${m.name} · via Devin${m.free ? ', free' : ''}`;
/** gg-core model rows for Devin's models (from the probe): images yes (measured), thinking is Devin's own business. */
export function devinModelInfos(models) {
  return models.map((m) => ({
    id: `${DEVIN_PREFIX}${m.id}`, name: devinModelName(m), provider: DEVIN_PROVIDER, contextWindow: m.contextWindow ?? DEFAULT_WINDOW,
    maxOutputTokens: 32_000, supportsThinking: false, supportsImages: true, supportsVideo: false, costTier: m.free ? 'low' : 'medium',
  }));
}
const DEFAULT_WINDOW = 200_000;
const MAX_SEED_CHARS = 60_000;

// The chat keeps one Devin link alive across agent rebuilds (settings changes rebuild the agent often), as long as
// it is the same conversation, model, folder and tool set: a new Devin session's first turn takes about 10 s more
// (measured Nov 2026: 9-13 s against 2-3 s after; its 71k-token prompt isn't cached yet).
let chatLink = null; // { key, link, seen: { count, anchor } | null, turns }
/** Ends the chat's Devin (signed out, or another model picked). */
export function closeDevinChat() { chatLink?.link.close(); chatLink = null; }

/**
 * The chat's agent on Devin: prompt(content) → AgentStream, getMessages(), setSignal(), warm(). Options: model (a
 * "devin/<id>"), system, priorMessages, tools, signal, transformContext, cwd, devin, sessionKey (the conversation).
 * Stop cancels the turn and keeps the session, so the next message goes on from there.
 */
export class DevinChatAgent {
  #running = false;
  constructor(options) {
    this.options = options;
    this.messages = [...(options.system ? [{ role: 'system', content: options.system }] : []), ...(options.priorMessages ?? [])];
  }
  get running() { return this.#running; }
  /** Devin keeps the conversation in its own session and is sent only the new message: the tokens it reports are its
   *  prompt and history, not ours, so the chat measures how full its history is itself (sidekick's compaction meter). */
  get ownsContext() { return true; }
  getMessages() { return [...this.messages]; }
  setSignal(signal) { this.options = { ...this.options, signal }; }
  steer() {}
  #key() {
    const o = this.options;
    return JSON.stringify([o.sessionKey ?? null, devinModelOf(o.model), o.cwd, (o.tools ?? []).map((t) => t.name)]);
  }
  // The link for this conversation: the one kept alive if it matches, else a new one (the old one ends).
  #link() {
    const key = this.#key();
    if (chatLink && (chatLink.key !== key || chatLink.link.dead)) closeDevinChat();
    if (!chatLink) {
      const o = this.options;
      chatLink = { key, seen: null, turns: 0, link: new DevinLink({ model: devinModelOf(o.model), tools: o.tools, signal: () => this.options.signal, cwd: o.cwd, devin: o.devin }) };
    }
    return chatLink;
  }
  /** Starts Devin now, so the first message doesn't wait for it (they started talking or typing). */
  warm() { if (!this.#running) this.#link().link.start().catch(() => {}); }
  prompt(content) {
    if (this.#running) throw new Error('Agent is already running');
    this.#running = true;
    this.messages.push({ role: 'user', content });
    return new AgentStream(this.#run(), () => { this.#running = false; });
  }
  async *#run() {
    const o = this.options;
    let held = this.#link();
    // What Devin already has: everything before this message, if this link saw exactly that history.
    const history = this.messages.filter((m) => m.role !== 'system');
    const before = history.slice(0, -1);
    const knows = !!held.seen && resumeId({ ...held.seen, sessionId: 'devin' }, [...before, history.at(-1)]) === 'devin';
    // Our history no longer matches what Devin's session holds (a fold replaced old turns with a summary, or turns
    // were trimmed): sent into that session it would hold the conversation twice and fill up, so a fresh session
    // starts and gets the history once, as the transcript. A session that has had no turn yet is still fresh.
    if (!knows && held.turns) { closeDevinChat(); held = this.#link(); }
    // The live block and trimming apply to what's sent, not to the saved history.
    const sent = o.transformContext ? await o.transformContext(this.messages, {}) : this.messages;
    const blocks = acpBlocks(sent.at(-1)?.content ?? '');
    if (!knows) {
      const intro = [DEVIN_TOOL_NOTE, o.system, before.length ? renderTranscript(before, MAX_SEED_CHARS) : ''].filter(Boolean).join('\n\n');
      blocks.unshift({ type: 'text', text: intro });
    }
    let text = '';
    const link = held.link;
    try {
      for await (const e of turnStream(link, blocks, o.signal)) {
        if (e.type === 'text_delta') text += e.text;
        yield e;
      }
    } finally {
      this.messages.push({ role: 'assistant', content: [{ type: 'text', text }] });
      held.turns = (held.turns ?? 0) + 1;
      if (link.alive) held.seen = { count: this.messages.filter((m) => m.role !== 'system').length, anchor: fingerprint(this.messages.at(-1)) };
      else held.seen = null;
    }
    yield { type: 'agent_done', totalTurns: 1 };
    return { message: this.messages.at(-1) };
  }
}
// The chat's turn: stopping cancels it on the session; a failure ends the link (the next message starts a new one).
async function* turnStream(link, blocks, signal) {
  const r = yield* turnOn(link, blocks, signal, () => link.cancel());
  if (r.failure) { link.close(); yield { type: 'error', error: new Error(r.failure) }; }
}
