// S10 Two-Pass Zero-Loss Migration Generator (C03, D5, AC5):
// Standalone offline staging pipeline. Reads ONLY from supplied (copied) Data/Skills directories and NEVER
// writes to any live store. Always creates timestamped byte-identical backups in <outDir>/backups/pre-unify-<ts>/,
// runs Pass A (deterministic script:*, 0 LLM calls) + optional Pass B (explicitly tagged "PROPOSAL (model, non-deterministic)"),
// and emits the 4 D5 confirm-card category batches with per-item override slots.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isIdentityFact } from './ctxlayers.mjs';
import { loadCanonStaging, normalizeKeyword } from './memunify.mjs';
import { detectContradictions, scoreDedupe } from './reviewqueue.mjs';

const RULE_TEXT_RE = /\b(always|never|must|rule:|as a rule|forbidden|read-only|untouchable|do not|don't)\b/i;
const ISO_DATE_RE = /\b(20\d{2}-\d{2}-\d{2})\b/;
const TEMP_EXPIRED_RE = /\b(today only|for 24 hours)\b/i;

function readJsonSafe(file, fallback = null) {
  try {
    if (!file || !fs.existsSync(file)) return fallback;
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

function copyDirRecursive(src, dst) {
  if (!src || !fs.existsSync(src)) return;
  fs.mkdirSync(dst, { recursive: true, mode: 0o700 });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const s = path.join(src, entry.name);
    const d = path.join(dst, entry.name);
    if (entry.isDirectory()) copyDirRecursive(s, d);
    else fs.copyFileSync(s, d);
  }
}

function readSkillsFromDir(skillsDir) {
  if (!skillsDir || !fs.existsSync(skillsDir)) return [];
  const out = [];
  for (const entry of fs.readdirSync(skillsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const mdFile = path.join(skillsDir, entry.name, 'SKILL.md');
    if (!fs.existsSync(mdFile)) continue;
    const raw = fs.readFileSync(mdFile, 'utf8');
    const nameMatch = raw.match(/^name:\s*(.+)$/m);
    const descMatch = raw.match(/^description:\s*(.+)$/m);
    out.push({
      slug: entry.name,
      name: (nameMatch?.[1] || entry.name).trim(),
      description: (descMatch?.[1] || '').trim(),
      raw,
      path: mdFile,
    });
  }
  return out;
}

function detectExpiredTimestamp(fact, runTime) {
  if (fact?.expiresAt != null && Number.isFinite(Number(fact.expiresAt)) && Number(fact.expiresAt) < runTime) {
    return Number(fact.expiresAt);
  }
  const text = String(fact?.text ?? '');
  const iso = text.match(ISO_DATE_RE);
  if (iso) {
    const parsed = Date.parse(`${iso[1]}T23:59:59Z`);
    if (Number.isFinite(parsed) && parsed < runTime) return parsed;
  }
  if (TEMP_EXPIRED_RE.test(text) && fact?.createdAt && (runTime - fact.createdAt) > 86_400_000) {
    return fact.createdAt + 86_400_000;
  }
  return null;
}

/**
 * Runs the two-pass offline staging migration and writes backups + 4 D5 category batches ONLY inside `outDir`.
 * Strictly refuses if `outDir` is inside `dataDir` or `skillsDir` so live/source stores are never mutated.
 */
export async function runMigrationStaging({
  dataDir,
  skillsDir = null,
  canonFile = null,
  outDir,
  runTime = Date.now(),
  askModel = null,
} = {}) {
  if (!dataDir || !outDir) throw new Error('runMigrationStaging requires dataDir and outDir.');
  const absData = path.resolve(dataDir);
  const absOut = path.resolve(outDir);
  const absSkills = skillsDir ? path.resolve(skillsDir) : null;
  if (absOut === absData || absOut.startsWith(absData + path.sep)) {
    throw new Error('Refusing to write staging output inside source dataDir (originals must stay untouched).');
  }
  if (absSkills && (absOut === absSkills || absOut.startsWith(absSkills + path.sep))) {
    throw new Error('Refusing to write staging output inside source skillsDir.');
  }

  // 1. Create timestamped byte-identical backups of all source files inside outDir/backups/pre-unify-<ts>/.
  const stamp = new Date(runTime).toISOString().replace(/[:.]/g, '-');
  const backupDir = path.join(absOut, 'backups', `pre-unify-${stamp}`);
  fs.mkdirSync(backupDir, { recursive: true, mode: 0o700 });
  for (const name of ['memory.json', 'knowledge-index.json', 'jobs.json', 'working-set.json']) {
    const src = path.join(absData, name);
    if (fs.existsSync(src)) fs.copyFileSync(src, path.join(backupDir, name));
  }
  if (absSkills && fs.existsSync(absSkills)) {
    copyDirRecursive(absSkills, path.join(backupDir, 'Skills'));
  }

  // 2. Load read-only copies of stores.
  const mem = readJsonSafe(path.join(absData, 'memory.json'), { version: 1, facts: [], commitments: [] });
  const idx = readJsonSafe(path.join(absData, 'knowledge-index.json'), { version: 1, subjects: {}, entries: {} });
  const jobsData = readJsonSafe(path.join(absData, 'jobs.json'), { version: 1, jobs: [] });
  const facts = Array.isArray(mem?.facts) ? mem.facts : [];
  const entries = idx?.entries && typeof idx.entries === 'object' ? idx.entries : {};
  const skills = readSkillsFromDir(absSkills);
  const canonEntries = canonFile ? loadCanonStaging(canonFile) : [];

  const batch1 = []; // Rules / Identity
  const batch2 = []; // Contradictions / Expired
  const batch3 = []; // Duplicates / Keywords
  const batch4 = []; // Skills / Canon

  const ambiguousForPassB = [];
  const seenPriorFacts = [];

  // 3. Pass A — Deterministic Script (0 LLM calls, repeatable).
  for (const f of facts) {
    if (!f?.id || !f?.text) continue;
    const idxEntry = entries[`fact:${f.id}`] ?? entries[`memory:${f.id}`] ?? null;
    const hydratedKw = Array.isArray(f.keywords) && f.keywords.length
      ? f.keywords.map(normalizeKeyword).filter(Boolean)
      : (Array.isArray(idxEntry?.keywords) ? idxEntry.keywords.map(normalizeKeyword).filter(Boolean) : []);
    const hydratedCtx = String(f.context || idxEntry?.context || '').trim();
    const hydratedType = f.memoryType || idxEntry?.memoryType || null;
    const needsManualKeyword = hydratedKw.length === 0;

    // Check 1: Expired?
    const expiredTs = detectExpiredTimestamp(f, runTime);
    if (expiredTs != null) {
      batch2.push({
        id: f.id,
        kind: 'fact',
        category: 'expired',
        originalText: f.text,
        sourceMethod: 'script:expired-date',
        tag: 'DETERMINISTIC',
        proposed: { expiresAt: expiredTs, keywords: hydratedKw, memoryType: hydratedType || 'history', context: hydratedCtx || f.text },
        rationale: `Explicit date/TTL expired before ${new Date(runTime).toISOString().slice(0, 10)}`,
        override: { selected: true, memoryType: null, keywords: null, action: 'archive_expired' },
      });
      seenPriorFacts.push({ ...f, keywords: hydratedKw });
      continue;
    }

    // Check 2: Contradiction against earlier facts (C02 Stage 1)?
    const clash = detectContradictions({ ...f, keywords: hydratedKw }, seenPriorFacts);
    if (clash) {
      batch2.push({
        id: f.id,
        kind: 'fact',
        category: 'contradiction',
        originalText: f.text,
        sourceMethod: `script:contradiction-${clash.reason}`,
        tag: 'DETERMINISTIC',
        proposed: {
          confidence: 'disputed',
          conflictIds: clash.conflictIds,
          conflicts: clash.conflicts,
          keywords: hydratedKw,
          memoryType: hydratedType || (RULE_TEXT_RE.test(f.text) ? 'rule' : 'history'),
          context: hydratedCtx || f.text,
        },
        rationale: `Stage-1 ${clash.reason} clash against ${clash.conflictIds.join(', ')}`,
        override: { selected: true, memoryType: null, keywords: null, action: 'review_clash' },
      });
      seenPriorFacts.push({ ...f, keywords: hydratedKw });
      continue;
    }

    // Check 3: Duplicate / paraphrase against earlier facts (C01)?
    let dupMatch = null;
    for (const prev of seenPriorFacts) {
      const sc = scoreDedupe(f.text, prev.text, { kind: 'fact' });
      if (sc.decision === 'block' || sc.decision === 'warn') {
        dupMatch = { id: prev.id, text: prev.text, score: sc };
        break;
      }
    }
    if (dupMatch) {
      batch3.push({
        id: f.id,
        kind: 'fact',
        category: 'duplicate',
        originalText: f.text,
        sourceMethod: `script:dedupe-${dupMatch.score.decision}`,
        tag: 'DETERMINISTIC',
        proposed: { duplicateOf: dupMatch.id, existingText: dupMatch.text, keywords: hydratedKw, memoryType: hydratedType || 'history', context: hydratedCtx || f.text },
        rationale: `C01 ${dupMatch.score.decision} duplicate of ${dupMatch.id} (overlap=${dupMatch.score.overlap.toFixed(2)}, jaccard=${dupMatch.score.jaccard.toFixed(2)})`,
        override: { selected: true, memoryType: null, keywords: null, action: 'merge_or_replace' },
      });
      seenPriorFacts.push({ ...f, keywords: hydratedKw });
      continue;
    }

    // Check 4: Identity or Rule -> Batch 1
    const isId = isIdentityFact({ ...f, memoryType: hydratedType });
    const isRule = f.rule === true || hydratedType === 'rule' || RULE_TEXT_RE.test(f.text);
    if (isId || isRule) {
      batch1.push({
        id: f.id,
        kind: 'fact',
        category: isId ? 'identity' : 'rule',
        originalText: f.text,
        sourceMethod: isId ? 'script:identity' : 'script:rule',
        tag: 'DETERMINISTIC',
        proposed: {
          identity: isId || undefined,
          rule: isRule || undefined,
          memoryType: isRule ? 'rule' : (hydratedType || 'preference'),
          keywords: hydratedKw,
          needsManualKeyword,
          context: hydratedCtx || f.text,
        },
        rationale: isId ? 'Matched deterministic identity classifier' : 'Matched deterministic rule marker or existing rule index',
        override: { selected: true, memoryType: null, keywords: null, action: 'confirm' },
      });
      seenPriorFacts.push({ ...f, keywords: hydratedKw });
      continue;
    }

    // Check 5: Remaining / needsManualKeyword -> Batch 3 (and candidate for Pass B if ambiguous)
    const staged = {
      id: f.id,
      kind: 'fact',
      category: needsManualKeyword ? 'needs_keyword' : 'keyword_hydrated',
      originalText: f.text,
      sourceMethod: 'script:keyword-hydrate',
      tag: 'DETERMINISTIC',
      proposed: {
        keywords: hydratedKw,
        needsManualKeyword,
        memoryType: hydratedType || 'history',
        context: hydratedCtx || '',
      },
      rationale: needsManualKeyword ? 'No existing subject keyword; flagged for manual keyword or Pass B proposal' : 'Hydrated from existing knowledge-index.json',
      override: { selected: true, memoryType: null, keywords: null, action: 'confirm' },
    };
    batch3.push(staged);
    if (needsManualKeyword || !hydratedCtx) ambiguousForPassB.push(staged);
    seenPriorFacts.push({ ...f, keywords: hydratedKw });
  }

  // Batch 4: Skills & Canon entries (plus jobs inventory summary)
  for (const sk of skills) {
    const idxEntry = entries[`skill:${sk.slug}`] ?? null;
    batch4.push({
      id: sk.slug,
      kind: 'skill',
      category: 'skill',
      originalText: `${sk.name}: ${sk.description}`.trim(),
      sourceMethod: 'script:skill-scan',
      tag: 'DETERMINISTIC',
      proposed: {
        slug: sk.slug,
        name: sk.name,
        description: sk.description,
        keywords: idxEntry?.keywords ?? [normalizeKeyword(sk.slug)],
        context: idxEntry?.context || sk.description || sk.name,
      },
      rationale: 'Scanned from Skills/*/SKILL.md (originals untouched)',
      override: { selected: true, memoryType: null, keywords: null, action: 'confirm' },
    });
  }
  for (const ce of canonEntries) {
    batch4.push({
      id: ce.id,
      kind: 'canon',
      category: 'canon',
      originalText: ce.text,
      sourceMethod: 'script:canon-staging',
      tag: 'DETERMINISTIC',
      proposed: {
        keywords: ce.keywords ?? ['canon'],
        context: ce.context || ce.text,
      },
      rationale: 'Loaded from S6 canon staging file',
      override: { selected: true, memoryType: null, keywords: null, action: 'confirm' },
    });
  }

  // 4. Pass B — Optional Model Proposal Pass ONLY on Pass A's ambiguous items, explicitly labeled non-deterministic!
  if (typeof askModel === 'function' && ambiguousForPassB.length > 0) {
    const proposals = await askModel(ambiguousForPassB.map((x) => ({ id: x.id, text: x.originalText })));
    const byId = new Map((Array.isArray(proposals) ? proposals : []).filter((p) => p?.id).map((p) => [p.id, p]));
    for (const item of ambiguousForPassB) {
      const prop = byId.get(item.id);
      if (!prop) continue;
      item.sourceMethod = 'model-proposal';
      item.tag = 'PROPOSAL (model, non-deterministic)';
      item.proposed = {
        ...item.proposed,
        ...(Array.isArray(prop.keywords) && prop.keywords.length ? { keywords: prop.keywords.map(normalizeKeyword).filter(Boolean), needsManualKeyword: false } : {}),
        ...(prop.memoryType ? { memoryType: prop.memoryType } : {}),
        ...(prop.context ? { context: String(prop.context).trim().slice(0, 400) } : {}),
      };
      item.rationale = String(prop.rationale || 'Side-model proposal for ambiguous item').slice(0, 200);
    }
  }

  const batches = [
    { batch: 1, file: 'batch-1-rules-identity.json', title: 'Batch 1: Rules/Identity', items: batch1 },
    { batch: 2, file: 'batch-2-contradictions-expired.json', title: 'Batch 2: Contradictions/Expired', items: batch2 },
    { batch: 3, file: 'batch-3-duplicates-keywords.json', title: 'Batch 3: Duplicates/Keywords', items: batch3 },
    { batch: 4, file: 'batch-4-skills-canon.json', title: 'Batch 4: Skills/Canon', items: batch4 },
  ];

  const batchesDir = path.join(absOut, 'batches');
  fs.mkdirSync(batchesDir, { recursive: true, mode: 0o700 });
  for (const b of batches) {
    fs.writeFileSync(path.join(batchesDir, b.file), JSON.stringify({ version: 1, ...b }, null, 2), { mode: 0o600 });
  }
  const manifest = {
    version: 1,
    generatedAt: new Date(runTime).toISOString(),
    readOnlySource: true,
    backupDir,
    counts: {
      facts: facts.length,
      skills: skills.length,
      jobs: Array.isArray(jobsData?.jobs) ? jobsData.jobs.length : 0,
      canon: canonEntries.length,
      batches: batches.map((b) => ({ batch: b.batch, title: b.title, count: b.items.length, file: b.file })),
    },
  };
  fs.writeFileSync(path.join(absOut, 'manifest.json'), JSON.stringify(manifest, null, 2), { mode: 0o600 });
  return { backupDir, batchesDir, manifest, batches };
}

// Standalone CLI entry (only runs when invoked directly as main script).
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const arg = (flag) => {
    const i = process.argv.indexOf(flag);
    return i >= 0 ? process.argv[i + 1] : null;
  };
  const dataDir = arg('--data');
  const skillsDir = arg('--skills');
  const canonFile = arg('--canon');
  const outDir = arg('--out');
  if (!dataDir || !outDir) {
    console.error('Usage: node migrate-unify.mjs --data <copied-data-dir> [--skills <copied-skills-dir>] [--canon <canon.json>] --out <staging-out-dir>');
    process.exit(2);
  }
  const res = await runMigrationStaging({ dataDir, skillsDir, canonFile, outDir });
  console.log(JSON.stringify(res.manifest, null, 2));
}
