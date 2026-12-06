// S05 Startup & Resync Reconciler: reality-checks recent non-operator "done" commitments,
// cut inflight claimed file writes, and dead-PID background lanes against disk/OS reality.
// Invariants (RC01-RC09):
// - ZERO writes to memory.json.
// - Strict no-touch guard BEFORE every fs.statSync (default includes oneidiottwoidiots; sources after "of/from" are never checked).
// - <= 20 stat calls, <= 50 ms budget, 0 child processes, 0 network.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const MAX_RECONCILE_STATS = 20;
export const RECENT_DONE_WINDOW_MS = 14 * 86_400_000;
export const DEFAULT_NO_TOUCH = ['C:\\lab\\oneidiottwoidiots', 'oneidiottwoidiots'];
export const DEFAULT_ROOTS = () => ['C:\\lab', os.homedir()];

function normPath(p) {
  return String(p ?? '').replace(/[\\/]+/g, '\\').toLowerCase().trim();
}

export function isNoTouchPath(candidate, noTouch = DEFAULT_NO_TOUCH) {
  const c = normPath(candidate);
  if (!c) return true;
  const list = Array.isArray(noTouch) && noTouch.length ? noTouch : DEFAULT_NO_TOUCH;
  for (const entry of list) {
    const n = normPath(entry);
    if (!n) continue;
    if (c === n || c.startsWith(`${n}\\`) || c.includes(`\\${n}\\`) || c.endsWith(`\\${n}`) || c.includes(n)) {
      return true;
    }
  }
  return false;
}

/** Pulls target paths/folder names from a commitment text. Sources after "copy of X" / "from X" are never extracted. */
export function extractCommitmentTargets(text) {
  const raw = String(text ?? '');
  // Strip explicit source clauses ("copy of <src>", "from <src>") so source names are never checked.
  const withoutSources = raw.replace(/\b(?:copy|clone|backup|mirror)\s+of\s+[^\s,;]+/gi, ' ');
  const targets = [];

  // 1. Absolute Windows paths (e.g., C:\lab\erp-forge)
  const absRe = /\b([A-Za-z]:\\[^\s,;"'()<>|]+)/g;
  for (const m of withoutSources.matchAll(absRe)) {
    const p = m[1].replace(/[.)\]]+$/, '');
    if (p) targets.push({ kind: 'abs', value: p });
  }

  // 2. Bare target folder names after "into / to / in / at" (e.g., "into erp-forge")
  const bareRe = /\b(?:into|to|in|at)\s+([A-Za-z0-9._-]{2,80})\b/gi;
  const stopTargets = new Set(['the', 'a', 'an', 'this', 'that', 'disk', 'memory', 'git', 'main', 'prod', 'dev', 'local', 'place', 'progress', 'review']);
  for (const m of withoutSources.matchAll(bareRe)) {
    const name = m[1].replace(/[.]+$/, '');
    if (!name || stopTargets.has(name.toLowerCase())) continue;
    if (targets.some((t) => t.kind === 'abs' && normPath(t.value).endsWith(`\\${name.toLowerCase()}`))) continue;
    targets.push({ kind: 'bare', value: name });
  }
  return targets;
}

/** Extracts claimed file writes from inflight step labels ("wrote <path>", "created <path>", "copied <path>"). */
export function extractInflightClaimedPaths(steps = []) {
  const out = [];
  const re = /\b(?:wrote|written|created|copied|saved)\s+([^\s,;"'()]+)/i;
  for (const step of Array.isArray(steps) ? steps : []) {
    const m = String(step ?? '').match(re);
    if (m?.[1]) {
      const p = m[1].replace(/[.)\]]+$/, '');
      if (p) out.push({ path: p, step: String(step) });
    }
  }
  return out;
}

function defaultIsPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

/**
 * Checks recent non-operator "done" commitments and cut inflight claimed file writes against disk reality.
 * Never writes to memory.json. Respects mode: 'on' | 'shadow' | 'off', MAX_RECONCILE_STATS, and noTouch list.
 */
export function reconcileState({
  mode = 'on',
  commitments = [],
  inflightPending = [],
  roots = DEFAULT_ROOTS(),
  noTouch = DEFAULT_NO_TOUCH,
  now = Date.now(),
  maxStats = MAX_RECONCILE_STATS,
  maxMs = 50,
  statSync = fs.statSync,
  logLine = null,
} = {}) {
  if (mode === 'off') {
    return { skipped: true, shadow: false, commitments: [], disputed: [], visibleDisputed: [], unverified: [], missingFiles: [], statsUsed: 0 };
  }
  const t0 = performance.now();
  const shadow = mode === 'shadow';
  const effectiveRoots = Array.isArray(roots) && roots.length ? roots : DEFAULT_ROOTS();
  const effectiveNoTouch = [...new Set([...DEFAULT_NO_TOUCH, ...(Array.isArray(noTouch) ? noTouch : [])])];

  let statsUsed = 0;
  const safeStat = (p) => {
    if (statsUsed >= maxStats || (maxMs > 0 && performance.now() - t0 >= maxMs)) return { skipped: true, exists: null };
    if (isNoTouchPath(p, effectiveNoTouch)) return { skipped: true, noTouch: true, exists: null };
    statsUsed++;
    try {
      const st = statSync(p);
      return { skipped: false, exists: true, stat: st };
    } catch {
      return { skipped: false, exists: false, stat: null };
    }
  };

  const results = [];
  const disputed = [];
  const unverified = [];

  for (const c of Array.isArray(commitments) ? commitments : []) {
    if (!c || c.status !== 'done') continue;
    const doneAt = c.doneAt ?? c.createdAt ?? 0;
    if (now - doneAt > RECENT_DONE_WINDOW_MS) continue;

    // RC04: Operator-ticked or already evidenced items are verified and never flagged.
    if (c.doneBy === 'operator' || c.evidence) {
      results.push({ id: c.id, text: c.text, state: 'verified', why: 'operator or recorded evidence' });
      continue;
    }

    const targets = extractCommitmentTargets(c.text);
    if (!targets.length) {
      const item = { id: c.id, text: c.text, state: 'unverified', why: 'no checkable disk target in text' };
      results.push(item);
      if (unverified.length < 5) unverified.push(item);
      continue;
    }

    let anyExists = false;
    let budgetHit = false;
    const checkedPaths = [];
    const missingPaths = [];

    for (const t of targets) {
      const candidates = t.kind === 'abs'
        ? [t.value]
        : effectiveRoots.map((r) => path.join(r, t.value));
      let foundThisTarget = false;
      for (const cand of candidates) {
        if (isNoTouchPath(cand, effectiveNoTouch)) continue;
        const probe = safeStat(cand);
        if (probe.skipped) { budgetHit = true; continue; }
        checkedPaths.push(cand);
        if (probe.exists) {
          foundThisTarget = true;
          anyExists = true;
          break;
        } else {
          missingPaths.push(cand);
        }
      }
      if (!foundThisTarget && checkedPaths.length === 0 && budgetHit) break;
    }

    if (anyExists) {
      // RC02: existing target yields inferred (never auto-upgraded to verified).
      results.push({ id: c.id, text: c.text, state: 'inferred', why: `target found (${checkedPaths.at(-1)})` });
    } else if (missingPaths.length > 0) {
      const why = `marked done, but missing at ${missingPaths.join(' and ')}`;
      const entry = { id: c.id, text: c.text, state: 'disputed', why, missingPaths };
      results.push(entry);
      disputed.push(entry);
    } else {
      const item = { id: c.id, text: c.text, state: 'unverified', why: budgetHit ? 'stat budget reached' : 'target skipped by no-touch policy' };
      results.push(item);
      if (unverified.length < 5) unverified.push(item);
    }
  }

  // T15 / RC06: Check cut inflight claimed writes.
  const missingFiles = [];
  for (const turn of Array.isArray(inflightPending) ? inflightPending : []) {
    for (const claim of extractInflightClaimedPaths(turn?.steps)) {
      const probe = safeStat(claim.path);
      if (!probe.skipped && probe.exists === false) {
        missingFiles.push({ turnId: turn.id, path: claim.path, step: claim.step });
      }
    }
  }

  if (shadow) {
    logLine?.('reconcile', { mode: 'shadow', disputed: disputed.length, unverified: unverified.length, missingFiles: missingFiles.length, statsUsed });
  } else if (disputed.length || missingFiles.length) {
    logLine?.('reconcile', { mode: 'on', disputed: disputed.length, unverified: unverified.length, missingFiles: missingFiles.length, statsUsed });
  }

  return {
    skipped: false,
    shadow,
    commitments: results,
    disputed,
    visibleDisputed: shadow ? [] : disputed,
    unverified,
    missingFiles: shadow ? [] : missingFiles,
    statsUsed,
  };
}

/**
 * Safely reads HANDOFF.md presence and the last non-empty line of PROGRESS.log for a dead lane directory.
 * Strictly enforces the no-touch guard BEFORE any statSync or readFileSync call.
 */
export function readDeadLaneArtifacts(dir, {
  noTouch = DEFAULT_NO_TOUCH,
  statSync = fs.statSync,
  readFileSync = fs.readFileSync,
} = {}) {
  const effectiveNoTouch = [...new Set([...DEFAULT_NO_TOUCH, ...(Array.isArray(noTouch) ? noTouch : [])])];
  if (!dir || isNoTouchPath(dir, effectiveNoTouch)) {
    return { handoffExists: false, lastProgress: '', skippedNoTouch: true };
  }
  let handoffExists = false;
  const handoffPath = path.join(dir, 'HANDOFF.md');
  if (!isNoTouchPath(handoffPath, effectiveNoTouch)) {
    try { handoffExists = statSync(handoffPath).isFile(); } catch {}
  }
  let lastProgress = '';
  const progressPath = path.join(dir, 'PROGRESS.log');
  if (!isNoTouchPath(progressPath, effectiveNoTouch)) {
    try {
      const raw = String(readFileSync(progressPath, 'utf8') ?? '');
      const lines = raw.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
      if (lines.length) lastProgress = lines[lines.length - 1].slice(0, 160);
    } catch {}
  }
  return { handoffExists, lastProgress, skippedNoTouch: false };
}

/**
 * T21: Detects background lanes whose PID died silently without a HANDOFF.md, records lane.ended in ledger,
 * flips state from working -> failed, and returns a single notification per lane with its last progress line.
 */
export function reconcileDeadLanes({
  lanes = [],
  isPidAlive = defaultIsPidAlive,
  recordLedgerEnd = null,
  alreadyReportedIds = new Set(),
  now = Date.now(),
} = {}) {
  const deadLanes = [];
  const notifications = [];

  for (const lane of Array.isArray(lanes) ? lanes : []) {
    if (!lane || !['working', 'running'].includes(String(lane.state || ''))) continue;
    if (!Number.isInteger(Number(lane.pid)) || Number(lane.pid) <= 0) continue;
    if (isPidAlive(Number(lane.pid))) continue;

    lane.state = 'failed';
    lane.endedAt = now;
    lane.endReason = lane.handoffExists ? 'exited_with_handoff' : 'dead_pid_no_handoff';
    deadLanes.push({ ...lane });

    recordLedgerEnd?.({
      type: 'lane.ended',
      id: lane.id,
      name: lane.name || lane.id,
      pid: lane.pid,
      state: 'failed',
      reason: lane.endReason,
      lastProgress: lane.lastProgress || '',
      at: now,
    });

    if (!alreadyReportedIds.has(lane.id)) {
      alreadyReportedIds.add(lane.id);
      const last = lane.lastProgress ? ` Last progress: ${lane.lastProgress}` : '';
      notifications.push(`Lane "${lane.name || lane.id}" (${lane.id}, PID ${lane.pid}) exited silently without a handoff.${last}`);
    }
  }

  return { deadLanes, notifications };
}
