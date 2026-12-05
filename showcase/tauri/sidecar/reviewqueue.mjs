// Pending review queue for things Jarvis thinks may be worth keeping. Automatic learning writes here only;
// trusted memory (Skills or memory.json) changes when the operator confirms an item here, or asks explicitly in chat.
import { randomBytes } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { DIR, readJson, writeJson } from './store.mjs';
import { listSkills, saveSkill, slugOf } from './skills.mjs';
import { addFact, forgetFact, listFacts } from './store.mjs';

export const PENDING_DIR = path.join(DIR, 'pending');
const KINDS = new Set(['skill', 'fact']);
const clamp = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const norm = (s) => clamp(s, 2000).toLowerCase().replace(/[^a-z0-9 ]/g, ' ').replace(/\s+/g, ' ').trim();
const words = (s) => new Set(norm(s).split(' ').filter((w) => w.length > 2));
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

/** Written work may be reviewed; voice only when the spoken words themselves asked to queue/save/remember it.
 *  `on` is the Learn Skills switch: off means no automatic candidates at all. */
export function mayQueueSource({ byVoice = false, text = '', on = true } = {}) {
  if (!on) return false;
  if (!byVoice) return true;
  return /\b(?:queue(?:\s+this|\s+that)?|save(?:\s+this|\s+that)?(?:\s+as\s+(?:a\s+)?(?:skill|rule|fact))?|remember(?:\s+this|\s+that)?|make(?:\s+this|\s+that)?\s+(?:a\s+)?rule)\b/i.test(String(text ?? ''));
}

/** The exact typed or spoken ask that opens the review queue on demand. */
export const isShowQueueAsk = (text) => /^\s*(?:show|open)(?:\s+me)?(?:\s+the)?(?:\s+review)?\s+queue\s*[.!?]?\s*$/i.test(String(text ?? ''));

/** One queue on disk. kind: 'skill' or 'fact'. The item keeps provenance: turn, timestamp, why and source. */
export function createReviewQueue({
  dir = PENDING_DIR,
  existingSkills = listSkills,
  existingFacts = listFacts,
  confirmSkill = saveSkill,
  confirmFact = addFact,
  removeFact = forgetFact,
  log = () => {},
  now = () => Date.now(),
} = {}) {
  const dirOf = (kind) => path.join(dir, kind === 'skill' ? 'skills' : 'facts');
  const fileOf = (kind, id) => path.join(dirOf(kind), `${id}.json`);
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
      if (slug && existingSkills().some((s) => s.slug === slug)) return { where: 'skill', name: candidate.name };
      for (const s of existingSkills()) if (near(`${s.name}\n${s.description}`)) return { where: 'skill', name: s.name };
    } else {
      for (const f of existingFacts()) if (near(f.text)) return { where: 'fact', name: f.text };
    }
    for (const q of list()) if (q.kind === kind && near(kind === 'skill' ? skillText(q) : factText(q))) return { where: 'queue', name: labelOf(q) };
    return null;
  };
  async function queue(kind, candidate, meta = {}) {
    if (!KINDS.has(kind)) throw new Error(`unknown review kind ${kind}`);
    const clean = kind === 'skill'
      ? { name: clamp(candidate.name, 60), description: clamp(candidate.description, 200), steps: String(candidate.steps ?? '').trim() }
      : { text: clamp(candidate.text, 240), ...(typeof candidate.replaces === 'string' ? { replaces: candidate.replaces } : {}) };
    const dupe = duplicateOf(kind, clean);
    if (dupe) {
      log('review_duplicate', { kind, name: labelOf(clean), matched: dupe.name, where: dupe.where, at: new Date(now()).toISOString() });
      return { status: 'duplicate', duplicate: dupe };
    }
    const item = { version: 1, id: idOf(), kind, ...clean, turn: meta.turn ?? null, why: meta.why ?? null, source: meta.source ?? 'unknown', createdAt: now() };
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
    let saved;
    if (item.kind === 'skill') saved = await confirmSkill({ name: item.name, description: item.description, steps: item.steps });
    else {
      if (item.replaces) await removeFact(item.replaces);
      saved = await confirmFact(item.text, { rule: rule === true });
    }
    await fs.unlink(file).catch(() => {});
    log('review_confirmed', { kind: item.kind, id, name: labelOf(item), rule: item.kind === 'fact' && rule === true, at: new Date(now()).toISOString() });
    return { ok: true, item, saved, rule: item.kind === 'fact' && rule === true };
  }
  async function deny(id) {
    const found = find(id);
    if (!found) return { ok: false, error: 'not found' };
    await fs.unlink(found.file).catch(() => {});
    log('review_denied', { kind: found.item.kind, id, name: labelOf(found.item), at: new Date(now()).toISOString() });
    return { ok: true, item: found.item };
  }
  async function confirmAll() {
    const out = [];
    for (const x of list()) out.push(await confirm(x.id));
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
