// Unified running-agents monitor and notification lane for Jarvis.
// Reads internal Jarvis background agents (agents.mjs) and, read-only, external AgentOps runs
// (e.g. ~/agentops/runs/*/run.json + stdout.log / stderr.log / DONE.txt / BLOCKED.txt).
// Classifies active, finished, blocked/needs-input, failed, timeout, stale/no-output, and quota/rate-limit
// evidence using general signals, deduplicates unchanged events, tracks operator acknowledgement state,
// preserves integration with the existing refreshing HTML AgentOps dashboard, and feeds structured
// internal notifications to Jarvis's chat/live-state layer.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isQuota, limitFrom } from './limits.mjs';
import { filetimeToMs, identityOf, processStarts as systemStarts } from './procident.mjs';
import { TRANSIENT_CLASSES, classifyCondition, conditionStatus, describeCondition, isCurrent, legacySubtype, runCondition, windowStartsInsideReport } from './providercondition.mjs';
import { usageOf } from './usage.mjs';

export const DEFAULT_STALE_NO_OUTPUT_MS = 5 * 60_000;
export const DEFAULT_STALE_IDLE_MS = 10 * 60_000;
export const DEFAULT_START_GRACE_MS = 20_000;
export const DEFAULT_RECENT_WINDOW_MS = 24 * 3600_000;
export const DEFAULT_RECENT_FINISH_GRACE_MS = 10 * 60_000;
const MAX_TAIL_BYTES = 32 * 1024;
// How far back a pipe is read to find the header of a report the tail window cut (DESIGN-ROUND3.md §3.4, §12 C). It
// limits disk reading per look, not correctness: past it the headless body is said to be cut, never guessed.
export const EVENT_BACKREAD_MAX_BYTES = 256 * 1024;
const MAX_MARKER_BYTES = 8 * 1024;
const MAX_STORED_ACKS = 200;
const MAX_NOTIFICATIONS = 40;

// throttled: a provider condition that passes by itself (a burst rate limit, an overload): told apart from quota, which
// is a hard limit (billing, plan usage), since 3 Dec (providercondition.mjs).
export const EVENT_KINDS = ['finished', 'blocked', 'failed', 'stale', 'timeout', 'quota', 'throttled'];

const SEVERITY_FOR = {
  finished: 'info',
  stale: 'warn',
  blocked: 'warn',
  quota: 'warn',
  throttled: 'warn',
  timeout: 'error',
  failed: 'error',
};
// Provider conditions that end in "throttled" (they pass by themselves) and in "quota" (they do not).
const THROTTLE_CLASSES = new Set(['burst_rate_limit', 'capacity_overload']);
const SEVERITY_RANK = { error: 3, warn: 2, info: 1 };

const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const NOISE_LINE_RE = /^[\s─━═\-=_*·•.|/\\]+$/;
const TEST_PASS_RE = /^\s*(?:✓|✔|PASS\b|ok\s+\d+|.*\btests?\s*:\s*passed\b)/i;

// General quota / rate-limit / capacity / credit exhaustion evidence patterns.
const CREDIT_EVIDENCE_RE = /\b(?:insufficient[_ ]quota|credit\s+balance(?:\s+is)?\s+(?:too\s+low|exhausted|empty|insufficient)|out\s+of\s+credits?|billing\s+(?:limit|hard\s+limit|quota)|payment\s+required)\b|\b402\b.*(?:payment|billing|credit|quota)/i;
const RATE_LIMIT_EVIDENCE_RE = /\b(?:http|status(?:\s+code)?|err(?:or)?)\s*[:=]?\s*429\b|\b429\s+too\s+many\s+requests\b|\btoo\s+many\s+requests\b|\brate[-_ ]?limit(?:ed|ing)?\s*(?:exceeded|reached|hit|error|throttl|retry|wait)|\b(?:exceeded|reached|hit)\s+(?:your|the|its)?\s*(?:current\s+)?(?:rate|usage|api|token|request|daily|hourly|weekly|plan)\s+limit\b|\b(?:usage|plan|daily|hourly|weekly)\s+limit\s+(?:has\s+been\s+|was\s+)?(?:reached|exceeded|hit)\b|\b(?:quota[_ ]exceeded|resource[_ ]exhausted|out\s+of\s+quota|exceeded\s+(?:your|the)\s+(?:current\s+)?quota)\b|\b(?:tokens?|requests?)\s+per\s+(?:minute|day|hour)\s+(?:limit|exceeded|quota)\b|\bretry[- ]after\s*[:=]?\s*\d+|\btry\s+again\s+in\s+\d+(?:\.\d+)?\s*(?:s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b|\b429\b.*(?:rate|limit|quota|throttl|retry)/i;
const CAPACITY_EVIDENCE_RE = /\b(?:overloaded_error|server\s+overloaded|service\s+overloaded|at\s+capacity|temporarily\s+overloaded)\b|\b529\b.*overload/i;

// General blocked / waiting-for-operator-input / auth-gate evidence patterns.
const BLOCKED_PREFIX_RE = /^\s*(?:\[?BLOCKED\]?|NEEDS[_ ]INPUT|WAITING[_ ]FOR[_ ](?:USER|OPERATOR|APPROVAL|INPUT)|ACTION[_ ]REQUIRED|MANUAL[_ ]STEP)\s*[:\-]\s*(.+)/i;
const BLOCKED_INTERACTIVE_RE = /\b(?:waiting\s+for\s+(?:your|user|operator|human|manual)\s+(?:input|approval|confirmation|ok|yes|response|decision)|needs?\s+(?:your|operator|user|manual)\s+(?:input|approval|action|intervention|confirmation)|manual\s+(?:action|approval|intervention)\s+required|please\s+(?:approve|confirm|enter|provide|authenticate|sign\s+in|log\s+in)|press\s+enter\s+to\s+continue|confirm\s*\(\s*y\/n\s*\)|(?:enter|input)\s+(?:your\s+)?(?:password|passphrase|otp|mfa|2fa|verification\s+code|api\s*key)\s*[:?]?)\b|\[(?:y\/n|Y\/n|y\/N)\]\s*[:?]?\s*$/i;
const BLOCKED_AUTH_RE = /\b(?:authentication\s+required|login\s+required|not\s+(?:logged|signed)\s+in|re-?authenticate|session\s+(?:has\s+)?expired|token\s+(?:has\s+)?expired|oauth\s+consent\s+required|device\s+code.*(?:enter|open)|permission\s+denied.*(?:approval|interactive))\b/i;

// General timeout / stall termination patterns.
const TIMEOUT_EVIDENCE_RE = /\b(?:timed?\s*out|timeout(?:\s+(?:exceeded|reached|after|error|expired))?|ETIMEDOUT|deadline\s+exceeded|took\s+longer\s+than|froze\s*\(|got\s+stuck|no\s+heartbeat|execution\s+time\s+limit|watchdog\s+(?:killed|timeout))\b/i;

/** Strips ANSI escape codes and normalizes carriage-return overwrites. */
export function stripAnsi(text) {
  return String(text ?? '')
    .replace(ANSI_RE, '')
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map((line) => (line.includes('\r') ? line.slice(line.lastIndexOf('\r') + 1) : line))
    .join('\n');
}

/** Extracts up to `maxLines` meaningful non-noise lines from raw log text. */
export function meaningfulLines(text, maxLines = 12) {
  const clean = stripAnsi(text);
  const out = [];
  for (const raw of clean.split('\n')) {
    const line = raw.trim();
    if (!line || NOISE_LINE_RE.test(line)) continue;
    out.push(line);
  }
  return out.slice(-maxLines);
}

/** Single concise summary line capped at `maxLen` characters. */
export function oneLine(text, maxLen = 140) {
  const s = stripAnsi(text).replace(/\s+/g, ' ').trim();
  return s.length > maxLen ? `${s.slice(0, maxLen - 1)}…` : s;
}

/** Formats milliseconds into a compact human elapsed duration ("12s", "4m 18s", "1h 05m"). */
export function formatDuration(ms) {
  const sec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  if (h > 0) return `${h}h ${String(m).padStart(2, '0')}m`;
  if (m > 0) return `${m}m ${String(s).padStart(2, '0')}s`;
  return `${s}s`;
}

function clockHHMM(ms) {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}
function clockHHMMSS(ms) {
  if (!Number.isFinite(ms)) return '';
  return `${clockHHMM(ms)}:${String(new Date(ms).getSeconds()).padStart(2, '0')}`;
}

function parseTimestamp(v) {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.trim()) {
    const t = Date.parse(v);
    if (Number.isFinite(t)) return t;
  }
  return null;
}

/** Normalizes an evidence string into a short stable fingerprint (ignores timestamps/counters). */
export function evidenceFingerprint(text) {
  const norm = oneLine(text, 200)
    .toLowerCase()
    .replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?\b/g, '')
    .replace(/\b\d+(?:\.\d+)?\s*(?:ms|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|bytes?|kb|mb)\b/g, '')
    .replace(/\b\d+\b/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
  return createHash('sha256').update(norm || 'empty').digest('hex').slice(0, 10);
}

/**
 * Quota / rate-limit / capacity evidence in a failure reason or lines, in the old shape ({ matched, kind: 'quota',
 * subtype, line }) with the provider condition it came from (`condition`, providercondition.mjs). The class decides:
 * a burst limit is subtype rate_limit, never a plan quota.
 */
export function classifyQuotaEvidence(linesOrText) {
  const c = classifyCondition(linesOrText, { channel: 'reason' });
  if (!c || !(c.class === 'hard_quota' || THROTTLE_CLASSES.has(c.class))) return null;
  return { matched: true, kind: 'quota', subtype: legacySubtype(c), line: c.line, condition: c };
}

/** The classifier as it was before 3 Dec (every limit, burst or plan, was "quota"), kept for the providerConditions: false rollback. */
export function classifyQuotaEvidenceLegacy(linesOrText) {
  const lines = Array.isArray(linesOrText) ? linesOrText : meaningfulLines(linesOrText, 24);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = String(lines[i] ?? '').trim();
    if (!line || TEST_PASS_RE.test(line)) continue;
    if (CREDIT_EVIDENCE_RE.test(line)) return { matched: true, kind: 'quota', subtype: 'credit', line: oneLine(line, 180) };
    if (RATE_LIMIT_EVIDENCE_RE.test(line)) return { matched: true, kind: 'quota', subtype: 'rate_limit', line: oneLine(line, 180) };
    if (CAPACITY_EVIDENCE_RE.test(line)) return { matched: true, kind: 'quota', subtype: 'capacity', line: oneLine(line, 180) };
    // Defer to limits.mjs canonical detector only when line carries an error/limit signal context
    if (/\b(?:error|err|warn|failed|fail|http|status|429|402|limit|quota|exhausted|throttl)/i.test(line)) {
      const lim = limitFrom(line);
      if (lim && isQuota(lim.kind)) return { matched: true, kind: 'quota', subtype: lim.kind, line: oneLine(line, 180) };
    }
  }
  return null;
}

/** Classifies general blocked / needs-operator-input / auth-required evidence. */
export function classifyBlockedEvidence(linesOrText, { tailCount = 12 } = {}) {
  const lines = (Array.isArray(linesOrText) ? linesOrText : meaningfulLines(linesOrText, 24)).slice(-tailCount);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = String(lines[i] ?? '').trim();
    if (!line || TEST_PASS_RE.test(line)) continue;
    const pref = BLOCKED_PREFIX_RE.exec(line);
    if (pref) return { matched: true, kind: 'blocked', line: oneLine(pref[1] || line, 180) };
    if (BLOCKED_INTERACTIVE_RE.test(line)) return { matched: true, kind: 'blocked', line: oneLine(line, 180) };
    if (BLOCKED_AUTH_RE.test(line)) return { matched: true, kind: 'blocked', line: oneLine(line, 180) };
  }
  return null;
}

/** Classifies general timeout / stalled-kill evidence. */
export function classifyTimeoutEvidence(linesOrText) {
  const lines = Array.isArray(linesOrText) ? linesOrText : meaningfulLines(linesOrText, 20);
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = String(lines[i] ?? '').trim();
    if (!line || TEST_PASS_RE.test(line)) continue;
    if (TIMEOUT_EVIDENCE_RE.test(line)) return { matched: true, kind: 'timeout', line: oneLine(line, 180) };
  }
  return null;
}

/** Default OS process liveness check via signal 0 (read-only, never kills). */
export function defaultIsPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try {
    process.kill(n, 0);
    return true;
  } catch (e) {
    return e?.code === 'EPERM';
  }
}

/** Bounded read-only tail of a file (reads at most `maxBytes` from the end). */
export function readTailSafe(filePath, { maxBytes = MAX_TAIL_BYTES, maxLines = 12 } = {}) {
  if (!filePath) return { exists: false, bytes: 0, mtimeMs: 0, lines: [], raw: '' };
  let st;
  try {
    st = fs.statSync(filePath);
    if (!st.isFile()) return { exists: false, bytes: 0, mtimeMs: 0, lines: [], raw: '' };
  } catch {
    return { exists: false, bytes: 0, mtimeMs: 0, lines: [], raw: '' };
  }
  const bytes = st.size;
  const mtimeMs = Math.trunc(st.mtimeMs);
  if (bytes === 0) return { exists: true, bytes: 0, mtimeMs, lines: [], raw: '' };
  let fd;
  try {
    const start = Math.max(0, bytes - maxBytes);
    const len = bytes - start;
    const buf = Buffer.alloc(len);
    fd = fs.openSync(filePath, 'r');
    const read = fs.readSync(fd, buf, 0, len, start);
    const raw = buf.subarray(0, read).toString('utf8');
    return { exists: true, bytes, mtimeMs, lines: meaningfulLines(raw, maxLines), raw, start };
  } catch {
    return { exists: true, bytes, mtimeMs, lines: [], raw: '' };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

/**
 * A pipe's retained tail for provider-error events (logevents.mjs), from readTailSafe's read of it: the same last
 * 32 KiB, with its structure intact. When that window begins inside a report (its first whole line is a stack frame, a
 * field, an indented or a payload line), the 32 KiB before it are read too, until the report's header is in the
 * window, the file's start is reached, or EVENT_BACKREAD_MAX_BYTES is. Read-only.
 * → { raw, mtimeMs, partialStart } (partialStart: the window still starts after byte 0).
 */
export function readLogWindow(filePath, tail, { maxBytes = EVENT_BACKREAD_MAX_BYTES, step = MAX_TAIL_BYTES } = {}) {
  if (!tail?.exists || !tail.bytes || !tail.raw) return { raw: '', mtimeMs: tail?.mtimeMs ?? 0, partialStart: false };
  let start = Number.isFinite(tail.start) ? tail.start : 0;
  let raw = tail.raw;
  let fd;
  try {
    while (start > 0 && tail.bytes - start < maxBytes && windowStartsInsideReport(raw)) {
      const from = Math.max(0, start - step);
      const buf = Buffer.alloc(tail.bytes - from);
      if (fd === undefined) fd = fs.openSync(filePath, 'r');
      const read = fs.readSync(fd, buf, 0, buf.length, from);
      if (read < buf.length) break; // the file changed under the read: keep the window as it was
      raw = buf.toString('utf8');
      start = from;
    }
  } catch {} finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
  return { raw, mtimeMs: tail.mtimeMs, partialStart: start > 0 };
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function resolveLogFile(metaPath, fallbackPath) {
  if (metaPath && typeof metaPath === 'string') {
    try { if (fs.existsSync(metaPath)) return metaPath; } catch {}
  }
  return fallbackPath;
}

function markerSummary(marker) {
  if (!marker.exists) return '';
  const lines = meaningfulLines(marker.raw, 6);
  // Skip markdown headers like "# DONE" if there is a real summary line right below it.
  const useful = lines.find((l) => !/^#+\s*(?:done|blocked|summary|status)\s*$/i.test(l)) ?? lines[0] ?? '';
  return oneLine(useful.replace(/^[-*#>\s]+/, ''), 160);
}

/** Infers canonical provider + route for an external CLI run record. */
export function inferExternalRouting(agent, meta = null) {
  const id = String(agent || meta?.agent || 'cli').trim().toLowerCase();
  let provider = typeof meta?.provider === 'string' && meta.provider.trim() ? meta.provider.trim().toLowerCase() : '';
  let route = typeof meta?.route === 'string' && meta.route.trim() ? meta.route.trim().toLowerCase() : '';
  if (!provider || !route) {
    if (/^(agy|gemini)/.test(id)) { provider ||= 'google'; route ||= 'agy-cli'; }
    else if (/^devin/.test(id)) { provider ||= 'devin'; route ||= 'devin-cli'; }
    else if (/^claude/.test(id)) { provider ||= 'anthropic'; route ||= 'claude-cli'; }
    else if (/^codex/.test(id)) { provider ||= 'openai'; route ||= 'codex-cli'; }
    else if (/^agentops-test/.test(id)) { provider ||= 'local'; route ||= 'agentops-test'; }
    else { provider ||= id || 'cli'; route ||= 'cli'; }
  }
  return { provider, route };
}

function checkPidWithIdentity(pid, startTicks, isPidAlive, startsMap, notAfterMs) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return { alive: false, reused: false, identity: 'gone' };
  if (!isPidAlive(n)) return { alive: false, reused: false, identity: 'gone' };
  if (!startsMap || typeof startsMap.get !== 'function' || !startsMap.has(n)) {
    return { alive: true, reused: false, identity: 'unverified' };
  }
  const osStart = startsMap.get(n);
  const recorded = filetimeToMs(startTicks);
  const id = identityOf(osStart, recorded != null ? { startedAt: recorded } : { notAfter: Number.isFinite(notAfterMs) && notAfterMs > 0 ? notAfterMs : null });
  if (id === 'mismatch') return { alive: false, reused: true, identity: 'mismatch' };
  return { alive: true, reused: false, identity: id };
}

/**
 * Inspects a single external AgentOps run folder (strictly read-only) and classifies its measured state.
 * evidence: what other sources measured about the run's work ([{ channel, at, ... }], evidencehub.mjs: a vendor's own
 * log), counted with its pipes when deciding whether work advanced. conditions (default true): provider conditions by
 * class (providercondition.mjs); false: the classifier as it was before 3 Dec. measuredStale (default true): stale only
 * on measured lack of work; false: the old pipe-silence rule. eventReconstruction (default true): provider conditions
 * are read from error events rebuilt from the whole retained tail of both pipes, by one function for a live run and
 * an ended one (runCondition); false: each pipe's last 6 (live) or 14 (ended) lines alone, as before round 3. Each is
 * false only to roll back (settings "orchestrationRepair").
 */
export function inspectExternalRun(runDir, meta, {
  now = Date.now(),
  isPidAlive = defaultIsPidAlive,
  processStarts = null,
  stoppable = false,
  staleNoOutputMs = DEFAULT_STALE_NO_OUTPUT_MS,
  staleIdleMs = DEFAULT_STALE_IDLE_MS,
  startGraceMs = DEFAULT_START_GRACE_MS,
  evidence: extraEvidence = [],
  conditions = true,
  measuredStale = true,
  eventReconstruction = true,
} = {}) {
  if (!meta || typeof meta !== 'object') return null;
  const runId = String(meta.runId || path.basename(runDir));
  const agent = String(meta.agent || 'agent');
  const displayName = String(meta.displayName || agent);
  const rawStatus = String(meta.status || 'unknown').toLowerCase();
  const stdoutFile = resolveLogFile(meta.stdoutPath, path.join(runDir, 'stdout.log'));
  const stderrFile = resolveLogFile(meta.stderrPath, path.join(runDir, 'stderr.log'));
  const stdout = readTailSafe(stdoutFile, { maxBytes: MAX_TAIL_BYTES, maxLines: 14 });
  const stderr = readTailSafe(stderrFile, { maxBytes: MAX_TAIL_BYTES, maxLines: 14 });
  const doneMarker = readTailSafe(path.join(runDir, 'DONE.txt'), { maxBytes: MAX_MARKER_BYTES, maxLines: 8 });
  const blockedMarker = readTailSafe(path.join(runDir, 'BLOCKED.txt'), { maxBytes: MAX_MARKER_BYTES, maxLines: 8 });

  let runJsonMtime = 0;
  try { runJsonMtime = Math.trunc(fs.statSync(path.join(runDir, 'run.json')).mtimeMs); } catch {}

  const childCheck = checkPidWithIdentity(meta.processId, meta.processStartTicks, isPidAlive, processStarts, runJsonMtime);
  const runnerCheck = checkPidWithIdentity(meta.runnerPid, meta.runnerStartTicks, isPidAlive, processStarts, runJsonMtime);
  const childRunning = childCheck.alive;
  const runnerRunning = runnerCheck.alive;
  const pidAlive = childRunning || runnerRunning;
  const pidReused = !pidAlive && (childCheck.reused || runnerCheck.reused);
  const pidIdentity = childCheck.alive ? childCheck.identity : runnerCheck.alive ? runnerCheck.identity : (pidReused ? 'mismatch' : 'gone');
  const routing = inferExternalRouting(agent, meta);

  const createdAt = parseTimestamp(meta.createdAt) ?? runJsonMtime ?? now;
  const startedAt = parseTimestamp(meta.startedAt) ?? createdAt;
  const completedAt = parseTimestamp(meta.completedAt);
  const lastLogMtime = Math.max(stdout.mtimeMs || 0, stderr.mtimeMs || 0);
  const lastActivityAt0 = Math.max(
    lastLogMtime,
    doneMarker.mtimeMs || 0,
    blockedMarker.mtimeMs || 0,
    startedAt || 0,
  );

  const combinedLines = [...stderr.lines, ...stdout.lines];
  const latestLogLine = stdout.lines.at(-1) || stderr.lines.at(-1) || '';
  const exitCode = meta.exitCode === undefined ? null : meta.exitCode;
  const activeRaw = rawStatus === 'created' || rawStatus === 'starting' || rawStatus === 'running';

  // Work channels: a pipe counts once it has written something; another source (a vendor's log) counts when it was
  // written during this run. The newest of them is when work was last measured; none at all: not measured.
  const channels = [];
  if (stdout.bytes > 0 && stdout.mtimeMs) channels.push({ channel: 'stdout', at: stdout.mtimeMs });
  if (stderr.bytes > 0 && stderr.mtimeMs) channels.push({ channel: 'stderr', at: stderr.mtimeMs });
  for (const e of Array.isArray(extraEvidence) ? extraEvidence : []) {
    if (e && typeof e.channel === 'string' && Number.isFinite(e.at) && e.at >= (startedAt || 0) - 60_000) channels.push({ channel: e.channel, at: Math.min(e.at, now) });
  }
  const newest = channels.reduce((m, c) => (!m || c.at > m.at ? c : m), null);
  const progressAt = newest ? newest.at : null;
  const progressChannel = newest ? newest.channel : null;
  // The last activity is evidence time (a pipe, a marker, the vendor's log), never the time of this look.
  const lastActivityAt = Math.max(lastActivityAt0, progressAt ?? 0);
  let condition = null;
  // The pipes' provider conditions, judged (round 3): one reading of both pipes' whole retained tails, as events, used
  // by the live path and the end path alike. others: work readings from other channels (a vendor's log).
  const pipeConditions = (others) => runCondition({
    stdout: readLogWindow(stdoutFile, stdout), stderr: readLogWindow(stderrFile, stderr), channels: others, now,
  });
  // How a provider condition ended a run (its own error lines and the runner's words), as { quota } or { throttle }.
  const endCondition = (texts) => {
    if (!conditions) {
      const q = classifyQuotaEvidenceLegacy(texts);
      return { quota: q ? { evidence: q.line, subtype: q.subtype } : null, throttle: null };
    }
    const fromReason = classifyCondition([meta.error, meta.reason].filter(Boolean), { channel: 'reason', observedAt: completedAt ?? (runJsonMtime || null) });
    let cond, status;
    if (eventReconstruction) {
      // A condition that work followed (in its own file, or ordered after it on the other pipe) did not end the run.
      // The newest of what is left, with the runner's own reason, is what did.
      const fromPipes = pipeConditions([]).judged.filter((j) => j.status !== 'superseded');
      const picked = [...fromPipes.filter((j) => j.pipe === 'stderr'), { condition: fromReason, status: null }, ...fromPipes.filter((j) => j.pipe === 'stdout')]
        .filter((j) => j.condition).sort((a, b) => (b.condition.observedAt ?? 0) - (a.condition.observedAt ?? 0))[0] ?? null;
      cond = picked?.condition ?? null;
      status = picked ? (picked.status ?? conditionStatus(cond, { now })) : null;
    } else {
      // A log condition that newer work followed in its own file did not end the run (independent review, 3 Dec).
      const fromErr = classifyCondition(stderr.lines, { channel: 'log', observedAt: stderr.mtimeMs || null, events: false });
      const fromOut = classifyCondition(stdout.lines, { channel: 'log', observedAt: stdout.mtimeMs || null, events: false });
      cond = [fromErr, fromReason, fromOut].filter((c) => c && !(c.laterWork > 0)).sort((a, b) => (b.observedAt ?? 0) - (a.observedAt ?? 0))[0] ?? null;
      status = cond ? conditionStatus(cond, { now }) : null;
    }
    if (!cond) return { quota: null, throttle: null };
    condition = { ...cond, status };
    const words = `${describeCondition(cond, { now, status: condition.status })} · ${cond.line}`;
    if (cond.class === 'hard_quota') return { quota: { evidence: words, subtype: legacySubtype(cond) }, throttle: null };
    if (THROTTLE_CLASSES.has(cond.class)) return { quota: null, throttle: { cond, evidence: words } };
    return { quota: null, throttle: null };
  };

  let state = 'running';
  let effectiveStatus = rawStatus;
  let active = false;
  let needsAttention = false;
  let attentionKind = null;
  let attentionSeverity = null;
  let evidence = '';
  let latestActivity = oneLine(latestLogLine, 140);
  let dedupeDetail = '';

  if (blockedMarker.exists) {
    state = 'blocked';
    effectiveStatus = 'blocked';
    active = pidAlive;
    needsAttention = true;
    attentionKind = 'blocked';
    attentionSeverity = SEVERITY_FOR.blocked;
    evidence = markerSummary(blockedMarker) || 'BLOCKED.txt reported a blocker';
    latestActivity = evidence;
    dedupeDetail = `blocked:${evidenceFingerprint(evidence)}`;
  } else if (doneMarker.exists) {
    state = 'finished';
    effectiveStatus = 'completed';
    active = false;
    needsAttention = false;
    attentionKind = 'finished';
    attentionSeverity = SEVERITY_FOR.finished;
    evidence = markerSummary(doneMarker) || oneLine(latestLogLine, 160) || 'Completed (DONE.txt)';
    latestActivity = evidence;
    dedupeDetail = 'finished';
  } else if (rawStatus === 'completed' || rawStatus === 'done' || rawStatus === 'succeeded') {
    if (exitCode != null && exitCode !== 0) {
      state = 'failed';
      effectiveStatus = 'failed';
      active = false;
      needsAttention = true;
      attentionKind = 'failed';
      attentionSeverity = SEVERITY_FOR.failed;
      evidence = oneLine(stderr.lines.at(-1) || stdout.lines.at(-1) || `Exited with code ${exitCode}`, 180);
      latestActivity = evidence;
      dedupeDetail = 'failed';
    } else {
      state = 'finished';
      effectiveStatus = 'completed';
      active = false;
      needsAttention = false;
      attentionKind = 'finished';
      attentionSeverity = SEVERITY_FOR.finished;
      evidence = oneLine(stdout.lines.at(-1) || 'Run completed', 160);
      latestActivity = evidence;
      dedupeDetail = 'finished';
    }
  } else if (rawStatus === 'timeout' || rawStatus === 'timed_out') {
    state = 'failed';
    effectiveStatus = 'timeout';
    active = false;
    needsAttention = true;
    attentionKind = 'timeout';
    attentionSeverity = SEVERITY_FOR.timeout;
    evidence = oneLine(meta.error || meta.reason || stderr.lines.at(-1) || stdout.lines.at(-1) || 'Run timed out', 180);
    latestActivity = evidence;
    dedupeDetail = 'timeout';
  } else if (rawStatus === 'blocked' || rawStatus === 'waiting' || rawStatus === 'needs-input') {
    state = 'blocked';
    effectiveStatus = 'blocked';
    active = pidAlive;
    needsAttention = true;
    attentionKind = 'blocked';
    attentionSeverity = SEVERITY_FOR.blocked;
    evidence = oneLine(meta.reason || meta.question || stderr.lines.at(-1) || stdout.lines.at(-1) || 'Waiting for operator input', 180);
    latestActivity = evidence;
    dedupeDetail = `status:${evidenceFingerprint(evidence)}`;
  } else if (rawStatus === 'stopped' || rawStatus === 'cancelled' || rawStatus === 'canceled') {
    state = 'stopped';
    effectiveStatus = 'stopped';
    active = false;
    needsAttention = false;
    attentionKind = null;
    latestActivity = oneLine(meta.reason || latestLogLine || 'Stopped', 140);
    evidence = latestActivity;
  } else if (rawStatus === 'failed' || rawStatus === 'error' || rawStatus === 'runner-error' || rawStatus === 'runner-lost' || rawStatus === 'launch-error' || rawStatus === 'crashed' || (exitCode != null && exitCode !== 0)) {
    active = false;
    needsAttention = true;
    effectiveStatus = 'failed';
    const extraText = [meta.error, meta.reason, ...combinedLines].filter(Boolean);
    const end = endCondition(extraText);
    const quotaHit = end.quota;
    const timeoutHit = !quotaHit && !end.throttle ? classifyTimeoutEvidence(extraText) : null;
    const blockedHit = !quotaHit && !end.throttle && !timeoutHit ? classifyBlockedEvidence(extraText) : null;
    if (quotaHit) {
      state = 'quota';
      effectiveStatus = 'quota';
      attentionKind = 'quota';
      attentionSeverity = SEVERITY_FOR.quota;
      evidence = quotaHit.evidence;
      dedupeDetail = `quota:${quotaHit.subtype}`;
    } else if (end.throttle) {
      // A limit that passes by itself ended the run: failed, retryable, with when it resets. Never "quota".
      state = 'failed';
      attentionKind = 'throttled';
      attentionSeverity = SEVERITY_FOR.throttled;
      evidence = end.throttle.evidence;
      dedupeDetail = `throttled:${end.throttle.cond.class}`;
    } else if (timeoutHit) {
      state = 'failed';
      effectiveStatus = 'timeout';
      attentionKind = 'timeout';
      attentionSeverity = SEVERITY_FOR.timeout;
      evidence = timeoutHit.line;
      dedupeDetail = 'timeout';
    } else if (blockedHit) {
      state = 'blocked';
      effectiveStatus = 'blocked';
      attentionKind = 'blocked';
      attentionSeverity = SEVERITY_FOR.blocked;
      evidence = blockedHit.line;
      dedupeDetail = `blocked:${evidenceFingerprint(blockedHit.line)}`;
    } else {
      state = 'failed';
      attentionKind = 'failed';
      attentionSeverity = SEVERITY_FOR.failed;
      evidence = oneLine(meta.error || meta.reason || stderr.lines.at(-1) || stdout.lines.at(-1) || (exitCode != null ? `Exited with code ${exitCode}` : 'Run failed'), 180);
      dedupeDetail = 'failed';
    }
    latestActivity = evidence;
  } else if (activeRaw) {
    const hasPid = !!(meta.processId || meta.runnerPid);
    const pastGrace = now - startedAt > startGraceMs;
    if (!pidAlive && (hasPid || pastGrace)) {
      // Process vanished without writing DONE.txt or updating run.json -> exited-unread failure.
      active = false;
      needsAttention = true;
      effectiveStatus = 'exited-unread';
      const end = endCondition(combinedLines);
      const quotaHit = end.quota;
      const timeoutHit = !quotaHit && !end.throttle ? classifyTimeoutEvidence(combinedLines) : null;
      const blockedHit = !quotaHit && !end.throttle && !timeoutHit ? classifyBlockedEvidence(combinedLines) : null;
      if (quotaHit) {
        state = 'quota';
        attentionKind = 'quota';
        attentionSeverity = SEVERITY_FOR.quota;
        evidence = quotaHit.evidence;
        dedupeDetail = `quota:${quotaHit.subtype}`;
      } else if (end.throttle) {
        state = 'failed';
        attentionKind = 'throttled';
        attentionSeverity = SEVERITY_FOR.throttled;
        evidence = end.throttle.evidence;
        dedupeDetail = `throttled:${end.throttle.cond.class}`;
      } else if (timeoutHit) {
        state = 'failed';
        attentionKind = 'timeout';
        attentionSeverity = SEVERITY_FOR.timeout;
        evidence = timeoutHit.line;
        dedupeDetail = 'timeout';
      } else if (blockedHit) {
        state = 'blocked';
        attentionKind = 'blocked';
        attentionSeverity = SEVERITY_FOR.blocked;
        evidence = blockedHit.line;
        dedupeDetail = `blocked:${evidenceFingerprint(blockedHit.line)}`;
      } else {
        state = 'failed';
        attentionKind = 'failed';
        attentionSeverity = SEVERITY_FOR.failed;
        evidence = oneLine(stderr.lines.at(-1) || stdout.lines.at(-1) || (pidReused ? 'Process exited (PID reused by a newer process)' : 'Process exited without completion marker'), 180);
        dedupeDetail = pidReused ? 'pid-reused' : 'failed';
      }
      latestActivity = evidence;
    } else {
      // Live running process: classify active evidence (quota / throttled / blocked / stale / healthy running).
      active = true;
      effectiveStatus = rawStatus;
      const recentCombined = [...stderr.lines.slice(-6), ...stdout.lines.slice(-6)];
      let quotaHit = null, throttleHit = null;
      if (conditions && eventReconstruction) {
        // A condition holds only while it is current: its reset has not passed, no work was written after its event's
        // end in its own file, none is ordered after it on the other pipe (a continuation, a prompt or a heartbeat
        // there is not work), and no later work was read on another channel (the vendor's log).
        const read = pipeConditions(channels);
        const cond = read.condition;
        if (cond) {
          condition = cond;
          if (isCurrent(cond.status)) {
            if (cond.class === 'hard_quota') quotaHit = { evidence: `${describeCondition(cond, { now, status: cond.status })} · ${cond.line}`, subtype: legacySubtype(cond) };
            else if (THROTTLE_CLASSES.has(cond.class)) throttleHit = { cond, evidence: `${describeCondition(cond, { now, status: cond.status })} · ${cond.line}` };
          }
        }
      } else if (conditions) {
        // Before round 3 (eventReconstruction: false, for rollback): the last six lines of each pipe, each pipe alone.
        // A condition in the tail holds only while it is current: its reset has not passed, no newer work was written
        // after it in its own file (append order: the file's time is its last line's, never every line's), and no
        // newer work was seen on any other channel (the vendor's log, the other pipe). An old line never outranks
        // newer evidence. The file's time is passed as when it was LAST written; each line's own time is worked out
        // in classifyCondition.
        const fromErr = classifyCondition(stderr.lines.slice(-6), { channel: 'log', observedAt: stderr.mtimeMs || null, events: false });
        const fromOut = classifyCondition(stdout.lines.slice(-6), { channel: 'log', observedAt: stdout.mtimeMs || null, events: false });
        const judged = [fromErr, fromOut].filter(Boolean).map((c) => {
          const others = [c === fromErr ? (stdout.bytes ? stdout.mtimeMs : null) : (stderr.bytes ? stderr.mtimeMs : null), ...channels.filter((x) => x.channel !== 'stdout' && x.channel !== 'stderr').map((x) => x.at)];
          const otherAt = others.filter(Number.isFinite).reduce((m, x) => Math.max(m, x), -Infinity);
          return { c, status: conditionStatus(c, { now, progressAt: Number.isFinite(otherAt) ? otherAt : null }) };
        }).sort((a, b) => (isCurrent(b.status) - isCurrent(a.status)) || ((b.c.observedAt ?? 0) - (a.c.observedAt ?? 0)));
        const cond = judged[0]?.c ?? null;
        if (cond) {
          const status = judged[0].status;
          condition = { ...cond, status };
          if (isCurrent(status)) {
            if (cond.class === 'hard_quota') quotaHit = { evidence: `${describeCondition(cond, { now, status })} · ${cond.line}`, subtype: legacySubtype(cond) };
            else if (THROTTLE_CLASSES.has(cond.class)) throttleHit = { cond, evidence: `${describeCondition(cond, { now, status })} · ${cond.line}` };
          }
        }
      } else {
        const q = classifyQuotaEvidenceLegacy(recentCombined);
        if (q) quotaHit = { evidence: q.line, subtype: q.subtype };
      }
      const blockedHit = !quotaHit && !throttleHit ? classifyBlockedEvidence(recentCombined, { tailCount: 6 }) : null;
      const noOutput = stdout.bytes === 0 && stderr.bytes === 0;
      let isStale, silentMs, staleEvidence;
      if (measuredStale) {
        // Stale needs measured lack of work: some work channel (a pipe, the vendor's own log) advanced during this run
        // and none advanced for staleIdleMs. With no channel measurable, it is running with progress not measured:
        // an empty pipe alone is never "no work" (3 Dec: four Devin lanes worked for 20 minutes with 0-byte stdout).
        silentMs = progressAt != null ? Math.max(0, now - progressAt) : null;
        isStale = progressAt != null && silentMs >= staleIdleMs;
        staleEvidence = `No measured progress since ${clockHHMMSS(progressAt)} (last on ${progressChannel})${latestLogLine ? ` · last: ${oneLine(latestLogLine, 80)}` : ''}`;
      } else {
        const refTime = noOutput ? startedAt : Math.max(lastLogMtime || 0, startedAt || 0);
        silentMs = Math.max(0, now - refTime);
        isStale = (noOutput && silentMs >= staleNoOutputMs) || (!noOutput && silentMs >= staleIdleMs);
        staleEvidence = noOutput
          ? `No output for ${formatDuration(silentMs)} (stdout 0 B, stderr 0 B)`
          : `No log activity for ${formatDuration(silentMs)}${latestLogLine ? ` · last: ${oneLine(latestLogLine, 80)}` : ''}`;
      }

      if (quotaHit) {
        state = 'quota';
        needsAttention = true;
        attentionKind = 'quota';
        attentionSeverity = SEVERITY_FOR.quota;
        evidence = quotaHit.evidence;
        latestActivity = quotaHit.evidence;
        dedupeDetail = `quota:${quotaHit.subtype}`;
      } else if (throttleHit) {
        state = 'throttled';
        needsAttention = true;
        attentionKind = 'throttled';
        attentionSeverity = SEVERITY_FOR.throttled;
        evidence = throttleHit.evidence;
        latestActivity = throttleHit.evidence;
        dedupeDetail = `throttled:${throttleHit.cond.class}`;
      } else if (blockedHit) {
        state = 'blocked';
        needsAttention = true;
        attentionKind = 'blocked';
        attentionSeverity = SEVERITY_FOR.blocked;
        evidence = blockedHit.line;
        latestActivity = blockedHit.line;
        dedupeDetail = `blocked:${evidenceFingerprint(blockedHit.line)}`;
      } else if (isStale) {
        state = 'stale';
        needsAttention = true;
        attentionKind = 'stale';
        attentionSeverity = SEVERITY_FOR.stale;
        evidence = staleEvidence;
        latestActivity = evidence;
        // Stable dedupe detail (ignores ticking duration) so stale does not re-alert every poll.
        dedupeDetail = measuredStale ? `stale:idle:${progressAt}` : (noOutput ? 'stale:no-output' : `stale:idle:${lastLogMtime}`);
      } else {
        state = 'running';
        needsAttention = false;
        attentionKind = null;
        // Stable wording (no ticking ages): the card's snapshot is re-sent only when what it says changes.
        if (latestLogLine) latestActivity = oneLine(latestLogLine, 140);
        else if (measuredStale && progressAt != null) latestActivity = `Running · work measured on ${progressChannel} (stdout ${stdout.bytes ? 'has output' : '0 B'})`;
        else if (measuredStale) latestActivity = 'Running · no work signal measured yet (stdout 0 B, stderr 0 B, no vendor log found): progress not measured';
        else latestActivity = rawStatus === 'starting' ? 'Starting…' : 'Running…';
        evidence = latestActivity;
      }
    }
  } else {
    state = 'stopped';
    effectiveStatus = rawStatus;
    active = false;
    latestActivity = oneLine(latestLogLine || rawStatus, 140);
    evidence = latestActivity;
  }

  const endRef = active ? now : (completedAt ?? (lastActivityAt || now));
  const elapsedMs = Math.max(0, endRef - startedAt);
  const projectBase = meta.projectDir ? path.basename(String(meta.projectDir)) : '';

  return {
    id: runId,
    source: 'external',
    name: displayName,
    worker: agent,
    lane: projectBase ? `external · ${agent} (${projectBase})` : `external · ${agent}`,
    state,
    rawStatus,
    effectiveStatus,
    active,
    needsAttention,
    attentionKind,
    attentionSeverity,
    startedAt,
    endedAt: active ? null : (completedAt ?? (lastActivityAt || null)),
    elapsedMs,
    lastActivityAt,
    latestActivity,
    evidence,
    stdoutTail: stdout.lines,
    stderrTail: stderr.lines,
    stdoutBytes: stdout.bytes,
    stderrBytes: stderr.bytes,
    hasDoneMarker: doneMarker.exists,
    hasBlockedMarker: blockedMarker.exists,
    provider: routing.provider,
    route: routing.route,
    model: meta.model ?? null,
    effort: meta.effort ?? null,
    permissionProfile: meta.permissionProfile ?? null,
    projectDir: meta.projectDir ?? null,
    runDir,
    runJsonMtime,
    processId: meta.processId ?? null,
    runnerPid: meta.runnerPid ?? null,
    childRunning,
    runnerRunning,
    pidAlive,
    pidReused,
    pidIdentity,
    exitCode,
    canStop: !!stoppable && active,
    canAnswer: false,
    askQuestion: null,
    canOpenFolder: true,
    dedupeDetail,
    // The provider condition the run met (providercondition.mjs) with its status now, when there is one.
    condition: condition ? conditionView(condition) : null,
    retryable: !active && !!condition && TRANSIENT_CLASSES.has(condition.class) && condition.retryable === true,
    retryAt: !active && condition && Number.isFinite(condition.resetAt) ? condition.resetAt : null,
    // A run that ended on a limit that passes by itself can be launched again, but only by the operator's own press
    // (the card's Retry): never automatically, since it spends the same limited pool (operator decision, 3 Dec).
    canRetry: !!stoppable && !active && !!condition && TRANSIENT_CLASSES.has(condition.class) && condition.retryable === true,
    progressAt,
    progressChannel,
    progressMeasured: progressAt != null,
    // An external CLI's own token usage is not read yet: said as not measured, never as zero.
    usage: { turns: 0, in: 0, out: 0, unmeasuredTurns: 0, costUsd: null, completeness: 'unmeasured', source: 'external-cli-not-read' },
  };
}

/** A condition as the snapshot carries it: what it is and when, never more of the log than its one line. */
function conditionView(c) {
  return {
    class: c.class, retryable: c.retryable, retryableSource: c.retryableSource, resetAt: c.resetAt, resetAtStated: c.resetAtStated,
    resetBasis: c.resetBasis, observedAt: c.observedAt, source: c.source, status: c.status ?? null, line: c.line,
    // From a log read as events (round 3): how the event ended, and the pipe a continuation was joined from.
    ...(c.end !== undefined ? { end: c.end, joined: c.joined ?? null } : {}),
  };
}

/** Normalizes an internal Jarvis background agent (from agents.mjs) into the unified monitor shape. */
export function normalizeInternalAgent(a, { now = Date.now(), staleIdleMs = DEFAULT_STALE_IDLE_MS, conditions = true, measuredStale = true } = {}) {
  if (!a || !a.id) return null;
  const startedAt = Number(a.started) || now;
  const endedAt = Number(a.ended) || null;
  const typeLabel = a.subLabel || a.type || 'agent';
  const rawState = String(a.state || 'working');
  // This run's own clock: an event from before this run started (a scheduled agent's previous run, 30 minutes ago)
  // is not this run's last activity. Before 3 Dec it was, so every scheduled run was "stale" the moment it started.
  const lastEventAt = Number(a.lastEventAt) || 0;
  // When this run started working (a Claude Code run is prepared first and starts at its Start): agents.mjs runStartedAt.
  const runStart = Number(a.runStartedAt) || startedAt;
  const runEventAt = measuredStale ? (lastEventAt >= runStart ? lastEventAt : null) : (lastEventAt || null);
  const runClock = measuredStale ? (runEventAt ?? runStart) : runEventAt;

  let state = 'running';
  let active = false;
  let needsAttention = false;
  let attentionKind = null;
  let attentionSeverity = null;
  let latestActivity = '';
  let evidence = '';
  let dedupeDetail = '';
  let condition = null;

  if (rawState === 'working') {
    active = true;
    const stepText = oneLine(a.step || 'Working…', 140);
    // An agent's plan line is its own narrative ("Reporting the proven quota mechanism", 3 Dec), never a provider's
    // error: only the legacy rollback still reads it.
    const quotaHit = conditions ? null : classifyQuotaEvidenceLegacy([stepText]);
    if (quotaHit) {
      state = 'quota';
      needsAttention = true;
      attentionKind = 'quota';
      attentionSeverity = SEVERITY_FOR.quota;
      evidence = quotaHit.line;
      latestActivity = quotaHit.line;
      dedupeDetail = `quota:${quotaHit.subtype}`;
    } else if (runClock && now - runClock >= staleIdleMs) {
      state = 'stale';
      needsAttention = true;
      attentionKind = 'stale';
      attentionSeverity = SEVERITY_FOR.stale;
      evidence = `No progress since ${clockHHMMSS(runClock)}${runEventAt == null && measuredStale ? ' (no event at all this run)' : ''}`;
      latestActivity = evidence;
      dedupeDetail = `stale:${runClock}`;
    } else {
      state = 'running';
      latestActivity = stepText;
      evidence = stepText;
    }
  } else if (rawState === 'waiting') {
    active = true;
    state = 'waiting';
    needsAttention = true;
    attentionKind = 'blocked';
    attentionSeverity = SEVERITY_FOR.blocked;
    evidence = oneLine(a.ask?.question || 'Waiting for operator approval', 180);
    latestActivity = evidence;
    dedupeDetail = `ask:${a.ask?.id ?? evidenceFingerprint(evidence)}`;
  } else if (rawState === 'done') {
    active = false;
    state = 'finished';
    attentionKind = 'finished';
    attentionSeverity = SEVERITY_FOR.finished;
    const outcome = oneLine(a.result?.outcome || 'Finished', 140);
    const needsYou = a.result?.needs_you ? oneLine(a.result.needs_you, 100) : '';
    latestActivity = outcome;
    evidence = needsYou ? `${outcome} · Needs you: ${needsYou}` : outcome;
    needsAttention = !!needsYou;
    dedupeDetail = `done:${endedAt || a.runs || 1}`;
  } else if (rawState === 'failed') {
    active = false;
    needsAttention = true;
    let reason = oneLine(a.reason || 'Agent failed', 180);
    let quotaHit = null, throttleHit = null;
    if (conditions) {
      // The runner's failure reason is the provider's error as the agent met it, written when it ended.
      const c = classifyCondition([String(a.reason ?? '')], { channel: 'reason', observedAt: endedAt });
      if (c) {
        condition = { ...c, status: conditionStatus(c, { now }) };
        if (c.class === 'hard_quota') quotaHit = { subtype: legacySubtype(c) };
        else if (THROTTLE_CLASSES.has(c.class)) throttleHit = c;
        if (quotaHit || throttleHit) reason = oneLine(`${describeCondition(c, { now, status: condition.status })} · ${a.reason ?? ''}`, 240);
      }
    } else {
      const q = classifyQuotaEvidenceLegacy([reason]);
      if (q) quotaHit = { subtype: q.subtype };
    }
    const timeoutHit = !quotaHit && !throttleHit ? classifyTimeoutEvidence([reason]) : null;
    if (quotaHit) {
      state = 'quota';
      attentionKind = 'quota';
      attentionSeverity = SEVERITY_FOR.quota;
      dedupeDetail = `quota:${quotaHit.subtype}`;
    } else if (throttleHit) {
      state = 'failed';
      attentionKind = 'throttled';
      attentionSeverity = SEVERITY_FOR.throttled;
      dedupeDetail = `throttled:${throttleHit.class}:${endedAt || 0}`;
    } else if (timeoutHit) {
      state = 'failed';
      attentionKind = 'timeout';
      attentionSeverity = SEVERITY_FOR.timeout;
      dedupeDetail = 'timeout';
    } else {
      state = 'failed';
      attentionKind = 'failed';
      attentionSeverity = SEVERITY_FOR.failed;
      dedupeDetail = `failed:${endedAt || 0}:${evidenceFingerprint(reason)}`;
    }
    latestActivity = reason;
    evidence = reason;
  } else {
    active = false;
    state = 'stopped';
    latestActivity = oneLine(a.reason || 'Stopped', 140);
    evidence = latestActivity;
  }

  const liveWorkMs = Number(a.workMs ?? 0) + (rawState === 'working' && Number(a.workFrom) ? Math.max(0, now - Number(a.workFrom)) : 0);
  const elapsedMs = active
    ? Math.max(0, liveWorkMs || (now - startedAt))
    : Math.max(0, liveWorkMs || ((endedAt ?? now) - startedAt));

  return {
    id: String(a.id),
    source: 'internal',
    name: String(a.title || 'Agent'),
    worker: String(typeLabel),
    lane: `internal · ${typeLabel}`,
    state,
    rawStatus: rawState,
    effectiveStatus: state,
    active,
    needsAttention,
    attentionKind,
    attentionSeverity,
    startedAt,
    endedAt: active ? null : endedAt,
    elapsedMs,
    // Evidence time (this run's last event, else its start), never the time of this look.
    lastActivityAt: active ? (measuredStale ? runClock : now) : (endedAt ?? startedAt),
    latestActivity,
    evidence,
    stdoutTail: a.result?.report ? meaningfulLines(a.result.report, 8) : [],
    stderrTail: rawState === 'failed' && a.reason ? [String(a.reason)] : [],
    stdoutBytes: 0,
    stderrBytes: 0,
    hasDoneMarker: rawState === 'done',
    hasBlockedMarker: rawState === 'waiting',
    provider: a.model?.provider ?? null,
    route: a.model?.route ?? null,
    model: a.model?.model ?? null,
    effort: a.model?.effort ?? null,
    permissionProfile: null,
    projectDir: a.project ?? a.dir ?? null,
    runDir: a.dir ?? null,
    processId: null,
    runnerPid: null,
    childRunning: active,
    runnerRunning: active,
    pidAlive: active,
    exitCode: rawState === 'done' ? 0 : rawState === 'failed' ? 1 : null,
    canStop: active,
    canAnswer: rawState === 'waiting' && !!a.ask,
    askQuestion: a.ask?.question ?? null,
    canOpenFolder: !!a.dir,
    dedupeDetail,
    condition: condition ? conditionView(condition) : null,
    retryable: !active && !!condition && TRANSIENT_CLASSES.has(condition.class) && condition.retryable === true,
    retryAt: !active && condition && Number.isFinite(condition.resetAt) ? condition.resetAt : null,
    canRetry: false,
    progressAt: active ? runEventAt : null,
    progressChannel: active && runEventAt != null ? 'agent-events' : null,
    progressMeasured: active ? runEventAt != null : null,
    usage: usageOf(a),
  };
}

/**
 * Inspects the existing AgentOps HTML dashboard files (read-only) without exposing secrets/tokens to the DOM.
 */
export function inspectDashboard(agentOpsRoot, { isPidAlive = defaultIsPidAlive } = {}) {
  const empty = { available: false, mode: null, liveRunning: false, dataUpdatedAt: null, liveUrl: null, staticHtmlPath: null };
  if (!agentOpsRoot) return empty;
  let rootExists = false;
  try { rootExists = fs.statSync(agentOpsRoot).isDirectory(); } catch { return empty; }
  if (!rootExists) return empty;

  let liveRunning = false;
  let liveUrl = null;
  const pidFile = path.join(agentOpsRoot, 'live-server.pid');
  const urlFile = path.join(agentOpsRoot, 'live-server.url');
  try {
    const pid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    if (isPidAlive(pid)) {
      const candidate = fs.readFileSync(urlFile, 'utf8').trim();
      const parsed = new URL(candidate);
      if (parsed.protocol === 'http:' && (parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost')) {
        liveRunning = true;
        liveUrl = parsed.href;
      }
    }
  } catch {}

  let staticHtmlPath = null;
  const htmlCandidate = path.join(agentOpsRoot, 'dashboard.html');
  try {
    if (fs.statSync(htmlCandidate).isFile()) staticHtmlPath = htmlCandidate;
  } catch {}

  let dataUpdatedAt = null;
  for (const name of ['dashboard-data.json', 'dashboard-data.js']) {
    try {
      const st = fs.statSync(path.join(agentOpsRoot, name));
      if (st.isFile()) dataUpdatedAt = Math.max(dataUpdatedAt || 0, Math.trunc(st.mtimeMs));
    } catch {}
  }

  const available = !!(liveUrl || staticHtmlPath);
  const mode = liveUrl ? 'live' : staticHtmlPath ? 'static' : null;
  return { available, mode, liveRunning, dataUpdatedAt, liveUrl, staticHtmlPath };
}

function eventSummaryFor(agent) {
  const who = agent.name || agent.worker || agent.id;
  switch (agent.attentionKind) {
    case 'finished': return `${who} finished: ${oneLine(agent.evidence || 'completed', 96)}`;
    case 'blocked': return `${who} needs input: ${oneLine(agent.evidence || 'blocked', 96)}`;
    case 'failed': return `${who} failed: ${oneLine(agent.evidence || 'error', 96)}`;
    case 'timeout': return `${who} timed out: ${oneLine(agent.evidence || 'timeout', 96)}`;
    case 'stale': return `${who} appears stale: ${oneLine(agent.evidence || 'no recent output', 96)}`;
    case 'quota': return `${who} hit quota/rate limit: ${oneLine(agent.evidence || 'rate limited', 96)}`;
    case 'throttled': return `${who} was ${agent.active ? 'throttled' : 'stopped by a passing limit'}: ${oneLine(agent.evidence || 'rate limited', 120)}`;
    default: return `${who}: ${oneLine(agent.evidence || agent.state, 96)}`;
  }
}

const STATE_PRIORITY = { blocked: 0, waiting: 0, quota: 1, throttled: 1, stale: 2, failed: 3, running: 4, finished: 5, stopped: 6 };

function sortAgents(list) {
  return [...list].sort((a, b) => {
    const aUnread = a.unreadEventIds.length > 0 ? 0 : 1;
    const bUnread = b.unreadEventIds.length > 0 ? 0 : 1;
    if (aUnread !== bUnread) return aUnread - bUnread;
    if (a.active !== b.active) return a.active ? -1 : 1;
    const pa = STATE_PRIORITY[a.state] ?? 9;
    const pb = STATE_PRIORITY[b.state] ?? 9;
    if (pa !== pb) return pa - pb;
    return (b.startedAt || 0) - (a.startedAt || 0);
  });
}

function buildCompactSummary({ activeCount, unreadCount, attentionCount, agents }) {
  if (unreadCount > 0 && activeCount > 0) {
    return `${activeCount} active · ${unreadCount} alert${unreadCount === 1 ? '' : 's'}`;
  }
  if (unreadCount > 0) {
    return `${unreadCount} agent alert${unreadCount === 1 ? '' : 's'}`;
  }
  if (activeCount > 0) {
    if (activeCount === 1) {
      const a = agents.find((x) => x.active);
      return a ? `${a.name} · ${a.state}` : '1 agent active';
    }
    return `${activeCount} agents active`;
  }
  if (attentionCount > 0) return `${attentionCount} needing attention`;
  return 'No active agents';
}

/**
 * Creates the unified agent monitor + notification lane.
 *
 * Options:
 * - runsDir: external AgentOps runs directory (read-only; e.g. C:\Users\<user>\agentops\runs).
 * - agentOpsRoot: root folder of AgentOps dashboard (defaults to parent of runsDir).
 * - internalAgents: () => array of internal agents from agents.mjs.
 * - stateFile: optional Jarvis-owned JSON file for persisting acknowledged event keys (~/Jarvis/Data/...).
 * - onUpdate: (publicSnapshot) => void — called whenever visible state or alerts change.
 * - onNotification: (event) => void — called once for each newly emitted unacknowledged event.
 * - isPidAlive: (pid) => boolean — injectable for deterministic tests.
 * - now: () => epochMs — injectable clock for deterministic tests.
 * - staleNoOutputMs / staleIdleMs / startGraceMs / recentWindowMs
 * - alertOnBaselineTerminal: boolean (default false: historical runs already finished before startup start acknowledged).
 */
export function createAgentMonitor({
  runsDir = '',
  extraRunsDirs = [],
  agentOpsRoot = '',
  canStopRuns = () => false,
  internalAgents = () => [],
  stateFile = '',
  onUpdate = () => {},
  onNotification = () => {},
  log = () => {},
  isPidAlive = defaultIsPidAlive,
  processStarts = undefined,
  now = () => Date.now(),
  staleNoOutputMs = DEFAULT_STALE_NO_OUTPUT_MS,
  staleIdleMs = DEFAULT_STALE_IDLE_MS,
  startGraceMs = DEFAULT_START_GRACE_MS,
  recentWindowMs = DEFAULT_RECENT_WINDOW_MS,
  recentFinishGraceMs = DEFAULT_RECENT_FINISH_GRACE_MS,
  alertOnBaselineTerminal = false,
  // evidencehub.mjs's hub (or anything with externalChannels(runDir, meta, { now }) → [{ channel, at }]): what a
  // vendor's own logs measured about a run's work. The lane registry is given the same hub, so both read one truth.
  evidence = null,
  // The settings' "orchestrationRepair" switches, read at every look (false: the behavior before 3 Dec, to roll back).
  conditions = () => true,
  measuredStale = () => true,
  eventReconstruction = () => true,
} = {}) {
  const launchAt = now();
  const on = (f) => { try { return f() !== false; } catch { return true; } };
  const rootDir = agentOpsRoot || (runsDir ? path.dirname(runsDir) : '');
  const scanDirs = [...new Set([runsDir, ...(Array.isArray(extraRunsDirs) ? extraRunsDirs : [])].filter((d) => typeof d === 'string' && d.trim()))];
  const ackedKeys = new Set();
  const reportedKeys = new Set();
  // Runs the operator launched again from their card (Retry): old run id → the new run's id. Kept, so a card never
  // offers a second retry of the same run, even after a restart.
  const retried = new Map();
  // Why the operator's last Retry press on a run did not launch (shown on its card until the next look that changes it).
  const retryNotes = new Map();
  const eventsByKey = new Map(); // dedupeKey -> event
  // Non-blocking OS process start-time cache for PID-reuse protection (Map(pid -> startMs)).
  // Deterministic tests can pass a Map directly or a sync/async function via `processStarts`.
  const resolvedStartsSource = processStarts !== undefined ? processStarts : (isPidAlive === defaultIsPidAlive ? systemStarts : null);
  let cachedStarts = resolvedStartsSource instanceof Map ? resolvedStartsSource : new Map();
  let startsRefreshing = false;
  let initialized = false;
  let lastAgents = [];
  let lastDashboard = { available: false, mode: null, liveRunning: false, dataUpdatedAt: null, liveUrl: null, staticHtmlPath: null };
  let lastEmitSig = '';

  function refreshProcessStarts(pids) {
    if (typeof resolvedStartsSource !== 'function' || startsRefreshing) return;
    const ask = [...new Set(pids)].filter((p) => Number.isInteger(p) && p > 0 && isPidAlive(p));
    if (!ask.length) return;
    startsRefreshing = true;
    Promise.resolve().then(() => resolvedStartsSource(ask)).then((got) => {
      if (got instanceof Map) {
        let changed = false;
        for (const [k, v] of got.entries()) {
          if (cachedStarts.get(k) !== v) { cachedStarts.set(k, v); changed = true; }
        }
        if (changed) { try { poll({ forceEmit: false }); } catch {} }
      }
    }).catch(() => {}).finally(() => { startsRefreshing = false; });
  }

  // Load persisted acknowledgement keys from Jarvis's own Data dir (never touches external runsDir).
  if (stateFile) {
    const saved = readJsonSafe(stateFile);
    if (Array.isArray(saved?.ackedKeys)) {
      for (const k of saved.ackedKeys.slice(-MAX_STORED_ACKS)) ackedKeys.add(String(k));
    }
    if (saved?.retried && typeof saved.retried === 'object') {
      for (const [k, v] of Object.entries(saved.retried).slice(-MAX_STORED_ACKS)) if (typeof v === 'string') retried.set(String(k), v);
    }
  }

  function persistState() {
    if (!stateFile) return;
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      const arr = [...ackedKeys].slice(-MAX_STORED_ACKS);
      fs.writeFileSync(stateFile, JSON.stringify({ version: 1, ackedKeys: arr, ...(retried.size ? { retried: Object.fromEntries([...retried].slice(-MAX_STORED_ACKS)) } : {}) }, null, 2));
    } catch (e) {
      log('agent_monitor_save', { error: String(e?.message ?? e).slice(0, 120) });
    }
  }

  function scanExternalRuns(t) {
    if (!scanDirs.length) return [];
    const seen = new Set();
    const out = [];
    const livePids = [];
    const startsMap = resolvedStartsSource instanceof Map ? resolvedStartsSource : cachedStarts;
    for (const dir of scanDirs) {
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        const runDir = path.join(dir, ent.name);
        const meta = readJsonSafe(path.join(runDir, 'run.json'));
        if (!meta) continue;
        const runKey = String(meta.runId || ent.name);
        if (seen.has(runKey)) continue;
        seen.add(runKey);
        let extra = [];
        try { extra = evidence?.externalChannels?.(runDir, meta, { now: t }) ?? []; } catch (e) { log('agent_monitor_evidence', { error: String(e?.message ?? e).slice(0, 120) }); }
        const inspected = inspectExternalRun(runDir, meta, {
          now: t,
          isPidAlive,
          processStarts: startsMap,
          stoppable: !!canStopRuns(runDir),
          staleNoOutputMs,
          staleIdleMs,
          startGraceMs,
          evidence: extra,
          conditions: on(conditions),
          measuredStale: on(measuredStale),
          eventReconstruction: on(eventReconstruction),
        });
        if (!inspected) continue;
        if (inspected.active) {
          for (const p of [Number(meta.processId), Number(meta.runnerPid)]) {
            if (Number.isInteger(p) && p > 0) livePids.push(p);
          }
        }
        // Keep all active runs and terminal runs within the recent window.
        const ref = inspected.endedAt ?? inspected.lastActivityAt ?? inspected.startedAt ?? t;
        if (!inspected.active && t - ref > recentWindowMs) continue;
        out.push(inspected);
      }
    }
    if (livePids.length) refreshProcessStarts(livePids);
    return out;
  }

  function scanInternalAgents(t) {
    const list = Array.isArray(internalAgents?.()) ? internalAgents() : [];
    const out = [];
    for (const a of list) {
      const norm = normalizeInternalAgent(a, { now: t, staleIdleMs, conditions: on(conditions), measuredStale: on(measuredStale) });
      if (!norm) continue;
      const ref = norm.endedAt ?? norm.startedAt ?? t;
      if (!norm.active && t - ref > recentWindowMs) continue;
      out.push(norm);
    }
    return out;
  }

  function reconcileNotifications(allAgents, t, isInitial) {
    const fresh = [];
    for (const ag of allAgents) {
      if (!ag.attentionKind || !EVENT_KINDS.includes(ag.attentionKind)) continue;
      const dedupeKey = `${ag.source}:${ag.id}:${ag.attentionKind}:${ag.dedupeDetail || ag.state}`;
      const existing = eventsByKey.get(dedupeKey);
      if (existing) {
        existing.updatedAt = t;
        existing.summary = eventSummaryFor(ag);
        existing.evidence = ag.evidence;
        if (ackedKeys.has(dedupeKey)) existing.acknowledged = true;
        if (reportedKeys.has(dedupeKey)) existing.reportedToJarvis = true;
        continue;
      }

      const terminalTime = ag.endedAt ?? ag.lastActivityAt ?? ag.startedAt ?? t;
      // Recently finished (or freshly retro-registered) external runs within recentFinishGraceMs of boot stay visible
      // in the monitor UI until acknowledged, without re-announcing historical completions aloud in chat.
      const freshExternalFinishAtBoot = isInitial && !alertOnBaselineTerminal && !ag.active && ag.source === 'external'
        && ag.state === 'finished' && recentFinishGraceMs > 0
        && Math.max(0, launchAt - Math.max(terminalTime, ag.runJsonMtime || 0)) <= recentFinishGraceMs;
      const isHistoricalBaseline = isInitial && !alertOnBaselineTerminal && !ag.active && terminalTime < launchAt && !freshExternalFinishAtBoot;
      const alreadyAcked = isHistoricalBaseline || ackedKeys.has(dedupeKey);
      const alreadyReported = isHistoricalBaseline || freshExternalFinishAtBoot || reportedKeys.has(dedupeKey);

      const evt = {
        id: dedupeKey,
        dedupeKey,
        agentId: ag.id,
        source: ag.source,
        agentName: ag.name,
        worker: ag.worker,
        lane: ag.lane,
        kind: ag.attentionKind,
        severity: ag.attentionSeverity || SEVERITY_FOR[ag.attentionKind] || 'info',
        summary: eventSummaryFor(ag),
        evidence: ag.evidence,
        projectDir: ag.projectDir,
        runDir: ag.runDir,
        createdAt: t,
        updatedAt: t,
        acknowledged: alreadyAcked,
        acknowledgedAt: alreadyAcked ? t : null,
        reportedToJarvis: alreadyReported,
        baseline: isHistoricalBaseline,
      };
      eventsByKey.set(dedupeKey, evt);
      if (!alreadyAcked) fresh.push(evt);
    }

    // Keep bounded history (preserve unacknowledged first, then newest).
    if (eventsByKey.size > MAX_NOTIFICATIONS * 2) {
      const sorted = [...eventsByKey.values()].sort((a, b) => Number(a.acknowledged) - Number(b.acknowledged) || b.updatedAt - a.updatedAt);
      const keep = new Set(sorted.slice(0, MAX_NOTIFICATIONS).map((e) => e.dedupeKey));
      for (const k of eventsByKey.keys()) if (!keep.has(k)) eventsByKey.delete(k);
    }

    for (const evt of fresh) {
      log('agent_monitor_event', { id: evt.agentId, source: evt.source, kind: evt.kind, severity: evt.severity });
      try { onNotification(evt); } catch {}
    }
  }

  function buildSnapshot(t) {
    const unreadByAgent = new Map();
    const visibleNotifs = [];
    for (const evt of eventsByKey.values()) {
      if (evt.baseline && evt.acknowledged) continue;
      visibleNotifs.push({
        id: evt.id,
        agentId: evt.agentId,
        agentName: evt.agentName,
        source: evt.source,
        lane: evt.lane,
        kind: evt.kind,
        severity: evt.severity,
        summary: evt.summary,
        evidence: evt.evidence,
        createdAt: evt.createdAt,
        acknowledged: evt.acknowledged,
        acknowledgedAt: evt.acknowledgedAt,
      });
      if (!evt.acknowledged) {
        const key = `${evt.source}:${evt.agentId}`;
        if (!unreadByAgent.has(key)) unreadByAgent.set(key, []);
        unreadByAgent.get(key).push(evt.id);
      }
    }
    visibleNotifs.sort((a, b) => Number(a.acknowledged) - Number(b.acknowledged) || (SEVERITY_RANK[b.severity] ?? 0) - (SEVERITY_RANK[a.severity] ?? 0) || b.createdAt - a.createdAt);

    const enriched = sortAgents(lastAgents.map((ag) => {
      const unreadEventIds = unreadByAgent.get(`${ag.source}:${ag.id}`) ?? [];
      return {
        id: ag.id,
        source: ag.source,
        name: ag.name,
        worker: ag.worker,
        lane: ag.lane,
        state: ag.state,
        active: ag.active,
        needsAttention: ag.needsAttention || unreadEventIds.length > 0,
        attentionKind: ag.attentionKind,
        attentionSeverity: ag.attentionSeverity,
        startedAt: ag.startedAt,
        endedAt: ag.endedAt,
        elapsedMs: ag.elapsedMs,
        lastActivityAt: ag.lastActivityAt,
        latestActivity: ag.latestActivity,
        evidence: ag.evidence,
        stdoutTail: ag.stdoutTail,
        stderrTail: ag.stderrTail,
        provider: ag.provider ?? null,
        route: ag.route ?? null,
        model: ag.model,
        effort: ag.effort,
        projectDir: ag.projectDir,
        runDir: ag.runDir,
        exitCode: ag.exitCode,
        pidAlive: ag.pidAlive,
        pidReused: !!ag.pidReused,
        pidIdentity: ag.pidIdentity ?? null,
        canStop: ag.canStop,
        canAnswer: ag.canAnswer,
        askQuestion: ag.askQuestion,
        canOpenFolder: ag.canOpenFolder,
        unreadEventIds,
        condition: ag.condition ?? null,
        retryable: !!ag.retryable,
        retryAt: ag.retryAt ?? null,
        retriedAs: retried.get(String(ag.id)) ?? null,
        retryNote: retryNotes.get(String(ag.id)) ?? null,
        canRetry: !!ag.canRetry && !retried.has(String(ag.id)),
        // Whether the limit has passed by now, so the card's Retry turns from "Retry at …" into "Retry now".
        retryReady: !!ag.canRetry && (ag.retryAt == null || t >= ag.retryAt),
        progressAt: ag.progressAt ?? null,
        progressChannel: ag.progressChannel ?? null,
        progressMeasured: ag.progressMeasured ?? null,
        usage: ag.usage ?? null,
      };
    }));

    const activeCount = enriched.filter((a) => a.active).length;
    const unreadNotifs = visibleNotifs.filter((n) => !n.acknowledged);
    const unreadCount = unreadNotifs.length;
    const attentionCount = enriched.filter((a) => a.needsAttention).length;
    let highestSeverity = null;
    for (const n of unreadNotifs) {
      if (!highestSeverity || (SEVERITY_RANK[n.severity] ?? 0) > (SEVERITY_RANK[highestSeverity] ?? 0)) {
        highestSeverity = n.severity;
      }
    }

    return {
      generatedAt: new Date(t).toISOString(),
      now: t,
      summary: {
        activeCount,
        attentionCount,
        unreadCount,
        totalCount: enriched.length,
        highestSeverity,
        compactText: buildCompactSummary({ activeCount, unreadCount, attentionCount, agents: enriched }),
      },
      // Token-safe dashboard metadata for the overlay DOM (actual URL resolved on-demand in sidecar).
      dashboard: {
        available: lastDashboard.available,
        mode: lastDashboard.mode,
        liveRunning: lastDashboard.liveRunning,
        dataUpdatedAt: lastDashboard.dataUpdatedAt,
      },
      agents: enriched.slice(0, 24),
      notifications: visibleNotifs.slice(0, MAX_NOTIFICATIONS),
    };
  }

  function snapshotSignature(snap) {
    // Excludes ticking timestamps/elapsedMs so steady running agents don't flood IPC every poll.
    return JSON.stringify({
      summary: snap.summary,
      dashboard: snap.dashboard,
      agents: snap.agents.map((a) => [a.source, a.id, a.state, a.active, a.needsAttention, a.attentionKind, a.provider ?? '', a.route ?? '', a.model ?? '', a.latestActivity, a.evidence, a.unreadEventIds, a.stdoutTail.at(-1) ?? '', a.stderrTail.at(-1) ?? '',
        a.condition?.status ?? '', a.canRetry, a.retryReady, a.retriedAs ?? '', a.retryNote ?? '', a.usage ? [a.usage.turns, a.usage.in, a.usage.out, a.usage.completeness] : '']),
      notifications: snap.notifications.map((n) => [n.id, n.acknowledged, n.summary]),
    });
  }

  function poll({ forceEmit = false } = {}) {
    const t = now();
    const isInitial = !initialized;
    initialized = true;
    const external = scanExternalRuns(t);
    const internal = scanInternalAgents(t);
    lastAgents = [...external, ...internal];
    lastDashboard = inspectDashboard(rootDir, { isPidAlive });
    reconcileNotifications(lastAgents, t, isInitial);

    const snap = buildSnapshot(t);
    const sig = snapshotSignature(snap);
    if (forceEmit || sig !== lastEmitSig) {
      lastEmitSig = sig;
      try { onUpdate(snap); } catch {}
    }
    return snap;
  }

  function acknowledge({ id = null, agentId = null, all = false } = {}) {
    const t = now();
    let changed = 0;
    for (const evt of eventsByKey.values()) {
      const hit = all || (id && evt.id === id) || (agentId && evt.agentId === agentId);
      if (!hit || evt.acknowledged) continue;
      evt.acknowledged = true;
      evt.acknowledgedAt = t;
      ackedKeys.add(evt.dedupeKey);
      changed++;
    }
    if (changed > 0) {
      persistState();
      log('agent_monitor_ack', { count: changed, all: !!all, ...(agentId ? { agentId } : {}) });
    }
    const snap = buildSnapshot(t);
    lastEmitSig = snapshotSignature(snap);
    try { onUpdate(snap); } catch {}
    return { ok: true, acknowledged: changed, unreadCount: snap.summary.unreadCount };
  }

  /**
   * Structured internal news items for Jarvis's chat layer (newsDesk in sidekick.mjs).
   * Returns unreported events that agents.news() does not already cover (all external runs,
   * plus internal quota/stale/timeout signals), without repeating unchanged events.
   */
  function pendingNews() {
    const out = [];
    for (const evt of eventsByKey.values()) {
      if (evt.reportedToJarvis || evt.baseline) continue;
      // agents.mjs already announces internal ask/done/failed through agents.news(); avoid double-reporting those.
      if (evt.source === 'internal' && (evt.kind === 'finished' || evt.kind === 'blocked' || evt.kind === 'failed')) continue;
      out.push({
        id: evt.id,
        monitorEvent: true,
        title: evt.agentName,
        type: evt.lane,
        kind: evt.kind,
        old: false,
        outcome: evt.kind === 'finished' ? evt.evidence : null,
        report: null,
        needs_you: evt.kind === 'blocked' ? evt.evidence : null,
        files: [],
        place: evt.projectDir || evt.runDir || null,
        question: evt.kind === 'blocked' ? evt.evidence : null,
        reason: evt.evidence,
        asked: null,
        summary: evt.summary,
        evidence: evt.evidence,
        agentId: evt.agentId,
        source: evt.source,
      });
    }
    out.sort((a, b) => (SEVERITY_RANK[SEVERITY_FOR[b.kind]] ?? 0) - (SEVERITY_RANK[SEVERITY_FOR[a.kind]] ?? 0));
    return out;
  }

  function markReported(ids) {
    let n = 0;
    for (const id of ids ?? []) {
      const evt = eventsByKey.get(String(id));
      if (evt && !evt.reportedToJarvis) {
        evt.reportedToJarvis = true;
        reportedKeys.add(evt.dedupeKey);
        n++;
      }
    }
    return n;
  }

  /**
   * Stable prompt-cache-friendly summary for Jarvis's <live-state> block.
   * Uses start clock (HH:MM) rather than live-ticking seconds so the prompt prefix stays cached
   * until an agent or notification genuinely changes.
   */
  function liveText() {
    const t = now();
    const ext = lastAgents.filter((a) => a.source === 'external');
    const unread = [...eventsByKey.values()].filter((e) => !e.acknowledged);
    if (!ext.length && !unread.length) return '';
    const lines = [];
    const shownExt = ext.filter((a) => a.active || a.needsAttention || unread.some((u) => u.agentId === a.id) || (a.state === 'finished' && t - (a.endedAt ?? a.lastActivityAt ?? 0) < 2 * 3600_000)).slice(0, 8);
    for (const a of shownExt) {
      const start = a.startedAt ? ` started ${clockHHMM(a.startedAt)}` : '';
      const routeTag = a.provider || a.route ? `${a.provider || ''}${a.provider && a.route ? '/' : ''}${a.route || ''}` : '';
      const model = a.model || routeTag ? ` [${[a.model, routeTag].filter(Boolean).join(' · ')}]` : '';
      const attn = a.attentionKind ? ` (attention: ${a.attentionKind})` : '';
      lines.push(`- ${a.id} "${a.name}" (${a.lane}${model}${start}): ${a.state}${attn} — ${oneLine(a.latestActivity || a.evidence || a.state, 120)}`);
    }
    if (unread.length) {
      lines.push('Unacknowledged agent notifications:');
      for (const u of unread.slice(0, 8)) {
        lines.push(`- [${u.kind.toUpperCase()}] ${u.agentId} (${u.lane}): ${oneLine(u.evidence || u.summary, 140)} (event id: ${u.id})`);
      }
    }
    if (!lines.length) return '';
    return `External AgentOps runs & attention alerts (read-only; use agent_monitor to inspect or ack):\n${lines.join('\n')}`;
  }

  /** Backward-compatible AgentOps dashboard-data.json shape with additive Jarvis fields. */
  function toDashboardData() {
    const t = now();
    const snap = buildSnapshot(t);
    const ext = lastAgents.filter((a) => a.source === 'external');
    return {
      generatedAt: snap.generatedAt,
      activeCount: ext.filter((r) => r.active).length,
      attentionCount: snap.summary.attentionCount,
      unreadCount: snap.summary.unreadCount,
      runs: ext.map((r) => ({
        runId: r.id,
        agent: r.worker,
        displayName: r.name,
        status: r.rawStatus,
        effectiveStatus: r.effectiveStatus,
        active: r.active,
        processId: r.processId,
        runnerPid: r.runnerPid,
        childRunning: r.childRunning,
        runnerRunning: r.runnerRunning,
        exitCode: r.exitCode,
        projectDir: r.projectDir,
        provider: r.provider ?? null,
        route: r.route ?? null,
        model: r.model,
        effort: r.effort,
        permissionProfile: r.permissionProfile,
        done: r.hasDoneMarker,
        blocked: r.hasBlockedMarker,
        stdoutTail: r.stdoutTail,
        stderrTail: r.stderrTail,
        state: r.state,
        attentionKind: r.attentionKind,
        needsAttention: r.needsAttention,
        elapsedMs: r.elapsedMs,
        latestActivity: r.latestActivity,
        evidence: r.evidence,
      })),
      notifications: snap.notifications,
    };
  }

  /** Resolves a safe open target (dashboard live URL / static HTML or a known scanned runDir). */
  function resolveOpenTarget({ kind, id } = {}) {
    if (kind === 'dashboard') {
      const d = inspectDashboard(rootDir, { isPidAlive });
      if (d.liveUrl) return { kind: 'url', target: d.liveUrl };
      if (d.staticHtmlPath) return { kind: 'file', target: d.staticHtmlPath };
      return { error: 'No AgentOps HTML dashboard was found.' };
    }
    if (kind === 'run_dir' && id) {
      const ag = lastAgents.find((a) => a.id === String(id));
      if (!ag?.runDir) return { error: `No folder recorded for agent ${id}.` };
      return { kind: 'folder', target: ag.runDir };
    }
    return { error: 'Unknown monitor open request.' };
  }

  function inspectAgent(id) {
    const ag = lastAgents.find((a) => a.id === String(id));
    if (!ag) return null;
    const notifs = [...eventsByKey.values()].filter((e) => e.agentId === ag.id && !(e.baseline && e.acknowledged));
    return { ...ag, notifications: notifs };
  }

  /** The operator retried this run from its card; newRunId is the run that was launched. Kept across restarts. */
  function markRetried(runId, newRunId) {
    retried.set(String(runId), String(newRunId));
    retryNotes.delete(String(runId));
    persistState();
    log('agent_monitor_retried', { id: String(runId), as: String(newRunId) });
  }

  return {
    poll,
    markRetried,
    noteRetry: (id, text) => { retryNotes.set(String(id), String(text).slice(0, 240)); },
    retriedAs: (id) => retried.get(String(id)) ?? null,
    syncInternal: () => poll({ forceEmit: false }),
    snapshot: () => buildSnapshot(now()),
    acknowledge,
    pendingNews,
    markReported,
    liveText,
    toDashboardData,
    resolveOpenTarget,
    inspectAgent,
    get runsDir() { return runsDir; },
    get agentOpsRoot() { return rootDir; },
  };
}
