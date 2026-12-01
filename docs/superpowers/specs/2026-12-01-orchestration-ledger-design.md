# Jarvis orchestration ledger — design proposal

Date: 2026-12-01. Status: **approved by the operator on 2026-12-01 ("Build on main"), for this design and for the
slice in section 14 only.** The audit behind every "today" statement (what exists, what was measured on the
operator's machine) is kept outside the repository, because it names local paths, processes and other projects.

## 1. Intent

Jarvis loses follow-through because the state of the work lives in conversation memory, prose skills and one-off
polling agents. The fix is a mechanism, not more instructions: **one canonical, durable record of projects, work
items, lanes, decisions and evidence, plus an ordered decision flow that code enforces.** Any panel or box is a view
over that record.

**Goals.** After a kill and restart Jarvis rebuilds what is open without being reminded. Every fact says how it is
known and how old it is. Sessions you start by hand are seen as far as the machine allows. The lane that already
owns work keeps it unless evidence says otherwise. Duplicates are surfaced. Each completion, question, failure,
timeout and quota block reaches you exactly once.

**Non-goals.** A to-do app. Replacing AgentOps, the agents manager or the memory servers. Controlling other tools'
sessions (typing into them, stopping them).

**Anti-goals (it has failed if…).** It becomes one more fragile layer Jarvis depends on; a stale value ever replaces
a newer measured one; it calls work done on an agent's word; it launches or takes over anything because you asked
for a prompt; it stores a secret; it interrupts your typing.

## 2. Constraints taken from the code and your rules

- Sidecar is one Node process (bundled Node v24.22.2), one request at a time; single-instance guard in the shell.
- Every tool that touches files or commands goes through `safety.mjs`, with a test per rule change (AGENTS.md).
- Machine-local data under `~/Jarvis/Data`, private files, never synced (as `jobs.json`).
- Read-only by default; no fetch, deploy, remote access, deletion or process stop without the existing gates.
- No edit before this design is confirmed; nothing "done" without a measured before and after; CHANGELOG in the
  same session; no commit without your approval; no restart or rebuild of the running Jarvis without your say.

## 3. Approaches considered

| | Approach | For | Against |
|---|---|---|---|
| **A** | **Append-only journal of facts and transitions; current state is computed from it; a disposable snapshot for fast start** | Measured here: 4 concurrent writers, 1,200 appends, 0 lost, 0 torn, 0 errors, 339 ms. Nothing is ever overwritten, so a stale writer cannot destroy newer state. The journal *is* the per-project execution ledger and the audit trail. Plain text you can read and I can cite as evidence. Corruption is local to one line | Reading means folding (solved by the snapshot); needs a size policy |
| B | One mutable JSON file per project/item behind a lock file | Easy to open and read | Measured: needs the lock (without it 302–376 of 1,200 updates survive), 24× slower under contention, 204 first-try rename failures to retry, stale-lock handling on every write; whole-object writes need a version check to stop stale overwrites; history has to be logged separately anyway |
| C | SQLite (`node:sqlite`) | Real transactions and queries | A binary file you cannot read or hand-repair; an API whose stability in the bundled Node I did not check; a new kind of dependency in a sidecar bundled to one file. Not measured |
| D | Grow the unmerged `agentmonitor.mjs` into the ledger | Fastest visible result | It stores acknowledged keys only, has no project, item or decision, forgets what it reported on restart, and is unreviewed and unbuilt. It is a good *probe*, not a store |
| E | Use a memory MCP server (claude-mem, knowledge graph, hindsight) as the store | Already running | A second process Jarvis does not own becomes the source of truth: the opposite of "reduce dependence on fragile layers" |

**Recommendation: A.** B–E fail a stated requirement or add risk the measurements do not justify.

## 4. Data model

### 4.1 One event per line

`~/Jarvis/Data/ledger/journal-YYYY-MM.jsonl`, one JSON object per line, at most 8 KB:

```json
{"v":1,"id":"01JE8…","at":1796123456789,
 "actor":{"kind":"probe","id":"git"},
 "type":"project.observed","project":"p_7k2m9x","item":null,"lane":null,
 "ev":{"class":"measured","source":"git","at":1796123456000,"ref":"git:C:/lab/jbuz/jarvis"},
 "data":{"head":"fcbcdc3","branch":"gemini/agent-visual-notifications","dirty":{"modified":0,"untracked":0}}}
```

- `id`: sortable unique id, minted by the writer without coordination. **File order is the order of record.**
- `actor.kind`: `jarvis` | `operator` | `probe` | `agent` | `migration`.
- `ev.class`, how the fact is known: **`measured`** (a probe saw it at `ev.at`), **`inferred`** (derived by a named
  rule from measured facts), **`operator`** (you said it; `ref` points at where), **`unverified`** (someone claimed
  it: an agent's own report, a runner's status field, imported history).
- **`stale` is never written.** It is computed when read: class + age against the source's time-to-live (git 15
  min for active work, process and session registries 2 min; operator statements do not age, they are superseded).
- Event types: `project.declared/updated/observed/archived`, `item.opened/status/owner/closed`,
  `lane.registered/observed/ended/adopted`, `decision.made`, `notify.queued/delivered/acked`,
  `message.prepared/delivered`, `evidence.attached`, `checkpoint`. Unknown types and versions are kept and ignored.

### 4.2 What the fold produces

**Project** — `id` (stable, minted once, never derived from a path); `name`, `aliases`; `roots` (path, role
main/worktree/related); `repo` (remotes with credentials stripped, git common dir); `goals` (each with class);
`measured` (HEAD, branch, upstream, ahead/behind, dirty counts, worktrees with their HEADs, when, class);
`lastLane`; `blockers` and `decisionsNeeded` (derived from open items); evidence pointers.
Identity is **git common directory first, remote URL second, declared path last**, because the audit found this
repository under two paths and a folder name shared by three unrelated things.

**Work item** — `id`, `project`, `goal` (≤ 300 characters), `doneWhen`, `status`, `owner` (one lane), lane history,
`before`/`after` (git or artifact references), `source` (a pointer to the request, not its text).
Status: `proposed → ready → active → verifying → done`, with `blocked`, `waiting-operator`, `failed`, `cancelled`.
**An agent saying "done" moves an item to `verifying`, never to `done`.** `done` needs a measured evidence
reference (a commit, a test output, an artifact) or your confirmation. Transitions outside the table are recorded
as rejected, with the reason, and shown; never applied silently.

**Lane** (an agent, session, CLI or IDE working somewhere) — `id` = kind + the tool's own id
(`jarvis-agent:acvt`, `agentops:agy-20261201-…`, `claude-code:<sessionId>`, `antigravity:<conversation>`,
`manual:<name>`), so registering twice is harmless; `launchedBy` (jarvis/operator/agentops/unknown); `where`
(folder, worktree, resolved project); `process` (pid + start time, the pair that guards against pid reuse);
`item` or `unassigned`; `state` with its own evidence.
States: `running`, `idle`, `waiting-input`, `blocked`, `finished`, `failed`, `quota-limited`, `stale-process`,
`orphaned`, `unknown`. Project flags: `new-commit`, `dirty-repo`, `duplicate-lanes`, `unattributed-commit`.

**Decision** — project, item, trigger, `chosen` (action + lane), `rule` (which ordered rule fired), `reason`,
evidence references, `alternatives` (each with why not), `confidence` (high: operator command or measured live
lane; medium: rests on an inference; low: rests on something unverified), `needsOperator`, the one `question`.

**Notification** — key = subject + kind + fingerprint of the evidence; states queued → delivered → acked.

### 4.3 How a current value is chosen (the anti-stale rule)

- Measurable fields (HEAD, dirty, lane state): the measured observation with the newest `ev.at` wins. An older
  observation that arrives later stays in the journal and changes nothing. If the newest is past its time-to-live
  the value is shown *as stale with its age*. Never measured → shown as inferred/unverified/not measured.
- Intent fields (goal, priority, done-when, which lane owns an item): your newest statement wins; no probe and no
  agent overrides it.
- There are no whole-object writes. An event changes named fields only.

## 5. Ownership and locking

1. **Appends need no lock** and may come from any process (the sidecar; later a small command-line helper for
   registering a session by hand). One `appendFile` call per event, newline-terminated, capped at 8 KB.
2. In practice the sidecar is the writer: agent children keep reporting over IPC as today and the sidecar records.
3. **One owner per work item.** It changes only through a recorded decision or your statement. A second lane in
   the same worktree or on the same item is flagged as a duplicate, never accepted as a quiet co-owner.
4. **The snapshot** (`snapshot.json`: journal file, byte offset, hash of the folded prefix, state) is written by
   the sidecar only, under `ledger.lock` (exclusive create holding pid + start time; taken over only when that
   process is verifiably gone), with unique temp + fsync + rename **and retry on EPERM** (measured need). It is a
   cache: missing, unreadable or not matching the journal → thrown away and refolded.
5. Foreign folders (`~/agentops`, `~/.claude`, `~/.gemini`, project repositories) are read, never written.
6. The journal is never rewritten in place. Monthly files; `checkpoint` events; old months kept (my call: 12 months).

## 6. Refresh and reconciliation

A reconciler in the sidecar, **code only, no model calls** (today 11 of 24 agents exist just to poll):
at startup after the agents manager has loaded; every 15 minutes for projects with an open item or a live lane;
hourly for the rest; on demand before a status view or a decision; and directly from the launch/finish hooks (§8).
A cycle is bounded (5 s per git call, 30 s in all) and logs one line (`ledger_reconcile`: counts, ms, errors).
A probe that fails keeps the last observation, which then ages into stale, and records the error (the
`windows.mjs` pattern).

| Probe | Reads | Yields | Class |
|---|---|---|---|
| git | `git --no-optional-locks rev-parse / status --porcelain=v2 --branch / worktree list --porcelain / remote -v` per root. **No fetch.** | HEAD, branch, dirty counts, worktrees, ahead/behind *as of the last fetch* | measured (the remote side: not measured until you ask for a remote check) |
| Jarvis agents | the agents manager, in process | lane per agent, its state, its ask | measured |
| AgentOps | `~/agentops/runs/*/run.json`, DONE/BLOCKED markers, log tails, pid | lane per run; marker or exit evidence newer than `run.json` wins and the contradiction is recorded | measured; a bare status field: unverified |
| Claude Code | `~/.claude/sessions/<pid>.json` (keys checked first) | every live session, its folder → project, busy/idle | measured; ended sessions: "ended, outcome not measured"; unknown file shape: "not measured (format changed)" |
| Antigravity | conversation file times, presence locks, titles, daemon pid (token never read into the ledger) | a lane exists, its title, last activity | activity: inferred. **Project: not measured** → `unassigned` until you adopt it or a window title suggests it (inferred) |
| Windows | the window registry | hints linking an IDE window to a project | inferred |
| Processes | pid + start time of lanes on record | alive, dead, reused pid | measured; identity unreadable → "alive, unverified", and no cleanup ever acts on that |
| Codex, Devin app | — | — | not measured (adapters deferred) |

State rules: `running` = alive and recent activity; `idle` = alive, quiet; `waiting-input` = an agent's pending ask,
or blocked evidence; `finished` = an agent's result, exit 0 or a DONE marker; `failed` = non-zero exit or the
agent's failure; `quota-limited` = the existing classifier (`limits.mjs`) on the lane's own error text;
`stale-process` = alive, no output past the threshold; `orphaned` = alive with its launcher gone, or a record whose
process identity no longer matches. `new-commit` = HEAD changed since the last observation, attributed to the lane
active in that worktree (inferred) or flagged `unattributed-commit`. `duplicate-lanes` = two or more live lanes
resolving to one project, graver for one worktree or one item; raised once per distinct set of lanes.

A lane with no item is listed as unassigned; Jarvis asks once which item it serves (or none) and never invents one.

## 7. Decision flow

`decide(state, trigger)` is a pure function with ordered rules; the first that applies wins and the candidates the
later rules would have chosen are recorded as alternatives.

1. **Your direct command this turn** (a named lane or tool, stop, redirect): obeyed and recorded.
2. **Safety and approval gates** (the `safety.mjs` classes, the in-house edit gate, the Claude Code start question,
   remote/deploy/delete gates): the action becomes "ask for approval".
3. **Lane continuity**: if a live or resumable lane owns the item (or the project, for work with no item yet),
   continue there: steer a Jarvis agent; for a lane Jarvis does not control, prepare one message (§8) or wait.
   Continuity is broken only by evidence: the lane failed, is quota-limited, stale past the threshold, orphaned or
   cannot do what is needed, or you redirected it.
4. Capability, then 5. cost and quota, then 6. where the context already is, then 7. risk (a dirty tree or an
   existing duplicate means no second writer in that worktree).

**Launch gate.** Starting an agent, starting Claude Code, opening Antigravity, running a CLI policy, scheduling a
job, steering or resuming a lane are *launch-class* actions. The tools for them ask `decide()` first and refuse
when another lane owns the work ("Not started: lane X owns this, evidence …"), the way `holdAfterLaunch` already
refuses tools after a launch.

**A request for a prompt is a request for text.** Each request gets a mandate before tools run: `answer`,
`artifact` (a prompt, plan, brief or message to write), `act`, `delegate`. Under `artifact` the launch-class tools
are refused for that request; the only follow-up is one question ("Written. Start it, or leave it with you?").
The mandate comes from a tool-less side call with a strict reply, the mechanism `sidelane.mjs` already uses, and
**"not sure" means ask one precise question**. Today the opposite is written into a learned skill
(`continuous-orchestration` step 1); that skill gets rewritten to point at the ledger tools.

Every decision is a `decision.made` event with the fields in §4.2. Low confidence, or two candidates tied inside
one rule → one question, nothing started.

## 8. Follow-through

- **Written at the choke points that exist**: agent start, finish, start-question answer and stop
  (`agents.mjs:341`, `:561`, `:473`, `:596`), scheduled runs (`sidekick.mjs:3601`), the resume question (`:3202`),
  request begin/end (`inflight.mjs`). Every hook is wrapped: a ledger failure never blocks a request.
- **After a restart**: fold, reconcile, then one grouped report of what changed while Jarvis was away (finished,
  blocked, failed, unknown). Completions during downtime are reported once, not swallowed.
- **Exactly one notification**: the key and its delivered mark are in the journal, so a restart neither repeats nor
  loses it. A new notification for the same subject only when its evidence fingerprint changes. Delivery goes
  through the existing `newsDesk`, which already waits until you are not typing, talking or being asked something.
  Low-severity items (stale) are batched.
- **Never into your sessions**: no lane adapter can type, paste or click. For a lane Jarvis does not control the
  action is `message.prepared`: one complete message written to `~/Jarvis/Data/ledger/outbox/`, shown to you with
  Copy. If you tell Jarvis to use an active session, that one message is delivered once; its hash is recorded and
  a second delivery to the same lane is refused.

## 9. Integration boundaries

- The journal is the only source of truth. Memory servers may receive pointers ("project X: see the ledger")
  through the existing write-through; nothing is read back from them as fact.
- `projectmap.mjs` stays what it is (knowledge about Jarvis's own tree); the Jarvis project record points at it.
- AgentOps is read when present and not required. `agentmonitor.mjs`, if you merge that branch, becomes the
  AgentOps and classification probe; its notification bookkeeping moves onto the journal.
- With the ledger switched off or unreadable, Jarvis behaves exactly as it does today.

## 10. Safety and privacy

Read-only probes; no network. Never stored: command lines, tokens (the Antigravity daemon file holds one),
`.credentials.json`, key files, `secrets.json`, `.env`, URL credentials; every event passes the existing scrubber
(`selfedit.mjs` `scrubAuditText`) before it is appended. Dirty state is stored as counts, not file names (a
project folder can hold other people's documents). Goals are capped at 300 characters; requests are pointers.
Cleanup applies only to processes Jarvis launched and can prove by pid + start time, through the existing stop
path; the first phases stop nothing. Files private, never synced.

## 11. Failure modes

| Failure | What happens |
|---|---|
| Crash in the middle of an append | A torn last line: skipped, counted, shown in the status view; the next append starts on a fresh line |
| Crash after an append, before the snapshot | Snapshot is behind: fold from its offset |
| Snapshot corrupt or edited by hand | Discarded, full refold |
| Garbage line in the middle, or a hand edit | That line skipped and reported; valid hand-written events are accepted |
| Two writers | Appends are safe; only the lock holder writes the snapshot |
| Clock jumps | Order comes from the file; times are compared only within one source |
| Pid reused | Identity is pid + start time |
| A probe times out or a tool changes its file format | Last value kept and aged to stale; "not measured (reason)" |
| Runner status contradicts its markers | Newer evidence wins, contradiction recorded |
| A folder moves | Matched by git common dir or remote; a new root is proposed as an alias and confirmed once |
| The journal grows | Monthly files, checkpoints, a measured size test |
| The ledger itself is broken | Jarvis runs as today; one line says the ledger is unavailable |

## 12. Migration, rollout, rollback

- **Phase A (the slice, §14)**: journal, fold, snapshot, git probe, project registry, a read-only status view.
  Nothing else changes behaviour.
- **Phase B**: lane probes (Jarvis agents through the hooks, AgentOps, Claude Code sessions, Antigravity as far as
  measurable), reconciliation, duplicate and orphan detection, reconstruction after a restart.
- **Phase C**: notifications on the journal through `newsDesk`. The polling "Watch …" agents and jobs become
  unnecessary; you decide when each is retired.
- **Phase D**: the decision engine, the launch gate and the request mandate; the `continuous-orchestration` skill
  rewritten to use them.
- **Phase E, separate fixes the audit found**, each its own change with its own before and after: per-record
  isolation and atomic writes in `agents.mjs`; unique temp and keep-aside in `inflight.mjs`; rename retry in
  `store.mjs`; a process id in agent records.
- **Backfill**: one import with actor `migration`, class `unverified` until re-measured. Projects come from the
  git roots already seen (agents' project folders, AgentOps `projectDir`, live session folders). **No work item is
  invented**: you get one grouped question listing the lanes found.
- **Rollback**: a `ledger` setting switched off makes every hook and tool a no-op; no other store's format changes
  in phases A to D; the ledger folder can stay or be removed by you. Each phase is its own commit, made only after
  your approval, with its CHANGELOG entry in the same session. A release build or restart only on your say.

## 13. Test plan

Fake repositories (`git init` in a temp folder), fixture folders that imitate `~/.claude/sessions`,
`~/agentops/runs` and Antigravity's files, injected clock, pid checker and git runner (the seams the existing
modules already use). Each file run on its own, compared with the 134 of 137 baseline.

| Required test | File (planned) | Failure injected |
|---|---|---|
| Schema validation | `ledger-schema.test.mjs` | unknown type, wrong class, oversize line, bad transition |
| Atomic concurrent writes | `ledger-concurrent.test.mjs` | 8 forked writers; lines at the 8 KB cap; 0 lost, 0 torn required |
| Corruption and partial-write recovery | `ledger-recovery.test.mjs` | the last line cut at every byte; garbage mid-file; corrupt and hand-edited snapshot |
| Restart recovery | `ledger-restart-sidecar.test.mjs` | real sidecar killed between append and snapshot, then restarted |
| Stale-state reconciliation | `reconcile.test.mjs` | clock advanced past each time-to-live; a failing probe |
| Duplicate-lane detection | `lanes-duplicate.test.mjs` | two sessions in one worktree; two worktrees of one repository; same set twice → one flag |
| Externally launched session registration | `lanes-external.test.mjs` | a session file with unknown keys; a dead pid; a reused pid |
| Lane-continuity decisions | `decide.test.mjs` | table of states: live owner, failed owner, quota, redirect, tie → question |
| Completion and blocked detection | `lanes-state.test.mjs` | `run.json` "stopped" with a later DONE marker (the real case found today); BLOCKED marker; exit code |
| Stale write does not overwrite newer state | `ledger-stale-write.test.mjs` | an older observation appended after a newer one; a snapshot older than the journal |
| Exactly one notification | `ledger-notify.test.mjs` | restart between queued and delivered; completion while down; unchanged evidence re-seen |
| Dirty repository, conflicting human edits | within `reconcile` and `ledger-recovery` | modified + untracked files; a hand-changed journal line |
| The launch gate and the prompt mandate | `mandate.test.mjs`, `safety.test.mjs` case | "write me a prompt for X" never reaches a launch tool |

## 14. The smallest vertical slice

**"Ask Jarvis for a project's status and get measured facts with their age, surviving a kill."** It runs the whole
spine once (write → probe → reconcile → fold → view → restart) and touches no launch path.

- New: `showcase/tauri/sidecar/ledger.mjs` (journal, schema, fold, snapshot), `gitprobe.mjs`, the test files for
  rows 1–5 and 10 above.
- Edited: `sidekick.mjs` (create the ledger, the 15-minute reconcile, one live-state line; about 20 lines),
  `tools.mjs` (`project_status`, read-only; `project_register`, which needs your own words), `safety.mjs` plus a
  `safety.test.mjs` case (the probe's git commands classified as read-only on a registered root),
  `toolschema.test.mjs`, `CHANGELOG.md`.
- Done when, each measured: (1) 8 concurrent writers lose nothing; (2) a test sidecar killed mid-write comes back
  with the same projects; (3) `project_status` for two real repositories on the machine matches `git` run by hand at that
  moment; (4) the same view 20 minutes later, with the probe blocked, shows the values as stale with their age;
  (5) an older observation written late changes nothing; (6) every other test file passes or fails as on the base.
- Not in the slice: lanes, notifications, decisions, any change to how agents start.

## 15. What a status view looks like

The audit produced two real views (the Jarvis repository and a second project) from that day's measurements; they
stay with the audit. The shape, with made-up values:

```
PROJECT Example                                             refreshed 13:10, measured (previous look: 12:59)
Roots    D:workexample (main checkout) + 2 worktrees
Remote   origin github.com/someone/example
Git      feature/x @ 04ee684 (committed 13:05:14), 9 ahead of its upstream as of the last fetch
         5 untracked, 0 modified
         since 12:59: HEAD 93a151d → 8cfdab3 → 04ee684; 11 modified files → 0
Lanes    agentops  run-1  finished 05:04, exit 0                         measured
         agentops  run-2  "stopped" after 82 s, no output, no DONE marker   outcome UNVERIFIED
Flags    NEW COMMITS, UNATTRIBUTED  no lane on record could have made them
Not measured  who is committing; anything on a remote host
```

Slice 1 produces the Roots, Remote and Git parts and says "not measured" for lanes.

## 16. Calls I made that you can overrule

Journal as JSON lines under `~/Jarvis/Data/ledger/`, monthly files, 12 months kept. Four evidence classes with
staleness computed, not stored. 15 minutes for active work, hourly otherwise. An agent's "done" lands in
`verifying`. Dirty state as counts only. No fetch, ever, without you asking. Children report over IPC and the
sidecar writes. The slice is read-only and registers a project only on your words. The design doc lives outside
the repository until you approve (the brainstorming skill's default is `docs/superpowers/specs/`, which your "no
files changed" rule overrides). No second reviewer read this document; I read it back as the builder myself.

## 17. The decision taken

Asked: which base the slice builds on, `main` @ `6978012` or the unmerged `gemini/agent-visual-notifications` @
`fcbcdc3`. **The operator chose `main`** (2026-12-01). The slice is new files plus a few wired lines, so it stays
independent of that branch and rebases either way; `tools.mjs`, which that branch changes heavily, is not touched.

## 18. Slice 1 as built: where it departs from the text above, and the operator's rulings (2026-12-01)

Where this section and the ones above differ, this one is what was built. Slice 1 is one checkpoint commit on its
own branch. It is not merged.

**Before any merge or integration** (rulings 8, 12 and 13):

- The two tools' registration is reconciled deliberately with the other Jarvis branches, the running-agents /
  AgentOps lane above all. They are defined in `projects.mjs` and `tools.mjs` is untouched, which the operator
  accepted only as branch isolation for this checkpoint.
- An independent review. The author reviewed the diff alone; that was accepted only because the work stays unmerged.
- A run in the real app. Nothing below was measured there.

**The rulings**, in the order the departures were reported:

1. *Tracking takes a trusted press, not words* (sections 14 and 16 say "your own words"). The model can write
   words; it cannot produce a press. Ruling: correct, keep.
2. *The scrubber runs on each text of an event*, and its output is kept only where a secret was removed, so an
   event that is sensitive in one part is still recorded. Run on the whole event it squeezed white space and would
   have rewritten a folder name that has two spaces. Ruling: correct, keep.
3. *Events always go to the newest journal file* (this month's, or a later one if one exists), not to the file for
   the event's own date. Why: state is worked out by reading the files in name order. An event dated in an earlier
   month than the events before it (a clock set back, or an observation carrying an older `ev.at`) went to an earlier
   file, was read before the project it belongs to, and was refused as "no such project". The concurrent-writers
   test found it: 1,200 observations refused. So a file's name says when its first event was written, not that
   every event in it is from that month, and the order of events is the order they were written in. Ruling:
   accepted for this slice.
4. *The snapshot carries a checksum of itself*, so a hand-edited snapshot is ignored and the journal is read
   instead. Ruling: correct, keep.
5. *A look that finds nothing changed is one short "same" line*, not the facts again. Ruling: correct, keep.
6. *Every tracked project is looked at every 15 minutes.* "Hourly otherwise" (section 16) needs lanes and work
   items to tell active from dormant. Ruling: accepted as the slice's boundary; no dormant or hourly behaviour is
   invented before lanes and work items exist.
7. *Tracking a repository again carries on its old record*, after a fresh trusted press. Ruling: correct, keep.
8. *The tools live in `projects.mjs`.* Ruling: see "before any merge" above.
9. *The folder rule (`checkLedgerRoot`) reuses the coding tools' rule.* Ruling: acceptable only if it opens nothing
   beyond the ledger's approved scope; a refusal that speaks of "no coding tool" is to be fixed through the rule
   itself if small; the allowed folders are never widened. Checked before the commit, and it did open more:
   - As first written (the coding tools' rule with no locked folders at all) it let through the second brain's raw
     evidence, the folder holding that evidence, the folder holding Jarvis's checkout and the folder holding
     Jarvis's settings (measured: all four). Now it is the coding tools' rule with the same locked folders, and one
     exception: Jarvis's own program checkout and what is inside it, since looking is not changing. A lock on
     anything else stands, also inside that checkout.
   - It was asked once, about the folder named when tracking began. So naming a harmless worktree had the
     repository's main checkout looked at unasked, and every other worktree too, at every look. Now it is asked
     about every folder git is run in, each time: the folder named, the main checkout that goes on record, each
     worktree. A refused worktree is listed with the reason and not looked into.
   - Its refusals now say "the project ledger does not look there". The coding tools' own words are unchanged.
   All three were fixed test-first, by narrowing only.
10. *`core.fsmonitor` is switched off through git's environment* (`GIT_CONFIG_COUNT`), not with `-c`. Ruling: keep.
    The reason, stated correctly here (the report had it the wrong way round): with no `-c` in the argument list,
    each command the probe runs stays one that `safety.mjs` classes as only looking, and a test holds it to that
    word for word. The cost: git reads that environment setting from version 2.31 on. On an older git a look would
    not switch `core.fsmonitor` off. That is not guarded against yet.
11. *No commit per task.* Ruling: correct. The approval was for this one checkpoint commit, not a standing one.
12. *No independent review.* Ruling: see "before any merge" above.
13. *What was not measured stays said*: no run in the real app, no release build, no Jarvis restart, nothing on
    macOS or Linux, nothing about journal growth over time, and the "Watch …" agents and jobs are not replaced.

