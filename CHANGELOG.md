# Changelog

## Unreleased

### Orchestration repair, round 3: provider errors read as events (3 Dec 2026)
Implements `DESIGN-ROUND3.md` (the entry below), which answers the round-3 review's five measured breaks.
- **New `logevents.mjs`** (pure): a pipe's retained tail is read with its structure intact and each line gets a shape
  (blank, control, header, frame, field, payload, prompt, liveness, spinner, prose). A header opens an error event that
  takes its body by structure (indented lines, a payload the lexer accepts, stack frames, fields, the provider's own
  contiguous prose) and ends for good at the first line that is none of those. What is left is work, noise (prompts,
  heartbeats, periodic lines, spinners, terminal control) or an orphan (a headless body: never work). An orphan on one
  pipe is joined to an error on the other only when exactly one fits.
- **`providercondition.mjs`**: `runCondition` judges both pipes and is the one function the live path and the end
  path of `inspectExternalRun` now share. The other pipe's file time counts as recovery only when its last record is
  work. `parseResetAt` takes a reset only from a structured reset field or from a clause that says something becomes
  available: narration on either side of the time, an action or event noun before it, `until` after an action, and a
  stated time already past all yield no reset. New positives: `try again at 5pm`, `21h32m`, `"retry-after": 45`,
  epoch reset fields.
- **`agentmonitor.mjs`**: reads the raw 32 KiB tail of each pipe and reads back (to 256 KiB) when the window starts
  inside a report. The 6-line and 14-line slices no longer decide provider conditions (cards and the blocked and
  timeout checks still use them). The condition view gains `end` and `joined`.
- **Rollback**: `orchestrationRepair.eventReconstruction` and `orchestrationRepair.resetClauses`, each on unless
  false; off restores `d06b027`'s reading (kept in place, tested).
- **One change to the design, by operator decision (3 Dec)**: a blank line ends an event except as a paragraph break
  before more of the provider's own prose. As designed, the reviewer's `a_blank_lines_inside_prose` row flipped from
  current to superseded (advice after a blank line hid a real quota); measured, then changed.
- **Two clarifications of the design**: prose counts as the provider's only while it names no file path (the
  design's own test "Waiting for tests in src/app.test.js" needs it); an event's class takes the first line with an
  error's marks whose wording says one, body lines included.

Measured (Jarvis Node v24.22.2 first, then system Node v22.23.3):
- New tests, both ways: `providercondition.test.mjs` 53 cases (34 fail on `d06b027`, 53 pass now), `agentmonitor.test.mjs`
  31 cases (23 fail on `d06b027`, 31 pass now), new `logevents.test.mjs` (cannot load on `d06b027`: no such module;
  passes now). Same counts on both runtimes. The cases that pass on `d06b027` are the controls and rollback checks.
- The reviewer's five probes, unchanged but for the import path (the guard hook refuses writes in the reviewed
  worktree): 31 rows changed, each an intended one; `a_blank_lines_inside_prose` and every other control did not move.
  Split `Retry-After: 45` rows read `reset-passed` with basis `relative` because the probe looks 5 minutes after a
  45-second reset; they are no longer `superseded`.
- Round-2 probe, round-1 probe, and the 3 Dec lane replays (`replay-ab`, `-ce`, `-d`): no verdict changed.
- Real logs: 128 non-empty tails from 126 runs (126 tails at the design's baseline; two more since). Same 5 Devin
  burst-limit lanes, same class, status and reset basis; no other condition. The baseline harness on the new code
  returns byte-identical rows. Reading and judging all 126 runs: 41 to 57 ms in total; no window needed reading back.
- Whole sidecar suite, file by file with a temp home: 169 files (168 before, plus `logevents.test.mjs`).
  System Node v22.23.3: 168 pass, 1 fail. Jarvis Node v24.22.2, three full runs: 167 pass, 2 fail each time. The
  failure common to every run on both runtimes is `brainsetup-sidecar` (the OneDrive Desktop path), which fails the
  same way on the `d06b027` tree. The second v24 failure is a timing test that differs by run: `cp13-providers`
  (twice, while other suites ran beside it; it failed the same way on the `d06b027` tree in that same loaded run) and
  `screenahead-sidecar` (once, on a quiet machine). Each passes alone on both trees (3 of 3 and 5 of 5), and neither
  loads a module this change touches. A clean 168 of 169 on v24 was not measured in this session.

Still not seen (DESIGN-ROUND3.md §10, unchanged): advice-worded agent prose right after an error; block-buffered
stdout work flushed late; provider advice split across pipes; vendor-log readings supersede by time whatever they
hold; a liveness-worded line that reports work; the clause gates are word classes, not a parser; the only real
provider error on disk is Devin's. Nothing installed, nothing pushed.

### Orchestration repair, round 3: design only, no code (3 Dec 2026)
The round-3 review (`round3-verdict.md`, NO-GO) broke the round-2 repair five more measured ways with one shared root:
the monitor judges provider errors from a fixed slice of trimmed lines, one pipe at a time, by word tests per line.
`DESIGN-ROUND3.md` is the design for review. It reconstructs provider-error events (header and body, by structure,
across stdout and stderr) before judging. It adds a noise class (prompts, heartbeats, spinners, terminal control)
that is neither error nor work, makes recovery depend on order and structure instead of vocabulary, and gates reset
times on availability clauses only. It also states what is not changed. The five breaks were reproduced first with
the reviewer's unchanged probes on Jarvis's own Node (v24.22.2): identical verdicts. Real run logs on this machine
(126 tails) were surveyed to set the rules and a replay baseline. No sidecar code changed in this entry; nothing
installed, nothing pushed.

### Orchestration repair, round 2: fixes from the re-review of 3c94e7c (3 Dec 2026)
The re-review (`rereview-verdict.md`) found the round-1 fixes overcorrected one way and narrowed the other, each
proven by its probes (`probe-rereview.mjs`) against `3c94e7c`. Both are fixed as classes in `providercondition.mjs`,
with tests in both directions; every probe was rerun on Jarvis's own Node (`jarvis-node.exe` v24.22.2).
- **An error's report is one event, not later work.** The report ended at the first line that was not an error mark, a
  JSON key, a stack frame or a retry notice, so a `Retry-After: 45` line, a brace on its own line and the provider's
  own "Please check your plan and billing details." each counted as the lane working again: a real quota or burst
  limit read running. Now everything an error's report says belongs to it: details (stack frames, JSON fields,
  brackets on their own and all inside them), header and error fields (`Retry-After: 45`, `X-RateLimit-Reset: …`,
  `status: 429`), the provider's own words about the condition (a condition's wording, retry notices, advice: please,
  upgrade, contact support, documentation, a link, your plan / account / billing / quota) and further error lines.
  Only a line that is none of these, after the whole report, supersedes it. Probes, before → after: `Retry-After`
  detail running/superseded → throttled/current (its 45 s read as the reset); brace on the next line running →
  throttled; billing prose running → quota; direct calls `laterWork` 1 → 0. Real output after the report still
  supersedes (all eight of the re-review's recovery controls unchanged).
- **A clock time is a reset only when reset or retry intent governs it.** Any `at <time> UTC` was read as a reset, so
  "The failure happened at 13:42 UTC; contact support" flipped a real quota to reset-passed and the lane read running.
  Now a clock time counts only when reset or retry wording (resets, retry, try again, available again, until, lifts,
  resumes) stands before it in the same clause with no event word between (happened, occurred, failed, logged, was):
  "reset in 21 seconds (at 07:37 UTC)" and "retry after 13:42 UTC" still count; "error at 07:37 UTC", "happened at …"
  and "occurred at 07:37 UTC, please retry later" do not. Probes, before → after: error-at 07:37 absolute-utc → none;
  happened-at 07:37 absolute-utc → none; end to end running/reset-passed → quota/current-reset-unmeasured. Positive
  controls unchanged: ISO attached to retry wording, relative "retry after 30 minutes" and "resets in 30 minutes",
  "resets at 3pm" (local), and that night's real "reset in 21 seconds (at 07:37 UTC)".
- Unchanged and rerun: defect 3 (the post-launch gate) gives the same result in every probe; the first reviewer's
  probes, the round-1 probe and the replay of that night's lanes (v9rpb, aqpk, aorj) are line for line the same.
- Tests: `test/providercondition.test.mjs` sections 9 and 10, `test/agentmonitor.test.mjs` (h3: the re-review's
  probes and real work after the report).
- **Suite results** (every `test/*.test.mjs` in its own process with its own temp HOME/USERPROFILE, from PowerShell):
  on Jarvis's own Node (`jarvis-node.exe` v24.22.2) 167 pass, 1 fail of 168; on nvm's Node v22.23.3 167 pass, 1 fail.
  The one failure in both is `brainsetup-sidecar` (this machine's OneDrive Desktop path; this time on v24 its cleanup's
  ENOTEMPTY in `finally` showed instead of the assertion, the same failure).

### Orchestration repair, fixes from the independent review of 6ce6851 (3 Dec 2026)
An independent review of the P0 commit (`6ce6851`) found two provider-condition defects that told the wrong truth in
opposite directions, a post-launch gate that armed for one tool only, and a test gate that was not clean on this
machine. Each is fixed as a class, with a regression test that fails on `6ce6851` and passes now (run on Jarvis's own
Node, `jarvis-node.exe` v24.22.2). Probes: the reviewer's inputs, through `6ce6851` and this tree.
- **Each log line has its own observation** (`providercondition.mjs` `classifyCondition`, `conditionStatus`;
  `agentmonitor.mjs`). The file's mtime was taken as the time of every line in it, and newer work was looked for only
  on other channels, so an error followed by newer work in the same file stayed current. Now a line's own stamp is
  its time; without one, the file's time is used only when the condition's report is the last thing in the file;
  otherwise its time is not known (null). An error's report is its line, its details (inside the brackets it opened,
  `"key": value` lines, stack frames) and any retry notices; newer work written after that report counts by append
  order (`laterWork`) and makes the condition `superseded`, whatever the clocks say. A run that ended is not blamed on
  a condition newer work followed in its own file. Probe, error then two newer work lines in one stdout: before
  `quota`, current-reset-unmeasured; after `running`, superseded.
- **A line's own time stamp is never the provider's reset time** (`providercondition.mjs` `parseResetAt`, `lineStamp`).
  The first ISO time anywhere in an error's block was read as the reset whenever reset-like words (`after`, `try
  again`) stood anywhere in it, which was often the log line's own stamp. Now each line's stamp is taken off before a
  reset is looked for, and an ISO time counts only when it is attached to reset or retry wording ("resets at <t>",
  "retry after <t>", "until <t>") or is a reset/retry field's value (`"reset_at": "<t>"`). Probes: the reviewer's
  direct call, before reset 07:00 (the line's own stamp, `absolute-iso`), after none (observed 07:00); a real quota
  alone whose text says "try again after checking your plan", stamped 20 minutes earlier: before `running`,
  reset-passed; after `quota`.
- **Every launch arms the post-launch gate** (`agents.mjs` `holdAfterLaunch`, `launchcommits.mjs`
  `launchCommittedIn`, `use_claude_code`, `codetools.mjs` `use_antigravity`). It armed only when the tool's name was
  `send_agent`. Now it arms on the launch the wrapped call committed (`recordLaunchCommit`), whichever tool:
  `send_agent`, `run_agent_policy` detached, `use_claude_code` (its agent waiting for the Start) and `use_antigravity`
  (the chat it opened; both now record their commit). A dry run, a failed launch, a run that finished within its own
  call (`run_agent_policy` not detached: nothing is left working) and a commit made by another call arm nothing. With
  `postLaunchGate` off, the old name rule. Probe, as sidekick wires it (`holdAfterLaunch` inside `guardTools`): after
  `run_agent_policy` launched, `run_command` before ok, after refused (typed); after `use_claude_code`, a screenshot
  before ok, after refused; after a dry run or a failed launch, `run_command` runs in both.
- **Tests that ran Unix `rm` through `cmd.exe`** (`test/livebrain.test.mjs`, `test/skipallow.test.mjs`) now use the
  platform's own delete (`del /f /q` on Windows): they passed only where Git Bash had put an `rm` on the PATH, so the
  result depended on the shell that started the suite. The P0 entry's suite count below was measured from Git Bash on
  nvm's Node v26.8.1, not on Jarvis's own runtime.
- Tests: `test/providercondition.test.mjs` (sections 7 and 8), `test/agentmonitor.test.mjs` (h2: the reviewer's
  probes), `test/agents.test.mjs` (every launcher arms; dry run, failure, inline run and another call's commit do
  not), `test/claudecodeagent.test.mjs` and `test/codetools.test.mjs` (the real tools commit), `test/livecall.test.mjs`
  (its fake launcher commits as the real one does).
- **Suite results** (every `test/*.test.mjs` in its own process with its own temp HOME/USERPROFILE, launched from
  PowerShell, where neither PowerShell nor `cmd` finds an `rm`): on Jarvis's own Node (`jarvis-node.exe` v24.22.2) this
  tree 167 pass, 1 fail of 168; `6ce6851` 163 pass, 5 fail (`brainsetup-sidecar`, `livebrain`, `skipallow`, and
  `arabic` and `settingsexamples`, which only failed because that copy held `showcase/` without the repo-root files
  they read). On nvm's Node v22.23.3 (the reviewer's) this tree 167 pass, 1 fail. The one failure left is
  `brainsetup-sidecar` in every run: this machine's registry Desktop is an absolute OneDrive path, not the temp home's
  Desktop the test expects. `cp13-providers` passed in all three runs (the reviewer saw it fail once, then pass).

### Orchestration repair, P0 (3 Dec 2026): partial evidence no longer becomes final truth
On the night of 3 Dec the cards and lanes said things the evidence did not: Devin CLI lanes that worked for 20 minutes
were "stale", a 21-second burst limit was "quota" and ended the lanes for good, refused tools were logged ok, a launch
that went out was logged aborted, `cmd /c "… 2>nul"` was blocked as a write to a file named `nul"`, and turn usage was
counted but never shown. One illness under all of it: partial evidence turned into final truth. This branch is based on
`c841e19` (the build that was installed and measured that night). Every mechanism has a settings switch for rollback,
`"orchestrationRepair": { "providerConditions" | "measuredStale" | "postLaunchGate" | "shellTokenizer" | "purposeClasses": false }`, each on
unless set to false. Replays below ran the same inputs through the untouched `c841e19` modules and this branch.
- **Limits told apart by class** (new `providercondition.mjs`; `agentmonitor.mjs`, `lanes.mjs`, `limits.mjs`, `agents.mjs`).
  Classes: burst rate limit, hard quota, auth, capacity overload, model unavailable, network, platform stall, vendor
  unknown. A vendor's own structured fields come first (any `…retryable: true|false`, an error kind), wording second;
  log lines count only with an error's marks, and an agent's own plan line never (aqpk's "quota" alert came from its
  plan step "Reporting the proven quota mechanism": key `internal:aqpk:quota:quota:limit`). Reset times are anchored
  to when the line was written: relative seconds/minutes/hours, absolute UTC and ISO, local clock times, Retry-After;
  none said: not measured (null), never a default. A condition stops being current when its reset passed or newer work
  was seen. Replay, v9rpb's stderr: before `quota`, lane end `quota-limited`; after `failed`, throttled,
  `burst_rate_limit`, retryable on the vendor's word, reset 07:36:00Z (+21 s from 07:35:39Z; the vendor also stated
  07:37 UTC), lane end `failed` `burst-rate-limit:retryable:reset=…`. `limits.resetAt("…reset in 21 seconds…")` was
  null and became a 5-minute cooldown; now +21 s. Only a hard quota (billing, plan usage) ends a lane `quota-limited`.
  New state and event kind `throttled` (cards: "Throttled (passes by itself)", "Failed · retryable", event THROTTLED).
- **Retry is the operator's press, never automatic** (operator decision; `sidekick.mjs` `retryExternalRun`,
  `process-card.js`). An external run that ended on a limit that passes by itself shows "Retry at HH:MM" (off until the
  reset) then "Retry now"; the press relaunches once, from the run's own prompt copy, through the same gates as a chat
  launch (master switch, approved policy, folder and safety checks); a launch that needs a boundary confirmation is
  not made here. Every refusal is shown on the card and logged. Verified end to end for the refusal path only
  (`test/agentmonitor-sidecar.test.mjs`); a real relaunch was not run.
- **Stale needs measured lack of work** (`agentmonitor.mjs`, new `evidencehub.mjs`). A run is stale only when some work
  channel advanced during the run and none advanced for the stale window; with nothing measurable it is "running,
  progress not measured", never stale. New evidence: Devin CLI's own logs (`%APPDATA%\devin\cli\logs`), attributed from
  the vendor's files (the launcher's log says when it spawned its agent child; the child's log starts within 2 s and
  names itself; two candidates: not attributed). The monitor and the lane registry read the same hub. Replay of the four
  Vercel lanes at the monitor's own stale events (07:18:26-07:19:42Z): before stale 17/17, 17/17, 16/16, 16/16 looks
  a minute until 07:35; after 0/17, 0/17, 0/16, 0/16 (vendor log last advanced within 1 s of each look).
- **Each run has its own clock** (`agents.mjs` `runStartedAt`, `lastEventAt` reset; `agentmonitor.mjs`). A continued or
  scheduled run used to keep the previous run's last event (aorj: stale at the same moment as its start, 30 times in
  the ack file); a Claude Code run's clock starts at its Start, not when it was prepared. `lastActivityAt` is evidence
  time, never the time of the look. Replay: aorj at 10:52:00Z, before stale "No progress for 25m 40s", after running.
- **Tool outcomes say what happened** (`loopguard.mjs`, new `launchcommits.mjs`, `tools.mjs`, `agents.mjs`).
  `refused` (a gate, typed `ToolRefused`: never ok, never aborted), `committed-after-abort` (the request was cancelled
  but the launch had gone out: ok, with its run id, told once in the next request's live state), `completed-after-abort`,
  `aborted`, `error`, `ok`. A launch checks for a cancel just before its side effect. Replay: the seven refusals of 08:07
  were logged ok:true before; zuyj1's launch was logged aborted before, `committed-after-abort` with
  `devin-20261203-091439-zuyj1` after.
- **After a launch, watching stays allowed** (operator decision; `agents.mjs` `holdAfterLaunch`, new
  `toolcapability.mjs`, `mcp.mjs` `readOnlyHint`). Observe, control and further launch tools run; screen, work-doing and
  unclassified tools are refused, typed. A connection tool counts as watching only when its server marks it read-only.
  Replay: after send_agent, `read_file`, `use_connection apex-fleet/fleet_status`, `lane_status`, `agent_report` were all
  refused before and all run after; `take_screenshot` is refused and logged `refused`. send_agent's result no longer
  says "call no other tools" (the gate no longer means that); it says watching and further launches still work, and
  still ends with "the launch is your reply" (`test/e2e-classic.test.mjs` holds that ending).
- **Tools on the kept Devin chat link ran under a cut-off request's signal** (`devin.mjs`). The link outlives the chat
  agent that made it, and read that first agent's signal: once its request was interrupted and the agent rebuilt with
  the same conversation, every tool call started already cancelled. Measured with the fake Devin: before
  `signal.aborted = true` on a live request, after `false` (`test/devinchat.test.mjs`). That this explains the 23:54Z
  APEX MCP aborts and the "aborted" outcomes of 09:53-09:55 is consistent with the log but not measured.
- **Windows commands read as cmd reads them** (`safety.mjs`). A redirect target never runs into a quote; Windows
  devices (NUL, CON, PRN, AUX, COM1-9, LPT1-9, with `:` or `\\.\`) are not files; `cmd /c`/`/k` command lines are
  classified as commands of their own (a block inside stays a block); `%VAR%`/`!VAR!` is never safe, and a recursive
  delete of a folder named by a variable is blocked; `where` only looks; every ASK says why. Replay:
  `cmd /c "where claude 2>nul && claude --version 2>nul"` block (`nul"`) → ask with a reason; `cmd /c "dir > out.txt"`
  checked as `out.txt` (outside home: block); `cmd /c "del /s /q <home>"` and `cmd /c "rd /s /q %USERPROFILE%"` ask →
  block; every out-of-home, secret and PowerShell variant still blocks.
- **Usage is published** (new `usage.mjs`; `agents.mjs`, `agentrun.mjs`, `agentmonitor.mjs`, `process-card.js`). Every
  turn sends an update carrying `{ turns, in, out, unmeasuredTurns, costUsd, completeness }`; a turn that ends without
  the provider reporting usage counts as unmeasured, never as 0 tokens; external CLI lanes say "not measured". Replay:
  aorj's turn (109,327 in, 114 out) sent 0 updates before, 1 with that usage after; axy2's failed turn was logged
  `in=0 out=0` before, `unmeasuredTurns=1 usage=unmeasured` after.
- **Tools' own background sessions are counted, not told one by one** (the operator's call on this branch; new
  `purpose.mjs`, `lanes.mjs`, `sidekick.mjs`). Every Claude Code session whose process went away was "stopped" news,
  and a memory plugin starts one in its own data folder for a few seconds at a time: in December's ledger 402 of 721
  ended lanes, all 402 told. Telling each lane once can not fix that, since the tool makes a new lane each time. A lane
  now has a purpose: who launched it (Jarvis or AgentOps: delegated work; the operator: user work), else a registered
  folder holding its working folder (the most specific wins), else unknown. Unknown is never taken for user work
  and stays news. The folders are found from what is installed (an adapter for Claude Code's plugins: each folder in
  `~/.claude/plugins/data`, and a home folder named after an installed plugin; never the home folder or the one that
  holds the plugins) and kept in `infrastructure-roots.json` in Jarvis's Data folder, the operator's to edit: a folder
  turned off stays off, their own folders are kept, a file mid-edit is never written over. No product name is in the
  code. An infrastructure lane ends on record like any other and is counted in the look (`quiet`); `lane_status` and
  the live line show those lanes as one count per folder, and `lane_status <id>` gives a lane's purpose and why. The
  ledger's format does not change: purpose is worked out from the lane's folder and launcher when needed. Replay of
  the real December journal through the folders found on this machine: told before 673, after 271; the 402
  observer-folder sessions 402 → 0; Jarvis agents 132 → 132, AgentOps runs 108 → 108, other Claude Code sessions
  (unknown) 31 → 31; no lane outside an observer folder went quiet. Not built: a digest when such sessions end
  abnormally often (its threshold is the operator's call); what an observer session's own file says (`entrypoint`,
  `kind`) was not measured (none started during a 3-minute capture).
- Tests: new `test/providercondition.test.mjs`, `test/evidencehub.test.mjs`, `test/purpose.test.mjs`; the real sidecar
  in `test/ledger-lanes-sidecar.test.mjs` now also finds a plugin's folder, writes the registry and leaves that
  plugin's session end untold; updated `agentmonitor`, `agentmonitor-sidecar`,
  `lanes`, `limits`, `agents`, `loopguard`, `livecall`, `devinchat`, `agentbox`, `safety` (old assertions of the false
  verdicts were changed to the measured truth; each has its rollback case). Suite results: see the end of this entry.
- **Not measured:** user-visible card latency; that Devin CLI logs advance for every kind of work (only tonight's four
  lanes were replayed); a real Retry relaunch; the stale-signal path in the installed app; which hook rewrote commands in
  the Claude Code session that built this (seen three times: `\\` arriving as `\`).
- **Suite results** (every `test/*.test.mjs` in its own process with its own temp HOME/USERPROFILE, as `test/run.mjs`
  does, continuing past failures; Git Bash, node v26.8.1): `c841e19` before 164 pass, 1 fail; this branch 167 pass,
  1 fail (165 files + the 3 new ones). The one failing file is the same before and after, `brainsetup-sidecar.test.mjs`:
  this machine's registry Desktop is an absolute OneDrive path, not the temp home's Desktop the test expects (before,
  its cleanup's ENOTEMPTY in `finally` hid that assertion). The first full run on this branch also failed
  `e2e-classic.test.mjs`: send_agent's new sentence had been put after "the launch is your reply", which the test holds
  as the ending; moved before it, the file passes.

### Speed work, fixed after a review before installing (3 Dec 2026)
A blind, read-only review of the whole speed diff (three reviewers by area, each finding then attacked by a fourth
that tried to refute it) found five defects that held up and six smaller ones it did not check. Each fix below has a
test that was seen failing on the code before it.
- **Stop was ignored during the warm-up wait, and the stopped message still ran** (`devin.mjs`). A request that came
  while a new session was being warmed up waited for it (up to 20 s) without looking at Stop or at a typed request
  that interrupted it, then sent the message anyway; a cancel only reaches a turn already running, so Devin ran it
  in full, tool calls included, with nobody listening. Now the wait ends the moment the request is stopped (the
  warm-up itself goes on), and `DevinLink.prompt` never sends a turn whose stop came before it went out. The stopped
  message stays in the history with an empty reply, as any stopped request does; Devin never had it, so the next
  message gives a new session the whole conversation. `test/devinprime.test.mjs` cases 6 and 7: stopped after 200 ms,
  the request ended at once (it took 1,298 ms, the rest of the warm-up, before) and nothing reached the fake Devin;
  case 7 fails with the send guard taken out.
- **A late screen read was filed under the next request** (`tools.mjs`, outside the files this lane listed: the fault
  is there). `read_window` stamped its reading with the request current when it ended. Screen-ahead stops waiting for
  its read after 400 ms but the read goes on, so a slow one could end inside the next request and replace that
  request's own reading: act_in_app's "front" was then pinned to the old window and matched ids against a list the
  model never saw. A reading now keeps the request and the order it started in, and never replaces a newer one or
  another request's. `test/hands.test.mjs`: pinned to window 21 (the late read) before, 11 after.
- **The filler played on turns nobody asked for** (`sidekick.mjs`). It was switched on by the reply's voice, so a due
  reminder, a focus nudge or agent news began with "Got it." when nobody had said anything, and typed requests got one
  too. Now only a request they spoke gets it (not a retry of the same one). `test/filler-sidecar.test.mjs` case 4: a
  typed request and a system line, 2 fillers before, 0 after.
- **The screen read ahead skipped credential redaction** (`screenahead.mjs`). The tool bridge redacts every tool
  result (bearer tokens, JWTs, private keys, values of Jarvis's own secrets); this reading reached the model without
  passing it. `frontReadLine` now redacts it the same way. `test/screenahead.test.mjs`.
- **The reading outlived its request** (`sidekick.mjs`). It stayed in module state and went into a Gemini Live call's
  instructions, labelled "read for this request just now", minutes later. It is now cleared when the request ends and
  never put in a Live call's instructions. Not covered by a test: no sidecar test runs a Live call (the change is two
  lines; the reviewer's path was checked by reading the code).
- Smaller ones from the same review (two of the six were the filler and the stale reading above): the keep-warm notes ran on a fixed clock, so one could go out seconds after a
  reply (1,335 ms in the new test), now a full interval after the last turn; every turn restarted the 30-minute window,
  so a repeating reminder kept a note going every minute all night, now only their own requests do; notes and warm-ups
  could start while the typing bar was open, now they wait. `test/keepwarm-sidecar.test.mjs` cases 3 to 5.
- **Left open:** on the Claude Code route, Anthropic's server-side web search does not tell the filler, so the line
  the model writes before it can be said after the filler (a doubled acknowledgement). No test drives that event
  through the sidecar, and the operator's chat runs on Devin; not changed.

### Speed work, keep-warm every minute (the operator's call, 3 Dec 2026)
- `keepWarmEvery` now defaults to 1 minute instead of 4, because Devin kept an idle session's cache about 60 s (the
  measurements under "keep-warm" below: notes every 4 minutes found the cache cold in 4 of 5 sessions, notes every
  minute found it warm 12 times in 12). `"keepWarmEvery": 4` in settings brings back the old pace; 0 turns it off.
- The schedule's defaults were written twice in `sidekick.mjs` (the settings default and the fallback for a setting
  that isn't a number); both now come from `KEEP_WARM_EVERY_MIN` and `KEEP_WARM_FOR_MIN` in `devin.mjs`, beside the
  note itself, with `keepWarmMs` turning a setting into milliseconds.
- Test: `test/devinkeepwarm.test.mjs` checks the defaults and the conversion (not set, 0, a fraction, negative, not a
  number, not finite); it failed before the change (`undefined !== 1`) and passes after, as does
  `test/keepwarm-sidecar.test.mjs`.

### Speed work, experiment E: low against medium thinking on Devin (measured; nothing built)
- **Through Jarvis** (a separate headless copy, the real Devin CLI on SWE-2.1, 20 identical typed questions on one
  session per level, run one after the other with nothing else going on): low middle 2,572 ms, 9 in 10 under
  4,857 ms, slowest 10,775 ms; medium middle 1,993 ms, 9 in 10 under 5,066 ms, slowest 10,662 ms. Output middle 32
  and 28 tokens. For one-line answers low was not faster. The level was set through Jarvis's normal path; the Devin
  CLI does not log it, so that it took effect is not confirmed independently.
- **Switching the level on a running session** (direct to the Devin CLI, its own short prompts): Devin accepts it in
  about 60 ms each way without a new session. The first call after switching to low reported no cached tokens and
  took 8.8 s (warm calls around it 1.6 to 2.7 s); after switching back, the first call took 15.3 s and kept the cache
  (97,984 tokens cached). One sample each way. A first try set SWE-2 by mistake, whose levels have no low; it is kept
  in the evidence as such and not counted.
- In Jarvis today a level is part of the model id (`swe-2-1-low`), and the id is part of the Devin session's key, so
  changing the effort starts a new session with the full opening block. A per-turn level router would have to switch
  the level on the session instead. Not built: that decision is the operator's.

### Speed work, keep-warm: the chat's Devin session gets a short note while nothing is going on
In the logs the model's prompt cache missed far more often after 5 idle minutes (19 of 45 turns after 5 to 15 idle
minutes, against 6 of 245 within a minute), and a miss re-reads about 90,000 tokens.
- While the chat's Devin session is open and nothing is going on, a one-line note goes to that same session
  (`DEVIN_KEEP_WARM_NOTE`: a keep-alive, nobody is waiting, reply "ok") every `keepWarmEvery` minutes (default 4),
  until `keepWarmFor` minutes (default 30) have passed since the last request ended. `"keepWarmEvery": 0` turns it off.
- Only an open session that has had a turn: it never starts one. A request that comes meanwhile cancels the note and
  goes on in the same session. Nothing of it is in Jarvis's history; in Devin's session each note adds a few tokens.
- New log line `keep_warm { ok, why, ms, idleMin, in, cacheRead, out }`.
- Tests: `test/devinkeepwarm.test.mjs` (the agent on the fake Devin CLI: no session, a session, a request during a
  note) and `test/keepwarm-sidecar.test.mjs` (the real `sidekick.mjs`, interval and window set in fractions of a
  minute: two notes in the window then none, the next request goes on in the session; off with 0).
- **Measured live: notes every 4 minutes do not keep the cache warm.** Five sessions at once, two questions 6.5
  minutes apart. Notes off: the second question re-read 74,309 to 86,924 tokens in 5 of 5. Notes on: the note at 4
  minutes itself re-read 69,208 to 83,837 tokens in 4 of 5, and so did the second question.
- **Why: Devin keeps a session's cache for about a minute.** One session, nothing else running, a short question
  after growing idle gaps: after 60 s, 96,256 of 96,396 tokens came from the cache; after 120, 180, 240 and 300 s,
  10,240, 0, 10,240 and 0. This disagrees with the operator's own logs of 29 Nov to 2 Dec, where turns after 60 to
  300 idle seconds missed only 10 times in 122. Why the two differ (the time of day, Devin's load, something in
  Jarvis's own traffic) is not measured.
- **Notes every minute do keep it warm** (`"keepWarmEvery": 1`; two sessions with notes and two without, at the same
  time, two questions 6.5 minutes apart): all 12 notes read about 80,000 tokens from the cache (121 to 569
  uncached), and both second questions hit it (467 and 735 uncached). Without notes both second questions re-read
  80,981 and 83,060 tokens. Turn times in these parallel runs were too noisy to show the time saved (one second
  question took 39.4 s with a warm cache; none of them overlapped a note).
- The default stays at 4 minutes, as approved; 1 minute is the operator's call. With notes every minute one is in
  flight up to about a quarter of the time (they took 1.3 to 18.9 s), and a request then cancels it; what a cancel
  does on the real Devin is not measured (see the open item under design C).

### Speed work, design C fixed: a request that comes during the warm-up waits for it instead of starting over
Measured live while checking design D: a spoken question asked 10 s after launch came during the warm-up in 4 of 5
runs. The warm-up was cancelled, the request started a second Devin and sent the whole opening block again (76,524
tokens uncached), and the first answer took 12.3, 12.9, 23.5 and 36.7 s, slower than with no warm-up at all (7.6 to
14.5 s). Cancelling threw away a block Devin was already reading.
- **The request now waits for a warm-up that is under way**, then goes on that session without the block. Only a
  warm-up still going 20 s after the request arrived is cancelled and started over as before (`primeWaitMs`).
- **The warm-up asks for no tool call.** The warm-ups that took 20 and 24 s were the two where the model listed its
  tools, pulling the 136,000-character tool list into the session; the three without took 8.0 to 14.0 s.
- Test: `test/devinprime.test.mjs` now has a message arriving during a warm-up that finishes (answered on the same
  Devin without the block) and one during a warm-up that hangs past the wait (cancelled, fresh session). It failed
  on the old note before the change.
- **Measured live** in the ten runs of design D's check (question 10 s after launch): in 9 the question came while
  the warm-up was running (by the times on the log lines). In 7 of those the request waited 0.2 to 8.7 s for the
  warm-up and went on with one Devin and 501 to 741 uncached tokens (the tenth run, with the warm-up already over,
  had 473). In 2 the warm-up was still going after the 20 s wait and was cancelled; the request went to a second
  Devin with the full block, and took 28.6 s in one and got no answer in 120 s in the other.
- **Open, not settled by these runs:** both requests that got no answer within 120 s today came right after a
  cancelled warm-up (2 of 6 such cases; none in about 30 runs without a cancel). Each time the second Devin's model
  call gave its first byte within 0.8 s and then nothing (its own log). Devin calls that end at 120 s also occur
  without this work: 22 background jobs in the operator's logs of 29 Nov to 2 Dec. Whether cancelling causes it,
  or Devin was slow at those minutes, is not measured; a longer wait (or none) is the operator's call.

### Speed work, design D: something is heard 1.5 s after a spoken request
The first sound of a reply came 17.8 s after the request in the middle of 391 logged spoken turns, and on the Devin
route nothing of the reply reaches Jarvis until it is all but finished (measured in step 0). The voices already have
short ready-made lines ("One sec.", `speaker.mjs` beat()), but one played only once a slow tool started: 21 times in
four days of logs.
- **The filler** (`filler.mjs`): a spoken reply that has said nothing 1.5 s after the request plays one ready-made
  line. The model's first words then wait briefly: if a tool starts, they were the short line the model says before
  something slow ("On it, checking Paris.") and are not said as a second one; past 40 characters, on a new line or
  at the end of the turn they are the answer and are said, all of it. The same 40 characters the screen already uses
  to tell such a line from an answer.
- **Off in one setting line:** `"filler": false` in settings.json.
- **VoiceStudio has lines now.** It had none (`beat()` did nothing there), and it spoke 347 of the 450 replies in the
  last two days of logs. The first six lines are made in the picked voice while nothing else is going on, one request
  at a time, and kept (`beats/voicestudio.<voice>.json`); a reply that starts stops the one being made, so a reply
  never waits behind it. Until they are made, a VoiceStudio reply plays no filler.
- New log line `filler { turn, ms }`.
- Tests: `test/filler.test.mjs` (a hand-driven clock), a VoiceStudio-lines block in `test/speaker.test.mjs`, and
  `test/filler-sidecar.test.mjs` (the real `sidekick.mjs` speaking through a stand-in VoiceStudio server on a loopback
  port, on the fake Devin CLI made to think 4 s: the first sound about 1.5 s in, from the kept audio, with the answer
  after it; with the setting off the first sound waits for the answer; a quick answer plays none). The fake Devin
  gained `FAKE_DEVIN_DELAY_MS`.
- **Measured live** (commit `c6627e8`, a separate headless copy with its own data folder, the real Devin CLI on
  devin/swe-2-1, replies spoken through a stand-in VoiceStudio on a loopback port because the real one was not
  running): five fresh starts with `"filler": false` and five with it on, each asked one spoken question 10 s after
  launch. On: the first sound came at 1,503, 1,508, 1,509, 1,513 and 1,514 ms, the made line each time. Off: at
  4,504, 4,557, 10,738 and 13,657 ms, when the answer's own audio came; the fifth off-run got no answer at all
  (below, under design C). Not measured: a real voice playing the line, and the first try (24a in the evidence),
  which measured nothing because the stand-in voice had stopped.

### Speed work, design C: a new Devin session is made ready while nothing is going on
A new Devin session reads its opening block (Devin's tool note, Jarvis's instructions, the conversation so far) with
its first message: 76,000 to 97,000 tokens read uncached, and the first round on a new session took 27.5 s against
16.7 s on a running one (17 and 411 logged turns). New sessions come after a launch, a fold, a model being picked,
or a stall. Now the opening block goes alone, 3 s after the last of those once nothing is going on, and the first
message goes without it.
- `DevinChatAgent.prime()` sends the opening block plus a short note that nobody is waiting, and marks the session
  as holding the conversation up to there. It does nothing when Devin already holds it ("known"). A message that
  arrives while it runs cancels it and goes to a new session with the opening block, so it never waits for it.
- The sidecar asks for it after launch, after each request, after a fold and after a model is picked; never while a
  request runs, is queued or they are talking. One setting turns it off: `primeAhead: false`.
- New log line `prime { ok, why, ms, tools, in, cacheRead, out }`: when it ran, how long, what it cost.
- Tests: `test/devinprime.test.mjs` (the agent on the fake Devin CLI: a new conversation, a resumed one, a fold
  after the warm-up, a message during the warm-up) and `test/prime-sidecar.test.mjs` (the real `sidekick.mjs`: on by
  default after launch with no request; off with the setting). The fake Devin gained `FAKE_DEVIN_HOLD`.
- **Measured live** (a separate headless copy with its own data folder, the real Devin CLI on devin/swe-2-1): five
  fresh starts per commit, each waiting up to 45 s for the warm-up and then asking one typed question. The first
  question took 7.6, 9.7, 9.1, 9.4 and 14.5 s on the commit before this one (middle 9.4) and 2.0, 2.4, 3.8, 2.3 and
  2.8 s on this one (middle 2.4); its uncached input fell from 74,937 to 76,289 tokens to 474 to 677. The warm-up
  itself took 8.0 to 23.7 s, while nothing else was going on.

### Speed work, design B: the front window's text arrives with a request about the screen
105 of 627 logged turns began with the model asking for a look at the screen: a whole model round (15.0 s in the
middle case) spent asking for a read that takes 0.14 s. For a request about the screen, the front window is now read
as the request arrives, with `read_window`'s own code, and its text goes in the live state of that request.
- **Read on arrival, not while they speak.** A window reading is stamped with the request it was made for, and
  `act_in_app` refuses ids from an earlier request's reading. Read on arrival it is fresh by construction and its
  ids work; the read is waited for 0.4 s at most, and a slow or failed read never holds a request up.
- **Which requests** is one setting, `screenAhead`: `screen` (the default), `always` or `off`. `screen` uses the
  router's two signals (`route.mjs`): its words for computer use, or a screen job under way (the request before
  used a screen tool within the last 3 minutes). Never for a system line or chit-chat.
- **What `screen` catches, replayed against the logs.** The router's words fire on 2 of the 77 requests that began
  with a look (their words were matched to the logged turns by order and length; nothing of what was asked was
  printed). A screen job under way fires on 154 of 627 turns, 35 of which began with a look: a third of the 105.
  `always` would catch all 105 and read a window on the other 522 too.
- New log line `front_read { turn, why, ms, chars, late?, failed? }`, so which requests got a reading, how long it
  took and how big it was can be read off the activity log.
- Tests: `test/screenahead.test.mjs` (which requests, the wording, the cut) and
  `test/screenahead-sidecar.test.mjs` (the real `sidekick.mjs` with a fake hands helper and the fake Devin CLI: what
  the model is sent for a request about the screen, for one that is not, after a screen tool ran, and when the read
  is slow). The fake Devin gained a chat request "call <tool> <json>" that makes its chat model call that tool.
- **Measured live** (a separate headless copy with its own data folder, the real Devin CLI on devin/swe-2-1, and a
  stand-in hands helper with one made-up window, so nothing of the real screen went to the model): five fresh
  sessions per commit, each a warm-up turn and then "What is on my screen right now?". On the commit before this
  one the model called `read_window` in all five and the turn took 16.0, 13.6, 16.8, 50.8 and 25.1 s (middle 16.8).
  On this one it called no tool in any of the five, the read ahead took 75 to 101 ms, and the turn took 10.0, 5.3,
  4.9, 3.6 and 9.5 s (middle 5.3). Not measured: how often real requests are caught; that number is the replay above.

### Speed work, design A: a failed tool call no longer brings the whole tool list back, and near-miss field names are accepted
On the Devin route every failed tool call came back to the model followed by "Available tools on server `jarvis`:"
and all 50 tools with their schemas. Measured in the Devin CLI's own logs, 30 Nov to 2 Dec 2026: 909 of 976 failed
calls, up to 135,872 characters each, 51.5 million characters in three days. The list is added by the Devin CLI, not
by Jarvis (the words exist nowhere in the sidecar or its libraries): it reacts to MCP's "this call failed" mark.
- **The mark is left off on the Devin route.** `createToolBridge` takes `failuresAsText`; with it a failure goes back
  as an ordinary result that begins `Tool error: ` and then says what it said before. Jarvis's own record of the call
  keeps the mark, so the activity log (`tool_error`), the row on screen, the learn counters and the loop guard are
  unchanged. `DevinLink` turns it on; the Claude Code and Codex routes are as they were.
- **A field sent under another name is taken as meant** (`toolaliases.mjs`, used by the bridge before the argument
  check). The list is data, built from the 106 invalid-argument failures in the activity logs: a name is in it when,
  in at least two refused calls of a tool, the check named it as an unknown field while the field it stands for was
  missing (`fact` for remember_fact's `text`, `skill` for use_skill's `name`, `path` for `dir`, `prompt` and `task`
  for send_agent's `brief`, and so on). Only when the real field is absent, never between two candidates, and the
  value still goes through the tool's own check and safety rules. Replayed against those logs, 33 of the 106 would
  have gone through.
- **Not built, and why.** Shortening an over-long text (10 of the 106): cutting a fact or a brief short loses what
  was meant. Naming the shell in `run_command`'s description: the system prompt already says it runs in cmd.exe
  (`platform.mjs`), and 18 of 1,367 logged shell calls still failed on a command cmd.exe does not know (9 of them
  `head`); the description is in `tools.mjs`, outside this work's files.
- Tests: `test/toolbridge.test.mjs` (an in-memory MCP client: the default keeps the mark, `failuresAsText` drops it
  and keeps our record, other names) and `test/devinfailure.test.mjs` (the real `DevinLink` on the fake Devin CLI:
  what Devin receives for a failed call). Each was run before its part of the change and failed there.
- **Measured live** (2 Dec 2026, a separate headless copy of the sidecar with its own data folder, the real Devin
  CLI, model devin/swe-2-1; the same two requests on the commit before this one and on this one: read a file that
  is not there, then `remember_fact` with the field called `fact`).
  Before: 2 failed calls; Devin logged "MCP tool returned error" twice and followed each with the tool list,
  254,750 characters; the `fact` call was refused; uncached input 2,856 and 2,749 tokens.
  After: the missing file still fails and Jarvis's log still says so; Devin logged no error and sent 0 characters of
  list; the `fact` call was saved; uncached input 450 and 235 tokens.
  Not shown by this run: a faster turn. The first turn took 23.2 s before and 71.9 s after, and the difference is
  one 43-second model round before the failed call; after the failed call the reply took 3.4 s and 4.8 s.
- Whole sidecar suite on a copy of the commit, each file in its own process and temp home (Node v26.8.1): 156 of
  157 files pass. The one failing, `brainsetup-sidecar.test.mjs`, fails the same way on the commit this work
  started from (153 of 154 there).

### Speed work, step 0: measured
The run that step 0 was for, on a separate headless copy of the sidecar (commit `25141d6`, its own data folder),
with the real voice helper fed 20 recorded questions in place of the microphone and the real Devin CLI:
- All 20 spoken turns left every stage in that copy's own log. Middle values: speaking to the end-of-speech pause
  4.1 s (recordings of 1.8 to 3.4 s), pause to the words arriving 0.66 s (0.57 to 1.34), words to the request
  starting 5 ms (2 ms of it getting the agent ready), request to the model's first words 2.2 s for these
  one-line answers (21 to 49 output tokens).
- **On the Devin route nothing reaches Jarvis until the reply is all but finished.** Two typed questions with long
  answers (429 and 425 output tokens): first thought at 18,961 and 18,429 ms, first words at 18,966 and 18,429 ms,
  done at 20,431 and 18,693 ms. The Devin CLI's own log has the model call's first byte 0.9 s after the request and
  then nothing for 18 s. So spoken replies cannot start early on this route however the voice is set up, and the
  wait grows with the length of the reply (about 22 tokens a second here).
- Not covered by this run: the first sound (replies were text, no voice service was called), a push-to-talk take
  (the helper's file mode ends a take on silence), and the installed app.

### Speed work, step 0: every stage of a turn can be timed from the activity log
Logging only; nothing Jarvis does or says changes. Before this, three stages of a turn left no trace: the gap from
letting go of the talk keys to the words arriving (Windows' voice helper sends no time, and the line was only
written when it did), the wait before a request starts, and the moment the model's first words arrive. A study of
627 logged turns (2 Dec 2026) had to mark all three "not measured", and could not tell spoken turns from typed ones.
- `voice_state { state }`: each step of the microphone, once per change (`listening`, `processing`, `idle`).
- `voice_final { ms, via, chars }` is now written for every spoken request; `ms` is `null` when the helper sent no
  time. Keys up to the words arriving is the gap between `voice_state` "processing" and this line.
- `request` gained `voice` (spoken or not), `waited` (milliseconds from being asked to this line: behind earlier
  requests, then getting ready) and `ready` (the part of that spent getting the agent ready).
- `first_thought { turn, ms }` and `first_text { turn, ms }`: once per request, the time from `request` to the
  model's first thinking and to its first words.
- The log is appended without waiting for the line before, so two lines of the same millisecond can sit in the file
  in either order. The time on the line is what orders them; the new test compares those.
- Test: `test/turnstages-sidecar.test.mjs` drives the real `sidekick.mjs` through a spoken and a typed request on the
  fake Devin CLI and reads the log. It fails on the commit before this one at the first missing `voice_state` line.
  The fake Devin gained `FAKE_DEVIN_CHAT=1` (every model answers like its chat model).

### Embedded AgentOps: the runner hardening put under test, and run records no reader can miss
Folder `showcase/tauri/sidecar/agentops/` only; no sidecar module, overlay file or safety rule changed. Detail,
with every measurement, is in that folder's own `CHANGELOG.md` (new in this commit).
- **Where the runner hardening is.** It is already in the folder as commit `c8fc98d` holds it: that commit took the
  working-tree files, which the runner lane had hardened in place (truthful run endings, the routing canon as data
  in `canon.json`, the launch-form self-test `agentctl forms`, `agentctl reconcile`, the API variables removed for
  claude-family agents, canonical tool directories first on an agent's PATH). Its subject calls the folder a
  "pre-hardening baseline"; the state before the hardening is commit `55bcfaa` on branch
  `claude/agentops-runner-defects-67dfcb`. The legacy toolkit `~/agentops` was never hardened and still has the old
  defects for any lane started through it.
- **A run record written with a byte-order mark was a run the controller listed and no card showed.** The toolkit's
  reader tolerates the mark; the monitor's `JSON.parse` does not. The controller now rewrites such a record (UTF-8
  mark or UTF-16) as the same text in plain UTF-8, in `reconcile`, before every `launch`, and for the run that
  `status`, `tail` or `stop` is asked about. A record that cannot be read at all is no longer skipped in silence:
  `reconcile` names it under `unreadable` and exits 1, and a launch carries a warning.
- **`agentctl status` reports the route.** `provider`, `route`, `model`, `effort`, `launchForm`, `canonNote` are in
  its output, so the sidecar's status call sees whether a lane's model label was read from a launch form or is the
  family default of a lane started with the caller's own arguments.
- **The hardening has regression cases now.** 15 new cases in `tests/Test-AgentOps.ps1`; before, neither suite had
  one for `forms`, `reconcile`, the failure reason, the API variables, or register-lane. The Node fixture is
  `echo-agent.cjs`: as `.js` under the sidecar's `"type": "module"` it could not run in place, and two existing
  cases failed there.
- **Registry re-measured** for the Claude CLI, which updated itself from 2.1.329 to 2.1.333 during the day.
- **Measured** on the files of this commit, before it was made: `Test-AgentOps.ps1 -RealLaunch` 81 pass, 0 fail,
  0 skip (64 pass, 1 fail before, with 65 cases); `Test-AgentOps-Adoption.ps1 -JarvisImporter` 84 pass, 0 fail,
  1 skip (83 pass, 1 fail, 1 skip before); `test/clilanes.test.mjs` 3 of 3 runs pass; `agentctl validate`, `probe`
  and `forms` ok. The new cases against the folder as `c8fc98d` has it: 9 pass, 6 fail. No real agent CLI was
  started and nothing was built for these numbers.
- **Built and run live from that commit (`2555def`), on 2 December; written down afterwards, in a commit of its
  own.** `./build.sh`: exit 0, 0 errors; `Jarvis_0.2.12_x64_en-US.msi` 70230660 bytes and
  `Jarvis_0.2.12_x64-setup.exe` 50274020 bytes; the 16 files of `target/release/sidecar/agentops` are byte for byte
  the commit's (this entry is the only change since, and it is not among them). With Jarvis restarted on that
  build, one real agy lane (`agy-20261202-003233-9adeq`) was started with the build's own
  `register-lane.ps1 -Agent agy`:
  - the run record existed 921 ms after the call: `starting`, `google/agy-cli`, `gemini-4-neon-xhigh` `xhigh`,
    no byte-order mark, runner alive; the agent was started as `agy.exe --model gemini-4-neon-xhigh --effort xhigh
    --mode auto --dangerously-skip-permissions --print-timeout 0 --print=<brief>`;
  - the running app wrote `lane.registered` to its ledger 4.0 s after the call (evidence class `measured`, engine
    `agy`, model `gemini-4-neon-xhigh`), then `lane.observed` (`running`, alive, identity `verified`);
  - the record said `completed`, exit code 0, 59 s after the agent started; the app's log has
    `agent_monitor_event` `finished` 1.1 s later and its ledger `lane.ended` (`finished`, `exit=0`) 1.8 s later;
  - the monitor's and the card's own code, applied to the record while it ran and after, give the chips
    `route: google via agy-cli` and `model: gemini-4-neon-xhigh xhigh`, and no metered-API warning chip; no ledger
    line for the lane mentions anthropic or route `api`.

  **Not measured:** the card as drawn on screen (a screen capture does not show the overlay); a lane that Jarvis
  itself launches through an approved agent policy (there is none; the manual-launch path was used); an install
  made from the two installers; a real devin or claude lane. Seen on every agy run: `--mode auto is not available
  for this account; continuing in the default mode` (a warning; the canonical form carries `--mode auto`).
- **Still open, in files this change may not touch:** nothing calls `agentctl reconcile` on a schedule
  (`sidekick.mjs`); the monitor does not show `canonNote` and still cannot read a marked record by itself
  (`agentmonitor.mjs`); the importer accepts an `agy` or `devin` policy with a model the controller refuses
  (`agentpolicy.mjs`).

### CLI agent lanes as first-class live cards, embedded AgentOps, and model-routing honesty
Branch: `feat/cli-lanes-first-class` (from `ship/slice2-cards` at `a26bf63`). All three existing lane sources (`jarvis-agent`, `agentops`, `claude-code`) and ledger event semantics (`lane.registered`, `lane.adopted`, `lane.ended`) are preserved.
- **Embedded hardened AgentOps inside Jarvis (`showcase/tauri/sidecar/agentops/`, `agentops.mjs`, `bundle.sh`).** Read-only controller/runner code ships beside the sidecar and bundles into `dist/agentops/` (excluding `policies.json` and `tests/`); writable state lives in `~/Jarvis/Data/agentops/`, while legacy `~/agentops/runs/` is dual-scanned read-only (deduped by `runId`) and left intact on disk. Replaces the old unquoted `pwsh -Command` / `Start-Process` launcher that died with PowerShell parser error `Missing type name after '['` on Markdown checklist briefs (`- [ ]`), using `ProcessStartInfo.ArgumentList`, `-Command` refusal, Windows Job Objects, atomic locked `run.json`, and `processStartTicks`. Refreshed `codex-help.txt`, `codex-exec-help.txt`, `tool-registry.json`, and `seed-policies.json` for installed `codex-cli 0.172.0`.
- **Birth-time `run.json` registration and exit-time update on every CLI launch path.**
  - Embedded AgentOps runs (`agentctl.ps1` + `agent-runner.ps1`) mint `run.json` atomically at birth with real `runnerPid`, `processId`, `processStartTicks`, `provider`, `route`, `model`, `effort`, and `stdoutPath`/`stderrPath`, updating `status`, `exitCode`, and `completedAt` on exit.
  - Jarvis-delegated CLI policy runs (`executePolicyLaunch` in `agentpolicy.mjs`, `run_agent_policy` in `tools.mjs`, and delegated worker tools in `agentrun.mjs`) now mint `run.json` atomically at birth into `~/Jarvis/Data/agentops/runs/`, stream live stdout/stderr logs, update `run.json` atomically on exit, support `detached: true` via embedded `agentOps.launch`, and poll `agentMonitor` on start/exit.
  - Manual operator launches ship with `showcase/tauri/sidecar/agentops/register-lane.ps1` (bundled into `dist/agentops/`), supporting foreground/detached launch-and-wrap, `-AttachPid` (records OS `StartTime.ToFileTimeUtc()` and spawns a hidden exit watcher), and `-Retro` registration.
- **Model routing honesty and hard block on metered Anthropic API (`agents.mjs`, `agentrun.mjs`, `sidekick.mjs`, `agentpolicy.mjs`, `agentops-lib.ps1`, `register-lane.ps1`, `process-card.js`, `agent-home.js`, `agent-box.js`).** Traced the 2026-12-01 resumed-lane failure (`ah8v`, died in ~1 s on zero credit balance) to a startup race in `sidekick.mjs` where `ui_ready` triggered `offerResume` before `refreshDevin()` completed, hiding the Devin builder and routing onto stand-in `anthropic:claude-opus-5-5` with `route: api`. Added a `startupReady` gate (`offerResume`, `agents.config.ready`, `agentModel`), `pickContinuationSpec` so continued/resumed Devin/Codex lanes preserve their CLI identity without silent fallback, and `assertLauncherRoute` / policy validation rejecting `provider=anthropic, route=api` across every launcher path (Claude runs only via signed-in Claude Code desktop/CLI sessions). Cards (`process-card.js`, `agent-home.js`, `agent-box.js`) now display true `route: <provider> via <route>` and `model` + `effort` chips and highlight any `anthropic via api` misroute in red.
- **PID-reuse protection and adoption rendering (`agentmonitor.mjs`, `lanes.mjs`, `sidekick.mjs`).** `inspectExternalRun` and `lanes.mjs` verify OS process start times against `processStartTicks`/`runnerStartTicks` (falling back to `run.json` mtime `notAfter`) via `procident.mjs`, preventing reused PIDs from showing as alive (`pidReused: true`, `pidIdentity: 'mismatch'`). Recently finished / retro-registered external runs surface in the monitor UI until acknowledged (without re-speaking boot-adopted historical news), and `agentMonitor.onUpdate` nudges `lanes.reconcile()` so live external CLI lanes register in the ledger within seconds instead of waiting for the 15-minute project cycle.
- **Measured verification:**
  - Sidecar tests: **153 of 154 pass** on Node v22.23.3 (151/154 under Windows PowerShell PATH where `rm` is absent for pre-existing POSIX tests `livebrain` and `skipallow`, both verified passing under Git Bash PATH; the single remaining failure before and after is pre-existing `brainsetup-sidecar`). Added `test/clilanes.test.mjs` covering birth minting, live-to-finished transition, PID-reuse protection, dual-root adoption of `agy-20261201-203628-docux`, metered Anthropic API block + card honesty, `register-lane.ps1`, and the `sidekick.mjs` startup-race regression.
  - PowerShell AgentOps suites: `Test-AgentOps.ps1 -RealLaunch` **66 pass, 0 fail, 0 skip**; `Test-AgentOps-Adoption.ps1 -JarvisImporter` **84 pass, 0 fail, 1 skip** (omitted standalone `check-live-syntax.ps1` dashboard); `agentctl.ps1 validate` exit 0 (`ok: true`, `agentsChecked: 5`, `processOwnership: job-object`).
  - Sidecar bundle: `./bundle.sh` succeeded (`dist/agentops/` populated, `node --check` passed on `dist/sidekick.mjs` and `dist/agentrun.mjs`).
  - Live end-to-end verification against bundled `dist/sidekick.mjs` + real `agy.exe` (v1.5.21, `gemini-4-neon-xhigh`, `xhigh`) + real legacy `C:\Users\ochak\agentops\runs\agy-20261201-203628-docux`: confirmed birth-time minting (`agy-20261201-225856-3suk5`), live card appearing ~2 s later (`active: true`, `state: running`, `route: google via agy-cli`, `model: gemini-4-neon-xhigh xhigh`, `canStop: true`) + ledger `lane.registered`, real `agy.exe` output (`LIVE_AGY_E2E_VERIFIED`, `exitCode: 0`, `revision: 5`, `survivors: []`), monitor transition to `finished` (`unreadCount: 1`) cleared to `0` by `agent_monitor_ack`, ledger `lane.ended`, and read-only adoption/rendering of `agy-20261201-203628-docux`.
- **Not measured:** full Tauri desktop installer build/install (`./build.sh`), live WebView DOM inside the installed desktop shell, macOS/Linux.

### Agent cards: the small one folds into the Jarvis bar and opens a process; the big one can hide failed ones
Design, approved by the operator on 1 December: `docs/superpowers/specs/2026-12-01-agent-cards-minimise-expand-hide-design.md`
(its last section lists where the build differs from it). Overlay files only: nothing in the sidecar changed and
no message is new, so no safety rule changed. **Not run in the app when this was written:** measured by tests on a
stand-in page and by loading the real overlay files in a browser outside the app, on a throwaway page with made-up
agents.
Every sidecar test file on its own, each with its own temp home, on the finished code: 152 of 153 pass (291 s, Node
v26.8.1), the same count as before the change on the same Node; the one failure before and after is
`brainsetup-sidecar`, which expects the Desktop under the temp home and gets this machine's real one. No test file
was added (two were extended). The two card files were also run against the code broken on purpose in 15 ways, on a
scratch copy: all 15 were caught.
- **The small card (the agents' corner, `agent-home.js`) can be put away and called back.** Its header has a minus
  that folds the whole corner, rows and result boxes, into the Jarvis bar: nothing of it is drawn and it takes no
  clicks. The agents are not touched and the corner keeps up to date underneath. While it is folded with something
  in it, the Agents button reads "Agents 2 · folded" and one press brings the corner back; in every other case the
  button opens and closes the running-agents box, as before. With the Jarvis bar off, the box's own folded bar is
  the way back, by the same rule (`agentHomeButtonAction`). The corner never comes back by itself, a new agent
  draws no flight towards a folded corner, and folded or not is remembered across restarts. "All" in the header
  opens the running-agents box, on the process whose card is open.
- **A row of the small card opens into the full card of its process.** A click on the row (or Enter / Space on its
  text) opens, under it, the card the big card shows for a selected process: name and state, time, lane, id, model,
  folder, the latest lines, Open folder, Copy details. One is open at a time. Stop and Allow / Don't allow are left
  out there, because the row already has them. It is filled from the monitor's picture by the agent's id; until
  the picture has the agent, from what the row knows. An open card keeps the height it needs and is held shorter
  only by the screen's own edge (then it scrolls as a whole); what is under it is pushed down while it is open, and
  it never costs a result box (`agentHomeCardRoom`).
- **The lines box of a process card opens on a click, and is never squeezed.** Fixed on the operator's report from
  the throwaway page: on a short screen the lines box was down to one line behind a white scrollbar of its own.
  Measured on a 1000 x 520 page before the fix: the card was held to 64 px to keep the result box under it on
  screen, and inside it the lines box, the only part allowed to shrink, showed 14 px of its 89 px. Two causes, both
  removed: the card was squeezed for what is under it (now only the screen's edge holds it), and its parts could
  shrink (now none does: a held card scrolls whole, with the thin scrollbar of the other lists). The lines box
  itself has no scrollbar any more: it shows its first eight lines with a "more" mark when there is more, and a
  click on it (or Enter / Space) opens it to every line, again to fold it; a click that ends a selection of its
  text does not toggle it. Open or folded is kept while the card shows the same process. After the fix, same
  page, with longer lines: folded 133 px of 267 px with the mark, opened 286 px of 286 px, the result box still
  there. The same card is in the big card's detail pane, which now scrolls as a whole when the box meets the
  screen's height.
- **One process card for both cards** (`process-card.js`, new). The big card's detail pane and the small card's row
  are drawn by the same code, which also holds the palette and the button both use, what counts as failed, and
  how a state and a time read. A card is redrawn only when what it says changes, so a new picture that says the
  same no longer rebuilds it under the pointer or drops a selection in its lines.
- **The big card (the running-agents box, `agent-box.js`) can hide failed processes.** A switch at the end of its
  tab row, "Hide failed", takes every process that has ended and is painted red (failed, timed out) out of the
  list in every tab; it then reads "Show failed (N)" and a line under the list says how many are hidden. Nothing
  is removed: the monitor, its 24 hours, the folders and the alerts are untouched. A failure is still announced
  while the switch is on, and a click on its alert shows its card. A process that is still running is never
  hidden. The switch is offered when something failed, stays while it is on, and is remembered across restarts.
- Tests first, each seen failing for its reason before the code: the shared module missing (`ENOENT`), the view's
  new fields `undefined`, "the detail pane holds the process card", `press is not a function` and
  `setMonitor is not a function`; the two later fixes the same way (the row's text not yet the button; the old
  room rule answering 100 where no limit was expected). `test/agentbox.test.mjs` now also loads the corner on its
  stand-in page; `test/agenthome.test.mjs` has the two page-free rules.
- For a screen reader and the keyboard, a row's card is opened by the row's text (focus, Enter / Space, open or
  not), not by the whole line: the line also holds the row's Stop, and a button inside something marked as a
  button is lost to a screen reader. A mouse click anywhere on the line but on Stop opens it.
- Known, left as it is: with only result boxes on screen there is no fold button (the minus is in the header, which
  is there only while a row is); bringing the corner back replays its short entrance; the box is first drawn over
  the Jarvis bar when it is opened in the same instant the bar appears (seen on the throwaway page; the code that
  places the box was not touched, and the same was not tried on the code before this change).
- Not measured: the installed app; a real agent in a folded corner; Linux and macOS; a screen reader.

### Project ledger, slice 2: lanes, work items wired to the to-do's steps, and news told exactly once (after cb19320)
Spec: `docs/superpowers/specs/2026-12-01-ledger-slice2-lanes-design.md` (sections 4.2, 6 and 8 of the ledger design;
the decision flow, section 7, is not in this slice). Report with every deviation and what is left:
`SLICE2-REPORT.txt` (a hand-over file in the worktree, not part of the commit). Measured by the sidecar's tests (5 new files, 3 extended) and by every test file run on its
own, each with its own temp home: after the review fixes 152 of 153 pass (147 of 148 before the slice; the one that
fails before and after, `brainsetup-sidecar`, expects the Desktop under the temp home and gets this machine's
real one). The sidecar bundle was built (`bundle.sh`) and the lanes restart test passed against that bundle on the
app's own Node (v24.22.2).
**Not run in the real app: not installed, no restart, no deploy. No model has called
the new tool or `plan_steps` with lanes.**
Built after the commit (`bcd8a29`): the Windows release build (`./build.sh`) ended with exit code 0 and produced
`showcase/tauri/src-tauri/target/release/bundle/msi/Jarvis_0.2.12_x64_en-US.msi` (70,103,412 bytes, SHA-256
`AF58AEF6DA79218EA32BFD2401E91C8F2AC2C9D8204E5FA51690370AFAB05ACD`) and
`showcase/tauri/src-tauri/target/release/bundle/nsis/Jarvis_0.2.12_x64-setup.exe` (50,182,044 bytes, SHA-256
`DB390D6113E84C4B59508EC9741C9E1960435F3E55BCFDCF586A65FFDE08EE59`). The sidecar bundled into it holds this slice's
code (its text was searched for four of the slice's own phrases; all four are there). The version number is the same
as the build before it (0.2.12), so that build's two installers, whose hashes are recorded further down, were first
copied to `target/release/bundle-before-slice2/`. Not installed, not started.

#### After the independent review (1 Dec): one bug and three gaps closed
The review (its report is kept outside the repository) found one measured bug and three places where the slice did
less than its spec. All four are fixed test-first; each new test was seen failing for the reason it tests.
Every test file on its own, each with its own temp home, on the final code: 152 of 153 pass, 346 s on Node v26.8.1 (the Node of
the earlier numbers) and 152 of 153 pass on Node v22.23.3; the one failure is `brainsetup-sidecar`, as before.
- **Fixed: a lane wired to two steps left the first one "active" for good** (`ledger.mjs`, `lanes.mjs`,
  `plan_steps`). The ledger kept one "the item this lane serves" on the lane while it let several items list the
  lane, so the lane's end settled only the item wired last. Measured before the fix (the new test, on the old
  code): step 1 `active`, step 2 `verifying`, both naming the same lane. Now a lane serves one open item at a
  time, and the rule is in the fold itself: an `item.owner` event that would give a lane a second open item is
  refused and counted, whoever wrote it. `plan_steps` refuses the wiring in words that say how to move the lane,
  and takes `unwire: [lane]` to take a lane off the step it serves (one call can unwire and wire). A lane
  registered as serving an item is wired to it by the same rules. A step is also settled when a lane that was
  already over is wired to it, and when the last lane still working is unwired.
- **A process is the one on record only when its number and its start time both match** (`procident.mjs`, new;
  `lanes.mjs`). Before, a lane's process was "alive" when any process had its number, so after the system handed
  that number to a new process an ended lane read as running, unknown or orphaned. Now the system is asked when
  each recorded process started (Windows: one fixed PowerShell line; macOS: `ps`; Linux: two files under `/proc`;
  no shell, whole numbers as the only changing part) and that is compared with Claude Code's own `procStart`, or
  with what the ledger recorded at first sight. Another start: the lane has ended (`pid-reused`). A start the
  system will not give: shown as "unverified", never taken for the same process. Measured on this machine: two
  real session files' `procStart` equal the system's answer exactly; one question costs about 0.4 s and is asked
  once per look. **The macOS and Linux readings are checked against kept samples of those systems' output only,
  not on such a machine.**
- **Agents older than the agents manager keeps are adopted too** (`lanes.mjs`, `sidekick.mjs`). The manager lists
  the last 30 days; the registry asked only the manager, so an agent that ended 31 days ago was never on record.
  Now the agents' own folders are read once per launch and each agent that is neither listed nor on record is
  adopted as history (never announced). Measured with the real manager: it does not list a 31-day-old agent, and
  the registry adopts it; and with the real sidecar at launch. Only its title, type, state and end are read.
- **A stop nobody pressed is news, told once; the operator's own stop is not** (`agents.mjs`, `lanes.mjs`). Before,
  no stop was ever told, so a session that disappeared or a process that died went on record unheard. Now who
  stopped an agent is recorded where the stop happens (`stoppedBy`: the operator's press or own words, their no to
  a start, the assistant in a turn nobody asked for, the file-edits switch, Jarvis closing) and goes on record as a
  coded label. Every stop is queued for telling once, except the operator's own two. Where the cause is not on
  record (a Claude Code session whose process is gone, an AgentOps run whose status says cancelled) it is told.
  The news has its own wording for a stop ("ended, and how it went was not measured"), neither a failure nor a
  success.
  - **Operator ruling (1 Dec, 19:14): approved.** The operator's own stop events stay silent because the operator
    already knows they caused them; assistant, system and unknown-cause stops are news told exactly once. This is
    the approval the re-review required before commit.
  - **Noise this adds, on purpose:** every Claude Code session that ends on this computer is told once (at the next
    look, up to 15 minutes later); an agent cut off by Jarvis closing is told once at the next launch as well as
    being asked about by the existing resume question; an AgentOps run that was cancelled is told once.

#### Added
- **Lanes on the ledger** (`lanes.mjs`, `ledger.mjs`). A lane is anything that works somewhere: one of Jarvis's own
  agents, an AgentOps run, a Claude Code session. Before, who was working where lived in three places that did not
  agree (the agents' folders, `~/agentops/runs`, `~/.claude/sessions`) and none of it survived as one record. Now
  each lane is registered under its tool's own id (`jarvis-agent:acvt`, `agentops:<run>`, `claude-code:<session>`),
  looked at again by code alone (no model call) at launch and every 15 minutes with the projects, and ended once.
  - An end is final: a lane seen "running" after it finished is refused and counted, never applied. A continued
    agent run is a new lane that names the one before it.
  - A look that finds nothing new is one short line (260 bytes measured). A probe that fails, or a scan that runs
    out of time, writes nothing and ends nothing.
  - A lane whose record is gone ends only when its process is gone too; otherwise it is shown as unknown or
    orphaned, with why.
  - What was already over when the ledger first looked is adopted as history (marked unverified where nobody
    measured the outcome) and never announced.
  - Only a title, a state and a coded label for the evidence are written (`agent=done`, `marker=done`, `exit=1`).
    What a lane was asked, what it printed, ran or made, and the question it waits on, are never kept: the schema
    has no field a command line or a file name fits in. Measured on real folders: a run's log and its DONE marker,
    an agent's brief, report and question, and a session file's other fields do not appear in the journal.
- **The agents manager tells the ledger of every start and end as it happens** (`agents.mjs`, a `hooks` option):
  started, prepared and waiting for its Start, done, failed, stopped, refused at its start question. A hook that
  throws is logged and the agent starts, runs and ends exactly as before.
- **News told exactly once** (`lanes.mjs`, `sidekick.mjs`). A lane that finishes, fails or runs out of quota is
  queued once, and marked delivered when the news desk tells it; both marks are in the journal. Before, an AgentOps
  run that finished while Jarvis was closed was never told (the monitor takes what it finds at launch as its
  baseline). Measured with the real sidecar: a run finishes while Jarvis is closed; the next launch records its end,
  queues it once and tells it once; a third launch queues and tells nothing. A lane the agents' own news or the
  monitor is already telling is left to it, so it is told by one voice. (Stops: see "After the independent
  review" above.)
- **The visible to-do is on record, with the lanes working on each step** (`plan_steps`, `tools.mjs`,
  `sidekick.mjs`). Each step is a work item; `plan_steps` takes `lanes: [{step, lanes}]` and at most four lanes are
  wired to one step (the fifth is refused, in words). A step's line on the card is followed by its lanes and their
  states. An agent's "done", and a step whose tool calls came back, make the item "verifying", never "done": done
  needs measured evidence or the operator's word.
- **`lane_status`** (one new tool) and one line in the live state: the lanes by state, how old that knowledge is,
  the step each serves, and what is not measured.
- `"ledger": false` switches lanes off together with projects: no look, no write (measured with the real sidecar).

#### Changed
- `ledger.mjs`: ten new kinds of event (`item.*`, `lane.*`, `notify.*`). A project event is written byte for byte
  as before; the existing ledger tests pass, with three assertions in `ledger-schema.test.mjs` updated because they
  pinned the old list of kinds. A snapshot saved before these tables existed is thrown away and the journal is read.

#### Known, left as it is
- A process whose start time the system will not give stays "unverified" (it may be another process with the same
  number); a number that changed hands before the ledger's first look at an AgentOps run is caught only when the
  new process started more than a minute after the run's record was last written.
- Codex and Devin app sessions: no adapter. No tool yet to register a lane by hand. A Claude Code run started by
  Jarvis shows as two lanes (the agent and its session), not linked. **Not measured: whether such a run leaves a
  session file; if it does, its end is now told twice (the agent's result, and "its session ended").**
- Earlier runs of a continued agent are named as the newer run's parent but are not lanes of their own.
- A step of a to-do that was replaced stays open with its lanes until they are unwired (`plan_steps` says so when
  one of them is wired again).
- Nothing is pruned: lanes, items and notifications stay in the state. Measured with 300 lanes: the first scan
  took 542 ms and wrote 344 KB, the snapshot was 219 KB, and the news desk's look cost 0.1 ms.
- Not measured: the real app, a model using the tool, the to-do card with lanes in the overlay, macOS and Linux.

### Running-agents visual control box and notifications lane (after 8e7a63a)
Measured by the sidecar's automated tests (`agentmonitor.test.mjs`, `agentbox.test.mjs`, `agentmonitor-sidecar.test.mjs`,
`surface.test.mjs`, `notch.test.mjs`, `capsule-dock.test.mjs`, `toolschema.test.mjs`, `uiwire-sidecar.test.mjs`,
`safety.test.mjs`, `agentpolicy.test.mjs`), a full per-file sweep of all 141 test files (138 of 141 pass; the same 3
pre-existing Windows-environment tests `brainsetup-sidecar.test.mjs`, `livebrain.test.mjs`, and `skipallow.test.mjs` fail
as on the clean base), a read-only live scan against `~/agentops/runs`, the sidecar bundle build (`bundle.sh` + `node --check`),
and `cargo check` on `showcase/tauri/src-tauri`. Not yet visually exercised in the running desktop binary (live Jarvis was
intentionally left running and untouched).

#### Added
- **Visual running-agents box attached to the active-screen thought/status bar (`showcase/jarvis/agent-box.js`,
  wired through `showcase/jarvis/notch.js`, `host.js`, `core.js`, `agent.js`, `desktop.html`).** Adds a collapsed/expanded,
  selectable, movable control surface launched directly from the active-screen thought/status bar (`Jarvis.notch` capsule
  pill `.nc-rbtn-agents`, capsule output header `.nc-btn-agents`, and Classic-mode Thought Process header `.jt-agents`).
  Shows each active/recent agent's name, lane (`internal` or `external`), live state pill, ticking elapsed time, latest
  meaningful activity/evidence, and an inspector pane with log tail and contextual actions (Allow/Deny, armed Stop,
  Open folder / Run folder, Copy, Acknowledge, and one-click launch of the existing refreshing HTML AgentOps dashboard).
  Drag clamps within screen safe bounds, persists position in `jarvis.agentBox.pos` (double-click re-attaches to the status
  bar), obeys `surface.js` (`close`, `move`, `copy`, `--jarvis-opacity`), participates in click-through hit testing (including
  Linux `set_hit_rects`), and stays completely hidden when zero agents are active and no unread alerts remain.
- **Unified agent monitor & notifications lane (`showcase/tauri/sidecar/agentmonitor.mjs`, wired into `sidekick.mjs`,
  `agents.mjs`, `tools.mjs`).** Combines internal Jarvis background agents with strictly read-only inspection of external
  AgentOps runs under `~/agentops/runs` (`run.json`, bounded tail reads of `stdout.log`/`stderr.log`, `DONE.txt`,
  `BLOCKED.txt`, and OS PID liveness). Classifies general event evidence across `finished`, `blocked`/needs-input, `failed`
  (including `exited-unread`), `timeout`, `stale`/no-output, and `quota`/rate-limit signals; deduplicates unchanged events;
  persists operator acknowledgement state in `~/Jarvis/Data/agent-monitor-state.json` (never writing into external run
  folders); drives a blinking/pulsing operator attention indicator on the thought/status bar and running-agents box until
  acknowledged (respecting `prefers-reduced-motion`); and delivers structured events internally to Jarvis via `<live-state>`,
  `newsDesk`, and the read-only/ack `agent_monitor` tool.
- **Refreshing HTML AgentOps dashboard integration.** Preserves the existing AgentOps HTML dashboard (`live.html` /
  `dashboard.html` / `dashboard-data.json`) untouched, exposes a backward-compatible `toDashboardData()` snapshot shape, and
  opens the live loopback dashboard URL or static `dashboard.html` through `safety.mjs` (`checkLink`/`checkOpen`) without
  exposing local server tokens to the overlay DOM or logs.
- **Automated fixture and end-to-end tests (`agentmonitor.test.mjs`, `agentbox.test.mjs`,
  `agentmonitor-sidecar.test.mjs`).** Covers external fixture states (active, completed, failed, exited-unread, blocked,
  stale/no-output, timeout, quota/rate-limit), strict read-only preservation on external run folders, notification deduping
  and persisted acknowledgement, internal Jarvis signal delivery, UI state mapping, attachment to `notch.js`, selection,
  dragging/bounds clamping, and real `sidekick.mjs` IPC round-trips.
### Project ledger, slice 1: tracked projects and their measured git state, kept across restarts (after 6978012)
The first slice of the orchestration ledger. Design (approved 1 Dec, this is its section 14 only):
`docs/superpowers/specs/2026-12-01-orchestration-ledger-design.md`; plan:
`docs/superpowers/plans/2026-12-01-orchestration-ledger-slice-1.md`. Measured by the sidecar's tests (7 new files, 2
extended), by the slice's own code looking at two real repositories on this machine with a scratch ledger folder, and
by every test file run on its own: 143 of 144 pass (launched from Git Bash; 137 files before, 7 new); the one that
fails, `brainsetup-sidecar`, also fails on the base commit from the same shell (its Desktop path and temp-folder
cleanup on this machine). The sidecar bundle was built (`bundle.sh`), and the restart test passed against that bundle
on the app's own Node (v24.22.2) as well. **Not run in the real app: no build of the app, no restart.** Nothing is
tracked until a project is registered in a build that has this.

#### Added
- **A record of projects that survives a restart** (`ledger.mjs`). Before, nothing on disk said which projects exist
  or what state they were last seen in: that lived in the conversation, in a learned skill telling the model to "keep
  the ledger yourself", and in agents sent out only to poll (11 of the 24 agent records on this machine were
  watchers). Now there is a journal under `~/Jarvis/Data/ledger/`: one event per line, appended, never rewritten, and
  the state is worked out from it.
  - Every fact says how it is known (`measured`, `inferred`, `operator`, `unverified`) and when. "Stale" is never
    written: it is worked out from a fact's age when it is read (git: 15 minutes).
  - A look older than the one held changes nothing, whenever it is written. A project's name, other names and goals
    change only on the operator's own statement.
  - A damaged line is skipped and counted; what a newer version wrote is kept and counted; neither stops the rest.
  - `snapshot.json` is a cache for a fast start, believed only while it still matches the journal and is unedited.
  - Measured: 8 processes appending at once, 1,208 events, none lost or torn, lines of the full 8,192 bytes among
    them (the three ways Jarvis's other files are written kept 106, 376 and 302 of 1,200 updates from 4 processes,
    measured before this was built). The last line cut at every byte costs that one line and nothing else. A writer
    killed between an append and the next snapshot loses nothing. Built test-first; the concurrent test found one
    defect on the way (an event dated in an earlier month went to an earlier file and was read before the project it
    belonged to): the newest file is now always the one written to.
- **A read-only look at a repository** (`gitprobe.mjs`): where it is, its remotes, and for each worktree the branch,
  the commit and how many files are changed. Four fixed git commands, no shell, no fetch, no network, 5 s each.
  Measured: nothing under `.git` is created or rewritten by a look (a plain `git status` rewrote git's index in the
  same situation); a program the repository names in `core.fsmonitor` is not started; remote addresses are kept
  without their credentials; counts are kept, never file names. On this machine a look took 479 ms for a repository
  with 5 worktrees and 325 ms for one with 3.
- **Tracking, the look every 15 minutes, and the status view** (`projects.mjs`): two tools, `project_status` and
  `project_register`, and one line per tracked project in the live state. A project is tracked only on the
  operator's own press (a trusted question: not the model, not Skip Allow prompts, not an untrusted answer). The same
  repository is one project however its folder is spelled and whichever worktree it is found from. A look that fails
  keeps what was last seen, and the view says how old that is and that the look failed; it says "not measured" for
  who is working there and for the remote itself. Measured against the real sidecar (`ledger-restart-sidecar`):
  killed hard, with a journal line cut short, the next launch looked at the same project again by itself, saw the
  commit made meanwhile and reported the one damaged line. On two real repositories the view's branch, commit, counts
  and worktrees were the same as git run by hand at that moment; 20 minutes later with the look blocked, both were
  shown as STALE with their age.
- **Safety** (`safety.mjs`): `git worktree list` is classed as only looking (it asked before; `add`, `remove`,
  `prune` and `move` still ask). `checkLedgerRoot`: the ledger may look at the folders a coding tool may work in and
  at Jarvis's own checkout, never at a whole drive, the home folder, a secrets or system folder. A test holds every
  command the probe runs to the "only looking" class, word for word.
- `"ledger": false` in `settings.json` switches all of it off: no look, no write, and the tools say so.

#### Release-review hardening
Independent review of the integrated branch found two ordering defects before release. They are fixed at the gate,
not by special cases: registration now separates harmless repository identity (root, common directory and worktree
metadata) from measurement (remotes and working-tree state), so a full git measurement never runs before the
operator's confirming press or an earlier press for that repository; and a successful observation clears a recorded
failure only when the success is not older than that failure, so a delayed older success cannot hide a newer failure.
The probe also refuses git older than 2.31 because the environment override that disables a repository-named
fsmonitor program cannot be trusted there. Measured by failing-then-passing regression coverage in `projects.test.mjs`
and `ledger-stale-write.test.mjs`, plus passing `gitprobe.test.mjs`, `safety.test.mjs` and `toolschema.test.mjs`.
Release measurement on the integrated branch: all 148 sidecar test files were run in one continuous coverage pass
(the first runner was externally killed after `agentrun`; continuation harnesses completed the remaining files exactly
once). 145 passed. The three failures are the already documented Windows-environment failures `brainsetup-sidecar`
(temp cleanup `ENOTEMPTY`), `livebrain` and `skipallow` (the POSIX `rm` expectation does not delete through the Windows
shell); none is in the ledger path. The Windows release build completed after the fixes, producing
`showcase/tauri/src-tauri/target/release/bundle/msi/Jarvis_0.2.12_x64_en-US.msi` (70,074,740 bytes, SHA-256
`5415C2B46D02D1CFDA144C46D295BAD7C594384B5177FB9169AB53E4B7C75304`) and
`showcase/tauri/src-tauri/target/release/bundle/nsis/Jarvis_0.2.12_x64-setup.exe` (50,187,438 bytes, SHA-256
`B0904361C335AA7AC80E8B2F3C8D14BD87D20EE63E6A12BB8B9AD2DA582F1A24`). The bundled sidecar passed
`node --check` and contains the approval-order and git-version gate. The packaged `jarvis-node.exe` ran the bundled
sidecar against a scratch home: first launch measured a declared repository, a hard kill followed, and the restarted
sidecar measured the newer commit from the same ledger. Not yet installed or runtime-verified as the interactive
desktop app.

#### Known, left as it is
- No lanes (who is working where), work items, decisions or notifications yet: those are the later slices of the
  design. The "Watch …" agents and jobs are not replaced by this slice.
- Git repositories only, and only branches that are checked out in some worktree are seen.
- "Ahead/behind" is as of the last fetch; no fetch is ever made, so whether the remote moved is not measured.
- git itself may run a repository's own content filters while it compares files (as any `git status` does), so
  only repositories the operator chose to track are ever looked at.
- Every tracked project is looked at every 15 minutes; telling active from dormant needs lanes and items.
- There is no switch in the panel: `"ledger": false` is set by hand.
- A look that finds nothing changed adds one short line (about 230 bytes) to the journal: about 22 KB a day per
  project. Not measured over weeks; the journal is one file a month and is never trimmed yet.

### Capsule: upright at the side edges, and it remembers where it was left (after f12bcb6)
Measured on an offline copy of the overlay page driven in a browser (1024 x 768), before and after, and by the
sidecar's tests: `capsule-dock.test.mjs` (new) and `notch.test.mjs` pass on the final code; every test file run on its
own gave 134 of 137 on the final code (the 3 that fail also fail on the clean commit on this Windows machine).
Not yet seen in the real app at the time of writing.

#### Added
- **Dragged against the left or right edge of the screen, Jarvis stands upright along it.** Before, nothing looked at
  the side edges: the drag only kept the flat pill on the screen, so it stopped 8 px short of the edge and stayed
  flat (454 x 40 on the test page, at either edge). Now the pill docks when the pointer dragging it comes within
  28 px of a side edge and lets go only when pulled more than 96 px away, so it never flips back and forth at the
  boundary. Docked, it is 40 px wide and 6 px off the edge, with the name at the top, the lens under it, the status
  and its buttons at the bottom, the words reading top to bottom and the waveform drawn upright; dragging slides it
  along the edge, kept below the menu bar and above the taskbar. The output box opens beside it, toward the middle
  of the screen, the usual way round, and is moved up as far as it needs to stay on the screen. Pulled away it lies
  flat again; a double-click on the name still sends it back to the top centre.
- **Where it was left is still there after a restart.** No dragged position used to survive one: the capsule came
  back under the top edge every time. The place (docked or not) is saved when a drag ends, in the page's own
  storage under `jarvis.capsule.pos`, and forgotten when the capsule is sent back to the top centre. A saved place
  that cannot be read, or no storage at all, means the usual place and nothing else.

#### Changed
- **Upright, the pill is as long as its contents, not as long as the flat pill is wide.** The flat pill keeps its
  lens dead centre, which makes it twice its longer half; turned as it is that came to 566 px while thinking, most
  of a 768 px screen. Upright the lens sits right under the name: 384 px in the same state.
- **Turning is a cut, not a morph.** Half-way between lying flat and standing upright the pill was a square box
  with its contents on top of each other for a quarter of a second; the size change is not animated for that one
  step. The point the pill was taken hold of stays under the pointer through the turn, and an output box that had
  been dragged off on its own goes back to the pill (its offset was from under the pill; it now opens beside it).

#### Fixed
- **Picking the notch style takes effect again.** Since round 1 the setting's handler re-applied the look the
  capsule already had, so the notch style (`spread`, for Macs with a notch) could never be switched on, and a
  capsule dragged away and sent back to the top centre kept the floating look. The look is now decided in one
  place from the setting and the place: the floating pill when that is the style picked, when it has been dragged
  away from the top edge or when it is docked to a side, the notch shape only at the top edge.
- **A capsule placed somewhere no longer morphs in from a size it never has.** The first time it came out after
  being placed, it grew from 180 x 32 (the size before anything is measured): the "no animation for the first
  frame" was set in a way a placed capsule's own animation rule overrode. Invisible before, because no placed
  capsule ever came out for the first time; with the place remembered it would have shown on every launch.
- **The capsule's tests run on the capsule the app shows.** Their stand-in page never passed the class attribute to
  the class list, so `notch.test.mjs` had been exercising the notch shape by accident.

#### Known, left as it is
- Nothing else makes room for an upright pill: with the default places, a pill docked low on the left sits over the
  left end of the pinned-outputs box, and one docked low on the right may sit over the job boxes. Both can be
  dragged. The top edge has a rule for this (boxes are placed below the capsule); the sides do not.
- Game mode's panel (right edge) and a pill docked right do not know about each other.

### UI/UX round 2 (after b964699, on top of the round-1 work: persistence, draggable shell, opacity)
Not yet run in the real app: no build or restart was done in this session. "Measured" below means the sidecar's tests
(each file run on its own: 133 of 136 pass, the 3 that fail also fail on the clean commit on this Windows machine) and
an offline copy of the overlay page driven in a browser, before and after.

#### Fixed
- **Every control on an output box now does what it says.** Round 1's Cancel, Copy and thought-process buttons sent
  messages the sidecar had no handler for, so Cancel did nothing, Copy showed "Copied" without copying (the overlay
  is never the focused window, so the page's own clipboard call is refused), and the toggle reset on every launch.
  The sidecar now answers all of them (`uiwire.mjs`): Cancel goes through the one Stop path, Copy is written by the
  sidecar and the button says Copied only when it reached the clipboard ("Copy failed" otherwise), and the
  thought-process switch and the see-through level are saved settings sent to the overlay when it loads. Measured:
  old sidecar sent 0 settings messages and saved nothing; new one sends them, saves both, and they survive a restart.
- **Overlay controls no longer go dead after an agent is killed mid-action.** "Jarvis is acting in another app" let
  every click through the overlay and was only switched off by the action's own "done"; an operator agent killed by
  its time limit, Stop or a crash never sent it, so Open folder, Stop, Allow and the capsule stayed dead. It is a
  lease now (it runs out a little after the longest an action may take), and the agents manager says "done" for an
  agent that dies while acting. Measured: both reproduced as failing tests first (`hostlease`, `agentgates`).
- **"Open folder" on a finished job always answers.** An agent the manager didn't know (yet), or an open that failed,
  ended in silence with nothing logged. Every press now shows "Opening…", then "Opened" or why not, and is logged
  (`agent_open`). A press right after a restart waits for the saved agents instead of finding none.
- **Stop works on a Claude Code run that is still waiting for its Start** (it did nothing and the row stuck on
  "Stopping…").
- **Pressing the talk keys no longer aborts the running request.** In the logs it did, 23 times a day. Voice is a side
  lane now (`sidelane.mjs`): while a job runs, a question is answered alongside by a call with no tools, an
  instruction is noted for the job, and anything that would interrupt asks first ("Queue it" when nobody chooses).
  Typed text may interrupt, and what it interrupts is kept. Measured: the lane's logic and the sidecar's wiring by
  test; **not measured against a live model or a real microphone**. A Gemini Live call still stops a running Classic
  request when it opens (unchanged: two brains acting at once needs its own decision).
- **Switches that didn't tell the truth.** "Skip Allow prompts" stayed on, hidden, when "Allow file edits and commands"
  was switched off, and came back by itself; it now goes off with it. A background Claude Code run kept editing after
  the switch was turned off; it is stopped. The switch was named three ways and the model was told to look for it in
  a tray menu that has no such item; it has one name and the right place everywhere (`toggles.mjs`).
- **Round-1 defects found on the way:** hidden buttons still showed (Cancel with nothing running) and an empty bar
  sat in every output box; closing the ask bar with × threw away what was typed; the settings panel ignored the
  see-through setting (its opening animation overrode it) and its new Minimize and Hide buttons had no code behind
  them; the capsule had two competing agent lists, one never fed; two tests round 1 broke (`askbar`, `notch`).
- **The shell compiles again.** Round 1 removed `use std::time::Instant` from `main.rs`, which `sidecar.rs` was still
  using through `use super::*`, so a release build stopped with two errors. `sidecar.rs` now names the import itself.
  Measured: `cargo check --release` went from 2 errors to finished (Windows; the macOS and Linux builds use the same
  line and were not compiled here).

#### Added
- **One policy for every box Jarvis shows** (`showcase/jarvis/surface.js`). A surface registers how it can be closed,
  moved and copied from and how it obeys the see-through setting, and is refused if one is missing; an audit names
  any box on the page that never registered, and a test fails when a script adds one without registering. The agents'
  corner gained drag, Copy and see-through; drawn cards a text Copy button and see-through; the hologram see-through
  and Copy. Measured on the page: audit empty, every visible box at the set opacity.
- **Pinned outputs** (`showcase/jarvis/pins.js`). An output about to be replaced (the next reply, the talk keys, a new
  conversation) goes to a stack instead of vanishing, and stays there, through restarts, until its × or Clear all.
  Nothing is dropped to make room. Before: the talk keys wiped the box (measured on the old page).
- **Agents in the main capsule**: each background agent's live step with its own Cancel; the capsule's Cancel stops
  only the running answer.
- **Resume after a stop, close or crash** (`inflight.mjs`). Each request is on disk while it runs, and agents that
  were running are marked as cut off. At the next launch each cut-off job gets its own question (Resume, Not now,
  Discard); only a real press answers it (Skip Allow prompts never does, an untrusted answer counts as "Not now",
  which keeps the job on record). An agent an earlier version stopped with "Jarvis closed" in the last day is offered
  too, so the restart that brings this in doesn't lose what it stopped. Measured against the real sidecar
  (`resume-sidecar`).
- **A live window registry** (`windows.mjs`): the open windows, refreshed every 6 s and given to the model with their
  ids, so a window behind others can be read and worked on by id without bringing it forward (`read_window` now takes
  a window id; it used to wrap it as an app name). Limits of today's helper, unchanged: minimized windows and browser
  tabs aren't listed, and typing, keys, scrolling and web fields still raise the window. Measured: registry logic by
  test; **not measured on a real desktop**.
- **Settings**: "Show thought process" and a see-through level on the General page; what each switch covers and what
  overrides it is said under it; Game mode says what it is doing right now. A trace of what the overlay did by itself
  (a box folded, moved, dropped) goes to the log (`ui_trace`), for the "Open folder re-expands the output" report,
  whose cause was not reproduced.

### Changed (after 6064d56)
- **Approval answers visibly land in the capsule instead of the prompt simply mutating into whatever state came next.**
  The close path now carries the chosen visible answer through, and the capsule holds it briefly before the turn's
  normal status takes over. Measured: `host.js` and `notch.js` pass `node --check`; the visual result is not measured
  because the release UI was not rebuilt and restarted in this session.

### Added (after 109bbe4)
- **Jarvis can now inspect its own program read-only, and in-house edits need the operator's yes.** Until now the
  safety layer treated even read-only access to Jarvis's own code, logs, crash dumps, PDBs and build artifacts as
  self-modification, so crash diagnosis and self-maintenance were slow or impossible, and the agent rediscovered
  local tools on every prompt.
  - **Effect-based operation classes** in `safety.mjs`: `self_read`, `self_execute_readonly`, `self_write`,
    `external_write`. Reads of source, logs, crash dumps, PDBs, build artifacts and git state pass through the
    audited path; every mutation of Jarvis's own files still requires approval. Measured: read-only crash-dump and
    PDB inspection went from blocked to allowed (13.27 ms).
  - **Operator approval gate for in-house edits** (`selfedit.mjs`): ask-first by default, once or session scope,
    expiry, policy-epoch invalidation, audit log. Trusted operator input only — the agent cannot click or type its
    own approval, and Skip Allow never counts. A setting on the General page ("Allow Jarvis in-house edits") turns
    it on. If the safety policy itself changes, existing grants die with it.
  - **Machine-local capability registry** (`capabilities.mjs`): scan once, cache, validate on use, negative-cache
    missing tools, manual refresh. Measured warm lookup 0.20 ms against 331.83 ms cold discovery for
    Python/Node/Git. Machine-local, never committed, secrets stripped.
  - **Project knowledge cache** (`projectmap.mjs`): roots, safety architecture files with hashes, build/test
    commands, helper binaries, logs and crash artifacts, incremental invalidation. Measured: locating `safety.mjs`
    11.45–31.79 ms down to 0.82 ms; latest-log tail 252.19 ms down to 5.61 ms.
  - Wired through `tools.mjs`, `sidekick.mjs`, `mcp.mjs`, `codetools.mjs`, the UI trust path, hands-win `logic.rs`
    and macOS `hands/main.swift` (the macOS side is not measured on Windows). Tests: `safety` (+134 lines),
    `selfedit`, `capabilities`, `projectmap`.
  - **Known remaining gap, measured on the first evening:** read-only operations that name the running executable
    path or the Data folder are still refused by a conservative guard — the classifier does not yet reach every
    read-only surface, and a read can be misread as an intent to change. Fix in progress.

### Added (after 8f1e12c)
- **Jarvis can hand work to your own Claude Code and to Antigravity, after your yes for each run.** Until now it used
  Claude Code only as its brain ("Sign in with Claude"), with Jarvis's tools; your Claude Code's own tools, skills,
  plugins, MCP servers and CLAUDE.md were out of reach. Design: `docs/superpowers/specs/2026-11-29-claude-code-agents-design.md`.
  - **A new background agent type, `claude_code`** (`use_claude_code`, only when you name Claude Code). Your own
    `claude` (on PATH or `~/.local/bin`, signed in) runs the task through the Claude Agent SDK with its own tools and
    your user settings. A project's own settings load only when Claude Code already trusts that folder. It shows a row
    in the corner, can be stopped, reports its result and cost, and can't be scheduled.
  - **Nothing starts before your yes for that run**, also with Skip Allow prompts on. The run waits on its row, and the
    question names the task, the folder, the access and the model. A yes counts from the row's Start, or from your own
    words in a request of yours said after the question. Agent news, jobs and reminders never count, and a Live call
    uses the row. With two runs waiting, a bare yes approves neither.
  - **Two access levels:** Edit files (`acceptEdits`, shell tools refused) or Full access (`bypassPermissions`). The
    question says that commands aren't limited to the folder.
  - **Jarvis's hard blocks still apply inside a run** (`ccguard.mjs`, a `PreToolUse` hook, which runs in every
    permission mode). Secrets are never read, Jarvis's own folders and the second brain's evidence are never written,
    and what `classifyCommand` never runs stays refused.
  - **Folders** (`checkProjectFolder`): anywhere a project can be, also outside the home folder. Never Jarvis's own
    folders, a system or startup folder, a secrets folder, a whole drive or the whole home folder. A brief that names
    a locked folder is refused too.
  - **Limits for these runs:** up to 2 hours of work, 15 minutes without news before it counts as stuck, no turn cap of
    Jarvis's own. A run waiting for its yes takes none of the 3 working slots.
  - **Antigravity** (`use_antigravity`, only when you name it): after a yes, an agent chat opens in its window on a
    folder. Antigravity has no headless mode, so the results stay there.
  - **Managing both** (`coding_tool`): looking needs no yes (`mcp list` / `get`, `plugin list`, `agents --json`,
    `doctor`, versions, extensions). Every change is asked (`mcp add-json -s user` / `remove`, plugin install,
    uninstall, enable and disable, `update`, extension install and uninstall, `--add-mcp`). Nothing goes through a
    shell, so a prompt or name can't run anything.
  - **Never run, from Jarvis or inside a run:** `claude purge`, `auth`, `setup-token`, `ultrareview`, `install`,
    `gateway`, `import`, `respawn`, and `antigravity-ide tunnel` / `serve-web`.
  - Tests: `safety (project folders)`, `safety (coding tools)`, `ccguard`, `claudecodeown`, `claudecodeownrun`,
    `claudecodeagent`, `codetools`, plus `toolschema` for the new schemas. They use stand-ins for Claude Code. That the
    hook fires under `bypassPermissions` in the real Claude Code is not measured yet; a real run is the last step.
  - **Fixed before release (whole-branch review, 29 Nov):**
    - Claude Code's `Monitor` tool runs commands too, and wasn't checked. Now every tool whose input carries a command is.
    - Edit files relied on `canUseTool`, which an allow rule in the user's settings skips. The shell tools and
      `Monitor` are now refused outright (`disallowedTools`), and with Edit files writes stay inside the project folder.
      At both levels, runs can't write Claude Code's own settings (`~/.claude`, `~/.claude.json`), whose hooks run
      commands later.
    - Two Starts could spawn the run twice, and Start then Don't could start it anyway. Now one answer per question
      counts, claimed before anything is awaited.
    - A run's second turn (a message sent to it, or the nudge to call finish) started a fresh Claude Code session that
      knew nothing of the task. It now carries on in the same one.
    - The guard misread `\\?\` paths and `~`, ignored the folder the hook reports, and let searches sweep the home
      folder or aim into `.ssh`.
    - The never-run commands slipped past behind flags (`claude --model x auth`), inside `cmd /c`, `bash -lc` and
      `pwsh -Command`, and through `npx @anthropic-ai/claude-code`. They're now found anywhere in the command line.
    - Folders that hold the home folder, a locked folder or AppData's credentials and startup items are refused, and
      so is continuing a run whose saved folder fails the check.
    - A button Jarvis drew no longer counts as the user's yes. Names and Antigravity prompts can't start with `-`,
      and those prompts and server definitions can't name a locked folder.
    - Turning "Allow File Edits & Commands" off stops a waiting run's yes, `coding_tool` changes and the Antigravity
      hand-off. Runs can't schedule work for later (`CronCreate`, `RemoteTrigger`, `ScheduleWakeup`) or start a
      Claude Code session that outlives them (`claude --bg`).

### Fixed (after e4c8eb1)
- **Jarvis gave up in the middle of screen-heavy requests on Claude Opus 5.5.** It happened 4 times on 29 Nov. After a
  few screenshots, Anthropic refused the next step: "Invalid `signature` in `thinking` block. The block is bound to a
  different conversation… Content before this block differs from when it was created."
  - Cause: on models with preserved thinking, each thinking block is signed against everything sent before it.
    `fitContext` kept only the newest three screenshots, so every new one in the same request turned an older image
    into a text note underneath a block already signed. gg-agent's one repair (strip all thinking, retry) hid the
    first break, and the next one ended the turn.
  - Matched against the saved conversation: each refused block (`messages.69`, `.84`, `.91`) was the first one signed
    while an older screenshot still had its image, refused on the call where three newer screenshots pushed that one
    out.
  - Nothing changes while a request runs now. The three-screenshot cap is decided when a request starts (the newest
    three up to and including it), and that request's own screenshots all stay until the next one. gg-ai already
    leaves out thinking from earlier requests, so changes made at that point are safe.
  - When something before the running request's thinking must change, that thinking is left out instead, while text
    and tool calls stay. That covers the chat going over its budget (older exchanges cut) and a background agent's
    trim (`trimRun`, which shrinks old results on every call once a run outgrows its budget).
  - Tests: `thinkingbind.test.mjs` replays a request loop and checks every signed block against the prefix it was
    made with. On the old code, blocks went out changed from the third screenshot on, and the old `trimRun` failed
    the same check. Two `store.test.mjs` checks now expect the running request's own screenshots to stay.

### Fixed (after cebb381)
- **A scheduled job that needs the screen got an agent that can't see it.** On 29 Nov a job to watch a Figma tab every
  5 minutes and type corrections into it was made as an organizer, because `schedule_job` offered only maker,
  researcher and organizer. Its runs failed one after another. On Opus, the run began writing its own PowerShell UI
  Automation scripts to read Chrome, outside the screen tools and their Allow prompts.
  - `schedule_job` can now make an operator job, and its description says when to pick one. An operator still takes
    the mouse and keys only while the user isn't using them, and only one works at a time.
  - `update_job` takes `type`, so a job made with the wrong kind of agent can be switched. With `run_now`, it switches
    first. A wrong type is refused and changes nothing.
  - A job whose type changed starts a fresh agent of the new type. Before, it carried on in its last run, and a
    continued agent keeps its own type.
  - Agents that can't see the screen are told to stop when a brief needs the screen and to say it needs an operator,
    instead of reaching other apps with scripts.
  - Tests: `screenjobs.test.mjs` (fails on the old code at the first check: no operator in `schedule_job`).

### Security (after e5ff76d)
- **Jarvis can no longer change its own program or settings.**
  - On 29 Nov it patched a test in its own source checkout: `write_file` refused the path, so it wrote a script into
    `~/Jarvis` and ran it with `node`. Commands like that were only "ask", which runs straight away with Allow
    prompts skipped.
  - Jarvis's own folders are now read-only to its tools, for the chat and background agents alike, each with a reason
    of its own: its program (the git checkout it runs from, or where it's installed, never the home folder or above)
    and its settings and memory (`~/Jarvis/Data`).
  - Code that names one of those folders is refused too (`namedReadOnly` in safety.mjs). That covers what an
    interpreter or shell is given inline (`node -e`, `python -c`, `powershell -Command`) and the contents of any
    script a command runs (`node patch.js`, `-File x.ps1`, `run.bat`). Paths count written out, with `\\` or `/`,
    or from the home folder (`~`, `$HOME`, `%USERPROFILE%`, `$env:USERPROFILE`).
  - Measured on that day's real commands: old code "ask" for all of them, new code blocks the patch script, inline
    writes, `git checkout` in its source and writes to its settings. Reading its own logs still works. `git status`
    on its own checkout is blocked too.
  - Second-brain read-only folders behave as before.
  - The start log lists the locked folders. Tests: `safety (own folders)`.

### Fixed (after f9c72ce)
- **Jarvis changed the main model by itself and saved it.** On 29 Nov it moved from OpenAI to Devin after the ChatGPT
  plan ran out, without the user picking Devin, and never went back. Nothing logged it.
  - `ensureModel` picked the first provider that could run whenever the current model looked like it couldn't (its
    sign-in missing for a moment, a CLI that's down), and saved that over the pick. Signing out of one provider did
    the same when the current one merely looked signed out, and so did a sign-in.
  - Reproduced with the real sidecar: Devin picked but missing, an Anthropic key on file. Before, `settings.json`
    said `anthropic / claude-haiku-5-5` afterwards, with nothing logged. Now it still says Devin, and the log has
    `model_change {why: "stand-in", kept: "devin:devin/swe-2-1"}`.
  - One gate (`mainmodel.mjs`): a pick that can't run gets a stand-in for that run only, stays saved, and comes back
    by itself once it can run. The user is told when a stand-in starts and when their pick is back. Only their own
    doing (the Model page, onboarding, signing out of that provider, removing a local server) changes what's saved.
    Every change of the main model is logged with why.
- **API keys can live in `~/Jarvis/.env`** (`ANTHROPIC_API_KEY=…`, `OPENAI_API_KEY=…`; names from each provider's
  key, so all 16 key kinds work).
  - `~/.gg/auth.json` is shared with GG Coder, which deletes a key a provider rejects with a 401, so a key saved once
    could go missing.
  - Jarvis applies the `.env` at launch and before every sign-in check. A key that's missing or different is written
    back (the `.env` wins); unchanged keys aren't rewritten.
  - With no file there, Jarvis writes a template with every name commented out, readable only by the user.
  - The log names keys, never values, and Jarvis's own tools can't read the file (safety.mjs keeps `.env` as a
    secret). Removing a provider whose key is still in the `.env` says so, since the key would come back.

### Fixed (after d3d154b)
- **Every background agent and scheduled job without its own model failed at once on Devin** ("Unknown provider:
  devin").
  - An agent got Devin's own route only when Devin was picked for it: a subagent, a model named in the message, or
    the heavy pick. One that fell back to the default model, Devin, went down the plain API path with provider
    "devin", which the agent worker doesn't have.
  - Seen on 29 Nov: every agent started that day had route `api` with provider `devin` and failed within 0.3 s. That
    included a one-off at 13:38 and the "Supervise Figma Infraconcept redesign" job, run every 5 minutes from 13:43,
    each failure arriving in the chat as news.
  - `cliRoute` (agents.mjs) now routes any agent whose model is Codex or Devin to that CLI, picked or fallen back to,
    at that slot's effort. A signed-out CLI says where it was picked. Tests cover both ways in, Codex, an ordinary
    model, and the signed-out message.

### Fixed (after 8121033)
- **Every Devin side call failed: folds, the memory pass, skill learning, and the memory-server recipes.**
  - With effort levels, the chat's model is a family (`devin/swe-2-1`) that Devin can't run by itself. The chat and
    subagents turn it into the model at the picked effort (`swe-2-1-max`); side calls passed the family as it was.
    gg-core's cheaper "summary" pick on Devin was another bare family too.
  - Seen after deploying `8121033`: the first memory pass and all three recipes logged "Devin can't use the model
    swe-2-1". Reproduced with a real side call (failed in 1.7 s); the resolved model answered in 22.9 s.
  - One helper (`devinChatModel`) now gives the chat's Devin model, and side calls use it. On Devin there's no
    summary pick: its cost tiers say what's on its quota, and the chat's own model is the one known to run (and
    free when the chat's is).

### Fixed (after 87ab023)
- **Jarvis said "I'll remember" and kept almost nothing (6 facts after a whole day of asking).**
  - Facts were saved only by a background pass when a conversation ended, or when a long one was folded. Nothing in
    Jarvis ends a conversation by itself (it resumes on every launch), and with Devin as the chat model Jarvis never
    folds (Devin keeps its own context). The 29 Nov log had 0 memory passes. All 6 facts came from the 6 folds, the
    last one before the switch to Devin. 28 messages had never been read for facts.
  - The prompt told the model "you don't save them yourself … just say you will", so it promised and did nothing.
    Asked anyway, it improvised: a skill (right), a rule file in Devin's own folder, and a blocked write to this
    repo's `AGENTS.md`.
  - New `remember_fact` tool: "remember this" is saved in that same turn, through the same gate as the background
    pass (`cleanFact`: one line, 3 to 240 characters, never anything that looks secret). Every model gets it, Devin
    through the tool bridge, Lite mode too. The prompt now tells the model to call it.
  - The memory pass no longer waits for a conversation to end. It runs once the user has been quiet for 3 minutes,
    straight away once 10 of their messages are unread, and a minute after launch for what an earlier run left.
  - Each pass reads only what came after its mark, a hash of the last message it read and where it was, and moves the
    mark after each part. A long unread stretch goes in parts of up to 40,000 characters. After a fold, reading
    starts after the summary, since the fold read what it replaced. A failed pass waits longer before the next one
    (3, 6, 12, 24, then 48 minutes).
- **Connected memory servers never got anything.** Jarvis could call them only by hand (`use_connection`), and the
  prompt said facts were saved for it.
  - New `memsink.mjs`: every kept fact also goes to the connections switched on under Memory → "Also save to".
  - How to save one fact on a server is worked out once by the side model, from that server's own tools: a recipe of
    1 to 3 calls with `{{fact}}`, `{{id}}`, `{{user}}` and `{{date}}` in their arguments. It's kept in
    `memory-sinks.json` and reused, and worked out again when the server's tools change, or when a recipe that never
    worked fails. In that case the side model is told the error, with at most 3 tries per run.
  - A recipe never uses a read-only tool, nor one that can change, send or delete things, so nothing a server
    already holds is touched. Facts forgotten in Jarvis stay on the servers (one way).
  - Facts already kept are sent too once a server is switched on, up to 25 per run.
  - The user chose to leave `chroma-memory` off: it points at claude-mem's own Chroma folder, which claude-mem's
    worker has open, and two writers can corrupt it.
- **Safety:** connection tools named `clear` or `reset` now always ask, like `delete` and `wipe` (a memory server's
  `clear_memories`). A test case was added.

### Fixed (after ae16b75)
- **The Microsoft voice picker could miss the voice in use (Florian) and show Ava instead.**
  - The resource's voice list comes with the key check, which finished about 10 s after Jarvis started. A Settings
    page sent before then had only the six built-in voices, and nothing sent it again.
  - Measured: the real check takes about 1.1 s and loads 152 voices, Florian included, so the list itself was fine.
  - Now the engine announces when the list is in (`whenVoices`) and the page is sent again.
  - The picker always offers the voice in use and every look's own voice, first, even before the list arrives or
    when the list doesn't rank them in. A picker that doesn't list the selected voice shows another, and touching it
    could save that one.
  - Regression test: it failed before the fix (the voice in use was missing) and passes now.

### Changed (after a772225)
- **JARVIS's Microsoft voice is Florian** (`de-DE-FlorianMultilingualNeural`, male, multilingual).
  - Andrew's Bulgarian sounded foreign, and the native Bulgarian voice Борислав was worse; Microsoft has only two
    native bg-BG voices.
  - Of six male multilingual voices reading the same Bulgarian line (Onyx, Echo and Alloy Turbo, Florian, Ollie,
    Alessio), the user picked Florian by ear as the best in both Bulgarian and English. One voice for everything, so
    no per-sentence switching.
  - The other looks keep their defaults, and a voice picked in Settings still wins.

### Fixed (after be7a886)
- **The Microsoft voice was a woman's for every look, JARVIS included.** Every look got the same default, Ava. Each
  look now has its own (`MS_LOOK_VOICES`), with the same gender as its Gemini voice and all multilingual, so a
  Bulgarian reply is read too: JARVIS Andrew, Ultren Brian, Adrian Andrew, GlayOS Emma, Sarah Ava, Rita Emma.
  - A voice picked in Settings still wins.
  - Genders and availability were checked on the user's own Switzerland West resource (Andrew and Brian male, Ava
    and Emma female; all offered).
- **Changing look while Microsoft was speaking didn't change the voice.** `setLook` fell through to VoiceStudio's
  branch for Microsoft. It now sets the look's Microsoft voice.

### Fixed (after 2c8e2c4)
- **SWE-2.1 had no Effort setting, so it could never run at max.** Devin lists it with 6 levelled variants and 6 paid
  Ultrafast (`-lightning`) ones. `parseModels` gave a family levels only when its levelled variants made up most of
  its entries, so SWE-2.1 fell back to a single "SWE-2.1 Medium" that "doesn't think". SWE-2 and SWE-2 Flash have no
  Ultrafast variants and were right.
  - Now a family has levels when exactly one model in it has two or more levels. Entries without a level at the end
    don't count either way, and Fusion (many different models) still stays a single entry.
  - On the real `devin models` list: SWE-2.1 gets levels low…max, with max automatic since it's Free.
  - On the real Devin: the session offers `thought_level` low…max for SWE-2.1 and accepted max, and a chat turn at
    `swe-2-1-max` answered in 2.6 s.
  - Regression test with SWE-2.1 exactly as Devin lists it: it failed before the fix (`swe-2-1-medium`) and passes
    now.

### Added (after 1fa7378)
- **Devin effort levels, Max by default where it's free.** Each Devin family (SWE-2, SWE-2 Flash, SWE-2.1, …) is now
  one model on the Model page, with Jarvis's Effort setting showing the levels Devin lists for it (`parseModels`
  families).
  - The automatic level is **max wherever `devin models` marks the max variant Free** (today SWE-2, SWE-2 Flash and
    SWE-2.1), else medium. It follows Devin's own labels; no family is named in code.
  - It applies to the chat and to Devin subagents, per slot (`devinLevelFor`). Off is the lowest level.
  - Levels are read from Devin's list (`devinLevels`), because gg-core reports only `["max"]` for a model registered
    at runtime.
  - An older pick naming one variant (`devin/swe-2-flash-medium`) is moved to its family at startup.
  - How it reaches Devin: a session accepts **one model id per family** (devin 3000.15: `model=swe-2-flash-max` is
    "Invalid params"; `swe-2-flash-medium` is listed), and the effort is its own `thought_level` setting.
    `DevinLink` now sets the family's accepted id and then `thought_level`, using the nearest offered level up
    (`acpChoice`, `nearestLevel`).
  - Measured on the real Devin: SWE-2 Flash at max answered; the measured turn took 1.4 s, against 2.7 s at medium
    (one sample each). Before this fix, max was refused.
- **Microsoft voice (Azure AI Speech), selectable in Settings → Speaking.** `microsoft.mjs` is a speaker engine like
  Gemini's.
  - One REST request per sentence to `https://<region>.tts.speech.microsoft.com/cognitiveservices/v1`, a few at a
    time, with SSML, a User-Agent and `raw-24khz-16bit-mono-pcm`. That's headerless 24 kHz PCM, the speaker's own
    format, so there's no decoding. Audio is handed on in the order said, and half samples are carried over.
  - Jarvis's voice cues become `mstts:express-as` styles, only those the chosen voice lists. Sounds are dropped.
  - The key and region are typed in Settings and saved together in the OS's secret store (`makeCred`). The key check
    reads the resource's voice list, which feeds the voice picker (multilingual, Bulgarian and English voices) and
    the style map.
  - The default voice is `en-US-AvaMultilingualNeural`, which Microsoft lists as recognizing Bulgarian.
  - Errors say what to do (key and region refused, free allowance used up, voice not in this region), and replies
    stay text. It never switches to a paid service on its own.
  - The free tier (F0) is 0.5 million characters a month, about 5,400 replies at the 92 characters per reply
    measured today.
  - jarvis-live's Microsoft voice is the unofficial Edge Read Aloud service through `edge-tts`. That library uses
    one public token built into it plus a clock-based `Sec-MS-GEC` value, and no user credentials (checked in its
    code). This is the official, keyed route instead.
  - `keyForm` in the panel takes an optional extra field, used for the region. The panel preview takes
    `?tts=microsoft`.
  - Tests: `test/microsoft.test.mjs` (request, SSML and escaping, styles, ordering, errors, stop, credential, voice
    list, speaker entry, sidecar and panel glue). Not yet run against a real key.

### Added (after 401977c)
- **A launcher for Windows: `Start Jarvis.cmd` (double-click), which runs `start-jarvis.ps1`.** It starts this
  checkout's debug build (`showcase/tauri/src-tauri/target/debug/jarvis.exe`), building it first with Git Bash
  (`./build.sh dev`) when it isn't built yet. On a fresh checkout it installs the sidecar's packages first
  (`npm ci`), because the build needs esbuild from them.
  - `-Restart` stops this checkout's Jarvis first. `-Build` rebuilds first. `-Shortcut` also puts a "Jarvis"
    shortcut on the desktop; `-ShortcutDir` puts it elsewhere.
  - Already running: it says so and changes nothing.
  - It only ever stops processes whose program is in this checkout's `target\debug`, so an installed Jarvis or
    another checkout's is never touched.
  - The debug build's console window is hidden. What Jarvis prints goes to `target\debug\jarvis-launch.log` (and
    `.err.log`).
  - It finds Git's own `bash.exe` through `git`, not whichever `bash` is first on the PATH (that can be WSL's).
  - It works from wherever the folder is (paths come from its own location), in the stock Windows PowerShell 5.1.
  - Tested on this PC: already running; `-Restart` (new process, window up); `-Shortcut` into a temp folder (target,
    icon, minimized); `-Build` (74 s, then started).

### Added (after b4485d1)
- **Drag: Jarvis can draw in Paint (Windows).** It had no way to hold the mouse button down and move, only single
  clicks (`act_in_app` steps, and the hands helpers' `click` pressed and released at one point). Asked to draw a school
  in Paint, it truthfully said it couldn't. `act_in_app` now has `{do:'drag', path:[[x,y],…]}`:
  - It takes points in the latest screenshot's pixels and maps them like `click_at` (a screenshot from this request,
    the window where it was), then the Windows helper presses, moves through the path and lets go (`act.rs`).
  - Safety, like a click: Allow actions must be on, and the protected (`HANDS_OFF`) apps are checked at **every**
    point of the path, not just the start. A path must stay inside the target window and have 2–500 points
    (`logic.rs` `drag_problem`). It borrows the real cursor, waiting for the user to let go first.
  - The moves are real input events (`SendInput` absolute moves, `logic.rs` `abs_mouse`), walked in steps of at most
    6 px (`drag_moves`).
    - The first try moved the cursor with `SetCursorPos`, and Paint's brush only sampled it: corners were lost and
      lines cut across.
    - With real moves, a test school (building, roof, door, two windows, a flag; eight drags) came out right on the
      real Paint.
  - Offered and run on Windows only. The Mac helper has no drag yet (Swift can't be compiled and checked here), so on
    macOS and Linux the step is refused in words and isn't in the tool's description.
  - Tests: drag checks in the helper's self-test (`cargo test`, `jarvis-hands --self-test`), plus `hands.test.mjs` for
    the mapping, the 500-point limit and the refusal elsewhere.

### Fixed (after 62a824b)
- **The chat never switched from a used-up ChatGPT plan to the saved OpenAI API key.** gg-core serves the API key
  instead of the plan once the plan is marked used up (`AuthStorage.markUsageExhausted`), and goes back to the plan
  when the mark lapses. GG Coder marks it when the plan refuses a turn (ggcoder `agent-session.js`); Jarvis's chat
  never did, so every request kept going to the refused plan. This predates the Devin work.
  - Seen: two `gpt-6-luna` requests refused with "ChatGPT usage limit reached" while a working API key was saved
    (the same key answered "OK" when called directly).
  - Now, when a turn on the plan fails with a hard usage stop ("usage limit reached"), a 402, or a 403 "ChatGPT plan
    use isn't available", and an API key is saved, the plan is marked used up until its reset (15 minutes when the
    error gives none, gg-core's default). The agent is rebuilt and the turn is retried once on the key, quietly:
    the same model answers, so there's no "X hit its limit" handoff note. Logged as `plan_out`.
  - What doesn't switch: a plain 429 (it may be a short rate limit and must not move anyone onto a billed key), or a
    refusal while the key was already in use (both are out, so the error shows).
  - The rule is `limits.mjs` `planOutSwitch`, with cases in `test/limits.test.mjs`. That test failed before the fix
    ("planOutSwitch is not a function").
  - Replayed against the real services on a copy of the key store: the plan was refused (ProviderError 429 "ChatGPT
    usage limit reached", no reset time), `planOutSwitch` said switch, and the retry on the API key answered "OK".

### Fixed (after b605022)
- **A restart dropped Devin as the brain.** At startup, Jarvis checked the saved model before Devin's check had run.
  The Devin model wasn't in the menu yet, so `ensureModel` saved another signed-in provider's model over it.
  - Seen on a real restart: the settings were rewritten to `openai:gpt-6-luna` at the second of startup, with no
    OpenAI pick in `lastModels`.
  - With Devin picked, its check now runs before that model check, as local model servers' already does. That costs
    about 2.5 s of startup, and only when Devin is the brain. A Devin that really can't run (signed out,
    uninstalled) still falls back to another provider, and the Devin pick stays in `lastModels`.
  - `test/devinstartup-sidecar.test.mjs` spawns the real sidecar with another provider signed in and a fake Devin.
    With the fix off it fails with "startup saved anthropic:claude-haiku-5-5"; with it on it passes.
- **Devin's models looked like the original companies'.** Devin resells GPT and Claude models under their own names,
  so "GPT-6 Astra Medium" under Devin passed for OpenAI's GPT-6 Astra. A pick meant for an OpenAI key went through
  Devin and hit Devin's weekly quota.
  - Every Devin model is now named "… · via Devin", plus ", free" when it costs nothing (`devinModelName`), wherever
    the name shows: the Model page, the subagent picker and onboarding.

### Added
- `JARVIS_DEVIN`: another Devin CLI to run, for an install that's not on the PATH. A `.js`/`.mjs` file is run with
  Node, which the tests use.
- **Devin as the chat's brain (Classic).** Devin is now a provider like any other: provider `devin`, with its models
  registered in gg-core as `devin/<id>` (so no id collides with another provider's), from the same check the
  Subagents page uses.
  - Where it appears: the Model page lists it, hybrid models and backups can use it, and `ensureModel` falls back to
    it when nothing else is signed in. Onboarding's Classic step has a **Devin** card that checks Devin again and
    makes it the brain, or says what to do ("Run devin auth login", "Not installed").
  - Sign-in: Devin's is its own (`devin auth login`), so the Model page shows its state with no Sign out or key
    field, and gg-core's sign-in refresh never overwrites it.
  - `DevinChatAgent` (`devin.mjs`) streams the reply and thinking and keeps the saved history (`getMessages`).
    Each turn sends the message with the live block, and images go as ACP image blocks.
    - Stop cancels the turn and keeps the session; whatever the cancelled turn sends late never reaches the next
      reply, because turns on a link run one after another.
    - A failure ends the link, and the next message starts a fresh Devin seeded with the transcript.
    - `warm()` (called when you start talking or typing) starts Devin ahead of the message.
  - One Devin session lasts across the chat agent's frequent rebuilds (settings changes), as long as the
    conversation, model, folder and tools stay the same. A new conversation gets a new session seeded with the
    transcript (Claude Code's `renderTranscript`).
  - Same lock-down as the subagent engine: Devin's own tools are denied, and only Jarvis's tools run, through
    `safety.mjs`.
  - Measured against devin 3000.15.14 on SWE-2.1 (free):
    - A new session's first reply took 9.2–13.0 s unwarmed and 7.0 s warmed. Later replies took 2.0–2.9 s, and a
      turn with a Jarvis tool call took 10.1 s.
    - An image of "7319" was read correctly.
    - The live block reached Devin, and a rebuilt agent kept the same session.
  - Live mode stays on Gemini (Devin has no realtime audio). It can hand work to a Devin subagent.
- `test/devinchat.test.mjs`: first turn, a rebuild keeping the session, a new conversation seeded with the
  transcript, images, stop and go on (no leaked words), a failure and recovery, the gg-core registry rows, and the
  sidekick and onboarding glue. `fakedevin.mjs` gained chat scripts.

### Fixed
- **The compaction meter read Devin's context as Jarvis's.** Jarvis folds old turns when the last model call's
  reported input passes 90,000 tokens. Devin is sent only the new message and reports its own prompt and history:
  127,524 to 139,999 tokens on a real conversation whose saved history was 28,633. Every turn looked full, and folds
  would have kept cutting the conversation for nothing.
  - An agent that keeps its own context now says so (`ownsContext`), and the meter uses Jarvis's estimate of its own
    history for it. Usage is still logged.
- **A fold would have sent the whole history into Devin a second time.** After history was rewritten (a fold or a
  trim), the chat agent pasted the transcript into the Devin session that already held those turns. Now that session
  ends and a fresh one gets the history once. A session that has had no turn yet is still reused.
  - Regression test: it fails with the fix off ("a fresh Devin for the rewritten history") and passes with it on.
- **Side calls failed on Devin.** The fold summary, the memory pass and the skill pass ran on the chat's provider
  through gg-core's API agent, and Devin has no API. They now run as one turn of a short-lived Devin session, closed
  after (`brain.mjs`).
  - On the real Devin, the memory pass returned "Ken lives in Sofia." and "Ken drinks his coffee black." in 8.0 s.
- **Devin tried its own refused tools first.** One chat turn spent 48 s on two refused shell calls. Every new Devin
  session now opens with a note (`DEVIN_TOOL_NOTE`) that its built-in tools are off and to use the `jarvis` MCP
  server.
  - On the real Devin, a "check the Node version" request made 0 attempts at its own shell and ran Jarvis's
    `run_command` directly.
- `devin.mjs`: a Devin link that had been started but wasn't connected yet counted as dead, so `warm()` followed by
  a message started a second Devin. Now only a failed or closed link is replaced.
- **Devin as a subagent engine** (`showcase/tauri/sidecar/devin.mjs`). A crew slot on the Subagents page can now be
  set to "Devin (local)", next to Codex. The agent runs on the local Devin CLI (`devin acp`, the Agent Client
  Protocol over stdio) with its own sign-in (`devin auth login`). Jarvis's tools reach it as an MCP server given at
  `session/new` (the same tool bridge and socket relay as the Codex route), so every file, command and URL still goes
  through `safety.mjs` and the Allow prompts. One Devin process and session last for an agent's whole run, so later
  turns keep the conversation.
  - Devin's own tools are kept off the machine twice over:
    - It runs on a Jarvis-owned config (`%TEMP%\jarvis-devin-config.json`, rewritten before every start). The config
      denies `Exec`, `Edit`, `Write`, `Fetch`, `WriteToProcess`, `Computer`, `BrowserTab` and `Chrome`, has no permission
      bypass and no hooks, and imports nothing from Claude, Windsurf, Cursor or Codex. The user's own Devin config is
      never read or changed.
    - Permission requests that still come in are allowed only for Jarvis's own MCP tools (`mcp__jarvis__*`), once
      at a time, and rejected otherwise. Nothing is ever "allow always".
  - Devin is checked at startup and when the panel opens (installed, signed in, models from `devin models`). It is
    offered only when it can run, with a disabled option saying why otherwise.
  - On Windows the real `devin.exe` behind the `devin.cmd` / sh wrappers on PATH is run directly, with no shell.
  - Measured against devin 3000.15.14:
    - Devin called a Jarvis tool through the bridge, and both of its own `mkdir` attempts were denied, with the work
      folder left empty.
    - Its cached context fell from about 129k to 77k tokens once the Claude/Windsurf/Cursor/Codex imports were off.
  - Still loaded: Devin's own global rules and skills (its `AGENTS.md` and skills folder). They live in Devin's home
    folder alongside the sign-in, which this doesn't move.
- `test/devinrun.test.mjs` with a fake ACP Devin (`test/fakedevin.mjs`). It covers the run end to end, the
  locked-down config, permission answers, two turns on one session, a refused model, stop, the CLI checks and the
  Windows wrapper resolution.

### Changed
- `devin.mjs` is split into `DevinLink` (process, ACP session, tool bridge), `DevinAgent` (subagents: a stop closes
  it) and `DevinChatAgent` (the chat).
- `parseModels` also reads each model's context window and whether it's free.
- The Subagents picker lists Devin's models with the other signed-in providers. Its own "Devin (local)" group only
  says why Devin is unavailable. A crew slot accepts both `devin:<id>` and `devin:devin/<id>`.
- `codex.mjs` exports `RELAY`, `ndjson`, `listenBridge` and `eventQueue` so the Devin route can share them.
- `test/cp13-providers.test.mjs` pins the new `crewRunnable` source, which now has the Devin branch.
