// One background agent, in its own process (forked by agents.mjs): a crash or a heavy task here never slows the chat.
// It talks to the sidecar over Node's IPC channel and exits when the sidecar goes away.
//
// in:  {t:'start', agent, model, content} {t:'reply', id, value} {t:'steer', text} {t:'allow', on}
// out: {t:'beat'} {t:'tick'} {t:'tool', name} {t:'ui', m} (an operator's {kind:'hands'} overlay message) {t:'turn', usage} {t:'plan', text} {t:'ask', id, question} {t:'ask_cancel', id}
//      {t:'creds', id} {t:'finish', result} {t:'end', ok, error?}
import { Agent } from '@kenkaiiii/gg-agent';
import { pointScale, registerRuntimeModels } from '@kenkaiiii/gg-core';
import { pathToFileURL } from 'node:url';
import { z } from 'zod';
import { ClaudeCodeAgent } from './claudecode.mjs';
import { boundWorkspaceFetch } from './anthropicorg.mjs';
import { CodexAgent } from './codex.mjs';
import { DevinAgent } from './devin.mjs';
import { agentEvents } from './agentstream.mjs';
import { createTools } from './tools.mjs';
import { createAgentPolicyStore } from './agentpolicy.mjs';
import { guardTools } from './loopguard.mjs';
import { withoutThinking } from './store.mjs';
import { AGENT_BUDGET, agentSystem, assertLauncherRoute, budgetText, checkFinish, claudeCodeNote, steersAfterTurn, toolsFor } from './agents.mjs';
import { preToolUseHook } from './ccguard.mjs';
import os from 'node:os';

// stdout isn't the app's protocol here, but the sidecar only reads stderr from this process.
console.log = console.info = (...a) => console.error(...a);
const send = (m, done) => { try { if (process.connected) process.send(m, done); else done?.(); } catch { done?.(); } };
process.on('disconnect', () => process.exit(0));

let seq = 0;
const waiting = new Map();
// A question for the sidecar (a yes, credentials); null when the call is cut off.
function request(msg, signal) {
  return new Promise((resolve) => {
    const id = ++seq;
    waiting.set(id, resolve);
    send({ ...msg, id });
    signal?.addEventListener('abort', () => { if (waiting.delete(id)) { send({ t: 'ask_cancel', id }); resolve(null); } }, { once: true });
  });
}

let allow = true, agent = null, route = 'api', started = false;
const queued = [];
function steer(text) {
  const t = `(Message from the user while you work: ${text})`;
  // The API route takes it mid-run; Claude Code and Codex get it as the next turn.
  if (route === 'api' && agent?.running) agent.steer({ role: 'user', content: t });
  else queued.push(t);
}
// What the manager says about the run's budget (agents.mjs budgetText: "nearly used", "out of time, hand in what
// you have"): its words, not the user's.
// It goes the way a steer goes. The API route takes it mid-run. Claude Code, Codex and Devin have no mid-run
// steering, so there it waits until their current turn ends (run() below), which can be too late for a warning.
const notes = [];
// "Out of time, hand in now" comes with what the run failed on, should it still end with no result.
let limitReason = null;
// The hand-in message a turn was cancelled for (below), until it is said.
let handIn = null;
function budget(m) {
  if (m.handin && typeof m.reason === 'string' && m.reason) limitReason = m.reason.slice(0, 120);
  const text = String(m.text ?? '').slice(0, 1000);
  if (!text) return;
  if (route === 'api' && agent?.running) agent.steer({ role: 'user', content: text });
  // Out of time on an engine that can stop its turn and keep its session (Devin, whose whole run is one turn): the
  // turn is cancelled and this is what it hears next (once(), in run() below). A warning that still waited is moot.
  else if (m.handin && agent?.cancelTurn?.()) { handIn = text; notes.length = 0; }
  else notes.push(text);
}

process.on('message', (m) => {
  if (m?.t === 'start' && !started) { started = true; run(m).catch((e) => end(false, String(e?.message ?? e).slice(0, 300))); }
  else if (m?.t === 'reply') { const r = waiting.get(m.id); waiting.delete(m.id); r?.(m.value ?? null); }
  else if (m?.t === 'steer' && typeof m.text === 'string') steer(m.text.slice(0, 4000));
  else if (m?.t === 'budget') budget(m);
  else if (m?.t === 'allow') allow = !!m.on;
});

function end(ok, error) {
  clearInterval(beat);
  send({ t: 'end', ok, ...(error ? { error } : {}) }, () => process.exit(0));
}
const beat = setInterval(() => send({ t: 'beat' }), 15_000);
send({ t: 'beat' });

// Old tool results shrink once the run outgrows its budget; the brief and the latest turns stay whole.
const sizeOf = (c) => (typeof c === 'string' ? c.length : Array.isArray(c) ? c.reduce((n, p) => n + (p?.type === 'image' ? 6000 : String(p?.text ?? p?.content ?? '').length + JSON.stringify(p?.args ?? '').length), 0) : 0);
const msgSize = (m) => (m.role === 'tool' ? m.content.reduce((n, r) => n + sizeOf(r.content), 0) : sizeOf(m.content));
export function trimRun(msgs, budgetChars) {
  if (msgs.reduce((n, m) => n + msgSize(m), 0) <= budgetChars) return msgs;
  const keep = msgs.length - 12;
  const short = (c) => { const t = typeof c === 'string' ? c : (Array.isArray(c) ? c.map((p) => p?.text ?? '').join('') : ''); return t.length > 300 ? `${t.slice(0, 300)}\n…(trimmed to save space; read it again if you need it)` : t; };
  // A run is one request, and each shrunk result changes what came before the thinking signed after it (refused by the
  // API: preserved thinking), so a trimmed run goes on without its earlier thinking; text and tool calls stay.
  return msgs.map((m, i) => (m.role === 'tool' && i > 1 && i < keep ? { ...m, content: m.content.map((r) => ({ ...r, content: short(r.content) })) } : withoutThinking(m)));
}

// A claude_code run (route 'claude-own'): the user's own Claude Code with its own tools in the project folder, Jarvis's
// plan and finish, and the guard hook (ccguard.mjs); no turn cap of ours and no trimming (its context is its own).
export function claudeOwnOptions({ a, md, common, home = os.homedir() }) {
  const cwd = a.project ?? a.dir, access = a.access === 'full' ? 'full' : 'edit';
  return {
    ...common, model: md.model ?? undefined, maxTurns: undefined, transformContext: undefined,
    system: claudeCodeNote({ userName: a.userName, project: cwd, access }), executable: md.cc.executable, cwd,
    own: {
      access, trusted: !!md.own?.trusted, guard: preToolUseHook({ home, cwd, project: cwd, access, readOnly: a.readOnly ?? [] }),
    },
  };
}
/** Claude Code ended without finish: its last words as the result (an outcome under 90 characters, a report under
 *  1,200), or null when it said nothing. */
export function textResult(text) {
  const t = String(text ?? '').trim();
  if (!t) return null;
  const first = (t.match(/^[^\n]*?[.!?](?=\s|$)/)?.[0] ?? t.split('\n')[0]).trim();
  return { outcome: first.length < 90 ? first : `${first.slice(0, 88)}…`, report: t.length <= 1200 ? t : `${t.slice(0, 1199)}…` };
}
const lastText = (messages) => {
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m.role !== 'assistant') continue;
    const t = typeof m.content === 'string' ? m.content : (m.content ?? []).filter((p) => p.type === 'text').map((p) => p.text).join('');
    if (t.trim()) return t;
  }
  return '';
};

async function run({ agent: a, model: md, content }) {
  allow = a.allow !== false;
  route = steersAfterTurn(md.route) ? md.route : 'api';
  let result = null;
  let refused = null; // why finish was last refused by its own check, until one goes through
  // Delegated workers may inspect and execute already-approved local agent CLI policies non-interactively
  // (avoiding confirmation-prompt stalls on routine launches), but can NEVER mint, update, import, or delete policies.
  const agentPolicies = a.agentPolicies?.dataDir ? createAgentPolicyStore({
    dataDir: a.agentPolicies.dataDir,
    storeFile: a.agentPolicies.storeFile,
    auditFile: a.agentPolicies.auditFile,
    agentOpsRoot: a.agentPolicies.agentOpsRoot ?? null,
    home: os.homedir(),
    operatorName: a.userName || 'operator',
  }) : null;
  const { tools: all } = createTools({
    // The overlay hears an operator take the cursor (and where each step lands), as it does for the chat's own act_in_app.
    allowActions: () => allow, ui: (m) => { if (m?.kind === 'hands') send({ t: 'ui', m }); }, openUrl: () => {}, onCommitments: () => {}, showList: () => {}, fmtWhen: (ms) => new Date(ms).toLocaleString(),
    commitmentsText: () => '', userName: a.userName || 'The user', workdir: a.dir, own: a.dir, readOnly: () => a.readOnly ?? [], pointScale: () => pointScale(md.model ?? ''),
    ...(agentPolicies ? { agentPolicies, agentRunsDir: a.agentPolicies.runsDir || '', allowPolicyMutate: false, policyConfirmInteractive: false, policyActor: `agent:${a.id}` } : {}),
    // Its whole job is one request (nothing here starts a new one), so a yes covers one risky click, never the rest of the run.
    rememberAllow: false,
    ask: (opts, signal) => request({ t: 'ask', question: String(opts?.placeholder ?? '').slice(0, 300), trustedOnly: !!opts?.trustedOnly }, signal).then((answer) => {
      if (opts?.trustedOnly) return answer && typeof answer === 'object' ? answer : null;
      return answer ? 'yes' : null;
    }),
    // web_search's side search runs on the same Anthropic sign-in as this agent; other providers use the keyless engines.
    sideSearch: async () => {
      if (md.provider !== 'anthropic') return null;
      if (route === 'claude-code') return { cc: md.cc, cwd: a.dir };
      const c = await request({ t: 'creds' });
      return c?.apiKey ? { apiKey: c.apiKey, baseUrl: md.baseUrl, ...(c.workspaceId ? { workspaceId: c.workspaceId } : {}) } : null;
    },
  });
  const tools = [
    ...guardTools(toolsFor(a.type, all)),
    {
      name: 'plan', description: 'Say what you are doing now, in one short line (under 60 characters). It shows on your row in the corner of their screen. Call it at the start of each new stage.',
      parameters: z.object({ now: z.string().min(1).max(120) }),
      execute: async ({ now }) => { send({ t: 'plan', text: String(now).replace(/\s+/g, ' ').trim().slice(0, 60) }); return 'ok'; },
    },
    {
      name: 'finish', description: `Report the result, once, when the work is done (or can't be done). outcome: one plain sentence under 90 characters. report: what you found or did, plain text under 1,200 characters, answer first${a.returns === 'answer' ? ' (required: it is passed on to them)' : ' (optional)'}. place: the folder, file or http(s) web address you worked on, if any. files: what they should open, paths from your folder (files/…), each with a few words on what it is. needs_you: under 70 characters, only if they must do something. Then stop.`,
      parameters: z.object({ outcome: z.string(), report: z.string().optional(), place: z.string().optional(), files: z.array(z.object({ path: z.string(), what: z.string().optional() })).max(20).optional(), needs_you: z.string().optional() }),
      execute: async (args) => {
        const r = checkFinish(args, { dir: a.dir, deliverTo: a.deliverTo, returns: a.returns });
        if (r.error) { refused = r.error; throw new Error(r.error); }
        refused = null;
        result = r.result;
        send({ t: 'finish', result });
        return 'Saved: that is what they see. You are done; stop now and write nothing more.';
      },
    },
  ];
  if (md.modelInfo) registerRuntimeModels([md.modelInfo]);
  const ctl = new AbortController();
  const budget = (md.budget ?? 100_000) * 3.6;
  // The run's turns and minutes of work, as the manager set them (agents.mjs): the agent is told both.
  const limits = a.maxTurns && a.minutes ? { turns: a.maxTurns, minutes: a.minutes } : null;
  const common = {
    model: md.model, system: agentSystem(a.type, { dir: a.dir, userName: a.userName, deliverTo: a.deliverTo, returns: a.returns, budget: limits }), tools, maxTurns: a.maxTurns ?? AGENT_BUDGET.turns,
    thinking: md.thinking ?? undefined, signal: ctl.signal, priorMessages: [], transformContext: (msgs) => trimRun(msgs, budget),
  };
  const Fake = process.env.JARVIS_FAKE_AGENT ? (await import(pathToFileURL(process.env.JARVIS_FAKE_AGENT).href)).default : null;
  if (Fake) agent = new Fake({ ...common, provider: md.provider });
  else if (route === 'claude-own') agent = new ClaudeCodeAgent(claudeOwnOptions({ a, md, common }));
  else if (route === 'claude-code') agent = new ClaudeCodeAgent({ ...common, executable: md.cc.executable, env: md.cc.env, cwd: a.dir });
  // Codex runs headless with our tools served to it over MCP (codex.mjs); md.codex is the CLI to run.
  // Types that make or move files (the Builder, Writer, Tidier) may let Codex write in their folder while actions are
  // allowed (checked again for every turn, so turning actions off mid-run reaches the next one); researchers and
  // operators stay read-only.
  else if (route === 'codex') agent = new CodexAgent({ ...common, codex: md.codex, cwd: a.dir, write: () => allow && (a.type === 'maker' || a.type === 'organizer') });
  // Devin runs headless the same way (devin.mjs), with its own shell, edits and web tools denied: it acts only through
  // our tools, so writes go through write_file and safety.mjs for every type.
  else if (route === 'devin') agent = new DevinAgent({ ...common, devin: md.devin, cwd: a.dir });
  else {
    assertLauncherRoute({ provider: md.provider, model: md.model, route, ...(md.org ? { org: md.org } : {}) });
    // An organization account (anthropicorg.mjs): the workspace of the key each attempt was given goes on that attempt.
    // Functions can't cross the IPC channel, so the sidecar sends the workspace as data and the fetch is built here.
    let account = null;
    agent = new Agent({
      ...common, provider: md.provider, maxTurnExtensions: 0, baseUrl: md.baseUrl, transportSessionId: a.id ? `jarvis-agent-${a.id}` : undefined,
      ...(md.provider === 'anthropic' && md.org ? { fetch: boundWorkspaceFetch(() => account) } : {}),
      resolveCredentials: async () => {
        const c = await request({ t: 'creds' });
        if (!c?.apiKey) throw new Error(c?.error || 'No sign-in for this model.');
        const onRateLimit = c.slot ? (r) => send({ t: 'cool', slot: c.slot, message: '429 rate limit', status: 429, retryAfter: r.headers?.get?.('retry-after') ?? null }) : null;
        account = c.workspaceId ? { slot: c.slot ?? null, workspaceId: c.workspaceId, baseUrl: c.baseUrl ?? md.baseUrl, onRateLimit } : null;
        return { apiKey: c.apiKey, ...(c.accountId !== undefined ? { accountId: c.accountId } : {}) };
      },
    });
    agent._orgSlot = () => account?.slot ?? null;
  }

  let lastTick = 0, outOfTurns = false;
  const tick = () => { const n = Date.now(); if (n - lastTick > 5000) { lastTick = n; send({ t: 'tick' }); } };
  const once = async (input) => {
    for await (const e of agentEvents(agent.prompt(input))) {
      if (e.type === 'text_delta' || e.type === 'thinking_delta' || e.type === 'toolcall_delta') tick();
      else if (e.type === 'tool_call_start') send({ t: 'tool', name: e.name });
      else if (e.type === 'tool_call_end') tick();
      else if (e.type === 'server_tool_call') send({ t: 'tool', name: 'web_search' });
      else if (e.type === 'turn_end') { const u = e.usage ?? {}; send({ t: 'turn', usage: { in: (u.inputTokens ?? 0) + (u.cacheRead ?? 0) + (u.cacheWrite ?? 0), out: u.outputTokens ?? 0 } }); }
      else if (e.type === 'max_turns') outOfTurns = true;
      else if (e.type === 'agent_done' && typeof e.costUsd === 'number') send({ t: 'cost', usd: e.costUsd });
      else if (e.type === 'error') {
        const slot = agent?._orgSlot?.();
        if (slot) send({ t: 'cool', slot, message: String(e.error?.message ?? e.error), status: e.error?.statusCode ?? e.error?.status ?? null });
        throw e.error;
      }
    }
    // This turn was cancelled so the hand-in could be said (budget() above): it is said now, with whatever the user
    // said meanwhile, unless the result came in first.
    const text = handIn;
    handIn = null;
    if (text && !result) await once([...queued.splice(0), text].join('\n'));
  };
  await once(content);
  // Claude Code and Codex have no mid-run steering: what was said meanwhile is the next turn. A budget note that
  // waited is said with it, unless the result is already in: then there is nothing left to hand in, and it is dropped.
  const waitingWords = () => { const w = queued.splice(0), n = notes.splice(0); return result ? w : [...w, ...n]; };
  for (let w; !outOfTurns && (w = waitingWords()).length;) await once(w.join('\n'));
  // Claude Code that ended without finish: its last words are the result, rather than another (billed) turn.
  if (!result && route === 'claude-own') {
    const r = textResult(lastText(agent.getMessages?.() ?? []));
    const c = r && checkFinish(r, { dir: a.dir, deliverTo: a.deliverTo, returns: a.returns });
    if (c && !c.error) { result = c.result; send({ t: 'finish', result }); }
  }
  // Out of turns with nothing handed in. It used to end there, failed, whatever it had made. Now it gets one last
  // turn to hand in what it has (the manager is told, and its own count leaves room for it), and one more only if
  // that finish was refused (an outcome too long, a file that isn't there): a slip there should not cost the run.
  // The engine is held to one turn for it; engines that read their options when a prompt starts take that.
  if (!result && outOfTurns) {
    send({ t: 'handin', why: 'turns' });
    const lastTurn = async (text) => { if (agent.options) agent.options = { ...agent.options, maxTurns: 1 }; refused = null; await once(text); };
    await lastTurn(budgetText('out-of-turns', { turns: common.maxTurns }));
    if (!result && refused) await lastTurn(`(finish was refused: ${refused} Call finish again now, corrected, and nothing else.)`);
  } else if (!result) await once('(You stopped without calling finish. Call finish now with what you made. If you couldn\'t make it, finish with an outcome that says so in plain words.)');
  if (result) return end(true);
  // Told its time was up and still nothing handed in: that is what it failed on.
  end(false, outOfTurns ? `Used all its ${common.maxTurns} turns` : limitReason ?? 'Ended without a result');
}
