// Canonical memory/rules/skills/routines parity, outside-edit reload helpers, and two-phase "Jarvis, resync".
// Leaf module (depends only on datadir.mjs and text.mjs) so store.mjs, jobs.mjs, skills.mjs, and sidekick.mjs
// can all import this single choke point with zero circular-dependency risk.
//
// Invariant: synchronization between facts, rules, skills, routines (jobs) and knowledge-index.json is
// canonical, unconditional, and unavoidable. No setting may disable write-time or pre-prompt index parity;
// memAutoReload: false disables ONLY automatic reload of outside edits on store files.
import { randomBytes } from 'node:crypto';
import { closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { dataPaths } from './datadir.mjs';
import { unicodeWords } from './textnorm.mjs';

const STOP = new Set(
  'the a an and or but to of in on at for with is are was were be it this that my me i you your his her its our their what how when where why can do does just like about from have has had will would should could not no yes so if then than'.split(' '),
);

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

function deriveKeywords(text, explicit = [], fallback = 'general') {
  const fromExplicit = Array.isArray(explicit)
    ? [...new Set(explicit.map(normalizeKeyword).filter(Boolean))]
    : [];
  if (fromExplicit.length) return fromExplicit.slice(0, 8);
  const tokens = [...unicodeWords(String(text ?? ''), { stop: STOP })]
    .map(normalizeKeyword)
    .filter((w) => w.length >= 2);
  const uniq = [...new Set(tokens)].slice(0, 6);
  return uniq.length ? uniq : [fallback];
}

/** Returns { exists, mtimeMs, size } for cheap external-edit detection; never throws. */
export function statStamp(file) {
  try {
    const st = statSync(file);
    return { exists: true, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return { exists: false, mtimeMs: 0, size: 0 };
  }
}

export function stampChanged(prev, next) {
  if (!prev) return true;
  if (prev.exists !== next.exists) return true;
  if (!next.exists) return false;
  return prev.mtimeMs !== next.mtimeMs || prev.size !== next.size;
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
  for (const k of keywords) {
    if (!k) continue;
    const cur = index.subjects[k];
    if (!cur || typeof cur !== 'object') {
      index.subjects[k] = { label: k, aliases: [k] };
    } else {
      const aliases = Array.isArray(cur.aliases) ? cur.aliases.slice() : [];
      if (!aliases.includes(k)) aliases.unshift(k);
      index.subjects[k] = { ...cur, label: cur.label || k, aliases };
    }
  }
}

export function buildFactIndexEntry(fact, existing = null) {
  const id = String(fact.id);
  const isRule = fact.rule === true || fact.memoryType === 'rule';
  const memoryType = isRule ? 'rule' : (fact.memoryType || existing?.memoryType || 'history');
  const keywords = deriveKeywords(fact.text, fact.keywords?.length ? fact.keywords : existing?.keywords, isRule ? 'rule' : 'memory');
  const context = String(fact.context || existing?.context || fact.text || '').trim().slice(0, 400);
  return {
    kind: 'fact',
    id,
    memoryType,
    rule: isRule,
    text: String(fact.text ?? ''),
    keywords,
    context,
  };
}

export function buildSkillIndexEntry(skill, existing = null) {
  const slug = String(skill.slug);
  const desc = String(skill.description || existing?.howToSummary || skill.name || slug).trim();
  const seedKw = Array.isArray(skill.keywords) && skill.keywords.length
    ? skill.keywords
    : (Array.isArray(existing?.keywords) && existing.keywords.length ? existing.keywords : [slug, ...deriveKeywords(`${skill.name ?? ''} ${desc}`, [], slug)]);
  const keywords = [...new Set(seedKw.map(normalizeKeyword).filter(Boolean))].slice(0, 8);
  return {
    kind: 'skill',
    id: slug,
    name: String(skill.name || slug),
    keywords: keywords.length ? keywords : [normalizeKeyword(slug) || 'skill'],
    context: String(skill.context || existing?.context || desc).trim().slice(0, 400),
    paths: Array.isArray(skill.paths) && skill.paths.length ? skill.paths : (skill.path ? [skill.path] : (existing?.paths ?? [slug])),
    project: String(skill.project || existing?.project || 'Jarvis skills'),
    howToSummary: desc.slice(0, 240),
  };
}

export function buildJobIndexEntry(job, existing = null) {
  const id = String(job.id);
  const title = String(job.title || 'Scheduled routine').trim();
  const brief = String(job.brief || title).trim();
  const keywords = deriveKeywords(`${title} ${brief}`, job.keywords?.length ? job.keywords : existing?.keywords, 'routine');
  return {
    kind: 'job',
    id,
    title,
    keywords,
    context: brief.slice(0, 400),
    why: title,
    when: job.due != null ? new Date(job.due).toISOString() : 'manual',
    frequency: String(job.repeat || 'once'),
    service: String(job.type || 'researcher'),
    access: job.paused ? 'paused' : 'active',
    accounts: Array.isArray(existing?.accounts) && existing.accounts.length ? existing.accounts : ['local'],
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

// ---------- Unconditional full parity reconciliation (no off-switch) ----------

/**
 * Reconciles live { facts, skills, jobs } against knowledge-index.json unconditionally.
 * - Rebuilds any missing or stale entries (preserving existing keywords/context where valid).
 * - Prunes orphaned entries pointing to deleted facts/skills/jobs.
 * - Preserves operator subject aliases[].
 * - Writes knowledge-index.json ONLY when drift or missing/corrupt index is detected (0 writes when clean).
 */
export function ensureIndexParity({ facts = [], skills = [], jobs = [], indexFile = defaultIndexFile(), logLine = null } = {}) {
  const { index, missingOrCorrupt } = readIndexSync(indexFile);
  const expected = new Map();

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

  let rebuilt = 0;
  let updated = 0;
  let pruned = 0;
  let dirty = missingOrCorrupt;

  // Rebuild missing or stale entries.
  for (const [key, entry] of expected) {
    const cur = index.entries[key];
    if (!cur) {
      index.entries[key] = entry;
      ensureSubjects(index, entry.keywords);
      rebuilt++;
      dirty = true;
    } else if (!entriesEqual(cur, entry)) {
      index.entries[key] = entry;
      ensureSubjects(index, entry.keywords);
      updated++;
      dirty = true;
    } else {
      // Ensure every keyword exists in subjects without disturbing operator aliases[].
      const beforeKeys = Object.keys(index.subjects).length;
      ensureSubjects(index, entry.keywords);
      if (Object.keys(index.subjects).length !== beforeKeys) dirty = true;
    }
  }

  // Prune orphaned entries for managed store prefixes (preserve operator subjects & aliases[]).
  for (const key of Object.keys(index.entries)) {
    const managed = key.startsWith('fact:') || key.startsWith('memory:') || key.startsWith('skill:') || key.startsWith('job:') || key.startsWith('routine:');
    if (managed && !expected.has(key)) {
      delete index.entries[key];
      pruned++;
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
  listFacts = () => [],
  listSkills = () => [],
  listJobs = () => [],
  indexFile = defaultIndexFile(),
  logLine = null,
} = {}) {
  const reloaded = [];
  if (autoReload !== false) {
    if (reloadConfig?.()) reloaded.push('settings');
    if (reloadMemory?.()) reloaded.push('memory');
    if (reloadJobs?.()) reloaded.push('jobs');
  }
  // Unconditional & unavoidable: index parity ALWAYS runs regardless of autoReload or any setting.
  const parity = ensureIndexParity({
    facts: listFacts(),
    skills: listSkills(),
    jobs: listJobs(),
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
  getRecoveryInfo = null,
  listFacts = () => [],
  listSkills = () => [],
  listJobs = () => [],
  clearLiveBlocks = null,
  config = {},
  indexFile = defaultIndexFile(),
  logLine = null,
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

  const factsNow = listFacts();
  const skillsNow = listSkills();
  const jobsNow = listJobs();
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
    indexFile,
    logLine,
  });

  clearLiveBlocks?.();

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
  logLine?.('mem_resync', { phase1Ms: Math.round(phase1Ms), reloaded, parity, switchesOff: switchesOff.length });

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
    summary,
    reloaded,
    diffs: {
      facts: afterCounts.facts - beforeCounts.facts,
      rules: afterCounts.rules - beforeCounts.rules,
      skills: afterCounts.skills - beforeCounts.skills,
      jobs: afterCounts.jobs - beforeCounts.jobs,
    },
    parity,
    switchesOff,
    recovered,
    phase2Promise,
  };
}
