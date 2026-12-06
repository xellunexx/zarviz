// Pending review queue for things Jarvis thinks may be worth keeping. Automatic learning writes here only;
// trusted memory (Skills or memory.json) changes when the operator confirms an item here, or asks explicitly in chat.
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DIR, readJson, writeJson } from './store.mjs';
import { listSkills, readSkill, saveSkill, slugOf } from './skills.mjs';
import { addFact, forgetFact, listFacts, pinRule as storePinRule, setFactConfidence, supersedeFact, unpinRule as storeUnpinRule } from './store.mjs';
import { removeKnowledgeEntry, upsertKnowledgeEntry, validateEntry } from './knowledge.mjs';
import { removeWorkingItemFromIndex, routeCapture, upsertCanonEntry } from './memunify.mjs';
import { removeJob } from './jobs.mjs';
import { closeWorkingItem } from './workingset.mjs';
import { canonicalTextKey, normalizeWordsText, unicodeWords } from './textnorm.mjs';

export const PENDING_DIR = path.join(DIR, 'pending');
const KINDS = new Set(['skill', 'fact', 'canon', 'cleanup']);
const clamp = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const norm = (s) => normalizeWordsText(clamp(s, 2000)) || clamp(s, 2000).normalize('NFKC').toLowerCase();
const legacyNorm = (s) => clamp(s, 2000).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const legacyTombstoneCompatible = (s) => {
  if (!legacyNorm(s)) return false;
  const letters = clamp(s, 2000).normalize('NFKC').match(/\p{L}/gu) ?? [];
  let accentedLatin = 0;
  for (const ch of letters) {
    if (/^[a-z]$/i.test(ch)) continue;
    if (!/^\p{Script=Latin}$/u.test(ch)) return false;
    accentedLatin++;
  }
  return letters.length === 0 || accentedLatin / letters.length <= 0.1;
};
const STOP_GENERIC = new Set(
  'the a an and or but to of in on at for with is are was were be it this that my me i you your his her its our their what how when where why can do does just like about from have has had will would should could not no yes so if then than'.split(' '),
);

const NUMERIC_WORDS = [
  [/\btenfold\b/gi, '10x'],
  [/\bfivefold\b/gi, '5x'],
  [/\bfourfold\b/gi, '4x'],
  [/\bthreefold\b/gi, '3x'],
  [/\btwofold\b/gi, '2x'],
  [/\bhundredfold\b/gi, '100x'],
  [/\bzero\b/gi, '0'],
  [/\bone\b/gi, '1'],
  [/\btwo\b/gi, '2'],
  [/\bthree\b/gi, '3'],
  [/\bfour\b/gi, '4'],
  [/\bfive\b/gi, '5'],
  [/\bsix\b/gi, '6'],
  [/\bseven\b/gi, '7'],
  [/\beight\b/gi, '8'],
  [/\bnine\b/gi, '9'],
  [/\bten\b/gi, '10'],
];

function normalizeNumericWords(text) {
  let out = String(text ?? '');
  for (const [re, rep] of NUMERIC_WORDS) out = out.replace(re, rep);
  return out;
}

function contentWordSet(text) {
  const normText = normalizeNumericWords(text);
  const filtered = new Set([...unicodeWords(normText, { stop: STOP_GENERIC })].filter((w) => w.length >= 3 || /^\d+x?$/.test(w)));
  if (filtered.size >= 3) return filtered;
  return new Set([...unicodeWords(normText)]);
}

/** C01 Calibrated Dedupe scoring: exact block + Jaccard >= 0.80 block + calibrated warn band. */
export function scoreDedupe(a, b, { kind = 'fact' } = {}) {
  const keyA = canonicalTextKey(a);
  const keyB = canonicalTextKey(b);
  const A = contentWordSet(a);
  const B = contentWordSet(b);
  if (!A.size || !B.size) {
    const exact = Boolean(keyA && keyA === keyB);
    return { shared: 0, overlap: exact ? 1 : 0, jaccard: exact ? 1 : 0, decision: exact ? 'block' : 'allow' };
  }
  let shared = 0;
  for (const w of A) if (B.has(w)) shared++;
  const overlap = shared / Math.min(A.size, B.size);
  const union = A.size + B.size - shared;
  const jaccard = union ? shared / union : 0;

  if (keyA && keyA === keyB) return { shared, overlap: 1, jaccard: 1, decision: 'block' };
  if (kind === 'skill') {
    if (jaccard >= 0.80) return { shared, overlap, jaccard, decision: 'block' };
    if (shared >= 3 && overlap >= 0.65 && jaccard >= 0.50) return { shared, overlap, jaccard, decision: 'warn' };
    return { shared, overlap, jaccard, decision: 'allow' };
  }
  if (kind === 'job') {
    if (overlap >= 0.70) return { shared, overlap, jaccard, decision: 'warn' };
    return { shared, overlap, jaccard, decision: 'allow' };
  }
  if (jaccard >= 0.80) return { shared, overlap, jaccard, decision: 'block' };
  if (shared >= 3 && overlap >= 0.60 && jaccard >= 0.45) return { shared, overlap, jaccard, decision: 'warn' };
  return { shared, overlap, jaccard, decision: 'allow' };
}

const DEFAULT_POS_POLARITY = ['always', 'must', 'enable', 'enabled', 'allow', 'allowed', 'keep', 'use', 'run'];
const DEFAULT_NEG_POLARITY = ['never', "don't", 'do not', 'disable', 'disabled', 'forbid', 'forbidden', 'stop', 'remove', 'no longer', 'gone'];
const ANCHOR_VALUE_RE = /\b(port|timeout|limit|cap|version|hours?|hrs?|minutes?|mins?|days?|seconds?|secs?|mb|gb|kb)\s*(?:is|at|=|:|to|of)?\s*(\d+(?:\.\d+)?)\b|\b(\d+(?:\.\d+)?)\s*(hours?|hrs?|minutes?|mins?|days?|seconds?|secs?|mb|gb|kb)\b/gi;

function extractPolarity(text, extraPairs = []) {
  const lower = String(text ?? '').normalize('NFKC').toLowerCase();
  const posList = [...DEFAULT_POS_POLARITY, ...extraPairs.map((p) => String(p?.[0] ?? '').toLowerCase()).filter(Boolean)];
  const negList = [...DEFAULT_NEG_POLARITY, ...extraPairs.map((p) => String(p?.[1] ?? '').toLowerCase()).filter(Boolean)];
  const hasToken = (list) => list.some((tok) => new RegExp(`(?:^|[^\\p{L}\\p{N}])${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:$|[^\\p{L}\\p{N}])`, 'u').test(lower));
  const pos = hasToken(posList);
  const neg = hasToken(negList);
  let stripped = lower;
  for (const tok of [...posList, ...negList]) {
    stripped = stripped.replace(new RegExp(`(?:^|[^\\p{L}\\p{N}])${tok.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=$|[^\\p{L}\\p{N}])`, 'gu'), ' ');
  }
  return { pos, neg, stripped };
}

function extractAnchorValues(text) {
  const map = new Map();
  const s = String(text ?? '');
  for (const m of s.matchAll(ANCHOR_VALUE_RE)) {
    const unit = (m[1] || m[4] || '').toLowerCase().replace(/s$/, '');
    const val = m[2] || m[3] || '';
    if (unit && val) map.set(unit, val);
  }
  return map;
}

/** C02 Stage-1 Deterministic Contradiction Detector (polarity opposition + anchor value mismatch). */
export function detectContradictions(candidate, existingFacts = [], { extraPolarityPairs = [] } = {}) {
  const candText = String(candidate?.text ?? '').trim();
  if (!candText) return null;
  const candKw = new Set((Array.isArray(candidate?.keywords) ? candidate.keywords : []).map((k) => String(k).toLowerCase()));
  const candPol = extractPolarity(candText, extraPolarityPairs);
  const candAnchors = extractAnchorValues(candText);

  const conflictIds = [];
  const conflicts = [];
  let reason = null;

  for (const f of Array.isArray(existingFacts) ? existingFacts : []) {
    if (!f?.id || f.confidence === 'replaced') continue;
    const fKw = new Set((Array.isArray(f.keywords) ? f.keywords : []).map((k) => String(k).toLowerCase()));
    let sharedKw = false;
    for (const k of candKw) if (fKw.has(k)) { sharedKw = true; break; }
    const baseScore = scoreDedupe(candText, f.text);
    if (!sharedKw && !(baseScore.shared >= 2 && baseScore.overlap >= 0.45)) continue;

    // (a) Polarity opposition
    const fPol = extractPolarity(f.text, extraPolarityPairs);
    const strippedScore = scoreDedupe(candPol.stripped, fPol.stripped);
    const oppositePolarity = (candPol.pos && fPol.neg && !candPol.neg) || (candPol.neg && fPol.pos && !fPol.neg);
    if (oppositePolarity && strippedScore.overlap >= 0.45 && strippedScore.shared >= 2) {
      conflictIds.push(f.id);
      conflicts.push({ id: f.id, text: f.text, reason: 'polarity' });
      reason ??= 'polarity';
      continue;
    }

    // (b) Value mismatch on shared anchor token (e.g. port 7200 vs 7300, 6 hours vs 24 hours)
    const fAnchors = extractAnchorValues(f.text);
    let valueMismatch = false;
    for (const [unit, val] of candAnchors.entries()) {
      if (fAnchors.has(unit) && fAnchors.get(unit) !== val) {
        valueMismatch = true;
        break;
      }
    }
    if (valueMismatch && baseScore.overlap >= 0.45 && baseScore.shared >= 2) {
      conflictIds.push(f.id);
      conflicts.push({ id: f.id, text: f.text, reason: 'value_mismatch' });
      reason ??= 'value_mismatch';
    }
  }

  // Merge Stage-2 LLM contradicts[] hints if present and valid.
  if (Array.isArray(candidate?.contradicts)) {
    const byId = new Map((existingFacts ?? []).map((f) => [f.id, f]));
    for (const cid of candidate.contradicts) {
      const f = byId.get(cid);
      if (f && f.confidence !== 'replaced' && !conflictIds.includes(f.id)) {
        conflictIds.push(f.id);
        conflicts.push({ id: f.id, text: f.text, reason: 'model_contradiction' });
        reason ??= 'model_contradiction';
      }
    }
  }

  if (!conflictIds.length) return null;
  return { conflictIds, conflicts, reason, confidence: 'disputed' };
}

const words = (s) => unicodeWords(s);
const similarity = (a, b) => {
  const A = words(a), B = words(b);
  if (!A.size || !B.size) return 0;
  let both = 0; for (const w of A) if (B.has(w)) both++;
  return both / Math.max(A.size, B.size);
};
const skillText = (x) => `${x.name ?? ''}\n${x.description ?? ''}\n${x.steps ?? ''}`;
const factText = (x) => x.text ?? '';
const labelOf = (item) => item.kind === 'skill' ? item.name : item.text;
const idOf = () => `q${Date.now().toString(36)}${randomBytes(3).toString('hex')}`;

/** Whether these words explicitly ask for memory/review keeping. Ordinary uses of "save", "remember" or "queue"
 *  (save the document, remember the milk, the print queue) are not consent. */
export const explicitMemoryAsk = (text) => /(?:\bqueue\s+(?:this|that)\b|\bsave\s+(?:this|that)\s+as\s+(?:a\s+)?(?:skill|rule|fact)\b|\bremember\s+(?:this|that)\b|\bmake\s+(?:this|that)\s+(?:a\s+)?rule\b)/i.test(String(text ?? ''));

/** Written work may be reviewed; voice only when the whole spoken turn explicitly asked to queue/save/remember it.
 *  `on` is the Learn Skills switch: off means no automatic candidates at all. */
export function mayQueueSource({ byVoice = false, text = '', on = true } = {}) {
  if (!on) return false;
  if (!byVoice) return true;
  return explicitMemoryAsk(text);
}

const messageText = (content) => typeof content === 'string' ? content : Array.isArray(content) ? content.filter((p) => p?.type === 'text').map((p) => p.text ?? '').join('\n') : '';

/** The messages a memory/fact reader may see. A user turn without provenance is unsafe; a voice turn needs an explicit
 *  memory ask in its whole text. When a user turn is blocked, the assistant/tool messages belonging to it go with it. */
export function filterReviewableTurns(messages, sourceOf = () => null) {
  const out = [];
  let include = false;
  for (const m of messages ?? []) {
    if (m?.role === 'user') {
      const source = sourceOf(m);
      include = source?.byVoice === false || (source?.byVoice === true && explicitMemoryAsk(messageText(m.content)));
    }
    if (include) out.push(m);
  }
  return out;
}

/** The exact typed or spoken ask that opens the review queue on demand. */
export const isShowQueueAsk = (text) => /^\s*(?:show|open)(?:\s+me)?(?:\s+the)?(?:\s+review)?\s+queue\s*[.!?]?\s*$/i.test(String(text ?? ''));

// The production queue is used by tools that know nothing about Sidekick's logger. Audit lines therefore use the
// same ~/Jarvis/Data/logs/YYYY-MM-DD.log files directly; tests can still inject their own logger.
const reviewLog = (kind, data) => {
  const at = new Date(), day = at.toLocaleDateString('en-CA');
  const line = `${at.toISOString()} ${kind} ${typeof data === 'string' ? data : JSON.stringify(data)}\n`;
  const dir = path.join(DIR, 'logs');
  fs.mkdir(dir, { recursive: true, mode: 0o700 }).then(() => fs.appendFile(path.join(dir, `${day}.log`), line, { mode: 0o600 })).catch(() => {});
};

/** One queue on disk. kind: 'skill' or 'fact'. The item keeps provenance: turn, timestamp, why and source. */
export function createReviewQueue({
  dir = PENDING_DIR,
  existingSkills = listSkills,
  existingFacts = listFacts,
  existingJobs = () => [],
  routeCaptureEnabled = () => true,
  keepConfirmed = true,
  readExistingSkill = readSkill,
  confirmSkill = saveSkill,
  confirmFact = addFact,
  removeFact = forgetFact,
  supersedeOldFact = supersedeFact,
  markFactConfidence = setFactConfidence,
  confirmCanon = (entry) => upsertCanonEntry(entry),
  closeWorking = (id) => closeWorkingItem(id, { reason: 'migration-confirmed' }),
  pruneClosedWorking = (id) => removeWorkingItemFromIndex(id),
  archiveJob = (id) => removeJob(id),
  pruneMemorySink = null,
  pinRule = (id, flag) => (flag ? storePinRule(id) : storeUnpinRule(id)),
  confidenceEnabled = () => true,
  log = reviewLog,
  now = () => Date.now(),
} = {}) {
  let getExistingJobs = existingJobs;
  let getRouteCaptureEnabled = routeCaptureEnabled;
  let getConfidenceEnabled = confidenceEnabled;
  let doConfirmCanon = confirmCanon;
  let doCloseWorking = closeWorking;
  let doPruneClosedWorking = pruneClosedWorking;
  let doArchiveJob = archiveJob;
  let doPruneMemorySink = pruneMemorySink;
  let doPinRule = pinRule;
  function configure(opts = {}) {
    if (typeof opts.existingJobs === 'function') getExistingJobs = opts.existingJobs;
    if (typeof opts.routeCaptureEnabled === 'function') getRouteCaptureEnabled = opts.routeCaptureEnabled;
    if (typeof opts.confidenceEnabled === 'function') getConfidenceEnabled = opts.confidenceEnabled;
    if (typeof opts.confirmCanon === 'function') doConfirmCanon = opts.confirmCanon;
    if (typeof opts.closeWorking === 'function') doCloseWorking = opts.closeWorking;
    if (typeof opts.pruneClosedWorking === 'function') doPruneClosedWorking = opts.pruneClosedWorking;
    if (typeof opts.archiveJob === 'function') doArchiveJob = opts.archiveJob;
    if (typeof opts.pruneMemorySink === 'function') doPruneMemorySink = opts.pruneMemorySink;
    if (typeof opts.pinRule === 'function') doPinRule = opts.pinRule;
  }
  const dirOf = (kind) => (kind === 'canon' || kind === 'cleanup') ? path.join(dir, kind) : path.join(dir, kind === 'skill' ? 'skills' : 'facts');
  const fileOf = (kind, id) => path.join(dirOf(kind), `${id}.json`);
  const tombFile = path.join(dir, 'denied.json');
  const tombKey = (kind, candidate) => createHash('sha256').update(`${kind}:${norm(kind === 'skill' ? skillText(candidate) : factText(candidate))}`).digest('hex').slice(0, 24);
  const legacyTombKey = (kind, candidate) => createHash('sha256').update(`${kind}:${legacyNorm(kind === 'skill' ? skillText(candidate) : factText(candidate))}`).digest('hex').slice(0, 24);
  const tombstones = () => new Set(readJson(tombFile)?.keys ?? []);
  const addTombstone = async (kind, candidate) => {
    const keys = [...tombstones(), tombKey(kind, candidate)].slice(-500);
    await writeJson(tombFile, { version: 1, keys });
  };
  const readItem = (file, kind) => {
    const j = readJson(file);
    return j?.version === 1 && j.kind === kind && typeof j.id === 'string' ? j : null;
  };
  function list() {
    const out = [];
    for (const kind of KINDS) {
      let names = [];
      try { names = readdirSync(dirOf(kind)).filter((n) => n.endsWith('.json')); } catch {}
      for (const n of names) {
        const item = readItem(path.join(dirOf(kind), n), kind);
        if (item) out.push(item);
      }
    }
    return out.sort((a, b) => a.createdAt - b.createdAt);
  }
  const duplicateOf = (kind, candidate) => {
    const mine = kind === 'skill' ? skillText(candidate) : factText(candidate);
    const nearSkill = (other) => norm(mine) === norm(other) || similarity(mine, other) >= 0.72;
    if (kind === 'skill') {
      const slug = slugOf(candidate.name);
      const same = slug ? existingSkills().find((s) => s.slug === slug) : null;
      if (same) {
        const current = readExistingSkill(same.slug ?? same.name);
        const currentText = current ? `${current.name}\n${current.description}\n${current.steps}` : `${same.name}\n${same.description}`;
        if (norm(mine) === norm(currentText)) return { block: true, where: 'skill', name: candidate.name };
      } else {
        for (const s of existingSkills()) if (nearSkill(`${s.name}\n${s.description}`)) return { block: true, where: 'skill', name: s.name };
      }
      for (const q of list()) if (q.kind === kind && nearSkill(skillText(q))) return { block: true, where: 'queue', name: labelOf(q) };
      return null;
    }
    // Facts use C01 calibrated dedupe: block exact or jaccard >= 0.80; warn possible duplicate in [0.45..0.80) with overlap >= 0.60 & >= 3 shared.
    let warnMatch = null;
    for (const f of existingFacts()) {
      if (f.confidence === 'replaced') continue;
      const sc = scoreDedupe(mine, f.text, { kind: 'fact' });
      if (sc.decision === 'block') return { block: true, where: 'fact', id: f.id, name: f.text, score: sc };
      if (sc.decision === 'warn' && !warnMatch) warnMatch = { block: false, where: 'fact', id: f.id, text: f.text, name: f.text, score: sc };
    }
    for (const q of list()) {
      if (q.kind !== 'fact') continue;
      const sc = scoreDedupe(mine, factText(q), { kind: 'fact' });
      if (sc.decision === 'block') return { block: true, where: 'queue', id: q.id, name: labelOf(q), score: sc };
    }
    return warnMatch;
  };
  async function queue(kind, candidate, meta = {}) {
    if (!KINDS.has(kind)) throw new Error(`unknown review kind ${kind}`);
    const keywords = Array.isArray(candidate.keywords) ? candidate.keywords.map((k) => String(k).trim().toLowerCase()).filter(Boolean) : [];
    const clean = kind === 'skill'
      ? { name: clamp(candidate.name, 60), description: clamp(candidate.description, 200), steps: String(candidate.steps ?? '').trim(), keywords,
          ...(Array.isArray(candidate.paths) ? { paths: candidate.paths.map((x) => String(x)).filter(Boolean) } : {}),
          ...(candidate.project ? { project: clamp(candidate.project, 120) } : {}), ...(candidate.howToSummary ? { howToSummary: clamp(candidate.howToSummary, 240) } : {}),
          ...(candidate.context ? { context: clamp(candidate.context, 400) } : {}), ...(candidate.confidence ? { confidence: candidate.confidence } : {}) }
      : kind === 'canon'
        ? {
          canonId: String(candidate.canonId || candidate.id || '').trim(),
          text: String(candidate.text ?? '').trim(),
          keywords: keywords.length ? keywords : ['canon'],
          ...(Array.isArray(candidate.paths) ? { paths: candidate.paths.map(String) } : {}),
          ...(Array.isArray(candidate.intents) ? { intents: candidate.intents.map(String) } : {}),
          ...(candidate.templateSha256 ? { templateSha256: String(candidate.templateSha256) } : {}),
          ...(candidate.checkCommand ? { checkCommand: String(candidate.checkCommand) } : {}),
          ...(candidate.required !== undefined ? { required: Boolean(candidate.required) } : {}),
          context: clamp(candidate.context || candidate.text || '', 400),
        }
        : kind === 'cleanup'
          ? {
            text: clamp(candidate.text, 240),
            action: String(candidate.action || '').trim(),
            targetId: String(candidate.targetId || '').trim(),
            ...(candidate.replaceWithId ? { replaceWithId: String(candidate.replaceWithId).trim() } : {}),
            ...(candidate.expiresAt != null ? { expiresAt: Number(candidate.expiresAt) } : {}),
            ...(candidate.meta && typeof candidate.meta === 'object' ? { meta: candidate.meta } : {}),
            keywords: keywords.length ? keywords : ['cleanup'],
            context: clamp(candidate.context || candidate.text || '', 400),
          }
          : { text: clamp(candidate.text, 240), keywords,
              ...(candidate.memoryType ? { memoryType: candidate.memoryType } : {}), ...(candidate.context ? { context: clamp(candidate.context, 400) } : {}),
              ...(candidate.confidence ? { confidence: candidate.confidence } : {}),
              ...(candidate.expiresAt != null ? { expiresAt: Number(candidate.expiresAt) } : {}),
              ...(typeof candidate.replaces === 'string' ? { replaces: candidate.replaces } : {}), ...(candidate.rule === true ? { rule: true } : {}) };
    const routed = (kind === 'skill' || kind === 'fact')
      ? routeCapture({
        kind,
        candidate: clean,
        jobs: getExistingJobs(),
        skills: existingSkills(),
        facts: existingFacts(),
        enabled: getRouteCaptureEnabled(),
      })
      : { action: 'allow' };
    if (routed.action === 'reject_existing_job') {
      log('review_duplicate_job', { kind, name: labelOf(clean), jobId: routed.existingJob?.id, at: new Date(now()).toISOString() });
      return { status: 'duplicate_job', reason: routed.reason, existingJob: routed.existingJob };
    }
    let validationError = null;
    if (kind === 'canon') {
      if (!clean.canonId || !clean.text) {
        if (meta.allowIncomplete !== true) throw new Error('Canon entry needs canonId and text.');
        validationError = 'Canon entry needs canonId and text.';
      }
    } else if (kind === 'cleanup') {
      if (!clean.action || !clean.targetId) {
        if (meta.allowIncomplete !== true) throw new Error('Cleanup card needs action and targetId.');
        validationError = 'Cleanup card needs action and targetId.';
      }
    } else {
      try { validateEntry(kind, clean); } catch (e) {
        if (meta.allowIncomplete !== true) throw e;
        validationError = String(e?.message ?? e);
      }
    }
    const candidateText = kind === 'skill' ? skillText(clean) : factText(clean);
    const newDeniedKey = tombKey(kind, clean);
    const legacyDeniedKey = legacyTombstoneCompatible(candidateText) ? legacyTombKey(kind, clean) : null;
    const denied = tombstones();
    const via = (legacyDeniedKey && denied.has(legacyDeniedKey)) ? 'legacy' : denied.has(newDeniedKey) ? 'new' : null;
    if (via) {
      log('review_denied_repeat', { kind, name: labelOf(clean), via, at: new Date(now()).toISOString() });
      return { status: 'denied', denied: true };
    }
    // C02 Contradiction detection runs BEFORE C01 block so opposing facts ("always X" vs "never X", port 7200 vs 7300)
    // are ALWAYS surfaced as a side-by-side disputed clash card, never silently dropped as duplicates.
    const clash = (kind === 'fact' && getConfidenceEnabled())
      ? detectContradictions({ ...clean, contradicts: candidate.contradicts }, existingFacts())
      : null;

    const dupe = (clash || kind === 'canon' || kind === 'cleanup') ? null : duplicateOf(kind, clean);
    if (dupe?.block) {
      log('review_duplicate', { kind, name: labelOf(clean), matched: dupe.name, where: dupe.where, at: new Date(now()).toISOString() });
      return { status: 'duplicate', duplicate: dupe };
    }
    const item = {
      version: 1,
      id: idOf(),
      kind,
      ...clean,
      ...(dupe && !dupe.block ? { possibleDuplicate: { id: dupe.id, text: dupe.text, score: dupe.score } } : {}),
      ...(clash ? { conflictIds: clash.conflictIds, conflicts: clash.conflicts, conflictReason: clash.reason, confidence: 'disputed' } : {}),
      ...(validationError ? { incomplete: true, missingMetadata: validationError } : {}),
      turn: meta.turn ?? null,
      why: meta.why ?? null,
      source: meta.source ?? 'unknown',
      createdAt: now(),
    };
    await writeJson(fileOf(kind, item.id), item);
    log('review_queued', { kind, id: item.id, name: labelOf(item), source: item.source });
    return { status: 'queued', item };
  }
  function find(id) {
    const item = list().find((x) => x.id === id);
    return item ? { item, file: fileOf(item.kind, item.id) } : null;
  }
  async function confirm(id, { rule = false, mode = 'confirm', replaceId = null } = {}) {
    const found = find(id);
    if (!found) return { ok: false, error: 'not found' };
    const { item, file } = found;
    if (item.kind !== 'canon' && item.kind !== 'cleanup') {
      try { validateEntry(item.kind, item); } catch (e) { return { ok: false, error: String(e?.message ?? e), item }; }
    }
    let saved;
    const asRule = item.kind === 'fact' && (rule === true || item.rule === true || String(item.memoryType ?? '').toLowerCase() === 'rule');
    if (item.kind === 'canon') {
      saved = await doConfirmCanon({
        id: item.canonId || item.id,
        text: item.text,
        keywords: item.keywords,
        paths: item.paths,
        intents: item.intents,
        templateSha256: item.templateSha256,
        checkCommand: item.checkCommand,
        required: item.required,
        context: item.context,
      });
    } else if (item.kind === 'cleanup') {
      if (item.action === 'close_working') saved = await doCloseWorking(item.targetId);
      else if (item.action === 'prune_closed_working') saved = await doPruneClosedWorking(item.targetId);
      else if (item.action === 'supersede_duplicate') saved = await supersedeOldFact(item.targetId, item.replaceWithId || 'superseded');
      else if (item.action === 'archive_expired') saved = await markFactConfidence(item.targetId, 'replaced');
      else if (item.action === 'unpin_rule') saved = await doPinRule(item.targetId, false);
      else if (item.action === 'pin_rule') saved = await doPinRule(item.targetId, true);
      else if (item.action === 'archive_job') saved = await doArchiveJob(item.targetId);
      else if (item.action === 'prune_sink') saved = doPruneMemorySink ? await doPruneMemorySink(item.targetId) : { pruned: item.targetId };
      else return { ok: false, error: `Unknown cleanup action: ${item.action}`, item };
    } else if (item.kind === 'skill') saved = await confirmSkill({ name: item.name, description: item.description, steps: item.steps });
    else {
      const targetReplaceId = replaceId || (mode === 'replace' ? (item.replaces || item.conflictIds?.[0] || item.possibleDuplicate?.id || null) : item.replaces || null);
      const savedConfidence = mode === 'keep_both' ? 'disputed' : 'verified';
      saved = await confirmFact(item.text, {
        rule: asRule,
        confidence: savedConfidence,
        ...(item.memoryType ? { memoryType: item.memoryType } : {}),
        ...(Array.isArray(item.keywords) && item.keywords.length ? { keywords: item.keywords } : {}),
        ...(item.context ? { context: item.context } : {}),
        ...(item.expiresAt != null ? { expiresAt: item.expiresAt } : {}),
      });
      if (targetReplaceId && saved?.id) {
        if (getConfidenceEnabled()) {
          await supersedeOldFact(targetReplaceId, saved.id);
        } else {
          await removeFact(targetReplaceId);
          await removeKnowledgeEntry('fact', targetReplaceId).catch(() => {});
        }
      }
      if (mode === 'keep_both' && Array.isArray(item.conflictIds)) {
        for (const cid of item.conflictIds) {
          await markFactConfidence(cid, 'disputed').catch(() => {});
        }
      }
    }
    const knowledgeId = item.kind === 'skill' ? (saved?.slug ?? slugOf(item.name)) : item.kind === 'canon' ? (item.canonId || item.id) : saved?.id;
    if (knowledgeId && (item.kind === 'skill' || item.kind === 'fact')) await upsertKnowledgeEntry(item.kind, { ...item, id: knowledgeId, src: [`card:${id}`] }).catch((e) => log('knowledge_index_failed', { kind: item.kind, id: knowledgeId, error: String(e?.message ?? e) }));
    if (keepConfirmed) {
      const confirmedDir = path.join(dir, 'confirmed');
      try {
        await fs.mkdir(confirmedDir, { recursive: true, mode: 0o700 });
        await writeJson(path.join(confirmedDir, `${id}.json`), { ...item, confirmedAt: now(), knowledgeId: knowledgeId ?? null, rule: asRule });
        const kept = readdirSync(confirmedDir).filter((n) => n.endsWith('.json')).sort();
        if (kept.length > 2000) {
          for (const old of kept.slice(0, kept.length - 2000)) await fs.unlink(path.join(confirmedDir, old)).catch(() => {});
        }
      } catch {}
    }
    await fs.unlink(file).catch(() => {});
    log('review_confirmed', { kind: item.kind, id, name: labelOf(item), rule: asRule, at: new Date(now()).toISOString() });
    return { ok: true, item, saved, rule: asRule };
  }
  async function deny(id) {
    const found = find(id);
    if (!found) return { ok: false, error: 'not found' };
    await fs.unlink(found.file).catch(() => {});
    await addTombstone(found.item.kind, found.item).catch(() => {});
    log('review_denied', { kind: found.item.kind, id, name: labelOf(found.item), at: new Date(now()).toISOString() });
    return { ok: true, item: found.item };
  }
  async function confirmAll() {
    const out = [];
    for (const x of list()) {
      try { out.push(await confirm(x.id)); }
      catch (e) { out.push({ ok: false, id: x.id, error: String(e?.message ?? e) }); log('review_confirm_failed', { id: x.id, error: String(e?.message ?? e).slice(0, 200) }); }
    }
    return out;
  }
  async function denyAll() {
    const out = [];
    for (const x of list()) out.push(await deny(x.id));
    return out;
  }
  return { list, queue, confirm, deny, confirmAll, denyAll, configure, dir };
}

export const reviewQueue = createReviewQueue();

/** S10: Loads the 4 staged D5 migration category batches from an offline staging directory (read-only). */
export function loadMigrationBatches(stagingDir) {
  const batchesDir = path.join(String(stagingDir ?? ''), 'batches');
  const names = [
    'batch-1-rules-identity.json',
    'batch-2-contradictions-expired.json',
    'batch-3-duplicates-keywords.json',
    'batch-4-skills-canon.json',
  ];
  const batches = names.map((name) => readJson(path.join(batchesDir, name))).filter(Boolean);
  const manifest = readJson(path.join(String(stagingDir ?? ''), 'manifest.json'));
  return { manifest, batches };
}

/**
 * S10 (D5 / Devin F2): Enqueues ONE staged migration category batch (1..4) as confirm cards into `queue`
 * with per-item override support. Never writes to live memory.json or Skills/ until Xel confirms each card.
 */
export async function enqueueMigrationBatch({ stagingDir, batch = 1, queue = reviewQueue, overrides = {} } = {}) {
  const batchNum = Math.max(1, Math.min(4, Number(batch) || 1));
  const { manifest, batches } = loadMigrationBatches(stagingDir);
  const picked = batches.find((b) => Number(b?.batch) === batchNum) ?? batches[batchNum - 1] ?? null;
  if (!picked || !Array.isArray(picked.items)) {
    return { ok: false, error: `Migration batch ${batchNum} not found in ${stagingDir}`, batch: batchNum, queued: 0, skipped: 0, total: 0 };
  }
  let queued = 0;
  let skipped = 0;
  const queuedIds = [];
  for (const item of picked.items) {
    const ov = (overrides && typeof overrides === 'object' ? overrides[item.id] : null) ?? null;
    const selected = ov?.selected ?? item?.override?.selected ?? true;
    if (selected === false || ov?.action === 'skip') {
      skipped++;
      continue;
    }
    const prop = item?.proposed ?? {};
    const CLEANUP_ACTIONS = new Set(['close_working', 'prune_closed_working', 'supersede_duplicate', 'archive_expired', 'unpin_rule', 'pin_rule', 'archive_job', 'prune_sink']);
    const actName = ov?.action || item?.override?.action || '';
    const qKind = item.kind === 'canon'
      ? 'canon'
      : CLEANUP_ACTIONS.has(actName) && item.kind !== 'skill'
        ? 'cleanup'
        : (item.kind === 'skill' ? 'skill' : 'fact');
    const kw = Array.isArray(ov?.keywords) && ov.keywords.length
      ? ov.keywords
      : (Array.isArray(prop.keywords) && prop.keywords.length ? prop.keywords : [item.category || 'migration']);
    const candidate = qKind === 'canon'
      ? {
        canonId: item.id,
        text: item.originalText,
        keywords: kw,
        paths: prop.paths,
        intents: prop.intents,
        templateSha256: prop.templateSha256,
        checkCommand: prop.checkCommand,
        required: prop.required,
        context: prop.context || item.rationale || item.originalText,
      }
      : qKind === 'cleanup'
        ? {
          text: `${actName}: ${item.originalText}`,
          action: actName,
          targetId: item.id,
          ...(prop.duplicateOf ? { replaceWithId: prop.duplicateOf } : {}),
          ...(prop.expiresAt != null ? { expiresAt: prop.expiresAt } : {}),
          keywords: kw,
          context: prop.context || item.rationale || item.originalText,
        }
        : qKind === 'skill'
          ? {
            name: prop.name || item.id,
            description: prop.description || item.originalText,
            steps: prop.steps || item.originalText,
            keywords: kw,
            paths: [prop.slug || item.id],
            project: prop.name || item.id,
            howToSummary: prop.context || prop.description || item.originalText,
            context: prop.context || item.originalText,
          }
          : {
            text: item.originalText,
            keywords: kw,
            memoryType: ov?.memoryType || prop.memoryType || (prop.rule ? 'rule' : 'history'),
            context: prop.context || item.rationale || item.originalText,
            ...(ov?.rule === true || prop.rule === true ? { rule: true } : {}),
            ...(prop.confidence ? { confidence: prop.confidence } : {}),
            ...(prop.expiresAt != null ? { expiresAt: prop.expiresAt } : {}),
            ...(typeof prop.duplicateOf === 'string' ? { replaces: prop.duplicateOf } : {}),
          };
    const res = await queue.queue(qKind, candidate, {
      source: `migration:batch-${batchNum}`,
      why: `${picked.title} (${item.sourceMethod || item.tag || 'staged'})`,
      allowIncomplete: true,
    });
    if (res?.status === 'queued' && res.item?.id) {
      queued++;
      queuedIds.push(res.item.id);
    } else {
      skipped++;
    }
  }
  return {
    ok: true,
    batch: batchNum,
    title: picked.title || `Batch ${batchNum}`,
    total: picked.items.length,
    queued,
    skipped,
    queuedIds,
    manifest: manifest ?? null,
  };
}
