// Goal Lock rows for the panel's "Locked projects" tab: one row per job, newest activity first, with the goal, its
// proof, the last proof result, which card (if any) is waiting for Xel, and what moves the job next. Pure: no store,
// no clock of its own. The goal_lock tool's status says the same words, so Jarvis never guesses what a job waits for.
import { laneLineState } from './goallock-sweep.mjs';

const TERMINAL = new Set(['closed', 'abandoned']);
export const GOAL_CARD_LABELS = { goal_lock: 'Lock this goal', goal_change: 'Change the goal', closeout: 'Close the job', pause: 'Pause the job', resume: 'Resume the job', abandon: 'Abandon the job' };

const proofOf = (j) => {
  const ran = !!j.acceptance?.lastRunAt;
  return { ran, passed: ran && !!j.goal?.oracle?.sha256 && j.acceptance.passedForOracleSha === j.goal.oracle.sha256 };
};
// A goal card the store can raise again after a restart: proposed goal kept, not declined.
const goalCardCanReturn = (j) => j.state === 'grilling' && !!j.goal?.proposed && !j.goal?.proposalDeclined;
const laneOf = (t) => (t?.laneDir ? String(t.laneDir).split(/[\\/]/).filter(Boolean).pop() : null);
// The lane's turn ended and no proof has run since: the proof is what comes next.
const laneDone = (j) => !!j.lastTurn && !j.activeTurn && ['ended', 'crashed'].includes(j.lastTurn.outcome) && !(j.acceptance?.lastRunAt >= (j.lastTurn.endedAt ?? 0));
// The current turn's last lane check; a check of an earlier turn says nothing about this one.
const laneVerdict = (j) => (j.activeTurn && j.latestSweep?.turnId === j.activeTurn.turnId ? j.latestSweep.verdict ?? 'not measured' : 'not measured');
// The lane's last line is a pause (QUESTIONS / BLOCKED): it waits for the operator's answers.
const lanePaused = (j) => !!(j.activeTurn && j.latestSweep?.turnId === j.activeTurn.turnId && laneLineState(j.latestSweep.lastProgressLine).paused);

function stateLabel(j, proofRunning = true) {
  const { ran, passed } = proofOf(j);
  switch (j.state) {
    case 'grilling':
      if (j.goal?.proposalDeclined) return 'Goal card declined · nothing locked';
      return j.goal?.proposed ? 'Waiting for you to lock the goal' : 'No goal card · nothing locked';
    case 'oracle_locked': return 'Goal locked · work in progress';
    case 'dispatched_manual': case 'dispatched_cli': return 'Lane linked · not started yet';
    case 'running_turn': { const v = laneVerdict(j); return v === 'alive' ? 'Lane working' : v === 'stalled' ? 'Lane silent' : lanePaused(j) ? 'Lane waiting for answers' : 'Lane started · activity not measured'; }
    case 'waiting_operator_notice':
      if (laneDone(j)) return j.lastTurn.outcome === 'crashed' ? 'Lane stopped · proof not run yet' : 'Lane finished · proof not run yet';
      return ran && !passed ? 'Proof failed · work continues' : 'Waiting';
    case 'accept_running': return proofRunning ? 'Running the proof' : 'Proof cut off by a restart';
    case 'awaiting_closeout_card': return 'Proof passed · waiting for you to close';
    case 'paused': return 'Paused';
    case 'closed': return 'Closed';
    case 'abandoned': return 'Abandoned';
    default: return j.state.replace(/_/g, ' ');
  }
}

/** What moves a job next and whether a card is expected, in words (who: the operator's name, or "you"). */
export function goalNextStep(j, card = null, who = 'you', { proofRunning = true } = {}) {
  if (!j) return '';
  if (j.corrupt) return 'read-only: its journal is damaged, so nothing can move it';
  if (TERMINAL.has(j.state)) return 'finished; nothing waits';
  const end = `only ${who} can end it: Abandon on the Locked projects tab`;
  if (card?.kind === 'abandon') return `the "Abandon the job" card is waiting for ${who}${card.onScreen ? ' (on screen now)' : ''}; it is raised only from the Locked projects tab`;
  if (card) return `the "${GOAL_CARD_LABELS[card.kind] ?? card.kind}" card is waiting for ${who}${card.onScreen ? ' (on screen now)' : ''}; goal_lock show raises it`;
  const { ran, passed } = proofOf(j);
  switch (j.state) {
    case 'grilling':
      if (j.goal?.proposalDeclined) return `${who} declined its goal card, so nothing is locked and no card exists; ${end} (or start a new job)`;
      if (j.goal?.proposed) return 'its goal card was lost when Jarvis restarted; goal_lock show raises it again';
      return `no goal card exists (the job was made before goal cards were kept across restarts), so nothing is locked; ${end}`;
    case 'oracle_locked': return 'goal locked; no card is expected now. No lane is tied to it, so whether its work moves is not measured (goal_lock link ties one). When the work is done, goal_lock verify runs the proof';
    case 'dispatched_manual': case 'dispatched_cli': return `lane ${laneOf(j.activeTurn) ?? '?'} is linked but has not started (no PROGRESS.log line naming it since the link); no card is expected. If the name is wrong, goal_lock link ties the right lane`;
    case 'running_turn': {
      const lane = laneOf(j.activeTurn) ?? '?', v = laneVerdict(j);
      if (v === 'alive') return `lane ${lane} is working on it (it wrote to PROGRESS.log in the last 15 minutes); the lane check looks every 15 minutes. No card is expected; when the lane ends, goal_lock verify runs the proof`;
      if (v === 'stalled') return `lane ${lane} has written nothing for 30 minutes or more; look at the lane. No card is expected; goal_lock verify runs the proof`;
      if (lanePaused(j)) return `lane ${lane} stopped and waits for answers ("${String(j.latestSweep.lastProgressLine).slice(0, 100)}"); it goes on once they are in ANSWERS.md in its folder. No card is expected`;
      return `lane ${lane} started, but its last lane check measured ${v}, so whether it is working now is not measured; the lane check looks every 15 minutes. No card is expected; when the lane ends, goal_lock verify runs the proof`;
    }
    case 'waiting_operator_notice':
      if (laneDone(j)) return `lane ${laneOf(j.lastTurn) ?? '?'} ${j.lastTurn.outcome === 'crashed' ? 'stopped (its process is gone, no closing line)' : 'finished'}; no card is expected. goal_lock verify runs the proof`;
      return ran && !passed
        ? `the proof failed (exit ${j.acceptance.lastExitCode ?? '?'}); no card is expected. Do the missing work, then goal_lock verify again`
        : 'no card is expected; goal_lock verify runs the proof';
    case 'accept_running': return proofRunning ? 'the proof is running now; no card yet' : 'the proof was cut off (Jarvis restarted while it ran), so nothing is running; goal_lock verify runs it again';
    case 'awaiting_closeout_card': return 'the proof passed; goal_lock show raises its "Close the job" card';
    case 'paused': return `paused; no card waits. ${end}`;
    default: return 'no card is expected in this state';
  }
}

/** jobs: goalLock.listJobs(); waiting: [{ cardId, jobId, kind, onScreen }] (never nonces). */
export function goalJobRows(jobs, { waiting = [], fmtWhen = (ms) => new Date(ms).toISOString(), who = 'you', isProofRunning = () => true } = {}) {
  return [...(jobs ?? [])]
    .filter(Boolean)
    .sort((a, b) => (TERMINAL.has(a.state) - TERMINAL.has(b.state)) || ((b.updatedAt ?? 0) - (a.updatedAt ?? 0)))
    .map((j) => {
      const o = j.goal?.oracle ?? null;
      // Every card waiting for this job: the one on screen first, then one the model may raise, then Abandon.
      const cards = waiting.filter((c) => c.jobId === j.id);
      const card = cards.find((c) => c.onScreen) ?? cards.find((c) => c.kind !== 'abandon') ?? cards[0] ?? null;
      const onScreen = cards.some((c) => c.onScreen);
      const proofRunning = j.state !== 'accept_running' || !!isProofRunning(j.id);
      const { ran, passed } = proofOf(j);
      const terminal = TERMINAL.has(j.state);
      return {
        id: j.id,
        slug: j.slug || j.id,
        state: j.state,
        label: j.corrupt ? `Read-only: ${j.corruptStatus ?? 'journal corrupt'}` : stateLabel(j, proofRunning),
        next: goalNextStep(j, card, who, { proofRunning }),
        cards: cards.map((c) => c.kind),
        goal: o?.goalSentence ?? null,
        command: o?.command ?? null,
        expected: o?.expected ?? null,
        cwd: o?.cwd ?? null,
        accept: ran ? { passed, exitCode: j.acceptance.lastExitCode ?? null, when: fmtWhen(j.acceptance.lastRunAt) } : null,
        card: card?.kind ?? null,
        cardLabel: card ? GOAL_CARD_LABELS[card.kind] ?? card.kind : null,
        onScreen,
        // A card lost on restart comes back on "Show card": a passed job's closeout card, or a goal card not declined.
        canShow: !j.corrupt && !onScreen && (cards.some((c) => c.kind !== 'abandon') || j.state === 'awaiting_closeout_card' || goalCardCanReturn(j)),
        // Any open job can be ended by Xel: the panel raises the trusted Abandon card, only Xel's click decides it.
        canAbandon: !j.corrupt && !terminal && !onScreen,
        terminal,
        failed: ran && !passed && !terminal,
        updated: j.updatedAt ? fmtWhen(j.updatedAt) : null,
      };
    });
}
export { goalCardCanReturn };
