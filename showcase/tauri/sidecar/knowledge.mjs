// Keyword Memory Routines: deterministic subject detection and compact triangle assembly.
// Canonical facts, skills and jobs stay in their existing stores; this module reads/writes the reversible
// knowledge-index.json overlay that ties them to subject keywords. Ordinary memory selection is always the
// canonical store selection first; keyword cards are appended after it and deduplicated.
import fs from 'node:fs';
import path from 'node:path';
import { DIR, readJson, selectFacts } from './store.mjs';
import { removeIndexEntry, upsertIndexEntry, writeIndexOverlay } from './memunify.mjs';
import { DEFAULT_INTENTS, detectIntents, detectSubjectsUnicode, normalizeTriggerText, unicodeTokens } from './ctxtrigger.mjs';
import { estTokens } from './ctxlayers.mjs';
import { SKILL_TRIGGER_RE, matchSkillTriggers } from './skills.mjs';

export const KNOWLEDGE_FILE = path.join(DIR, 'knowledge-index.json');
export const ACTIVE_WINDOW_MS = 30 * 60_000;
export const ACTIVE_TURNS = 2;
export const KEYWORD_CARD_CAP = 12;
export const SPLIT_HINT_TOKENS = 2500;
// F5 measured cap: 5 delegation skills = 9,979 B / 2,772 tokens; 3,200 fits all 5 cleanly with header headroom,
// while any overflow routes deterministically to requiredSkillSlugs (pre-action use_skill LAW gate).
export const INTENT_SKILL_BUDGET_TOKENS = 3_200;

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

const emptyState = () => ({ turnCount: 0, subjects: {}, intents: {} });
export function activateSubjects(detected, now = Date.now(), state = null) {
  if (Array.isArray(detected) && state == null) {
    const s = emptyState();
    for (const key of detected) s.subjects[key] = { at: now, turns: 0 };
    return s;
  }
  const s = state ? JSON.parse(JSON.stringify(state)) : emptyState();
  s.subjects ??= {};
  s.intents ??= {};
  for (const key of detected ?? []) s.subjects[key] = { at: now, turns: 0 };
  return s;
}
export function noteUserTurn(state = emptyState(), now = Date.now()) {
  const s = JSON.parse(JSON.stringify(state ?? emptyState()));
  s.subjects ??= {};
  s.intents ??= {};
  s.turnCount = (s.turnCount ?? 0) + 1;
  for (const v of Object.values(s.subjects)) v.turns = (v.turns ?? 0) + 1;
  for (const v of Object.values(s.intents)) v.turns = (v.turns ?? 0) + 1;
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
function activeIntentsFromState(state, now = Date.now()) {
  const s = state ?? emptyState();
  return Object.entries(s.intents ?? {})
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

export function assembleKnowledge({ text = '', registry = {}, entries = {}, facts = [], skills = [], jobs = [], now = Date.now(), state = null, assistantNames = ['jarvis'], baseFacts = null, uncapped = false, splitHintTokens = SPLIT_HINT_TOKENS, intents = null, readSkill = null, intentSkillBudgetTokens = INTENT_SKILL_BUDGET_TOKENS } = {}) {
  const cleanText = stripAssistantNames(text, assistantNames);
  let nextState = noteUserTurn(state ?? emptyState(), now);
  const priorActive = activeSubjects(nextState, now);
  const priorIntents = activeIntentsFromState(nextState, now);
  const effectiveIntents = intents === false ? {} : (intents && typeof intents === 'object' ? intents : DEFAULT_INTENTS);

  const intentRes = detectIntents(text, {
    subjects: registry,
    intents: effectiveIntents,
    activeIntents: priorIntents,
    assistantNames,
  });
  const activeIntents = intentRes.activeIntents;
  const targetEntities = intentRes.targetEntities;
  const detectedHits = intentRes.detectedHits;
  // Use direct registry matches, plus intent-resolved subjects when an intent fires so speech aliases always activate.
  const directDetected = detectKeywords(text, registry, { assistantNames });
  const detected = activeIntents.length
    ? [...new Set([...directDetected, ...intentRes.detectedSubjects])]
    : directDetected;

  // Update state.intents
  nextState.intents ??= {};
  for (const [ik, iv] of Object.entries(nextState.intents)) {
    if (now - (iv.at ?? 0) > ACTIVE_WINDOW_MS || (iv.turns ?? 0) >= ACTIVE_TURNS) delete nextState.intents[ik];
  }
  for (const intentName of activeIntents) {
    nextState.intents[intentName] = { at: now, turns: 0, entities: targetEntities };
  }

  // AC1 + AC2: Topic-scoped ACTIVE_TURNS carryover — clear stale subjects on disjoint topic switch;
  // preserve carryover when subjects overlap, when an intent continues, or on short follow-ups (<= 10 tokens).
  if (intentRes.continuedIntents.length) {
    // Continuation entity swap (e.g. T2 "make it for Jimmy"): drop old entity subjects from the continued intent.
    for (const intentName of intentRes.continuedIntents) {
      const rule = intentRes.matchedRules[intentName];
      for (const ent of rule?.continuationEntities ?? []) {
        if (!targetEntities.includes(ent)) delete nextState.subjects[ent];
      }
    }
    if (detected.length) nextState = activateSubjects(detected, now, nextState);
  } else if (detected.length) {
    const overlapsPrior = priorActive.some((k) => detected.includes(k));
    if (!overlapsPrior) nextState.subjects = {};
    nextState = activateSubjects(detected, now, nextState);
  } else if (activeIntents.length) {
    // Intent fired via phrase without registry subject hit: clear disjoint prior subjects
    nextState.subjects = {};
  } else {
    const tokenCount = unicodeTokens(cleanText).length;
    if (tokenCount > 10) nextState.subjects = {};
  }
  const active = activeSubjects(nextState, now);
  for (const key of Object.keys(nextState.subjects ?? {})) if (!active.includes(key)) delete nextState.subjects[key];
  const carriedKeywords = active.filter((k) => !detected.includes(k));

  // Intent-attached canon, skills, and tagged facts (ranked ahead of ordinary keyword hits)
  const intentCanonIds = new Set();
  const intentSkillSlugs = [];
  const intentFactTags = new Set();
  for (const intentName of activeIntents) {
    const rule = intentRes.matchedRules[intentName];
    if (!rule) continue;
    for (const cid of rule.attachCanon ?? []) intentCanonIds.add(String(cid));
    for (const slug of rule.attachSkills ?? []) if (!intentSkillSlugs.includes(slug)) intentSkillSlugs.push(slug);
    for (const tag of rule.attachFactTags ?? []) intentFactTags.add(normalizeTriggerText(tag));
    for (const ent of targetEntities) {
      for (const tag of rule.entityFactTags?.[ent] ?? []) intentFactTags.add(normalizeTriggerText(tag));
    }
  }
  const intentSkillSet = new Set(intentSkillSlugs);

  // SK4: Match explicit skill triggers ("Use when/for/before/after") on the user's turn.
  // Intent-attached skills (e.g. delegation_prompt's 5 skills) always rank first; trigger-matched skills append after them.
  const triggerMatches = activeIntents.includes('delegation_prompt')
    ? []
    : matchSkillTriggers(text, skills, { assistantNames });
  const triggerMatchBySlug = new Map(triggerMatches.map((m) => [m.slug, m]));
  const orderedInlineSkillSlugs = [...intentSkillSlugs];
  for (const m of triggerMatches) {
    if (!orderedInlineSkillSlugs.includes(m.slug)) orderedInlineSkillSlugs.push(m.slug);
  }

  const allEntries = Object.values(entries ?? {});
  const isIntentAttached = (e) => {
    if (!e || !activeIntents.length) return false;
    if (e.kind === 'canon') {
      if (intentCanonIds.has(e.id)) return true;
      if (Array.isArray(e.intents) && e.intents.some((i) => activeIntents.includes(i))) return true;
    }
    if (e.kind === 'skill' && intentSkillSet.has(e.id)) return true;
    if ((e.kind === 'fact' || e.kind === 'memory' || e.kind === 'job' || e.kind === 'routine') && intentFactTags.size) {
      const kws = [...(e.keywords ?? []), ...(e.tags ?? [])].map(normalizeTriggerText);
      if (kws.some((k) => intentFactTags.has(k))) return true;
    }
    return false;
  };
  const taggedMap = new Map();
  for (const e of allEntries) {
    if (!e) continue;
    const hitByIntent = isIntentAttached(e);
    const hitByKw = entryHit(e, active);
    if (hitByIntent || hitByKw) {
      taggedMap.set(`${e.kind}:${e.id}`, { entry: e, byIntent: hitByIntent });
    }
  }
  // Also attach any intent-required skill present in `skills` array even if absent from `entries`
  for (const slug of intentSkillSlugs) {
    const key = `skill:${slug}`;
    if (!taggedMap.has(key)) {
      const s = skills.find((x) => x.slug === slug);
      if (s) {
        taggedMap.set(key, {
          entry: { kind: 'skill', id: slug, name: s.name || slug, keywords: [slug], paths: s.path ? [s.path] : [slug], project: 'Jarvis skills', howToSummary: s.description || '' },
          byIntent: true,
        });
      }
    }
  }
  const tagged = [...taggedMap.values()].map((x) => x.entry);
  const lines = [];

  // Base layer first: exactly the canonical relevance/recent selection over the same fact set. Keyword content is
  // appended after this layer and never replaces or reorders it.
  const selectedBase = baseFacts ?? selectFacts(facts, text, 40);
  const baseIds = selectedBase.map((f) => f.id);
  const baseIdSet = new Set(baseIds);
  if (selectedBase.length) {
    lines.push(
      `Memory fallback (${active.length || activeIntents.length ? 'base relevance/recent selection' : 'no active keyword; legacy relevance/recent selection'}):`,
      ...selectedBase.map((f) => `- ${f.id}: ${f.confidence === 'disputed' ? '[DISPUTED] ' : ''}${String(f.text ?? '')}`),
    );
  }

  const baseLineCount = lines.length;
  const extraFactIds = [];
  const inlinedSkillSlugs = [];
  const requiredSkillSlugs = [];
  const canonIds = [];
  const triangleTrace = [];
  let splitHint = null;
  if (active.length || activeIntents.length || orderedInlineSkillSlugs.length) {
    const triangle = [];
    const current = new Set(detected);
    const rank = (e) => [
      taggedMap.get(`${e.kind}:${e.id}`)?.byIntent ? 2 : ((e.keywords ?? []).some((k) => current.has(k)) ? 1 : 0),
      Math.max(0, ...(e.keywords ?? []).map((k) => nextState.subjects?.[k]?.at ?? 0)),
    ];
    const rankedTagged = tagged.slice().sort((a, b) => {
      const ar = rank(a), br = rank(b);
      return br[0] - ar[0] || br[1] - ar[1];
    });
    const factById = new Map(facts.map((f) => [f.id, f]));
    const canonEntries = rankedTagged.filter((x) => x.kind === 'canon');
    const memoryCards = [];
    for (const e of rankedTagged.filter((x) => x.kind === 'fact' || x.kind === 'memory')) {
      const f = factById.get(e.id);
      if (!f || baseIdSet.has(f.id)) continue;
      const context = clip(e.context, 45), textLine = clip(f.text, 70);
      const dispPrefix = f.confidence === 'disputed' ? '[DISPUTED] ' : '';
      memoryCards.push({ kind: e.kind, id: f.id, row: clip(`- ${f.id}: ${dispPrefix}${textLine}${context && context !== textLine ? ` — ${context}` : ''}`, 112) });
    }

    // AC5 (F5): Inline full bodies for intent-attached skills up to intentSkillBudgetTokens;
    // overflow skills and non-inlined matched skills go to requiredSkillSlugs (enforced by use_skill LAW gate).
    const inlinedSkillBlocks = [];
    const inlinedSet = new Set();
    let inlineTokensUsed = 0;
    const skillEntryMap = new Map(rankedTagged.filter((x) => x.kind === 'skill').map((e) => [e.id, e]));
    for (const slug of orderedInlineSkillSlugs) {
      const sMeta = skills.find((x) => x.slug === slug) ?? {};
      const loaded = typeof readSkill === 'function' ? readSkill(slug) : null;
      const body = String(loaded?.steps ?? sMeta.steps ?? '').trim();
      if (!body) {
        if (skillEntryMap.has(slug) || sMeta.slug) requiredSkillSlugs.push(slug);
        continue;
      }
      const block = `### Skill: ${slug}\n${body}`;
      const tok = estTokens(block);
      if (inlineTokensUsed + tok <= intentSkillBudgetTokens) {
        inlineTokensUsed += tok;
        inlinedSkillBlocks.push(block);
        inlinedSkillSlugs.push(slug);
        inlinedSet.add(slug);
      } else {
        requiredSkillSlugs.push(slug);
      }
    }

    const skillCards = rankedTagged
      .filter((x) => x.kind === 'skill' && !inlinedSet.has(x.id))
      .map((e) => {
        if (!requiredSkillSlugs.includes(e.id)) requiredSkillSlugs.push(e.id);
        const s = skills.find((x) => x.slug === e.id || x.slug === e.slug || x.name === e.name) ?? {};
        return { kind: e.kind, id: e.id, row: clip(`- ${e.id}: ${clip(e.project ?? s.name ?? '', 45)}; paths: ${(e.paths ?? []).map((p) => clip(p, 60)).join(' | ')}; why/how: ${clip(e.howToSummary ?? e.context ?? s.description ?? '', 100)}`, 100) };
      });
    const asksPastJobs = /\b(?:past|completed|finished|old)\s+jobs?\b/i.test(String(text ?? ''));
    const routineCards = rankedTagged.filter((x) => ['job', 'routine', 'rule'].includes(x.kind)).filter((e) => {
      if (asksPastJobs) return true;
      const j = jobs.find((x) => x.id === e.id);
      if (j && !j.repeat && j.due == null && Number(j.runs ?? e.runs ?? 0) >= 1) return false;
      return true;
    }).map((e) => {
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
    for (const ce of canonEntries) {
      const trigger = taggedMap.get(`canon:${ce.id}`)?.byIntent ? `intent:${activeIntents.join(',')}` : ((ce.keywords ?? []).find((k) => active.includes(k)) || 'keyword');
      canonIds.push({ id: ce.id, trigger, ...(Array.isArray(ce.paths) && ce.paths.length ? { paths: ce.paths } : {}) });
      triangleTrace.push({ id: ce.id, kind: 'canon', trigger, mode: 'full' });
    }
    for (const slug of inlinedSkillSlugs) {
      const trig = triggerMatchBySlug.get(slug);
      triangleTrace.push({
        id: slug,
        kind: 'skill',
        trigger: trig ? `skill_trigger:${trig.clause}` : `intent:${activeIntents.join(',')}`,
        mode: 'full',
      });
    }
    for (const m of chosenMemory) {
      const e = entries[`fact:${m.id}`] ?? entries[`memory:${m.id}`];
      const trigger = taggedMap.get(`${m.kind}:${m.id}`)?.byIntent ? `intent:${activeIntents.join(',')}` : ((e?.keywords ?? []).find((k) => active.includes(k)) || 'keyword');
      triangleTrace.push({ id: m.id, kind: 'fact', trigger, mode: 'card' });
    }
    for (const sc of chosenSkills) {
      triangleTrace.push({ id: sc.id, kind: 'skill', trigger: taggedMap.get(`skill:${sc.id}`)?.byIntent ? `intent:${activeIntents.join(',')}` : 'keyword', mode: 'card' });
    }
    for (const rc of chosenRoutines) {
      triangleTrace.push({ id: rc.id, kind: rc.kind, trigger: taggedMap.get(`${rc.kind}:${rc.id}`)?.byIntent ? `intent:${activeIntents.join(',')}` : 'keyword', mode: 'card' });
    }
    if (canonEntries.length) {
      triangle.push(
        'Canon policy (LAW — code-enforced; follow verbatim):',
        ...canonEntries.map((ce) => `- ${ce.id}: ${String(ce.text ?? ce.context ?? '').replace(/\s+/g, ' ').trim().slice(0, 1200)}`),
      );
    }
    if (inlinedSkillBlocks.length) {
      triangle.push(
        'Active skills (FULL STEPS LOADED — follow directly; do not skip):',
        ...inlinedSkillBlocks,
      );
    }
    if (memoryRows.length) triangle.push('Memories (keyword-linked; full fact ids are above or in memory):', ...memoryRows);
    if (skillRows.length) triangle.push('Skill cards (full bodies stay lazy through use_skill):', ...skillRows);
    if (routineRows.length) triangle.push('Routines (why/when/service/accounts/access):', ...routineRows);
    if (triangle.length) {
      const triTokens = estTokens(triangle.join('\n'));
      const headerKeys = [...new Set([...active, ...activeIntents])];
      if (uncapped && triTokens > splitHintTokens) {
        splitHint = `Broad keyword(s) (${headerKeys.join(', ')}) loaded ${chosenMemory.length + chosenSkills.length + chosenRoutines.length} compact cards (~${triTokens} tokens). Consider splitting into narrower keywords.`;
      }
      lines.push(`Active keyword triangle (${headerKeys.join(', ')}):`, ...triangle);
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
  // SK2: Per-turn skills catalog lists `slug: trigger` one line per skill (max 200 chars w/ ellipsis), never dropped by budget.
  const skillCatalog = formatSkillsCatalog(skills);
  if (skillCatalog.length) lines.push('Skills catalog (use_skill reads the full steps):', ...skillCatalog);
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
    detectedHits,
    carriedKeywords,
    activeIntents,
    targetEntities,
    forceCoreResend: intentRes.forceCoreResend,
    inlinedSkillSlugs,
    requiredSkillSlugs,
    canonIds,
    triangleTrace,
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

function catalogTriggerText(skill) {
  const explicit = (Array.isArray(skill?.triggers) ? skill.triggers : []).map((x) => String(x).replace(/\s+/g, ' ').trim()).find(Boolean);
  if (explicit) return explicit;
  const desc = String(skill?.description ?? '').replace(/\s+/g, ' ').trim();
  const m = SKILL_TRIGGER_RE.exec(desc);
  if (m) {
    const clause = desc.slice(m.index + m[0].length).split(/[,;—–]|\s+-\s+|\bor\b|\bbefore\b|\bafter\b/i).map((c) => c.trim()).find((c) => c.length >= 3);
    if (clause) return clause;
  }
  return desc || '(no trigger)';
}
function clipWholeWords(line, max = 120) {
  if (line.length <= max) return line;
  const room = line.slice(0, max - 1);
  const at = room.lastIndexOf(' ');
  return `${room.slice(0, at > 40 ? at : room.length)}…`;
}
/** SK2: Formats every skill as one `- <slug>: <trigger>` line; never drops a skill or cuts a word. */
export function formatSkillsCatalog(skills = []) {
  const rows = [];
  for (const s of Array.isArray(skills) ? skills : []) {
    const slug = String(s?.slug ?? s?.name ?? '').trim();
    if (!slug) continue;
    rows.push(clipWholeWords(`- ${slug}: ${catalogTriggerText(s)}`));
  }
  return rows;
}
