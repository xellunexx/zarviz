// Goal Lock lane check, wired: ties a job to the AgentOps lane doing its work (goal_lock link, or ship_brief's job_id),
// runs the 15-minute lane check (goallock-sweep) on linked jobs only, says once when a lane stalls, never starts or
// ends, and hands a job whose lane ended back to where goal_lock verify runs its proof. It only watches: it can't close,
// pause, abandon or change a job's goal (design P6), and it never launches anything.
import fs from 'node:fs';
import path from 'node:path';
import { turnId as mintTurnId } from './goallock.mjs';
import { createGoalLockSweep, laneLineState } from './goallock-sweep.mjs';

// A lane can be tied to a job once its goal is locked, between turns; not while its proof runs or waits for closing.
const LINKABLE = new Set(['oracle_locked', 'waiting_operator_notice', 'turn_ended']);
const ACTIVE = new Set(['dispatched_cli', 'dispatched_manual', 'running_turn']);
const LANE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
const same = (a, b) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/** The lane a v4 brief starts. The brief's own "<LANE>=<OPS>\lanes\<lane>" says it (a turn-2 brief often names the
 *  turn-1 folder); else a brief kept inside a lane folder (<lanes>/<lane>/BRIEF.md) belongs to that folder; else the
 *  documented file name <lane>-brief(.worker).md. Anything else names no lane (null). */
export function laneOfBrief(briefPath, lanesRoot = null, readFile = (p) => fs.readFileSync(p, 'utf8')) {
  const p = String(briefPath ?? '');
  if (!p) return null;
  if (lanesRoot) {
    let text = '';
    try { text = readFile(path.resolve(p)); } catch {}
    const declared = /<LANE>=([^`|\r\n]+)/.exec(text)?.[1]?.trim();
    if (declared) {
      const dir = path.resolve(declared.replace(/^<OPS>/i, path.dirname(path.resolve(lanesRoot))).replace(/\\/g, '/'));
      if (same(path.dirname(dir), lanesRoot) && LANE_NAME.test(path.basename(dir))) return path.basename(dir);
    }
    const dir = path.dirname(path.resolve(p));
    if (same(path.dirname(dir), lanesRoot) && LANE_NAME.test(path.basename(dir))) return path.basename(dir);
  }
  const m = /^(.+)-brief(?:\.worker)*\.md$/i.exec(path.basename(p));
  return m && LANE_NAME.test(m[1]) ? m[1] : null;
}

const minutes = (sec) => Math.max(1, Math.round((sec ?? 0) / 60));
/** The verdict of the current turn's last lane check ('not measured' before its first one). */
export const turnVerdict = (j) => (j?.activeTurn && j.latestSweep?.turnId === j.activeTurn.turnId ? j.latestSweep.verdict ?? 'not measured' : 'not measured');

export function createGoalLockLanes({ goalLock, lanesRoot, now = () => Date.now(), say = () => {}, log = () => {}, onChange = () => {}, sweepOpts = {} } = {}) {
  if (!goalLock) throw new Error('createGoalLockLanes needs a Goal Lock store.');
  if (!lanesRoot) throw new Error('createGoalLockLanes needs the AgentOps lanes folder.');
  const root = path.resolve(lanesRoot);
  const laneName = (dir) => (dir ? path.basename(dir) : '?');
  const changed = () => { try { onChange(); } catch {} };
  const tell = (text) => { try { say(text); } catch {} };
  const note = (k, d) => { try { log(k, d); } catch {} };

  // Ends the current lane turn and parks the job where goal_lock verify (or the next link) picks it up. Resumes a move
  // left half done (turn_ended). Only these two journal steps; the goal is never touched.
  function endTurn(job, outcome, lastProgressLine = null) {
    let j = job;
    if (ACTIVE.has(j.state)) j = goalLock.transition(j.id, 'turn_ended', { type: 'turn.ended', actor: 'goallock-lanes', data: { turnId: j.activeTurn?.turnId ?? null, outcome, laneDir: j.activeTurn?.laneDir ?? null, lastProgressLine } });
    sweep.unwatchLane(j.id); // no lane works on it now, whatever the next step does
    if (j.state === 'turn_ended') j = goalLock.transition(j.id, 'waiting_operator_notice', { type: 'job.parked_notice', actor: 'goallock-lanes', data: { reason: 'turn_ended', outcome } });
    return j;
  }

  // A lane end recorded but not parked (the park step failed): the lane check no longer sees such a job (it has no
  // lane), so it is finished here, at boot and before every full check.
  function resumeParked() {
    for (const j of goalLock.listJobs()) {
      if (!j || j.corrupt || j.state !== 'turn_ended' || !j.lastTurn?.laneDir) continue;
      try {
        endTurn(j, j.lastTurn.outcome ?? 'ended');
        changed();
        tell(`Goal Lock ${j.id}: lane ${laneName(j.lastTurn.laneDir)}'s end is now recorded. goal_lock verify runs the proof.`);
      } catch (e) { note('goallock_lane_error', { jobId: j.id, error: String(e?.message ?? e) }); }
    }
  }

  function onAlert(alert) {
    note('goallock_lane_alert', { jobId: alert.jobId, turnId: alert.turnId ?? null, kind: alert.kind, previous: alert.previousVerdict ?? null });
    const job = goalLock.getJob(alert.jobId);
    if (!job) return;
    // An alert about a turn the job no longer has (a link replaced it meanwhile) acts on nothing.
    if (alert.turnId && job.activeTurn && job.activeTurn.turnId !== alert.turnId) return;
    const lane = laneName(job.activeTurn?.laneDir ?? alert.lanes?.[0]);
    const row = alert.row ?? {};
    const last = row.lastProgressLine ? String(row.lastProgressLine).slice(0, 120) : '';
    if ((alert.kind === 'ended' || alert.kind === 'crashed') && (ACTIVE.has(job.state) || job.state === 'turn_ended')) {
      try {
        endTurn(job, alert.kind, row.lastProgressLine ?? null);
      } catch (e) {
        const error = String(e?.message ?? e);
        note('goallock_lane_error', { jobId: job.id, error });
        const now2 = goalLock.getJob(job.id);
        if (now2 && ACTIVE.has(now2.state)) {
          // Nothing recorded (e.g. a locked journal): keep watching, and the next check alerts and tries again.
          sweep.forgetVerdict(job.id, alert.turnId ?? null);
          tell(`Goal Lock ${job.id}: lane ${lane} ${alert.kind === 'ended' ? 'ended' : 'stopped'}, but the job could not be moved (${error.slice(0, 160)}); the next lane check tries again.`);
        } else {
          // The end is recorded, only the park step failed: resumeParked finishes it.
          sweep.unwatchLane(job.id);
          tell(`Goal Lock ${job.id}: lane ${lane} ${alert.kind === 'ended' ? 'ended' : 'stopped'} and its end is recorded, but the job could not be parked yet (${error.slice(0, 160)}); the next lane check finishes it.`);
        }
        return;
      }
      changed();
      if (alert.kind === 'crashed') {
        tell(`Goal Lock ${job.id}: lane ${lane}'s process is gone and its PROGRESS.log does not end with a closing line, so its work stopped. Look at the lane, then link a new one or run goal_lock verify.`);
      } else {
        // A bare closing word is the lane's own last line; a closing STATE followed by silence is read from the files
        // only (the lane's final message is not visible to Jarvis), so it is said as what was measured.
        const st = laneLineState(row.lastProgressLine);
        const after = /^measured:(?:dead|pid-reused)$/.test(String(row.pidAlive ?? '')) ? 'then its process ended' : 'then nothing written for at least 15 minutes';
        const how = st.final || !last ? (last ? ` ("${last}")` : '')
          : st.closing ? ` (its last line "${last}", ${after})`
          : ` (HANDOFF.md written after its last line "${last}", ${after})`;
        tell(`Goal Lock ${job.id}: lane ${lane} finished${how}. goal_lock verify runs the proof.`);
      }
      return;
    }
    if (alert.kind === 'stalled') tell(`Goal Lock ${job.id}: lane ${lane} has written nothing to its PROGRESS.log for ${minutes(row.progressAgeSec)} minutes${last ? ` (last line: "${last}")` : ''}.`);
    else if (alert.kind === 'unadopted') tell(`Goal Lock ${job.id}: lane ${lane} has not started: no PROGRESS.log line naming it since it was linked ${minutes((now() - (job.activeTurn?.startedAt ?? now())) / 1000)} minutes ago${fs.existsSync(job.activeTurn?.laneDir ?? '') ? '' : ', and its folder does not exist'}. If the name is wrong, goal_lock link ties the right lane.`);
    else if (alert.kind === 'paused') tell(`Goal Lock ${job.id}: lane ${lane} stopped and waits for answers ("${last}"); it goes on once they are in ANSWERS.md in its folder.`);
    else if (alert.kind === 'collision') tell(`Goal Lock ${job.id}: two lanes claim the same turn (${(alert.lanes ?? []).map(laneName).join(', ')}).`);
    changed();
  }

  const sweep = createGoalLockSweep({ goalLock, lanesRoot: root, now, onlyLinked: true, onAlert, beforeSweepAll: resumeParked, onError:(e, jobId) => note('goallock_lane_error', { jobId, error: String(e?.message ?? e) }), ...sweepOpts });

  function laneDirOf(lane) {
    const s = String(lane ?? '').trim();
    if (!s) throw new Error('goal_lock "link" needs lane: the lane\'s name (its folder under the AgentOps lanes folder).');
    if (/[\\/]/.test(s)) {
      const dir = path.resolve(s);
      if (!same(path.dirname(dir), root)) throw new Error(`A lane is a folder right under the AgentOps lanes folder (${root}); ${s} is not.`);
      return dir;
    }
    if (!LANE_NAME.test(s)) throw new Error(`"${s}" is not a lane name (letters, digits, dot, dash, underscore).`);
    // The folder's own name when it exists in another case, so the "[<lane>]" PROGRESS tag and the view agree with it.
    try { const real = fs.readdirSync(root).find((n) => n.toLowerCase() === s.toLowerCase()); if (real) return path.join(root, real); } catch {}
    return path.join(root, s);
  }

  /** Ends a linked lane's turn on an explicit operator step (verify, or linking another lane), after a fresh check.
   *  Refused while that check measures the lane working and its last line closes nothing. Returns the parked job. */
  async function release(jobId, reason) {
    let job = goalLock.getJob(jobId);
    if (!job || !ACTIVE.has(job.state) || !job.activeTurn?.laneDir) return job;
    let fresh = null;
    try { fresh = await sweep.sweepJob(job.id); } catch (e) { note('goallock_lane_error', { jobId, error: String(e?.message ?? e) }); }
    job = goalLock.getJob(jobId);
    if (job.state === 'turn_ended') { job = endTurn(job, job.lastTurn?.outcome ?? 'ended'); changed(); }
    if (!ACTIVE.has(job.state)) return job; // the fresh check found the lane ended and handed the job back
    // The check just made decides (it is journaled only on a change, so the journal may hold an older line).
    const turnId = job.activeTurn?.turnId;
    const row = fresh && fresh.turnId === turnId ? fresh : (job.latestSweep?.turnId === turnId ? job.latestSweep : null);
    const st = laneLineState(row?.lastProgressLine ?? '');
    if ((row?.verdict ?? 'not measured') === 'alive' && !st.closing) throw new Error(`Job ${jobId} already has lane ${laneName(job.activeTurn.laneDir)} working on it (a fresh lane check: alive, it wrote in the last 15 minutes); a job has one lane at a time, until that lane ends.`);
    const parked = endTurn(job, reason, row?.lastProgressLine ?? null);
    changed();
    return parked;
  }

  /** Ties a lane to a job as its next turn and checks it at once. Returns the job, the first check's row and notes. */
  async function link(jobId, { lane, origin = 'unknown', briefSha256 = null } = {}) {
    let job = goalLock.getJob(jobId);
    if (!job) throw new Error(`No Goal Lock job found with id "${jobId}".`);
    if (job.corrupt) throw new Error(`Job ${jobId} is read-only (its journal is damaged).`);
    if (!ACTIVE.has(job.state) && !LINKABLE.has(job.state)) throw new Error(`Job ${jobId} is ${job.state}: a lane can be tied to it only once its goal is locked, and not while its proof runs or waits for closing.`);
    const laneDir = laneDirOf(lane);
    // One lane works on one job: a lane another open job holds is refused (its end would end both).
    const holder = goalLock.listJobs().find((j) => j && j.id !== job.id && !j.corrupt && ACTIVE.has(j.state) && j.activeTurn?.laneDir && same(j.activeTurn.laneDir, laneDir));
    if (holder) throw new Error(`Lane ${laneName(laneDir)} is already tied to ${holder.id}; a lane works on one job at a time, until it ends.`);
    if (ACTIVE.has(job.state)) job = await release(job.id, 'replaced');
    if (job.state === 'turn_ended') job = goalLock.transition(job.id, 'waiting_operator_notice', { type: 'job.parked_notice', actor: 'goallock-lanes', data: { reason: 'next_lane' } });
    const n = (Number(/\.t(\d+)$/.exec(job.lastTurn?.turnId ?? '')?.[1]) || 0) + 1;
    const at = now();
    job = goalLock.transition(job.id, 'dispatched_manual', { type: 'turn.dispatched', actor: 'goallock-lanes', data: { turnId: mintTurnId(job.id, n), origin: String(origin).slice(0, 60), laneDir, briefSha256, dispatchedAt: at } });
    sweep.watchLane(job.id, { laneDir });
    const row = await sweep.sweepJob(job.id);
    changed();
    const notes = [];
    if (!fs.existsSync(laneDir)) notes.push('Its folder does not exist yet; the check starts when it appears.');
    else {
      try {
        const m = fs.statSync(path.join(laneDir, 'PROGRESS.log')).mtimeMs;
        if (m < at - 1000) notes.push(`Its PROGRESS.log was last written before this link (${Math.round((at - m) / 60_000)} min ago), so what is in it counts only from its next line.`);
      } catch {}
    }
    return { job: goalLock.getJob(job.id), row, notes };
  }

  /** Boot: watch every linked lane (a folder not there yet is waited for), catch up missed checks, arm the 15-minute check. */
  async function start() {
    for (const j of goalLock.listJobs()) {
      if (!j || j.corrupt || !ACTIVE.has(j.state) || !j.activeTurn?.laneDir) continue;
      try { sweep.watchLane(j.id, { laneDir: j.activeTurn.laneDir }); } catch (e) { note('goallock_lane_error', { jobId: j.id, error: String(e?.message ?? e) }); }
    }
    return sweep.start(); // runs resumeParked first (beforeSweepAll)
  }

  return { sweep, link, release, start, stop: () => sweep.stop(), laneOfBrief: (p) => laneOfBrief(p, root) };
}
