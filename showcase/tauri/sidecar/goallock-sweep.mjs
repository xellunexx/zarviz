// Goal Lock sweep, R-ID adoption/collision, missed-sweep catch-up, and honest status guard (T4).
// Runs unconditionally inside the sidecar on an injected 15-minute interval plus 300ms-debounced
// file/lane events. Every check follows the fixed 7-step checklist and appends an exact 12-key row
// to <DATA>\goallock\sweeps.jsonl, alerting strictly on verdict changes.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { filetimeToMs, identityOf, processStarts as systemStarts } from './procident.mjs';
import { classifyQuotaEvidence } from './agentmonitor.mjs';
import { TERMINAL_STATES } from './goallock.mjs';

export const SWEEP_INTERVAL_MS = 900_000;       // 15 minutes (unconditional, never a setting/reminder)
export const ADOPTION_GRACE_MS = 300_000;       // 5 minutes (Q1=A)
export const WATCH_DEBOUNCE_MS = 300;           // 300ms file watcher debounce
export const STALL_CONSECUTIVE_SWEEPS = 2;      // R-STALL N=2 (Q2=A)

export const SWEEP_VERDICTS = Object.freeze([
  'alive',
  'stalled',
  'ended',
  'crashed',
  'unadopted',
  'not measured',
]);

export const PID_ALIVE_VALUES = Object.freeze([
  'measured:alive',
  'measured:dead',
  'measured:pid-reused',
  'not measured',
]);

export const SWEEP_ROW_KEYS = Object.freeze([
  'sweepId',
  'at',
  'jobId',
  'turnId',
  'origin',
  'pidAlive',
  'lastProgressLine',
  'progressAgeSec',
  'acMovedSinceLastSweep',
  'quotaEvidence',
  'verdict',
  'missed',
]);

const TERMINAL_SET = new Set(TERMINAL_STATES);
const NON_SWEEP_STATES = new Set([...TERMINAL_STATES, 'paused', 'grilling']);
const WATCHED_LANE_FILES = new Set(['progress.log', 'handoff.md', 'questions.md']);
const WATCHED_RUN_FILES = new Set(['run.json', 'done.txt', 'blocked.txt']);
const ACTIONABLE_INITIAL_VERDICTS = new Set(['stalled', 'crashed', 'unadopted', 'ended']);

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

function normPath(p) {
  if (typeof p !== 'string' || !p.trim()) return '';
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function appendLineFsync(filePath, line) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const payload = `${line}\n`;
  const fd = fs.openSync(filePath, 'a', 0o600);
  try {
    fs.writeSync(fd, payload, null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function readTailText(filePath, maxBytes = 16 * 1024) {
  if (!filePath) return null;
  let st;
  try { st = fs.statSync(filePath); } catch { return null; }
  if (!st.isFile()) return null;
  const size = st.size;
  const start = Math.max(0, size - maxBytes);
  const len = size - start;
  let fd;
  try {
    const buf = Buffer.alloc(len);
    fd = fs.openSync(filePath, 'r');
    const n = fs.readSync(fd, buf, 0, len, start);
    return { text: buf.subarray(0, n).toString('utf8'), mtimeMs: Math.trunc(st.mtimeMs), size };
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

function readFirstLine(filePath, maxBytes = 4096) {
  if (!filePath) return null;
  let fd;
  try {
    fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    const text = buf.subarray(0, n).toString('utf8');
    return text.split(/\r?\n/, 1)[0] ?? '';
  } catch {
    return null;
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch {} }
  }
}

function readJsonSafe(filePath) {
  if (!filePath) return null;
  try { return JSON.parse(fs.readFileSync(filePath, 'utf8')); } catch { return null; }
}

/** Parses R-ID tokens from line 1 of PROGRESS.log: job=<jobId> turn=<turnId> native=<id|not-visible>. */
export function parseProgressLine1(line) {
  const raw = String(line ?? '').trim();
  const jobM = /\bjob=([^\s]+)/.exec(raw);
  const turnM = /\bturn=([^\s]+)/.exec(raw);
  const nativeM = /\bnative=([^\s]+)/.exec(raw);
  return {
    hasJob: !!jobM,
    hasTurn: !!turnM,
    jobId: jobM ? jobM[1] : null,
    turnId: turnM ? turnM[1] : null,
    native: nativeM ? nativeM[1] : null,
    raw,
  };
}

/** Renders a verified status receipt strictly from job.latestSweep (never guesses). */
export function renderJobStatus(job) {
  const id = String(job?.id ?? 'unknown');
  const sw = job?.latestSweep;
  if (!sw || typeof sw !== 'object') {
    return `[VERIFIED STATUS | ${id} | verdict=not measured | pid=not measured]`;
  }
  const verdict = SWEEP_VERDICTS.includes(sw.verdict) ? sw.verdict : 'not measured';
  const pidAlive = PID_ALIVE_VALUES.includes(sw.pidAlive) ? sw.pidAlive : 'not measured';
  return `[VERIFIED STATUS | ${id} | verdict=${verdict} | pid=${pidAlive}]`;
}

const POSITIVE_RUNNING_RE = /\b(?:is\s+(?:currently\s+|still\s+)?(?:running|alive|active|working|healthy|progressing)|running\s+smoothly|still\s+running|all\s+good|making\s+progress|going\s+smoothly)\b/i;
const NEGATIVE_DEAD_RE = /\b(?:has\s+crashed|is\s+(?:crashed|dead|stalled|unadopted)|stopped\s+unexpectedly|not\s+running)\b/i;

/**
 * Enforces that no reply text contradicts the latest measured sweep verdict for a Goal Lock job,
 * and attaches the sidecar-rendered [VERIFIED STATUS | <jobId> | verdict=<v> | pid=<pidAlive>] receipt.
 */
export function enforceHonestJobStatus(reply, stateOrJobs) {
  const text = String(reply ?? '');
  const jobs = Array.isArray(stateOrJobs)
    ? stateOrJobs.filter(Boolean)
    : stateOrJobs && typeof stateOrJobs === 'object'
      ? [stateOrJobs]
      : [];
  if (!jobs.length) return text;

  let out = text;
  const receipts = [];

  for (const job of jobs) {
    if (!job?.id) continue;
    const singleTarget = jobs.length === 1;
    if (!singleTarget && !out.includes(job.id)) continue;

    const receipt = renderJobStatus(job);
    const sw = job.latestSweep;
    const verdict = sw?.verdict ?? 'not measured';
    const pidAlive = sw?.pidAlive ?? 'not measured';

    const notAlive = verdict !== 'alive' || pidAlive === 'measured:dead' || pidAlive === 'measured:pid-reused';
    const contradicts = notAlive
      ? POSITIVE_RUNNING_RE.test(out)
      : (verdict === 'alive' && pidAlive === 'measured:alive' && NEGATIVE_DEAD_RE.test(out));

    if (contradicts) {
      out = `${job.id} latest measured sweep reports verdict=${verdict} (pid=${pidAlive}).`;
    }
    if (!out.includes(receipt)) receipts.push(receipt);
  }

  if (!receipts.length) return out;
  return out.trim() ? `${out.trim()}\n${receipts.join('\n')}` : receipts.join('\n');
}

function countProgressUnits(laneDir, progressText) {
  let doneItems = 0;
  if (progressText) {
    for (const line of progressText.split(/\r?\n/)) {
      if (/\bDONE\s+item\b/i.test(line)) doneItems++;
    }
  }
  let patches = 0;
  if (laneDir) {
    try {
      const snapDir = path.join(laneDir, 'snapshots');
      for (const name of fs.readdirSync(snapDir)) {
        if (/^item-\d+\.patch$/i.test(name) && name.toLowerCase() !== 'item-00.patch') patches++;
      }
    } catch {}
  }
  return { doneItems, patches, total: doneItems + patches };
}

function readLastSweepAt(sweepsPath) {
  const tail = readTailText(sweepsPath, 8192);
  if (!tail || !tail.text) return 0;
  const lines = tail.text.trim().split(/\r?\n/).filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const row = JSON.parse(lines[i]);
      if (Number.isFinite(row?.at) && row.at > 0) return row.at;
    } catch {}
  }
  return 0;
}

export function createGoalLockSweep({
  goalLock,
  dataDir = null,
  lanesRoot = null,
  now = () => Date.now(),
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
  setTimeoutFn = setTimeout,
  clearTimeoutFn = clearTimeout,
  watchFn = fs.watch,
  isPidAlive = defaultIsPidAlive,
  processStarts = systemStarts,
  onAlert = () => {},
} = {}) {
  if (!goalLock || typeof goalLock.listJobs !== 'function') {
    throw new Error('createGoalLockSweep requires a goalLock instance.');
  }
  const resolvedRoot = dataDir
    ? path.join(path.resolve(dataDir), 'goallock')
    : goalLock.dataDir;
  const sweepsPath = path.join(resolvedRoot, 'sweeps.jsonl');
  fs.mkdirSync(resolvedRoot, { recursive: true, mode: 0o700 });

  // Per-(jobId|turnId) in-memory sweep tracking for AC diffs, stall count, and alert dedupe.
  const prevProgressUnits = new Map();
  const prevVerdictByTurn = new Map();
  const consecutiveSilentByTurn = new Map();
  const alertedCollisions = new Set();
  const alertedUnadopted = new Set();
  const watchersByJob = new Map();
  const debounceTimers = new Map();
  let intervalHandle = null;
  let sweepSeq = 0;

  function openSweepJobs() {
    return goalLock.listJobs().filter((j) => j && !j.corrupt && !NON_SWEEP_STATES.has(j.state));
  }

  function findCollisionLanes(targetTurnId, primaryLaneDir) {
    if (!targetTurnId) return [];
    const candidateDirs = new Set();
    if (primaryLaneDir) candidateDirs.add(path.resolve(primaryLaneDir));
    for (const j of goalLock.listJobs()) {
      if (j?.activeTurn?.laneDir) candidateDirs.add(path.resolve(j.activeTurn.laneDir));
    }
    const rootsToScan = new Set();
    if (lanesRoot) rootsToScan.add(path.resolve(lanesRoot));
    if (primaryLaneDir) rootsToScan.add(path.dirname(path.resolve(primaryLaneDir)));
    for (const r of rootsToScan) {
      try {
        for (const ent of fs.readdirSync(r, { withFileTypes: true })) {
          if (ent.isDirectory()) candidateDirs.add(path.join(r, ent.name));
        }
      } catch {}
    }

    const matching = [];
    for (const dir of candidateDirs) {
      const pLog = path.join(dir, 'PROGRESS.log');
      const first = readFirstLine(pLog);
      if (first == null) continue;
      const parsed = parseProgressLine1(first);
      if (parsed.turnId === targetTurnId) matching.push(dir);
    }
    return matching.sort();
  }

  async function measurePid(pid, { pidStartMs = null, pidStartTicks = null, notAfterMs = null } = {}) {
    const n = Number(pid);
    if (!Number.isInteger(n) || n <= 0) return 'not measured';
    if (!isPidAlive(n)) return 'measured:dead';
    let startsMap = new Map();
    try {
      startsMap = (await processStarts([n])) ?? new Map();
    } catch {
      return 'measured:alive';
    }
    const osStart = startsMap instanceof Map ? (startsMap.get(n) ?? null) : null;
    const recordedStart = Number.isFinite(pidStartMs)
      ? pidStartMs
      : (pidStartTicks ? filetimeToMs(pidStartTicks) : null);
    const id = identityOf(
      osStart,
      recordedStart != null
        ? { startedAt: recordedStart }
        : { notAfter: Number.isFinite(notAfterMs) && notAfterMs > 0 ? notAfterMs : null },
    );
    if (id === 'mismatch') return 'measured:pid-reused';
    return 'measured:alive';
  }

  function emitAlert(alert) {
    try { onAlert(alert); } catch {}
  }

  /** Executes the fixed 7-step checklist for one open Goal Lock job. */
  async function sweepJob(jobIdOrState, { missed = false } = {}) {
    const job = typeof jobIdOrState === 'string'
      ? goalLock.getJob(jobIdOrState)
      : goalLock.getJob(jobIdOrState?.id);
    if (!job || job.corrupt || NON_SWEEP_STATES.has(job.state)) return null;

    const nowMs = now();
    // Step 1: read turn metadata
    const turn = job.activeTurn ?? {};
    const activeTurnId = turn.turnId ?? null;
    const activeOrigin = turn.origin ?? 'unknown';
    const laneDir = turn.laneDir ?? null;
    const runDir = turn.runDir ?? null;
    const turnKey = `${job.id}|${activeTurnId ?? 'none'}`;

    // Step 2: check PID + start time via procident.mjs
    const runJson = runDir ? readJsonSafe(path.join(runDir, 'run.json')) : null;
    const effectivePid = turn.pid ?? runJson?.processId ?? runJson?.runnerPid ?? null;
    const effectiveStartMs = turn.pidStartMs ?? null;
    const effectiveStartTicks = turn.pidStartTicks ?? runJson?.processStartTicks ?? null;
    const pidAlive = await measurePid(effectivePid, {
      pidStartMs: effectiveStartMs,
      pidStartTicks: effectiveStartTicks,
      notAfterMs: turn.startedAt ?? job.updatedAt,
    });

    // Step 3: read PROGRESS.log line 1 + last line + mtime age + HANDOFF/QUESTIONS/DONE/BLOCKED
    const progressPath = laneDir ? path.join(laneDir, 'PROGRESS.log') : null;
    const progressTail = progressPath ? readTailText(progressPath, 64 * 1024) : null;
    const firstLine = progressPath ? readFirstLine(progressPath) : null;
    const parsedLine1 = parseProgressLine1(firstLine ?? '');
    const progressLines = progressTail?.text
      ? progressTail.text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
      : [];
    const lastProgressLine = progressLines.length ? progressLines[progressLines.length - 1] : '';
    const progressAgeSec = progressTail
      ? Math.max(0, Math.floor((nowMs - progressTail.mtimeMs) / 1000))
      : null;

    const handoffExists = !!(laneDir && fs.existsSync(path.join(laneDir, 'HANDOFF.md')));
    const doneTxtExists = !!(runDir && fs.existsSync(path.join(runDir, 'DONE.txt')));
    const progressEnded = /^DONE\b/.test(lastProgressLine);
    const runCompleted = /^(?:completed|finished|done)$/i.test(String(runJson?.status ?? ''));
    const hasTerminalArtifact = handoffExists || doneTxtExists || progressEnded || runCompleted;

    // Step 4: diff acMovedSinceLastSweep
    const units = countProgressUnits(laneDir, progressTail?.text ?? '');
    const prevUnits = prevProgressUnits.get(turnKey);
    const acMovedSinceLastSweep = prevUnits == null
      ? units.total
      : Math.max(0, units.total - prevUnits.total);
    prevProgressUnits.set(turnKey, units);

    // Step 5: classify quota evidence
    const quotaLines = [...progressLines.slice(-16)];
    if (runDir) {
      const errTail = readTailText(path.join(runDir, 'stderr.log'), 16 * 1024);
      const outTail = readTailText(path.join(runDir, 'stdout.log'), 16 * 1024);
      if (errTail?.text) quotaLines.push(...errTail.text.split(/\r?\n/).slice(-12));
      if (outTail?.text) quotaLines.push(...outTail.text.split(/\r?\n/).slice(-12));
    }
    const quotaHit = classifyQuotaEvidence(quotaLines);
    const quotaEvidence = quotaHit ? `${quotaHit.subtype}:${quotaHit.line}` : null;

    // Step 6: R-ID adoption / collision & closed verdict derivation
    let collisionDetected = false;
    if (activeTurnId) {
      const collisionLanes = findCollisionLanes(activeTurnId, laneDir);
      if (collisionLanes.length >= 2) {
        collisionDetected = true;
        const colKey = `${turnKey}|${collisionLanes.join(',')}`;
        if (!alertedCollisions.has(colKey)) {
          alertedCollisions.add(colKey);
          goalLock.recordEvent(job.id, {
            type: 'turn.collision',
            actor: 'goallock-sweep',
            data: { turnId: activeTurnId, lanes: collisionLanes },
          });
          emitAlert({
            kind: 'collision',
            jobId: job.id,
            turnId: activeTurnId,
            lanes: collisionLanes,
            at: nowMs,
          });
        }
      }
    }

    let unadopted = false;
    if (!collisionDetected && activeTurnId && laneDir) {
      const idMatches = parsedLine1.jobId === job.id && parsedLine1.turnId === activeTurnId;
      if (idMatches) {
        if (!turn.adopted) {
          if (job.state === 'dispatched_cli' || job.state === 'dispatched_manual') {
            goalLock.transition(job.id, 'running_turn', {
              type: 'turn.adopted',
              actor: 'goallock-sweep',
              data: { turnId: activeTurnId, laneDir, nativeSessionId: parsedLine1.native ?? 'not-visible' },
            });
          } else {
            goalLock.recordEvent(job.id, {
              type: 'turn.adopted',
              actor: 'goallock-sweep',
              data: { turnId: activeTurnId, laneDir, nativeSessionId: parsedLine1.native ?? 'not-visible' },
            });
          }
        }
      } else if (!turn.adopted) {
        const startedAt = Number.isFinite(turn.startedAt) ? turn.startedAt : job.updatedAt;
        const elapsed = nowMs - startedAt;
        if (elapsed > ADOPTION_GRACE_MS) {
          unadopted = true;
          if (!alertedUnadopted.has(turnKey)) {
            alertedUnadopted.add(turnKey);
            goalLock.recordEvent(job.id, {
              type: 'turn.unadopted',
              actor: 'goallock-sweep',
              data: {
                turnId: activeTurnId,
                reason: firstLine == null ? 'missing_progress_log' : 'missing_or_wrong_rid',
                elapsedMs: elapsed,
              },
            });
          }
        }
      }
    }

    let verdict = 'not measured';
    if (unadopted) {
      verdict = 'unadopted';
    } else if (hasTerminalArtifact) {
      verdict = 'ended';
      consecutiveSilentByTurn.set(turnKey, 0);
    } else if (pidAlive === 'measured:dead' || pidAlive === 'measured:pid-reused') {
      verdict = 'crashed';
      consecutiveSilentByTurn.set(turnKey, 0);
    } else if (pidAlive === 'measured:alive') {
      const isSilentZeroAc = acMovedSinceLastSweep === 0
        && (progressAgeSec === null || progressAgeSec >= SWEEP_INTERVAL_MS / 1000);
      if (isSilentZeroAc) {
        const nextCount = (consecutiveSilentByTurn.get(turnKey) ?? 0) + 1;
        consecutiveSilentByTurn.set(turnKey, nextCount);
        verdict = nextCount >= STALL_CONSECUTIVE_SWEEPS ? 'stalled' : 'alive';
      } else {
        consecutiveSilentByTurn.set(turnKey, 0);
        verdict = 'alive';
      }
    } else if (parsedLine1.jobId === job.id && parsedLine1.turnId === activeTurnId && progressAgeSec !== null && progressAgeSec < SWEEP_INTERVAL_MS / 1000) {
      verdict = 'alive';
    } else {
      verdict = 'not measured';
    }

    // Step 7: append exact 12-key row to sweeps.jsonl, record sweep.recorded, alert ONLY on verdict change
    const sweepId = `sw-${nowMs}-${++sweepSeq}-${crypto.randomBytes(2).toString('hex')}`;
    const row = {
      sweepId,
      at: nowMs,
      jobId: job.id,
      turnId: activeTurnId,
      origin: activeOrigin,
      pidAlive,
      lastProgressLine,
      progressAgeSec,
      acMovedSinceLastSweep,
      quotaEvidence,
      verdict,
      missed: !!missed,
    };

    appendLineFsync(sweepsPath, JSON.stringify(row));
    goalLock.recordEvent(job.id, {
      type: 'sweep.recorded',
      actor: 'goallock-sweep',
      data: { row },
    });

    const prevVerdict = prevVerdictByTurn.get(turnKey);
    prevVerdictByTurn.set(turnKey, verdict);
    const shouldAlert = prevVerdict === undefined
      ? ACTIONABLE_INITIAL_VERDICTS.has(verdict)
      : verdict !== prevVerdict;
    if (shouldAlert) {
      emitAlert({
        kind: verdict,
        jobId: job.id,
        turnId: activeTurnId,
        previousVerdict: prevVerdict ?? null,
        verdict,
        row,
        at: nowMs,
      });
    }

    return row;
  }

  async function sweepAll({ missed = false } = {}) {
    const rows = [];
    for (const job of openSweepJobs()) {
      const row = await sweepJob(job.id, { missed });
      if (row) rows.push(row);
    }
    return rows;
  }

  function scheduleDebouncedSweep(jobId) {
    const prev = debounceTimers.get(jobId);
    if (prev != null) clearTimeoutFn(prev);
    const handle = setTimeoutFn(() => {
      debounceTimers.delete(jobId);
      void sweepJob(jobId, { missed: false });
    }, WATCH_DEBOUNCE_MS);
    debounceTimers.set(jobId, handle);
  }

  function watchLane(jobId, { laneDir = null, runDir = null } = {}) {
    unwatchLane(jobId);
    const handles = [];
    const attach = (dir, allowedFiles) => {
      if (!dir) return;
      try {
        const w = watchFn(dir, (_eventType, filename) => {
          const base = filename ? path.basename(String(filename)).toLowerCase() : '';
          if (base && !allowedFiles.has(base)) return;
          scheduleDebouncedSweep(jobId);
        });
        w?.unref?.();
        handles.push(w);
      } catch {}
    };
    attach(laneDir, WATCHED_LANE_FILES);
    attach(runDir, WATCHED_RUN_FILES);
    watchersByJob.set(jobId, handles);
  }

  function unwatchLane(jobId) {
    const handles = watchersByJob.get(jobId);
    if (handles) {
      for (const h of handles) { try { h.close?.(); } catch {} }
      watchersByJob.delete(jobId);
    }
    const timer = debounceTimers.get(jobId);
    if (timer != null) {
      clearTimeoutFn(timer);
      debounceTimers.delete(jobId);
    }
  }

  /** Returns the owning open Goal Lock job for a lane descriptor, or null if unowned. */
  function findJobForLane(laneOrEvent) {
    if (!laneOrEvent || typeof laneOrEvent !== 'object') return null;
    const open = openSweepJobs();
    if (laneOrEvent.jobId) {
      const hit = open.find((j) => j.id === laneOrEvent.jobId);
      if (hit) return hit;
    }
    const targetDir = normPath(laneOrEvent.laneDir ?? laneOrEvent.where?.dir ?? laneOrEvent.dir ?? '');
    const targetRunDir = normPath(laneOrEvent.runDir ?? '');
    const targetTurn = laneOrEvent.turnId ?? null;
    for (const j of open) {
      const t = j.activeTurn;
      if (!t) continue;
      if (targetTurn && t.turnId === targetTurn) return j;
      if (targetDir && t.laneDir && normPath(t.laneDir) === targetDir) return j;
      if (targetRunDir && t.runDir && normPath(t.runDir) === targetRunDir) return j;
    }
    return null;
  }

  function ownsLane(laneOrEvent) {
    return findJobForLane(laneOrEvent) !== null;
  }

  /** Entry point called by lanes.reconcile(), process exit hooks, and ship_brief (T6). */
  function onLaneEvent(event) {
    const owner = findJobForLane(event);
    if (!owner) return { handled: false, jobId: null };
    if (event?.immediate === true) {
      return { handled: true, jobId: owner.id, promise: sweepJob(owner.id, { missed: false }) };
    }
    scheduleDebouncedSweep(owner.id);
    return { handled: true, jobId: owner.id };
  }

  /** Boot / wake start: catches up missed sweeps first, then arms the unconditional 15m timer. */
  async function start() {
    const nowMs = now();
    const lastSweepAt = readLastSweepAt(sweepsPath);
    let missedCount = 0;
    let catchUpRows = [];

    if (lastSweepAt > 0 && nowMs - lastSweepAt >= SWEEP_INTERVAL_MS) {
      missedCount = Math.floor((nowMs - lastSweepAt) / SWEEP_INTERVAL_MS);
      for (const job of openSweepJobs()) {
        goalLock.recordEvent(job.id, {
          type: 'sweep.missed',
          actor: 'goallock-sweep',
          data: { missedCount, fromAt: lastSweepAt, toAt: nowMs },
        });
      }
      catchUpRows = await sweepAll({ missed: true });
    }

    if (intervalHandle == null) {
      intervalHandle = setIntervalFn(() => {
        void sweepAll({ missed: false });
      }, SWEEP_INTERVAL_MS);
      intervalHandle?.unref?.();
    }

    return { missedCount, catchUpRows };
  }

  function stop() {
    if (intervalHandle != null) {
      clearIntervalFn(intervalHandle);
      intervalHandle = null;
    }
    for (const jobId of [...watchersByJob.keys()]) unwatchLane(jobId);
    for (const [jobId, timer] of [...debounceTimers.entries()]) {
      clearTimeoutFn(timer);
      debounceTimers.delete(jobId);
    }
  }

  return {
    sweepsPath,
    sweepJob,
    sweepAll,
    watchLane,
    unwatchLane,
    ownsLane,
    findJobForLane,
    onLaneEvent,
    start,
    stop,
  };
}
