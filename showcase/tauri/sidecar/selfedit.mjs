// Operator-controlled approval gate for Jarvis in-house edits (`self_write`).
// Design invariants:
// - Default mode is ask-first; never auto-approved by `skipAllow`.
// - Every request names exact files, intended change, reason, test command, rollback expectation, and scope.
// - Decisions MUST carry `trusted: true` (trusted operator input from UI; synthetic/agent calls are rejected).
// - Session approval must be explicitly chosen (`decision === 'session'`), never inferred from a single yes,
//   is scoped to a root directory, expires automatically, and NEVER covers safety-policy files.
// - Modifying any safety-policy file requires once-only approval and immediately revokes all active grants +
//   bumps `policyEpoch` so a newly written rule cannot take effect in the same operation.
// - Every request, decision, expiration, consumption, and revocation is scrubbed and audit-logged.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import nodePath from 'node:path';
import { isSafetyPolicyPath, isSelfPath } from './safety.mjs';

const posix = nodePath.posix;
const slash = (p) => String(p ?? '').replace(/\\/g, '/');
const fold = (p) => slash(p).toLowerCase();
const isAbs = (p) => p.startsWith('/') || /^[a-z]:\//i.test(p);
const normPath = (p, home) => {
  const s = slash(p).trim(), h = slash(home);
  const abs = s === '~' ? h : s.startsWith('~/') ? posix.join(h, s.slice(2)) : isAbs(s) ? s : posix.join(h, s);
  return posix.normalize(abs).replace(/(.)\/$/, '$1');
};

export const REQUEST_TTL_MS = 2 * 60_000;      // unanswered prompt expires in 2 minutes
export const ONCE_GRANT_TTL_MS = 5 * 60_000;   // single-use grant expires in 5 minutes if unused
export const SESSION_GRANT_TTL_MS = 15 * 60_000; // explicit session grant expires in 15 minutes
export const MAX_SESSION_TTL_MS = 30 * 60_000;

// Scrub any accidental token, API key, cookie, or private key before anything hits the audit log or prompt.
const AUDIT_SCRUB = [
  [/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g, '[redacted-key]'],
  [/\b(sk-[a-zA-Z0-9_-]{12,}|AIza[0-9A-Za-z_-]{20,}|gh[pousr]_[A-Za-z0-9_]{20,}|xox[baprs]-[A-Za-z0-9-]{12,}|AKIA[0-9A-Z]{16})\b/g, '[redacted-token]'],
  [/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]{8,}/gi, '$1 [redacted]'],
  [/\b(api[_-]?key|token|password|passwd|secret|cookie|authorization)\s*[:=]\s*[^\s,;'"}\]]+/gi, '$1=[redacted]'],
];
export function scrubAuditText(text, max = 300) {
  let s = String(text ?? '').replace(/\s+/g, ' ').trim();
  for (const [re, rep] of AUDIT_SCRUB) s = s.replace(re, rep);
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** Human-readable approval prompt shown to the operator with all required fields. */
export function formatApprovalPrompt(req) {
  const head = req.policyEdit ? 'SAFETY POLICY EDIT (once-only)' : 'IN-HOUSE EDIT APPROVAL';
  const files = req.files.slice(0, 6).join(', ') + (req.files.length > 6 ? ` (+${req.files.length - 6} more)` : '');
  const scopeNote = req.policyEdit
    ? 'Once-only (policy edits cannot use session approval)'
    : 'Choose Approve once or Approve session (15m)';
  return [
    `${head}`,
    `Files: ${files}`,
    `Change: ${req.intendedChange}`,
    `Reason: ${req.reason}`,
    `Test: ${req.testCommand}`,
    `Rollback: ${req.rollbackExpectation}`,
    `Scope: ${scopeNote}`,
  ].join('\n');
}

/** UI choices + trusted value mapping for an approval prompt. */
export function approvalChoices(req) {
  if (req.policyEdit) {
    return { choices: ['Approve once (policy)', 'Deny'], choiceValues: ['once', 'deny'] };
  }
  return {
    choices: ['Approve once', 'Approve session (15m)', 'Deny'],
    choiceValues: ['once', 'session', 'deny'],
  };
}

function commonScopeRoot(files, selfDirs, home) {
  const dirs = (selfDirs ?? []).map((d) => normPath(typeof d === 'string' ? d : d?.path ?? '', home)).filter(Boolean);
  for (const d of dirs) {
    const df = fold(d);
    if (files.every((f) => fold(f) === df || fold(f).startsWith(df + '/'))) return d;
  }
  if (files.length === 1) return posix.dirname(files[0]);
  const parts = files.map((f) => f.split('/'));
  const shared = [];
  for (let i = 0; i < parts[0].length; i++) {
    if (parts.every((p) => fold(p[i] ?? '') === fold(parts[0][i]))) shared.push(parts[0][i]);
    else break;
  }
  return shared.join('/') || posix.dirname(files[0]);
}

function insideRoot(file, root) {
  const f = fold(file), r = fold(root);
  return f === r || f.startsWith(r + '/');
}

/** Creates the stateful operator-approval manager for Jarvis self-edits. */
export function createSelfEditGate({
  auditFile = '',
  home = os.homedir(),
  selfDirs = () => [],
  enabled = () => false,
  now = () => Date.now(),
  requestTtlMs = REQUEST_TTL_MS,
  onceTtlMs = ONCE_GRANT_TTL_MS,
  sessionTtlMs = SESSION_GRANT_TTL_MS,
  onChange = () => {},
} = {}) {
  const pending = new Map();       // requestId -> request
  const onceGrants = new Map();    // grantId -> { id, files, policyEdit, policyEpoch, grantedAt, expiresAt }
  const sessionGrants = new Map(); // grantId -> { id, scopeRoot, policyEpoch, grantedAt, expiresAt }
  let policyEpoch = 1;
  let lastPolicyChangeAt = 0;

  const getSelfDirs = () => (typeof selfDirs === 'function' ? selfDirs() : selfDirs) ?? [];
  const isEnabled = () => (typeof enabled === 'function' ? !!enabled() : !!enabled);

  function writeAudit(event, data = {}) {
    if (!auditFile) return;
    const rec = {
      ts: new Date(now()).toISOString(),
      event,
      policyEpoch,
      ...data,
    };
    try {
      fs.mkdirSync(nodePath.dirname(auditFile), { recursive: true, mode: 0o700 });
      fs.appendFileSync(auditFile, JSON.stringify(rec) + '\n', { mode: 0o600 });
    } catch { /* audit failure never crashes sidecar */ }
  }

  function pruneExpired() {
    const t = now();
    let changed = false;
    for (const [id, req] of pending) {
      if (t > req.expiresAt) {
        pending.delete(id);
        writeAudit('expired', { requestId: id, files: req.files, policyEdit: req.policyEdit });
        changed = true;
      }
    }
    for (const [id, g] of onceGrants) {
      if (t > g.expiresAt) {
        onceGrants.delete(id);
        writeAudit('grant_expired', { grantId: id, scope: 'once', files: g.files });
        changed = true;
      }
    }
    for (const [id, g] of sessionGrants) {
      if (t > g.expiresAt) {
        sessionGrants.delete(id);
        writeAudit('grant_expired', { grantId: id, scope: 'session', scopeRoot: g.scopeRoot });
        changed = true;
      }
    }
    if (changed) onChange();
  }

  /** Prepares an auditable approval request. Does NOT approve anything. */
  function prepareRequest({ files, intendedChange, reason, testCommand, rollbackExpectation }) {
    pruneExpired();
    if (!isEnabled()) {
      return { ok: false, error: 'In-house edits are switched off. Enable "Allow Jarvis in-house edits" in General settings first.' };
    }
    const list = (Array.isArray(files) ? files : [files]).map((f) => String(f ?? '').trim()).filter(Boolean);
    if (!list.length) return { ok: false, error: 'At least one exact target file path is required.' };
    const normalized = [...new Set(list.map((f) => normPath(f, home)))];
    const dirs = getSelfDirs();
    if (!normalized.every((f) => isSelfPath(f, home, dirs))) {
      return { ok: false, error: 'Self-edit approval only covers Jarvis repo, config, data, or skills paths.' };
    }
    const policyEdit = normalized.some((f) => isSafetyPolicyPath(f, home));
    const change = scrubAuditText(intendedChange || 'Modify Jarvis file(s)', 260);
    const why = scrubAuditText(reason || 'In-house maintenance', 220);
    const testCmd = scrubAuditText(testCommand || 'npm test (in showcase/tauri/sidecar)', 180);
    const rollback = scrubAuditText(
      rollbackExpectation || (normalized.every((f) => !/\/Jarvis\/(Data|Skills)(\/|$)/i.test(f)) ? `git checkout -- ${normalized.map((f) => posix.basename(f)).join(' ')}` : 'Restore previous file backup'),
      180,
    );
    const t = now();
    const id = `se_${crypto.randomBytes(6).toString('hex')}`;
    const req = {
      id,
      createdAt: t,
      expiresAt: t + requestTtlMs,
      files: normalized,
      intendedChange: change,
      reason: why,
      testCommand: testCmd,
      rollbackExpectation: rollback,
      requestedScope: 'once',
      policyEdit,
      policyEpoch,
    };
    pending.set(id, req);
    writeAudit('requested', {
      requestId: id,
      files: normalized,
      intendedChange: change,
      reason: why,
      testCommand: testCmd,
      rollbackExpectation: rollback,
      policyEdit,
      expiresAt: new Date(req.expiresAt).toISOString(),
    });
    onChange();
    return { ok: true, request: req };
  }

  /** Records the operator's decision for a pending request. MUST come from trusted operator input (`trusted: true`). */
  function resolveDecision({ id, decision, trusted = false, ttlMs = null }) {
    pruneExpired();
    const req = pending.get(id);
    if (!req) {
      writeAudit('decision_missing_or_expired', { requestId: String(id ?? ''), decision: String(decision ?? ''), trusted: !!trusted });
      return { ok: false, error: 'Approval request not found or expired.' };
    }
    // Anti-self-approval: reject any untrusted / synthetic / agent-originated approval.
    if (trusted !== true) {
      writeAudit('rejected_untrusted', { requestId: id, decision: String(decision ?? ''), files: req.files, trusted: false });
      return { ok: false, error: 'Approval rejected: requires trusted human operator input.' };
    }
    const t = now();
    if (t > req.expiresAt) {
      pending.delete(id);
      writeAudit('expired', { requestId: id, files: req.files, policyEdit: req.policyEdit });
      onChange();
      return { ok: false, error: 'Approval request expired before decision.' };
    }
    if (req.policyEpoch !== policyEpoch) {
      pending.delete(id);
      writeAudit('invalidated_epoch', { requestId: id, files: req.files, reqEpoch: req.policyEpoch });
      onChange();
      return { ok: false, error: 'Approval request was invalidated by a safety policy change. Submit a fresh request.' };
    }

    const d = String(decision ?? '').trim().toLowerCase();
    // Never infer 'session' from a plain 'yes' or 'allow'; only explicit 'session' grants session scope.
    const normalizedDecision = d === 'session' ? 'session' : (d === 'once' || d === 'yes' || d === 'allow' ? 'once' : 'deny');

    if (normalizedDecision === 'deny') {
      pending.delete(id);
      writeAudit('denied', { requestId: id, files: req.files, policyEdit: req.policyEdit, trusted: true });
      onChange();
      return { ok: true, approved: false, decision: 'deny' };
    }

    if (normalizedDecision === 'session' && req.policyEdit) {
      // Policy edits can NEVER be session-scoped: leave no grant and reject.
      pending.delete(id);
      writeAudit('rejected_policy_session', { requestId: id, files: req.files, trusted: true });
      onChange();
      return { ok: false, error: 'Safety policy edits must be approved once-only, never session-scoped.' };
    }

    pending.delete(id);
    const grantId = `sg_${crypto.randomBytes(6).toString('hex')}`;
    if (normalizedDecision === 'session') {
      const dur = Math.min(MAX_SESSION_TTL_MS, Math.max(60_000, Number(ttlMs) || sessionTtlMs));
      const scopeRoot = commonScopeRoot(req.files, getSelfDirs(), home);
      const grant = { id: grantId, scope: 'session', scopeRoot, policyEdit: false, policyEpoch, grantedAt: t, expiresAt: t + dur };
      sessionGrants.set(grantId, grant);
      writeAudit('approved_session', {
        requestId: id, grantId, scope: 'session', scopeRoot, files: req.files,
        reason: req.reason, testCommand: req.testCommand, rollbackExpectation: req.rollbackExpectation,
        trusted: true, expiresAt: new Date(grant.expiresAt).toISOString(),
      });
      onChange();
      return { ok: true, approved: true, decision: 'session', grant };
    }

    const grant = { id: grantId, scope: 'once', files: [...req.files], policyEdit: req.policyEdit, policyEpoch, grantedAt: t, expiresAt: t + onceTtlMs };
    onceGrants.set(grantId, grant);
    writeAudit('approved_once', {
      requestId: id, grantId, scope: 'once', files: req.files, policyEdit: req.policyEdit,
      reason: req.reason, testCommand: req.testCommand, rollbackExpectation: req.rollbackExpectation,
      trusted: true, expiresAt: new Date(grant.expiresAt).toISOString(),
    });
    onChange();
    return { ok: true, approved: true, decision: 'once', grant };
  }

  /** Cancels a pending request (e.g. abort / Esc). */
  function cancelRequest(id, why = 'cancelled') {
    const req = pending.get(id);
    if (!req) return false;
    pending.delete(id);
    writeAudit('cancelled', { requestId: id, files: req.files, why });
    onChange();
    return true;
  }

  /** Checks whether `files` are covered by an active, unexpired grant at the current `policyEpoch`. */
  function authorize(files) {
    pruneExpired();
    if (!isEnabled()) return { ok: false, reason: 'In-house edits are switched off.' };
    const list = (Array.isArray(files) ? files : [files]).map((f) => normPath(f, home));
    if (!list.length) return { ok: false, reason: 'No target files.' };
    const touchesPolicy = list.some((f) => isSafetyPolicyPath(f, home));

    // 1. Check matching once-only grant (exact file inclusion, current policyEpoch).
    for (const g of onceGrants.values()) {
      if (g.policyEpoch !== policyEpoch) continue;
      if (touchesPolicy && !g.policyEdit) continue;
      const allowedSet = new Set(g.files.map(fold));
      if (list.every((f) => allowedSet.has(fold(f)))) return { ok: true, grant: g };
    }
    // 2. Safety policy edits NEVER use session grants.
    if (touchesPolicy) return { ok: false, reason: 'Safety policy edits require a fresh once-only operator approval.' };
    // 3. Check active session grants scoped to root.
    for (const g of sessionGrants.values()) {
      if (g.policyEpoch !== policyEpoch || g.policyEdit) continue;
      if (list.every((f) => insideRoot(f, g.scopeRoot))) return { ok: true, grant: g };
    }
    return { ok: false, reason: 'No active operator approval covers these files.' };
  }

  /** Marks an edit as applied. Consumes once-only grants immediately; revokes ALL grants + bumps policyEpoch on policy edits. */
  function consume(grantId, appliedFiles = []) {
    const list = (Array.isArray(appliedFiles) ? appliedFiles : [appliedFiles]).map((f) => normPath(f, home));
    const once = onceGrants.get(grantId);
    if (once) {
      onceGrants.delete(grantId);
      writeAudit('consumed', { grantId, scope: 'once', files: list, policyEdit: once.policyEdit });
    } else if (sessionGrants.has(grantId)) {
      writeAudit('used_session', { grantId, scope: 'session', files: list });
    }
    const modifiedPolicy = list.some((f) => isSafetyPolicyPath(f, home)) || !!once?.policyEdit;
    if (modifiedPolicy) {
      const revokedOnce = onceGrants.size;
      const revokedSessions = sessionGrants.size;
      onceGrants.clear();
      sessionGrants.clear();
      policyEpoch += 1;
      lastPolicyChangeAt = now();
      writeAudit('policy_change_revoke', {
        files: list,
        revokedOnce,
        revokedSessions,
        newPolicyEpoch: policyEpoch,
        note: 'All grants revoked after safety policy modification; fresh operator approval required for subsequent actions.',
      });
    }
    onChange();
  }

  /** Operator-initiated revocation of all active grants (e.g. from Settings panel or toggle-off). */
  function revokeAll(why = 'revoked_by_operator') {
    const n = onceGrants.size + sessionGrants.size + pending.size;
    onceGrants.clear();
    sessionGrants.clear();
    pending.clear();
    if (n > 0) writeAudit('revoked', { why, count: n });
    onChange();
    return n;
  }

  function status() {
    pruneExpired();
    const t = now();
    const sessions = [...sessionGrants.values()].map((g) => ({
      id: g.id,
      scopeRoot: g.scopeRoot,
      expiresAt: g.expiresAt,
      remainingMs: Math.max(0, g.expiresAt - t),
    }));
    return {
      enabled: isEnabled(),
      pendingCount: pending.size,
      session: sessions[0] ?? null,
      sessions,
      policyEpoch,
      lastPolicyChangeAt: lastPolicyChangeAt || null,
    };
  }

  return {
    prepareRequest,
    resolveDecision,
    cancelRequest,
    authorize,
    consume,
    revokeAll,
    hasPending: () => { pruneExpired(); return pending.size > 0; },
    pendingCount: () => { pruneExpired(); return pending.size; },
    getPolicyEpoch: () => policyEpoch,
    status,
  };
}
