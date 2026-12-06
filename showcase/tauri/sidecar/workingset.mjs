// S04 Working Set store (Data/working-set.json): operational open work & promises that survive
// conversation folding and sidecar restarts. Machine-local, atomic JSON with .bak, external-edit reload,
// language-agnostic (zero language-specific regexes), and unconditional canonical sync to knowledge-index.json.
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import {
  isAutoReloadEnabled,
  removeWorkingItemFromIndex,
  stampChanged,
  statStamp,
  syncWorkingBatchToIndex,
  syncWorkingItemToIndex,
} from './memunify.mjs';
import { DIR, readJson, writeJson } from './store.mjs';
import { canonicalTextKey } from './textnorm.mjs';

export const WORKING_SET_FILE = path.join(DIR, 'working-set.json');
export const MAX_OPEN_ITEMS = 40;
export const PROMISE_TTL_MS = 48 * 3_600_000;
export const OPEN_TTL_MS = 24 * 3_600_000;
export const WORKING_KINDS = new Set(['open', 'promise', 'install', 'bug', 'review', 'switch']);

let store = null;
let storeStamp = null;
let pendingWrites = 0;

function readFromDisk() {
  const j = readJson(WORKING_SET_FILE, { backup: true });
  store = j?.version === 1 && Array.isArray(j.items) ? j : { version: 1, items: [] };
  storeStamp = statStamp(WORKING_SET_FILE);
  return store;
}

export function reloadWorkingSet({ force = false } = {}) {
  if (!force && (pendingWrites > 0 || !isAutoReloadEnabled())) return false;
  const next = statStamp(WORKING_SET_FILE);
  if (store && !stampChanged(storeStamp, next)) return false;
  readFromDisk();
  return true;
}

function load() {
  if (store) {
    if (pendingWrites === 0 && isAutoReloadEnabled()) {
      const next = statStamp(WORKING_SET_FILE);
      if (stampChanged(storeStamp, next)) return readFromDisk();
    }
    return store;
  }
  return readFromDisk();
}

function save() {
  pendingWrites++;
  return writeJson(WORKING_SET_FILE, load(), { backup: true }).finally(() => {
    pendingWrites = Math.max(0, pendingWrites - 1);
    if (pendingWrites === 0) storeStamp = statStamp(WORKING_SET_FILE);
  });
}

function newId() {
  const taken = new Set(load().items.map((x) => x.id));
  for (;;) {
    const id = `w${randomBytes(3).toString('hex')}`;
    if (!taken.has(id)) return id;
  }
}

const cleanKind = (k) => {
  const v = String(k ?? 'open').trim().toLowerCase();
  return WORKING_KINDS.has(v) ? v : 'open';
};
const cleanText = (t) => String(t ?? '').replace(/\s+/g, ' ').trim().slice(0, 160);
const copy = (x) => (x ? { ...x } : null);
const defaultTtl = (kind) => (kind === 'promise' ? PROMISE_TTL_MS : OPEN_TTL_MS);

function enforceCap(items) {
  const open = items.filter((x) => x.status === 'open');
  if (open.length <= MAX_OPEN_ITEMS) return false;
  const dropCount = open.length - MAX_OPEN_ITEMS;
  const victims = open
    .slice()
    .sort((a, b) => (a.kind === 'promise' ? 1 : 0) - (b.kind === 'promise' ? 1 : 0) || (a.touchedAt ?? a.createdAt) - (b.touchedAt ?? b.createdAt))
    .slice(0, dropCount);
  const dropIds = new Set(victims.map((v) => v.id));
  store.items = items.filter((x) => !dropIds.has(x.id));
  return true;
}

export function listWorkingItems({ status = null, now = Date.now() } = {}) {
  const all = load().items.filter((x) => {
    if (status === 'open' && x.status === 'open' && x.expiresAt != null && x.expiresAt <= now) return false;
    return status ? x.status === status : true;
  });
  return all.map(copy);
}

export async function addWorkingItem({
  kind = 'open',
  text,
  ref = null,
  keywords = [],
  context = '',
  source = 'working-set.json',
  confidence = 'verified',
  expiresAt = null,
} = {}, now = Date.now()) {
  const clean = cleanText(text);
  if (!clean) throw new Error('Working set item needs text.');
  const k = cleanKind(kind);
  const items = load().items;
  const normKey = canonicalTextKey(clean);
  const refStr = ref != null && String(ref).trim() ? String(ref).trim().slice(0, 80) : null;

  // Deduplicate open item with same ref+kind or identical canonical text.
  const existing = items.find((x) => x.status === 'open' && (
    (refStr && x.ref === refStr && x.kind === k) || canonicalTextKey(x.text) === normKey
  ));
  if (existing) {
    existing.text = clean;
    existing.touchedAt = now;
    existing.expiresAt = expiresAt ?? (now + defaultTtl(k));
    if (refStr) existing.ref = refStr;
    if (Array.isArray(keywords) && keywords.length) existing.keywords = keywords.slice(0, 8);
    if (context) existing.context = String(context).trim().slice(0, 400);
    await save();
    syncWorkingItemToIndex(existing);
    return copy(existing);
  }

  const item = {
    id: newId(),
    kind: k,
    text: clean,
    ref: refStr,
    status: 'open',
    createdAt: now,
    touchedAt: now,
    expiresAt: expiresAt ?? (now + defaultTtl(k)),
    source: String(source || 'working-set.json'),
    confidence: String(confidence || 'verified'),
    ...(Array.isArray(keywords) && keywords.length ? { keywords: keywords.slice(0, 8) } : {}),
    ...(context ? { context: String(context).trim().slice(0, 400) } : {}),
  };
  items.push(item);
  const capped = enforceCap(items);
  await save();
  if (capped) syncWorkingBatchToIndex(load().items);
  else syncWorkingItemToIndex(item);
  return copy(item);
}

export async function closeWorkingItem(id, { reason = 'closed' } = {}, now = Date.now()) {
  const item = load().items.find((x) => x.id === String(id));
  if (!item) return null;
  item.status = 'closed';
  item.closedAt = now;
  item.closeReason = String(reason).slice(0, 120);
  await save();
  syncWorkingItemToIndex(item);
  return copy(item);
}

export async function closeByRef(ref, { reason = 'delivered' } = {}, now = Date.now()) {
  const refStr = String(ref ?? '').trim();
  if (!refStr) return [];
  const matched = load().items.filter((x) => x.status === 'open' && x.ref === refStr);
  if (!matched.length) return [];
  for (const item of matched) {
    item.status = 'closed';
    item.closedAt = now;
    item.closeReason = String(reason).slice(0, 120);
  }
  await save();
  syncWorkingBatchToIndex(load().items);
  return matched.map(copy);
}

export async function dropWorkingItem(id) {
  const items = load().items;
  const idx = items.findIndex((x) => x.id === String(id));
  if (idx < 0) return null;
  const [removed] = items.splice(idx, 1);
  await save();
  removeWorkingItemFromIndex(removed.id);
  return copy(removed);
}

export async function touchWorkingSubject(refOrId, now = Date.now()) {
  const key = String(refOrId ?? '').trim();
  if (!key) return 0;
  const matched = load().items.filter((x) => x.status === 'open' && (x.id === key || x.ref === key));
  if (!matched.length) return 0;
  for (const item of matched) {
    item.touchedAt = now;
    item.expiresAt = now + defaultTtl(item.kind);
  }
  await save();
  syncWorkingBatchToIndex(load().items);
  return matched.length;
}

export async function pruneExpired(now = Date.now()) {
  const items = load().items;
  let expired = 0;
  for (const item of items) {
    if (item.status === 'open' && item.expiresAt != null && item.expiresAt <= now) {
      item.status = 'expired';
      item.closedAt = now;
      expired++;
    }
  }
  if (expired > 0) {
    await save();
    syncWorkingBatchToIndex(items);
  }
  return expired;
}

/** Deterministic structural capture: agent / policy / Claude Code launch creates a tracked promise. */
export async function recordAgentLaunch({ laneId, title }, now = Date.now()) {
  const id = String(laneId ?? '').trim();
  const label = cleanText(title || `Follow up on ${id || 'background agent'}`);
  return addWorkingItem({
    kind: 'promise',
    text: label,
    ref: id || null,
    source: 'agent_launch',
    confidence: 'verified',
  }, now);
}

/** Deterministic structural capture: mirror unfinished plan_steps as open working items. */
export async function syncPlanSteps(steps = [], { ref = 'plan' } = {}, now = Date.now()) {
  if (!Array.isArray(steps)) return [];
  const added = [];
  for (const st of steps) {
    const title = cleanText(st?.title ?? st?.text ?? '');
    const status = String(st?.status ?? 'pending').toLowerCase();
    if (!title) continue;
    if (status === 'done' || status === 'completed' || status === 'skipped') {
      const norm = canonicalTextKey(title);
      const match = load().items.find((x) => x.status === 'open' && canonicalTextKey(x.text) === norm);
      if (match) await closeWorkingItem(match.id, { reason: 'plan_done' }, now);
      continue;
    }
    added.push(await addWorkingItem({
      kind: 'open',
      text: title,
      ref: `${ref}:${canonicalTextKey(title).slice(0, 32)}`,
      source: 'plan_steps',
      confidence: 'verified',
    }, now));
  }
  return added;
}

/** Language-agnostic ingestion of fold/memory side-model open[] items (max 5/pass, <=160 chars). */
export async function ingestOpenItems(openList = [], { source = 'fold' } = {}, now = Date.now()) {
  if (!Array.isArray(openList) || !openList.length) return [];
  const out = [];
  for (const raw of openList.slice(0, 5)) {
    const text = cleanText(typeof raw === 'string' ? raw : raw?.text ?? '');
    if (!text) continue;
    out.push(await addWorkingItem({
      kind: raw?.kind ?? 'open',
      text,
      ref: raw?.ref ?? null,
      source,
      confidence: 'inferred',
    }, now));
  }
  return out;
}

/** Explicit model-callable tool (`working_set`) for recording, closing, dropping, or listing open work in any language (C06). */
export function createWorkingSetTool() {
  return {
    name: 'working_set',
    description: 'Manage Jarvis\'s operational working set (open work, bugs, pending reviews, installs, switches, promised follow-ups) across restarts and folds in any language. action: add, close, drop, or list.',
    parameters: z.object({
      action: z.enum(['add', 'close', 'drop', 'list']),
      kind: z.enum(['open', 'promise', 'install', 'bug', 'review', 'switch']).optional(),
      text: z.string().min(1).max(160).optional(),
      id: z.string().max(40).optional(),
      ref: z.string().max(80).optional(),
      reason: z.string().max(120).optional(),
    }),
    execute: async ({ action, kind = 'open', text, id, ref, reason }) => {
      if (action === 'list') {
        const open = listWorkingItems({ status: 'open' });
        if (!open.length) return 'Working set is empty.';
        return open.map((w) => `- ${w.id} (${w.kind}): ${w.text}${w.ref ? ` [ref:${w.ref}]` : ''}`).join('\n');
      }
      if (action === 'add') {
        if (!text) throw new Error('working_set add requires text.');
        const item = await addWorkingItem({ kind, text, ref: ref ?? null, source: 'working_set_tool', confidence: 'verified' });
        return `Added working-set item ${item.id} (${item.kind}): ${item.text}`;
      }
      if (action === 'close') {
        if (id) {
          const closed = await closeWorkingItem(id, { reason: reason || 'closed' });
          if (!closed) throw new Error(`No working-set item with id ${id}.`);
          return `Closed working-set item ${closed.id}: ${closed.text}`;
        }
        if (ref) {
          const closed = await closeByRef(ref, { reason: reason || 'closed' });
          return closed.length ? `Closed ${closed.length} working-set item(s) for ref ${ref}.` : `No open working-set item for ref ${ref}.`;
        }
        throw new Error('working_set close requires id or ref.');
      }
      if (action === 'drop') {
        if (!id) throw new Error('working_set drop requires id.');
        const dropped = await dropWorkingItem(id);
        if (!dropped) throw new Error(`No working-set item with id ${id}.`);
        return `Dropped working-set item ${dropped.id}: ${dropped.text}`;
      }
      throw new Error(`Unknown working_set action "${action}".`);
    },
  };
}
