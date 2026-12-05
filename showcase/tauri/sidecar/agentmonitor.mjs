// Unified running-agents monitor and notification lane for Jarvis.
// Reads internal Jarvis background agents (agents.mjs) and, read-only, external AgentOps runs
// (e.g. ~/agentops/runs/*/run.json + stdout.log / stderr.log / DONE.txt / BLOCKED.txt).
// Classifies active, finished, blocked/needs-input, failed, timeout, and quota/rate-limit
// evidence using general signals, deduplicates unchanged events, tracks operator acknowledgement state,
// preserves integration with the existing refreshing HTML AgentOps dashboard, and feeds structured
// internal notifications to Jarvis's chat/live-state layer.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isQuota, limitFrom } from './limits.mjs';
import { filetimeToMs, identityOf, processStarts as systemStarts } from './procident.mjs';

export const DEFAULT_START_GRACE_MS = 20_000;
export const DEFAULT_RECENT_WINDOW_MS = 24 * 3600_000;
export const DEFAULT_RECENT_FINISH_GRACE_MS = 10 * 60_000;
// Liveness evidence stays useful for one quiet period. This is not an alert threshold:
// silence itself never raises attention; it only decides whether file activity can still prove life.
export const DEFAULT_ACTIVITY_WINDOW_MS = 45 * 60_000;
const ACTIVITY_START_SLACK_MS = 10_000;
const MAX_TAIL_BYTES = 32 * 1024;
const MAX_MARKER_BYTES = 8 * 1024;
const MAX_STORED_ACKS = 200;
const MAX_NOTIFICATIONS = 40;

export const EVENT_KINDS = ['finished', 'blocked', 'failed', 'timeout', 'quota'];

const SEVERITY_FOR = {
  finished: 'info',
  blocked: 'warn',
  quota: 'warn',
  timeout: 'error',
  failed: 'error',
};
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

/** Classifies general quota / rate-limit / billing-credit evidence in log lines or reasons. */
export function classifyQuotaEvidence(linesOrText) {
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
    return { exists: true, bytes, mtimeMs, lines: meaningfulLines(raw, maxLines), raw };
  } catch {
    return { exists: true, bytes, mtimeMs, lines: [], raw: '' };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

function readJsonSafe(filePath) {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

function touchActivity(out, file, mtimeMs, now) {
  const ms = Math.trunc(Number(mtimeMs) || 0);
  if (!ms || ms > now + 5000) return;
  if (ms > out.mtimeMs) { out.mtimeMs = ms; out.path = file; }
}

/** Latest modification time anywhere in a run directory, read-only. */
export function latestTreeActivity(rootDir, { now = Date.now() } = {}) {
  const out = { mtimeMs: 0, path: null, entries: 0 };
  if (!rootDir) return out;
  try {
    const rootStat = fs.lstatSync(rootDir);
    touchActivity(out, String(rootDir), rootStat.mtimeMs, now);
  } catch {}
  const stack = [String(rootDir)];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) {
      const p = path.join(dir, ent.name);
      let st;
      try { st = fs.lstatSync(p); } catch { continue; }
      if (st.isSymbolicLink()) continue;
      out.entries++;
      touchActivity(out, p, st.mtimeMs, now);
      if (ent.isDirectory()) stack.push(p);
    }
  }
  return out;
}

const PROGRESS_FILE_RE = /^progress(?:[-_.].*)?\.(?:log|txt|md)$/i;

function explicitProgressFiles(meta) {
  const out = [];
  for (const key of ['progressPath', 'progressLog', 'progressLogPath', 'progressFile']) {
    if (typeof meta?.[key] === 'string' && meta[key].trim()) out.push(meta[key]);
  }
  if (Array.isArray(meta?.progressPaths)) out.push(...meta.progressPaths.filter((p) => typeof p === 'string' && p.trim()));
  return out;
}

/** Latest declared or lane-inferred PROGRESS log activity. Lane logs often sit beside PROMPT.txt, outside the run dir. */
export function latestProgressActivity(meta, { now = Date.now() } = {}) {
  const out = { mtimeMs: 0, path: null, entries: 0 };
  const files = new Set(explicitProgressFiles(meta));
  const dirs = new Set();
  for (const key of ['laneDir', 'progressDir']) if (typeof meta?.[key] === 'string' && meta[key].trim()) dirs.add(meta[key]);
  for (const key of ['promptFile', 'promptPath']) {
    if (typeof meta?.[key] === 'string' && meta[key].trim()) dirs.add(path.dirname(meta[key]));
  }
  for (const dir of dirs) {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
    for (const ent of entries) if (ent.isFile() && PROGRESS_FILE_RE.test(ent.name)) files.add(path.join(dir, ent.name));
  }
  for (const file of files) {
    try {
      const st = fs.statSync(file);
      if (!st.isFile()) continue;
      out.entries++;
      touchActivity(out, file, st.mtimeMs, now);
    } catch {}
  }
  return out;
}

function normalizeProcessRows(rows) {
  const out = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    const pid = Number(row?.pid ?? row?.ProcessId ?? row?.Id);
    const ppid = Number(row?.ppid ?? row?.parentPid ?? row?.ParentProcessId);
    if (Number.isInteger(pid) && pid > 0 && Number.isInteger(ppid) && ppid >= 0) out.push({ pid, ppid, name: String(row?.name ?? row?.Name ?? '') });
  }
  return out;
}

/** Every live descendant of any root pid in a process table. */
export function descendantProcesses(rootPids, rows) {
  const table = normalizeProcessRows(rows);
  const children = new Map();
  for (const row of table) {
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row);
  }
  const seen = new Set();
  const queue = [];
  for (const pid of Array.isArray(rootPids) ? rootPids : []) {
    const n = Number(pid);
    if (Number.isInteger(n) && n > 0 && !seen.has(n)) { seen.add(n); queue.push(n); }
  }
  const out = [];
  while (queue.length) {
    const pid = queue.shift();
    for (const child of children.get(pid) ?? []) {
      if (seen.has(child.pid)) continue;
      seen.add(child.pid);
      out.push(child);
      queue.push(child.pid);
    }
  }
  return out;
}

function parseWindowsProcessTable(text) {
  try {
    const parsed = JSON.parse(String(text ?? '').trim() || '[]');
    return normalizeProcessRows(Array.isArray(parsed) ? parsed : [parsed]);
  } catch {
    return [];
  }
}

function parsePsProcessTable(text) {
  const rows = [];
  for (const line of String(text ?? '').split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)\s*$/.exec(line);
    if (m) rows.push({ pid: Number(m[1]), ppid: Number(m[2]), name: m[3] });
  }
  return rows;
}

let processTableCache = { at: 0, rows: null };
/** Best-effort local process table, cached briefly so one monitor cycle never asks once per run. */
export function systemProcessTable({ platform = process.platform, ttlMs = 5000 } = {}) {
  const clock = Date.now();
  if (processTableCache.rows && clock - processTableCache.at < ttlMs) return processTableCache.rows;
  let rows = [];
  try {
    if (platform === 'win32') {
      const r = spawnSync('powershell.exe', [
        '-NoProfile', '-NonInteractive', '-Command',
        'Get-CimInstance Win32_Process | Select-Object ProcessId,ParentProcessId,Name | ConvertTo-Json -Compress',
      ], { encoding: 'utf8', timeout: 3500, windowsHide: true, maxBuffer: 4 * 1024 * 1024 });
      if (!r.error) rows = parseWindowsProcessTable(r.stdout);
    } else {
      const r = spawnSync('ps', ['-axo', 'pid=,ppid=,comm='], { encoding: 'utf8', timeout: 2500, maxBuffer: 2 * 1024 * 1024 });
      if (!r.error) rows = parsePsProcessTable(r.stdout);
    }
  } catch {
    rows = [];
  }
  processTableCache = { at: clock, rows };
  return rows;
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
 */
export function inspectExternalRun(runDir, meta, {
  now = Date.now(),
  isPidAlive = defaultIsPidAlive,
  processStarts = null,
  processTable = null,
  stoppable = false,
  startGraceMs = DEFAULT_START_GRACE_MS,
  activityWindowMs = DEFAULT_ACTIVITY_WINDOW_MS,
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
  const treeActivity = latestTreeActivity(runDir, { now });
  const progressActivity = latestProgressActivity(meta, { now });
  const fileActivityAt = Math.max(
    lastLogMtime,
    doneMarker.mtimeMs || 0,
    blockedMarker.mtimeMs || 0,
    runJsonMtime || 0,
    treeActivity.mtimeMs || 0,
    progressActivity.mtimeMs || 0,
  );
  const activitySinceStart = (ms) => (ms > 0 && ms >= startedAt - ACTIVITY_START_SLACK_MS ? ms : 0);
  const runActivityAt = Math.max(
    activitySinceStart(lastLogMtime),
    activitySinceStart(doneMarker.mtimeMs || 0),
    activitySinceStart(blockedMarker.mtimeMs || 0),
    activitySinceStart(runJsonMtime || 0),
    activitySinceStart(treeActivity.mtimeMs || 0),
    activitySinceStart(progressActivity.mtimeMs || 0),
  );
  const fileActivityFresh = runActivityAt > 0 && now - runActivityAt <= activityWindowMs;
  const lastActivityAt = Math.max(fileActivityAt, startedAt || 0);

  const combinedLines = [...stderr.lines, ...stdout.lines];
  const latestLogLine = stdout.lines.at(-1) || stderr.lines.at(-1) || '';
  const exitCode = meta.exitCode === undefined ? null : meta.exitCode;
  const activeRaw = rawStatus === 'created' || rawStatus === 'starting' || rawStatus === 'running';
  const mayBeActive = activeRaw || blockedMarker.exists || rawStatus === 'blocked' || rawStatus === 'waiting' || rawStatus === 'needs-input';
  const tableRows = !pidAlive && mayBeActive
    ? (typeof processTable === 'function' ? processTable() : (processTable ?? systemProcessTable({ now })))
    : [];
  const descendants = descendantProcesses([meta.processId, meta.runnerPid], tableRows);
  const childProcessBusy = descendants.length > 0;
  const evidenceAlive = !pidReused && (pidAlive || fileActivityFresh || childProcessBusy);

  let state = 'running';
  let effectiveStatus = rawStatus;
  let active = false;
  let needsAttention = false;
  let attentionKind = null;
  let attentionSeverity = null;
  let evidence = '';
  let latestActivity = oneLine(latestLogLine, 140);
  let dedupeDetail = '';
  let quietMs = 0;

  if (blockedMarker.exists) {
    state = 'blocked';
    effectiveStatus = 'blocked';
    active = evidenceAlive;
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
    active = evidenceAlive;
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
    const quotaHit = classifyQuotaEvidence(extraText);
    const timeoutHit = !quotaHit ? classifyTimeoutEvidence(extraText) : null;
    const blockedHit = !quotaHit && !timeoutHit ? classifyBlockedEvidence(extraText) : null;
    if (quotaHit) {
      state = 'quota';
      effectiveStatus = 'quota';
      attentionKind = 'quota';
      attentionSeverity = SEVERITY_FOR.quota;
      evidence = quotaHit.line;
      dedupeDetail = `quota:${quotaHit.subtype}`;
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
    if (!evidenceAlive && (hasPid || pastGrace)) {
      // No verified process, fresh file activity, or busy descendant: the run vanished without a completion marker.
      active = false;
      needsAttention = true;
      effectiveStatus = 'exited-unread';
      const quotaHit = classifyQuotaEvidence(combinedLines);
      const timeoutHit = !quotaHit ? classifyTimeoutEvidence(combinedLines) : null;
      const blockedHit = !quotaHit && !timeoutHit ? classifyBlockedEvidence(combinedLines) : null;
      if (quotaHit) {
        state = 'quota';
        attentionKind = 'quota';
        attentionSeverity = SEVERITY_FOR.quota;
        evidence = quotaHit.line;
        dedupeDetail = `quota:${quotaHit.subtype}`;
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
      // Live running process: classify active evidence (quota / blocked / healthy running).
      active = true;
      effectiveStatus = rawStatus;
      const recentCombined = [...stderr.lines.slice(-6), ...stdout.lines.slice(-6)];
      const quotaHit = classifyQuotaEvidence(recentCombined);
      const blockedHit = !quotaHit ? classifyBlockedEvidence(recentCombined, { tailCount: 6 }) : null;
      quietMs = Math.max(0, now - lastActivityAt);

      if (quotaHit) {
        state = 'quota';
        needsAttention = true;
        attentionKind = 'quota';
        attentionSeverity = SEVERITY_FOR.quota;
        evidence = quotaHit.line;
        latestActivity = quotaHit.line;
        dedupeDetail = `quota:${quotaHit.subtype}`;
      } else if (blockedHit) {
        state = 'blocked';
        needsAttention = true;
        attentionKind = 'blocked';
        attentionSeverity = SEVERITY_FOR.blocked;
        evidence = blockedHit.line;
        latestActivity = blockedHit.line;
        dedupeDetail = `blocked:${evidenceFingerprint(blockedHit.line)}`;
      } else {
        state = 'running';
        needsAttention = false;
        attentionKind = null;
        latestActivity = oneLine(latestLogLine, 140) || (rawStatus === 'starting' ? 'Starting…' : 'Running…');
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
    activityAlive: evidenceAlive,
    fileActivityAt,
    treeActivityAt: treeActivity.mtimeMs || 0,
    progressActivityAt: progressActivity.mtimeMs || 0,
    childProcessBusy,
    childProcessCount: descendants.length,
    pidReused,
    pidIdentity,
    exitCode,
    canStop: !!stoppable && active,
    canAnswer: false,
    askQuestion: null,
    canOpenFolder: true,
    quietMs,
    dedupeDetail,
  };
}

/** Normalizes an internal Jarvis background agent (from agents.mjs) into the unified monitor shape. */
export function normalizeInternalAgent(a, { now = Date.now() } = {}) {
  if (!a || !a.id) return null;
  const startedAt = Number(a.started) || now;
  const endedAt = Number(a.ended) || null;
  const typeLabel = a.subLabel || a.type || 'agent';
  const rawState = String(a.state || 'working');

  let state = 'running';
  let active = false;
  let needsAttention = false;
  let attentionKind = null;
  let attentionSeverity = null;
  let latestActivity = '';
  let evidence = '';
  let dedupeDetail = '';
  const quietMs = a.lastEventAt ? Math.max(0, now - a.lastEventAt) : 0;

  if (rawState === 'working') {
    active = true;
    const stepText = oneLine(a.step || 'Working…', 140);
    const quotaHit = classifyQuotaEvidence([stepText]);
    if (quotaHit) {
      state = 'quota';
      needsAttention = true;
      attentionKind = 'quota';
      attentionSeverity = SEVERITY_FOR.quota;
      evidence = quotaHit.line;
      latestActivity = quotaHit.line;
      dedupeDetail = `quota:${quotaHit.subtype}`;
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
    const reason = oneLine(a.reason || 'Agent failed', 180);
    const quotaHit = classifyQuotaEvidence([reason]);
    const timeoutHit = !quotaHit ? classifyTimeoutEvidence([reason]) : null;
    if (quotaHit) {
      state = 'quota';
      attentionKind = 'quota';
      attentionSeverity = SEVERITY_FOR.quota;
      dedupeDetail = `quota:${quotaHit.subtype}`;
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
    lastActivityAt: active ? now : (endedAt ?? startedAt),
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
    quietMs,
    dedupeDetail,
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
    case 'quota': return `${who} hit quota/rate limit: ${oneLine(agent.evidence || 'rate limited', 96)}`;
    default: return `${who}: ${oneLine(agent.evidence || agent.state, 96)}`;
  }
}

const STATE_PRIORITY = { blocked: 0, waiting: 0, quota: 1, failed: 3, running: 4, finished: 5, stopped: 6 };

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
 * - startGraceMs / recentWindowMs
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
  startGraceMs = DEFAULT_START_GRACE_MS,
  recentWindowMs = DEFAULT_RECENT_WINDOW_MS,
  recentFinishGraceMs = DEFAULT_RECENT_FINISH_GRACE_MS,
  alertOnBaselineTerminal = false,
} = {}) {
  const launchAt = now();
  const rootDir = agentOpsRoot || (runsDir ? path.dirname(runsDir) : '');
  const scanDirs = [...new Set([runsDir, ...(Array.isArray(extraRunsDirs) ? extraRunsDirs : [])].filter((d) => typeof d === 'string' && d.trim()))];
  const ackedKeys = new Set();
  const reportedKeys = new Set();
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
  }

  function persistState() {
    if (!stateFile) return;
    try {
      fs.mkdirSync(path.dirname(stateFile), { recursive: true });
      const arr = [...ackedKeys].slice(-MAX_STORED_ACKS);
      fs.writeFileSync(stateFile, JSON.stringify({ version: 1, ackedKeys: arr }, null, 2));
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
        const inspected = inspectExternalRun(runDir, meta, {
          now: t,
          isPidAlive,
          processStarts: startsMap,
          stoppable: !!canStopRuns(runDir),
          startGraceMs,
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
      const norm = normalizeInternalAgent(a, { now: t });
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
      agents: snap.agents.map((a) => [a.source, a.id, a.state, a.active, a.needsAttention, a.attentionKind, a.provider ?? '', a.route ?? '', a.model ?? '', a.latestActivity, a.evidence, a.unreadEventIds, a.stdoutTail.at(-1) ?? '', a.stderrTail.at(-1) ?? '']),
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
   * plus internal quota/timeout signals), without repeating unchanged events.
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

  return {
    poll,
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
