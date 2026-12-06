// Keyword Memory Routines: deterministic subject detection and compact triangle assembly.
// Canonical facts, skills and jobs stay in their existing stores; this module reads/writes the reversible
// knowledge-index.json overlay that ties them to subject keywords. Ordinary memory selection is always the
// canonical store selection first; keyword cards are appended after it and deduplicated.
import fs from 'node:fs';
import path from 'node:path';
import { DIR, readJson, selectFacts } from './store.mjs';
import { removeIndexEntry, upsertIndexEntry, writeIndexOverlay } from './memunify.mjs';
import { detectSubjectsUnicode, normalizeTriggerText } from './ctxtrigger.mjs';
import { estTokens } from './ctxlayers.mjs';

export const KNOWLEDGE_FILE = path.join(DIR, 'knowledge-index.json');
export const ACTIVE_WINDOW_MS = 30 * 60_000;
export const ACTIVE_TURNS = 2;
export const KEYWORD_CARD_CAP = 12;
export const SPLIT_HINT_TOKENS = 2500;

export function normalizeKeywordText(text) {
  return normalizeTriggerText(text);
}

const escapeRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// The assistant's own current names are address/wake words, not memory subjects. Strip them wherever they occur
// before keyword detection; relevance scoring still uses the original user text, exactly as base memory selection does.
export function stripAssistantNames(text, names = ['jarvis']) {
  let out = String(text ?? '');
  for (const name of [...new Set((names ?? []).filter(Boolean).map((n) => String(n).trim()).filter(Boolean))]) {
    out = out.replace(new RegExp(`\\b${escapeRe(name)}\\b`, 'giu'), '');
  }
  return out.replace(/\s+/g, ' ').trim();
}
export const stripLeadingWakeWord = (text) => stripAssistantNames(text, ['jarvis']);
const padded = (s) => ` ${normalizeKeywordText(s)} `;
export function detectKeywords(text, registry = {}, { voice = false, assistantNames = ['jarvis'] } = {}) {
  return detectSubjectsUnicode(text, registry, { assistantNames });
}

const emptyState = () => ({ turnCount: 0, subjects: {} });
export function activateSubjects(detected, now = Date.now(), state = null) {
  if (Array.isArray(detected) && state == null) {
    const s = emptyState();
    for (const key of detected) s.subjects[key] = { at: now, turns: 0 };
    return s;
  }
  const s = state ? JSON.parse(JSON.stringify(state)) : emptyState();
  for (const key of detected ?? []) s.subjects[key] = { at: now, turns: 0 };
  return s;
}
export function noteUserTurn(state = emptyState(), now = Date.now()) {
  const s = JSON.parse(JSON.stringify(state ?? emptyState()));
  s.turnCount = (s.turnCount ?? 0) + 1;
  for (const v of Object.values(s.subjects ?? {})) v.turns = (v.turns ?? 0) + 1;
  return s;
}
export function activeSubjects(state, now = Date.now()) {
  if (Array.isArray(state)) return activeSubjects(activateSubjects(state, now), now);
  const s = state ?? emptyState();
  return Object.entries(s.subjects ?? {})
    .filter(([, v]) => now - (v.at ?? 0) <= ACTIVE_WINDOW_MS && (v.turns ?? 0) < ACTIVE_TURNS)
    .map(([k]) => k)
    .sort();
}

export function validateEntry(kind, entry = {}) {
  const missing = [];
  const keywords = Array.isArray(entry.keywords) ? entry.keywords.map((k) => normalizeKeywordText(k)).filter(Boolean) : [];
  if (!keywords.length) missing.push('keyword');
  if (!String(entry.context ?? '').trim()) missing.push('context');
  if (kind === 'fact' || kind === 'memory') {
    if (!/^(history|goal|idea|preference|rule)$/.test(String(entry.memoryType ?? ''))) missing.push('memoryType');
  } else if (kind === 'skill') {
    if (!Array.isArray(entry.paths) || !entry.paths.length) missing.push('paths');
    if (!String(entry.project ?? '').trim()) missing.push('project');
    if (!String(entry.howToSummary ?? '').trim()) missing.push('howToSummary');
  } else if (kind === 'job' || kind === 'routine' || kind === 'rule') {
    for (const k of ['why', 'when', 'frequency', 'service', 'access']) if (!String(entry[k] ?? '').trim()) missing.push(k);
    if (!Array.isArray(entry.accounts) || !entry.accounts.length) missing.push('accounts');
  } else missing.push('known kind');
  if (missing.length) throw new Error(`Knowledge entry needs ${[...new Set(missing)].join(', ')}.`);
  return { ok: true, keywords };
}

export function emptyKnowledgeIndex() { return { version: 1, subjects: {}, entries: {} }; }
export function loadKnowledgeIndex(file = KNOWLEDGE_FILE) {
  const j = readJson(file);
  return j?.version === 1 && j.subjects && j.entries ? j : emptyKnowledgeIndex();
}
export async function saveKnowledgeIndex(index, file = KNOWLEDGE_FILE) {
  writeIndexOverlay({ ...emptyKnowledgeIndex(), ...index, version: 1 }, file);
}
export async function upsertKnowledgeEntry(kind, entry, file = KNOWLEDGE_FILE) {
  validateEntry(kind, entry);
  const id = String(entry.id ?? `${kind}:${Date.now()}`);
  const keywords = entry.keywords.map(normalizeKeywordText).filter(Boolean);
  return upsertIndexEntry(kind, { ...entry, id, keywords }, file);
}
export async function removeKnowledgeEntry(kind, id, file = KNOWLEDGE_FILE) {
  removeIndexEntry(kind, id, file);
}

const entryHit = (entry, active) => (entry.keywords ?? []).some((k) => active.includes(k));
const clip = (x, n = 110) => {
  const t = String(x ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

export function assembleKnowledge({ text = '', registry = {}, entries = {}, facts = [], skills = [], jobs = [], now = Date.now(), state = null, assistantNames = ['jarvis'], baseFacts = null, uncapped = false, splitHintTokens = SPLIT_HINT_TOKENS } = {}) {
  const cleanText = stripAssistantNames(text, assistantNames);
  let nextState = noteUserTurn(state ?? emptyState(), now);
  const detected = detectKeywords(text, registry, { assistantNames });
  if (detected.length) nextState = activateSubjects(detected, now, nextState);
  const active = activeSubjects(nextState, now);
  for (const key of Object.keys(nextState.subjects ?? {})) if (!active.includes(key)) delete nextState.subjects[key];
  const allEntries = Object.values(entries ?? {});
  const tagged = allEntries.filter((e) => entryHit(e, active));
  const lines = [];

  // Base layer first: exactly the canonical relevance/recent selection over the same fact set. Keyword content is
  // appended after this layer and never replaces or reorders it.
  const selectedBase = baseFacts ?? selectFacts(facts, text, 40);
  const baseIds = selectedBase.map((f) => f.id);
  const baseIdSet = new Set(baseIds);
  if (selectedBase.length) {
    lines.push(
      `Memory fallback (${active.length ? 'base relevance/recent selection' : 'no active keyword; legacy relevance/recent selection'}):`,
      ...selectedBase.map((f) => `- ${f.id}: ${f.confidence === 'disputed' ? '[DISPUTED] ' : ''}${String(f.text ?? '')}`),
    );
  }

  const baseLineCount = lines.length;
  const extraFactIds = [];
  let splitHint = null;
  if (active.length) {
    const triangle = [];
    const current = new Set(detected);
    const rank = (e) => [
      (e.keywords ?? []).some((k) => current.has(k)) ? 1 : 0,
      Math.max(0, ...(e.keywords ?? []).map((k) => nextState.subjects?.[k]?.at ?? 0)),
    ];
    const rankedTagged = tagged.slice().sort((a, b) => {
      const ar = rank(a), br = rank(b);
      return br[0] - ar[0] || br[1] - ar[1];
    });
    const factById = new Map(facts.map((f) => [f.id, f]));
    const memoryCards = [];
    for (const e of rankedTagged.filter((x) => x.kind === 'fact' || x.kind === 'memory')) {
      const f = factById.get(e.id);
      if (!f || baseIdSet.has(f.id)) continue;
      const context = clip(e.context, 45), textLine = clip(f.text, 70);
      const dispPrefix = f.confidence === 'disputed' ? '[DISPUTED] ' : '';
      memoryCards.push({ kind: e.kind, id: f.id, row: clip(`- ${f.id}: ${dispPrefix}${textLine}${context && context !== textLine ? ` — ${context}` : ''}`, 112) });
    }
    const skillCards = rankedTagged.filter((x) => x.kind === 'skill').map((e) => {
      const s = skills.find((x) => x.slug === e.id || x.slug === e.slug || x.name === e.name) ?? {};
      return { kind: e.kind, id: e.id, row: clip(`- ${e.id}: ${clip(e.project ?? s.name ?? '', 45)}; paths: ${(e.paths ?? []).map((p) => clip(p, 60)).join(' | ')}; why/how: ${clip(e.howToSummary ?? e.context ?? s.description ?? '', 100)}`, 100) };
    });
    const routineCards = rankedTagged.filter((x) => ['job', 'routine', 'rule'].includes(x.kind)).map((e) => {
      const j = jobs.find((x) => x.id === e.id) ?? {};
      return { kind: e.kind, id: e.id, row: clip(`- ${e.id}: why: ${clip(e.why, 80)}; when: ${clip(e.when, 45)}; frequency: ${clip(e.frequency, 35)}; service: ${clip(e.service, 60)}; accounts: ${clip((e.accounts ?? []).join(', '), 60)}; access: ${clip(e.access, 80)}${j.title ? `; current: ${clip(j.title, 60)}` : ''}`, 100) };
    });

    let chosenMemory = memoryCards;
    let chosenSkills = skillCards;
    let chosenRoutines = routineCards;
    if (!uncapped) {
      const counts = { memory: memoryCards.length, skill: skillCards.length, routine: routineCards.length };
      const kinds = ['memory', 'skill', 'routine'].filter((k) => counts[k] > 0);
      const budget = Object.fromEntries(kinds.map((k) => [k, 0]));
      let remaining = Math.min(KEYWORD_CARD_CAP, kinds.reduce((n, k) => n + counts[k], 0));
      for (const k of kinds) if (remaining > 0) { budget[k]++; remaining--; }
      let moved = true;
      while (remaining > 0 && moved) {
        moved = false;
        for (const k of kinds) {
          if (remaining > 0 && budget[k] < counts[k]) { budget[k]++; remaining--; moved = true; }
        }
      }
      chosenMemory = memoryCards.slice(0, budget.memory ?? 0);
      chosenSkills = skillCards.slice(0, budget.skill ?? 0);
      chosenRoutines = routineCards.slice(0, budget.routine ?? 0);
    }

    const memoryRows = chosenMemory.map((x) => x.row);
    const skillRows = chosenSkills.map((x) => x.row);
    const routineRows = chosenRoutines.map((x) => x.row);
    extraFactIds.push(...chosenMemory.map((x) => x.id));
    if (memoryRows.length) triangle.push('Memories (keyword-linked; full fact ids are above or in memory):', ...memoryRows);
    if (skillRows.length) triangle.push('Skill cards (full bodies stay lazy through use_skill):', ...skillRows);
    if (routineRows.length) triangle.push('Routines (why/when/service/accounts/access):', ...routineRows);
    if (triangle.length) {
      const triTokens = estTokens(triangle.join('\n'));
      if (uncapped && triTokens > splitHintTokens) {
        splitHint = `Broad keyword(s) (${active.join(', ')}) loaded ${chosenMemory.length + chosenSkills.length + chosenRoutines.length} compact cards (~${triTokens} tokens). Consider splitting into narrower keywords.`;
      }
      lines.push(`Active keyword triangle (${active.join(', ')}):`, ...triangle);
    }
  }

  const baseText = lines.slice(0, baseLineCount).join('\n');
  const appendedText = lines.slice(baseLineCount).join('\n');

  // Compact catalogs keep every skill/job/keyword reachable without one verbose line per entry. Names/ids stay
  // visible so the model can choose them; use_skill/update_job then read the full object on demand.
  const pack = (items) => {
    const rows = [];
    let row = '';
    for (const item of items) {
      const next = row ? `${row}, ${item}` : item;
      if (next.length > 180) { rows.push(row); row = item; } else row = next;
    }
    if (row) rows.push(row);
    return rows;
  };
  const skillCatalog = skills.map((s) => s.slug);
  if (skillCatalog.length) lines.push('Skills catalog (use_skill reads the full steps):', ...pack(skillCatalog));
  const jobCatalog = jobs.map((j) => `${j.id} ${clip(j.title, 35)}${j.paused ? '[paused]' : ''}${j.repeat ? `[${j.repeat}]` : ''}`);
  if (jobCatalog.length) lines.push('Scheduled jobs catalog (update_job changes them):', ...pack(jobCatalog));
  const counts = {};
  for (const e of allEntries) for (const k of e.keywords ?? []) counts[k] = (counts[k] ?? 0) + 1;
  const catalog = Object.keys(registry ?? {}).sort((a, b) => a.localeCompare(b)).map((k) => `${k}:${counts[k] ?? 0}`);
  if (catalog.length) lines.push('Keyword catalog (say a keyword to load its triangle):', ...pack(catalog));

  const out = lines.join('\n');
  return {
    text: out,
    active,
    detected,
    state: nextState,
    chars: out.length,
    baseChars: baseText.length,
    appendedChars: appendedText.length,
    ids: tagged.map((e) => `${e.kind}:${e.id}`),
    baseFactIds: baseIds,
    factIds: [...baseIds, ...extraFactIds],
    cleanText,
    splitHint,
  };
}
