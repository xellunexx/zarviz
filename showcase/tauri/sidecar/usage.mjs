// An agent's measured usage as one shape, for the agents manager (agents.mjs pub, its updates and log), the monitor
// (agentmonitor.mjs) and the cards (process-card.js). Why: turns and tokens were counted (aorj, 3 Dec: 1 turn,
// 109,327 in, 114 out) but never published, so the cards said zero; and a turn that failed before the provider reported
// its usage counted as zero tokens, as if it had been measured.
//   completeness: 'none-yet' (no turn has ended), 'complete' (every ended turn reported its usage), 'partial' (some did,
//   some ended without), 'unmeasured' (none did). An unmeasured turn is counted as such, never as zero tokens.
export function usageOf(a) {
  if (!a || typeof a !== 'object') return null;
  const turns = Number(a.turns) || 0, unmeasuredTurns = Number(a.unmeasuredTurns) || 0;
  const completeness = unmeasuredTurns > 0 ? (turns > 0 ? 'partial' : 'unmeasured') : turns > 0 ? 'complete' : 'none-yet';
  return {
    turns, in: Number(a.tokens?.in) || 0, out: Number(a.tokens?.out) || 0, unmeasuredTurns,
    costUsd: typeof a.costUsd === 'number' ? a.costUsd : null, completeness,
  };
}
