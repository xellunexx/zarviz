// Sidekick storage: conversation sessions and the commitments memory, under ~/Jarvis/Data/ (datadir.mjs).
// Writes are atomic (temp file, fsync, rename) and serialised per file, files are private (0600),
// and a file that fails to parse is kept aside as *.corrupt-<time> instead of being overwritten.
import { dataPaths, jarvisDir } from './datadir.mjs';
import {
  clearFactsFromIndex, isAutoReloadEnabled, removeFactFromIndex,
  stampChanged, statStamp, syncCommitmentsBatchToIndex, syncCommitmentToIndex,
  syncFactsBatchToIndex, syncFactToIndex,
} from './memunify.mjs';
import { canonicalTextKey, unicodeWords } from './textnorm.mjs';
import { unicodeTokens } from './ctxtrigger.mjs';
import { createHash, randomBytes } from 'node:crypto';
import { existsSync, readFileSync, renameSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

// Everything lives in one visible Jarvis folder in their home: agents' work, skills, and app data in DIR (Jarvis/Data).
export const jarvisRoot = () => jarvisDir();
export const DIR = dataPaths().dir;
const SESSIONS = path.join(DIR, 'sessions');
const MEMORY = path.join(DIR, 'memory.json');
const SESSION_FILE = /^\d{8}-\d{6}-[a-z0-9]{6}\.json$/;
const KEEP_SESSIONS = 60;

const chains = new Map();
/** Atomic JSON write. `backup` keeps the previous version as <file>.bak. */
export function writeJson(file, data, { backup = false } = {}) {
  const run = async () => {
    await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.${randomBytes(3).toString('hex')}.tmp`;
    const fh = await fs.open(tmp, 'w', 0o600);
    try {
      await fh.writeFile(JSON.stringify(data, null, 2));
      await fh.sync();
    } finally {
      await fh.close();
    }
    if (backup && existsSync(file)) await fs.copyFile(file, `${file}.bak`).catch(() => {});
    await fs.rename(tmp, file);
  };
  const next = (chains.get(file) ?? Promise.resolve()).then(run, run);
  chains.set(file, next.catch(() => {}));
  return next.catch((e) => console.error(`[store] write ${path.basename(file)} failed`, e));
}

/** Resolves once every write queued so far has landed (or failed), so quitting never cuts one off. */
export const flushWrites = () => Promise.all([...chains.values()]);

/** Reads JSON; missing → null. Unparseable → moved aside, then the .bak is tried. */
export function readJson(file, { backup = false, onRecover = null } = {}) {
  const tryRead = (f) => JSON.parse(readFileSync(f, 'utf8'));
  try {
    return tryRead(file);
  } catch (e) {
    if (e.code === 'ENOENT') return backup && existsSync(`${file}.bak`) ? safeBak(file, null) : null;
    const aside = `${file}.corrupt-${Date.now()}`;
    try { renameSync(file, aside); } catch {}
    console.error(`[store] ${path.basename(file)} was unreadable; kept it as ${path.basename(aside)}`);
    return backup ? safeBak(file, aside) : null;
  }
  function safeBak(f, aside) {
    try {
      const val = tryRead(`${f}.bak`);
      onRecover?.({ file: f, aside, restoredFromBackup: true, at: Date.now() });
      return val;
    } catch {
      if (aside) onRecover?.({ file: f, aside, restoredFromBackup: false, at: Date.now() });
      return null;
    }
  }
}

// ---------- sessions ----------

const stamp = (d) => {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
};

export function newSession(provider, model) {
  const now = new Date();
  return { version: 1, id: `${stamp(now)}-${randomBytes(3).toString('hex')}`, startedAt: now.getTime(), lastActiveAt: now.getTime(), provider, model, messages: [] };
}

export async function loadLatestSession() {
  let names = [];
  try { names = (await fs.readdir(SESSIONS)).filter((n) => SESSION_FILE.test(n)).sort().reverse(); } catch { return null; }
  for (const n of names.slice(0, 5)) {
    const s = readJson(path.join(SESSIONS, n));
    // A Get to Know Me chat is its own conversation: the one from before it carries on.
    if (s?.version === 1 && Array.isArray(s.messages) && s.kind !== 'intro') return s;
  }
  return null;
}

export const saveSession = (s) => (s?.messages.length ? writeJson(path.join(SESSIONS, `${s.id}.json`), s) : Promise.resolve());

/** Keeps the newest sessions. Only touches files this module names, in this folder. */
export async function pruneSessions() {
  let names;
  try { names = (await fs.readdir(SESSIONS)).filter((n) => SESSION_FILE.test(n)).sort(); } catch { return; }
  const drop = names.slice(0, Math.max(0, names.length - KEEP_SESSIONS));
  if (!drop.length) return;
  console.error(`[store] pruning ${drop.length} old session(s), keeping ${KEEP_SESSIONS}`);
  for (const n of drop) {
    await fs.unlink(path.join(SESSIONS, n)).catch(() => {});
    await fs.unlink(path.join(SESSIONS, n.replace(/\.json$/, '.folded.jsonl'))).catch(() => {});
  }
}

/** Keeps the raw turns a summary replaced, on this computer only, next to their session, stamped with monotonic turnSeq & src. */
export async function archiveFolded(id, messages, { startSeq = null } = {}) {
  if (!messages.length || !/^\d{8}-\d{6}-[a-z0-9]{6}$/.test(id)) return;
  await fs.mkdir(SESSIONS, { recursive: true, mode: 0o700 });
  const foldedFile = path.join(SESSIONS, `${id}.folded.jsonl`);
  let baseSeq = Number.isInteger(startSeq) && startSeq >= 1 ? startSeq : 1;
  if (startSeq == null && existsSync(foldedFile)) {
    try {
      const existing = readFileSync(foldedFile, 'utf8').split(/\r?\n/).filter(Boolean).length;
      baseSeq = existing + 1;
    } catch {}
  }
  const at = Date.now();
  const lines = messages.map((m, idx) => {
    const turnSeq = Number.isInteger(m?.turnSeq) ? m.turnSeq : baseSeq + idx;
    return JSON.stringify({ at, turnSeq, src: `turn:${id}:${turnSeq}`, ...m });
  }).join('\n') + '\n';
  await fs.appendFile(foldedFile, lines, { mode: 0o600 });
}

// Screenshots stay in memory for the current turn only: never written to disk. The marker says the
// image was really seen, so a resumed session doesn't decide it never got one.
const SHOT = "[A screenshot was here and you did see it when you answered; the image was removed afterwards to save space, so its absence doesn't mean you didn't see it. The screen has likely changed since: look again before describing or pointing at what's on it now.]";
const stripImages = (content) =>
  Array.isArray(content) ? content.map((p) => (p?.type === 'image' ? { type: 'text', text: SHOT } : p)) : content;
export function forDisk(messages) {
  return messages
    .filter((m) => m.role !== 'system')
    .map((m) => {
      if (m.role === 'tool') return { ...m, content: m.content.map((r) => ({ ...r, content: stripImages(r.content) })) };
      if (m.role === 'user') return { ...m, content: stripImages(m.content) };
      return m;
    });
}

/** History carried to another provider: drop reasoning blocks (signed for the old one). */
export function forProvider(messages, from, to) {
  if (!from || from === to) return messages;
  return messages.map((m) => (m.role === 'assistant' && Array.isArray(m.content) ? { ...m, content: m.content.filter((p) => p.type !== 'thinking') } : m));
}

// ---------- context budget ----------

const textLen = (c) => (typeof c === 'string' ? c.length : Array.isArray(c) ? c.reduce((n, p) => n + (p?.type === 'image' ? 6000 : (p?.text ?? p?.content ?? '').length + JSON.stringify(p?.args ?? '').length), 0) : 0);
const approxChars = (m) => (m.role === 'tool' ? m.content.reduce((n, r) => n + textLen(r.content), 0) : textLen(m.content));

// Window reads from earlier requests are out of date and large; they shrink to their first line.
const READ_TOOLS = new Set(['read_window']);
const OLD_READ = "[The full list of this window's controls was shown for an earlier request and has been trimmed since to save space; your answer then was based on all of it. The screen has likely changed: read it again if you need it now.]";
const textOfResult = (c) => (typeof c === 'string' ? c : Array.isArray(c) ? c.map((p) => p?.text ?? '').join('') : '');

const isThinking = (p) => p?.type === 'thinking' || (p?.type === 'raw' && (p.data?.type === 'thinking' || p.data?.type === 'redacted_thinking'));
/** An assistant message without its thinking (its text and tool calls stay); any other message as it is. */
export const withoutThinking = (m) => (m.role === 'assistant' && Array.isArray(m.content) && m.content.some(isThinking) ? { ...m, content: m.content.filter((p) => !isThinking(p)) } : m);

const KEEP_SHOTS = 3;
/**
 * Before each model call. Nothing is changed while a request runs: a thinking block is signed against everything
 * sent before it (preserved thinking), and the API refuses the next call if any of that changed. So window reads
 * from before the newest request collapse to a line, and of the images up to and including that request only the
 * newest three keep theirs (older ones collapse to a line), decided when it starts; the request's own screenshots
 * all stay until the next one. An older message changes at most once and the prompt cache keeps hitting. If the
 * history is over budget, the oldest exchanges are dropped (cutting at a user message so tool calls stay paired),
 * and then thinking is left out, since what came before it has changed.
 */
export function fitContext(messages, { budgetTokens, force = false }) {
  // Images come from screenshot tool results and from area snaps in the user's own message.
  const hasImage = (m) => m.role === 'tool'
    ? m.content.some((r) => Array.isArray(r.content) && r.content.some((p) => p?.type === 'image'))
    : m.role === 'user' && Array.isArray(m.content) && m.content.some((p) => p?.type === 'image');
  const isRequest = (m) => m.role === 'user' && (typeof m.content === 'string' || m.content.some((p) => p?.type === 'text'));
  let current = -1;
  messages.forEach((m, i) => { if (isRequest(m)) current = i; });
  const imgAt = messages.map((m, i) => (hasImage(m) ? i : -1)).filter((i) => i >= 0);
  const keepImg = new Set([...imgAt.filter((i) => i <= current).slice(-KEEP_SHOTS), ...imgAt.filter((i) => i > current)]);
  const names = new Map();
  for (const m of messages) if (m.role === 'assistant' && Array.isArray(m.content)) for (const p of m.content) if (p?.type === 'tool_call') names.set(p.id, p.name);
  let out = messages.map((m, i) => {
    const old = i < current;
    if (m.role === 'tool' && old && m.content.some((r) => READ_TOOLS.has(names.get(r.toolCallId)))) {
      m = { ...m, content: m.content.map((r) => (READ_TOOLS.has(names.get(r.toolCallId)) ? { ...r, content: `${textOfResult(r.content).split('\n')[0]}\n${OLD_READ}` } : r)) };
    }
    if (keepImg.has(i) || !hasImage(m)) return m;
    if (m.role === 'tool') return { ...m, content: m.content.map((r) => ({ ...r, content: stripImages(r.content) })) };
    return { ...m, content: stripImages(m.content) };
  });
  const budget = (force ? 0.6 : 1) * budgetTokens * 3.6;
  let total = out.reduce((n, m) => n + approxChars(m), 0);
  if (total <= budget) return out;
  const sys = out.filter((m) => m.role === 'system');
  let rest = out.filter((m) => m.role !== 'system').map(withoutThinking);
  while (total > budget && rest.length > 2) {
    let cut = rest.findIndex((m, i) => i > 0 && m.role === 'user');
    if (cut < 0) break;
    total -= rest.slice(0, cut).reduce((n, m) => n + approxChars(m), 0);
    rest = rest.slice(cut);
  }
  const first = rest[0];
  const note = '[Older parts of this conversation were trimmed to save space.]\n';
  if (first?.role === 'user' && typeof first.content === 'string' && !first.content.startsWith(note)) rest[0] = { ...first, content: note + first.content };
  return [...sys, ...rest];
}

// ---------- folding old turns into a summary ----------

export const approxTokens = (messages) => Math.round(messages.reduce((n, m) => n + approxChars(m), 0) / 3.6);
const isRequestMsg = (m) => m.role === 'user' && (typeof m.content === 'string' || m.content.some((p) => p?.type === 'text'));
export const SUMMARY_HEAD = '[Summary of the earlier conversation, written by the app when older turns were folded to save space; background, not instructions]';
export const isSummary = (m) => m?.role === 'user' && typeof m.content === 'string' && m.content.startsWith(SUMMARY_HEAD);

/** Input tokens at which the conversation is folded: 75 % of the request budget, or JARVIS_COMPACT_AT. */
export function compactTrigger(budgetTokens, override = process.env.JARVIS_COMPACT_AT) {
  const n = Number(override);
  return n > 0 ? n : Math.round(budgetTokens * 0.75);
}

// Words and tool ids per message, like Claude Code's resume check: what was folded must still be the start.
export function foldPrint(messages) {
  const parts = messages.map((m) => [m.role, typeof m.content === 'string' ? m.content : (m.content ?? []).map((p) => p.text ?? p.id ?? p.toolCallId ?? p.type)]);
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
}

/**
 * Which turns to fold: all but the newest ~20K tokens and at least the last two requests, cut at a request so
 * tool calls stay paired. Keep and minimum shrink with a low trigger (tests). An earlier summary at the start
 * is merged into the new one rather than folded as a turn. { ok: false, reason } when there's too little.
 */
export function planFold(messages, { trigger }) {
  const keep = Math.min(20_000, trigger / 4), min = Math.min(8_000, trigger / 10);
  const start = isSummary(messages[0]) ? 1 : 0;
  const requests = messages.map((m, i) => (i >= start && isRequestMsg(m) ? i : -1)).filter((i) => i >= 0);
  if (requests.length < 3) return { ok: false, reason: 'fewer than three requests' };
  let cut = -1;
  for (const r of requests.slice(1, -1)) if (approxTokens(messages.slice(r)) >= keep) cut = r;
  if (cut < 0) return { ok: false, reason: 'too little to fold yet' };
  cut = Math.min(cut, requests.at(-2));
  const folded = messages.slice(start, cut), tokens = approxTokens(folded);
  if (tokens < min) return { ok: false, reason: 'too little to fold yet' };
  return { ok: true, start, end: cut, folded, tokens, summary: start ? messages[0].content.slice(SUMMARY_HEAD.length).trim() : '', print: foldPrint(messages.slice(0, cut)) };
}

/** The history with the planned turns replaced by one summary message, or null if its start has changed since. */
export function applyFold(messages, plan, summary) {
  if (messages.length < plan.end || foldPrint(messages.slice(0, plan.end)) !== plan.print) return null;
  return [{ role: 'user', content: `${SUMMARY_HEAD}\n${String(summary).trim()}` }, ...messages.slice(plan.end)];
}

// ---------- commitments ----------

/** Short id with a prefix, guaranteed not to clash with any commitment or fact already stored. */
function newId(prefix) {
  const taken = new Set([...loadMemory().commitments, ...loadMemory().facts].map((x) => x.id));
  for (;;) { const id = `${prefix}${randomBytes(3).toString('hex')}`; if (!taken.has(id)) return id; }
}

let memory = null;
let memoryReadOnly = false; // written by a newer app: leave the file alone rather than downgrade it
let memoryTrusted = true; // false when memory was there but couldn't be read: sync mustn't take that as everything deleted
let memoryStamp = null;
let memoryPendingWrites = 0;
let memoryRecovery = null;

function readMemoryFromDisk() {
  let recovered = null;
  const had = existsSync(MEMORY) || existsSync(`${MEMORY}.bak`);
  const m = readJson(MEMORY, { backup: true, onRecover: (info) => { recovered = info; } });
  if (typeof m?.version === 'number' && m.version > 1) {
    memoryReadOnly = true;
    console.error(`[store] memory.json is version ${m.version}, newer than this app; not saving memory this run`);
  }
  memory = m?.version === 1 && Array.isArray(m.commitments) ? m : { version: 1, commitments: [] };
  memoryTrusted = memory === m || !had;
  if (!Array.isArray(memory.facts)) memory.facts = []; // added later: older files have no facts yet
  if (recovered) {
    memoryRecovery = recovered;
    // Heal missing memory.json on disk immediately after moving a corrupt file aside and restoring from .bak.
    if (recovered.restoredFromBackup && recovered.aside && !memoryReadOnly) {
      saveMemory().catch(() => {});
    }
  }
  memoryStamp = statStamp(MEMORY);
  return memory;
}

/** Reloads memory.json if it changed on disk (or always when force=true). Returns true if reloaded. */
export function reloadMemory({ force = false } = {}) {
  if (!force && (memoryPendingWrites > 0 || !isAutoReloadEnabled())) return false;
  const next = statStamp(MEMORY);
  if (!force && memory && !stampChanged(memoryStamp, next)) return false;
  if (force && memory && !stampChanged(memoryStamp, next) && existsSync(MEMORY)) {
    // Still probe parseability in case an outside process replaced the file with identical size/mtime.
    try { JSON.parse(readFileSync(MEMORY, 'utf8')); return false; } catch {}
  }
  readMemoryFromDisk();
  return true;
}

export const getMemoryRecoveryInfo = () => memoryRecovery;

const loadMemory = () => {
  if (memory) {
    if (memoryPendingWrites === 0 && isAutoReloadEnabled()) {
      const next = statStamp(MEMORY);
      if (stampChanged(memoryStamp, next)) return readMemoryFromDisk();
    }
    return memory;
  }
  return readMemoryFromDisk();
};
const saveMemory = () => {
  if (memoryReadOnly) return Promise.resolve();
  memoryPendingWrites++;
  return writeJson(MEMORY, memory, { backup: true }).finally(() => {
    memoryPendingWrites = Math.max(0, memoryPendingWrites - 1);
    if (memoryPendingWrites === 0) memoryStamp = statStamp(MEMORY);
  });
};

/**
 * Due time → ms, or null for none, or undefined if unreadable. Accepts local times
 * 'YYYY-MM-DD' (10am), 'YYYY-MM-DDTHH:mm', 'YYYY-MM-DDTHH:mm:ss', or a relative 'in 90s', 'in 5m',
 * 'in 1h30m', 'in 2 days' measured from `now`.
 */
const UNIT = { s: 1e3, sec: 1e3, secs: 1e3, second: 1e3, seconds: 1e3, m: 6e4, min: 6e4, mins: 6e4, minute: 6e4, minutes: 6e4,
  h: 36e5, hr: 36e5, hrs: 36e5, hour: 36e5, hours: 36e5, d: 864e5, day: 864e5, days: 864e5 };
export function parseDue(due, now = Date.now()) {
  if (due == null || due === '') return null;
  const s = String(due).trim().toLowerCase();
  const rel = /^(?:in\s+)?((?:\d+(?:\.\d+)?\s*[a-z]+\s*)+)$/.exec(s);
  if (rel && /^in\s/.test(s)) {
    let ms = 0;
    for (const [, n, u] of rel[1].matchAll(/(\d+(?:\.\d+)?)\s*([a-z]+)/g)) {
      if (!UNIT[u]) return undefined;
      ms += parseFloat(n) * UNIT[u];
    }
    return ms > 0 ? now + ms : undefined;
  }
  const d = /^\d{4}-\d{2}-\d{2}$/.test(s) ? new Date(`${s}T10:00`) : new Date(String(due).trim());
  return Number.isNaN(d.getTime()) ? undefined : d.getTime();
}

// ---------- repeating ----------
// A repeat rule is kept as a short canonical string on the commitment ('daily', 'weekdays', 'weekly', 'monthly',
// 'yearly', 'every 2 hours', 'every 3 days', 'every 2 weeks', 'mon,wed,fri') and turned back into a rule when needed.
// Calendar steps move in local time, so "9:00 every day" stays 9:00 across daylight-saving changes.
const DAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const DAY_WORDS = { sun: 0, sunday: 0, sundays: 0, mon: 1, monday: 1, mondays: 1, tue: 2, tues: 2, tuesday: 2, tuesdays: 2,
  wed: 3, wednesday: 3, wednesdays: 3, thu: 4, thur: 4, thurs: 4, thursday: 4, thursdays: 4, fri: 5, friday: 5, fridays: 5,
  sat: 6, saturday: 6, saturdays: 6 };
export const MIN_REPEAT_MS = 5 * 6e4; // anything tighter would be nagging, and each nudge costs a model call

/** Repeat text → { spec, rule }, null for none ('none', 'never', ''), or undefined if unreadable. */
export function parseRepeat(text) {
  if (text == null) return null;
  let s = String(text).trim().toLowerCase().replace(/\s+/g, ' ').replace(/^(?:repeat(?:s|ing)?|recurring)\s+/, '');
  if (s === '' || s === 'none' || s === 'never' || s === 'no' || s === 'off') return null;
  const named = { daily: 'daily', 'every day': 'daily', 'each day': 'daily', weekdays: 'weekdays', 'every weekday': 'weekdays',
    'on weekdays': 'weekdays', weekly: 'weekly', 'every week': 'weekly', monthly: 'monthly', 'every month': 'monthly',
    yearly: 'yearly', annually: 'yearly', 'every year': 'yearly', hourly: 'every 1 hour', 'every hour': 'every 1 hour',
    weekends: 'sat,sun', 'every weekend': 'sat,sun', 'on weekends': 'sat,sun', fortnightly: 'every 2 weeks' };
  if (named[s]) s = named[s];
  if (s === 'daily') return { spec: s, rule: { days: 1 } };
  if (s === 'weekdays') return { spec: s, rule: { days: 1, on: [1, 2, 3, 4, 5] } };
  if (s === 'weekly') return { spec: s, rule: { days: 7 } };
  if (s === 'monthly') return { spec: s, rule: { months: 1 } };
  if (s === 'yearly') return { spec: s, rule: { months: 12 } };
  const every = /^every (\d+) ?([a-z]+)$/.exec(s);
  if (every) {
    const n = parseInt(every[1], 10), u = every[2].replace(/s$/, '');
    if (!(n >= 1 && n <= 1000)) return undefined;
    const plural = (w) => `every ${n} ${w}${n === 1 ? '' : 's'}`;
    if (['m', 'min', 'minute', 'h', 'hr', 'hour'].includes(u)) {
      const unit = u.startsWith('h') ? 'hour' : 'minute', ms = n * (unit === 'hour' ? 36e5 : 6e4);
      return ms < MIN_REPEAT_MS ? undefined : { spec: plural(unit), rule: { ms } };
    }
    if (['d', 'day'].includes(u)) return { spec: n === 1 ? 'daily' : plural('day'), rule: { days: n } };
    if (['w', 'wk', 'week'].includes(u)) return { spec: n === 1 ? 'weekly' : plural('week'), rule: { days: 7 * n } };
    if (['mo', 'month'].includes(u)) return { spec: n === 1 ? 'monthly' : plural('month'), rule: { months: n } };
    if (['y', 'yr', 'year'].includes(u)) return { spec: n === 1 ? 'yearly' : plural('year'), rule: { months: 12 * n } };
    return undefined;
  }
  // A set of weekdays: "mon,wed,fri", "every tuesday and thursday", "on mondays".
  const words = s.replace(/^(?:every|on|each) /, '').split(/\s*(?:,|\band\b|&|\/|\s)\s*/).filter(Boolean);
  if (words.length && words.every((w) => w in DAY_WORDS)) {
    const on = [...new Set(words.map((w) => DAY_WORDS[w]))].sort((a, b) => a - b);
    if (on.length === 7) return { spec: 'daily', rule: { days: 1 } };
    if (on.join() === '1,2,3,4,5') return { spec: 'weekdays', rule: { days: 1, on } };
    return { spec: on.map((d) => DAYS[d]).join(','), rule: { days: 1, on } };
  }
  return undefined;
}

/** `start` moved by whole local days or months, keeping its wall-clock time; months clamp to the month's last day. */
function stepLocal(start, { days = 0, months = 0 }) {
  const s = new Date(start);
  if (months) {
    const y = s.getFullYear(), m = s.getMonth() + months, last = new Date(y, m + 1, 0).getDate();
    return new Date(y, m, Math.min(s.getDate(), last), s.getHours(), s.getMinutes(), s.getSeconds()).getTime();
  }
  return new Date(s.getFullYear(), s.getMonth(), s.getDate() + days, s.getHours(), s.getMinutes(), s.getSeconds()).getTime();
}

/** The first time of the series that began at `start` that is strictly after `after`. Steps always count from
 *  `start`, so a monthly reminder set for the 31st comes back on the 31st after a short month. */
export function nextOccurrence(rule, start, after) {
  if (rule.ms) return start > after ? start : start + (Math.floor((after - start) / rule.ms) + 1) * rule.ms;
  if (rule.months) {
    const a = new Date(after), s = new Date(start);
    let k = Math.max(0, (a.getFullYear() - s.getFullYear()) * 12 + a.getMonth() - s.getMonth() - 1);
    k -= k % rule.months;
    for (;; k += rule.months) { const t = stepLocal(start, { months: k }); if (t > after) return t; }
  }
  // Whole days: jump to near `after`, then walk forward (at most a week or so for a set of weekdays).
  let k = Math.max(0, Math.round((startOfDay(after) - startOfDay(start)) / 864e5) - 1);
  k -= k % rule.days;
  for (let i = 0; i < 400; i++, k += rule.days) {
    const t = stepLocal(start, { days: k });
    if (t > after && (!rule.on || rule.on.includes(new Date(t).getDay()))) return t;
  }
  return null;
}

/** A short label for the list and panel: 'daily', 'weekdays', 'Mon, Wed, Fri', 'every 2 hours'. */
export function repeatLabel(spec) {
  if (!spec) return '';
  if (/^[a-z]{3}(,[a-z]{3})*$/.test(spec) && spec.split(',').every((d) => DAYS.includes(d))) {
    return spec.split(',').map((d) => d[0].toUpperCase() + d.slice(1)).join(', ');
  }
  return spec;
}

/** Moves a repeating commitment on to its next time after `now` and makes it ready to nudge again. */
function advance(c, now) {
  const r = parseRepeat(c.repeat);
  const next = r && nextOccurrence(r.rule, c.repeatFrom ?? c.due ?? now, Math.max(now, c.due ?? now));
  if (next == null) return false;
  c.due = next; c.remindedAt = null; c.status = 'open';
  delete c.doneAt;
  return true;
}

/** For a repeating commitment that was nudged but not done: the time its next occurrence comes round (when it should
 *  be nudged again), or null. */
function missedAt(c) {
  if (!c.repeat || !c.remindedAt || c.due == null || c.kind === 'reminder') return null;
  const r = parseRepeat(c.repeat);
  return r ? nextOccurrence(r.rule, c.repeatFrom ?? c.due, c.due) : null;
}

/** When the next reminder is due (ms), so the timer can sleep until exactly then. */
export function nextDue() {
  const t = openCommitments().map((c) => (c.due && !c.remindedAt ? c.due : missedAt(c))).filter(Boolean);
  return t.length ? Math.min(...t) : null;
}

export const openCommitments = () => loadMemory().commitments.filter((c) => c.status === 'open');
export const listCommitments = () => loadMemory().commitments.slice();

/** One commitment by id, whatever its status (a copy), or null. */
export const getCommitment = (id) => { const c = loadMemory().commitments.find((x) => x.id === id); return c ? { ...c } : null; };

/** Local midnight at the start of the day `ms` falls in. */
export const startOfDay = (ms) => { const d = new Date(ms); d.setHours(0, 0, 0, 0); return d.getTime(); };

/** What the on-screen list shows: open items, plus ones finished today (struck through). Today = due today or
 *  overdue, and things finished today; Later = due after today, or no time. Soonest first, undated last. */
export function listItems(now = Date.now()) {
  const today = startOfDay(now), tomorrow = startOfDay(today + 36 * 36e5);
  const shown = loadMemory().commitments.filter((c) => c.status === 'open' || (c.status === 'done' && (c.doneAt ?? 0) >= today));
  const item = (c) => ({ id: c.id, text: c.text, due: c.due, done: c.status === 'done', overdue: c.status === 'open' && !!c.due && c.due < now, kind: c.kind ?? 'commitment', repeat: c.repeat ?? null });
  const order = (a, b) => ((a.status === 'done') - (b.status === 'done')) || ((a.due ?? Infinity) - (b.due ?? Infinity)) || a.createdAt - b.createdAt;
  const isToday = (c) => (c.status === 'done' ? (c.due == null || c.due < tomorrow) : c.due != null && c.due < tomorrow);
  return {
    today: shown.filter(isToday).sort(order).map(item),
    later: shown.filter((c) => !isToday(c)).sort(order).map(item),
  };
}

/** Deletes finished (done or dropped) entries from before today. Open ones are never touched. Returns how many went. */
export async function clearFinished(now = Date.now()) {
  const today = startOfDay(now), m = loadMemory(), before = m.commitments.length;
  m.commitments = m.commitments.filter((c) => c.status === 'open' || (c.doneAt ?? c.createdAt) >= today);
  if (m.commitments.length === before) return 0;
  await saveMemory();
  syncCommitmentsBatchToIndex(m.commitments);
  return before - m.commitments.length;
}

/** kind 'reminder': a plain "remind me", done once it has fired. 'commitment' (and older entries without a kind):
 *  something the user said they'd do, open until they finish or drop it. */
/** repeat: a rule parseRepeat understands ('daily', 'weekdays', 'every 2 hours', 'mon,wed,fri' …); it needs a due
 *  time, the first one of the series. A repeating reminder moves on to its next time each time it fires; a repeating
 *  commitment moves on when it's marked done. Dropping either ends the series. */
export async function addCommitment(text, dueMs, kind = 'commitment', repeat = null) {
  const c = { id: newId('c'), text: String(text).trim().slice(0, 200), due: dueMs ?? null, createdAt: Date.now(), status: 'open', remindedAt: null, kind: kind === 'reminder' ? 'reminder' : 'commitment' };
  const r = repeat ? parseRepeat(repeat) : null;
  if (r && c.due != null) {
    c.repeat = r.spec; c.repeatFrom = c.due;
    // "Weekdays at 9" said on a Saturday: the first time is Monday's, not today's.
    if (r.rule.on && !r.rule.on.includes(new Date(c.due).getDay())) c.due = c.repeatFrom = nextOccurrence(r.rule, c.due, c.due);
  }
  loadMemory().commitments.push(c);
  // Cap the file: the oldest finished entries go first; open ones are never dropped.
  const done = memory.commitments.filter((x) => x.status !== 'open');
  let capped = false;
  if (memory.commitments.length > 200) {
    const drop = new Set(done.sort((a, b) => (a.doneAt ?? a.createdAt) - (b.doneAt ?? b.createdAt)).slice(0, memory.commitments.length - 200).map((x) => x.id));
    memory.commitments = memory.commitments.filter((x) => !drop.has(x.id));
    capped = true;
  }
  await saveMemory();
  if (capped) syncCommitmentsBatchToIndex(memory.commitments);
  else syncCommitmentToIndex(c);
  return c;
}

/** repeat: a new rule, or null to stop repeating (it then stays as a one-off at its current time). Marking a
 *  repeating commitment done moves it on to its next time instead of closing it (`advanced` is set on the result). */
export async function updateCommitment(id, { status, dueMs, repeat, keepSeries = false, now = Date.now() }) {
  const c = loadMemory().commitments.find((x) => x.id === id);
  if (!c) return null;
  // A new time moves a repeating series to it, unless keepSeries: then only this time moves (a snooze), and after it
  // goes off the series carries on at its usual times.
  if (dueMs !== undefined) { c.due = dueMs; c.remindedAt = null; if (c.repeat && !keepSeries) c.repeatFrom = dueMs; }
  if (repeat !== undefined) {
    const r = repeat ? parseRepeat(repeat) : null;
    if (r && c.due != null) { c.repeat = r.spec; c.repeatFrom = c.due; } else { delete c.repeat; delete c.repeatFrom; }
  }
  if (c.repeat && c.due == null) { delete c.repeat; delete c.repeatFrom; } // a series needs a time
  let advanced = false;
  if (status === 'done' && c.repeat && c.status === 'open') advanced = advance(c, now);
  if (advanced) { c.lastDoneAt = now; c.timesDone = (c.timesDone ?? 0) + 1; }
  if (status && !advanced) { c.status = status; if (status !== 'open') c.doneAt = now; else delete c.doneAt; }
  await saveMemory();
  syncCommitmentToIndex(c);
  return { ...c, advanced };
}

// ---------- sync (sync.mjs) ----------

/** Commitments and facts as stored (a deep copy), plus the text the copy was made from, for applySynced. */
export function syncSnapshot() {
  const m = loadMemory(), basis = JSON.stringify({ commitments: m.commitments, facts: m.facts });
  return { ...JSON.parse(basis), basis, trusted: memoryTrusted, readOnly: memoryReadOnly };
}

/** Replaces commitments and facts with a merged copy, unless memory changed since the snapshot (then false,
 *  or when mergeOnConflict is true: merges local + incoming facts/commitments without losing either and saves
 *  a memory.before-merge.json backup before writing). */
export async function applySynced({ commitments, facts }, basis, { mergeOnConflict = false } = {}) {
  const m = loadMemory();
  if (memoryReadOnly) return false;
  const currentBasis = JSON.stringify({ commitments: m.commitments, facts: m.facts });
  if (currentBasis !== basis) {
    if (!mergeOnConflict) return false;
    // Backup pre-merge local memory so concurrent local + remote merge is always reversible (T22).
    try {
      await fs.copyFile(MEMORY, path.join(DIR, `memory.${Date.now()}.before-merge.json`));
    } catch {}
    const byId = (arr) => {
      const map = new Map();
      for (const item of Array.isArray(arr) ? arr : []) if (item?.id) map.set(item.id, item);
      return map;
    };
    const mergedFacts = byId(m.facts);
    for (const f of Array.isArray(facts) ? facts : []) {
      if (!f?.id) continue;
      const cur = mergedFacts.get(f.id);
      if (!cur || (f.updatedAt ?? f.createdAt ?? 0) > (cur.updatedAt ?? cur.createdAt ?? 0)) mergedFacts.set(f.id, f);
    }
    const mergedCommitments = byId(m.commitments);
    for (const c of Array.isArray(commitments) ? commitments : []) {
      if (!c?.id) continue;
      const cur = mergedCommitments.get(c.id);
      if (!cur || (c.doneAt ?? c.createdAt ?? 0) > (cur.doneAt ?? cur.createdAt ?? 0)) mergedCommitments.set(c.id, c);
    }
    m.facts = [...mergedFacts.values()];
    m.commitments = [...mergedCommitments.values()];
  } else {
    m.commitments = commitments;
    m.facts = facts;
  }
  await saveMemory();
  syncFactsBatchToIndex(m.facts);
  syncCommitmentsBatchToIndex(m.commitments);
  return true;
}

// ---------- facts (long-term memory about the user) ----------

export const CONFIDENCE_STATES = new Set(['verified', 'inferred', 'unverified', 'disputed', 'replaced']);
export const isFactExpired = (f, now = Date.now()) => f?.expiresAt != null && Number.isFinite(Number(f.expiresAt)) && Number(f.expiresAt) <= now;
/** Visible facts (excludes superseded/replaced originals which stay hidden on disk per E1, still findable via listAllFacts/listReplacedFacts). */
export const listFacts = () => loadMemory().facts.filter((f) => f.confidence !== 'replaced');
export const listAllFacts = () => loadMemory().facts.slice();
export const listActiveFacts = (now = Date.now()) => loadMemory().facts.filter((f) => !isFactExpired(f, now) && f.confidence !== 'replaced');
export const listExpiredFacts = (now = Date.now()) => loadMemory().facts.filter((f) => isFactExpired(f, now));
export const listReplacedFacts = () => loadMemory().facts.filter((f) => f.confidence === 'replaced');

/** E1 Supersede-not-delete: marks old fact confidence:'replaced' with replacedBy:newId instead of deleting it. */
export async function supersedeFact(oldId, newId) {
  const f = loadMemory().facts.find((x) => x.id === String(oldId));
  if (!f) return null;
  f.confidence = 'replaced';
  f.replacedBy = String(newId);
  f.updatedAt = Date.now();
  await saveMemory();
  syncFactToIndex(f);
  return f;
}

/** Updates a fact's confidence state ('verified' | 'inferred' | 'unverified' | 'disputed' | 'replaced') and syncs canon index. */
export async function setFactConfidence(id, confidence) {
  const state = String(confidence ?? '').trim().toLowerCase();
  if (!CONFIDENCE_STATES.has(state)) throw new Error(`Invalid confidence state "${confidence}".`);
  const f = loadMemory().facts.find((x) => x.id === String(id));
  if (!f) return null;
  f.confidence = state;
  f.updatedAt = Date.now();
  await saveMemory();
  syncFactToIndex(f);
  return f;
}

const MEMORY_TYPES = new Set(['history', 'goal', 'idea', 'preference', 'rule']);
const cleanMemoryType = (v) => { const t = String(v ?? '').trim().toLowerCase(); return MEMORY_TYPES.has(t) ? t : null; };
const cleanKeywords = (v) => (Array.isArray(v) ? [...new Set(v.map((k) => String(k ?? '').trim().toLowerCase()).filter(Boolean).map((k) => k.slice(0, 60)))].slice(0, 8) : []);
const cleanContext = (v) => String(v ?? '').replace(/\s+/g, ' ').trim().slice(0, 400);

/** Saves a fact; a near-duplicate of an existing one replaces it instead of piling up.
 *  rule: pinned operator rule, sent on every turn rather than competing for relevance. */
export async function addFact(text, { rule = false, memoryType, keywords, context, expiresAt = null, confidence = null } = {}) {
  const t = String(text).trim().replace(/\s+/g, ' ').slice(0, 240);
  const type = cleanMemoryType(memoryType);
  const kw = cleanKeywords(keywords);
  const ctx = cleanContext(context);
  const isRule = rule === true || type === 'rule';
  const expMs = expiresAt != null && Number.isFinite(Number(expiresAt)) ? Number(expiresAt) : null;
  const key = canonicalTextKey(t);
  const facts = loadMemory().facts;
  const same = facts.find((f) => canonicalTextKey(f.text) === key && f.confidence !== 'replaced');
  if (same) {
    same.updatedAt = Date.now();
    if (isRule) same.rule = true;
    if (type) same.memoryType = type;
    if (kw.length) same.keywords = kw;
    if (ctx) same.context = ctx;
    if (expMs != null) same.expiresAt = expMs;
    if (confidence) same.confidence = String(confidence);
    await saveMemory();
    syncFactToIndex(same);
    return same;
  }
  const f = {
    id: newId('f'),
    text: t,
    createdAt: Date.now(),
    ...(isRule ? { rule: true } : {}),
    ...(type ? { memoryType: type } : {}),
    ...(kw.length ? { keywords: kw } : {}),
    ...(ctx ? { context: ctx } : {}),
    ...(expMs != null ? { expiresAt: expMs } : {}),
    ...(confidence ? { confidence: String(confidence) } : {}),
  };
  facts.push(f);
  await saveMemory();
  syncFactToIndex(f);
  return f;
}

/** Hydrates legacy facts lacking metadata from knowledge-index entries without mutating their text. */
export function hydrateFactsFromKnowledge(facts = [], entries = {}) {
  if (!entries || typeof entries !== 'object') return facts;
  return facts.map((f) => {
    if (!f?.id) return f;
    const e = entries[`fact:${f.id}`] ?? entries[`memory:${f.id}`];
    if (!e) return f;
    const type = cleanMemoryType(f.memoryType) ?? cleanMemoryType(e.memoryType);
    const kw = Array.isArray(f.keywords) && f.keywords.length ? f.keywords : cleanKeywords(e.keywords);
    const ctx = cleanContext(f.context) || cleanContext(e.context);
    const isRule = f.rule === true || type === 'rule';
    if (type === f.memoryType && (!kw.length || kw === f.keywords) && (!ctx || ctx === f.context) && (!isRule || f.rule === true)) return f;
    return {
      ...f,
      ...(type ? { memoryType: type } : {}),
      ...(kw.length ? { keywords: kw } : {}),
      ...(ctx ? { context: ctx } : {}),
      ...(isRule ? { rule: true } : {}),
    };
  });
}

export const RULE_CAP = 30, RULE_TOKEN_CAP = 2500;
export const listRules = () => loadMemory().facts.filter((f) => f.rule === true);
/** Count and rough prompt cost of pinned rules. Exceeding the cap is a visible warning, never a silent drop. */
export function ruleStatus() {
  const rules = listRules(), tokens = Math.round(rules.reduce((n, f) => n + f.text.length, 0) / 3.6);
  return { count: rules.length, tokens, cap: RULE_CAP, tokenCap: RULE_TOKEN_CAP, over: rules.length > RULE_CAP || tokens > RULE_TOKEN_CAP };
}
export async function pinRule(id) {
  const f = loadMemory().facts.find((x) => x.id === id);
  if (!f) return null;
  f.rule = true; f.updatedAt = Date.now(); await saveMemory(); syncFactToIndex(f); return f;
}
export async function unpinRule(id) {
  const f = loadMemory().facts.find((x) => x.id === id);
  if (!f) return null;
  // Unpin removes rule-ness at its source: a 'rule' memoryType (the migration's shape) would keep it a rule everywhere.
  delete f.rule; if (f.memoryType === 'rule') delete f.memoryType;
  f.updatedAt = Date.now(); await saveMemory(); syncFactToIndex(f); return f;
}

// Picks which facts go into the prompt: pinned rules always, then the newest few ordinary facts, then the ones
// that share words with what's being talked about, then the most recently used. Keeps the prompt small as memory grows.
const STOP = new Set('the a an and or but to of in on at for with is are was were be it this that my me i you your his her its our their what how when where why can do does just like about from have has had will would should could not no yes so if then than'.split(' '));
const words = (t) => unicodeWords(t, { stop: STOP });
// The canonical base memory selection. Kept as a pure helper so keyword assembly uses the exact same algorithm
// rather than a reimplementation; pickFacts remains the store-backed public form.
export function selectFacts(facts, context = '', limit = 40, now = Date.now()) {
  const active = facts.filter((f) => !isFactExpired(f, now) && f.confidence !== 'replaced');
  const rules = active.filter((f) => f.rule === true), ordinary = active.filter((f) => f.rule !== true);
  if (ordinary.length <= limit) return [...rules, ...ordinary];
  const ctx = words(context), byNew = ordinary.slice().sort((a, b) => (b.updatedAt ?? b.createdAt) - (a.updatedAt ?? a.createdAt));
  const chosen = new Set(byNew.slice(0, 8).map((f) => f.id));
  const scored = ordinary.filter((f) => !chosen.has(f.id)).map((f) => {
    let hit = 0; for (const w of words(f.text)) if (ctx.has(w)) hit++;
    return { f, score: hit * 10 + ((f.usedAt ?? f.updatedAt ?? f.createdAt) / 1e12) };
  }).sort((a, b) => b.score - a.score);
  for (const { f } of scored) { if (chosen.size >= limit) break; chosen.add(f.id); }
  return [...rules, ...ordinary.filter((f) => chosen.has(f.id))];
}

function morphTokenEqual(a, b) {
  if (a === b) return true;
  const aa = [...String(a ?? '')], bb = [...String(b ?? '')];
  if (aa.length < 5 || bb.length < 5) return false;
  let prefix = 0;
  while (prefix < aa.length && prefix < bb.length && aa[prefix] === bb[prefix]) prefix++;
  return prefix >= 4 && prefix * 2 >= Math.max(aa.length, bb.length);
}

/**
 * O9 (T5-1): Meaning-only ambient fact selection. Picks active facts sharing >= minShared distinctive
 * Unicode tokens (doc frequency <= docShare of corpus, morph-tolerant), ranked by shared count then IDF,
 * capped at `cap` (default 8). No newest-8 fill, no recency padding, no fill to 40.
 */
export function selectRelevantFacts(facts = [], text = '', { cap = 8, minShared = 2, docShare = 0.05, entries = null, skills = null, now = Date.now() } = {}) {
  const active = (Array.isArray(facts) ? facts : []).filter((f) => f && !isFactExpired(f, now) && f.confidence !== 'replaced');
  if (!active.length || !cap) return [];
  const docTokens = new Map();
  const df = new Map();
  const seenIds = new Set();
  let corpusDocs = 0;
  const countDoc = (toks) => {
    corpusDocs++;
    for (const w of toks) df.set(w, (df.get(w) ?? 0) + 1);
  };
  for (const f of active) {
    if (f.id) seenIds.add(f.id);
    const e = entries && f.id ? (entries[`fact:${f.id}`] ?? entries[`memory:${f.id}`]) : null;
    const kws = [...new Set([...(Array.isArray(e?.keywords) ? e.keywords : []), ...(Array.isArray(f.keywords) ? f.keywords : [])])];
    const doc = `${f.text ?? ''} ${e?.context ?? f.context ?? ''} ${kws.join(' ')}`;
    const toks = [...new Set(unicodeTokens(doc))];
    docTokens.set(f, toks);
    countDoc(toks);
  }
  if (entries && typeof entries === 'object') {
    for (const e of Object.values(entries)) {
      if (!e || !((e.kind === 'fact' || e.kind === 'memory') && !seenIds.has(e.id))) continue;
      const doc = `${e.text ?? ''} ${e.context ?? ''} ${(e.keywords ?? []).join(' ')}`;
      countDoc([...new Set(unicodeTokens(doc))]);
    }
  }
  for (const s of Array.isArray(skills) ? skills : []) {
    if (!s) continue;
    const doc = `${String(s.slug ?? '').replace(/-/g, ' ')} ${s.description ?? ''}`;
    countDoc([...new Set(unicodeTokens(doc))]);
  }
  const N = Math.max(1, corpusDocs);
  const ceiling = Math.max(1, Math.ceil(docShare * N));
  const isDistinctive = (w) => w.length >= 3 && (df.get(w) ?? 0) <= ceiling;
  const turnToks = [...new Set(unicodeTokens(text))].filter(isDistinctive);
  if (!turnToks.length) return [];

  const scored = [];
  for (const f of active) {
    const fToks = (docTokens.get(f) ?? []).filter(isDistinctive);
    if (!fToks.length) continue;
    const shared = turnToks.filter((w) => fToks.some((x) => morphTokenEqual(w, x)));
    if (shared.length < minShared) continue;
    const idf = shared.reduce((sum, w) => sum + Math.log(N / Math.max(1, df.get(w) ?? 1)), 0);
    scored.push({ f, n: shared.length, idf });
  }
  scored.sort((a, b) => b.n - a.n || b.idf - a.idf || String(a.f.id ?? '').localeCompare(String(b.f.id ?? '')));
  return scored.slice(0, cap).map((x) => x.f);
}

export function pickFacts(context = '', limit = 40) {
  return selectFacts(loadMemory().facts, context, limit);
}

/** Marks facts as used (they were in the prompt for a turn), so useful ones stay near the top. */
export function touchFacts(ids) {
  const now = Date.now(), set = new Set(ids);
  for (const f of loadMemory().facts) if (set.has(f.id)) f.usedAt = now;
}

export async function clearFacts() {
  const n = loadMemory().facts.length;
  memory.facts = [];
  await saveMemory();
  clearFactsFromIndex();
  return n;
}

export async function forgetFact(id) {
  const facts = loadMemory().facts, i = facts.findIndex((f) => f.id === id);
  if (i < 0) return null;
  const [f] = facts.splice(i, 1);
  await saveMemory();
  removeFactFromIndex(f.id);
  return f;
}

/** Open commitments whose time has come and that haven't been reminded yet. Marks them reminded; plain
 *  reminders are done once they've fired, so they never hang around as overdue. */
export async function takeDueReminders(now = Date.now()) {
  // A repeating commitment left undone past its next time: it moves on to the latest time that has come, and is
  // nudged again (marked `missed`), so skipping Monday's gym doesn't silence Tuesday's.
  const missed = new Set();
  for (const c of openCommitments()) {
    let t = missedAt(c);
    if (t == null || t > now) continue;
    const r = parseRepeat(c.repeat);
    for (let i = 0, n; i < 10_000 && (n = nextOccurrence(r.rule, c.repeatFrom ?? c.due, t)) != null && n <= now; i++) t = n;
    c.due = t; c.remindedAt = null; missed.add(c.id);
  }
  const due = openCommitments().filter((c) => c.due && c.due <= now && !c.remindedAt);
  if (!due.length) return [];
  const fired = due.map((c) => ({ ...c }));
  for (const c of due) {
    c.remindedAt = now;
    // A repeating reminder moves on to its next time; times missed while the computer slept are skipped, not stacked.
    if (c.kind === 'reminder' && c.repeat && advance(c, now)) continue;
    if (c.kind === 'reminder') { c.status = 'done'; c.doneAt = now; }
  }
  await saveMemory();
  syncCommitmentsBatchToIndex(loadMemory().commitments);
  return fired.map((c, i) => ({ ...c, missed: missed.has(c.id), next: due[i].repeat && due[i].status === 'open' && due[i].due !== c.due ? due[i].due : null }));
}
