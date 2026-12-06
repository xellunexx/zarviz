// Pending review queue for things Jarvis thinks may be worth keeping. Automatic learning writes here only;
// trusted memory (Skills or memory.json) changes when the operator confirms an item here, or asks explicitly in chat.
import { createHash, randomBytes } from 'node:crypto';
import { readdirSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DIR, readJson, writeJson } from './store.mjs';
import { listSkills, readSkill, saveSkill, slugOf } from './skills.mjs';
import { addFact, forgetFact, listFacts } from './store.mjs';
import { removeKnowledgeEntry, upsertKnowledgeEntry, validateEntry } from './knowledge.mjs';
import { routeCapture } from './memunify.mjs';
import { normalizeWordsText, unicodeWords } from './textnorm.mjs';

export const PENDING_DIR = path.join(DIR, 'pending');
const KINDS = new Set(['skill', 'fact']);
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
  log = reviewLog,
  now = () => Date.now(),
} = {}) {
  const dirOf = (kind) => path.join(dir, kind === 'skill' ? 'skills' : 'facts');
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
    const near = (other) => norm(mine) === norm(other) || similarity(mine, other) >= 0.72;
    if (kind === 'skill') {
      const slug = slugOf(candidate.name);
      const same = slug ? existingSkills().find((s) => s.slug === slug) : null;
      if (same) {
        // Same name is how a skill is rewritten, not automatically a duplicate. It is a duplicate only when the
        // rewrite carries substantially the same content as the skill already trusted.
        const current = readExistingSkill(same.slug ?? same.name);
        const currentText = current ? `${current.name}\n${current.description}\n${current.steps}` : `${same.name}\n${same.description}`;
        if (norm(mine) === norm(currentText)) return { where: 'skill', name: candidate.name };
      } else {
        for (const s of existingSkills()) if (near(`${s.name}\n${s.description}`)) return { where: 'skill', name: s.name };
      }
    } else {
      for (const f of existingFacts()) if (near(f.text)) return { where: 'fact', name: f.text };
    }
    for (const q of list()) if (q.kind === kind && near(kind === 'skill' ? skillText(q) : factText(q))) return { where: 'queue', name: labelOf(q) };
    return null;
  };
  async function queue(kind, candidate, meta = {}) {
    if (!KINDS.has(kind)) throw new Error(`unknown review kind ${kind}`);
    const keywords = Array.isArray(candidate.keywords) ? candidate.keywords.map((k) => String(k).trim().toLowerCase()).filter(Boolean) : [];
    const clean = kind === 'skill'
      ? { name: clamp(candidate.name, 60), description: clamp(candidate.description, 200), steps: String(candidate.steps ?? '').trim(), keywords,
          ...(Array.isArray(candidate.paths) ? { paths: candidate.paths.map((x) => String(x)).filter(Boolean) } : {}),
          ...(candidate.project ? { project: clamp(candidate.project, 120) } : {}), ...(candidate.howToSummary ? { howToSummary: clamp(candidate.howToSummary, 240) } : {}),
          ...(candidate.context ? { context: clamp(candidate.context, 400) } : {}), ...(candidate.confidence ? { confidence: candidate.confidence } : {}) }
      : { text: clamp(candidate.text, 240), keywords,
          ...(candidate.memoryType ? { memoryType: candidate.memoryType } : {}), ...(candidate.context ? { context: clamp(candidate.context, 400) } : {}),
          ...(candidate.confidence ? { confidence: candidate.confidence } : {}),
          ...(candidate.expiresAt != null ? { expiresAt: Number(candidate.expiresAt) } : {}),
          ...(typeof candidate.replaces === 'string' ? { replaces: candidate.replaces } : {}), ...(candidate.rule === true ? { rule: true } : {}) };
    const routed = routeCapture({
      kind,
      candidate: clean,
      jobs: existingJobs(),
      skills: existingSkills(),
      facts: existingFacts(),
      enabled: routeCaptureEnabled(),
    });
    if (routed.action === 'reject_existing_job') {
      log('review_duplicate_job', { kind, name: labelOf(clean), jobId: routed.existingJob?.id, at: new Date(now()).toISOString() });
      return { status: 'duplicate_job', reason: routed.reason, existingJob: routed.existingJob };
    }
    let validationError = null;
    try { validateEntry(kind, clean); } catch (e) {
      if (meta.allowIncomplete !== true) throw e;
      validationError = String(e?.message ?? e);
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
    const dupe = duplicateOf(kind, clean);
    if (dupe) {
      log('review_duplicate', { kind, name: labelOf(clean), matched: dupe.name, where: dupe.where, at: new Date(now()).toISOString() });
      return { status: 'duplicate', duplicate: dupe };
    }
    const item = { version: 1, id: idOf(), kind, ...clean, ...(validationError ? { incomplete: true, missingMetadata: validationError } : {}), turn: meta.turn ?? null, why: meta.why ?? null, source: meta.source ?? 'unknown', createdAt: now() };
    await writeJson(fileOf(kind, item.id), item);
    log('review_queued', { kind, id: item.id, name: labelOf(item), source: item.source });
    return { status: 'queued', item };
  }
  function find(id) {
    const item = list().find((x) => x.id === id);
    return item ? { item, file: fileOf(item.kind, item.id) } : null;
  }
  async function confirm(id, { rule = false } = {}) {
    const found = find(id);
    if (!found) return { ok: false, error: 'not found' };
    const { item, file } = found;
    try { validateEntry(item.kind, item); } catch (e) { return { ok: false, error: String(e?.message ?? e), item }; }
    let saved;
    const asRule = item.kind === 'fact' && (rule === true || item.rule === true || String(item.memoryType ?? '').toLowerCase() === 'rule');
    if (item.kind === 'skill') saved = await confirmSkill({ name: item.name, description: item.description, steps: item.steps });
    else {
      if (item.replaces) { await removeFact(item.replaces); await removeKnowledgeEntry('fact', item.replaces).catch(() => {}); }
      saved = await confirmFact(item.text, {
        rule: asRule,
        ...(item.memoryType ? { memoryType: item.memoryType } : {}),
        ...(Array.isArray(item.keywords) && item.keywords.length ? { keywords: item.keywords } : {}),
        ...(item.context ? { context: item.context } : {}),
        ...(item.expiresAt != null ? { expiresAt: item.expiresAt } : {}),
      });
    }
    const knowledgeId = item.kind === 'skill' ? (saved?.slug ?? slugOf(item.name)) : saved?.id;
    if (knowledgeId) await upsertKnowledgeEntry(item.kind, { ...item, id: knowledgeId, src: [`card:${id}`] }).catch((e) => log('knowledge_index_failed', { kind: item.kind, id: knowledgeId, error: String(e?.message ?? e) }));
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
  return { list, queue, confirm, deny, confirmAll, denyAll, dir };
}

export const reviewQueue = createReviewQueue();
