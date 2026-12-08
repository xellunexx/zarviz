// Goal Lock core (T1): append-only per-job NDJSON journal, SHA-256 verified derived cache,
// closed 16-state machine, R-ID minting, frozen R-ORACLE, and trusted single-use in-memory
// card guard (R-CLOSE). Zero TTL, zero expiry, zero off-switch, zero default dataDir.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { writeFileAtomic } from './agentops.mjs';

export const JOURNAL_VERSION = 1;
export const MAX_EVENT_BYTES = 16 * 1024;
// What the derived state (state.json) holds: raise it whenever initialJobState/applyJournalEvent derive something new,
// so a cache written by older code is replayed from the journal once instead of being trusted without the new fields.
// 2: goal.proposed / goal.proposalDeclined.
export const STATE_DERIVATION = 3;

export const STATES = Object.freeze([
  'grilling',
  'oracle_locked',
  'waking_jarvis',
  'dispatched_cli',
  'dispatched_manual',
  'running_turn',
  'turn_ended',
  'post_turn_eval',
  'review_pending',
  'review_running',
  'accept_running',
  'awaiting_closeout_card',
  'paused',
  'waiting_operator_notice',
  'closed',
  'abandoned',
]);

const STATE_SET = new Set(STATES);

export const TERMINAL_STATES = Object.freeze(['closed', 'abandoned']);
const TERMINAL_SET = new Set(TERMINAL_STATES);

export const CARD_ONLY_STATES = Object.freeze([
  'oracle_locked',
  'closed',
  'abandoned',
  'paused',
]);
const CARD_ONLY_SET = new Set(CARD_ONLY_STATES);

export const CARD_KINDS = Object.freeze([
  'goal_lock',
  'goal_change',
  'closeout',
  'pause',
  'resume',
  'abandon',
]);
const CARD_KIND_SET = new Set(CARD_KINDS);

// Additive T4 observation events (never mutate card-only or FSM state via recordEvent).
export const SWEEP_OBSERVATION_EVENTS = Object.freeze([
  'sweep.recorded',
  'sweep.missed',
  'turn.adopted',
  'turn.unadopted',
  'turn.collision',
]);
const SWEEP_OBSERVATION_SET = new Set(SWEEP_OBSERVATION_EVENTS);

// Non-card transitions held as data (v2 State machine). Card-only states (oracle_locked,
// closed, abandoned, paused) and oracle.changed are never reachable through transition().
export const TRANSITIONS = Object.freeze({
  grilling: Object.freeze(['waiting_operator_notice']),
  oracle_locked: Object.freeze(['waking_jarvis', 'dispatched_manual', 'waiting_operator_notice']),
  waking_jarvis: Object.freeze(['dispatched_cli', 'review_running', 'waiting_operator_notice']),
  dispatched_cli: Object.freeze(['running_turn', 'turn_ended', 'waiting_operator_notice']),
  dispatched_manual: Object.freeze(['running_turn', 'turn_ended', 'waiting_operator_notice']),
  running_turn: Object.freeze(['turn_ended', 'waiting_operator_notice']),
  turn_ended: Object.freeze(['post_turn_eval', 'waiting_operator_notice']),
  post_turn_eval: Object.freeze(['review_pending', 'waking_jarvis', 'dispatched_manual', 'waiting_operator_notice']),
  review_pending: Object.freeze(['waking_jarvis', 'waiting_operator_notice']),
  review_running: Object.freeze(['waking_jarvis', 'accept_running', 'waiting_operator_notice']),
  accept_running: Object.freeze(['awaiting_closeout_card', 'waking_jarvis', 'waiting_operator_notice']),
  awaiting_closeout_card: Object.freeze(['waiting_operator_notice']),
  paused: Object.freeze([]),
  waiting_operator_notice: Object.freeze([
    'grilling',
    'oracle_locked',
    'waking_jarvis',
    'dispatched_cli',
    'dispatched_manual',
    'running_turn',
    'turn_ended',
    'post_turn_eval',
    'review_pending',
    'review_running',
    'accept_running',
    'awaiting_closeout_card',
  ]),
  closed: Object.freeze([]),
  abandoned: Object.freeze([]),
});

const ORACLE_FIELDS = ['goalSentence', 'command', 'expected', 'cwd', 'targetType'];
export const ORACLE_MAX_BYTES = 7000;

export function canonicalJson(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(',')}]`;
  const keys = Object.keys(value).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(',')}}`;
}

function normalizeOracle(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('Oracle must be an object with goalSentence, command, expected, cwd, targetType.');
  }
  const out = {};
  for (const field of ORACLE_FIELDS) {
    const val = String(raw[field] ?? '').trim();
    if (!val) throw new Error(`Oracle field "${field}" is required and cannot be empty.`);
    out[field] = val;
  }
  if (!['git', 'non-git'].includes(out.targetType)) {
    throw new Error(`Oracle targetType must be "git" or "non-git", got "${out.targetType}".`);
  }
  // Small enough that the goal fits its journal events (job.created keeps it as the proposal, oracle.locked as the
  // locked goal) under MAX_EVENT_BYTES, whatever the script.
  const bytes = Buffer.byteLength(canonicalJson(out), 'utf8');
  if (bytes > ORACLE_MAX_BYTES) {
    throw new Error(`The goal and its proof are too long (${bytes} bytes; at most ${ORACLE_MAX_BYTES}). Shorten the goal sentence or the proof command.`);
  }
  return out;
}
// A proposal read back from a journal: kept only if it could be locked as it is.
function lockableOracle(raw) {
  try { return raw ? normalizeOracle(raw) : null; } catch { return null; }
}

export function oracleHash(oracle) {
  const norm = normalizeOracle(oracle);
  return crypto.createHash('sha256').update(canonicalJson(norm), 'utf8').digest('hex');
}

function formatLocalStamp(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
}

function cleanSlug(slug) {
  const cleaned = String(slug ?? '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (!cleaned) throw new Error('Job slug must contain at least one alphanumeric character.');
  return cleaned;
}

export function mintJobId(slug, nowOrOpts = Date.now(), existingArg = null) {
  let ts = Date.now();
  let existing = existingArg;
  if (typeof nowOrOpts === 'object' && nowOrOpts !== null) {
    ts = Number.isFinite(nowOrOpts.now) ? nowOrOpts.now : Date.now();
    existing = nowOrOpts.existingIds ?? existingArg;
  } else if (Number.isFinite(nowOrOpts)) {
    ts = nowOrOpts;
  }
  const base = `PJ-${formatLocalStamp(ts)}-${cleanSlug(slug)}`;
  const hasId = (id) => {
    if (!existing) return false;
    if (existing instanceof Set) return existing.has(id);
    if (Array.isArray(existing)) return existing.includes(id);
    if (typeof existing === 'function') return !!existing(id);
    return false;
  };
  if (!hasId(base)) return base;
  for (let i = 0; i < 128; i++) {
    const candidate = `${base}-${crypto.randomBytes(2).toString('hex')}`;
    if (!hasId(candidate)) return candidate;
  }
  throw new Error(`Could not mint unique job id for slug "${slug}".`);
}

export function turnId(jobId, n) {
  const jid = String(jobId ?? '').trim();
  if (!jid) throw new Error('turnId requires a non-empty jobId.');
  if (!Number.isInteger(n) || n < 1) throw new Error('turnId requires an integer turn >= 1.');
  return `${jid}.t${n}`;
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function appendLineFsync(filePath, line) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const payload = `${line}\n`;
  const bytes = Buffer.byteLength(payload, 'utf8');
  if (bytes > MAX_EVENT_BYTES) {
    throw new Error(`Goal Lock event exceeds ${MAX_EVENT_BYTES} bytes (${bytes} bytes).`);
  }
  const fd = fs.openSync(filePath, 'a', 0o600);
  try {
    fs.writeSync(fd, payload, null, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return bytes;
}

function cloneState(s) {
  return s ? JSON.parse(JSON.stringify(s)) : null;
}

function initialJobState(ev) {
  const d = ev.data ?? {};
  return {
    id: ev.jobId,
    slug: String(d.slug ?? ''),
    createdAt: ev.at,
    updatedAt: ev.at,
    lastSeq: ev.seq,
    state: 'grilling',
    pausedFrom: null,
    projectRoot: String(d.projectRoot ?? ''),
    repoBranch: String(d.repoBranch ?? ''),
    baseSha: String(d.baseSha ?? ''),
    skillsRequired: Array.isArray(d.skillsRequired) ? d.skillsRequired.slice() : [],
    unattended: d.unattended !== false,
    goal: {
      sentence: null,
      oracle: null,
      lockedAt: null,
      lockedCardId: null,
      history: [],
      // The goal Jarvis proposed on the goal-lock card, kept so the card can be raised again after a restart (card
      // nonces are memory-only); proposalDeclined once Xel said no to it, so it is never raised again.
      proposed: lockableOracle(d.proposedOracle),
      proposalDeclined: false,
    },
    acceptance: {
      lastRunAt: null,
      passedForOracleSha: null,
      lastExitCode: null,
      matchedExpected: false,
    },
    closeout: {
      state: null,
      at: null,
      cardId: null,
      operatorTrusted: false,
    },
    activeTurn: null,
    lastTurn: null,
    latestSweep: null,
    lastMissedSweep: null,
    latestUnadopted: null,
    autoDispatchHalted: false,
    autoDispatchHaltReason: null,
    collision: null,
    quarantinedCount: 0,
    corrupt: false,
    corruptStatus: null,
    corruptLine: null,
    corruptReason: null,
  };
}

function applyJournalEvent(state, ev) {
  if (ev.type === 'job.created') return initialJobState(ev);
  if (!state) throw new Error(`First journal event must be job.created, got ${ev.type}.`);
  const d = ev.data ?? {};
  state.lastSeq = ev.seq;
  state.updatedAt = ev.at;

  if (ev.type === 'journal.quarantined') {
    state.quarantinedCount = (state.quarantinedCount ?? 0) + (Number(d.quarantinedLines) || 1);
    return state;
  }
  if (ev.type === 'oracle.locked') {
    state.goal.sentence = d.oracle.goalSentence;
    state.goal.oracle = { ...d.oracle, sha256: d.sha256 };
    state.goal.lockedAt = ev.at;
    state.goal.lockedCardId = d.cardId ?? null;
    state.state = 'oracle_locked';
    return state;
  }
  if (ev.type === 'oracle.changed') {
    if (state.goal.oracle) {
      state.goal.history.push({ ...state.goal.oracle, replacedAt: ev.at, cardId: d.cardId ?? null });
    }
    state.goal.sentence = d.oracle.goalSentence;
    state.goal.oracle = { ...d.oracle, sha256: d.sha256 };
    state.acceptance.passedForOracleSha = null;
    state.acceptance.matchedExpected = false;
    if (d.toState && STATE_SET.has(d.toState)) state.state = d.toState;
    return state;
  }
  if (ev.type === 'card.declined') {
    if (d.kind === 'goal_lock' && state.goal) state.goal.proposalDeclined = true;
    return state;
  }
  if (ev.type === 'job.paused') {
    state.pausedFrom = d.fromState ?? state.state;
    state.state = 'paused';
    return state;
  }
  if (ev.type === 'job.resumed') {
    state.state = d.toState ?? state.pausedFrom ?? 'oracle_locked';
    state.pausedFrom = null;
    return state;
  }
  if (ev.type === 'job.closed') {
    state.state = 'closed';
    state.closeout = { state: 'closed', at: ev.at, cardId: d.cardId ?? null, operatorTrusted: true };
    return state;
  }
  if (ev.type === 'job.abandoned') {
    state.state = 'abandoned';
    state.closeout = { state: 'abandoned', at: ev.at, cardId: d.cardId ?? null, operatorTrusted: true };
    return state;
  }
  if (ev.type === 'accept.passed') {
    state.acceptance.lastRunAt = ev.at;
    state.acceptance.passedForOracleSha = d.oracleSha ?? state.goal.oracle?.sha256 ?? null;
    state.acceptance.lastExitCode = d.exitCode ?? 0;
    state.acceptance.matchedExpected = d.matchedExpected !== false;
    if (d.toState && STATE_SET.has(d.toState)) state.state = d.toState;
    return state;
  }
  if (ev.type === 'accept.failed') {
    state.acceptance.lastRunAt = ev.at;
    state.acceptance.passedForOracleSha = null;
    state.acceptance.lastExitCode = d.exitCode ?? 1;
    state.acceptance.matchedExpected = false;
    if (d.toState && STATE_SET.has(d.toState)) state.state = d.toState;
    return state;
  }
  if (ev.type === 'turn.dispatched') {
    state.activeTurn = {
      turnId: d.turnId ?? null,
      origin: d.origin ?? null,
      laneDir: d.laneDir ?? null,
      runDir: d.runDir ?? null,
      pid: Number.isInteger(Number(d.pid)) && Number(d.pid) > 0 ? Number(d.pid) : null,
      pidStartMs: Number.isFinite(d.pidStartMs) ? d.pidStartMs : null,
      pidStartTicks: d.pidStartTicks ?? null,
      startedAt: Number.isFinite(d.dispatchedAt) ? d.dispatchedAt : ev.at,
      adopted: false,
      adoptedAt: null,
      nativeSessionId: null,
      unadopted: false,
    };
    if (d.toState && STATE_SET.has(d.toState)) state.state = d.toState;
    return state;
  }
  if (ev.type === 'turn.adopted') {
    state.activeTurn = {
      ...(state.activeTurn ?? {}),
      turnId: d.turnId ?? state.activeTurn?.turnId ?? null,
      laneDir: d.laneDir ?? state.activeTurn?.laneDir ?? null,
      adopted: true,
      adoptedAt: ev.at,
      nativeSessionId: d.nativeSessionId ?? d.native ?? state.activeTurn?.nativeSessionId ?? null,
      unadopted: false,
    };
    if (d.toState && STATE_SET.has(d.toState)) state.state = d.toState;
    return state;
  }
  if (ev.type === 'turn.unadopted') {
    if (state.activeTurn) state.activeTurn.unadopted = true;
    state.latestUnadopted = { turnId: d.turnId ?? state.activeTurn?.turnId ?? null, reason: d.reason ?? 'unadopted', at: ev.at };
    return state;
  }
  // The lane's turn ended (its HANDOFF, DONE or a dead process): kept as lastTurn, and no lane works on the job now.
  if (ev.type === 'turn.ended') {
    const t = state.activeTurn ?? {};
    state.lastTurn = { turnId: d.turnId ?? t.turnId ?? null, origin: t.origin ?? null, laneDir: d.laneDir ?? t.laneDir ?? null, outcome: typeof d.outcome === 'string' ? d.outcome : 'ended', lastProgressLine: typeof d.lastProgressLine === 'string' ? d.lastProgressLine.slice(0, 300) : null, startedAt: t.startedAt ?? null, endedAt: ev.at };
    state.activeTurn = null;
    if (d.toState && STATE_SET.has(d.toState)) state.state = d.toState;
    return state;
  }
  if (ev.type === 'turn.collision') {
    state.autoDispatchHalted = true;
    state.autoDispatchHaltReason = 'turn.collision';
    state.collision = {
      turnId: d.turnId ?? state.activeTurn?.turnId ?? null,
      lanes: Array.isArray(d.lanes) ? d.lanes.slice() : [],
      at: ev.at,
    };
    return state;
  }
  if (ev.type === 'sweep.recorded') {
    state.latestSweep = d.row && typeof d.row === 'object' ? { ...d.row } : null;
    return state;
  }
  if (ev.type === 'sweep.missed') {
    state.lastMissedSweep = {
      missedCount: Number(d.missedCount) || 0,
      fromAt: d.fromAt ?? null,
      toAt: d.toAt ?? ev.at,
      at: ev.at,
    };
    return state;
  }
  if (d.toState && STATE_SET.has(d.toState)) {
    state.state = d.toState;
  }
  return state;
}

function isValidEventEnvelope(ev, expectedJobId, expectedSeq) {
  if (!ev || typeof ev !== 'object' || Array.isArray(ev)) return false;
  if (ev.v !== JOURNAL_VERSION) return false;
  if (ev.seq !== expectedSeq) return false;
  if (!Number.isFinite(ev.at)) return false;
  if (ev.jobId !== expectedJobId) return false;
  if (typeof ev.type !== 'string' || !ev.type.trim()) return false;
  if (typeof ev.actor !== 'string' || !ev.actor.trim()) return false;
  if (!ev.data || typeof ev.data !== 'object' || Array.isArray(ev.data)) return false;
  return true;
}

function timingSafeEqualHex(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length || bufA.length === 0) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function createGoalLock({ dataDir, now = () => Date.now() } = {}) {
  if (typeof dataDir !== 'string' || !dataDir.trim()) {
    throw new Error('createGoalLock requires a non-empty dataDir argument.');
  }
  const rootDir = path.join(path.resolve(dataDir), 'goallock');
  const jobsDir = path.join(rootDir, 'jobs');
  const indexPath = path.join(rootDir, 'index.json');
  fs.mkdirSync(jobsDir, { recursive: true, mode: 0o700 });

  const jobs = new Map();
  // In-memory only: card nonces are NEVER written to any file and never expire by TTL.
  const pendingCards = new Map();

  const journalPathOf = (jobId) => path.join(jobsDir, `${jobId}.events.jsonl`);
  const statePathOf = (jobId) => path.join(jobsDir, `${jobId}.state.json`);
  const quarantinePathOf = (jobId) => path.join(jobsDir, `${jobId}.quarantine.jsonl`);

  function writeStateCache(jobId, state) {
    const jPath = journalPathOf(jobId);
    const buf = fs.existsSync(jPath) ? fs.readFileSync(jPath) : Buffer.alloc(0);
    const cache = {
      v: JOURNAL_VERSION,
      derive: STATE_DERIVATION,
      jobId,
      journalBytes: buf.length,
      journalSha256: sha256Buffer(buf),
      state,
    };
    writeFileAtomic(statePathOf(jobId), `${JSON.stringify(cache, null, 2)}\n`);
  }

  function writeIndex() {
    const entries = [...jobs.values()].map((j) => ({
      id: j.id,
      state: j.state,
      corrupt: !!j.corrupt,
      updatedAt: j.updatedAt,
    }));
    writeFileAtomic(indexPath, `${JSON.stringify({ v: JOURNAL_VERSION, jobs: entries }, null, 2)}\n`);
  }

  function appendEvent(jobId, { type, actor = 'jarvis', data = {} }) {
    const existing = jobs.get(jobId);
    const seq = existing ? existing.lastSeq + 1 : 1;
    const ev = {
      v: JOURNAL_VERSION,
      seq,
      at: now(),
      jobId,
      type,
      actor,
      data,
    };
    const serialized = JSON.stringify(ev);
    appendLineFsync(journalPathOf(jobId), serialized);
    const nextState = applyJournalEvent(existing ?? null, ev);
    jobs.set(jobId, nextState);
    writeStateCache(jobId, nextState);
    writeIndex();
    return nextState;
  }

  function loadJobFromDisk(jobId) {
    const jPath = journalPathOf(jobId);
    if (!fs.existsSync(jPath)) return null;
    const rawBuf = fs.readFileSync(jPath);
    const actualBytes = rawBuf.length;
    const actualSha = sha256Buffer(rawBuf);

    // Fast path: trust state.json ONLY when both journalBytes and journalSha256 match, written by this derivation.
    const sPath = statePathOf(jobId);
    if (fs.existsSync(sPath)) {
      try {
        const cached = JSON.parse(fs.readFileSync(sPath, 'utf8'));
        if (
          cached?.v === JOURNAL_VERSION
          && cached.derive === STATE_DERIVATION
          && cached.jobId === jobId
          && cached.journalBytes === actualBytes
          && cached.journalSha256 === actualSha
          && cached.state
          && typeof cached.state === 'object'
        ) {
          // A cached proposal passes the same check as a replayed one: kept only if it could be locked.
          const state = cached.state.goal ? { ...cached.state, goal: { ...cached.state.goal, proposed: lockableOracle(cached.state.goal.proposed) } } : cached.state;
          jobs.set(jobId, state);
          return state;
        }
      } catch {
        // Corrupt state.json falls through to full journal replay.
      }
    }

    const rawText = rawBuf.toString('utf8');
    const rawLines = rawText.split(/\r?\n/);
    // Drop trailing empty string created by final newline.
    while (rawLines.length > 0 && rawLines[rawLines.length - 1] === '') rawLines.pop();

    let state = null;
    const validRawLines = [];
    let expectedSeq = 1;
    let quarantinedRaw = null;

    for (let i = 0; i < rawLines.length; i++) {
      const rawLine = rawLines[i];
      const isLast = i === rawLines.length - 1;
      let parsed = null;
      let valid = false;
      try {
        parsed = JSON.parse(rawLine);
        valid = isValidEventEnvelope(parsed, jobId, expectedSeq);
      } catch {
        valid = false;
      }

      if (!valid) {
        if (isLast && validRawLines.length > 0) {
          quarantinedRaw = rawLine;
          break;
        }
        // Bad line in the middle (or corrupt first line): mark job read-only journal.corrupt.
        const corruptState = state ?? {
          id: jobId,
          slug: '',
          createdAt: 0,
          updatedAt: 0,
          lastSeq: expectedSeq - 1,
          state: 'grilling',
          pausedFrom: null,
          projectRoot: '',
          repoBranch: '',
          baseSha: '',
          skillsRequired: [],
          unattended: true,
          goal: { sentence: null, oracle: null, lockedAt: null, lockedCardId: null, history: [] },
          acceptance: { lastRunAt: null, passedForOracleSha: null, lastExitCode: null, matchedExpected: false },
          closeout: { state: null, at: null, cardId: null, operatorTrusted: false },
          quarantinedCount: 0,
        };
        corruptState.corrupt = true;
        corruptState.corruptStatus = 'journal.corrupt';
        corruptState.corruptLine = i + 1;
        corruptState.corruptReason = `Invalid or out-of-sequence journal event at line ${i + 1}.`;
        jobs.set(jobId, corruptState);
        return corruptState;
      }

      state = applyJournalEvent(state, parsed);
      validRawLines.push(rawLine);
      expectedSeq++;
    }

    if (!state) return null;
    jobs.set(jobId, state);

    if (quarantinedRaw !== null) {
      appendLineFsync(quarantinePathOf(jobId), quarantinedRaw);
      const cleanPrefix = `${validRawLines.join('\n')}\n`;
      writeFileAtomic(jPath, cleanPrefix);
      state = appendEvent(jobId, {
        type: 'journal.quarantined',
        actor: 'jarvis',
        data: { quarantinedLines: 1, rawBytes: Buffer.byteLength(quarantinedRaw, 'utf8') },
      });
    } else {
      writeStateCache(jobId, state);
    }

    return state;
  }

  // Boot rebuild from every journal file on disk.
  for (const name of fs.readdirSync(jobsDir)) {
    if (!name.endsWith('.events.jsonl')) continue;
    const jobId = name.slice(0, -'.events.jsonl'.length);
    loadJobFromDisk(jobId);
  }
  writeIndex();

  function requireLiveJob(jobId) {
    const job = jobs.get(String(jobId ?? ''));
    if (!job) throw new Error(`No Goal Lock job found with id "${jobId}".`);
    if (job.corrupt) {
      throw new Error(`Goal Lock job "${job.id}" is read-only (${job.corruptStatus} at line ${job.corruptLine}).`);
    }
    return job;
  }

  function createJob({
    slug,
    projectRoot = '',
    repoBranch = '',
    baseSha = '',
    skillsRequired = [],
    unattended = true,
    actor = 'jarvis',
    proposedOracle = null,
  } = {}) {
    const existingIds = new Set(jobs.keys());
    const id = mintJobId(slug, { now: now(), existingIds });
    // The proposed goal goes into the journal (never a nonce): checked here, so a bad one fails before any card.
    const proposal = proposedOracle == null ? null : normalizeOracle(proposedOracle);
    const state = appendEvent(id, {
      type: 'job.created',
      actor,
      data: {
        slug: cleanSlug(slug),
        projectRoot: String(projectRoot ?? ''),
        repoBranch: String(repoBranch ?? ''),
        baseSha: String(baseSha ?? ''),
        skillsRequired: Array.isArray(skillsRequired) ? skillsRequired.map(String) : [],
        unattended: unattended !== false,
        ...(proposal ? { proposedOracle: proposal } : {}),
      },
    });
    return cloneState(state);
  }

  function transition(jobId, toState, { type = null, actor = 'jarvis', data = {} } = {}) {
    const job = requireLiveJob(jobId);
    if (!STATE_SET.has(toState)) {
      throw new Error(`Unknown Goal Lock state "${toState}".`);
    }
    if (CARD_ONLY_SET.has(toState)) {
      throw new Error(`State "${toState}" is card-only and cannot be reached via transition().`);
    }
    if (type === 'oracle.changed') {
      throw new Error('oracle.changed is card-only and cannot be applied via transition().');
    }
    const allowed = TRANSITIONS[job.state] ?? [];
    if (!allowed.includes(toState)) {
      throw new Error(`Invalid Goal Lock transition: "${job.state}" -> "${toState}".`);
    }
    const eventType = type || (toState === 'awaiting_closeout_card' ? 'accept.passed' : 'job.transition');
    const next = appendEvent(job.id, {
      type: eventType,
      actor,
      data: { ...data, fromState: job.state, toState },
    });
    return cloneState(next);
  }

  function issueCard(jobId, kind, { payload = {} } = {}) {
    const job = requireLiveJob(jobId);
    if (!CARD_KIND_SET.has(kind)) {
      throw new Error(`Unknown Goal Lock card kind "${kind}".`);
    }
    if (TERMINAL_SET.has(job.state)) {
      throw new Error(`Cannot issue "${kind}" card for terminal job in state "${job.state}".`);
    }
    if (kind === 'goal_lock' && job.state !== 'grilling') {
      throw new Error(`goal_lock card requires state "grilling", got "${job.state}".`);
    }
    if (kind === 'closeout') {
      if (job.state !== 'awaiting_closeout_card') {
        throw new Error(`closeout card requires state "awaiting_closeout_card", got "${job.state}".`);
      }
      if (!job.goal?.oracle?.sha256 || job.acceptance?.passedForOracleSha !== job.goal.oracle.sha256) {
        throw new Error('closeout card requires accept.passed for the current frozen oracle sha.');
      }
    }
    if (kind === 'resume' && job.state !== 'paused' && job.state !== 'waiting_operator_notice') {
      throw new Error(`resume card requires paused or waiting_operator_notice, got "${job.state}".`);
    }
    if (kind === 'pause' && job.state === 'paused') {
      throw new Error('Job is already paused.');
    }

    const cardId = `card_${crypto.randomBytes(8).toString('hex')}`;
    const nonce = crypto.randomBytes(16).toString('hex');
    pendingCards.set(cardId, {
      cardId,
      jobId: job.id,
      kind,
      nonce,
      payload: payload && typeof payload === 'object' ? cloneState(payload) : {},
      issuedAt: now(),
    });
    return { cardId, nonce };
  }

  function hasPendingCard() {
    return pendingCards.size > 0;
  }

  function resolveCard({ cardId, nonce, choice, trusted } = {}) {
    const card = pendingCards.get(String(cardId ?? ''));
    if (!card) {
      throw new Error('Unknown, already used, or expired-on-restart Goal Lock card.');
    }
    if (trusted !== true) {
      throw new Error('Blocked for safety: Goal Lock card resolution requires strict trusted === true.');
    }
    if (!timingSafeEqualHex(nonce, card.nonce)) {
      throw new Error('Blocked for safety: Goal Lock card nonce is missing or invalid.');
    }
    const job = requireLiveJob(card.jobId);

    if (choice === 'deny' || choice === 'cancel') {
      pendingCards.delete(card.cardId);
      const next = appendEvent(job.id, {
        type: 'card.declined',
        actor: 'operator',
        data: { cardId: card.cardId, kind: card.kind },
      });
      return cloneState(next);
    }

    if (choice !== 'confirm') {
      throw new Error(`Unsupported Goal Lock card choice "${choice}".`);
    }

    if (card.kind === 'goal_lock') {
      if (job.state !== 'grilling') {
        throw new Error(`goal_lock card cannot confirm in state "${job.state}".`);
      }
      const oracle = normalizeOracle(card.payload?.oracle);
      const sha256 = oracleHash(oracle);
      pendingCards.delete(card.cardId);
      const next = appendEvent(job.id, {
        type: 'oracle.locked',
        actor: 'operator',
        data: { cardId: card.cardId, oracle, sha256 },
      });
      return cloneState(next);
    }

    if (card.kind === 'goal_change') {
      if (TERMINAL_SET.has(job.state)) {
        throw new Error(`goal_change cannot confirm in terminal state "${job.state}".`);
      }
      const oracle = normalizeOracle(card.payload?.oracle);
      const sha256 = oracleHash(oracle);
      const toState = job.state === 'awaiting_closeout_card' ? 'oracle_locked' : job.state;
      pendingCards.delete(card.cardId);
      const next = appendEvent(job.id, {
        type: 'oracle.changed',
        actor: 'operator',
        data: { cardId: card.cardId, oracle, sha256, toState },
      });
      return cloneState(next);
    }

    if (card.kind === 'closeout') {
      if (!job.goal?.oracle?.sha256 || job.acceptance?.passedForOracleSha !== job.goal.oracle.sha256) {
        throw new Error('Blocked for safety: closeout requires accept.passed matching the current frozen oracle sha.');
      }
      if (job.state !== 'awaiting_closeout_card') {
        throw new Error(`closeout requires state "awaiting_closeout_card", got "${job.state}".`);
      }
      for (const [id, c] of pendingCards) if (c.jobId === job.id) pendingCards.delete(id); // a finished job keeps no card
      const next = appendEvent(job.id, {
        type: 'job.closed',
        actor: 'operator',
        data: { cardId: card.cardId, oracleSha: job.goal.oracle.sha256 },
      });
      return cloneState(next);
    }

    if (card.kind === 'pause') {
      if (TERMINAL_SET.has(job.state)) {
        throw new Error(`Cannot pause terminal job "${job.id}".`);
      }
      pendingCards.delete(card.cardId);
      const next = appendEvent(job.id, {
        type: 'job.paused',
        actor: 'operator',
        data: { cardId: card.cardId, fromState: job.state },
      });
      return cloneState(next);
    }

    if (card.kind === 'resume') {
      const toState = job.pausedFrom ?? 'oracle_locked';
      pendingCards.delete(card.cardId);
      const next = appendEvent(job.id, {
        type: 'job.resumed',
        actor: 'operator',
        data: { cardId: card.cardId, toState },
      });
      return cloneState(next);
    }

    if (card.kind === 'abandon') {
      if (TERMINAL_SET.has(job.state)) {
        throw new Error(`Cannot abandon terminal job "${job.id}".`);
      }
      // A finished job keeps no card: any other card still waiting for it (its goal card, say) goes too, so it can't
      // keep Jarvis's clicks blocked or be decided later.
      for (const [id, c] of pendingCards) if (c.jobId === job.id) pendingCards.delete(id);
      const next = appendEvent(job.id, {
        type: 'job.abandoned',
        actor: 'operator',
        data: { cardId: card.cardId },
      });
      return cloneState(next);
    }

    throw new Error(`Unhandled card kind "${card.kind}".`);
  }

  function recordEvent(jobId, { type, actor = 'jarvis', data = {} } = {}) {
    const job = requireLiveJob(jobId);
    if (!SWEEP_OBSERVATION_SET.has(type)) {
      throw new Error(`recordEvent only allows sweep/R-ID observation events, got "${type}".`);
    }
    if (data && typeof data === 'object' && 'toState' in data) {
      throw new Error('recordEvent cannot supply toState; use transition() or card resolution.');
    }
    const next = appendEvent(job.id, { type, actor, data: data && typeof data === 'object' ? data : {} });
    return cloneState(next);
  }

  return {
    dataDir: rootDir,
    createJob,
    getJob: (jobId) => cloneState(jobs.get(String(jobId ?? '')) ?? null),
    listJobs: () => [...jobs.values()].map(cloneState),
    transition,
    recordEvent,
    issueCard,
    resolveCard,
    hasPendingCard,
  };
}
