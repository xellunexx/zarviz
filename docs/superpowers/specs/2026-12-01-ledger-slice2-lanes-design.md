# Ledger slice 2 — lanes and step wiring — implementation spec

Date: 2026-12-01, 16:30. Status: **confirmed by two operator commands (both `#`-prefixed, same session)**:
1. "I want the ledger to keep full track of any agent that has, is working, or u plan to delegate to" (16:22).
2. "when more than one agent is working on a job — i want all 4 sanctioned sessions wired into the active STEP
   of the TO-DO" (16:24).
The standing order is the full loop: design, test, deploy, commit, release, show. Built on `jarvis/ledger-integration`
on top of slice 1 (`cb19320`). Implements sections 4.2 (Lane, Work item, Notification), 6 (probes), 8
(follow-through) of the master design. The decision flow (section 7) is NOT in this slice.

## Scope of this slice

1. **Lane registry, full lifecycle.** `planned` (delegation prepared through a Jarvis tool, before launch),
   `running/idle/waiting-input/blocked/finished/failed/quota-limited/stale-process/orphaned/unknown` as in 4.2,
   plus adopted history: lanes that ran before the registry existed are adopted once from the evidence that
   survives (Jarvis agent folders, `~/agentops/runs`, `~/.claude` session files), class `unverified` where the
   outcome was not measured. Lane id = `kind:ownid` (`jarvis-agent:acvt`, `agentops:<run>`, `claude-code:<session>`,
   `manual:<name>`), so re-registering is a no-op.
2. **Work items with steps.** `item.opened/status/owner/closed` per 4.2. The visible to-do (plan_steps) writes
   its steps as items: step status mirrors item status; an agent's "done" moves an item to `verifying`, never
   `done` (measured evidence or the operator's word only).
3. **Step wiring.** A step carries its lanes (up to 4 parallel sanctioned sessions). `item.owner` records each
   lane wired to the item, one event per lane; the active step's lanes render in the visible to-do card and in
   `lane_status`.
4. **Exactly-once notifications.** Key = lane id + terminal state + evidence fingerprint. `notify.queued` is
   written when the transition is first seen; `notify.delivered` when newsDesk actually posts it. A restart
   neither repeats nor loses: the marks are in the journal. Delivery itself still goes through the existing
   newsDesk; the ledger holds the dedupe truth.
5. **Probes** (read-only, no network): internal agents manager (in-process), AgentOps runs folder, Claude Code
   session files, process liveness by pid+start-time. Codex/Devin-app adapters: not measured, deferred per 6.

## Event schema additions (ledger.mjs)

- TYPES += `item.opened`, `item.status`, `item.owner`, `item.closed`, `lane.registered`, `lane.observed`,
  `lane.ended`, `lane.adopted`, `notify.queued`, `notify.delivered`.
- Base validator: `project` may be `null` for `lane.*` and `notify.*` events (a lane can be unassigned);
  optional `item` and `lane` id fields admitted on any event (null or id string). Everything else unchanged:
  strict keys, 8 KB cap, scrubbed texts.
- `lane.registered` data: `{lane, kind, title, launchedBy, where{dir,project|null}, process{pid,startedAt}|null,
  item|null, parent|null, engine|null, model|null}` — small texts capped, no command lines, no tokens.
- `lane.observed` data: `{lane, state, detail{}}` or `{lane, same:true}`; anti-stale rule identical to
  project.observed (per source, newest ev.at wins, late writes dropped).
- `lane.ended` data: `{lane, state(finished|failed|quota-limited|stopped), evidence}` — terminal; a later
  observation for an ended lane is kept in the journal, changes nothing, counted late.
- `lane.adopted` data: as registered, plus `adoptedFrom` (the evidence pointer); class at best `unverified`.
- `item.opened` data: `{item, title, stepKey|null, project, doneWhen|null}`; `item.status` data:
  `{item, status, evidence|null}`; `item.owner` data: `{item, lane, on(bool)}`; `item.closed`:
  `{item, status(done|cancelled), evidence}`.
- `notify.queued` data: `{key, kind, lane, subject, fingerprint}`; `notify.delivered` data: `{key}`.
- Fold: `state.lanes`, `state.items`, `state.notifications` alongside `state.projects`; counts/rejected shared.
  Duplicate `lane.registered` for an existing id: ignored (idempotent), not rejected. Terminal-state regression
  (finished -> running): refused and counted — terminal states are no-op per the AgentOps hardening canon.

## lanes.mjs (new module, mirrors projects.mjs shape)

`createLanes({ ledger, agentsManager, newsDesk, enabled, now, log })` → `{ tools, reconcile, liveLine,
recordPlan, laneStarted, laneFinished, notifyPending }`.
- `reconcile()`: probe all four sources, write `lane.observed` only on change (same-compression like projects),
  detect terminal transitions → `lane.ended` + `notify.queued`. Bounded cycle, one log line, never throws into
  the caller.
- Hooks: `laneStarted(agent)` / `laneFinished(agent, outcome)` called from agents.mjs choke points (start
  ~:341, finish ~:561, stop ~:596 — verify at edit time); wrapped so a ledger failure never blocks a request.
- `recordPlan(steps)`: the plan_steps tool's steps become items; steps may carry `lanes: [...]` (≤4, enforced);
  wiring writes `item.owner` per lane. plan_steps rendering gains a lane suffix per step.
- Adoption: first run with an empty lanes table scans agent folders + agentops runs + claude sessions once,
  writes `lane.adopted` per found lane (ended, outcome unverified unless measured evidence exists).
- `lane_status` tool: full view grouped by state — live lanes first, then waiting/blocked, then recent terminal;
  each line: id, title, state, age, item it serves. Honest "not measured" where the design says so.
- Live line: one line for the live-state block, count by state.

## Wiring (sidekick.mjs)

Mirror the projects block: create lanes after the ledger, push tools, reconcile at launch + on the 15-minute
cycle alongside projects.reconcile, hooks passed into the agents manager creation. All behind the same
`ledger` setting; ledger off or broken ⇒ today's exact behaviour.

## Tests (test-first, test/ledger-lanes.test.mjs)

1. Schema: each new type round-trips validation; unknown fields refused; lane events may carry null project;
   project events still require one.
2. Fold: registered → observed → ended lifecycle; duplicate registration idempotent; terminal regression refused;
   late observation dropped.
3. Exactly-once: queue+deliver, refold, no requeue for same key+fingerprint; new fingerprint requeues.
4. Items: opened → wired lanes (5th lane refused) → verifying on agent-done, done only with evidence or operator.
5. Kill-restart: fold from journal reproduces lanes/items/notifications after simulated crash.
6. Reconcile with fake probes: change-only compression (second identical scan writes "same").
Then the full sidecar suite must stay green.

## Where the work stands (16:35, Devin lane)

- This spec landed before implementation. Implementation had not yet begun when the session hit its context
  ceiling; the slice-1 baseline is green (all 5 ledger test files pass, measured this session).
- Next step: implement test-first in this order — schema in ledger.mjs, lanes.mjs, hooks, wiring, then the
  tests above, run the full suite, ask the operator's commit approval, build release, deploy, show.

## Boundaries reaffirmed

No lane adapter ever types, pastes or clicks into sessions. No secrets, no command lines, no file names from
dirty trees. Probe failures never destroy state. Nothing here fetches, deploys, stops or deletes.

## Operator ruling after the independent review (2026-12-01, 19:14)

Stop notifications: the operator approved the implemented rule. Stop events caused by the operator's own press or
words, including refusing a start, are not announced because the operator already knows they caused them. Assistant,
system and unknown-cause stops are announced exactly once. This records the approval the re-review required before
commit.
