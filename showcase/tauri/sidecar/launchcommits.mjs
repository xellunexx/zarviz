// What a launching tool committed, so its outcome is told truthfully even when the request was cancelled meanwhile.
// Why: on 3 Dec a new message cancelled the request while run_agent_policy was launching lane zuyj1; the launch went
// out (agentops_launch logged), the call was logged "aborted", and the model never learned the lane existed.
//   - A launching tool records its commit (the run or agent it started) against its tool call id, at the moment the
//     side effect exists. loopguard.mjs takes it after the call: a call whose request was cancelled but whose launch
//     was committed is logged "committed-after-abort" with its run id, never "aborted".
//   - Such commits are kept for the next request's live state (sidekick.mjs), told once, so the model knows the lane
//     is running before it launches the same work again.
// In memory only: a commit is also on the lane ledger from its birth (lanes.mjs), which survives restarts.
//   - The post-launch gate (agents.mjs holdAfterLaunch) arms on the commit of the call it wrapped, whichever launching
//     tool made it (independent review, 3 Dec: it armed only for send_agent by name, so after run_agent_policy a
//     command still ran). A dry run or a failed launch records nothing, so it arms nothing.
const commits = new Map(); // tool call id → { tool, runId, lane, at }
const byCall = new WeakMap(); // the call's own context object → its commit (also when it has no tool call id)
const toTell = []; // commits made after their request was cancelled, not told yet
const MAX = 200;

/** A launching tool says what it started, at the moment the side effect exists (a lane that goes on working, an
 *  agent waiting for its Start, a chat opened in another app). ctx: the tool call's context ({ toolCallId, signal }). */
export function recordLaunchCommit(ctx, { tool, runId, lane = null, at = Date.now() } = {}) {
  const c = { tool: String(tool), runId: String(runId), lane: lane ? String(lane) : null, at };
  if (ctx && typeof ctx === 'object') byCall.set(ctx, c);
  const id = ctx?.toolCallId;
  if (id) {
    commits.set(String(id), c);
    while (commits.size > MAX) commits.delete(commits.keys().next().value);
  } else if (ctx?.signal?.aborted) toTell.push(c);
  return c;
}
/** The commit the call with this context made, without taking it (the post-launch gate), or null. */
export function launchCommittedIn(ctx) {
  if (!ctx || typeof ctx !== 'object') return null;
  return byCall.get(ctx) ?? (ctx.toolCallId ? commits.get(String(ctx.toolCallId)) ?? null : null);
}
/** The commit a call made, taken once (loopguard after the call), or null. */
export function takeLaunchCommit(toolCallId) {
  if (!toolCallId) return null;
  const c = commits.get(String(toolCallId)) ?? null;
  commits.delete(String(toolCallId));
  return c;
}
/** A commit whose request was cancelled: kept to be told in the next request's live state. */
export function noteCommittedAfterAbort(c) { if (c) { toTell.push(c); while (toTell.length > MAX) toTell.shift(); } }
/** The lines for the live state, once: each commit is told in one request and then dropped. '' with none. */
export function takeCommittedAfterAbortText() {
  if (!toTell.length) return '';
  const lines = toTell.splice(0).map((c) => `- ${c.tool} launched ${c.runId}${c.lane ? ` (lane ${c.lane})` : ''} although its request was cancelled: the launch had already gone out, so it is running. Check lane_status before starting the same work again.`);
  return `Launched after a cancel (measured):\n${lines.join('\n')}`;
}
/** For tests: forget everything. */
export function resetLaunchCommits() { commits.clear(); toTell.length = 0; }
