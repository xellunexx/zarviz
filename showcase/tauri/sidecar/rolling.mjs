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
 * Read-only originals provenance lookup (`ctx_source`):
 * - `turn:<sessionId>:<seq>` -> archived raw message from `sessions/<id>.folded.jsonl` or `sessions/<id>.json`
 * - `card:<reviewId>` -> archived confirmed review card from `pending/confirmed/<reviewId>.json`
 * - `file:<path>` -> read-only file slice gated strictly by `checkRead`
 */
export async function ctxSource({
  ref,
  offset = 0,
  limit = DEFAULT_SOURCE_LIMIT,
  sessionsDir = path.join(DIR, 'sessions'),
  confirmedDir = path.join(DIR, 'pending', 'confirmed'),
  checkRead = null,
} = {}) {
  const rawRef = String(ref ?? '').trim();
  if (!rawRef) return { ok: false, error: 'ctx_source needs a ref (turn:<session>:<seq>, card:<id>, or file:<path>).' };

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
export function createCtxSourceTool({ sessionsDir, confirmedDir, checkRead } = {}) {
  return {
    name: 'ctx_source',
    description: 'Fetch verbatim original text for a compacted turn (turn:<session>:<seq>), confirmed review card (card:<id>), or permitted file (file:<path>). Read-only, <=4000 chars per call.',
    parameters: z.object({
      ref: z.string().min(3).max(300),
      offset: z.number().int().min(0).optional(),
    }),
    execute: async ({ ref, offset }) => {
      const res = await ctxSource({ ref, offset, sessionsDir, confirmedDir, checkRead });
      if (!res.ok) throw new Error(res.error);
      return res.text;
    },
  };
}
