// S06 Rolling State, Tool-Result Receipts & Originals Provenance (`ctx_source`).
// Every summary or compacted tool result carries a `src` pointer (`turn:<sessionId>:<seq>` or `card:<reviewId>`),
// and `ctxSource()` fetches the verbatim original on demand (<=4,000 chars, redacted, read-only).
import { environmentSecrets, redactText } from '@kenkaiiii/gg-ai';
import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { DIR } from './store.mjs';

export const DEFAULT_SOURCE_LIMIT = 4_000;
const RECEIPT_TEXT_MAX = 180;
let cachedSecrets = null;
const redact = (s) => redactText(String(s ?? ''), { secrets: (cachedSecrets ??= environmentSecrets(process.env)) });

function textOfMessage(m) {
  if (!m) return '';
  if (typeof m.content === 'string') return m.content;
  if (!Array.isArray(m.content)) return '';
  return m.content
    .map((p) => (p?.type === 'text' ? String(p.text ?? '') : p?.type === 'tool_call' ? `[tool:${p.name}]` : p?.type === 'tool_result' ? `[result:${String(p.content ?? '').slice(0, 80)}]` : ''))
    .filter(Boolean)
    .join(' ');
}

function clip(s, max = RECEIPT_TEXT_MAX) {
  const clean = String(s ?? '').replace(/\s+/g, ' ').trim();
  return clean.length > max ? `${clean.slice(0, Math.max(0, max - 1))}…` : clean;
}

/** Builds compact rolling receipts over a list of conversation messages, preserving `src` pointers and spoken turns (B7). */
export function buildRollingState(messages = [], { sessionId = 'session', startSeq = 1, maxReceipts = 24 } = {}) {
  const receipts = [];
  let seq = startSeq;
  for (const m of Array.isArray(messages) ? messages : []) {
    if (!m || m.role === 'system') continue;
    const mySeq = Number.isInteger(m.turnSeq) ? m.turnSeq : seq;
    seq++;
    const raw = textOfMessage(m).trim();
    if (!raw) continue;
    const src = `turn:${sessionId}:${mySeq}`;
    receipts.push({
      seq: mySeq,
      role: m.role,
      src,
      byVoice: Boolean(m._byVoice),
      text: clip(raw, RECEIPT_TEXT_MAX),
      chars: raw.length,
    });
  }
  const kept = receipts.slice(-maxReceipts);
  return {
    sessionId,
    totalTurns: receipts.length,
    omitted: Math.max(0, receipts.length - kept.length),
    receipts: kept,
  };
}

/** Renders rolling state as a compact block with `src` pointers for `ctx_source`. */
export function renderRollingState(state) {
  if (!state?.receipts?.length) return '';
  const lines = ['Rolling state receipts (use ctx_source(ref) to fetch verbatim originals):'];
  if (state.omitted > 0) lines.push(`(${state.omitted} earlier turn receipts archived)`);
  for (const r of state.receipts) {
    lines.push(`- [${r.src}] ${r.role}: ${r.text}`);
  }
  return lines.join('\n');
}

function sliceWithOffset(text, offset = 0, limit = DEFAULT_SOURCE_LIMIT) {
  const safeOffset = Math.max(0, Number(offset) || 0);
  const safeLimit = Math.max(100, Math.min(DEFAULT_SOURCE_LIMIT, Number(limit) || DEFAULT_SOURCE_LIMIT));
  const redacted = redact(text);
  const chunk = redacted.slice(safeOffset, safeOffset + safeLimit);
  const nextOffset = safeOffset + chunk.length;
  const more = nextOffset < redacted.length;
  return {
    text: more ? `${chunk}\n[more at offset ${nextOffset}]` : chunk,
    totalChars: redacted.length,
    nextOffset: more ? nextOffset : null,
  };
}

function readTurnFromArchives(sessionId, seq, sessionsDir) {
  const safeId = String(sessionId ?? '').replace(/[^a-zA-Z0-9_-]/g, '');
  const wantSeq = Number(seq);
  if (!safeId || !Number.isInteger(wantSeq) || wantSeq < 1) return null;

  const foldedFile = path.join(sessionsDir, `${safeId}.folded.jsonl`);
  if (fs.existsSync(foldedFile)) {
    const lines = fs.readFileSync(foldedFile, 'utf8').split(/\r?\n/).filter(Boolean);
    for (let i = 0; i < lines.length; i++) {
      try {
        const rec = JSON.parse(lines[i]);
        const recSeq = Number.isInteger(rec.turnSeq) ? rec.turnSeq : i + 1;
        if (recSeq === wantSeq) return rec;
      } catch {}
    }
  }

  const sessFile = path.join(sessionsDir, `${safeId}.json`);
  if (fs.existsSync(sessFile)) {
    try {
      const sess = JSON.parse(fs.readFileSync(sessFile, 'utf8'));
      const msgs = (Array.isArray(sess?.messages) ? sess.messages : []).filter((m) => m?.role !== 'system');
      const bySeq = msgs.find((m) => m?.turnSeq === wantSeq);
      if (bySeq) return bySeq;
      if (msgs[wantSeq - 1]) return msgs[wantSeq - 1];
    } catch {}
  }
  return null;
}

/**
 * F7: Tool-argument provenance usage computation for recall_usage.
 * - "used" = the id, slug, or canon path appears in a tool call's arguments OR in a use_skill call that turn.
 * - reply-text regex hits are tracked separately as secondary replyMentions.
 * - everything else injected is marked "unmeasured", NEVER "unused".
 */
export function computeRecallUsage({
  injected = {},
  toolCalls = [],
  skillsInlined = [],
  skillsCalledViaTool = [],
  gateResults = [],
  replyText = '',
} = {}) {
  const argsBlob = (Array.isArray(toolCalls) ? toolCalls : [])
    .map((tc) => {
      try { return JSON.stringify(tc?.args ?? {}); } catch { return ''; }
    })
    .join('\n');
  const argsLower = argsBlob.toLowerCase();
  const replyStr = String(replyText ?? '');
  const replyLower = replyStr.toLowerCase();
  const usedSkillSet = new Set(Array.isArray(skillsCalledViaTool) ? skillsCalledViaTool.map(String) : []);
  const inlinedSet = new Set(Array.isArray(skillsInlined) ? skillsInlined.map(String) : []);

  const candidates = new Map();
  const addCand = (kind, id, extraMatchers = []) => {
    const sid = String(id ?? '').trim();
    if (!sid) return;
    const key = `${kind}:${sid}`;
    if (!candidates.has(key)) candidates.set(key, { key, kind, id: sid, matchers: [] });
    const c = candidates.get(key);
    for (const m of extraMatchers) {
      const s = String(m ?? '').trim();
      if (s && !c.matchers.includes(s)) c.matchers.push(s);
    }
  };

  for (const id of injected?.core?.identityIds ?? []) addCand('fact', id);
  for (const id of injected?.core?.ruleIds ?? []) addCand('fact', id);
  for (const id of injected?.core?.commitmentIds ?? []) addCand('commitment', id);
  for (const id of injected?.workingIds ?? []) addCand('working', id);
  for (const id of injected?.baseFactIds ?? []) addCand('fact', id);
  for (const ce of injected?.canonIds ?? []) {
    const cid = typeof ce === 'string' ? ce : ce?.id;
    const cPaths = Array.isArray(ce?.paths) ? ce.paths : [];
    const basenames = cPaths.map((p) => path.basename(String(p)));
    addCand('canon', cid, [...cPaths, ...basenames]);
  }
  for (const te of injected?.triangle ?? []) {
    if (te?.id && te?.kind) addCand(te.kind, te.id);
  }
  for (const slug of inlinedSet) addCand('skill', slug);
  for (const slug of usedSkillSet) addCand('skill', slug);

  const items = [];
  const usedIds = [];
  const unmeasuredIds = [];
  const replyMentions = [];

  for (const c of candidates.values()) {
    let status = 'unmeasured';
    let signal = null;
    if (c.kind === 'skill' && usedSkillSet.has(c.id)) {
      status = 'used';
      signal = 'use_skill';
    } else if (
      (c.id.length >= 3 && argsLower.includes(c.id.toLowerCase()))
      || c.matchers.some((m) => m.length >= 4 && argsLower.includes(m.toLowerCase()))
    ) {
      status = 'used';
      signal = 'tool_arg';
    } else if (
      (c.id.length >= 4 && replyLower.includes(c.id.toLowerCase()))
      || c.matchers.some((m) => m.length >= 4 && replyLower.includes(m.toLowerCase()))
    ) {
      // Secondary signal: reply-text mention stays unmeasured (never falsely promoted to tool-proven used, never 'unused')
      signal = 'reply_mention';
      replyMentions.push(c.id);
    }
    items.push({ id: c.key, kind: c.kind, status, ...(signal ? { signal } : {}) });
    if (status === 'used') usedIds.push(c.key);
    else unmeasuredIds.push(c.key);
  }

  // Also scan reply for explicit short IDs / canon filenames
  for (const m of replyStr.matchAll(/\b(?:(?:f|j|w|c)[0-9a-f]{6}|f_[a-z0-9_]+)\b/gi)) {
    if (!replyMentions.includes(m[0])) replyMentions.push(m[0]);
  }

  return {
    items,
    usedIds,
    unmeasuredIds,
    replyMentions,
    skillsInlined: [...inlinedSet],
    skillsCalledViaTool: [...usedSkillSet],
    gateResults: Array.isArray(gateResults) ? gateResults : [],
  };
}

/** Appends a redacted recall_trace / recall_usage JSONL record to Data/logs/recall-trace-YYYY-MM-DD.jsonl (0600). */
export function appendRecallTraceRecord(record, { logDir = path.join(DIR, 'logs'), now = new Date() } = {}) {
  try {
    const dir = logDir || path.join(DIR, 'logs');
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const day = now.toLocaleDateString('en-CA');
    const file = path.join(dir, `recall-trace-${day}.jsonl`);
    const safeLine = redact(JSON.stringify(record));
    fs.appendFileSync(file, `${safeLine}\n`, { encoding: 'utf8', mode: 0o600 });
    return file;
  } catch {
    return null;
  }
}

function readRecallTraceByTurn(turnNum, logDir) {
  if (!Number.isInteger(turnNum) || turnNum < 1 || !fs.existsSync(logDir)) return [];
  const files = fs.readdirSync(logDir)
    .filter((n) => /^recall-trace-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n))
    .sort()
    .reverse();
  const hits = [];
  for (const name of files) {
    try {
      const lines = fs.readFileSync(path.join(logDir, name), 'utf8').split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        try {
          const rec = JSON.parse(line);
          if (Number(rec?.turn) === turnNum) hits.push(rec);
        } catch {}
      }
      if (hits.length) break;
    } catch {}
  }
  return hits;
}

/**
 * Read-only originals provenance lookup (`ctx_source`):
 * - `turn:<sessionId>:<seq>` -> archived raw message from `sessions/<id>.folded.jsonl` or `sessions/<id>.json`
 * - `card:<reviewId>` -> archived confirmed review card from `pending/confirmed/<reviewId>.json`
 * - `trace:<turn>` -> machine-logged recall_trace + recall_usage records for that turn
 * - `file:<path>` -> read-only file slice gated strictly by `checkRead`
 */
export async function ctxSource({
  ref,
  offset = 0,
  limit = DEFAULT_SOURCE_LIMIT,
  sessionsDir = path.join(DIR, 'sessions'),
  confirmedDir = path.join(DIR, 'pending', 'confirmed'),
  logDir = path.join(DIR, 'logs'),
  checkRead = null,
} = {}) {
  const rawRef = String(ref ?? '').trim();
  if (!rawRef) return { ok: false, error: 'ctx_source needs a ref (turn:<session>:<seq>, card:<id>, trace:<turn>, or file:<path>).' };

  if (rawRef.startsWith('trace:')) {
    const turnNum = Number(rawRef.slice(6).trim());
    if (!Number.isInteger(turnNum) || turnNum < 1) return { ok: false, error: `Invalid trace ref "${rawRef}".` };
    const records = readRecallTraceByTurn(turnNum, logDir);
    if (!records.length) return { ok: false, error: `Recall trace not found for ${rawRef}.` };
    const sliced = sliceWithOffset(JSON.stringify(records, null, 2), offset, limit);
    return { ok: true, ref: rawRef, records, ...sliced };
  }

  if (rawRef.startsWith('turn:')) {
    const parts = rawRef.split(':');
    if (parts.length < 3) return { ok: false, error: `Invalid turn ref "${rawRef}".` };
    const seq = Number(parts.at(-1));
    const sessionId = parts.slice(1, -1).join(':');
    const rec = readTurnFromArchives(sessionId, seq, sessionsDir);
    if (!rec) return { ok: false, error: `Original turn not found for ${rawRef}.` };
    const body = typeof rec.content === 'string'
      ? rec.content
      : Array.isArray(rec.content)
        ? rec.content.map((p) => (p?.type === 'text' ? p.text : JSON.stringify(p))).join('\n')
        : JSON.stringify(rec);
    const sliced = sliceWithOffset(body, offset, limit);
    return { ok: true, ref: rawRef, role: rec.role || 'unknown', ...sliced };
  }

  if (rawRef.startsWith('card:')) {
    const cardId = rawRef.slice(5).replace(/[^a-zA-Z0-9_-]/g, '');
    if (!cardId) return { ok: false, error: `Invalid card ref "${rawRef}".` };
    const file = path.join(confirmedDir, `${cardId}.json`);
    if (!fs.existsSync(file)) return { ok: false, error: `Confirmed card not found for ${rawRef}.` };
    const raw = fs.readFileSync(file, 'utf8');
    const sliced = sliceWithOffset(raw, offset, limit);
    return { ok: true, ref: rawRef, ...sliced };
  }

  if (rawRef.startsWith('file:')) {
    const filePath = rawRef.slice(5).trim();
    if (typeof checkRead !== 'function') return { ok: false, error: 'file: refs require checkRead safety verification.' };
    const verdict = await checkRead(filePath);
    if (!verdict || verdict.allowed === false || verdict.level === 'block') {
      return { ok: false, error: verdict?.reason || `Read blocked for ${filePath}.` };
    }
    if (!fs.existsSync(filePath)) return { ok: false, error: `File not found: ${filePath}` };
    const raw = fs.readFileSync(filePath, 'utf8');
    const sliced = sliceWithOffset(raw, offset, limit);
    return { ok: true, ref: rawRef, ...sliced };
  }

  return { ok: false, error: `Unsupported ctx_source ref "${rawRef}".` };
}

/** Tool descriptor factory for registering read-only `ctx_source` alongside sidecar tools. */
export function createCtxSourceTool({ sessionsDir, confirmedDir, logDir, checkRead } = {}) {
  return {
    name: 'ctx_source',
    description: 'Fetch verbatim original text for a compacted turn (turn:<session>:<seq>), confirmed review card (card:<id>), recall trace (trace:<turn>), or permitted file (file:<path>). Read-only, <=4000 chars.',
    parameters: z.object({
      ref: z.string().min(3).max(300),
      offset: z.number().int().min(0).optional(),
    }),
    execute: async ({ ref, offset }) => {
      const res = await ctxSource({ ref, offset, sessionsDir, confirmedDir, logDir, checkRead });
      if (!res.ok) throw new Error(res.error);
      return res.text;
    },
  };
}
