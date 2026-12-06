// P0 context-layer Core assembly. Pure and deterministic: it selects only facts the operator already confirmed.
// Identity, pinned rules and open commitment ids are never budget-trimmed.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeWordsText, unicodeWords } from './textnorm.mjs';

// Narrow identity phrases, not generic uses of "answer", "language", "tone", "formal", "nickname" or "never say".
// Legacy production facts often have no memoryType, so missing metadata qualifies only for explicit naming/addressing.
const PERSON_RE = /(?:\bcall\s+(?:him|her|them|me|the\s+user|the\s+operator)\b|\b(?:is|wants\s+to\s+be|be)\s+called\b|\baddress(?:ed)?\s+(?:him|her|them|me|as)\b|\b(?:my|his|her|their)\s+name\s+is\b|\b\w+\s+s\s+name\s+is\b|\b(?:my|user|operator)\s+nickname\b|\bnever\s+(?:call|say|address)\s+(?:me|him|her|them|the\s+user|the\s+operator)\b|\bnever\s+(?:sir|madam)\b)/iu;
const STYLE_RE = /(?:\bspeaks?\s+(?:english|bulgarian)\b|\b(?:answer|reply|respond|speak|write)\s+in\s+(?:the\s+)?(?:english|bulgarian|language)\b|\btone\s+(?:of\s+voice|to\s+use|in\s+answers?)\b|\bformal\s+(?:tone|language|address)\b|\breply\s+style\b|\bshort\s+plain\s+answers?\b|\banswers?\s+(?:briefly|concisely|shortly)\b|\bwithout\s+filler\b)/iu;
const IDENTITY_RE = new RegExp(`(?:${PERSON_RE.source}|${STYLE_RE.source})`, 'iu');
const EXPLICIT_IDENTITY_RE = new RegExp(`(?:${PERSON_RE.source})`, 'iu');

export function isIdentityFact(fact = {}) {
  if (fact.identity === false) return false;
  if (fact.identity === true) return true;
  const type = String(fact.memoryType ?? (fact.rule === true ? 'rule' : '')).toLowerCase();
  if (type && !['preference', 'rule'].includes(type)) return false;
  const folded = normalizeWordsText(fact.text ?? '');
  const raw = String(fact.text ?? '').toLowerCase();
  if (type) return IDENTITY_RE.test(folded) || IDENTITY_RE.test(raw);
  return EXPLICIT_IDENTITY_RE.test(folded) || EXPLICIT_IDENTITY_RE.test(raw);
}

export function markIdentityFacts(facts = []) {
  // Tri-state: true/false are explicit or classified positives/operator exclusions; absence means "not determined",
  // so improved future metadata can reclassify legacy facts instead of being frozen by an accidental false.
  return facts.map((f) => {
    if (f?.identity === false || f?.identity === true) return { ...f };
    return isIdentityFact(f) ? { ...f, identity: true } : { ...f };
  });
}

export function estTokens(text = '') {
  const s = String(text);
  const cyr = (s.match(/[\u0400-\u04ff]/g) ?? []).length;
  return Math.ceil((s.length - cyr) / 3.6 + cyr / 2.4);
}

const cleanRow = (text) => String(text ?? '').replace(/\s+/g, ' ').trim();
const clip = (text, n) => {
  const t = cleanRow(text);
  return t.length > n ? `${t.slice(0, Math.max(0, n - 1))}…` : t;
};

/** Core layer: identity first, every rule verbatim, then every open commitment id. The budget may compress
 *  commitment rows (60 then 32 chars) but may never omit identity, a rule, or a commitment id. Callers may pass
 *  the existing fully rendered commitment rows so P0 does not lose due dates, repeat labels or reminder detail. */
export function assembleCore({ facts = [], commitments = [], commitmentRows = null, budgetTokens = 2400, now = Date.now() } = {}) {
  const activeFacts = (facts ?? []).filter((f) => !(f?.expiresAt != null && Number(f.expiresAt) <= now) && f?.confidence !== 'replaced');
  const marked = markIdentityFacts(activeFacts);
  const identity = marked.filter((f) => f.identity === true);
  const identityIdSet = new Set(identity.map((f) => f.id));
  const rules = marked.filter((f) => f.rule === true);
  const ruleRows = rules.filter((f) => !identityIdSet.has(f.id));
  const open = (commitments ?? []).filter((c) => !c.status || c.status === 'open');
  let rowChars = Infinity;

  const generatedRows = () => {
    const ordered = open.slice().sort((a, b) => ((a.due ?? Infinity) - (b.due ?? Infinity)) || ((a.createdAt ?? 0) - (b.createdAt ?? 0)));
    return ordered.map((c) => {
      const overdue = c.due != null && c.due < now ? ' OVERDUE' : '';
      return `- ${c.id}:${overdue ? `${overdue}:` : ''} ${cleanRow(c.text)}${c.repeat ? ` [repeats ${c.repeat}]` : ''}`;
    });
  };
  const rows = Array.isArray(commitmentRows) && commitmentRows.length ? commitmentRows.map(cleanRow) : generatedRows();

  const render = () => {
    const lines = [];
    if (identity.length) {
      lines.push('Core identity (always current; never trimmed):');
      for (const f of identity) lines.push(`- ${f.id}: ${f.confidence === 'disputed' ? '[DISPUTED] ' : ''}${cleanRow(f.text)}`);
    }
    if (ruleRows.length) {
      lines.push('Standing rules (always current; verbatim):');
      for (const f of ruleRows) lines.push(`- ${f.id}: ${f.confidence === 'disputed' ? '[DISPUTED] ' : ''}${cleanRow(f.text)}`);
    }
    if (open.length) {
      lines.push('Open commitments (ids always present):');
      for (const row of rows) lines.push(clip(row, rowChars));
    }
    return lines.join('\n');
  };

  let text = render();
  if (estTokens(text) > budgetTokens) { rowChars = 60; text = render(); }
  if (estTokens(text) > budgetTokens) { rowChars = 32; text = render(); }
  return {
    text,
    identityIds: identity.map((f) => f.id),
    ruleIds: rules.map((f) => f.id),
    commitmentIds: open.map((c) => c.id),
    chars: text.length,
    tokens: estTokens(text),
    over: estTokens(text) > budgetTokens,
  };
}

/** L1 Working layer (S04 + S12): operational open items, promises, active lanes, and stale codemap warnings. */
export function assembleWorking({ workingItems = [], activeLanes = [], pendingCount = 0, codemapPointer = null, budgetTokens = 800 } = {}) {
  const open = (workingItems ?? []).filter((w) => !w.status || w.status === 'open');
  const lanes = (activeLanes ?? []).filter((l) => l && (!l.state || ['working', 'running', 'waiting', 'stop_failed'].includes(String(l.state))));
  const staleCodemap = codemapPointer && codemapPointer.stale === true ? codemapPointer : null;
  if (!open.length && !lanes.length && !pendingCount && !staleCodemap) {
    return { text: '', workingIds: [], laneIds: [], chars: 0, tokens: 0, over: false };
  }
  let rowChars = Infinity;
  const render = () => {
    const lines = ['Working set (open work & promises; survives restart & fold):'];
    for (const w of open) {
      const refTag = w.ref ? ` [ref:${w.ref}]` : '';
      lines.push(clip(`- ${w.id} (${w.kind || 'open'}): ${cleanRow(w.text)}${refTag}`, rowChars));
    }
    if (lanes.length) {
      lines.push('Active lanes:');
      for (const l of lanes) {
        lines.push(clip(`- ${l.id}: ${cleanRow(l.name || l.title || l.id)} [${l.state || 'working'}]`, rowChars));
      }
    }
    if (staleCodemap) {
      lines.push(clip(`- codemap (${staleCodemap.id || 'jarvis'}): ${staleCodemap.label || 'STALE'} — refresh before relying on line numbers.`, rowChars));
    }
    if (pendingCount > 0) {
      lines.push(`Pending review queue items: ${pendingCount}`);
    }
    return lines.join('\n');
  };
  let text = render();
  if (estTokens(text) > budgetTokens) { rowChars = 100; text = render(); }
  if (estTokens(text) > budgetTokens) { rowChars = 64; text = render(); }
  return {
    text,
    workingIds: open.map((w) => w.id),
    laneIds: lanes.map((l) => l.id),
    chars: text.length,
    tokens: estTokens(text),
    over: estTokens(text) > budgetTokens,
  };
}

/**
 * S11 (P6 + CANON #4): Read-only L3 Deep Recall.
 * Reads from canon (knowledge-index.json cold/expired/replaced/canon entries), optional Second Brain index files
 * (_context/index.md, projects/index.md), and optional opt-in read-only external MCP (hindsight-memory).
 * Bounded by timeoutMs (<=600 ms) and budgetTokens (<=300 tokens). External hits are always tagged confidence:'unverified'.
 */
export async function assembleDeepRecall({
  query = '',
  canonIndex = null,
  secondBrainDir = null,
  config = { secondBrain: false, mcp: [] },
  queryMcpReadOnly = null,
  timeoutMs = 600,
  budgetTokens = 300,
} = {}) {
  const qWords = new Set([...unicodeWords(String(query ?? ''))].filter((w) => w.length >= 3));
  if (!qWords.size) return { text: '', hits: [], chars: 0, tokens: 0 };

  const scoreText = (t) => {
    const w = unicodeWords(String(t ?? ''));
    let hits = 0;
    for (const tok of qWords) if (w.has(tok)) hits++;
    return hits;
  };

  const hits = [];

  // 1. Canon cold/expired/replaced/canon entries (read-only from knowledge-index.json).
  for (const entry of Object.values(canonIndex?.entries ?? {})) {
    if (!entry) continue;
    const body = `${entry.text ?? ''} ${entry.context ?? ''} ${(entry.keywords ?? []).join(' ')}`;
    const sc = scoreText(body);
    if (sc > 0 && (entry.kind === 'canon' || entry.expiresAt != null || entry.confidence === 'replaced')) {
      hits.push({
        source: entry.source || `canon:${entry.kind}`,
        confidence: entry.confidence || 'verified',
        score: sc + (entry.kind === 'canon' ? 0.5 : 0),
        text: cleanRow(entry.text || entry.context || ''),
      });
    }
  }

  // 2. Optional Second Brain index files (_context/index.md, projects/index.md) — read-only.
  if (config?.secondBrain && secondBrainDir) {
    for (const rel of [path.join('_context', 'index.md'), path.join('projects', 'index.md')]) {
      const full = path.join(secondBrainDir, rel);
      try {
        if (!fs.existsSync(full)) continue;
        const lines = fs.readFileSync(full, 'utf8').split(/\r?\n/);
        for (const line of lines) {
          const clean = cleanRow(line);
          if (!clean || clean.startsWith('#')) continue;
          const sc = scoreText(clean);
          if (sc > 0) hits.push({ source: `secondbrain:${rel}`, confidence: 'inferred', score: sc, text: clean });
        }
      } catch {}
    }
  }

  // 3. Optional opt-in read-only MCP recall (e.g., hindsight-memory) under strict timeoutMs cap.
  const mcpList = Array.isArray(config?.mcp) ? config.mcp : [];
  if (mcpList.length && typeof queryMcpReadOnly === 'function') {
    const fetchExternal = Promise.all(
      mcpList.map((server) => Promise.resolve()
        .then(() => queryMcpReadOnly(server, query))
        .then((rows) => (Array.isArray(rows) ? rows : []).map((r) => ({
          source: String(r?.source || `mcp:${server}`),
          confidence: 'unverified', // D1/P6 invariant: external deep recall is NEVER auto-trusted as verified
          score: Math.max(1, scoreText(r?.text ?? '')),
          text: cleanRow(r?.text ?? ''),
        })))
        .catch(() => [])),
    ).then((nested) => nested.flat());

    let timerId = null;
    const extRows = await Promise.race([
      fetchExternal.finally(() => { if (timerId) clearTimeout(timerId); }),
      new Promise((resolve) => {
        timerId = setTimeout(() => resolve([]), timeoutMs);
      }),
    ]);
    for (const row of extRows) if (row.text) hits.push(row);
  }

  hits.sort((a, b) => b.score - a.score);
  const kept = [];
  const lines = ['Deep recall (read-only; external entries unverified):'];
  for (const h of hits) {
    const row = `- [${h.confidence} · ${h.source}] ${clip(h.text, 140)}`;
    const candidateText = [...lines, row].join('\n');
    if (estTokens(candidateText) > budgetTokens) break;
    lines.push(row);
    kept.push(h);
  }
  if (!kept.length) return { text: '', hits: [], chars: 0, tokens: 0 };
  const text = lines.join('\n');
  return { text, hits: kept, chars: text.length, tokens: estTokens(text) };
}

const defaultSectionSig = (s) => createHash('sha256').update(String(s ?? '')).digest('hex').slice(0, 8);
export const CORE_REFRESH_TURNS = 6;
/** SK3 (rule f5af9aa): Unconditional skill-check bootstrap injected at session start and after every fold/compaction. */
export const SKILL_BOOTSTRAP_BLOCK = 'Skill check (LAW — unconditional): Before every reply, check the skills catalog; if a trigger fits, call use_skill for it first.';

/**
 * S08 (B8) + C2: Per-section memory delta composer.
 * Each section ({ key, label, text, sigInput? }) is hashed independently so unchanged sections are never resent,
 * unless listed in `forceKeys` (e.g. Core memory resent when a high-stakes intent fires or every CORE_REFRESH_TURNS turns).
 */
export function composeMemorySections(sections = [], carriedSigs = null, sigFn = defaultSectionSig, { forceKeys = [] } = {}) {
  const prev = carriedSigs && typeof carriedSigs === 'object' ? carriedSigs : {};
  const hashFn = typeof sigFn === 'function' ? sigFn : defaultSectionSig;
  const forceSet = new Set(Array.isArray(forceKeys) ? forceKeys : []);
  const nextSigs = {};
  const sentSigs = {};
  const reliesSigs = {};
  const changedKeys = [];
  const parts = [];

  for (const sec of Array.isArray(sections) ? sections : []) {
    if (!sec || !sec.key) continue;
    const text = String(sec.text ?? '').trim();
    if (!text) continue;
    const basis = sec.sigInput != null ? String(sec.sigInput) : text;
    const secSig = hashFn(basis);
    nextSigs[sec.key] = secSig;
    if (prev[sec.key] === secSig && !forceSet.has(sec.key)) {
      reliesSigs[sec.key] = secSig;
      continue;
    }
    sentSigs[sec.key] = secSig;
    changedKeys.push(sec.key);
    parts.push(`\nMemory #${sec.key}:${secSig} (${sec.label || sec.key}; only sent again when it changes):\n${text}`);
  }

  const block = parts.join('');
  const sig = hashFn(JSON.stringify(nextSigs));
  return { block, changedKeys, nextSigs, sentSigs, reliesSigs, sig };
}
