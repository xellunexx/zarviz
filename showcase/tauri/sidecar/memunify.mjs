// Canonical memory/rules/skills/routines parity, outside-edit reload helpers, and two-phase "Jarvis, resync".
// Leaf module (depends only on datadir.mjs and text.mjs) so store.mjs, jobs.mjs, skills.mjs, and sidekick.mjs
// can all import this single choke point with zero circular-dependency risk.
//
// Invariant: synchronization between facts, rules, skills, routines (jobs) and knowledge-index.json is
// canonical, unconditional, and unavoidable. No setting may disable write-time or pre-prompt index parity;
// memAutoReload: false disables ONLY automatic reload of outside edits on store files.
import { createHash, randomBytes } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { normalizeTriggerText } from './ctxtrigger.mjs';
import { dataPaths } from './datadir.mjs';
import { reconcileState } from './reconcile.mjs';
import { unicodeWords } from './textnorm.mjs';

const STOP = new Set(
  'the a an and or but to of in on at for with is are was were be it this that my me i you your his her its our their what how when where why can do does just like about from have has had will would should could not no yes so if then than'.split(' '),
);

/** Curated filler denylist (AC1 / S1:171): never auto-indexed as subject keywords. */
export const FILLER_KEYWORDS = new Set([
  ...STOP,
  'ochak', 'jarvis', 'wants', 'want', 'says', 'say', 'make', 'made', 'all', 'give', 'stop', 'check',
  'under', 'entirely', 'creates', 'create', 'something', 'actually', 'now', 'one', 'only', 'also',
  'asked', 'put', 'exact', 'new', 'must', 'before', 'after', 'first', 'every', 'run', 'real',
  'test', 'tests', 'old', 'empty', 'three', 'seen', 'files', 'file', 'folder', 'own', 'rule', 'rules', '2026',
]);

/** Data-driven English default phrases for manual resync (Fixed Decision 10: zero language-specific code). */
export const RESYNC_PHRASES = [
  'resync',
  're-sync',
  'sync up',
  'sync memory',
  'sync your memory',
  'reload memory',
  'reload your memory',
  'resync state',
  'sync state',
];

let autoReloadEnabled = true;
export const isAutoReloadEnabled = () => autoReloadEnabled;
export const setAutoReloadEnabled = (on) => { autoReloadEnabled = on !== false; };

export const defaultIndexFile = () => path.join(dataPaths().dir, 'knowledge-index.json');

export function normalizeKeyword(text) {
  return String(text ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s_-]+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function deriveKeywords(_text, explicit = [], fallback = null) {
  const fromExplicit = Array.isArray(explicit)
    ? [...new Set(explicit.map(normalizeKeyword).filter((k) => k && k.length >= 2 && !FILLER_KEYWORDS.has(normalizeTriggerText(k))))]
    : [];
  if (fromExplicit.length) return fromExplicit.slice(0, 8);
  return fallback ? [fallback] : [];
}

/** Filtered non-filler title-word fallback for unkeyworded jobs ONLY (Q3=A). */
function deriveJobTitleKeywords(title, explicit = []) {
  const fromExplicit = deriveKeywords('', explicit, null);
  if (fromExplicit.length) return fromExplicit;
  const JOB_NOISE = new Set(['routine', 'job', 'scheduled', 'check', 'status']);
  const tokens = [...unicodeWords(String(title ?? ''), { stop: STOP })]
    .map(normalizeKeyword)
    .filter((w) => w.length >= 3 && !FILLER_KEYWORDS.has(normalizeTriggerText(w)) && !JOB_NOISE.has(normalizeTriggerText(w)));
  const uniq = [...new Set(tokens)].slice(0, 4);
  return uniq.length ? uniq : ['routine'];
}

const MAX_HASH_BYTES = 2 * 1024 * 1024;

/** Returns { exists, mtimeMs, size, hash } for cheap external-edit detection; never throws. */
export function statStamp(file) {
  try {
    const st = statSync(file);
    let hash = null;
    if (st.size <= MAX_HASH_BYTES) {
      hash = createHash('sha256').update(readFileSync(file)).digest('hex').slice(0, 16);
    }
    return { exists: true, mtimeMs: st.mtimeMs, size: st.size, hash };
  } catch {
    return { exists: false, mtimeMs: 0, size: 0, hash: null };
  }
}

export function stampChanged(prev, next) {
  if (!prev) return true;
  if (prev.exists !== next.exists) return true;
  if (!next.exists) return false;
  if (prev.mtimeMs !== next.mtimeMs || prev.size !== next.size) return true;
  if (prev.hash != null && next.hash != null && prev.hash !== next.hash) return true;
  return false;
}

function emptyIndex() {
  return { version: 1, subjects: {}, entries: {} };
}

function readIndexSync(file = defaultIndexFile()) {
  const tryRead = (f) => {
    const j = JSON.parse(readFileSync(f, 'utf8'));
    return j?.version === 1 && j.subjects && j.entries ? j : null;
  };
  let missingOrCorrupt = false;
  try {
    const parsed = tryRead(file);
    if (parsed) return { index: parsed, missingOrCorrupt: false };
    missingOrCorrupt = true;
  } catch (e) {
    missingOrCorrupt = true;
    if (e.code !== 'ENOENT') {
      try { renameSync(file, `${file}.corrupt-${Date.now()}`); } catch {}
    }
  }
  if (existsSync(`${file}.bak`)) {
    try {
      const bak = tryRead(`${file}.bak`);
      if (bak) return { index: bak, missingOrCorrupt: true };
    } catch {}
  }
  return { index: emptyIndex(), missingOrCorrupt };
}

function writeJsonAtomicSync(file, data, { backup = true } = {}) {
  mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  const payload = JSON.stringify(data, null, 2);
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeFileSync(fd, payload, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  if (backup && existsSync(file)) {
    try { copyFileSync(file, `${file}.bak`); } catch {}
  }
  renameSync(tmp, file);
}

function ensureSubjects(index, keywords) {
  const byNorm = new Map();
  for (const existingKey of Object.keys(index.subjects ?? {})) {
    const n = normalizeTriggerText(existingKey);
    if (n && !byNorm.has(n)) byNorm.set(n, existingKey);
  }
  for (const k of keywords ?? []) {
    if (!k) continue;
    const norm = normalizeTriggerText(k);
    if (!norm || FILLER_KEYWORDS.has(norm)) continue;
    const targetKey = byNorm.get(norm) ?? k;
    const cur = index.subjects[targetKey];
    if (!cur || typeof cur !== 'object') {
      index.subjects[targetKey] = { label: targetKey, aliases: [targetKey] };
      byNorm.set(norm, targetKey);
    } else {
      const aliases = Array.isArray(cur.aliases) ? cur.aliases.slice() : [];
      if (!aliases.some((a) => normalizeTriggerText(a) === norm)) aliases.push(k);
      if (!aliases.includes(targetKey)) aliases.unshift(targetKey);
      index.subjects[targetKey] = { ...cur, label: cur.label || targetKey, aliases };
    }
  }
}

export function buildFactIndexEntry(fact, existing = null) {
  const id = String(fact.id);
  const isRule = fact.rule === true || fact.memoryType === 'rule';
  // The fact decides rule-ness. An old entry's 'rule' type is never carried onto a fact that is not a rule (an unpin):
  // hydrateFactsFromKnowledge reads the index type and would turn the unpinned fact back into a pinned rule.
  const carried = existing?.memoryType === 'rule' ? null : existing?.memoryType;
  const memoryType = isRule ? 'rule' : (fact.memoryType || carried || 'history');
  const keywords = deriveKeywords(fact.text, fact.keywords?.length ? fact.keywords : existing?.keywords, null);
  const context = String(fact.context || existing?.context || fact.text || '').trim().slice(0, 400);
  const source = String(fact.source || existing?.source || 'memory.json');
  const confidence = String(fact.confidence || existing?.confidence || 'verified');
  return {
    kind: 'fact',
    id,
    memoryType,
    rule: isRule,
    text: String(fact.text ?? ''),
    keywords,
    ...(keywords.length === 0 ? { needsKeywords: true } : {}),
    context,
    source,
    confidence,
    ...(fact.replacedBy ? { replacedBy: String(fact.replacedBy) } : {}),
    ...(fact.expiresAt != null ? { expiresAt: fact.expiresAt } : {}),
  };
}

export function buildSkillIndexEntry(skill, existing = null) {
  const slug = String(skill.slug);
  const desc = String(skill.description || existing?.howToSummary || skill.name || slug).trim();
  const explicitKw = Array.isArray(skill.keywords) && skill.keywords.length
    ? skill.keywords
    : (Array.isArray(existing?.keywords) && existing.keywords.length ? existing.keywords : []);
  const filteredExplicit = deriveKeywords('', explicitKw, null);
  const slugKw = normalizeKeyword(slug);
  const keywords = [...new Set([...filteredExplicit, ...(slugKw ? [slugKw] : [])])].slice(0, 8);
  return {
    kind: 'skill',
    id: slug,
    name: String(skill.name || slug),
    keywords: keywords.length ? keywords : [slugKw || 'skill'],
    context: String(skill.context || existing?.context || desc).trim().slice(0, 400),
    source: String(skill.source || existing?.source || `Skills/${slug}/SKILL.md`),
    confidence: String(skill.confidence || existing?.confidence || 'verified'),
    paths: Array.isArray(skill.paths) && skill.paths.length ? skill.paths : (skill.path ? [skill.path] : (existing?.paths ?? [slug])),
    project: String(skill.project || existing?.project || 'Jarvis skills'),
    howToSummary: desc.slice(0, 240),
  };
}

export function buildJobIndexEntry(job, existing = null) {
  const id = String(job.id);
  const title = String(job.title || 'Scheduled routine').trim();
  const brief = String(job.brief || title).trim();
  const keywords = deriveJobTitleKeywords(title, job.keywords?.length ? job.keywords : existing?.keywords);
  return {
    kind: 'job',
    id,
    title,
    keywords,
    context: brief.slice(0, 400),
    source: String(job.source || existing?.source || 'jobs.json'),
    confidence: String(job.confidence || existing?.confidence || 'verified'),
    why: title,
    when: job.due != null ? new Date(job.due).toISOString() : 'manual',
    frequency: String(job.repeat || 'once'),
    service: String(job.type || 'researcher'),
    access: job.paused ? 'paused' : 'active',
    accounts: Array.isArray(existing?.accounts) && existing.accounts.length ? existing.accounts : ['local'],
    runs: Number(job.runs ?? 0),
    lastRunAt: job.lastRunAt != null ? new Date(job.lastRunAt).toISOString() : null,
    lastAgentId: job.lastAgentId ?? null,
    lastError: job.lastError ?? null,
  };
}

export function buildCommitmentIndexEntry(commitment, existing = null) {
  const id = String(commitment.id);
  const text = String(commitment.text ?? '').trim();
  const explicit = deriveKeywords(text, commitment.keywords?.length ? commitment.keywords : existing?.keywords, null);
  const keywords = explicit.length ? explicit : [commitment.kind === 'reminder' ? 'reminder' : 'commitment'];
  const defaultConfidence = commitment.status === 'done' && commitment.doneBy === 'model' ? 'inferred' : 'verified';
  return {
    kind: 'commitment',
    id,
    text,
    status: String(commitment.status || 'open'),
    commitmentKind: String(commitment.kind || 'commitment'),
    due: commitment.due != null ? new Date(commitment.due).toISOString() : null,
    keywords,
    context: String(commitment.context || existing?.context || text).trim().slice(0, 400),
    source: String(commitment.source || existing?.source || 'memory.json'),
    confidence: String(commitment.confidence || existing?.confidence || defaultConfidence),
  };
}

function entriesEqual(a, b) {
  if (!a || !b) return false;
  return JSON.stringify(a) === JSON.stringify(b);
}

// ---------- Unconditional write-time parity choke points (no off-switch) ----------

export function syncFactToIndex(fact, indexFile = defaultIndexFile()) {
  if (!fact?.id) return null;
  const { index } = readIndexSync(indexFile);
  const key = `fact:${fact.id}`;
  const entry = buildFactIndexEntry(fact, index.entries[key] ?? index.entries[`memory:${fact.id}`]);
  delete index.entries[`memory:${fact.id}`];
  index.entries[key] = entry;
  ensureSubjects(index, entry.keywords);
  writeJsonAtomicSync(indexFile, { ...emptyIndex(), ...index, version: 1 }, { backup: true });
  return entry;
}

export function removeFactFromIndex(id, indexFile = defaultIndexFile()) {
  if (!id) return false;
  const { index, missingOrCorrupt } = readIndexSync(indexFile);
  const k1 = `fact:${id}`, k2 = `memory:${id}`;
  if (!(k1 in index.entries) && !(k2 in index.entries)) return false;
  delete index.entries[k1];
  delete index.entries[k2];
  if (!missingOrCorrupt || Object.keys(index.entries).length > 0) {
    writeJsonAtomicSync(indexFile, { ...emptyIndex(), ...index, version: 1 }, { backup: true });
  }
  return true;
}

export function clearFactsFromIndex(indexFile = defaultIndexFile()) {
  const { index } = readIndexSync(indexFile);
  let removed = 0;
  for (const k of Object.keys(index.entries)) {
    if (k.startsWith('fact:') || k.startsWith('memory:')) {
      delete index.entries[k];
      removed++;
    }
  }
  if (removed > 0) writeJsonAtomicSync(indexFile, { ...emptyIndex(), ...index, version: 1 }, { backup: true });
  return removed;
}

export function syncFactsBatchToIndex(facts = [], indexFile = defaultIndexFile()) {
  const { index } = readIndexSync(indexFile);
  const liveIds = new Set();
  for (const f of facts) {
    if (!f?.id) continue;
    liveIds.add(String(f.id));
    const key = `fact:${f.id}`;
    const entry = buildFactIndexEntry(f, index.entries[key] ?? index.entries[`memory:${f.id}`]);
    delete index.entries[`memory:${f.id}`];
    index.entries[key] = entry;
    ensureSubjects(index, entry.keywords);
  }
  for (const k of Object.keys(index.entries)) {
    if (k.startsWith('fact:') && !liveIds.has(k.slice(5))) delete index.entries[k];
    else if (k.startsWith('memory:') && !liveIds.has(k.slice(7))) delete index.entries[k];
  }
  writeJsonAtomicSync(indexFile, { ...emptyIndex(), ...index, version: 1 }, { backup: true });
}

export function syncSkillToIndex(skill, indexFile = defaultIndexFile()) {
  if (!skill?.slug) return null;
  const { index } = readIndexSync(indexFile);
  const key = `skill:${skill.slug}`;
  const entry = buildSkillIndexEntry(skill, index.entries[key]);
  index.entries[key] = entry;
  ensureSubjects(index, entry.keywords);
  writeJsonAtomicSync(indexFile, { ...emptyIndex(), ...index, version: 1 }, { backup: true });
  return entry;
}

export function removeSkillFromIndex(slug, indexFile = defaultIndexFile()) {
  if (!slug) return false;
  const { index } = readIndexSync(indexFile);
  const key = `skill:${slug}`;
  if (!(key in index.entries)) return false;
  delete index.entries[key];
  writeJsonAtomicSync(indexFile, { ...emptyIndex(), ...index, version: 1 }, { backup: true });
  return true;
}

export function syncJobToIndex(job, indexFile = defaultIndexFile()) {
  if (!job?.id) return null;
  const { index } = readIndexSync(indexFile);
  const key = `job:${job.id}`;
  const entry = buildJobIndexEntry(job, index.entries[key] ?? index.entries[`routine:${job.id}`]);
  delete index.entries[`routine:${job.id}`];
  index.entries[key] = entry;
  ensureSubjects(index, entry.keywords);
  writeJsonAtomicSync(indexFile, { ...emptyIndex(), ...index, version: 1 }, { backup: true });
  return entry;
}

export function removeJobFromIndex(id, indexFile = defaultIndexFile()) {
  if (!id) return false;
  const { index } = readIndexSync(indexFile);
  const k1 = `job:${id}`, k2 = `routine:${id}`;
  if (!(k1 in index.entries) && !(k2 in index.entries)) return false;
  delete index.entries[k1];
  delete index.entries[k2];
  writeJsonAtomicSync(indexFile, { ...emptyIndex(), ...index, version: 1 }, { backup: true });
  return true;
}

export function syncJobsBatchToIndex(jobs = [], indexFile = defaultIndexFile()) {
  if (!Array.isArray(jobs) || !jobs.length) return [];
  const { index } = readIndexSync(indexFile);
  const out = [];
  for (const job of jobs) {
    if (!job?.id) continue;
    const key = `job:${job.id}`;
    const entry = buildJobIndexEntry(job, index.entries[key] ?? index.entries[`routine:${job.id}`]);
    delete index.entries[`routine:${job.id}`];
    index.entries[key] = entry;
    ensureSubjects(index, entry.keywords);
    out.push(entry);
  }
  if (out.length) writeJsonAtomicSync(indexFile, { ...emptyIndex(), ...index, version: 1 }, { backup: true });
  return out;
}

export function syncCommitmentToIndex(commitment, indexFile = defaultIndexFile()) {
  if (!commitment?.id) return null;
  const { index } = readIndexSync(indexFile);
  const key = `commitment:${commitment.id}`;
  const entry = buildCommitmentIndexEntry(commitment, index.entries[key]);
  index.entries[key] = entry;
  if (Array.isArray(commitment.keywords) && commitment.keywords.length) ensureSubjects(index, entry.keywords);
  writeJsonAtomicSync(indexFile, { ...emptyIndex(), ...index, version: 1 }, { backup: true });
  return entry;
}

export function removeCommitmentFromIndex(id, indexFile = defaultIndexFile()) {
  if (!id) return false;
  const { index } = readIndexSync(indexFile);
  const key = `commitment:${id}`;
  if (!(key in index.entries)) return false;
  delete index.entries[key];
  writeJsonAtomicSync(indexFile, { ...emptyIndex(), ...index, version: 1 }, { backup: true });
  return true;
}

export function syncCommitmentsBatchToIndex(commitments = [], indexFile = defaultIndexFile()) {
  const { index } = readIndexSync(indexFile);
  const liveIds = new Set();
  for (const c of commitments) {
    if (!c?.id) continue;
    liveIds.add(String(c.id));
    const key = `commitment:${c.id}`;
    const entry = buildCommitmentIndexEntry(c, index.entries[key]);
    index.entries[key] = entry;
    if (Array.isArray(c.keywords) && c.keywords.length) ensureSubjects(index, entry.keywords);
  }
  for (const k of Object.keys(index.entries)) {
    if (k.startsWith('commitment:') && !liveIds.has(k.slice(11))) delete index.entries[k];
  }
  writeJsonAtomicSync(indexFile, { ...emptyIndex(), ...index, version: 1 }, { backup: true });
}

export function buildWorkingIndexEntry(item, existing = null) {
  const id = String(item.id);
  const text = String(item.text ?? '').trim();
  const keywords = deriveKeywords(text, item.keywords?.length ? item.keywords : existing?.keywords, 'working');
  return {
    kind: 'working',
    id,
    workingKind: String(item.kind || 'open'),
    text,
    ref: item.ref ?? null,
    ...(Array.isArray(item.aliases) && item.aliases.length ? { aliases: item.aliases.slice(0, 12) } : {}),
    status: String(item.status || 'open'),
    keywords,
    context: String(item.context || existing?.context || text).trim().slice(0, 400),
    source: String(item.source || existing?.source || 'working-set.json'),
    confidence: String(item.confidence || existing?.confidence || 'verified'),
  };
}

export function syncWorkingItemToIndex(item, indexFile = defaultIndexFile()) {
  if (!item?.id) return null;
  const { index } = readIndexSync(indexFile);
  const key = `working:${item.id}`;
  const entry = buildWorkingIndexEntry(item, index.entries[key]);
  index.entries[key] = entry;
  // AC1: working:* entries NEVER add subjects to index.subjects.
  writeJsonAtomicSync(indexFile, { ...emptyIndex(), ...index, version: 1 }, { backup: true });
  return entry;
}

export function removeWorkingItemFromIndex(id, indexFile = defaultIndexFile()) {
  if (!id) return false;
  const { index } = readIndexSync(indexFile);
  const key = `working:${id}`;
  if (!(key in index.entries)) return false;
  delete index.entries[key];
  writeJsonAtomicSync(indexFile, { ...emptyIndex(), ...index, version: 1 }, { backup: true });
  return true;
}

export function syncWorkingBatchToIndex(items = [], indexFile = defaultIndexFile()) {
  const { index } = readIndexSync(indexFile);
  const liveIds = new Set();
  for (const w of items) {
    if (!w?.id) continue;
    liveIds.add(String(w.id));
    const key = `working:${w.id}`;
    const entry = buildWorkingIndexEntry(w, index.entries[key]);
    index.entries[key] = entry;
    // AC1: working:* entries NEVER add subjects to index.subjects.
  }
  for (const k of Object.keys(index.entries)) {
    if (k.startsWith('working:') && !liveIds.has(k.slice(8))) delete index.entries[k];
  }
  writeJsonAtomicSync(indexFile, { ...emptyIndex(), ...index, version: 1 }, { backup: true });
}

// ---------- S07: Capture Router, D3 learnSkills/learnFacts split, and S6 Canon Staging ----------

/** D3 locked defaults: learnSkills defaults false (operator-only), learnFacts defaults true. */
export function resolveCaptureSwitches(config = {}) {
  return {
    learnSkills: config?.learnSkills === true,
    learnFacts: config?.learnFacts !== false,
    memCaptureRouter: config?.memCaptureRouter !== false,
  };
}

/**
 * AC7 / Item 8 / F8: Normalizes ctxDeep.mcp shape ({} -> []) and performs the one-time idempotent
 * D3 migration flipping legacy learnSkills:true -> false (per standing rule f7399fb) with a visible notice.
 */
export function normalizeMemoryConfig(cfg, { logLine = null } = {}) {
  if (!cfg || typeof cfg !== 'object') return { changed: false, migratedLearnSkills: false, deepChanged: false, notice: null };
  const rawDeep = cfg.ctxDeep && typeof cfg.ctxDeep === 'object' ? cfg.ctxDeep : {};
  const normMcp = Array.isArray(rawDeep.mcp)
    ? [...new Set(rawDeep.mcp.map((s) => String(s ?? '').trim()).filter(Boolean))]
    : [];
  const deepChanged = !cfg.ctxDeep || typeof cfg.ctxDeep !== 'object' || !Array.isArray(rawDeep.mcp) || typeof rawDeep.secondBrain !== 'boolean';
  cfg.ctxDeep = {
    secondBrain: rawDeep.secondBrain === true,
    mcp: normMcp,
  };
  let migratedLearnSkills = false;
  let notice = null;
  if (cfg.d3LearnSkillsMigrated !== true && cfg.learnSkills === true) {
    cfg.learnSkills = false;
    cfg.d3LearnSkillsMigrated = true;
    migratedLearnSkills = true;
    notice = 'Auto-learning skills has been switched off (per standing rule f7399fb). Facts still learn normally; you can re-enable Learn skills anytime on the General page.';
    logLine?.('settings_migrated', { key: 'learnSkills', from: true, to: false, reason: 'D3/f7399fb' });
  }
  return { changed: deepChanged || migratedLearnSkills, migratedLearnSkills, deepChanged, notice };
}

const RECURRING_CUE_RE = /\b(?:every\s+\d*\s*(?:min|minute|minutes|hour|hours|day|days|week|weeks|weekday|weekdays|month|months|morning|evening|night)|daily|weekly|monthly|weekdays|on\s+(?:mondays?|tuesdays?|wednesdays?|thursdays?|fridays?|saturdays?|sundays?))\b/i;

function tokenOverlap(aText, bText) {
  const A = new Set([...unicodeWords(String(aText ?? ''), { stop: STOP })]);
  const B = new Set([...unicodeWords(String(bText ?? ''), { stop: STOP })]);
  if (!A.size || !B.size) return { shared: 0, overlap: 0, jaccard: 0 };
  let shared = 0;
  for (const w of A) if (B.has(w)) shared++;
  const union = A.size + B.size - shared;
  return {
    shared,
    overlap: shared / Math.min(A.size, B.size),
    jaccard: union ? shared / union : 0,
  };
}

/**
 * S07 Cross-Kind Capture Router: checks whether a candidate duplicates an item of another kind
 * (especially a recurring job being duplicated as a skill -> T09).
 */
export function routeCapture({ kind, candidate = {}, jobs = [], skills = [], facts = [], enabled = true } = {}) {
  if (!enabled) return { action: 'allow' };
  if (kind === 'skill') {
    const text = `${candidate.name ?? ''} ${candidate.description ?? ''} ${candidate.steps ?? ''}`;
    const kw = new Set((Array.isArray(candidate.keywords) ? candidate.keywords : []).map(normalizeKeyword).filter(Boolean));
    for (const j of Array.isArray(jobs) ? jobs : []) {
      const jobText = `${j.title ?? ''} ${j.brief ?? ''}`;
      const sim = tokenOverlap(text, jobText);
      const jobKw = new Set(deriveKeywords(jobText, j.keywords, 'routine'));
      let kwShared = 0;
      for (const k of kw) if (jobKw.has(k)) kwShared++;
      const recurring = Boolean(j.repeat) || RECURRING_CUE_RE.test(text);
      if (recurring && ((sim.shared >= 2 && sim.overlap >= 0.45) || (kwShared >= 1 && sim.shared >= 1))) {
        return {
          action: 'reject_existing_job',
          reason: `Matches existing scheduled job ${j.id} ("${j.title}"). Update the job instead of duplicating it as a skill.`,
          existingJob: j,
        };
      }
    }
  }
  return { action: 'allow' };
}

/** Built-in canonical policies (AC3 / Design 1A): seeded once without overwriting operator edits. */
export const BUILTIN_CANON_ENTRIES = [
  {
    id: 'agentops-v4-delegation-policy',
    intents: ['delegation_prompt'],
    keywords: ['agentops', 'delegation', 'brief', 'lane-brief', 'prompt-kit'],
    paths: [
      'C:\\Users\\ochak\\agentops\\briefs\\DELEGATION-BRIEF-v4.template.md',
      'C:\\Users\\ochak\\agentops\\briefs\\check-brief-v4.ps1',
      'C:\\Users\\ochak\\agentops\\briefs\\LANE-RULES-v2.md',
      'C:\\Users\\ochak\\agentops\\scripts\\lane-init.ps1',
      'C:\\Users\\ochak\\agentops\\scripts\\lane-test.ps1',
      'C:\\Users\\ochak\\agentops\\scripts\\lane-snap.ps1',
      'C:\\Users\\ochak\\agentops\\scripts\\lane-verify.ps1',
      'C:\\Users\\ochak\\agentops\\docs\\install-agentops-v4.1.ps1',
      'C:\\Users\\ochak\\agentops\\docs\\AGENTOPS-V4-GUIDEv4.1.md',
    ],
    templateSha256: '70F06F88D508',
    checkCommand: 'powershell -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "C:\\Users\\ochak\\agentops\\briefs\\check-brief-v4.ps1" "<brief>"',
    required: true,
    text: 'AgentOps v4.2 Delegation Brief Policy (LAW): Every delegated lane brief or agent prompt (Claude Code, Gemini NEON, Devin) MUST be built from C:\\Users\\ochak\\agentops\\briefs\\DELEGATION-BRIEF-v4.template.md (SHA256 70F06F88D508, includes Shell discipline), follow C:\\Users\\ochak\\agentops\\briefs\\LANE-RULES-v2.md, use lane-init.ps1 / lane-test.ps1 / lane-snap.ps1 / lane-verify.ps1, pass check-brief-v4.ps1 -> CANON OK before filing to Desktop\\PROMPTS\\<agent>\\ or copying to clipboard (exact UTF-8 ROUNDTRIP_EQUAL=True), and name effort level (Medium FIX / High DESIGN|REVIEW|RESEARCH). Guide & installer: C:\\Users\\ochak\\agentops\\docs\\AGENTOPS-V4-GUIDEv4.1.md & C:\\Users\\ochak\\agentops\\docs\\install-agentops-v4.1.ps1.',
  },
];

export function buildCanonIndexEntry(entry, existing = null) {
  const id = String(entry.id);
  const text = String(entry.text ?? '').trim();
  const keywords = deriveKeywords(text, entry.keywords?.length ? entry.keywords : existing?.keywords, 'canon');
  const paths = Array.isArray(entry.paths) ? entry.paths.map((p) => String(p)).filter(Boolean) : (Array.isArray(existing?.paths) ? existing.paths : []);
  const intents = Array.isArray(entry.intents) ? entry.intents.map((i) => String(i)).filter(Boolean) : (Array.isArray(existing?.intents) ? existing.intents : []);
  const checkCommand = String(entry.checkCommand || existing?.checkCommand || '').trim();
  const templateSha256 = String(entry.templateSha256 || existing?.templateSha256 || '').trim();
  const sha256 = String(entry.sha256 || existing?.sha256 || '').trim();
  const required = entry.required !== undefined ? Boolean(entry.required) : Boolean(existing?.required);
  return {
    kind: 'canon',
    id,
    text,
    keywords,
    ...(paths.length ? { paths } : {}),
    ...(intents.length ? { intents } : {}),
    ...(checkCommand ? { checkCommand } : {}),
    ...(templateSha256 ? { templateSha256 } : {}),
    ...(sha256 ? { sha256 } : {}),
    ...(required ? { required: true } : {}),
    context: String(entry.context || existing?.context || text).trim().slice(0, 400),
    source: String(entry.source || existing?.source || 'canon.json'),
    confidence: String(entry.confidence || existing?.confidence || 'verified'),
  };
}

export const defaultCanonFile = () => path.join(dataPaths().dir, 'canon.json');

export function loadCanonStaging(file) {
  if (!file || !existsSync(file)) return [];
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf8'));
    const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.entries) ? parsed.entries : []);
    return list.filter((e) => e && typeof e.id === 'string' && typeof e.text === 'string' && e.text.trim());
  } catch {
    return [];
  }
}

/** Reads the canonical Data/canon.json file when present; returns null if absent so parity never prunes manual canon entries. */
export function readCanonEntries(file = defaultCanonFile()) {
  if (!file || !existsSync(file)) return null;
  return loadCanonStaging(file);
}

/** Canonical writer for Data/canon.json: writes atomically and immediately syncs to knowledge-index.json via syncCanonEntriesToIndex. */
export function writeCanonEntries(entries = [], opts = {}) {
  const canonFile = typeof opts === 'string' ? opts : (opts?.canonFile || defaultCanonFile());
  const indexFile = typeof opts === 'object' && opts?.indexFile ? opts.indexFile : defaultIndexFile();
  const clean = (Array.isArray(entries) ? entries : []).filter((e) => e && typeof e.id === 'string' && typeof e.text === 'string' && e.text.trim());
  writeJsonAtomicSync(canonFile, { version: 1, entries: clean }, { backup: true });
  syncCanonEntriesToIndex(clean, indexFile);
  return clean;
}

/** Upserts a single canon entry into Data/canon.json and syncs to knowledge-index.json. */
export function upsertCanonEntry(entry, { canonFile = defaultCanonFile(), indexFile = defaultIndexFile(), overwrite = true } = {}) {
  if (!entry || typeof entry.id !== 'string' || !entry.id.trim() || typeof entry.text !== 'string' || !entry.text.trim()) {
    throw new Error('upsertCanonEntry requires id and non-empty text.');
  }
  const existing = readCanonEntries(canonFile) ?? [];
  const idx = existing.findIndex((e) => e.id === entry.id);
  if (idx >= 0) {
    if (!overwrite) return existing[idx];
    existing[idx] = { ...existing[idx], ...entry };
  } else {
    existing.push({ ...entry });
  }
  writeCanonEntries(existing, { canonFile, indexFile });
  return idx >= 0 ? existing[idx] : existing.at(-1);
}

/** Idempotent startup seed: adds missing built-in canon entries without EVER overwriting an operator-edited entry. */
export function ensureBuiltinCanon({ canonFile = defaultCanonFile(), indexFile = defaultIndexFile() } = {}) {
  const existing = readCanonEntries(canonFile) ?? [];
  const existingIds = new Set(existing.map((e) => e.id));
  const merged = existing.slice();
  let added = 0;
  for (const builtin of BUILTIN_CANON_ENTRIES) {
    if (existingIds.has(builtin.id)) continue;
    merged.push({ ...builtin });
    existingIds.add(builtin.id);
    added++;
  }
  if (added > 0 || !existsSync(canonFile)) {
    writeCanonEntries(merged, { canonFile, indexFile });
  } else if (merged.length > 0) {
    syncCanonEntriesToIndex(merged, indexFile);
  }
  return { added, total: merged.length, entries: merged };
}

export function syncCanonEntriesToIndex(entries = [], indexFile = defaultIndexFile()) {
  if (!Array.isArray(entries) || !entries.length) return [];
  const { index } = readIndexSync(indexFile);
  const synced = [];
  for (const raw of entries) {
    if (!raw?.id) continue;
    const key = `canon:${raw.id}`;
    const entry = buildCanonIndexEntry(raw, index.entries[key]);
    index.entries[key] = entry;
    ensureSubjects(index, entry.keywords);
    synced.push(entry);
  }
  if (synced.length) writeJsonAtomicSync(indexFile, { ...emptyIndex(), ...index, version: 1 }, { backup: true });
  return synced;
}

/** S12: Unconditionally syncs the tracked repo's codemap freshness pointer into canonical knowledge-index.json. */
export function buildCodemapIndexEntry(pointer) {
  const id = String(pointer.id || 'jarvis');
  const stale = Boolean(pointer.stale);
  const commit = String(pointer.commit || '');
  const head = String(pointer.head || '');
  const label = stale && commit && head ? `STALE (${commit} vs HEAD ${head})` : (commit ? `FRESH (${commit})` : 'MISSING');
  return {
    kind: 'codemap',
    id,
    commit,
    head,
    stale,
    label,
    dir: String(pointer.dir || ''),
    keywords: deriveKeywords('', pointer.keywords, 'codemap'),
    context: String(pointer.context || `Codemap pointer for ${id}: ${label}`).trim().slice(0, 400),
    source: String(pointer.source || 'codemap/latest.json'),
    confidence: stale ? 'disputed' : 'verified',
  };
}

export function syncCodemapPointerToIndex(pointer, indexFile = defaultIndexFile()) {
  if (!pointer || typeof pointer !== 'object') return null;
  const { index } = readIndexSync(indexFile);
  const entry = buildCodemapIndexEntry(pointer);
  index.entries[`codemap:${entry.id}`] = entry;
  // AC1: codemap:* entries NEVER add subjects to index.subjects.
  writeJsonAtomicSync(indexFile, { ...emptyIndex(), ...index, version: 1 }, { backup: true });
  return entry;
}

/** Sole canonical index writer helpers delegated to by knowledge.mjs. */
export function writeIndexOverlay(index, indexFile = defaultIndexFile()) {
  writeJsonAtomicSync(indexFile, { ...emptyIndex(), ...index, version: 1 }, { backup: true });
}

export function upsertIndexEntry(kind, entry, indexFile = defaultIndexFile()) {
  const { index } = readIndexSync(indexFile);
  const id = String(entry.id ?? `${kind}:${Date.now()}`);
  const keywords = (Array.isArray(entry.keywords) ? entry.keywords : []).map(normalizeKeyword).filter(Boolean);
  const next = {
    kind,
    ...entry,
    id,
    keywords: keywords.length ? keywords : [kind],
    source: String(entry.source || 'knowledge-overlay'),
    confidence: String(entry.confidence || 'verified'),
  };
  index.entries[`${kind}:${id}`] = next;
  ensureSubjects(index, next.keywords);
  writeJsonAtomicSync(indexFile, { ...emptyIndex(), ...index, version: 1 }, { backup: true });
  return next;
}

export function removeIndexEntry(kind, id, indexFile = defaultIndexFile()) {
  const { index } = readIndexSync(indexFile);
  const key = `${kind}:${id}`;
  if (!(key in index.entries)) return false;
  delete index.entries[key];
  writeJsonAtomicSync(indexFile, { ...emptyIndex(), ...index, version: 1 }, { backup: true });
  return true;
}

// ---------- Unconditional full parity reconciliation (no off-switch) ----------

/**
 * Reconciles live { facts, skills, jobs } against knowledge-index.json unconditionally.
 * - Rebuilds any missing or stale entries (preserving existing keywords/context where valid).
 * - Prunes orphaned entries pointing to deleted facts/skills/jobs.
 * - Preserves operator subject aliases[].
 * - Writes knowledge-index.json ONLY when drift or missing/corrupt index is detected (0 writes when clean).
 */
export function ensureIndexParity({
  facts = [],
  skills = [],
  jobs = [],
  commitments = null,
  workingItems = null,
  canonEntries = null,
  codemapPointer = null,
  indexFile = defaultIndexFile(),
  logLine = null,
} = {}) {
  const { index, missingOrCorrupt } = readIndexSync(indexFile);
  const expected = new Map();
  const managedPrefixes = ['fact:', 'memory:', 'skill:', 'job:', 'routine:'];

  for (const f of facts) {
    if (!f?.id) continue;
    const key = `fact:${f.id}`;
    expected.set(key, buildFactIndexEntry(f, index.entries[key] ?? index.entries[`memory:${f.id}`]));
  }
  for (const s of skills) {
    if (!s?.slug) continue;
    const key = `skill:${s.slug}`;
    expected.set(key, buildSkillIndexEntry(s, index.entries[key]));
  }
  for (const j of jobs) {
    if (!j?.id) continue;
    const key = `job:${j.id}`;
    expected.set(key, buildJobIndexEntry(j, index.entries[key] ?? index.entries[`routine:${j.id}`]));
  }
  if (Array.isArray(commitments)) {
    managedPrefixes.push('commitment:');
    for (const c of commitments) {
      if (!c?.id) continue;
      const key = `commitment:${c.id}`;
      expected.set(key, buildCommitmentIndexEntry(c, index.entries[key]));
    }
  }
  if (Array.isArray(workingItems)) {
    managedPrefixes.push('working:');
    for (const w of workingItems) {
      if (!w?.id) continue;
      const key = `working:${w.id}`;
      expected.set(key, buildWorkingIndexEntry(w, index.entries[key]));
    }
  }
  if (Array.isArray(canonEntries)) {
    managedPrefixes.push('canon:');
    for (const ce of canonEntries) {
      if (!ce?.id) continue;
      const key = `canon:${ce.id}`;
      expected.set(key, buildCanonIndexEntry(ce, index.entries[key]));
    }
  }
  if (codemapPointer && typeof codemapPointer === 'object') {
    managedPrefixes.push('codemap:');
    const cmEntry = buildCodemapIndexEntry(codemapPointer);
    expected.set(`codemap:${cmEntry.id}`, cmEntry);
  }

  let rebuilt = 0;
  let updated = 0;
  let pruned = 0;
  let dirty = missingOrCorrupt;
  const addsSubjects = (entry) => entry && entry.kind !== 'working' && entry.kind !== 'codemap'
    && !(entry.kind === 'commitment' && entry.keywords?.length === 1 && (entry.keywords[0] === 'commitment' || entry.keywords[0] === 'reminder'));

  // Rebuild missing or stale entries.
  for (const [key, entry] of expected) {
    const cur = index.entries[key];
    if (!cur) {
      index.entries[key] = entry;
      if (addsSubjects(entry)) ensureSubjects(index, entry.keywords);
      rebuilt++;
      dirty = true;
    } else if (!entriesEqual(cur, entry)) {
      index.entries[key] = entry;
      if (addsSubjects(entry)) ensureSubjects(index, entry.keywords);
      updated++;
      dirty = true;
    } else if (addsSubjects(entry)) {
      // Ensure every keyword exists in subjects without disturbing operator aliases[].
      const beforeKeys = Object.keys(index.subjects).length;
      ensureSubjects(index, entry.keywords);
      if (Object.keys(index.subjects).length !== beforeKeys) dirty = true;
    }
  }

  // Prune orphaned entries for managed store prefixes (preserve operator subjects & aliases[]).
  for (const key of Object.keys(index.entries)) {
    const managed = managedPrefixes.some((p) => key.startsWith(p));
    if (managed && !expected.has(key)) {
      delete index.entries[key];
      pruned++;
      dirty = true;
    }
  }

  // Prune orphan subjects that have 0 referencing entries, <=1 alias (not operator-curated), and no intent reference.
  const referencedNorms = new Set();
  for (const entry of Object.values(index.entries)) {
    if (!addsSubjects(entry)) continue;
    for (const kw of entry.keywords ?? []) referencedNorms.add(normalizeTriggerText(kw));
  }
  const intentReferencedNorms = new Set();
  for (const rule of Object.values(index.intents ?? {})) {
    for (const grp of rule?.requireGroups ?? []) for (const s of grp ?? []) intentReferencedNorms.add(normalizeTriggerText(s));
    for (const e of rule?.continuationEntities ?? []) intentReferencedNorms.add(normalizeTriggerText(e));
  }
  for (const [sk, sv] of Object.entries(index.subjects ?? {})) {
    const norm = normalizeTriggerText(sk);
    const curatedAliases = Array.isArray(sv?.aliases) && sv.aliases.length > 1;
    if (!referencedNorms.has(norm) && !curatedAliases && !intentReferencedNorms.has(norm)) {
      delete index.subjects[sk];
      dirty = true;
    }
  }

  if (dirty) {
    writeJsonAtomicSync(indexFile, { ...emptyIndex(), ...index, version: 1 }, { backup: true });
    logLine?.('mem_parity_repaired', { rebuilt, updated, pruned, missingIndex: missingOrCorrupt });
  }

  return {
    rebuilt,
    updated,
    pruned,
    missingIndex: missingOrCorrupt,
    repaired: dirty,
    totalEntries: expected.size,
  };
}

/**
 * Pre-prompt choke point: called unconditionally before every prompt is built.
 * - autoReload=false skips ONLY automatic reload of outside edits on store files.
 * - ensureIndexParity ALWAYS runs unconditionally regardless of autoReload or any setting.
 */
export function prepareTurnParity({
  autoReload = true,
  reloadConfig = null,
  reloadMemory = null,
  reloadJobs = null,
  reloadWorkingSet = null,
  listFacts = () => [],
  listSkills = () => [],
  listJobs = () => [],
  listCommitments = null,
  listWorkingItems = null,
  listCanonEntries = null,
  getCodemapPointer = null,
  indexFile = defaultIndexFile(),
  logLine = null,
} = {}) {
  const reloaded = [];
  if (autoReload !== false) {
    if (reloadConfig?.()) reloaded.push('settings');
    if (reloadMemory?.()) reloaded.push('memory');
    if (reloadJobs?.()) reloaded.push('jobs');
    if (reloadWorkingSet?.()) reloaded.push('working-set');
  }
  // Unconditional & unavoidable: index parity ALWAYS runs regardless of autoReload or any setting.
  const parity = ensureIndexParity({
    facts: listFacts(),
    skills: listSkills(),
    jobs: listJobs(),
    commitments: typeof listCommitments === 'function' ? listCommitments() : null,
    workingItems: typeof listWorkingItems === 'function' ? listWorkingItems() : null,
    canonEntries: typeof listCanonEntries === 'function' ? listCanonEntries() : null,
    codemapPointer: typeof getCodemapPointer === 'function' ? getCodemapPointer() : null,
    indexFile,
    logLine,
  });
  return { reloaded, ...parity };
}

/** Creates an (mtimeMs, size) reloader for settings.json (mutates `configObj` in place without writing to disk). */
export function createConfigReloader(configPath, configObj, { onReload = null } = {}) {
  let stamp = statStamp(configPath);
  return function reloadConfig({ force = false } = {}) {
    if (!force && configObj?.memAutoReload === false) return false;
    const next = statStamp(configPath);
    if (!force && !stampChanged(stamp, next)) return false;
    stamp = next;
    if (!next.exists) return false;
    try {
      const parsed = JSON.parse(readFileSync(configPath, 'utf8'));
      if (!parsed || typeof parsed !== 'object') return false;
      Object.assign(configObj, parsed);
      normalizeMemoryConfig(configObj);
      setAutoReloadEnabled(configObj.memAutoReload !== false);
      onReload?.(parsed);
      return true;
    } catch {
      return false;
    }
  };
}

/** Matches manual resync asks against the data-driven phrase list (English defaults, script-agnostic normalization). */
export function isResyncAsk(text, { assistantNames = ['jarvis'], extraPhrases = [] } = {}) {
  let s = String(text ?? '').normalize('NFKC').trim().toLowerCase();
  if (!s) return false;
  s = s.replace(/^[.,!?;:\s]+|[.,!?;:\s]+$/g, '');
  const names = assistantNames.map((n) => String(n ?? '').trim().toLowerCase()).filter(Boolean);
  for (const name of names) {
    const esc = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    s = s.replace(new RegExp(`^(?:hey\\s+|ok\\s+|okay\\s+)?${esc}[,:;\\s-]+`, 'i'), '').trim();
  }
  s = s.replace(/\s+/g, ' ');
  const phrases = [...RESYNC_PHRASES, ...(Array.isArray(extraPhrases) ? extraPhrases : [])]
    .map((p) => String(p ?? '').normalize('NFKC').trim().toLowerCase().replace(/\s+/g, ' '))
    .filter(Boolean);
  return phrases.includes(s);
}

/**
 * Two-phase manual resync (C08 contract):
 * - Phase 1 (<=150 ms target, 0 child processes, 0 network, 0 LLM calls):
 *   flushWrites -> force-reload local stores (read-only on store files) -> unconditional index parity ->
 *   clear liveBlocks -> switchboard status & corruption recovery report.
 * - Phase 2 (async, non-blocking, 10s hard cap):
 *   optional backgroundProbe() for git repos & live lane PIDs; silent if clean, calls onDrift(msg) only on drift.
 */
export async function runResync({
  flushWrites = null,
  reloadConfig = null,
  reloadMemory = null,
  reloadJobs = null,
  reloadWorkingSet = null,
  getRecoveryInfo = null,
  listFacts = () => [],
  listSkills = () => [],
  listJobs = () => [],
  listCommitments = null,
  listInflightPending = null,
  listWorkingItems = null,
  listCanonEntries = null,
  getCodemapPointer = null,
  clearLiveBlocks = null,
  config = {},
  indexFile = defaultIndexFile(),
  logLine = null,
  reconcileFn = reconcileState,
  reconcileRoots = null,
  reconcileNoTouch = null,
  reconcileNow = null,
  reconcileStatSync = null,
  reconcileMaxMs = 50,
  backgroundProbe = null,
  onDrift = null,
  phase2TimeoutMs = 10_000,
} = {}) {
  const t0 = performance.now();
  const beforeCounts = {
    facts: listFacts().length,
    rules: listFacts().filter((f) => f.rule === true).length,
    skills: listSkills().length,
    jobs: listJobs().length,
  };

  if (flushWrites) await flushWrites();

  const reloaded = [];
  if (reloadConfig?.({ force: true })) reloaded.push('settings.json');
  if (reloadMemory?.({ force: true })) reloaded.push('memory.json');
  if (reloadJobs?.({ force: true })) reloaded.push('jobs.json');
  if (reloadWorkingSet?.({ force: true })) reloaded.push('working-set.json');

  const factsNow = listFacts();
  const skillsNow = listSkills();
  const jobsNow = listJobs();
  const commitmentsNow = typeof listCommitments === 'function' ? listCommitments() : null;
  const inflightNow = typeof listInflightPending === 'function' ? listInflightPending() : [];
  const afterCounts = {
    facts: factsNow.length,
    rules: factsNow.filter((f) => f.rule === true).length,
    skills: skillsNow.length,
    jobs: jobsNow.length,
  };

  const parity = ensureIndexParity({
    facts: factsNow,
    skills: skillsNow,
    jobs: jobsNow,
    commitments: commitmentsNow,
    workingItems: typeof listWorkingItems === 'function' ? listWorkingItems() : null,
    canonEntries: typeof listCanonEntries === 'function' ? listCanonEntries() : null,
    codemapPointer: typeof getCodemapPointer === 'function' ? getCodemapPointer() : null,
    indexFile,
    logLine,
  });

  clearLiveBlocks?.();

  // Phase 1 disk reality check (C08/S05): <=20 stats, <=50ms, 0 child procs, 0 network, strict no-touch guard.
  const reconT0 = performance.now();
  const reconciliation = (commitmentsNow || inflightNow.length)
    ? (reconcileFn ?? reconcileState)({
      mode: config?.ctxReconcile || 'on',
      commitments: commitmentsNow ?? [],
      inflightPending: inflightNow,
      roots: reconcileRoots ?? config?.ctxReconcileRoots,
      noTouch: reconcileNoTouch ?? config?.ctxNoTouch,
      maxMs: reconcileMaxMs,
      ...(reconcileNow != null ? { now: reconcileNow } : {}),
      ...(reconcileStatSync ? { statSync: reconcileStatSync } : {}),
      logLine,
    })
    : { skipped: true, shadow: false, commitments: [], disputed: [], visibleDisputed: [], unverified: [], missingFiles: [], statsUsed: 0 };
  const reconcileMs = performance.now() - reconT0;

  const recovered = getRecoveryInfo?.() ?? null;
  const switchesOff = [];
  if (config?.ctxLayers !== 'on') switchesOff.push('ctxLayers: off (Settings -> Memory -> Context layers)');
  if (config?.ledger === false) switchesOff.push('ledger: false (Settings -> General)');
  if (config?.memAutoReload === false) switchesOff.push('memAutoReload: false (automatic outside-edit reload off; parity still active)');

  const fmtDelta = (after, before, label) => {
    const d = after - before;
    return d === 0 ? `${after} ${label}` : `${after} ${label} (${d > 0 ? `+${d}` : d})`;
  };

  const lines = [
    `Resynced local state (${reloaded.length ? `reloaded ${reloaded.join(', ')}` : 'all stores current'}): ${fmtDelta(afterCounts.rules, beforeCounts.rules, 'rules')}, ${fmtDelta(afterCounts.facts, beforeCounts.facts, 'facts')}, ${fmtDelta(afterCounts.skills, beforeCounts.skills, 'skills')}, ${fmtDelta(afterCounts.jobs, beforeCounts.jobs, 'jobs')}.`,
    parity.rebuilt || parity.pruned || parity.updated
      ? `Index parity repaired: +${parity.rebuilt} rebuilt, -${parity.pruned} pruned${parity.updated ? `, ~${parity.updated} updated` : ''}.`
      : `Index parity clean (${parity.totalEntries} entries).`,
  ];

  if (reconciliation.visibleDisputed?.length) {
    const shown = reconciliation.visibleDisputed
      .slice(0, 5)
      .map((d) => `${d.id}: "${d.text}" (${d.why})`)
      .join('; ');
    const extra = reconciliation.visibleDisputed.length > 5 ? ` (+${reconciliation.visibleDisputed.length - 5} more)` : '';
    lines.push(`Disputed "done" items on disk (${reconciliation.visibleDisputed.length}): ${shown}${extra}.`);
  }
  if (reconciliation.missingFiles?.length) {
    const shown = reconciliation.missingFiles.slice(0, 5).map((m) => m.path).join(', ');
    lines.push(`Missing claimed files from cut requests (${reconciliation.missingFiles.length}): ${shown}.`);
  }
  if (recovered?.aside || recovered?.restoredFromBackup) {
    lines.push(
      `Warning: corrupt ${path.basename(recovered.file || 'memory.json')} was preserved as ${path.basename(recovered.aside || 'backup')} and restored from backup.`,
    );
  }
  if (switchesOff.length) {
    lines.push(`Protective switches currently off: ${switchesOff.join('; ')}. Re-enable in Settings -> Memory or say "turn on context layers".`);
  }
  if (backgroundProbe) {
    lines.push('Checking git repos & live lane PIDs in the background…');
  }

  const phase1Ms = performance.now() - t0;
  const summary = lines.join('\n');
  logLine?.('mem_resync', {
    phase1Ms: Math.round(phase1Ms),
    reconcileMs: Math.round(reconcileMs),
    disputed: reconciliation.visibleDisputed?.length ?? 0,
    reloaded,
    parity,
    switchesOff: switchesOff.length,
  });

  let phase2Promise = Promise.resolve({ drift: false, message: '' });
  if (backgroundProbe) {
    phase2Promise = Promise.race([
      Promise.resolve().then(() => backgroundProbe()),
      new Promise((resolve) => {
        const timer = setTimeout(() => resolve({ drift: false, timedOut: true, message: '' }), phase2TimeoutMs);
        timer.unref?.();
      }),
    ])
      .then((res) => {
        if (res?.drift && res?.message) onDrift?.(res.message, res);
        return res ?? { drift: false, message: '' };
      })
      .catch((e) => {
        logLine?.('mem_resync_phase2_err', { error: String(e?.message ?? e) });
        return { drift: false, error: String(e?.message ?? e) };
      });
  }

  return {
    phase1Ms,
    reconcileMs,
    summary,
    reloaded,
    diffs: {
      facts: afterCounts.facts - beforeCounts.facts,
      rules: afterCounts.rules - beforeCounts.rules,
      skills: afterCounts.skills - beforeCounts.skills,
      jobs: afterCounts.jobs - beforeCounts.jobs,
    },
    parity,
    reconciliation,
    switchesOff,
    recovered,
    phase2Promise,
  };
}
