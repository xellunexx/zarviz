// Goal Lock rows for the panel's "Locked projects" tab: one row per job, newest activity first, with the goal, its
// proof, the last proof result, and which card (if any) is waiting for Xel. Pure: no store, no clock of its own.
const TERMINAL = new Set(['closed', 'abandoned']);
export const GOAL_CARD_LABELS = { goal_lock: 'Lock this goal', goal_change: 'Change the goal', closeout: 'Close the job', pause: 'Pause the job', resume: 'Resume the job', abandon: 'Abandon the job' };

function stateLabel(j) {
  const ran = !!j.acceptance?.lastRunAt;
  const passed = ran && !!j.goal?.oracle?.sha256 && j.acceptance.passedForOracleSha === j.goal.oracle.sha256;
  switch (j.state) {
    case 'grilling': return 'Waiting for you to lock the goal';
    case 'oracle_locked': return 'Goal locked · work in progress';
    case 'waiting_operator_notice': return ran && !passed ? 'Proof failed · work continues' : 'Waiting';
    case 'accept_running': return 'Running the proof';
    case 'awaiting_closeout_card': return 'Proof passed · waiting for you to close';
    case 'paused': return 'Paused';
    case 'closed': return 'Closed';
    case 'abandoned': return 'Abandoned';
    default: return j.state.replace(/_/g, ' ');
  }
}

/** jobs: goalLock.listJobs(); waiting: [{ cardId, jobId, kind, onScreen }] (never nonces). */
export function goalJobRows(jobs, { waiting = [], fmtWhen = (ms) => new Date(ms).toISOString() } = {}) {
  return [...(jobs ?? [])]
    .filter(Boolean)
    .sort((a, b) => (TERMINAL.has(a.state) - TERMINAL.has(b.state)) || ((b.updatedAt ?? 0) - (a.updatedAt ?? 0)))
    .map((j) => {
      const o = j.goal?.oracle ?? null;
      const card = waiting.find((c) => c.jobId === j.id) ?? null;
      const ran = !!j.acceptance?.lastRunAt;
      const passed = ran && !!o?.sha256 && j.acceptance.passedForOracleSha === o.sha256;
      return {
        id: j.id,
        slug: j.slug || j.id,
        state: j.state,
        label: j.corrupt ? `Read-only: ${j.corruptStatus ?? 'journal corrupt'}` : stateLabel(j),
        goal: o?.goalSentence ?? null,
        command: o?.command ?? null,
        expected: o?.expected ?? null,
        cwd: o?.cwd ?? null,
        accept: ran ? { passed, exitCode: j.acceptance.lastExitCode ?? null, when: fmtWhen(j.acceptance.lastRunAt) } : null,
        card: card?.kind ?? null,
        cardLabel: card ? GOAL_CARD_LABELS[card.kind] ?? card.kind : null,
        onScreen: !!card?.onScreen,
        // A passed job whose card was lost on restart: "Show card" re-issues it.
        canShow: !j.corrupt && (!!card || j.state === 'awaiting_closeout_card'),
        terminal: TERMINAL.has(j.state),
        failed: ran && !passed && !TERMINAL.has(j.state),
        updated: j.updatedAt ? fmtWhen(j.updatedAt) : null,
      };
    });
}
