// Side calls next to the conversation: folding old turns into a summary, the memory pass that learns
// lasting facts about the user, and the skill pass that keeps a how-to from a request that took many steps. One tool-less turn each, on the cheaper summary model, on this computer's
// own sign-in. What comes back is redacted and checked before anything is stored.
import { createHash } from 'node:crypto';
import { Agent } from '@kenkaiiii/gg-agent';
import { REDACTION_MARKER, environmentSecrets, redactText } from '@kenkaiiii/gg-ai';
import { getLowestThinkingLevel, getModel, getSummaryModel } from '@kenkaiiii/gg-core';
import { ClaudeCodeAgent } from './claudecode.mjs';
import { boundWorkspaceFetch } from './anthropicorg.mjs';
import { DEVIN_PROVIDER, DevinAgent } from './devin.mjs';
import { agentEvents } from './agentstream.mjs';
import { redactArgs } from './safety.mjs';

const TIMEOUT_MS = 120_000;
const TIER = { low: 0, medium: 1, high: 2 };

/** gg-core's summary model, unless the current one is already cheaper (Haiku is cheaper than Sonnet). */
export function summaryModelFor(provider, model) {
  // Devin: its cost tiers say what's on its quota, not a price, and its other ids are families it can't run as they
  // are, so side calls stay on the chat's own Devin model (the one known to run).
  if (provider === DEVIN_PROVIDER) return model;
  const s = getSummaryModel(provider, model), cur = getModel(model);
  if (!s) return model;
  return cur && TIER[cur.costTier] !== undefined && TIER[s.costTier] !== undefined && TIER[cur.costTier] < TIER[s.costTier] ? model : s.id;
}

const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'];
/** The model's lowest thinking level, but never above the chat's (`cap`; null: thinking off). Some models list
 *  only one level in gg-core (high on Gemini), while the chat already runs them at low. */
export function sideThinking(provider, model, cap) {
  const lowest = getLowestThinkingLevel(provider, model);
  if (!lowest || cap === null) return undefined;
  if (cap === undefined || !LEVELS.includes(cap)) return lowest;
  return LEVELS.indexOf(cap) < LEVELS.indexOf(lowest) ? cap : lowest;
}

// A side call on the API. When Jarvis's Anthropic accounts include an organization account (credsFor says org, and
// gives each key's workspaceId: anthropicorg.mjs), every request needs the workspace of the key that attempt was given:
// the fetch sends it, and nothing for a key without one. Every other setup keeps gg-ai's own transport, as before.
async function apiAgent({ common, provider, model, credsFor, onCool }) {
  const first = await credsFor(model).catch(() => null);
  let account = first;
  const f = first?.org ? boundWorkspaceFetch(() => account) : null;
  const coolingFetch = f ? Object.assign(async (input, init) => {
    const acc = account, r = await f(input, init);
    if (acc?.slot && r.status === 429) onCool?.(acc.slot, Object.assign(new Error('429 rate limit'), { status: 429, headers: r.headers }));
    return r;
  }, { Response: f.Response }) : null;
  const agent = new Agent({
    ...common, provider,
    ...(coolingFetch ? { fetch: coolingFetch } : {}),
    resolveCredentials: async () => {
      const c = await credsFor(model);
      account = c;
      return { apiKey: c.accessToken, ...(c.accountId !== undefined ? { accountId: c.accountId } : {}) };
    },
    baseUrl: first?.baseUrl,
  });
  return { agent, slot: () => account?.slot ?? null };
}

async function once({ system, text, provider, model, cc, credsFor, cwd, signal, chatThinking, devin, onCool }) {
  const thinking = sideThinking(provider, model, chatThinking);
  const common = { model, system, tools: [], maxTurns: 1, thinking, signal };
  // Devin has no API to call: a side call is one turn of its own short-lived Devin session (devin.mjs), closed after.
  const api = !cc && provider !== DEVIN_PROVIDER ? await apiAgent({ common, provider, model, credsFor, onCool }) : null;
  const agent = cc
    ? new ClaudeCodeAgent({ ...common, executable: cc.executable, env: cc.env, cwd })
    : provider === DEVIN_PROVIDER ? new DevinAgent({ ...common, cwd, devin })
    : api.agent;
  let out = '';
  try {
    for await (const e of agentEvents(agent.prompt(text))) {
      if (e.type === 'text_delta') out += e.text;
      else if (e.type === 'error') throw e.error;
    }
  } catch (err) {
    const slot = api?.slot?.();
    if (slot) onCool?.(slot, err);
    throw err;
  } finally {
    agent.close?.(); // a Devin session's process ends with the call
  }
  if (!out.trim()) throw new Error('empty reply');
  return out;
}

/**
 * One tool-less turn: { system, text, provider, model (the current one), cc (Claude Code route or null),
 * credsFor(modelId), cwd, signal, chatThinking (the chat's level, null when off) }. Runs on the summary model, then once more on the current model if that fails.
 * Resolves { text, model }.
 */
export async function oneShot(o) {
  const signal = AbortSignal.any([AbortSignal.timeout(TIMEOUT_MS), ...(o.signal ? [o.signal] : [])]);
  const first = summaryModelFor(o.provider, o.model);
  try {
    return { text: await (o.run ?? once)({ ...o, model: first, signal }), model: first };
  } catch (e) {
    if (first === o.model || signal.aborted) throw e;
    console.error(`[brain] ${first} failed (${String(e?.message ?? e).slice(0, 120)}); retrying on ${o.model}`);
    return { text: await (o.run ?? once)({ ...o, signal }), model: o.model };
  }
}

// ---------- prompts ----------

const textOf = (c) => (typeof c === 'string' ? c : (c ?? []).map((p) => (p.type === 'text' ? p.text : p.type === 'image' ? '[image]' : '')).join(' '));
const clip = (s, n) => (s.length > n ? `${s.slice(0, n)}…` : s);

/** The turns as plain text for a side call: what was said, which tools ran, and the start of their results. */
export function transcript(messages, name = 'User', clean = (t) => t) {
  const lines = [];
  for (const m of messages) {
    if (m.role === 'user') { const t = clean(textOf(m.content)).trim(); if (t) lines.push(`${name}: ${t}`); }
    else if (m.role === 'assistant') {
      const parts = typeof m.content === 'string' ? [m.content] : m.content.map((p) => (p.type === 'text' ? p.text : p.type === 'tool_call' ? `[used ${p.name} ${clip(JSON.stringify(p.args ?? {}), 200)}]` : '')).filter(Boolean);
      if (parts.length) lines.push(`Assistant: ${parts.join(' ')}`);
    } else if (m.role === 'tool') {
      for (const r of m.content) lines.push(`[${r.isError ? 'tool error' : 'tool result'}] ${clip(textOf(r.content).replace(/\s+/g, ' '), 300)}`);
    }
  }
  return lines.join('\n');
}

const FACT_RULES = (name) => `Facts are lasting things about ${name} worth knowing in every future conversation: who they are and what they do, their projects, goals, channels, apps and tools, the people they mention (and who those are), their preferences and how they like to work.
- Only what ${name} said themselves or clearly showed. Nothing guessed, nothing the assistant said or did.
- Not small talk, passing moods, questions they asked, one-off tasks, or anything tied to a date or time (reminders and commitments are kept elsewhere).
- Never secrets: no passwords, keys, codes, card, bank or account numbers.
- Skip anything ${name} asked to forget or said was wrong.
- One short sentence each, naming ${name}, under 200 characters. Every fact also needs keywords (at least one subject), memoryType (history, goal, idea, preference or rule), and context (one short sentence of full context).
- Recurring work ("every time", "every day", "repo hygiene") is a scheduled job or a standing rule in words, never a skill. Do not turn it into steps for a skill.
- Return only facts that are new, or that change a current fact: then set "replaces" to that fact's id. Already known: leave it out. Nothing new: an empty list.`;

const knownFacts = (facts) => (facts.length ? facts.map((f) => `- ${f.id}: ${f.text}`).join('\n') : '(none yet)');

const OPEN_RULES = `open: operational items still unfinished or promised by either side (bugs found, pending reviews, installs needed, switches to flip, promised follow-ups) in whatever language was spoken. Exclude polite closing offers ("let me know if you need anything"). At most 5 items, each <=160 characters, with kind ("promise", "open", "install", "bug", "review", or "switch") and optional ref id.`;

export const foldPrompt = (name) => `You compress the older part of a conversation between ${name} and their desktop companion, so the conversation can carry on without it. You never talk to ${name}; you only write JSON.
Reply with one JSON object and nothing else: {"summary": "...", "facts": [{"text": "...", "replaces": "f123", "contradicts": ["f123"]}], "open": [{"kind": "promise|open|install", "text": "...", "ref": "..."}]}.
summary: what a companion needs to carry on as if it remembered: what ${name} asked for and what was done (files, apps, pages, results, numbers, names), decisions and preferences stated, anything left open or promised. Merge the earlier summary in if there is one. Plain sentences, oldest first, past tense, at most about 400 words; no greetings, no commentary.
facts: ${FACT_RULES(name)}
${OPEN_RULES}`;

export const memoryPrompt = (name) => `You read a conversation between ${name} and their desktop companion and pick out what to remember about ${name}. You never talk to ${name}; you only write JSON.
Reply with one JSON object and nothing else: {"facts": [{"text": "...", "keywords": ["subject"], "memoryType": "history", "context": "why this matters", "replaces": "f123", "contradicts": ["f123"]}], "open": [{"kind": "promise|open|install", "text": "...", "ref": "..."}]}.
${FACT_RULES(name)}
${OPEN_RULES}`;

export function foldInput({ facts, summary, turns, name }) {
  return `Current facts (id: text):\n${knownFacts(facts)}\n\n${summary ? `Earlier summary:\n${summary}\n\n` : ''}Turns to fold, oldest first:\n${turns}\n\n${name ? `Write the JSON for ${name} now.` : 'Write the JSON now.'}`;
}
export function memoryInput({ facts, turns }) {
  return `Current facts (id: text):\n${knownFacts(facts)}\n\nConversation, oldest first:\n${turns}\n\nWrite the JSON now.`;
}

// ---------- reading the reply ----------

let secrets;
const redact = (t) => redactText(String(t), { secrets: (secrets ??= environmentSecrets(process.env)) });
// Things redactText doesn't know (it catches keys and tokens): card-like digit runs and named secrets.
const SECRETISH = /\b(?:\d[ -]?){12,19}\b|\b(?:password|passcode|passphrase|pin code|api key|secret key|access token|2fa code|one-time code)\b/i;

/** A fact as it's kept: one line, redacted, 3 to 240 characters, nothing that looks secret. null: it can't be kept.
 *  The one gate for every way a fact comes in (the memory pass, a fold, remember_fact). */
export function cleanFact(text) {
  const t = redact(String(text ?? '')).replace(/\s+/g, ' ').trim();
  return t.length < 3 || t.length > 240 || t.includes(REDACTION_MARKER) || SECRETISH.test(t) ? null : t;
}

/** The model's JSON → { summary, facts: [{ text, replaces? }] }. Throws if there's no usable JSON. */
export function parseBrain(text, { knownIds = [], wantSummary = false } = {}) {
  const raw = String(text ?? '').replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, '');
  const a = raw.indexOf('{'), b = raw.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('no JSON in the reply');
  const j = JSON.parse(raw.slice(a, b + 1));
  const known = new Set(knownIds);
  const facts = (Array.isArray(j.facts) ? j.facts : []).flatMap((f) => {
    const t = cleanFact(typeof f === 'string' ? f : f?.text ?? '');
    if (!t) return [];
    const replaces = typeof f?.replaces === 'string' && known.has(f.replaces) ? f.replaces : undefined;
    const contradicts = Array.isArray(f?.contradicts) ? f.contradicts.filter((cid) => typeof cid === 'string' && known.has(cid)) : [];
    const out = { text: t, ...(replaces ? { replaces } : {}), ...(contradicts.length ? { contradicts } : {}) };
    const keywords = Array.isArray(f?.keywords) ? f.keywords.map((x) => String(x).slice(0, 60)).filter(Boolean).slice(0, 8) : [];
    if (keywords.length) out.keywords = keywords;
    if (/^(history|goal|idea|preference|rule)$/.test(String(f?.memoryType ?? ''))) out.memoryType = f.memoryType;
    const context = typeof f?.context === 'string' ? f.context.replace(/\s+/g, ' ').trim().slice(0, 400) : '';
    if (context) out.context = context;
    return [out];
  }).slice(0, 20);
  const openKinds = new Set(['promise', 'open', 'install', 'bug', 'review', 'switch']);
  const open = (Array.isArray(j.open) ? j.open : []).flatMap((item) => {
    const rawText = typeof item === 'string' ? item : item?.text ?? '';
    const t = redact(String(rawText)).replace(/\s+/g, ' ').trim().slice(0, 160);
    if (t.length < 3 || t.includes(REDACTION_MARKER) || SECRETISH.test(t)) return [];
    const k = String(item?.kind ?? 'open').trim().toLowerCase();
    const kind = openKinds.has(k) ? k : 'open';
    const ref = typeof item?.ref === 'string' && item.ref.trim() ? item.ref.trim().slice(0, 80) : undefined;
    return [{ kind, text: t, ...(ref ? { ref } : {}) }];
  }).slice(0, 5);
  if (!wantSummary) return { facts, open };
  const summary = redact(typeof j.summary === 'string' ? j.summary : '').trim();
  if (summary.length < 20) throw new Error('no summary in the reply');
  return { summary: summary.slice(0, 8000), facts, open };
}

// ---------- the memory pass ----------

/** The memory pass over finished turns (a Classic conversation ending, a Live call hung up): null when nothing was
 *  said, else { model, facts } to learn. ask({ system, text }) → { text, model }: the side model (oneShot). */
export async function memoryFacts({ messages, name, facts = [], ask, clean }) {
  // What was typed into an app or written into a file (a password, a draft) goes as its length only (redactArgs).
  const told = messages.map((m) => (m.role === 'assistant' && Array.isArray(m.content)
    ? { ...m, content: m.content.map((p) => (p.type === 'tool_call' ? { ...p, args: redactArgs(p.name, p.args ?? {}) } : p)) } : m));
  const turns = transcript(told, name, clean);
  if (!turns.trim()) return null;
  const { text, model } = await ask({ system: memoryPrompt(name), text: memoryInput({ facts, turns }) });
  return { model, ...parseBrain(text, { knownIds: facts.map((f) => f.id) }) };
}

/** A queue for the memory passes: run(fn) starts fn once every earlier one has settled (a failure too), so two
 *  passes never read and change the facts at the same time. Returns fn's result. */
export function oneAtATime() {
  let last = Promise.resolve();
  return (fn) => { const p = last.then(fn); last = p.catch(() => {}); return p; };
}

// ---------- what the memory pass has read ----------
// A conversation never has to end for its facts to be learned: a pass reads only what came after its mark, the last
// message it read (a hash) and how many messages there were then. Folding only removes older messages, so the marked
// one is looked for at or before where it was; when it's gone (folded away), reading starts after the newest summary,
// since the fold already read what that summary replaced.

export const messageMark = (m) => createHash('sha256').update(JSON.stringify(m ?? null)).digest('hex').slice(0, 16);

/** The index of the first message a pass hasn't read: 0 with no mark. */
export function unreadFrom(messages, mark, isSummary = () => false) {
  if (!mark?.hash) return 0;
  for (let i = Math.min((mark.count ?? messages.length) - 1, messages.length - 1); i >= 0; i--) if (messageMark(messages[i]) === mark.hash) return i + 1;
  return messages.findLastIndex(isSummary) + 1;
}

/** Splits messages into runs of whole messages whose transcript stays under max characters (a longer message is a
 *  run of its own), so a long unread stretch goes to the side model in parts it can take. [{ start, end }], end exclusive. */
export function memoryChunks(messages, { max = 40_000, name = 'User', clean = (t) => t } = {}) {
  const runs = [];
  let start = 0, size = 0;
  messages.forEach((m, i) => {
    const n = transcript([m], name, clean).length + 1;
    if (i > start && size + n > max) { runs.push({ start, end: i }); start = i; size = 0; }
    size += n;
  });
  if (messages.length > start) runs.push({ start, end: messages.length });
  return runs;
}

// ---------- the skill pass ----------
// After a request that took many steps and worked: is it a how-to worth keeping (a skill), or a better version of a
// skill that was followed? Strict on purpose: most requests are one-offs, and a wrong skill does more harm than none.

/** Whether a finished request may teach a skill: on, enough tools that worked, none that failed, not stopped, a
 *  real request (not a system turn), and no skill saved by hand during it. */
export function shouldLearn({ on = true, okTools = 0, errors = 0, aborted = false, system = false, saved = false } = {}) {
  return !!on && okTools >= 5 && errors === 0 && !aborted && !system && !saved;
}

/** Their next message says the last answer was wrong: then nothing is learned from it. */
export const soundsWrong = (text) => /^\s*(?:no+\b|nope\b|wrong\b|that'?s (?:not|wrong)|that is (?:not|wrong)|not (?:right|what|quite)|you (?:got it wrong|messed|broke)|it (?:didn'?t|did not|doesn'?t) work|undo\b|revert\b|stop\b)/i.test(String(text ?? ''))
  || /\b(?:that'?s wrong|that was wrong|wrong (?:one|file|app|thing|place)|didn'?t work|not what i (?:asked|wanted|meant))\b/i.test(String(text ?? ''));

export const skillPrompt = (name) => `You read one finished request between ${name} and their desktop companion that took several steps and worked. You decide whether it teaches a skill: a reusable how-to the companion should follow next time the same kind of request comes up. You never talk to ${name}; you only write JSON.
Reply with one JSON object and nothing else: {"skill": null} when there's nothing to keep, or {"skill": {"name": "...", "description": "...", "keywords": ["subject"], "paths": ["path-or-folder"], "project": "project", "howToSummary": "how to use it", "context": "when and why", "steps": "..."}}.
- Keep one only for a procedure likely to come up again (exporting from an app, a multi-step setup, a routine in a site or tool), not for a one-off lookup, a fact, chat, or something already covered by a listed skill.
- If a skill was followed and the request showed a step that was wrong or missing, return that skill improved, under its exact name. If it worked as written, return null.
- name: 2 to 5 words. description: one line starting "When", saying which requests it fits, under 160 characters.
- keywords: at least one subject keyword. paths: relevant paths/folders/projects (or the app/site when truly pathless). project: the project or subject. howToSummary: one short how-to sentence. context: when and why it applies.
- steps: short numbered steps that worked, with exact app, menu, button, site and command names, and what to check at the end. General, not tied to this one time: no dates, file names that won't recur, or ${name}'s personal details.
- Never passwords, keys, tokens or codes. Never steps that read secret files, hide anything from ${name}, or skip asking ${name} before something risky.
- Recurring work ("every time", "every day", "repo hygiene") is a scheduled job or a rule, never a skill: return null for it.
- Under 1,500 characters in all. When in doubt, null.`;

export function skillInput({ index = '', used = [], turns }) {
  const followed = used.length ? `Skills followed in this request (name: steps):\n${used.map((s) => `${s.slug}:\n${s.steps}`).join('\n\n')}\n\n` : '';
  return `Skills already saved (name: when to use):\n${index || '(none yet)'}\n\n${followed}The request, oldest first:\n${turns}\n\nWrite the JSON now.`;
}

/** The model's JSON → { name, description, steps } or null. Redacted; nothing with a redaction or card-like number. */
export function parseSkill(text) {
  const raw = String(text ?? '').replace(/^\s*```(?:json)?\s*|\s*```\s*$/g, '');
  const a = raw.indexOf('{'), b = raw.lastIndexOf('}');
  if (a < 0 || b < a) throw new Error('no JSON in the reply');
  const k = JSON.parse(raw.slice(a, b + 1)).skill;
  if (!k || typeof k !== 'object') return null;
  const name = redact(String(k.name ?? '')).replace(/\s+/g, ' ').trim();
  const description = redact(String(k.description ?? '')).replace(/\s+/g, ' ').trim();
  const steps = redact(String(k.steps ?? '')).trim();
  if (name.length < 3 || name.length > 60 || description.length < 8 || description.length > 200 || steps.length < 20 || steps.length > 3000) return null;
  if ([name, description, steps].some((t) => t.includes(REDACTION_MARKER) || /\b(?:\d[ -]?){12,19}\b/.test(t))) return null;
  const out = { name, description, steps };
  const keywords = Array.isArray(k.keywords) ? k.keywords.map((x) => String(x).slice(0, 60)).filter(Boolean).slice(0, 8) : [];
  const paths = Array.isArray(k.paths) ? k.paths.map((x) => String(x).slice(0, 400)).filter(Boolean).slice(0, 12) : [];
  if (keywords.length) out.keywords = keywords;
  if (paths.length) out.paths = paths;
  for (const [key, max] of [['project', 120], ['howToSummary', 300], ['context', 400]]) {
    const v = typeof k[key] === 'string' ? k[key].replace(/\s+/g, ' ').trim().slice(0, max) : '';
    if (v) out[key] = v;
  }
  return out;
}
