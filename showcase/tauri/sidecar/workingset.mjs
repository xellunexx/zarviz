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
const cleanRef = (r) => {
  const s = String(r ?? '').trim();
  return s ? s.slice(0, 180) : null;
};
const cleanAliases = (aliases, primaryRef = null) => {
  if (!Array.isArray(aliases)) return [];
  const out = [];
  const seen = new Set(primaryRef ? [primaryRef] : []);
  for (const a of aliases) {
    const s = cleanRef(a);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
    if (out.length >= 12) break;
  }
  return out;
};
const copy = (x) => (x ? { ...x, ...(Array.isArray(x.aliases) ? { aliases: x.aliases.slice() } : {}) } : null);
const defaultTtl = (kind) => (kind === 'promise' ? PROMISE_TTL_MS : OPEN_TTL_MS);

const LANE_PREFIX_RE = /^(jarvis-agent|agentops|claude-code|manual):(.+)$/;
const MONITOR_DEDUPE_RE = /^(external|internal):([^:|]+):([^:|]+):(.+)$/;

/**
 * Extracts all canonical closure identity tokens from any ref, lane id, ledger notification key,
 * or agentMonitor dedupeKey so launch promises close reliably across all lane classes.
 */
export function extractClosureRefs(input) {
  const out = new Set();
  const add = (val) => {
    const s = cleanRef(val);
    if (s) out.add(s);
  };
  const queue = Array.isArray(input) ? [...input] : [input];
  const seen = new Set();
  while (queue.length) {
    const raw = cleanRef(queue.shift());
    if (!raw || seen.has(raw)) continue;
    seen.add(raw);
    add(raw);

    // Class 1: Ledger notification key `<laneKind>:<own>|<notifyKind>|<fingerprint>`
    const pipeParts = raw.split('|');
    if (pipeParts.length === 3 && LANE_PREFIX_RE.test(pipeParts[0])) {
      queue.push(pipeParts[0]);
      continue;
    }

    // Class 2: Ledger lane id `<laneKind>:<own>`
    const laneMatch = raw.match(LANE_PREFIX_RE);
    if (laneMatch) {
      const [, laneKind, own] = laneMatch;
      add(own);
      // Continued Jarvis agent runs use `<agentId>.<runNumber>` (lanes.mjs:91).
      if (laneKind === 'jarvis-agent' && /\.\d+$/.test(own)) {
        const base = own.replace(/\.\d+$/, '');
        if (base) {
          add(base);
          add(`jarvis-agent:${base}`);
        }
      }
      continue;
    }

    // Class 3: AgentMonitor dedupeKey `${source}:${id}:${attentionKind}:${detailOrState}`
    const monMatch = raw.match(MONITOR_DEDUPE_RE);
    if (monMatch) {
      const [, source, id] = monMatch;
      add(id);
      if (source === 'external') add(`agentops:${id}`);
      else if (source === 'internal') add(`jarvis-agent:${id}`);
    }
  }
  return [...out];
}

function itemClosureTokens(item) {
  const inputs = [];
  if (item?.ref) inputs.push(item.ref);
  if (Array.isArray(item?.aliases)) inputs.push(...item.aliases);
  return extractClosureRefs(inputs);
}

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
  aliases = [],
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
  const refStr = cleanRef(ref);
  const aliasList = cleanAliases(aliases, refStr);
  const incomingTokens = new Set(extractClosureRefs([refStr, ...aliasList]));

  // Deduplicate open item with same canonical ref/alias+kind or identical canonical text.
  const existing = items.find((x) => x.status === 'open' && (
    (incomingTokens.size > 0 && x.kind === k && itemClosureTokens(x).some((t) => incomingTokens.has(t)))
    || canonicalTextKey(x.text) === normKey
  ));
  if (existing) {
    existing.text = clean;
    existing.touchedAt = now;
    existing.expiresAt = expiresAt ?? (now + defaultTtl(k));
    if (refStr) existing.ref = refStr;
    const mergedAliases = cleanAliases([...(existing.aliases ?? []), ...aliasList], existing.ref);
    if (mergedAliases.length) existing.aliases = mergedAliases;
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
    ...(aliasList.length ? { aliases: aliasList } : {}),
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
  if (item.status === 'closed') return copy(item);
  item.status = 'closed';
  item.closedAt = now;
  item.closeReason = String(reason).slice(0, 120);
  await save();
  syncWorkingItemToIndex(item);
  return copy(item);
}

export async function closeByRef(refOrRefs, { reason = 'delivered' } = {}, now = Date.now()) {
  const targetTokens = new Set(extractClosureRefs(refOrRefs));
  if (!targetTokens.size) return [];
  const matched = load().items.filter((x) => (
    x.status === 'open' && itemClosureTokens(x).some((t) => targetTokens.has(t))
  ));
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
  const key = cleanRef(refOrId);
  if (!key) return 0;
  const targetTokens = new Set(extractClosureRefs(key));
  const matched = load().items.filter((x) => (
    x.status === 'open' && (x.id === key || itemClosureTokens(x).some((t) => targetTokens.has(t)))
  ));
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
export async function recordAgentLaunch({ laneId, title, kind = null, aliases = [] }, now = Date.now()) {
  const id = cleanRef(laneId);
  const label = cleanText(title || `Follow up on ${id || 'background agent'}`);
  const extraAliases = [...(Array.isArray(aliases) ? aliases : [])];
  if (kind && id && !LANE_PREFIX_RE.test(id)) extraAliases.push(`${kind}:${id}`);
  for (const a of Array.isArray(aliases) ? aliases : []) {
    const clean = cleanRef(a);
    if (kind && clean && !LANE_PREFIX_RE.test(clean)) extraAliases.push(`${kind}:${clean}`);
  }
  return addWorkingItem({
    kind: 'promise',
    text: label,
    ref: id,
    aliases: extraAliases,
    source: 'agent_launch',
    confidence: 'verified',
  }, now);
}

/**
 * Production news-delivery closure bridge (sidekick.mjs laneNewsTold):
 * records ledger `notify.delivered`, resolves monitor dedupe keys and ledger notify keys back to
 * canonical lane/run refs, and idempotently closes matching working-set promises.
 */
export async function deliverLaneNews({
  ids = [],
  agentMonitor = null,
  lanes = null,
  onLedgerError = null,
  closeByRefFn = closeByRef,
} = {}) {
  const idList = (Array.isArray(ids) ? ids : []).map((x) => String(x ?? '').trim()).filter(Boolean);
  if (!idList.length) return { deliveredLanes: [], closed: [] };

  let deliveredLanes = [];
  if (lanes?.delivered) {
    try {
      const res = lanes.delivered(idList);
      if (Array.isArray(res)) deliveredLanes = res;
    } catch (e) {
      onLedgerError?.(e);
    }
  }

  const monitorRefs = typeof agentMonitor?.resolveNotificationRefs === 'function'
    ? agentMonitor.resolveNotificationRefs(idList)
    : [];
  const nonTerminalBlockedIds = new Set(
    monitorRefs.filter((r) => r.kind === 'blocked' && r.terminal === false).map((r) => r.id),
  );

  const closureRefs = new Set(deliveredLanes);
  for (const r of monitorRefs) {
    if (r.kind === 'blocked' && r.terminal === false) continue;
    if (r.agentId) closureRefs.add(r.agentId);
    if (r.id) closureRefs.add(r.id);
  }
  for (const id of idList) {
    if (!nonTerminalBlockedIds.has(id)) closureRefs.add(id);
  }

  const closed = closureRefs.size
    ? await closeByRefFn([...closureRefs], { reason: 'notify.delivered' })
    : [];
  return { deliveredLanes, closed };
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
