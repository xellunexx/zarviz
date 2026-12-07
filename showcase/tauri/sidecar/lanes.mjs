// The lane registry over the ledger (ledger.mjs): every agent, run and session that works somewhere, on record from
// the moment it starts, looked at again by code alone (no model call), and told about exactly once when it ends.
// Until now who was working where lived in three places that did not agree (the agents' own folders, the AgentOps
// runs folder, Claude Code's session files), whether a finish had been told was a flag in memory, and a run that
// finished while Jarvis was closed was never told.
//   - Four read-only sources, no network: Jarvis's own agents (asked in process), the AgentOps runs folder, Claude
//     Code's session files, and whether a recorded process is still there. Nothing is ever typed, pasted or clicked
//     into a session, and nothing is stopped.
//   - Only a title, a state and a coded label for the evidence are written. What a lane was asked, what it printed,
//     ran or made, and the question it is waiting on, are never kept.
//   - A look that finds nothing new is one short "the same" line. A probe that fails writes nothing and ends
//     nothing: what was last seen stays, and ages.
//   - An end is final (ledger.mjs). A continued agent run is a new lane that names the one before it.
//   - A lane that ended on the ledger's watch is queued for telling once: finished, failed, out of quota, or
//     stopped by anything but the operator themselves (a session that disappeared, a process that died, Jarvis
//     closing under an agent, a stop whose cause is not on record). Only the operator's own stop is left out: they
//     were there. What was found already ended when the ledger first looked is adopted as history, never announced.
//   - A process is the one on record when its number and its start time both match (procident.mjs), never by its
//     number alone: a dead process's number is handed to a new one.
//   - Jarvis's own agents are read from the agents manager and, once per launch, from their folders, so an agent
//     older than the manager keeps (30 days) is still on record.
//   - The visible to-do's steps are work items; up to four lanes are wired to a step; an agent's "done" makes its
//     item "verifying", never done.
// Mirrors projects.mjs. Tested in test/ledger-lanes.test.mjs and test/lanes.test.mjs; wired in sidekick.mjs.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { classifyQuotaEvidence, defaultIsPidAlive, inspectExternalRun } from './agentmonitor.mjs';
import { detectStaleBriefs, hashDepFile } from './handoff.mjs';
import { checkCodemapStaleness } from './projectmap.mjs';
import { LANE_ENDS, MAX_ITEM_LANES, freshness, itemMayMove, laneId, newId, newItemId, notifyKey } from './ledger.mjs';
import { filetimeToMs, identityOf, processStarts as systemStarts } from './procident.mjs';
import { readDeadLaneArtifacts, reconcileDeadLanes } from './reconcile.mjs';

// One cycle starts no new look after this long; what was not reached waits for the next one.
export const CYCLE_BUDGET_MS = 30_000;
// A view asked for within this long of the last cycle is answered from it.
const RELOOK_AFTER_MS = 60_000;
const DAY_MS = 24 * 3600_000;
// Which ends are told: every one, except a stop the operator made themselves (they pressed Stop, said no to a start,
// or asked for the stop in their own words): they were there. Any other stop is an end nobody chose to hear about
// yet, and one whose cause is not on record counts as that too (one line too many, rather than an end unheard of).
const ALWAYS_NEWS = ['finished', 'failed', 'quota-limited'];
const NEWS_KIND = { finished: 'done', failed: 'failed', 'quota-limited': 'quota', stopped: 'stopped' };
// Who stopped one of Jarvis's agents, as the agents manager records it where the stop happens (agents.mjs
// stoppedBy), as the coded label that goes on record. Never read from the reason's wording.
const STOPPED_BY = { operator: 'operator-stop', declined: 'operator-declined', assistant: 'assistant-stop', setting: 'edits-switched-off', 'jarvis-closed': 'jarvis-closed' };
const OPERATOR_STOPS = ['operator-stop', 'operator-declined'];
const isNews = (v) => ALWAYS_NEWS.includes(v.end.state) || (v.end.state === 'stopped' && !(v.source === 'jarvis-agents' && OPERATOR_STOPS.includes(v.end.evidence)));
// A stop, in words for the news. A label that is not here is said as "it stopped".
const STOPPED_SAYS = {
  'process-gone': 'its process is gone', 'pid-reused': 'its process is gone (another process has its number now)', 'record-gone': 'its record is gone',
  'jarvis-closed': 'it was cut off when Jarvis closed', 'edits-switched-off': 'it was stopped when file edits and commands were switched off', 'assistant-stop': 'the assistant stopped it',
};
const OFF = 'The project ledger is switched off ("ledger": false in the settings), so no lane is tracked or looked at.';
const NOT_MEASURED = 'Not measured: Codex and Devin app sessions (no adapter yet); a process whose start time the system would not give (shown as "unverified": it may be another process with the same number); what a session that simply ended achieved.';
// A recorded process, as it is now (procident.mjs): the number and the start time together, never the number alone.
const STILL_THERE = ['verified', 'unverified'];
const PROCESS_SAYS = {
  verified: 'alive, the same process (its start time matches the record)', unverified: 'alive, not verified (its start time could not be compared)',
  mismatch: 'another process has this number now (it started at another time)', gone: 'gone',
};
const ACTOR = { 'jarvis-agents': { kind: 'jarvis', id: 'agents' } };
const actorOf = (source) => ACTOR[source] ?? { kind: 'probe', id: String(source).slice(0, 60) };
const MIGRATION = { kind: 'migration', id: 'adopt' }, PLAN = { kind: 'jarvis', id: 'plan_steps' }, SAYS = { kind: 'agent', id: 'lanes' };

const one = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const orNull = (s, n) => one(s, n) || null;
// A coded label: lower case, no spaces, no slashes. Whatever else was there is replaced, so no path or command line survives.
const label = (s, n = 80) => String(s ?? '').toLowerCase().replace(/[^a-z0-9=:._+-]+/g, '-').replace(/^[^a-z0-9]+/, '').slice(0, n) || 'unknown';
const fingerprint = (...parts) => createHash('sha256').update(parts.join('|')).digest('hex').slice(0, 10);
const ago = (ms) => {
  if (ms < 45_000) return 'just now';
  const m = Math.round(ms / 60_000);
  if (m < 90) return `${m} min ago`;
  const h = Math.round(ms / 3600_000);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
};
const fold = (p) => { const s = String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, ''); return process.platform === 'win32' ? s.toLowerCase() : s; };
const inside = (child, dir) => { const c = fold(child), d = fold(dir); return !!d && (c === d || c.startsWith(`${d}/`)); };
const ownOf = (id) => id.slice(id.indexOf(':') + 1);

// ---------- what each source says about one lane ----------
// A view: { id, kind, title, launchedBy, dir, process, engine, model, parent, source, cls } and either
// { state, detail } (it is there) or { end: { state, evidence, cls }, endedAt } (it is over).

/** One of Jarvis's own agents (agents.mjs), as a lane. Each run is its own lane: an end is final, so a continued
 *  run gets the next id and names the run before it. */
export function agentView(a, outcome) {
  const run = Number(a.runs) > 1 ? Number(a.runs) : 1;
  const idOf = (n) => laneId('jarvis-agent', n > 1 ? `${a.id}.${n}` : a.id);
  const base = {
    id: idOf(run), kind: 'jarvis-agent', title: a.title || 'Agent', launchedBy: 'jarvis', dir: a.project ?? a.dir ?? '', process: null,
    engine: a.type ?? null, model: a.model?.model ?? null, parent: run > 1 ? idOf(run - 1) : null, source: 'jarvis-agents', cls: 'measured',
  };
  const state = outcome ?? a.state, endedAt = Number.isFinite(a.ended) ? a.ended : null;
  if (state === 'working') return { ...base, state: 'running', detail: { alive: true } };
  // Waiting for its Start (a Claude Code run): prepared, not launched. Waiting on a question: it needs an answer.
  if (state === 'waiting') return a.ask?.start ? { ...base, state: 'planned', detail: { why: 'awaiting-start' } } : { ...base, state: 'waiting-input', detail: { alive: true, why: 'ask' } };
  // Its own "done" is a claim: the end is certain, what it achieved is not measured.
  if (state === 'done') return { ...base, end: { state: 'finished', evidence: 'agent=done', cls: 'unverified' }, endedAt };
  if (state === 'failed') {
    const quota = classifyQuotaEvidence([String(a.reason ?? '')]);
    return { ...base, end: quota ? { state: 'quota-limited', evidence: `quota=${label(quota.subtype, 40)}`, cls: 'measured' } : { state: 'failed', evidence: 'agent=failed', cls: 'measured' }, endedAt };
  }
  if (state === 'stop_failed') return { ...base, state: 'blocked', detail: { alive: true, why: 'stop-failed' } };
  // Stopped: by whom is on its record as a code (cut off by Jarvis closing, first). "stopped" alone: not on record.
  return { ...base, end: { state: 'stopped', evidence: a.interrupted ? 'jarvis-closed' : STOPPED_BY[a.stoppedBy] ?? 'stopped', cls: 'measured' }, endedAt };
}

/** An agent as its own folder holds it (.agent.json), for one the agents manager no longer lists (it keeps the
 *  last 30 days; the folders stay). dir: the folder it is really in (the path saved inside may be from another
 *  machine or time). writtenAt: when the file was last written, for an agent whose end is not in it.
 *  It is over whatever the file still says (nothing runs it), and it is history: nobody watched it end, so it is
 *  adopted and never announced. null when the file is not an agent's. */
export function savedAgentView(a, dir, writtenAt) {
  if (!a || typeof a !== 'object' || typeof a.id !== 'string' || !a.id.trim()) return null;
  if (a.state === 'stop_failed') {
    const v = agentView({ ...a, dir, ended: Number.isFinite(a.ended) ? a.ended : Number.isFinite(writtenAt) ? writtenAt : null, ask: null }, 'failed');
    return { ...v, end: { state: 'failed', evidence: 'agent=stop_failed', cls: 'measured' }, history: true };
  }
  // A file that still says "working": cut off, and nobody wrote that down. That it stopped is an inference.
  const cut = a.state === 'working' || a.state === 'waiting';
  const v = agentView({ ...a, dir, ended: Number.isFinite(a.ended) ? a.ended : Number.isFinite(writtenAt) ? writtenAt : null, ask: null, ...(cut ? { interrupted: true } : {}) }, cut ? 'stopped' : undefined);
  return v.end ? { ...v, end: cut ? { ...v.end, cls: 'inferred' } : v.end, history: true } : null;
}

/** An AgentOps run as agentmonitor.mjs classified it (inspectExternalRun), as a lane. Only what it is, where, and a
 *  coded label for why: the log lines the classification was read from are not carried over. processStart: when
 *  its process started, as the system says (a run's own record holds no such time, so this is what is recorded and
 *  compared from then on). identity: whether that process is the recorded one ('verified' or 'unverified'). */
export function runView(id, r, { processStart = null, identity = null } = {}) {
  const pid = Number(r.processId ?? r.runnerPid);
  const base = {
    id, kind: 'agentops', title: r.name || r.worker || 'AgentOps run', launchedBy: 'agentops', dir: r.projectDir || r.runDir || '',
    process: Number.isInteger(pid) && pid > 0 ? { pid, startedAt: Number.isFinite(processStart) ? processStart : null } : null,
    engine: r.worker ?? null, model: r.model ?? null, parent: null, source: 'agentops', cls: 'measured',
  };
  const endedAt = r.endedAt ?? r.lastActivityAt ?? null, exit = Number.isInteger(r.exitCode) ? r.exitCode : null;
  const status = `status=${label(r.rawStatus, 40)}`;
  const alive = (why) => ({ alive: true, ...(identity ? { identity } : {}), ...(why ? { why } : {}) });
  if (r.state === 'running') return { ...base, state: 'running', detail: alive() };
  if (r.state === 'quota' && r.active) return { ...base, state: 'blocked', detail: alive('quota') };
  if (r.state === 'blocked' && (r.active || r.hasBlockedMarker)) return { ...base, state: 'blocked', detail: r.pidAlive ? alive(r.hasBlockedMarker ? 'marker' : 'needs-input') : { alive: false, why: r.hasBlockedMarker ? 'marker' : 'needs-input' } };
  // A DONE marker or an exit code is measured; a bare status field is someone's word.
  if (r.state === 'finished') return { ...base, end: { state: 'finished', evidence: r.hasDoneMarker ? 'marker=done' : exit === 0 ? 'exit=0' : status, cls: r.hasDoneMarker || exit === 0 ? 'measured' : 'unverified' }, endedAt };
  if (r.state === 'quota') return { ...base, end: { state: 'quota-limited', evidence: 'quota', cls: 'measured' }, endedAt };
  if (r.state === 'failed' || r.state === 'blocked') return { ...base, end: { state: 'failed', evidence: r.attentionKind === 'timeout' ? 'timeout' : r.state === 'blocked' ? 'blocked' : exit != null ? `exit=${exit}` : status, cls: exit != null ? 'measured' : 'unverified' }, endedAt };
  return { ...base, end: { state: 'stopped', evidence: status, cls: 'unverified' }, endedAt };
}

// A Claude Code session file as this version knows it (the format is Claude Code's own and may change).
const isSession = (j) => !!j && typeof j === 'object' && Number.isInteger(j.pid) && j.pid > 0 && typeof j.sessionId === 'string' && !!j.sessionId && typeof j.cwd === 'string' && !!j.cwd;
/** A Claude Code session file (~/.claude/sessions/<pid>.json), as a lane, or null when it is not one (the keys are
 *  checked first). Only its id, name, folder, status and when its process started are read.
 *  osStart: when the process that has its number now started, as the system says (ms, or null when it would not).
 *  recorded: the start the ledger already holds for this session's process, if any.
 *  The session is alive only when that process is the one it was written by: the same number is not enough, because
 *  a dead process's number is handed to a new one. Its own record of its start (procStart, a Windows file time; what
 *  other systems put there is not known, so it is read on Windows only) decides; without one, what the ledger
 *  recorded at first sight does; with neither, a process that started after the file was last written is another. */
export function sessionView(j, { isPidAlive = defaultIsPidAlive, platform = process.platform, osStart = null, recorded = null } = {}) {
  if (!isSession(j)) return null;
  const said = platform === 'win32' ? filetimeToMs(j.procStart) : null;
  const known = said ?? (Number.isFinite(recorded) ? recorded : null);
  const updatedAt = Number.isFinite(j.updatedAt) ? j.updatedAt : null;
  const alive = !!isPidAlive(j.pid);
  const identity = alive ? identityOf(osStart, known != null ? { startedAt: known } : { notAfter: updatedAt }) : null;
  const base = {
    id: laneId('claude-code', j.sessionId), kind: 'claude-code', title: (typeof j.name === 'string' && j.name.trim()) || path.basename(j.cwd) || 'Claude Code session', launchedBy: 'unknown',
    // Its start as a time: its own word, or what the system says now when nothing says it is another process.
    dir: j.cwd, process: { pid: j.pid, startedAt: known ?? (identity === 'unverified' && Number.isFinite(osStart) ? osStart : null) }, engine: 'claude-code', model: null, parent: null, source: 'claude-sessions', cls: 'measured',
  };
  // Its process is gone, or its number now belongs to another one: it ended. How it went was not measured, so it
  // is "stopped", never "finished".
  if (!alive) return { ...base, end: { state: 'stopped', evidence: 'process-gone', cls: 'measured' }, endedAt: updatedAt };
  if (identity === 'mismatch') return { ...base, end: { state: 'stopped', evidence: 'pid-reused', cls: 'measured' }, endedAt: updatedAt };
  return { ...base, state: j.status === 'busy' ? 'running' : j.status === 'idle' ? 'idle' : 'unknown', detail: { alive: true, identity } };
}

/**
 * ledger: createLedger's. agentsManager: createAgents' ({ list(), get(id), loaded }), or null. agentsDir: the folder
 * that holds Jarvis's agents' own folders (~/Jarvis/Agents), read once per launch for the agents the manager no
 * longer lists; null: not read. enabled(): the
 * "ledger" setting. now(): ms. log(kind, data). runsDir: the AgentOps runs folder. sessionsDir: Claude Code's
 * session files. isPidAlive(pid). processStarts(pids) → Map(pid → when it started, ms, or null): the system's
 * own answer (procident.mjs), asked once per look for every recorded process that is there. platform: for tests.
 * probes: { agents, agentops, sessions }, each async () → { ok: true, views, partial? } or { ok: false, error } (the
 * seam for tests; the real ones are below). cycleBudgetMs: for tests.
 */
export function createLanes({
  ledger, agentsManager = null, agentsDir = null, enabled = () => true, now = () => Date.now(), log = () => {}, userName = 'the user',
  home = os.homedir(), runsDir = path.join(home, 'agentops', 'runs'), extraRunsDirs = [], sessionsDir = path.join(home, '.claude', 'sessions'),
  isPidAlive = defaultIsPidAlive, processStarts = systemStarts, platform = process.platform, probes = {}, cycleBudgetMs = CYCLE_BUDGET_MS,
  noTouch = null, onDeadLaneNotification = null, onStaleBriefAlert = null, onDelivered = null, goalLockSweep = null, statSync = fs.statSync, readFileSync = fs.readFileSync,
} = {}) {
  const agentopsScanDirs = [...new Set([runsDir, ...(Array.isArray(extraRunsDirs) ? extraRunsDirs : [])].filter((d) => typeof d === 'string' && d.trim()))];
  const reportedDeadLanes = new Set();
  const deadProgressByLane = new Map();
  const trackedBriefDeps = new Map();
  const reportedStaleBriefKeys = new Set();
  const say = (kind, data) => { try { log(kind, data); } catch { /* the log never breaks a request */ } };
  const failed = (what, e) => say('ledger_error', { what, error: one(e?.message ?? e, 160) });
  // The record as it is now, or null when it can not be read. Never changed here: every change is an event.
  const read = () => { try { return ledger.state(); } catch (e) { failed('read', e); return null; } };
  // One event. → true when it was written. Never throws: a ledger in trouble never blocks whoever called.
  const put = (e) => { try { ledger.append(e); return true; } catch (err) { failed(e.type, err); return false; } };
  const on = () => { try { return !!enabled(); } catch { return false; } };

  // ---------- which process a number is now ----------
  // When the processes that are there started, as the system says: asked once per look for all that are not known
  // yet, and kept for that look only (a number can change hands between two looks).
  let starts = new Map();
  async function learn(pids, into = starts) {
    const ask = [...new Set(pids)].filter((p) => Number.isInteger(p) && p > 0 && !into.has(p) && isPidAlive(p));
    if (!ask.length) return;
    let got = new Map();
    try { got = (await processStarts(ask)) ?? new Map(); } catch (e) { failed('process starts', e); }
    for (const p of ask) into.set(p, Number.isFinite(got.get?.(p)) ? got.get(p) : null);
  }
  // A recorded process as it is now: 'gone' (no process has the number), 'mismatch' (one has, and it is another),
  // 'verified' (the same start), 'unverified' (there, and nothing says which it is). expect: procident's identityOf.
  const who = (pid, expect, from = starts) => (!isPidAlive(pid) ? 'gone' : identityOf(from.get(pid) ?? null, expect));

  // ---------- the three sources ----------
  let foldersRead = false; // every agent folder has been read since this launch
  async function agentsProbe(st, t0) {
    let listed = [];
    if (agentsManager?.list) {
      // Not before the manager has read its agents back from disk: a list that is still filling would make every
      // agent it has not reached look gone.
      await Promise.resolve(agentsManager.loaded).catch(() => {});
      listed = agentsManager.list().filter((a) => a?.id);
    }
    const views = listed.map((a) => agentView(a));
    if (!agentsDir || foldersRead) return { ok: true, views };
    // Every agent that ever worked left a folder, and the manager lists only the last 30 days of them. So once per
    // launch the folders themselves are read, and each agent that is neither listed nor on record is adopted as
    // history. (What the manager lists is complete for the agents that can still change, so a folder that can not
    // be read never makes a lane look gone: it is said, and tried again at the next look.)
    let names;
    try { names = fs.readdirSync(agentsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name); }
    catch (e) {
      if (e?.code === 'ENOENT') { foldersRead = true; return { ok: true, views }; }
      return { ok: true, views, error: "Jarvis's agent folders could not be read (older agents are not adopted yet)" };
    }
    const mine = new Set(listed.map((a) => String(a.id)));
    for (const name of names) {
      if (Date.now() - t0 > cycleBudgetMs) return { ok: true, views }; // the rest at the next look
      const file = path.join(agentsDir, name, '.agent.json');
      let a, writtenAt;
      try { a = JSON.parse(fs.readFileSync(file, 'utf8')); writtenAt = Math.trunc(fs.statSync(file).mtimeMs); } catch { continue; } // not an agent's folder
      if (mine.has(String(a?.id))) continue;
      const v = savedAgentView(a, path.join(agentsDir, name), writtenAt);
      if (v && !st.lanes[v.id]) views.push(v);
    }
    foldersRead = true;
    return { ok: true, views };
  }
  async function agentopsProbe(st, t0) {
    const found = [];
    const seenNames = new Set();
    let partial = false;
    let unreadable = 0;
    let readable = 0;
    for (const dir of agentopsScanDirs) {
      let entries;
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); readable++; }
      catch (e) { if (e?.code !== 'ENOENT') unreadable++; continue; }
      for (const ent of entries) {
        if (!ent.isDirectory()) continue;
        if (seenNames.has(ent.name)) continue;
        seenNames.add(ent.name);
        const id = laneId('agentops', ent.name);
        if (st.lanes[id]?.ended) continue; // over and on record: its files are not read again
        if (Date.now() - t0 > cycleBudgetMs) { partial = true; break; }
        const runDir = path.join(dir, ent.name), file = path.join(runDir, 'run.json');
        let meta, writtenAt = null;
        try { meta = JSON.parse(fs.readFileSync(file, 'utf8')); writtenAt = Math.trunc(fs.statSync(file).mtimeMs); } catch { continue; }
        if (meta && typeof meta === 'object') found.push({ id, runDir, meta, writtenAt });
      }
      if (partial) break;
    }
    if (!readable && unreadable) return { ok: false, error: 'the AgentOps runs folder could not be read' };
    await learn(found.flatMap(({ meta }) => [Number(meta.processId), Number(meta.runnerPid)]));
    const views = [];
    const deferredDeadIds = [];
    for (const { id, runDir, meta, writtenAt } of found) {
      // A run's process is the one on record when it has the recorded number and start (from run.json ticks or
      // the ledger's recorded process start). Otherwise it must not have started after the record naming it was written.
      const rec = st.lanes[id]?.process ?? null;
      const ticksFor = (pid) => {
        if (Number(meta.processId) === pid && meta.processStartTicks) return filetimeToMs(meta.processStartTicks);
        if (Number(meta.runnerPid) === pid && meta.runnerStartTicks) return filetimeToMs(meta.runnerStartTicks);
        return null;
      };
      const as = (pid) => {
        const knownStart = ticksFor(pid) ?? (rec && rec.pid === pid && Number.isFinite(rec.startedAt) ? rec.startedAt : null);
        return who(pid, Number.isFinite(knownStart) ? { startedAt: knownStart } : { notAfter: writtenAt });
      };
      const r = inspectExternalRun(runDir, meta, { now: now(), isPidAlive, processStarts: starts });
      if (!r) continue;
      // Silent dead-PID exit on a tracked open lane (no completion marker, not PID reuse): defer to reconcileDeadLanes
      // so HANDOFF.md / PROGRESS.log are checked (under no-touch guard) and one operator notification is emitted.
      if (r.effectiveStatus === 'exited-unread' && !r.pidAlive && !r.pidReused && st.lanes[id] && !st.lanes[id].ended && st.lanes[id].process?.pid > 0) {
        deferredDeadIds.push(id);
        continue;
      }
      const pid = Number(r.processId ?? r.runnerPid), w = Number.isInteger(pid) && pid > 0 ? as(pid) : null;
      views.push(runView(id, r, STILL_THERE.includes(w) ? { processStart: ticksFor(pid) ?? starts.get(pid) ?? null, identity: w } : {}));
    }
    return { ok: true, views, partial, deferredDeadIds };
  }
  async function sessionsProbe(st) {
    let names;
    try { names = fs.readdirSync(sessionsDir).filter((f) => f.endsWith('.json')); }
    catch (e) { return e?.code === 'ENOENT' ? { ok: true, views: [] } : { ok: false, error: "Claude Code's session files could not be read" }; }
    const found = [];
    let unread = 0;
    for (const f of names) {
      let j = null;
      try { j = JSON.parse(fs.readFileSync(path.join(sessionsDir, f), 'utf8')); } catch { /* being written, or not a session file */ }
      if (isSession(j)) found.push(j); else unread++;
    }
    // Files are there and not one of them is a session as this version knows it: the format changed.
    if (names.length && !found.length && unread) return { ok: false, error: 'not measured (the session file format changed)' };
    await learn(found.map((j) => j.pid));
    const recorded = (j) => { const p = st.lanes[laneId('claude-code', j.sessionId)]?.process; return p && p.pid === j.pid ? p.startedAt : null; };
    return { ok: true, views: found.map((j) => sessionView(j, { isPidAlive, platform, osStart: starts.get(j.pid) ?? null, recorded: recorded(j) })) };
  }
  const SOURCES = [['jarvis-agent', probes.agents ?? agentsProbe], ['agentops', probes.agentops ?? agentopsProbe], ['claude-code', probes.sessions ?? sessionsProbe]];
  const SOURCE_OF = { 'jarvis-agent': 'jarvis-agents', agentops: 'agentops', 'claude-code': 'claude-sessions' };

  // ---------- one lane, as it was just seen ----------
  // The project a folder belongs to: a tracked one that holds it (its root, or any worktree it was seen with).
  const projectOf = (st, dir) => {
    if (!dir) return null;
    for (const p of Object.values(st.projects)) {
      if (p.archived) continue;
      const places = [...p.roots.map((r) => r.path), ...(p.observed.git?.data?.worktrees ?? []).map((w) => w.path)];
      if (places.some((d) => inside(dir, d))) return p.id;
    }
    return null;
  };
  // When the ledger began to watch lanes: the first lane on record. What ended before it is history.
  const watchSince = (st) => Object.values(st.lanes).reduce((m, l) => Math.min(m, l.registeredAt), Infinity);

  function end(v, c, notify) {
    const t = now(), st = read();
    const l = st?.lanes[v.id];
    if (!l || l.ended) return;
    const evidence = label(v.end.evidence);
    if (!put({ actor: actorOf(v.source), type: 'lane.ended', project: l.where.project, ev: { class: v.end.cls, source: v.source, at: Number.isFinite(v.endedAt) ? Math.min(v.endedAt, t) : t }, data: { lane: v.id, state: v.end.state, evidence } })) return;
    c.ended++;
    if (notify && isNews({ ...v, end: { ...v.end, evidence } })) {
      const fp = fingerprint(v.end.state, evidence);
      if (put({ actor: actorOf(v.source), type: 'notify.queued', project: l.where.project, lane: v.id, ev: { class: v.end.cls, source: v.source, at: t }, data: { key: notifyKey(v.id, v.end.state, fp), kind: v.end.state, lane: v.id, subject: l.title, fingerprint: fp } })) c.queued++;
    }
    settleItem(read()?.lanes[v.id]?.item);
  }
  // An item, once every lane wired to it is over: verifying when one of them finished (an agent's "done" is never
  // done), failed when one failed, blocked when they only stopped. While any still works, or with none wired:
  // nothing. Asked whenever that can have become true: a lane ended, or the lanes wired to the item changed. A lane
  // serves one open item at a time (ledger.mjs), so the item a lane names is the only one its end can settle.
  function settleItem(itemId) {
    const st = read();
    const it = itemId ? st?.items[itemId] : null;
    if (!it || it.closed) return;
    const wired = it.lanes.map((x) => st.lanes[x]).filter(Boolean);
    if (!wired.length || wired.some((x) => !x.ended)) return;
    const [status, evidence] = wired.some((x) => x.ended.state === 'finished') ? ['verifying', 'lanes=finished'] : wired.some((x) => x.ended.state === 'failed') ? ['failed', 'lanes=failed'] : ['blocked', 'lanes=stopped'];
    if (it.status !== status && itemMayMove(it.status, status)) put({ actor: SAYS, type: 'item.status', project: it.project, item: it.id, ev: { class: 'unverified', source: 'lanes', at: now() }, data: { item: it.id, status, evidence } });
  }
  // What was seen goes on record: a new lane is registered (or adopted, when it was already over before the ledger
  // looked), an end is written once and queued for telling, and a look is the facts when they changed and "the
  // same" when they did not. live: it happened just now (a hook), so it is never history.
  function see(v, c, { first = false, live = false } = {}) {
    let st = read();
    if (!st || !v?.id) return;
    const t = now();
    let l = st.lanes[v.id];
    if (!l) {
      const project = projectOf(st, v.dir);
      const data = {
        lane: v.id, kind: v.kind, title: one(v.title, 80) || 'Lane', launchedBy: v.launchedBy, where: { dir: String(v.dir ?? '').slice(0, 400) || '(not known)', project },
        process: v.process ?? null, item: null, parent: v.parent ?? null, engine: orNull(v.engine, 40), model: orNull(v.model, 80),
      };
      // History: found already over at the first look, or from before the ledger began to watch, or an agent only
      // its folder still knows of (v.history). Adopted, never announced: nobody measured it while it ran.
      const history = !!v.end && !live && (v.history === true || first || !Number.isFinite(v.endedAt) || v.endedAt < watchSince(st));
      if (history) {
        if (!put({ actor: MIGRATION, type: 'lane.adopted', project, ev: { class: 'unverified', source: v.source, at: t }, data: { ...data, adoptedFrom: label(v.source, 40) } })) return;
        c.adopted++;
        end(v, c, false);
        return;
      }
      if (!put({ actor: actorOf(v.source), type: 'lane.registered', project, ev: { class: v.cls, source: v.source, at: t }, data })) return;
      c.registered++;
      st = read();
      l = st?.lanes[v.id];
      if (!l) return;
    }
    if (l.ended) return; // over and on record: seeing it again adds nothing
    if (v.end) { end(v, c, true); return; }
    const cur = l.observed[v.source], detail = v.detail ?? {};
    const same = !!cur && cur.state === v.state && JSON.stringify(cur.detail) === JSON.stringify(detail);
    if (put({ actor: actorOf(v.source), type: 'lane.observed', project: l.where.project, ev: { class: v.cls, source: v.source, at: t }, data: same ? { lane: v.id, same: true } : { lane: v.id, state: v.state, detail } })) { if (same) c.same++; else c.observed++; }
  }
  // A lane on record that its own source no longer shows. With its process still there it has not ended: it is
  // said to be unknown (or orphaned), why, and whether the process was confirmed to be the same one. With the
  // process gone, its number now another process's, or none to ask about, it has.
  function gone(l, c) {
    const source = SOURCE_OF[l.kind];
    const w = l.process ? who(l.process.pid, { startedAt: l.process.startedAt }) : 'gone';
    const base = { id: l.id, kind: l.kind, source, cls: 'measured' };
    if (STILL_THERE.includes(w)) {
      see({ ...base, state: l.kind === 'agentops' ? 'orphaned' : 'unknown', detail: { alive: true, identity: w, why: 'record-gone' } }, c);
      return;
    }
    // A missing source record is not death by itself for an AgentOps run: its files or descendants can still prove life.
    if (l.kind === 'agentops') {
      let runDir = null;
      for (const dir of agentopsScanDirs) {
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { continue; }
        const ent = entries.find((e) => e.isDirectory() && laneId('agentops', e.name) === l.id);
        if (ent) { runDir = path.join(dir, ent.name); break; }
      }
      if (runDir) {
        let meta = null;
        try { meta = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8')); } catch {}
        const r = meta ? inspectExternalRun(runDir, meta, { now: now(), isPidAlive, processStarts: starts }) : null;
        if (r?.active) {
          see({ ...base, state: 'orphaned', detail: { alive: true, why: 'record-gone-active' } }, c);
          return;
        }
      }
    }
    see({ ...base, end: l.process ? { state: 'stopped', evidence: w === 'mismatch' ? 'pid-reused' : 'process-gone', cls: 'measured' } : { state: 'stopped', evidence: 'record-gone', cls: 'inferred' }, endedAt: null }, c);
  }

  // ---------- the cycle ----------
  let running = null, lastCycleAt = 0;
  async function cycle({ silent = false } = {}) {
    const t0 = Date.now(), c = { lanes: 0, registered: 0, adopted: 0, observed: 0, same: 0, ended: 0, queued: 0, failed: 0, errors: [] };
    const deadNotifications = [];
    let deadLaneCount = 0;
    const start = read();
    starts = new Map();
    if (start) {
      const first = !Object.keys(start.lanes).length;
      // Every recorded process that is still there: which one it is now, in one question.
      await learn(Object.values(start.lanes).filter((l) => !l.ended && l.process).map((l) => l.process.pid));
      for (const [kind, probe] of SOURCES) {
        let r;
        try { r = await probe(read() ?? start, t0); } catch (e) { r = { ok: false, error: one(e?.message ?? e, 120) }; }
        if (!r?.ok) { c.failed++; c.errors.push(`${kind}: ${one(r?.error ?? 'no answer', 120)}`); continue; }
        // A source that answered but could not look at all it should: counted and said, and what it did see stands.
        if (r.error) { c.failed++; c.errors.push(`${kind}: ${one(r.error, 120)}`); }
        const seen = new Set(Array.isArray(r.deferredDeadIds) ? r.deferredDeadIds : []);
        for (const v of r.views ?? []) { seen.add(v.id); c.lanes++; try { see(v, c, { first }); } catch (e) { failed('see', e); } }
        // Whatever this source did not show, when it looked at everything: gone.
        if (r.partial) continue;
        for (const l of Object.values(read()?.lanes ?? {})) if (l.kind === kind && !l.ended && !seen.has(l.id)) { try { gone(l, c); } catch (e) { failed('gone', e); } }
      }
      // S05 / T21: Reconcile any still-working lanes whose PID died silently without a HANDOFF.md.
      const afterSources = read();
      if (afterSources) {
        const effectiveNoTouch = typeof noTouch === 'function' ? noTouch() : noTouch;
        const candidates = [];
        for (const l of Object.values(afterSources.lanes)) {
          if (l.ended) continue;
          if (!['running', 'working'].includes(String(l.state || ''))) continue;
          const pid = Number(l.process?.pid);
          if (!Number.isInteger(pid) || pid <= 0) continue;
          const alive = !!isPidAlive(pid);
          const artifacts = alive
            ? { handoffExists: false, lastProgress: '' }
            : readDeadLaneArtifacts(l.where?.dir, { noTouch: effectiveNoTouch, statSync, readFileSync });
          candidates.push({
            id: l.id,
            name: l.title || l.id,
            pid,
            state: 'working',
            handoffExists: artifacts.handoffExists,
            lastProgress: artifacts.lastProgress,
          });
        }
        for (const n of Object.values(afterSources.notifications ?? {})) {
          if (n?.lane && n.kind === 'failed') reportedDeadLanes.add(n.lane);
        }
        if (candidates.length) {
          const deadRes = reconcileDeadLanes({
            lanes: candidates,
            isPidAlive,
            alreadyReportedIds: reportedDeadLanes,
            now: now(),
            recordLedgerEnd: (evt) => {
              const cur = read();
              const rec = cur?.lanes[evt.id];
              if (!rec || rec.ended) return;
              const evLabel = label(evt.reason || 'dead-pid-no-handoff');
              if (!put({
                actor: { kind: 'probe', id: 'reconcile' },
                type: 'lane.ended',
                project: rec.where.project,
                ev: { class: 'measured', source: 'reconcile', at: evt.at },
                data: { lane: evt.id, state: 'failed', evidence: evLabel },
              })) return;
              c.ended++;
              const fp = fingerprint('failed', evLabel);
              const key = notifyKey(evt.id, 'failed', fp);
              if (!cur.notifications?.[key]) {
                if (put({
                  actor: { kind: 'probe', id: 'reconcile' },
                  type: 'notify.queued',
                  project: rec.where.project,
                  lane: evt.id,
                  ev: { class: 'measured', source: 'reconcile', at: evt.at },
                  data: { key, kind: 'failed', lane: evt.id, subject: rec.title, fingerprint: fp },
                })) c.queued++;
              }
              settleItem(read()?.lanes[evt.id]?.item);
            },
          });
          deadLaneCount = deadRes.deadLanes.length;
          for (const dl of deadRes.deadLanes) {
            if (dl.lastProgress) deadProgressByLane.set(dl.id, dl.lastProgress);
          }
          deadNotifications.push(...deadRes.notifications);
          if (!silent && typeof onDeadLaneNotification === 'function') {
            for (let i = 0; i < deadRes.notifications.length; i++) {
              try { onDeadLaneNotification(deadRes.notifications[i], deadRes.deadLanes[i]); } catch {}
            }
          }
        }
      }
      // AC8 / S12: detectStaleBriefs wired inside lanes.reconcile() cycle (one-shot per dep drift, active lanes only).
      const staleBriefAlerts = [];
      const afterStale = read();
      if (afterStale && trackedBriefDeps.size) {
        const briefCheckLanes = [];
        for (const [lid, meta] of trackedBriefDeps.entries()) {
          const rec = afterStale.lanes?.[lid];
          if (!rec || rec.ended) continue;
          const stName = String(rec.state || '');
          if (!['working', 'running', 'waiting'].includes(stName)) continue;
          briefCheckLanes.push({
            id: lid,
            name: rec.title || lid,
            state: stName,
            briefDeps: meta.briefDeps,
            briefHead: meta.briefHead || '',
            currentHead: typeof meta.getCurrentHead === 'function' ? meta.getCurrentHead() : (meta.currentHead || ''),
          });
        }
        const detected = detectStaleBriefs(briefCheckLanes);
        for (const alert of detected) {
          const dedupeKey = `${alert.laneId}|${(alert.changed ?? []).join(',')}`;
          if (reportedStaleBriefKeys.has(dedupeKey)) continue;
          reportedStaleBriefKeys.add(dedupeKey);
          staleBriefAlerts.push(alert);
          if (!silent && typeof onStaleBriefAlert === 'function') {
            try { onStaleBriefAlert(alert); } catch {}
          }
        }
      }
      c.staleBriefAlerts = staleBriefAlerts;
      // Goal Lock T4 hook: hand each reconciled lane owned by a Goal Lock job to goalLockSweep.onLaneEvent().
      if (goalLockSweep && typeof goalLockSweep.onLaneEvent === 'function' && typeof goalLockSweep.ownsLane === 'function') {
        const afterGl = read();
        for (const l of Object.values(afterGl?.lanes ?? {})) {
          let owned = false;
          try { owned = !!goalLockSweep.ownsLane(l); } catch { owned = false; }
          if (!owned) continue;
          try {
            goalLockSweep.onLaneEvent({
              source: 'lanes.reconcile',
              laneId: l.id,
              laneDir: l.where?.dir ?? null,
              state: l.state,
              ended: !!l.ended,
              pid: l.process?.pid ?? null,
              lane: l,
            });
          } catch {}
        }
      }
    } else { c.failed = SOURCES.length; c.errors.push('the record could not be read'); }
    lastCycleAt = now();
    const staleBriefAlertsOut = Array.isArray(c.staleBriefAlerts) ? c.staleBriefAlerts : [];
    delete c.staleBriefAlerts;
    const out = { ...c, ms: Date.now() - t0 };
    if (!out.errors.length) delete out.errors;
    if (c.registered || c.adopted || c.observed || c.same || c.ended) { try { await ledger.saveSnapshot(); } catch (e) { failed('snapshot', e); } }
    say('ledger_lanes', deadLaneCount ? { ...out, deadLanes: deadLaneCount } : out);
    return { ...out, deadLanes: deadLaneCount, deadNotifications, staleBriefAlerts: staleBriefAlertsOut };
  }
  /** Looks at every source again. One cycle at a time: a call during one gets that one's result. Never throws. */
  function reconcile(opts = {}) {
    if (!on()) return Promise.resolve({ lanes: 0, registered: 0, adopted: 0, observed: 0, same: 0, ended: 0, queued: 0, failed: 0, ms: 0, off: true, deadLanes: 0, deadNotifications: [], staleBriefAlerts: [] });
    return (running ??= cycle(opts).catch((e) => { failed('cycle', e); return { lanes: 0, registered: 0, adopted: 0, observed: 0, same: 0, ended: 0, queued: 0, failed: SOURCES.length, ms: 0, deadLanes: 0, deadNotifications: [], staleBriefAlerts: [] }; }).finally(() => { running = null; }));
  }

  /** Records brief dependency hashes/HEAD for an active lane so reconcile() runs detectStaleBriefs(). */
  function trackBriefDeps(id, { briefDeps = [], briefHead = '', getCurrentHead = null } = {}) {
    if (!id) return;
    const normalized = (Array.isArray(briefDeps) ? briefDeps : [])
      .map((d) => (typeof d === 'string' ? { path: d, hash: hashDepFile(d) } : (d?.path ? { path: d.path, hash: d.hash || hashDepFile(d.path) } : null)))
      .filter((d) => d && d.path && d.hash);
    trackedBriefDeps.set(String(id), { briefDeps: normalized, briefHead: String(briefHead || ''), getCurrentHead });
  }

  // ---------- the agents' own start and finish (agents.mjs calls these) ----------
  const hook = (a, outcome) => {
    if (!on() || !a?.id) return;
    try { see(agentView(a, outcome), { lanes: 0, registered: 0, adopted: 0, observed: 0, same: 0, ended: 0, queued: 0 }, { live: true }); } catch (e) { failed('hook', e); }
  };
  /** An agent started (or was prepared and waits for its Start). */
  const laneStarted = (agent) => hook(agent);
  /** An agent ended: done, failed or stopped. outcome: its final state, when the agent's own record does not say yet. */
  const laneFinished = (agent, outcome) => hook(agent, outcome);

  // ---------- told exactly once ----------
  // What the other news already covers this time: their id → the ledger's keys it stands for.
  let stoodFor = new Map();
  const agentIdOf = (lane) => (lane.kind === 'jarvis-agent' ? ownOf(lane.id).split('.')[0] : null);
  /** The ended lanes that are queued and not told yet, as the news desk takes them (agents.mjs newsDesk).
   *  covered: the items the other news is already telling (the agents' own, the monitor's): a lane one of them is
   *  about is left to it, and marked delivered when that one is told (delivered). */
  function notifyPending({ covered = [] } = {}) {
    if (!on()) return [];
    const st = read();
    if (!st) return [];
    const by = new Map(); // lane id → the other news' id for it
    for (const c of covered ?? []) {
      if (!c?.id) continue;
      const external = c.source === 'external' || (c.monitorEvent && c.source !== 'internal');
      const agent = external ? null : String(c.monitorEvent ? c.agentId ?? '' : c.id);
      if (external && c.agentId) by.set(laneId('agentops', c.agentId), String(c.id));
      if (agent) for (const l of Object.values(st.lanes)) if (agentIdOf(l) === agent) by.set(l.id, String(c.id));
    }
    stoodFor = new Map();
    const out = [];
    for (const n of Object.values(st.notifications)) {
      if (n.deliveredAt != null) continue;
      const l = st.lanes[n.lane];
      if (!l) continue;
      // Another voice stands for an end it tells itself: a finish, a failure, a quota stop. Nobody else tells a
      // stop (the agents' own news and the monitor never do), so a stop is never left to them: it would be marked
      // told when their own, different, news went out, and never said.
      const stopped = n.kind === 'stopped';
      const other = stopped ? null : by.get(l.id);
      if (other) { stoodFor.set(other, [...(stoodFor.get(other) ?? []), n.key]); continue; }
      // An agent the manager has already told about (its own flag, kept in its folder): the mark follows. Not for a
      // stop either: the manager's flag is set for every stopped agent, so it says nothing here.
      const a = agentIdOf(l) ? agentsManager?.get?.(agentIdOf(l)) : null;
      if (!stopped && a && a.told !== false) {
        if (put({ actor: actorOf('jarvis-agents'), type: 'notify.delivered', project: null, lane: l.id, ev: { class: 'measured', source: 'jarvis-agents', at: now() }, data: { key: n.key } })) {
          try { onDelivered?.(l.id, n.key); } catch {}
        }
        continue;
      }
      const code = l.ended?.evidence ?? 'none', cls = l.ended?.class ?? 'unverified';
      const lastProg = deadProgressByLane.get(l.id);
      const how = stopped
        ? `${STOPPED_SAYS[code] ?? 'it stopped'} (evidence ${code}, ${cls})`
        : `Ended as ${n.kind} (evidence ${code}, ${cls}).${lastProg ? ` Last progress: ${lastProg}` : ''}`;
      out.push({
        id: n.key, ledger: true, title: n.subject, type: l.engine ?? l.kind, kind: NEWS_KIND[n.kind] ?? 'failed', old: false,
        outcome: n.kind === 'finished' ? how : null, report: null, needs_you: null, files: [], place: l.where.dir, question: null, reason: how, asked: null, evidence: how, agentId: l.id,
      });
    }
    return out;
  }
  /** These were told (the news desk's markTold): each one's delivered mark goes on record, once. ids: the ledger's
   *  own keys, or the ids of the other news that stood for them. Returns the resolved lane IDs for closure. */
  function delivered(ids) {
    if (!on()) return [];
    const st = read();
    if (!st) return [];
    const deliveredLanes = new Set();
    for (const id of ids ?? []) {
      for (const key of [String(id), ...(stoodFor.get(String(id)) ?? [])]) {
        const n = st.notifications[key];
        if (!n) continue;
        if (n.deliveredAt == null) put({ actor: { kind: 'jarvis', id: 'news' }, type: 'notify.delivered', project: null, lane: n.lane, ev: { class: 'measured', source: 'news-desk', at: now() }, data: { key } });
        if (n.lane) deliveredLanes.add(n.lane);
      }
      stoodFor.delete(String(id));
    }
    return [...deliveredLanes];
  }

  // ---------- the visible to-do: its steps are items, and lanes are wired to a step ----------
  let plan = null; // { key, items: [item id or null, by step] }
  const itemOf = (st, step) => { const id = plan?.items[step - 1]; return id ? st.items[id] ?? null : null; };
  // A lane as the chat names it: its id, one of Jarvis's agents by its own id (its newest run), or a run or session id.
  function resolve(st, text) {
    const s = String(text ?? '').trim();
    if (!s) return null;
    if (st.lanes[s]) return s;
    const runs = Object.values(st.lanes).filter((l) => agentIdOf(l) === s);
    if (runs.length) return runs.at(-1).id;
    return ['agentops', 'claude-code', 'manual'].map((k) => laneId(k, s)).find((id) => st.lanes[id]) ?? null;
  }
  const move = (it, status, evidence, cls = 'unverified') => { if (it && !it.closed && it.status !== status && itemMayMove(it.status, status)) put({ actor: PLAN, type: 'item.status', project: it.project, item: it.id, ev: { class: cls, source: 'plan_steps', at: now() }, data: { item: it.id, status, evidence } }); };
  // An open item as the chat knows it: a step of the to-do on screen by its number, any other by its words.
  const stepName = (it) => { const n = plan?.items.indexOf(it.id) ?? -1; return n >= 0 ? `step ${n + 1} ("${it.title}")` : `"${it.title}" (a step of an earlier to-do)`; };
  /** What plan_steps was called with. steps: a new plan, each step an item. now: the steps being done. skipped: the
   *  steps given up. unwire: lanes to take off the step each one serves (done first, so one call can move a lane).
   *  lanes: [{ step, lanes }], the lanes working on a step (at most four; a lane serves one open step at a time, so
   *  one that serves another is refused until it is unwired there). → { refused: [why, ...] }: what was not wired or
   *  unwired, in words for the chat. A model's plan is a claim (unverified). Never throws. */
  function recordPlan({ steps, now: doing, skipped, lanes: wiring, unwire } = {}) {
    const refused = [];
    if (!on()) return { refused };
    try {
      const t = now();
      if (steps?.length) {
        plan = { key: newId(t).slice(0, 12), items: [] };
        steps.slice(0, 8).forEach((text, i) => {
          const item = newItemId();
          plan.items.push(put({ actor: PLAN, type: 'item.opened', project: null, item, ev: { class: 'unverified', source: 'plan_steps', at: t }, data: { item, title: one(text, 80) || `Step ${i + 1}`, stepKey: `plan:${plan.key}:${i + 1}`, project: null, doneWhen: null } }) ? item : null);
        });
      }
      for (const n of doing ?? []) { const st = read(); if (st) move(itemOf(st, n), 'active', null); }
      for (const s of skipped ?? []) {
        const st = read(), it = st ? itemOf(st, s?.step) : null;
        // Why, in the model's own words, is not kept: only that it was skipped.
        if (it && !it.closed) put({ actor: PLAN, type: 'item.closed', project: it.project, item: it.id, ev: { class: 'unverified', source: 'plan_steps', at: now() }, data: { item: it.id, status: 'cancelled', evidence: 'skipped' } });
      }
      for (const name of Array.isArray(unwire) ? unwire : []) {
        const st = read();
        if (!st) break;
        const lane = resolve(st, name);
        if (!lane) { refused.push(`No lane "${one(name, 60)}" on record to unwire (lane_status lists them).`); continue; }
        const it = st.lanes[lane].item ? st.items[st.lanes[lane].item] : null;
        if (!it || it.closed || !it.lanes.includes(lane)) { refused.push(`Lane ${lane} serves no open step, so there was nothing to unwire.`); continue; }
        // The step it leaves may now have only ended lanes: settled on what they left.
        if (put({ actor: PLAN, type: 'item.owner', project: it.project, item: it.id, lane, ev: { class: 'unverified', source: 'plan_steps', at: now() }, data: { item: it.id, lane, on: false } })) settleItem(it.id);
      }
      for (const w of wiring ?? []) {
        const step = w?.step, ids = Array.isArray(w?.lanes) ? w.lanes : [];
        let st = read();
        const it = st ? itemOf(st, step) : null;
        if (!it || it.closed) { refused.push(`There is no step ${step} to wire a lane to${it?.closed ? ' (it is closed)' : ''}.`); continue; }
        if (ids.length > MAX_ITEM_LANES) { refused.push(`Step ${step}: at most ${MAX_ITEM_LANES} lanes can be wired to one step (${ids.length} given), so none was wired.`); continue; }
        const over = [];
        for (const name of ids) {
          st = read();
          const cur = st?.items[it.id], lane = st ? resolve(st, name) : null;
          if (!cur) break;
          if (!lane) { refused.push(`Step ${step}: no lane "${one(name, 60)}" on record (lane_status lists them).`); continue; }
          if (cur.lanes.includes(lane)) continue;
          // One open step per lane (the ledger refuses a second, ledger.mjs): said here, with the way to move it.
          const other = st.lanes[lane].item && st.lanes[lane].item !== cur.id ? st.items[st.lanes[lane].item] : null;
          if (other && !other.closed) { refused.push(`Step ${step}: lane ${lane} already serves ${stepName(other)}, and a lane serves one open step at a time. To move it, unwire it there first (plan_steps with unwire: ["${lane}"]), then wire it here.`); continue; }
          if (cur.lanes.length >= MAX_ITEM_LANES) { over.push(`"${one(name, 60)}"`); continue; }
          put({ actor: PLAN, type: 'item.owner', project: cur.project, item: cur.id, lane, ev: { class: 'unverified', source: 'plan_steps', at: now() }, data: { item: cur.id, lane, on: true } });
        }
        if (over.length) refused.push(`Step ${step}: at most ${MAX_ITEM_LANES} lanes can be wired to one step, so ${over.join(', ')} ${over.length === 1 ? 'was' : 'were'} not wired.`);
        // A lane that was already over when it was wired has no end still to come: the step is settled now.
        settleItem(it.id);
      }
    } catch (e) { failed('plan', e); }
    return { refused };
  }
  /** A step's tool calls came back (the trail ticked it, or showed an error): verifying on that, or failed. Never
   *  done: nobody measured the result. */
  function stepSettled(step, ok) {
    if (!on()) return;
    try { const st = read(); if (st) move(itemOf(st, step), ok ? 'verifying' : 'failed', ok ? 'tools-ok' : 'tool-error'); } catch (e) { failed('step', e); }
  }
  /** The lanes wired to a step of the plan on screen, each with its state now. [] with none. */
  function stepLanes(step) {
    if (!on()) return [];
    try {
      const st = read(), it = st ? itemOf(st, step) : null;
      return it ? it.lanes.map((id) => ({ id, state: st.lanes[id]?.state ?? 'unknown' })) : [];
    } catch { return []; }
  }

  // ---------- the view ----------
  const LIVE = ['running', 'idle', 'planned'], STUCK = ['waiting-input', 'blocked', 'orphaned', 'unknown'];
  const toldOf = (st, l) => {
    const ns = Object.values(st.notifications).filter((n) => n.lane === l.id);
    return !ns.length ? 'not news' : ns.some((n) => n.deliveredAt == null) ? 'not told yet' : 'told';
  };
  const serves = (st, l) => (l.item && st.items[l.item] ? `serves "${st.items[l.item].title}"` : 'serves no item');
  function line(st, l, t) {
    const head = `- ${l.id} "${l.title}"${l.engine ? ` (${l.engine})` : ''}: `;
    if (l.ended) return `${head}${l.ended.state} ${ago(Math.max(0, t - l.ended.at))}, evidence ${l.ended.evidence} (${l.ended.class}); ${toldOf(st, l)}`;
    const f = freshness(SOURCE_OF[l.kind] ?? l.registered.source, l.stateAt, t);
    return `${head}${l.state}, ${f.stale ? 'outdated, ' : ''}seen ${ago(f.ageMs)}; ${serves(st, l)}`;
  }
  function oneLane(st, l, t, proc) {
    const L = [`LANE ${l.id} "${l.title}"`, `Kind: ${l.kind}${l.engine ? `, ${l.engine}` : ''}${l.model ? `, model ${l.model}` : ''}; launched by ${l.launchedBy}${l.adopted ? `; adopted from ${l.adoptedFrom} (history: nobody measured it while it ran)` : ''}`,
      `Where: ${l.where.dir}${l.where.project && st.projects[l.where.project] ? ` (project ${st.projects[l.where.project].name})` : ' (no tracked project)'}`, line(st, l, t).slice(2)];
    if (l.process) L.push(`Process: pid ${l.process.pid}${l.ended || !proc ? '' : `, ${PROCESS_SAYS[proc]}`}`);
    if (l.parent) L.push(`Continues: ${l.parent}`);
    L.push(NOT_MEASURED);
    return L.join('\n');
  }
  /** The view of one lane (its id, an agent's id, a run or session id) or of all of them, grouped by state. It looks
   *  again first unless it looked in the last minute; refresh: true always looks, false never does. */
  async function status(q, { refresh } = {}) {
    if (!on()) return OFF;
    if (refresh === true || (refresh !== false && now() - lastCycleAt > RELOOK_AFTER_MS)) await reconcile();
    const st = read();
    if (!st) return 'The ledger could not be read just now, so no lane can be shown.';
    const t = now(), all = Object.values(st.lanes);
    if (String(q ?? '').trim()) {
      const id = resolve(st, q), l = id ? st.lanes[id] : null;
      if (!l) return `No lane "${one(q, 80)}" on record. lane_status with no lane lists them.`;
      // Its process as it is at this moment: asked now, not taken from the last look.
      let proc = null;
      if (l.process && !l.ended) { const mine = new Map(); await learn([l.process.pid], mine); proc = who(l.process.pid, { startedAt: l.process.startedAt }, mine); }
      return oneLane(st, l, t, proc);
    }
    if (!all.length) return `No lane is on record yet. One goes on record when an agent starts, an AgentOps run or a Claude Code session is found, or one is prepared.`;
    const open = all.filter((l) => !l.ended), ended = all.filter((l) => l.ended).sort((a, b) => b.ended.at - a.ended.at);
    const recent = ended.filter((l) => t - l.ended.at < DAY_MS), earlier = ended.length - recent.length;
    const L = [`LANES (the ledger; looked at ${ago(Math.max(0, t - lastCycleAt))})`];
    const group = (title, list) => { if (list.length) L.push(`${title}:`, ...list.slice(0, 20).map((l) => line(st, l, t)), ...(list.length > 20 ? [`- and ${list.length - 20} more`] : [])); };
    group('Working', open.filter((l) => LIVE.includes(l.state)));
    group('Waiting or blocked', open.filter((l) => STUCK.includes(l.state)));
    group('Ended in the last day', recent);
    if (earlier) L.push(`Earlier: ${earlier} more ended lane${earlier === 1 ? '' : 's'} on record.`);
    const wired = Object.values(st.items).filter((i) => !i.closed && i.lanes.length);
    if (wired.length) L.push('Items with lanes:', ...wired.slice(0, 12).map((i) => `- "${i.title}" (${i.status}): ${i.lanes.map((id) => `${id} ${st.lanes[id]?.state ?? 'unknown'}`).join(', ')}`));
    L.push(NOT_MEASURED);
    return L.join('\n');
  }
  /** One line for the live state: how many lanes are in each state, and what ended in the last day. '' with none. */
  function liveLine() {
    if (!on()) return '';
    try {
      const st = ledger.state(), t = now(), all = Object.values(st.lanes);
      const open = all.filter((l) => !l.ended), recent = all.filter((l) => l.ended && t - l.ended.at < DAY_MS);
      if (!open.length && !recent.length) return '';
      const tally = (list, of) => { const n = {}; for (const l of list) n[of(l)] = (n[of(l)] ?? 0) + 1; return Object.entries(n).map(([k, v]) => `${v} ${k}`).join(', '); };
      const untold = recent.filter((l) => toldOf(st, l) === 'not told yet').length;
      return `- Lanes on record (the ledger; lane_status gives the full view): ${tally(open, (l) => l.state) || 'none working'}${recent.length ? `; ended in the last day: ${tally(recent, (l) => l.ended.state)}${untold ? ` (${untold} not told yet)` : ''}` : ''}.`;
    } catch { return ''; }
  }

  const tools = [
    {
      name: 'lane_status',
      description: `What the ledger has on record about every agent, run and session that is working, waiting or has ended: Jarvis's own agents, AgentOps runs and Claude Code sessions on this computer, whoever started them. Each with its state, how old that knowledge is, and the to-do step it serves. It looks again first (read-only, no network) unless it looked in the last minute. Use it when ${userName} asks who is working on what, before starting or handing off work that another lane may already own, and to get a lane's id for plan_steps. Where it says "not measured" or "outdated", say so too: never fill it in. lane: one lane's id, an agent's id, or a run or session id; leave out for all of them. refresh: true to look again whatever the age, false to answer from the record alone.`,
      parameters: z.object({ lane: z.string().max(200).optional(), refresh: z.boolean().optional() }),
      execute: async ({ lane, refresh } = {}) => status(lane, { refresh }),
    },
  ];

  return { tools, reconcile, liveLine, recordPlan, stepSettled, stepLanes, laneStarted, laneFinished, trackBriefDeps, notifyPending, delivered, status };
}

/** S12 / T23: Returns a visible staleness warning before a lane brief relies on an outdated codemap ('' if fresh). */
export function codemapBriefWarning({ codemapDir, repoDir, id = 'jarvis', indexFile = undefined } = {}) {
  const status = checkCodemapStaleness({ codemapDir, repoDir, id, indexFile });
  if (!status.stale) return '';
  return `WARNING: Codemap is ${status.label}. Refresh the codemap before relying on recorded line numbers.`;
}
