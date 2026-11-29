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
import { createToolBridge } from './claudecode.mjs';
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
    const entry = { id: m[1], name: m[2].trim() };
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

// Every Devin agent this worker started: its process and socket go when the worker goes (the run ended, it was
// stopped, or the sidecar quit).
const live = new Set();
const killAll = () => { for (const a of live) a.close({ now: true }); };
let hooked = false;
function hookExit() {
  if (hooked) return;
  hooked = true;
  process.on('exit', killAll);
  process.once('SIGTERM', () => { killAll(); process.exit(143); });
}

// Devin's own tool calls are only shown as tool tags here (by their kind); calls to our MCP server are reported by
// the bridge itself, and its bookkeeping (listing MCP tools, loading a skill) isn't shown.
const TOOL_OF_KIND = { execute: 'run_command', edit: 'write_file', delete: 'write_file', move: 'write_file', fetch: 'web_fetch' };
const textOf = (c) => (typeof c === 'string' ? c : c?.text ?? '');

/** prompt(content) → AgentStream. Options: model, system, tools, signal, cwd, devin ({ bin, args }). */
export class DevinAgent {
  #running = false;
  #proc = null; #sessionId = null; #sock = null; #bridge = null;
  #seq = 0; #waiters = new Map(); #q = null; #tags = new Set();
  #stderr = ''; #dead = null;
  constructor(options) { this.options = options; }
  get running() { return this.#running; }
  steer() {} // no mid-run steering: agentrun queues it as the next turn
  prompt(content) {
    if (this.#running) throw new Error('Agent is already running');
    this.#running = true;
    return new AgentStream(this.#run(content), () => { this.#running = false; });
  }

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

  #onMessage(m) {
    if (m.id !== undefined && m.method) { // Devin asking us: permission, or anything we don't offer
      if (m.method === 'session/request_permission') this.#send({ id: m.id, result: permissionAnswer(m.params) });
      else this.#send({ id: m.id, error: { code: -32601, message: `unsupported client method: ${m.method}` } });
      return;
    }
    if (m.id !== undefined) { const w = this.#waiters.get(m.id); this.#waiters.delete(m.id); w?.(m); return; }
    if (m.method !== 'session/update' || !this.#q) return;
    const u = m.params?.update ?? {}, push = this.#q.push;
    if (u.sessionUpdate === 'agent_message_chunk') push({ type: 'text_delta', text: textOf(u.content) });
    else if (u.sessionUpdate === 'agent_thought_chunk') push({ type: 'thinking_delta', text: textOf(u.content) });
    else if (u.sessionUpdate === 'tool_call' && TOOL_OF_KIND[u.kind] && !String(u._meta?.['cognition.ai/toolName'] ?? '').startsWith('mcp__')) {
      this.#tags.add(u.toolCallId);
      push({ type: 'tool_call_start', toolCallId: u.toolCallId, name: TOOL_OF_KIND[u.kind], args: {} });
      if (/^(completed|failed)$/.test(u.status ?? '')) this.#endTag(u);
    } else if (u.sessionUpdate === 'tool_call_update' && this.#tags.has(u.toolCallId) && /^(completed|failed)$/.test(u.status ?? '')) this.#endTag(u);
  }
  #endTag(u) {
    this.#tags.delete(u.toolCallId);
    this.#q?.push({ type: 'tool_call_end', toolCallId: u.toolCallId, result: '', isError: u.status === 'failed' });
  }

  // The process, our tools' socket and the session, once per agent.
  async #start() {
    const o = this.options;
    this.#bridge = createToolBridge({ tools: o.tools, signal: () => o.signal, onEvent: (e) => this.#q?.push(e) });
    this.#sock = await listenBridge(this.#bridge);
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
      this.#dead ??= devinError(this.#lastError() || `exit ${code ?? sig}`, o.model);
      for (const w of this.#waiters.values()) w({ error: { message: this.#dead } });
      this.#waiters.clear();
    });
    const init = await this.#request('initialize', { protocolVersion: 1, clientCapabilities: {} }, START_TIMEOUT_MS);
    if (init.error) throw new Error(devinError(init.error.message, o.model));
    const ses = await this.#request('session/new', { cwd: o.cwd, mcpServers: [{ name: MCP_SERVER, command: process.execPath, args: ['-e', RELAY, this.#sock.where], env: [] }] }, START_TIMEOUT_MS);
    if (ses.error) throw new Error(devinError(ses.error.message, o.model));
    this.#sessionId = ses.result?.sessionId;
    const current = (ses.result?.configOptions ?? []).find((c) => c.id === 'model')?.currentValue;
    if (o.model && o.model !== current) {
      const set = await this.#request('session/set_config_option', { sessionId: this.#sessionId, configId: 'model', value: o.model }, START_TIMEOUT_MS);
      if (set.error) throw new Error(devinError(`model ${o.model} not available: ${set.error.message}`, o.model));
    }
  }
  #lastError() { return this.#stderr.split(/\r?\n/).filter((l) => /\b(ERROR|error:)/.test(l)).at(-1) ?? ''; }

  /** Ends the Devin process and closes our tools' socket. now: at exit, no grace (nothing waits). */
  close({ now = false } = {}) {
    live.delete(this);
    const p = this.#proc;
    if (p && p.exitCode === null && p.signalCode === null) {
      try { p.stdin.end(); } catch {}
      try { p.kill(now ? 'SIGKILL' : 'SIGTERM'); } catch {}
      if (!now) setTimeout(() => { try { p.kill('SIGKILL'); } catch {} }, KILL_GRACE_MS).unref();
    }
    try { this.#sock?.close(); } catch {}
    this.#sock = null;
  }

  async *#run(content) {
    const o = this.options;
    const text = typeof content === 'string' ? content : (content ?? []).map((p) => p?.text ?? '').filter(Boolean).join('\n');
    const first = !this.#sessionId;
    const q = eventQueue();
    this.#q = q;
    const abort = () => {
      if (this.#sessionId) this.#send({ method: 'session/cancel', params: { sessionId: this.#sessionId } });
      this.close();
      q.close();
    };
    o.signal?.addEventListener('abort', abort, { once: true });
    let failure = null;
    const turn = (async () => {
      try {
        if (first) await this.#start();
        const input = first && o.system ? `${o.system}\n\n${text}` : text;
        const r = await this.#request('session/prompt', { sessionId: this.#sessionId, prompt: [{ type: 'text', text: input }] });
        if (r.error) failure = devinError(r.error.message, o.model);
        else {
          const u = r.result?.usage ?? {}, cached = u.cachedReadTokens ?? 0;
          q.push({ type: 'turn_end', stopReason: r.result?.stopReason, usage: { inputTokens: Math.max(0, (u.inputTokens ?? 0) - cached), outputTokens: u.outputTokens ?? 0, ...(cached ? { cacheRead: cached } : {}) } });
        }
      } catch (e) { failure = e.message; }
      q.close();
    })();
    try {
      for await (const e of q.drain()) yield e;
      await turn;
    } finally {
      o.signal?.removeEventListener('abort', abort);
      this.#q = null;
    }
    if (o.signal?.aborted) return {};
    if (failure) { this.close(); yield { type: 'error', error: new Error(failure) }; }
    return {};
  }
}
