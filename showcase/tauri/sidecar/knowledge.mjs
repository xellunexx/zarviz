// Keyword Memory Routines: deterministic subject detection and compact triangle assembly.
// Canonical facts, skills and jobs stay in their existing stores; this module reads/writes the reversible
// knowledge-index.json overlay that ties them to subject keywords. Ordinary memory selection is always the
// canonical store selection first; keyword cards are appended after it and deduplicated.
import fs from 'node:fs';
import path from 'node:path';
import { DIR, hydrateFactsFromKnowledge, readJson, selectFacts, selectRelevantFacts } from './store.mjs';
import { removeIndexEntry, upsertIndexEntry, writeIndexOverlay } from './memunify.mjs';
import { CANON_INTENT_KITS, DEFAULT_INTENTS, DEFAULT_SUBJECT_ALIASES, PROMPT_KIT, detectIntents, detectSubjectsUnicode, normalizeTriggerText, stripAddressNames, unicodeTokens } from './ctxtrigger.mjs';
import { assembleCore, estTokens, markIdentityFacts } from './ctxlayers.mjs';
import { SKILL_TRIGGER_RE, matchSkillTriggers } from './skills.mjs';

export const KNOWLEDGE_FILE = path.join(DIR, 'knowledge-index.json');
export const ACTIVE_WINDOW_MS = 30 * 60_000;
export const ACTIVE_TURNS = 2;
export const KEYWORD_CARD_CAP = 12;
export const SPLIT_HINT_TOKENS = 2500;
export const KEYWORD_ENTRY_SHARE = 0.05;
export const KEYWORD_MIN_SPECIFICITY = 0.5;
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
function mergeRegistryAliases(registry = {}) {
  const out = {};
  for (const [key, subject] of Object.entries(registry ?? {})) {
    const def = DEFAULT_SUBJECT_ALIASES[key];
    if (!def) { out[key] = subject; continue; }
    const baseAliases = Array.isArray(subject) ? subject : (Array.isArray(subject?.aliases) ? subject.aliases : []);
    const merged = [...new Set([...baseAliases, ...(def.aliases ?? [])])];
    out[key] = Array.isArray(subject) ? merged : { ...(subject ?? {}), aliases: merged };
  }
  return out;
}

export function detectKeywords(text, registry = {}, { voice = false, assistantNames = ['jarvis'] } = {}) {
  return detectSubjectsUnicode(text, mergeRegistryAliases(registry), { assistantNames });
}

let statsWriteEpoch = 0;
const statsCache = new WeakMap();

/**
 * O9 (T5-2): Corpus statistics for explicit keyword gating (kwDf over index entries, textDf over fact/skill/canon docs).
 */
export function computeKeywordStats(entries = {}, facts = [], skills = []) {
  const entryList = Object.values(entries ?? {}).filter(Boolean);
  const kwDf = new Map();
  for (const e of entryList) {
    for (const k of new Set((e.keywords ?? []).map(normalizeKeywordText).filter(Boolean))) {
      kwDf.set(k, (kwDf.get(k) ?? 0) + 1);
    }
  }
  const textDf = new Map();
  const addDoc = (doc) => {
    for (const w of new Set(unicodeTokens(doc))) textDf.set(w, (textDf.get(w) ?? 0) + 1);
  };
  const seenFactIds = new Set();
  for (const f of Array.isArray(facts) ? facts : []) {
    if (!f || f.confidence === 'replaced') continue;
    if (f.id) seenFactIds.add(f.id);
    const e = f.id ? (entries?.[`fact:${f.id}`] ?? entries?.[`memory:${f.id}`]) : null;
    addDoc(`${f.text ?? ''} ${e?.context ?? f.context ?? ''}`);
  }
  for (const e of entryList) {
    if ((e.kind === 'fact' || e.kind === 'memory') && !seenFactIds.has(e.id)) {
      addDoc(`${e.text ?? ''} ${e.context ?? ''}`);
    } else if (e.kind === 'canon') {
      addDoc(`${e.text ?? ''} ${e.context ?? ''}`);
    }
  }
  const seenSkillSlugs = new Set();
  for (const s of Array.isArray(skills) ? skills : []) {
    if (!s) continue;
    if (s.slug) seenSkillSlugs.add(s.slug);
    addDoc(s.description ?? '');
  }
  for (const e of entryList) {
    if (e.kind === 'skill' && !seenSkillSlugs.has(e.id)) {
      addDoc(`${e.howToSummary ?? ''} ${e.context ?? ''}`);
    }
  }
  return { entryCount: entryList.length, kwDf, textDf };
}

function getCachedKeywordStats(entries, facts, skills) {
  if (!entries || typeof entries !== 'object') return computeKeywordStats({}, facts, skills);
  const entryKeysLen = Object.keys(entries).length;
  const sig = `${statsWriteEpoch}:${entryKeysLen}:${facts?.length ?? 0}:${skills?.length ?? 0}`;
  const hit = statsCache.get(entries);
  if (hit && hit.sig === sig) return hit.stats;
  const stats = computeKeywordStats(entries, facts, skills);
  statsCache.set(entries, { sig, stats });
  return stats;
}

/**
 * O9 (T5-2): A registry subject is an explicit keyword when it is multi-word, OR when it links <= 5%
 * of index entries AND at least half of the docs mentioning the word carry it as a keyword (kwDf/textDf >= 0.5).
 */
export function isExplicitKeyword(keyword, stats, { entryShare = KEYWORD_ENTRY_SHARE, minSpecificity = KEYWORD_MIN_SPECIFICITY } = {}) {
  const k = normalizeKeywordText(keyword);
  if (!k) return false;
  if (/\s/.test(k)) return true;
  if (!stats || !stats.entryCount) return false;
  const kd = stats.kwDf.get(k) ?? 0;
  const rawTd = stats.textDf.get(k) ?? 0;
  // Unlinked subject absent from corpus prose cannot load noise items; keep registry subject activatable.
  if (kd === 0) return rawTd === 0;
  const td = Math.max(1, rawTd);
  return kd <= Math.max(1, Math.ceil(entryShare * stats.entryCount)) && (kd / td) >= minSpecificity;
}

/**
 * kw-trigger-t8 R2: small deterministic suffix stemmer for whole tokens, used ONLY to match skill trigger words
 * (never for fact keywords, which stay exact behind the breadth gate). Lower-case a-z tokens longer than 3 letters:
 * -ies -> -y; -ing / -ed are cut when what is left has 3+ letters and a vowel, then a doubled final consonant is
 * undoubled (debugging, debugged -> debug); -es after s/x/z/ch/sh is cut (fixes -> fix); a final -s is cut unless it
 * follows s, u or i (prompts -> prompt; class, status, this stay). No -er rule: an agent noun is a different word
 * (debugger stays debugger, so it does not hit the trigger `debug`; worker stays worker). Any other token (digits,
 * other scripts) is returned unchanged, so non-Latin triggers still match whole-token exactly.
 */
export function stemToken(token) {
  const t = String(token ?? '');
  if (t.length <= 3 || !/^[a-z]+$/.test(t)) return t;
  const vowel = (s) => /[aeiouy]/.test(s);
  const undouble = (s) => (/([b-df-hj-np-tv-xz])\1$/.test(s) && !/(?:ll|ss|zz)$/.test(s) && s.length > 3 ? s.slice(0, -1) : s);
  if (t.endsWith('ies') && t.length > 4) return `${t.slice(0, -3)}y`;
  if (t.endsWith('ing')) {
    const r = t.slice(0, -3);
    return r.length >= 3 && vowel(r) ? undouble(r) : t;
  }
  if (t.endsWith('ed') && !t.endsWith('eed')) {
    const r = t.slice(0, -2);
    return r.length >= 3 && vowel(r) ? undouble(r) : t;
  }
  if (/(?:sses|xes|zes|ches|shes)$/.test(t)) return t.slice(0, -2);
  if (t.endsWith('s') && !/[sui]s$/.test(t)) return t.slice(0, -1);
  return t;
}

/** Whole-token phrase match by stem: the turn's tokens contain the phrase's tokens in order, each stem equal.
 *  → { token: the turn's own words, exact: every word equal before stemming } or null. Never a prefix match. */
function matchStemPhrase(turnTokens, turnStems, phrase) {
  const pTok = unicodeTokens(phrase);
  if (!pTok.length || pTok.every((w) => w.length < 2)) return null;
  const pStem = pTok.map(stemToken);
  for (let i = 0; i + pStem.length <= turnStems.length; i++) {
    if (pStem.every((s, j) => turnStems[i + j] === s)) {
      const words = turnTokens.slice(i, i + pStem.length);
      return { token: words.join(' '), exact: words.every((w, j) => w === pTok[j]) };
    }
  }
  return null;
}

/** A skill's own trigger words: its declared `triggers:` and, when its slug has 2+ words, the slug said as words. */
function skillTriggerWords(skill) {
  const out = (Array.isArray(skill?.triggers) ? skill.triggers : []).map((t) => String(t ?? '').trim()).filter(Boolean);
  const slugWords = String(skill?.slug ?? '').split('-').filter(Boolean);
  if (slugWords.length >= 2) out.push(slugWords.join(' '));
  return out;
}

/**
 * kw-trigger-t8 R1/R2: every skill hit on this turn, by its own trigger words (stem match, whole tokens) and by the
 * clause matcher (SK4). → [{ slug, by: 'trigger'|'stem', token, clause? }]. A skill trigger loads THAT skill only;
 * the breadth gate keeps deciding facts (the words found here never reach the fact gate).
 */
export function skillTriggerMatches(text, skills = [], { assistantNames = ['jarvis'], facts = [], entries = null } = {}) {
  const turnTokens = unicodeTokens(stripAddressNames(text, assistantNames));
  const turnStems = turnTokens.map(stemToken);
  const out = [];
  const seen = new Set();
  for (const s of Array.isArray(skills) ? skills : []) {
    if (!s?.slug || s.router || seen.has(s.slug)) continue;
    let best = null;
    for (const w of skillTriggerWords(s)) {
      const m = matchStemPhrase(turnTokens, turnStems, w);
      if (m && (!best || (m.exact && !best.exact) || (m.exact === best.exact && m.token.length > best.token.length))) best = m;
    }
    if (best) {
      seen.add(s.slug);
      out.push({ slug: s.slug, by: best.exact ? 'trigger' : 'stem', token: best.token });
    }
  }
  for (const m of matchSkillTriggers(text, skills, { assistantNames, facts, entries })) {
    if (seen.has(m.slug)) continue;
    seen.add(m.slug);
    out.push({ slug: m.slug, by: 'trigger', token: m.clause, clause: m.clause });
  }
  return out;
}

/** kw-trigger-t8 R3: the prompt/kit words on this turn (stem match) → { token, exact } or null. */
export function promptKitMatch(text, { assistantNames = ['jarvis'] } = {}) {
  const turnTokens = unicodeTokens(stripAddressNames(text, assistantNames));
  const turnStems = turnTokens.map(stemToken);
  let best = null;
  for (const a of PROMPT_KIT.aliases) {
    const m = matchStemPhrase(turnTokens, turnStems, a);
    const words = m ? m.token.split(' ').length : 0;
    const bestWords = best ? best.token.split(' ').length : 0;
    if (m && (!best || words > bestWords || (words === bestWords && m.exact && !best.exact))) best = m;
  }
  return best;
}

/** Stored intent rules keep their own wording (requireGroups, cues, tags); a canon intent's skills and canon ids are
 *  the code kit's, so a stale stored list can neither drop a kit skill nor bring back a retired one (f5af9aa). */
function canonicalizeIntents(intents) {
  const out = {};
  for (const [name, rule] of Object.entries(intents ?? {})) {
    const kit = CANON_INTENT_KITS[name];
    out[name] = kit && rule && typeof rule === 'object'
      ? { ...rule, attachSkills: [...kit.skills], attachCanon: [...new Set([...(rule.attachCanon ?? []), ...kit.canon])] }
      : rule;
  }
  return out;
}

/** The word of an intent rule that fired it on this turn (first requireGroups word present, else a target entity). */
function intentToken(rule, text, assistantNames, targetEntities) {
  const hay = ` ${stripAddressNames(text, assistantNames)} `;
  for (const sig of (rule?.requireGroups ?? []).flat()) {
    const n = normalizeTriggerText(sig);
    if (n && hay.includes(` ${n} `)) return n;
  }
  return targetEntities[0] ?? '';
}

/** O9 (Q1=A): Formats the keyword catalog on demand for the list_keywords tool. */
export function formatKeywordList(index = loadKnowledgeIndex(), { facts = [], skills = [], includeGated = false } = {}) {
  const registry = index?.subjects ?? {};
  const entries = index?.entries ?? {};
  const stats = computeKeywordStats(entries, facts, skills);
  const rows = Object.keys(registry)
    .filter((k) => includeGated || isExplicitKeyword(k, stats))
    .sort((a, b) => a.localeCompare(b))
    .map((k) => `${k}:${stats.kwDf.get(normalizeKeywordText(k)) ?? 0}`);
  return rows.length ? rows.join(', ') : '';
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
  statsWriteEpoch++;
  writeIndexOverlay({ ...emptyKnowledgeIndex(), ...index, version: 1 }, file);
}
export async function upsertKnowledgeEntry(kind, entry, file = KNOWLEDGE_FILE) {
  validateEntry(kind, entry);
  statsWriteEpoch++;
  const id = String(entry.id ?? `${kind}:${Date.now()}`);
  const keywords = entry.keywords.map(normalizeKeywordText).filter(Boolean);
  return upsertIndexEntry(kind, { ...entry, id, keywords }, file);
}
export async function removeKnowledgeEntry(kind, id, file = KNOWLEDGE_FILE) {
  statsWriteEpoch++;
  removeIndexEntry(kind, id, file);
}

const explicitKeywordMatch = (entryKeyword, activeKeyword) => entryKeyword === activeKeyword;
const entryHit = (entry, active) => (entry.keywords ?? []).some((k) => {
  const nk = normalizeKeywordText(k);
  return active.some((a) => explicitKeywordMatch(nk, a));
});
const clip = (x, n = 110) => {
  const t = String(x ?? '').replace(/\s+/g, ' ').trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};

/** Token estimate of the pinned-rule rows really present in `text` (rows `- <id>: ...` whose id is a rule id). */
export function ruleRowTokens(text = '', ruleIds = []) {
  // Match each listed id's own row prefix, so ids with a colon or a space (synced or merged data) still count.
  const prefixes = [...new Set(ruleIds)].map((id) => `- ${id}: `);
  const rows = String(text ?? '').split('\n').filter((l) => prefixes.some((p) => l.startsWith(p)));
  return rows.length ? estTokens(rows.join('\n')) : 0;
}

/** Core identity and pinned rules, classified and rendered exactly as the core layer does it (hydrate from the
 *  index, then assembleCore: verbatim, never trimmed). `otherFacts` is everything else, for relevance selection. */
export function standingMemory(facts = [], entries = {}, now = Date.now()) {
  const list = (Array.isArray(facts) ? facts : []).filter((f) => f && typeof f === 'object');
  const hydrated = hydrateFactsFromKnowledge(list, entries);
  const marked = markIdentityFacts(hydrated);
  const core = assembleCore({ facts: hydrated, commitments: [], now });
  const otherFacts = list.filter((_, i) => marked[i]?.identity !== true && marked[i]?.rule !== true);
  return {
    text: core.text,
    ids: [...new Set([...core.identityIds, ...core.ruleIds])],
    identityIds: core.identityIds,
    ruleIds: core.ruleIds,
    ruleBlockTokens: ruleRowTokens(core.text, core.ruleIds),
    otherFacts,
  };
}

export function assembleKnowledge({ text = '', registry = {}, entries = {}, facts = [], skills = [], jobs = [], now = Date.now(), state = null, assistantNames = ['jarvis'], baseFacts = null, uncapped = false, splitHintTokens = SPLIT_HINT_TOKENS, intents = null, readSkill = null, intentSkillBudgetTokens = INTENT_SKILL_BUDGET_TOKENS, selectAmbient = selectRelevantFacts } = {}) {
  // F1 (turn 6): core identity and pinned rules never compete for relevance (design O9 section 7 "Standing rules",
  // wishes (c)/(d), risk R7). They are rendered here, outside selection, so they reach the prompt on every turn
  // whatever config.ctxLayers is and even when selection throws. With ctxLayers on, the composer has already moved
  // them into the core block and passes none of them here, so they are never listed twice.
  const standing = standingMemory(facts, entries, now);
  facts = standing.otherFacts;
  const cleanText = stripAssistantNames(text, assistantNames);
  let nextState = noteUserTurn(state ?? emptyState(), now);
  const priorActive = activeSubjects(nextState, now);
  const priorIntents = activeIntentsFromState(nextState, now);
  const effectiveIntents = canonicalizeIntents(intents === false ? {} : (intents && typeof intents === 'object' ? intents : DEFAULT_INTENTS));

  const intentRes = detectIntents(text, {
    subjects: registry,
    intents: effectiveIntents,
    activeIntents: priorIntents,
    assistantNames,
  });
  const activeIntents = intentRes.activeIntents;
  const targetEntities = intentRes.targetEntities;
  const detectedHits = intentRes.detectedHits;
  // O9 (T5-2): Gate direct registry hits and intent-resolved subjects through isExplicitKeyword.
  const kwStats = getCachedKeywordStats(entries, facts, skills);
  const rawDirectDetected = detectKeywords(text, registry, { assistantNames });
  const rawIntentSubjects = activeIntents.length ? (intentRes.detectedSubjects ?? []) : [];
  const rawCandidates = [...new Set([...rawDirectDetected, ...rawIntentSubjects])];
  const directDetected = rawDirectDetected.filter((k) => isExplicitKeyword(k, kwStats));
  const gatedIntentSubjects = rawIntentSubjects.filter((k) => isExplicitKeyword(k, kwStats) || targetEntities.includes(k));
  const detected = activeIntents.length
    ? [...new Set([...directDetected, ...gatedIntentSubjects])]
    : directDetected;
  const explicitKeywords = detected.slice();
  const gatedOutKeywords = rawCandidates.filter((k) => !explicitKeywords.includes(k));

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

  // Intent-attached canon, skills, and tagged facts (ranked ahead of ordinary keyword hits).
  // kw-trigger-t8 R3: a canon intent's skills are the code kit's (canonicalizeIntents); the Q4=A swap is retired.
  const intentCanonIds = new Set();
  const intentSkillSlugs = [];
  const intentFactTags = new Set();
  // R5: which word loaded which skill. First source wins, in load order: intent, kit, trigger, keyword.
  const triggeredBy = new Map();
  const noteTrigger = (slug, by, token) => { if (!triggeredBy.has(slug)) triggeredBy.set(slug, { slug, by, token: String(token ?? '') }); };
  for (const intentName of activeIntents) {
    const rule = intentRes.matchedRules[intentName];
    if (!rule) continue;
    for (const cid of rule.attachCanon ?? []) intentCanonIds.add(String(cid));
    const token = intentToken(rule, text, assistantNames, targetEntities) || intentName;
    for (const slug of rule.attachSkills ?? []) {
      if (!intentSkillSlugs.includes(slug)) intentSkillSlugs.push(slug);
      noteTrigger(slug, 'intent', token);
    }
    for (const tag of rule.attachFactTags ?? []) intentFactTags.add(normalizeTriggerText(tag));
    for (const ent of targetEntities) {
      for (const tag of rule.entityFactTags?.[ent] ?? []) intentFactTags.add(normalizeTriggerText(tag));
    }
  }
  // R3: the prompt/kit words attach the kit and its canon policy on any turn, with or without an intent rule.
  const kitHit = promptKitMatch(text, { assistantNames });
  const kitActive = Boolean(kitHit) || activeIntents.some((n) => CANON_INTENT_KITS[n] === PROMPT_KIT);
  if (kitHit) {
    for (const cid of PROMPT_KIT.canon) intentCanonIds.add(cid);
    for (const slug of PROMPT_KIT.skills) {
      if (!intentSkillSlugs.includes(slug)) intentSkillSlugs.push(slug);
      noteTrigger(slug, kitHit.exact ? 'trigger' : 'stem', kitHit.token);
    }
  }
  const intentSkillSet = new Set(intentSkillSlugs);

  // SK4 + kw-trigger-t8 R1/R2/R4: a skill's own trigger words (stem match) and its "Use when" clauses load THAT skill on
  // every turn, prompt turns included (no switch-off). Intent and kit skills rank first; trigger-matched skills append.
  const triggerMatches = skillTriggerMatches(text, skills, { assistantNames, facts, entries });
  const triggerMatchBySlug = new Map(triggerMatches.map((m) => [m.slug, m]));
  const orderedInlineSkillSlugs = [...intentSkillSlugs];
  for (const m of triggerMatches) {
    if (!orderedInlineSkillSlugs.includes(m.slug)) orderedInlineSkillSlugs.push(m.slug);
    noteTrigger(m.slug, m.by, m.token);
  }
  // Retired kit skills (Xel dropped them from the kit, f28d2e4) are folded into the kit's lead skill: on a turn that
  // loads it they never ride in by keyword (the old FOLDED_DELEGATION_SKILLS rule, same condition); named by their own
  // trigger they still load. With no lead skill on disk, keyword links load them as any other skill (O9 T5-3).
  const hasFoldTarget = Array.isArray(skills) && skills.some((s) => s?.slug === PROMPT_KIT.foldedInto);
  const retiredWhen = (folding) => new Set(folding ? PROMPT_KIT.retiredSkills.filter((slug) => !triggerMatchBySlug.has(slug)) : []);

  const allEntries = Object.values(entries ?? {});
  // O9 (T5-3): Explicit keyword set estimated <= splitHintTokens (2,500 t) loads linked facts in full
  // and inlines linked skill bodies (within intentSkillBudgetTokens). Over 2,500 t -> compact cards, none dropped.
  // Exact keyword equality only (no morph linking).
  const explicitFull = { facts: [], skills: [] };
  const explicitSkillSet = new Set();
  if (directDetected.length) {
    const linked = allEntries.filter((e) => e && (e.keywords ?? []).some((k) => {
      const nk = normalizeKeywordText(k);
      return directDetected.some((d) => explicitKeywordMatch(nk, d));
    }));
    const factById0 = new Map(facts.map((f) => [f.id, f]));
    const lf = linked
      .filter((e) => e.kind === 'fact' || e.kind === 'memory')
      .map((e) => factById0.get(e.id))
      .filter(Boolean);
    const rawLs = [...new Set(linked.filter((e) => e.kind === 'skill').map((e) => e.id))];
    const retiredHere = retiredWhen(hasFoldTarget && (orderedInlineSkillSlugs.includes(PROMPT_KIT.foldedInto) || rawLs.includes(PROMPT_KIT.foldedInto)));
    const ls = rawLs.filter((slug) => !retiredHere.has(slug));
    const est = lf.reduce((n, f) => n + estTokens(String(f.text ?? '')), 0)
      + ls.reduce((n, slug) => {
        const loaded = typeof readSkill === 'function' ? readSkill(slug) : null;
        const sMeta = skills.find((x) => x.slug === slug);
        return n + estTokens(String(loaded?.steps ?? sMeta?.steps ?? ''));
      }, 0);
    if (est <= splitHintTokens) {
      explicitFull.facts = lf;
      explicitFull.skills = ls;
      for (const slug of ls) {
        explicitSkillSet.add(slug);
        if (!orderedInlineSkillSlugs.includes(slug)) orderedInlineSkillSlugs.push(slug);
        const e = linked.find((x) => x.kind === 'skill' && x.id === slug);
        noteTrigger(slug, 'keyword', (e?.keywords ?? []).map(normalizeKeywordText).find((k) => directDetected.includes(k)) ?? directDetected[0]);
      }
    }
  }
  const retiredOnThisTurn = retiredWhen(hasFoldTarget && orderedInlineSkillSlugs.includes(PROMPT_KIT.foldedInto));
  const isIntentAttached = (e) => {
    if (!e || (!activeIntents.length && !kitActive)) return false;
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
    if (e.kind === 'skill' && !hitByIntent && retiredOnThisTurn.has(e.id)) continue;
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
  if (standing.text) lines.push(...standing.text.split('\n'));

  // Base layer first: O9 (T5-1) meaning-only ambient selection (cap 8, >=2 distinctive shared tokens, no 40-fact fill),
  // plus O9 (T5-3) full facts from explicit keyword sets <= splitHintTokens (2,500 t).
  // O9 (T5-5): selection error falls back to core + explicit hits only (never 40-fact fill), with selectionError logged.
  let selectedAmbient = [];
  let selectionError = null;
  try {
    selectedAmbient = baseFacts ?? selectAmbient(facts, text, { cap: 8, minShared: 2, docShare: 0.05, entries, skills, now });
  } catch (err) {
    selectionError = String(err?.message ?? err).slice(0, 200);
    selectedAmbient = [];
  }
  const ambientFactIds = selectedAmbient.map((f) => f.id);
  const selectedBase = selectedAmbient;
  const baseIds = selectedBase.map((f) => f.id);
  const baseIdSet = new Set(baseIds);
  if (selectedBase.length) {
    lines.push(
      'Memory (relevant):',
      ...selectedBase.map((f) => `- ${f.id}: ${f.confidence === 'disputed' ? '[DISPUTED] ' : ''}${String(f.text ?? '')}`),
    );
  }

  const baseLineCount = lines.length;
  const extraFactIds = [];
  const explicitFullFactSet = new Set(explicitFull.facts.map((f) => f.id));
  const inlinedSkillSlugs = [];
  const requiredSkillSlugs = [];
  const canonIds = [];
  const triangleTrace = [];
  let splitHint = null;
  const skillNotes = [];
  if (active.length || activeIntents.length || orderedInlineSkillSlugs.length || kitActive) {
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
    const explicitFullFactRows = explicitFull.facts
      .filter((f) => f && !baseIdSet.has(f.id))
      .map((f) => ({
        id: f.id,
        row: `- ${f.id}: ${f.confidence === 'disputed' ? '[DISPUTED] ' : ''}${String(f.text ?? '')}`,
      }));
    const memoryCards = [];
    for (const e of rankedTagged.filter((x) => x.kind === 'fact' || x.kind === 'memory')) {
      const f = factById.get(e.id);
      if (!f || baseIdSet.has(f.id) || explicitFullFactSet.has(f.id)) continue;
      const context = clip(e.context, 45), textLine = clip(f.text, 70);
      const dispPrefix = f.confidence === 'disputed' ? '[DISPUTED] ' : '';
      memoryCards.push({ kind: e.kind, id: f.id, row: clip(`- ${f.id}: ${dispPrefix}${textLine}${context && context !== textLine ? ` — ${context}` : ''}`, 112) });
    }

    // AC5 (F5): Inline full bodies for intent-attached skills up to intentSkillBudgetTokens;
    // overflow skills and non-inlined matched skills go to requiredSkillSlugs (enforced by use_skill LAW gate).
    // kw-trigger-t8 R3/R4: a listed skill with no file anywhere is skipped with a note (never required, never an
    // error); byte-identical bodies are inlined once under one header naming every slug that carries them.
    const inlineBlocks = [];
    const blockByBody = new Map();
    const inlinedSet = new Set();
    const missingSet = new Set();
    let inlineTokensUsed = 0;
    const skillEntryMap = new Map(rankedTagged.filter((x) => x.kind === 'skill').map((e) => [e.id, e]));
    for (const slug of orderedInlineSkillSlugs) {
      const sMeta = skills.find((x) => x.slug === slug) ?? {};
      const loaded = typeof readSkill === 'function' ? readSkill(slug) : null;
      const body = String(loaded?.steps ?? sMeta.steps ?? '').trim();
      if (!body) {
        if (!sMeta.slug && (typeof readSkill === 'function' ? !loaded : !skillEntryMap.has(slug))) {
          missingSet.add(slug);
          skillNotes.push({ slug, note: 'missing: no skill file on disk; skipped' });
        } else if (skillEntryMap.has(slug) || sMeta.slug) requiredSkillSlugs.push(slug);
        continue;
      }
      const same = blockByBody.get(body);
      if (same) {
        same.slugs.push(slug);
        inlinedSkillSlugs.push(slug);
        inlinedSet.add(slug);
        skillNotes.push({ slug, note: `same body as ${same.slugs[0]}; inlined once` });
        continue;
      }
      const tok = estTokens(`### Skill: ${slug}\n${body}`);
      if (inlineTokensUsed + tok <= intentSkillBudgetTokens) {
        inlineTokensUsed += tok;
        const blk = { slugs: [slug], body };
        inlineBlocks.push(blk);
        blockByBody.set(body, blk);
        inlinedSkillSlugs.push(slug);
        inlinedSet.add(slug);
      } else {
        requiredSkillSlugs.push(slug);
      }
    }
    const inlinedSkillBlocks = inlineBlocks.map((b) => `### Skill: ${b.slugs[0]}${b.slugs.length > 1 ? ` (same steps: ${b.slugs.slice(1).join(', ')})` : ''}\n${b.body}`);

    const skillCards = rankedTagged
      .filter((x) => x.kind === 'skill' && !inlinedSet.has(x.id) && !missingSet.has(x.id))
      .map((e) => {
        if (!requiredSkillSlugs.includes(e.id)) requiredSkillSlugs.push(e.id);
        noteTrigger(e.id, 'keyword', (e.keywords ?? []).map(normalizeKeywordText).find((k) => active.includes(k)) ?? '');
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
    extraFactIds.push(...explicitFullFactRows.map((x) => x.id), ...chosenMemory.map((x) => x.id));
    for (const ce of canonEntries) {
      const trigger = taggedMap.get(`canon:${ce.id}`)?.byIntent
        ? (activeIntents.length ? `intent:${activeIntents.join(',')}` : `kit:${kitHit?.token ?? ''}`)
        : ((ce.keywords ?? []).find((k) => active.includes(k)) || 'keyword');
      canonIds.push({ id: ce.id, trigger, ...(Array.isArray(ce.paths) && ce.paths.length ? { paths: ce.paths } : {}) });
      triangleTrace.push({ id: ce.id, kind: 'canon', trigger, mode: 'full' });
    }
    for (const slug of inlinedSkillSlugs) {
      const src = triggeredBy.get(slug);
      const trigger = src?.by === 'intent'
        ? `intent:${activeIntents.join(',')}`
        : src?.by === 'keyword' || (!src && explicitSkillSet.has(slug))
          ? `keyword:${directDetected.join(',')}`
          : src
            ? `skill_trigger:${triggerMatchBySlug.get(slug)?.clause ?? src.token}`
            : `intent:${activeIntents.join(',')}`;
      triangleTrace.push({
        id: slug,
        kind: 'skill',
        trigger,
        mode: 'full',
      });
    }
    for (const ef of explicitFullFactRows) {
      triangleTrace.push({ id: ef.id, kind: 'fact', trigger: `keyword:${directDetected.join(',')}`, mode: 'full' });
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
    if (explicitFullFactRows.length) triangle.push('Memories (explicit keyword; full):', ...explicitFullFactRows.map((x) => x.row));
    if (memoryRows.length) triangle.push('Memories (keyword-linked; full fact ids are above or in memory):', ...memoryRows);
    if (skillRows.length) triangle.push('Skill cards (full bodies stay lazy through use_skill):', ...skillRows);
    if (routineRows.length) triangle.push('Routines (why/when/service/accounts/access):', ...routineRows);
    if (triangle.length) {
      const triTokens = estTokens(triangle.join('\n'));
      const headerKeys = [...new Set([...active, ...activeIntents, ...(kitHit ? [kitHit.token] : [])])];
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
  // O9 (Q1=A): Keyword catalog leaves the per-turn prompt; replaced by one pointer line backed by list_keywords.
  const registryKeys = Object.keys(registry ?? {});
  const explicitCatalogCount = registryKeys.filter((k) => isExplicitKeyword(k, kwStats)).length;
  if (registryKeys.length) {
    lines.push(`Keywords: ${explicitCatalogCount}; say one to load its items (list_keywords)`);
  }

  const out = lines.join('\n');
  return {
    text: out,
    active,
    detected,
    explicitKeywords,
    gatedOutKeywords,
    detectedHits,
    carriedKeywords,
    activeIntents,
    targetEntities,
    forceCoreResend: intentRes.forceCoreResend,
    inlinedSkillSlugs,
    requiredSkillSlugs,
    // R5: one row per loaded skill (inlined or required): which word loaded it and how.
    triggeredSkills: [...new Set([...inlinedSkillSlugs, ...requiredSkillSlugs])].map((slug) => triggeredBy.get(slug) ?? { slug, by: 'keyword', token: '' }),
    skillNotes,
    canonIds,
    triangleTrace,
    state: nextState,
    chars: out.length,
    baseChars: baseText.length,
    appendedChars: appendedText.length,
    ids: tagged.map((e) => `${e.kind}:${e.id}`),
    ambientFactIds,
    selectionError,
    standingIdentityIds: standing.identityIds,
    standingRuleIds: standing.ruleIds,
    ruleBlockTokens: standing.ruleBlockTokens,
    baseFactIds: baseIds,
    factIds: [...standing.ids, ...baseIds, ...extraFactIds],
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
