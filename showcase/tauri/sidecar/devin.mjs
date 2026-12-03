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

/** Devin's effort levels, lowest first (its model ids end in them: swe-2-1-max). */
export const DEVIN_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'];
const LEVEL_END = new RegExp(`-(${DEVIN_LEVELS.join('|')})$`);

/**
 * `devin models`, in Devin's order. A family whose models are <model>-<level> (SWE-2: swe-2-medium, swe-2-high,
 * swe-2-max) is one model: { id: <model>, name, levels, variants: { level: { id, free, contextWindow } }, auto, free,
 * contextWindow }, where auto, the level used until the user picks one, is max when Devin marks it Free, else medium
 * (else the lowest). Anything else in a family (a paid Ultrafast variant, the bare model) is left out of its levels.
 * A family not laid out that way (one model, or many different ones like Fusion) is one entry { id, name, free?,
 * contextWindow? }: its medium one when it has one, else its first.
 */
export function parseModels(text) {
  const families = [];
  let fam = null;
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const head = line.match(/^(\S.*?)\s*\(([^)]+)\)\s*$/);
    if (head) { fam = { name: head[1].trim(), entries: [] }; families.push(fam); continue; }
    const m = line.match(/^\s{2,}(\S+)\s{2,}(.+?)\s{2,}\[/);
    if (!m || !fam) continue;
    // "[262K context, Free]": its context window and whether it's free on the account (the chat's Model page uses both).
    const tail = line.slice(line.indexOf('[')), k = tail.match(/(\d+(?:\.\d+)?)\s*([KM])\s+context/i);
    fam.entries.push({ id: m[1], name: m[2].trim(), ...(k ? { contextWindow: Math.round(Number(k[1]) * (k[2].toUpperCase() === 'M' ? 1e6 : 1e3)) } : {}), ...(/\bFree\b/.test(tail) ? { free: true } : {}) });
  }
  return families.filter((f) => f.entries.length).map(familyModel);
}
function familyModel(f) {
  // The model whose levels the family is: the one name that comes with two or more levels once a level is cut off.
  // Entries without a level at the end (a paid Ultrafast variant, the bare model) don't count either way: SWE-2.1 has
  // as many Ultrafast variants as levels. A family with several such names (Fusion: many different models) has none.
  const stems = new Map();
  for (const e of f.entries) {
    const lv = e.id.match(LEVEL_END)?.[1];
    if (lv) stems.set(e.id.slice(0, -lv.length - 1), [...(stems.get(e.id.slice(0, -lv.length - 1)) ?? []), [lv, e]]);
  }
  const leveled = [...stems].filter(([, found]) => found.length >= 2);
  const [stem, found] = leveled[0] ?? [];
  if (leveled.length !== 1) {
    const one = f.entries.find((e) => /-medium$/.test(e.id)) ?? f.entries[0];
    return one;
  }
  const variants = Object.fromEntries(found.map(([lv, e]) => [lv, { id: e.id, free: !!e.free, ...(e.contextWindow ? { contextWindow: e.contextWindow } : {}) }]));
  const levels = DEVIN_LEVELS.filter((l) => variants[l]);
  const auto = variants.max?.free ? 'max' : variants.medium ? 'medium' : levels[0];
  return { id: stem, name: f.name, levels, variants, auto, free: !!variants[auto].free, ...(variants[auto].contextWindow ? { contextWindow: variants[auto].contextWindow } : {}) };
}
// The model a Devin id belongs to in `models` (a model's own id, or one of its levels' ids), or undefined.
const modelFor = (models, id) => {
  const bare = devinModelOf(id);
  return (models ?? []).find((m) => m.id === bare || Object.values(m.variants ?? {}).some((v) => v.id === bare));
};
/** A model's levels (lowest first), [] when it has none. */
export const devinLevels = (models, id) => modelFor(models, id)?.levels ?? [];
/** The level a model runs at until the user picks one, or null. */
export const devinAuto = (models, id) => modelFor(models, id)?.auto ?? null;
/** The model an id (an older pick may name one level's id outright) belongs to, or null when it isn't in the list. */
export const devinFamilyOf = (models, id) => modelFor(models, id)?.id ?? null;
// A session setting's values (Devin lists them in groups) and its current value.
export const optionValues = (opts, id) => (opts ?? []).find((o) => o.id === id)?.options?.flatMap((x) => x.options ?? [x]).map((x) => x.value) ?? [];
export const optionNow = (opts, id) => (opts ?? []).find((o) => o.id === id)?.currentValue;
/** Of the levels a session offers, the one asked for, else the nearest one up (the top one past their end); null when
 *  it offers none (no thought_level setting: the model decides). */
export function nearestLevel(level, offered) {
  if (!offered?.length) return null;
  if (offered.includes(level)) return level;
  const at = DEVIN_LEVELS.indexOf(level);
  return offered.find((l) => DEVIN_LEVELS.indexOf(l) >= at) ?? offered[offered.length - 1];
}
/**
 * What to set on a session for a Devin id (devinVariant's): { model, level }. A session takes one id per family as its
 * model (devin 3000.15: model=swe-2-flash-max is "Invalid params"; swe-2-flash-medium is listed) and sets the effort
 * as its own thought_level. So an id it doesn't list, with a level in its name, becomes the family's id it does list
 * plus that level; one it lists keeps its level as the effort too. An id without a level is set as it is.
 */
export function acpChoice(id, opts) {
  if (!id) return { model: null, level: null };
  const listed = optionValues(opts, 'model'), level = id.match(LEVEL_END)?.[1] ?? null;
  if (!level || listed.includes(id)) return { model: id, level };
  const stem = id.slice(0, -level.length - 1);
  const same = listed.find((v) => v === stem || (LEVEL_END.test(v) && v.replace(LEVEL_END, '') === stem));
  return same ? { model: same, level } : { model: id, level: null };
}
/**
 * The Devin id to run for a model at an effort level: that level's id; the nearest one up when the model doesn't have
 * that level (the top one past its end); the automatic level when none is given (undefined); its lowest for Off (null).
 * An id that names one level outright is kept, and a model without levels (or one not in the list) is itself.
 */
export function devinVariant(models, id, level) {
  const bare = devinModelOf(id), m = modelFor(models, id);
  if (!m?.levels || m.id !== bare) return bare;
  const want = level === null ? m.levels[0] : level === undefined || level === '' ? m.auto : level;
  const at = DEVIN_LEVELS.indexOf(want);
  const lv = m.levels.find((l) => DEVIN_LEVELS.indexOf(l) >= at) ?? m.levels[m.levels.length - 1];
  return m.variants[lv].id;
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
// What prompt() gives for a turn stopped before it went out.
const NOT_SENT = Object.freeze({ stopReason: 'cancelled', usage: { inputTokens: 0, outputTokens: 0 } });
export class DevinLink {
  sink = null;
  #o; #proc = null; #sock = null; #sessionId = null; #seq = 0; #waiters = new Map(); #tags = new Set();
  #stderr = ''; #dead = null; #starting = null; #last = Promise.resolve(); #sent = 0;
  // The model as Devin names it: a chat model's "devin/<id>" or a subagent's bare id.
  constructor(options) { this.#o = { ...options, model: options.model ? devinModelOf(options.model) : options.model }; }
  get alive() { return !!this.#sessionId && !this.#dead; }
  /** How many turns have gone out to Devin on this link (one that was stopped before it went out doesn't count). */
  get sent() { return this.#sent; }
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
    // failuresAsText: Devin answers a result marked as an error with the whole tool list of the server it came from
    // (2 Dec 2026: 909 of 976 failed calls, up to 135,872 characters each), so a failure is said in the text instead.
    const bridge = createToolBridge({ tools: o.tools, signal: o.signal, onEvent: (e) => this.#push(e), failuresAsText: true });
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
    // The model, and its effort as Devin's own thought_level setting (acpChoice: a session takes one id per family).
    let opts = ses.result?.configOptions ?? [];
    const pick = acpChoice(o.model, opts);
    const set = async (configId, value) => {
      if (value == null || value === optionNow(opts, configId)) return;
      const r = await this.#request('session/set_config_option', { sessionId: id, configId, value }, START_TIMEOUT_MS);
      if (r.error) throw new Error(devinError(`${configId === 'model' ? 'model' : 'effort'} ${value} not available: ${r.error.message}`, o.model));
      if (r.result?.configOptions?.length) opts = r.result.configOptions; // its levels can depend on the model
    };
    await set('model', pick.model);
    if (pick.level) await set('thought_level', nearestLevel(pick.level, optionValues(opts, 'thought_level')));
    this.#sessionId = id;
  }
  #lastError() { return this.#stderr.split(/\r?\n/).filter((l) => /\b(ERROR|error:)/.test(l)).at(-1) ?? ''; }

  /** One turn: blocks in, events to sink while it runs. → { stopReason, usage } in gg-agent's terms. Throws in words.
   *  Turns go one after another: a cancelled one ends (its last chunks with it) before the next one listens.
   *  signal: a turn stopped before it goes out (while an earlier one ends, or Devin starts) never goes. */
  async prompt(blocks, sink, signal) {
    const prev = this.#last;
    let done;
    this.#last = new Promise((r) => { done = r; });
    try {
      await prev;
      // A cancel only reaches a turn that is running, so a stop that came earlier has to keep it from going at all:
      // without this, a stopped message still went out and Devin ran it in full, tool calls included (review, 3 Dec).
      if (signal?.aborted) return NOT_SENT;
      await this.start();
      if (signal?.aborted) return NOT_SENT;
      this.sink = sink;
      this.#sent++;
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
  const turn = link.prompt(blocks, (e) => { if (!signal?.aborted) q.push(e); }, signal).then((r) => { end = r; }, (e) => { failure = e.message; }).finally(() => q.close());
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
/** gg-core model rows for Devin's models (from the probe): images yes (measured). A model with effort levels thinks
 *  (so the Model page shows its Effort setting; the levels themselves come from devinLevels, not gg-core). */
export function devinModelInfos(models) {
  return models.map((m) => ({
    id: `${DEVIN_PREFIX}${m.id}`, name: devinModelName(m), provider: DEVIN_PROVIDER, contextWindow: m.contextWindow ?? DEFAULT_WINDOW,
    maxOutputTokens: 32_000, supportsThinking: !!m.levels?.length, ...(m.levels?.length ? { maxThinkingLevel: m.levels.at(-1), defaultThinkingLevel: m.auto } : {}),
    supportsImages: true, supportsVideo: false, costTier: m.free ? 'low' : 'medium',
  }));
}
const DEFAULT_WINDOW = 200_000;
const MAX_SEED_CHARS = 60_000;

// The chat keeps one Devin link alive across agent rebuilds (settings changes rebuild the agent often), as long as
// it is the same conversation, model, folder and tool set: a new Devin session's first turn takes about 10 s more
// (measured Nov 2026: 9-13 s against 2-3 s after; its 71k-token prompt isn't cached yet).
let chatLink = null; // { key, link, seen: { count, anchor } | null, turns, primed: { count, anchor } | null, priming, primeStop }
/** Ends the chat's Devin (signed out, or another model picked). */
export function closeDevinChat() { chatLink?.primeStop?.abort(); chatLink?.warmStop?.abort(); chatLink?.link.close(); chatLink = null; }

/** The whole message that keeps a quiet session's prompt cache warm (DevinChatAgent.keepWarm). */
export const DEVIN_KEEP_WARM_NOTE = '(From Jarvis, the app running you: a keep-alive while the user is away. This is not from the user and nobody is waiting; there is nothing to do. Reply with the single word: ok)';
/** The keep-warm schedule's defaults (settings keepWarmEvery, keepWarmFor in sidekick.mjs), in minutes. */
// Every minute: measured 2 Dec 2026, Devin kept an idle session's cache about 60 s (all but 140 of 96,396 tokens
// cached after 60 s idle, at most 10,240 after 120 to 300 s). Notes every 4 minutes found it cold in 4 of 5 sessions;
// notes every minute found it warm 12 times in 12.
export const KEEP_WARM_EVERY_MIN = 1;
export const KEEP_WARM_FOR_MIN = 30;
/** A keep-warm setting in minutes → ms; anything but a finite number ≥ 0 gets the default (in minutes). */
export const keepWarmMs = (v, d) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d) * 60_000;
/** What ends the opening block when it is sent ahead of the first message (DevinChatAgent.prime). */
// It asks for no tool call: measured 2 Dec 2026, the warm-ups where the model listed its tools took 20 to 24 s (and
// pulled the 136,000-character tool list into the session), the others 8 to 14 s.
export const DEVIN_PRIME_NOTE = '(From Jarvis, the app running you: this session is being made ready before the user\'s next message, and nobody is waiting on it. There is nothing to do for them yet, so don\'t call any tool. Reply with the single word: ready)';
// How long a message that arrives during the warm-up waits for it (from the message's arrival) before cancelling it.
const PRIME_WAIT_MS = 20_000;
// A signal's abort as a promise to race a wait against (→ STOPPED); off() drops the listener once the wait is over.
const STOPPED = Symbol('stopped');
function whenAborted(signal) {
  let off = () => {};
  const promise = new Promise((r) => {
    if (!signal) return;
    if (signal.aborted) { r(STOPPED); return; }
    const f = () => r(STOPPED);
    signal.addEventListener('abort', f, { once: true });
    off = () => signal.removeEventListener('abort', f);
  });
  return { promise, off: () => off() };
}
// Devin holds exactly this history (the messages before the next one): the warm-up carried it.
const primedFor = (held, before) => !!held.primed && before.length === held.primed.count && (before.length === 0 || fingerprint(before.at(-1)) === held.primed.anchor);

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
      // The link outlives the agent that made it (settings changes rebuild the agent): its tools run under the signal
      // of whichever agent uses it now, read through `holder`, never the first agent's. Before 3 Dec they ran under the
      // first agent's last signal, so after that request was cut off every later tool call started already cancelled
      // (logged "aborted", and connection calls refused in 0-2 ms).
      const holder = { agent: this };
      chatLink = { key, seen: null, turns: 0, holder, link: new DevinLink({ model: devinModelOf(o.model), tools: o.tools, signal: () => holder.agent.options.signal, cwd: o.cwd, devin: o.devin }) };
    }
    chatLink.holder.agent = this;
    return chatLink;
  }
  /** Starts Devin now, so the first message doesn't wait for it (they started talking or typing). */
  warm() { if (!this.#running) this.#link().link.start().catch(() => {}); }
  /**
   * Makes a new session ready before the next message, at a moment when nobody is waiting: the opening block (its
   * tool note, our agent prompt, the conversation so far) is sent alone, so Devin reads it now and the message that
   * comes next goes without it. Measured 2 Dec 2026: a new session's first call reads 76,000 to 97,000 tokens
   * uncached, and its first round took 27.5 s against 16.7 s on a running session.
   * → { primed, why, ms?, usage?, tools? }; why: 'primed', 'known' (Devin already holds this conversation: nothing
   * sent), 'busy', 'cancelled' (a message came first: see #run), or what went wrong. Nothing of it is in our history.
   */
  prime() {
    if (this.#running) return Promise.resolve({ primed: false, why: 'busy' });
    const o = this.options;
    let held = this.#link();
    if (held.priming) return held.priming;
    const before = this.messages.filter((m) => m.role !== 'system');
    const knows = (!!held.seen && resumeId({ ...held.seen, sessionId: 'devin' }, [...before, { role: 'user', content: '' }]) === 'devin') || primedFor(held, before);
    if (knows) return Promise.resolve({ primed: false, why: 'known' });
    if (held.turns) { closeDevinChat(); held = this.#link(); } // that session holds another history, as in #run
    const intro = [DEVIN_TOOL_NOTE, o.system, before.length ? renderTranscript(before, MAX_SEED_CHARS) : '', DEVIN_PRIME_NOTE].filter(Boolean).join('\n\n');
    const stop = new AbortController(), link = held.link, t0 = Date.now();
    held.primeStop = stop;
    held.priming = (async () => {
      let usage = null, failure = null, toolCalls = 0;
      try {
        for await (const e of turnStream(link, [{ type: 'text', text: intro }], stop.signal)) {
          if (e.type === 'turn_end') usage = e.usage ?? {};
          else if (e.type === 'error') failure = e.error?.message ?? 'failed';
          else if (e.type === 'tool_call_start') toolCalls++;
        }
      } catch (e) { failure = e?.message ?? String(e); }
      const ok = !!usage && !failure && !stop.signal.aborted && link.alive;
      if (ok) { held.primed = { count: before.length, anchor: before.length ? fingerprint(before.at(-1)) : null }; held.turns = (held.turns ?? 0) + 1; }
      held.priming = null; held.primeStop = null;
      return { primed: ok, why: ok ? 'primed' : stop.signal.aborted ? 'cancelled' : (failure ?? 'failed'), ms: Date.now() - t0, ...(usage ? { usage } : {}), tools: toolCalls };
    })();
    return held.priming;
  }
  /**
   * Keeps the chat's session warm while nothing is going on: one short note on that same session, so the model's
   * prompt cache for the conversation stays fresh (2 Dec 2026: cache misses jumped after 5 idle minutes, and a miss
   * re-reads about 90,000 tokens). Only on a session that is open and has had a turn: it never starts one. A real
   * message that arrives meanwhile cancels it and goes on in the same session (see #run). Nothing of it is in our
   * history. → { warmed, why, ms?, usage? }; why: 'warmed', 'no session', 'busy', 'cancelled', or what went wrong.
   */
  keepWarm({ note = DEVIN_KEEP_WARM_NOTE } = {}) {
    const held = chatLink;
    if (this.#running || held?.priming || held?.warming) return Promise.resolve({ warmed: false, why: 'busy' });
    if (!held || held.key !== this.#key() || !held.link.alive || !held.turns) return Promise.resolve({ warmed: false, why: 'no session' });
    const stop = new AbortController(), link = held.link, t0 = Date.now();
    held.warmStop = stop;
    held.warming = (async () => {
      let usage = null, failure = null;
      try {
        for await (const e of turnStream(link, [{ type: 'text', text: note }], stop.signal)) {
          if (e.type === 'turn_end') usage = e.usage ?? {};
          else if (e.type === 'error') failure = e.error?.message ?? 'failed';
        }
      } catch (e) { failure = e?.message ?? String(e); }
      held.warming = null; held.warmStop = null;
      const ok = !!usage && !failure && !stop.signal.aborted;
      return { warmed: ok, why: ok ? 'warmed' : stop.signal.aborted ? 'cancelled' : (failure ?? 'failed'), ms: Date.now() - t0, ...(usage ? { usage } : {}) };
    })();
    return held.warming;
  }
  prompt(content) {
    if (this.#running) throw new Error('Agent is already running');
    this.#running = true;
    this.messages.push({ role: 'user', content });
    return new AgentStream(this.#run(), () => { this.#running = false; });
  }
  async *#run() {
    const o = this.options;
    let held = this.#link();
    // A warm-up still running (prime): Devin is already reading the opening block this message would carry, so the
    // message waits for it and then goes without the block. Cancelling it instead threw that away and started a second
    // Devin (measured live: 4 of 5 such first requests took 12.3 to 36.7 s, against 7.6 to 14.5 s with no warm-up).
    // Only a warm-up still going after primeWaitMs is cancelled; since what a cancelled turn left in the session can't
    // be known, that session is dropped and this message starts a new one.
    // A stop while it waits ends the wait at once; the warm-up itself goes on (it still readies the session).
    if (held.priming) {
      const waitMs = o.primeWaitMs ?? PRIME_WAIT_MS;
      let timer;
      const late = new Promise((r) => { timer = setTimeout(() => r(null), waitMs); });
      const stopped = whenAborted(o.signal);
      let r = await Promise.race([held.priming, late, stopped.promise]);
      clearTimeout(timer); stopped.off();
      if (r !== STOPPED) {
        if (!r) { held.primeStop?.abort(); r = await held.priming; }
        if (!r.primed) { closeDevinChat(); held = this.#link(); }
      }
    }
    // A keep-warm note still out: cancelled too, but the session stays (nothing in it is needed or missing).
    if (held.warming && !o.signal?.aborted) { held.warmStop?.abort(); await held.warming; }
    // Stopped before anything went out: nothing goes. The message stays in our history with an empty reply, as any
    // stopped one does; Devin never had it, so what it has seen is left as it was.
    if (o.signal?.aborted) {
      this.messages.push({ role: 'assistant', content: [{ type: 'text', text: '' }] });
      yield { type: 'agent_done', totalTurns: 1 };
      return { message: this.messages.at(-1) };
    }
    // What Devin already has: everything before this message, if this link saw exactly that history (in a turn, or
    // in the warm-up).
    const history = this.messages.filter((m) => m.role !== 'system');
    const before = history.slice(0, -1);
    const knows = (!!held.seen && resumeId({ ...held.seen, sessionId: 'devin' }, [...before, history.at(-1)]) === 'devin') || primedFor(held, before);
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
    const link = held.link, sentBefore = link.sent;
    try {
      for await (const e of turnStream(link, blocks, o.signal)) {
        if (e.type === 'text_delta') text += e.text;
        yield e;
      }
    } finally {
      this.messages.push({ role: 'assistant', content: [{ type: 'text', text }] });
      // Stopped before it went out (link.prompt): Devin's session doesn't have it, so what it has seen is unchanged
      // and the next message, finding our history longer than that, gives a new session the whole conversation.
      if (link.sent > sentBefore) {
        held.turns = (held.turns ?? 0) + 1;
        held.primed = null; // from here on what it has seen is tracked turn by turn
        if (link.alive) held.seen = { count: this.messages.filter((m) => m.role !== 'system').length, anchor: fingerprint(this.messages.at(-1)) };
        else held.seen = null;
      }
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
