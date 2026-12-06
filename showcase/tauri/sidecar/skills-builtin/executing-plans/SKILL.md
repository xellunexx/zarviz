---
name: executing-plans
description: Use when executing an implementation plan in the current session as the implementer yourself — your human partner chose inline execution, or no subagent tool is available
---

# Executing Plans

Execute the plan yourself, task by task, in this session: no per-task implementer or reviewer subagents, one fresh-context review of the whole branch at the end. The brief is the spec, the ledger is your memory, TDD is the per-task gate, the final reviewer is the second pair of eyes.

**Core principle:** the plan already did the thinking. Execute it exactly, prove each step with a test you watched fail then pass, and leave a record that survives your own forgetting.

- **Narration:** at most one short line between tool calls.
- **Continuous execution:** never pause to check in between tasks. Run every task.
- **Rulings, not stalls:** decide conflicts, ambiguities and plan defects. Spec is binding, plan is its argument, your judgment settles the rest. Ledger each as `Ruling: <decision> — <why> — <cost if wrong>`. Unledgered deviation is a decision made in secret.
- **Only four things stop you:** an irreversible/destructive operation; a security-sensitive action; a side effect outside this worktree that norms say to ask about (merge, push to shared branch, publish); a plan so broken every path is a guess.

## When to use

- A superpowers:writing-plans plan and your partner chose inline execution, or your harness has no subagent tool (never fabricate a dispatch).
- Tasks mostly independent.
- Prefer superpowers:subagent-driven-development for a review gate per task, or for long plans whose later tasks would run on compacted context.

A fully specified plan makes this transcription plus testing; a mid-tier session model handles it, and the most capable model earns its cost on the final review. Tell your partner so.

## Setup

- Isolated workspace via superpowers:using-git-worktrees. Never implement on main/master without explicit consent.
- Ledger, not just todos (memory doesn't survive compaction). Workspace and ledger are shared with subagent-driven-development, so executors can swap mid-flight.
- Run `../subagent-driven-development/scripts/sdd-workspace PLAN_FILE` by absolute path from your working tree; it prints the plan's git-ignored directory (`<repo-root>/.superpowers/sdd/<plan-basename>/`). Never touch another plan's directory.
- Check `<workspace>/progress.md`. If its first line names your plan, tasks with `Task <N>: complete` are DONE: resume at the first without one; trust the ledger and `git log` over recollection. If it names another plan, leave it and start fresh. Create the ledger with first line `# SDD ledger — plan: <plan file path>`.
- `git clean -fdx` destroys the workspace; recover from `git log`.
- Read the plan once, note Global Constraints, one todo per task. Read the Spec if named; it's the authority. No reachable spec: ledger a note, rulings are provisional.
- **REQUIRED SUB-SKILL:** load superpowers:test-driven-development before Task 1. It governs every step.
- **Pre-flight:** from the Interfaces blocks, one ledger row per producer/consumer pair (tasks, produced vs consumed, finding). None shared: `Pre-flight: no shared interfaces`. Rule on each conflict against the spec, ledger it, start Task 1.

## The task loop

Everything printed stays in your context: redirect long test output to a workspace file and read its tail; read a brief, not the whole plan. Bookkeeping rides with work (ledger append in the same call as the commit).

1. **Take the task:** run `scripts/task-start PLAN_FILE N` (absolute path, from your working tree). It prints the brief path and BASE. Read the brief every time; memory is a summary, the brief has exact values. Mark todo in_progress.
2. **Work the steps** in their RED-GREEN order. Watching a test fail is a step; a test passing before the code exists is a finding about the test. For each `Expected:` line, run, read, compare:
   - Matches: next step.
   - Code wrong: superpowers:systematic-debugging; never patch the symptom.
   - Plan wrong (contradicts spec, interface mismatch, impossible command): smallest change satisfying the spec, ledger `Task <N>: Ruling: <finding> — <decision and why>`, continue. Later tasks read rulings from the ledger.
   Commit as the plan says. BASE cuts the review range, never `HEAD~1`.
3. **Completion contract** (evidence from this session, not the diff looking right): every test the brief names exists, ran, output read; final run passed; every `Expected:` compared to real output; every deviation has a `Ruling:`. superpowers:verification-before-completion governs the claim. Anything missing: not complete.
4. **Complete:** run `scripts/task-done PLAN_FILE N BASE -- <test command>`. It runs the tests, stores output, prints the tail and, only on pass, appends `Task <N>: complete (commits <base7>..<head7>, tests: <command> → <result>)`. Failing run records nothing. Mark todo complete, next task.

## Final review

Run `../subagent-driven-development/scripts/review-package PLAN_FILE MERGE_BASE HEAD` (MERGE_BASE e.g. `git merge-base main HEAD`) and review from the file it prints.

- **With a subagent tool:** dispatch on the most capable model, explicitly specified, using superpowers:requesting-code-review's [code-reviewer.md](../requesting-code-review/code-reviewer.md), with package, plan and spec paths, the plan's Review Focus verbatim, and a pointer to the ledger's `Ruling:` lines. Never skip it or replace it with your own read.
- **Without:** perform code-reviewer.md yourself as a separate pass after the last task; ledger `Final review: self-review (no subagent tool)` and say it's weaker; your partner decides if that's enough.

**Gate the findings yourself.** Severity labels are advice. Each "Declined to judge" line becomes a ledgered ruling: `Final: Ruling: <behavior> — <what a reasonable user gets, why it stands or is now a finding> — <cost if wrong>`. Re-grade by effect on a real user, not by whether the spec named the input. Then:

- **Critical/Important:** fix in ONE pass, yourself. Each fix: reproducing test, watch it fail, pass, then whole suite green. Ledger `Final: fixed <finding> — <test> RED→GREEN, suite <N>/<N>`. No re-review dispatch.
- **Minor:** ledger `Final: minor (deferred): <one-liner>`, list in final message. Never fixed, never a ruling.
- **Not fixing a finding:** `Final: Ruling: <finding> — <why code stands> — <cost if wrong>`. No second fix pass.

## Finish

Final message lists every `Ruling:` line under "Rulings I made" (in order, with cost if wrong) and every deferred minor under "Deferred minors". Both exhaustive. Then delete this plan's workspace (git history is the record; leave sibling dirs) and use superpowers:finishing-a-development-branch.

## Rationalizations

| Excuse | Reality |
|---|---|
| "I remember what Task N says" | You remember a summary. Read the brief. |
| "Skip watching the test fail" | A test never seen failing proves nothing. |
| "Full suite at the end instead of per step" | Per-step runs show which step broke it. |
| "Plan's wrong, I'll just do it right" | Do it and ledger the ruling. |
| "Ledger lines after a few tasks" | Compaction won't wait. One line per task, with the commit. |
| "Check in before the next task" | Only the four stops stop you. |
| "I read my diff; final reviewer is redundant" | Same author, same blind spots. |
| "Tests should pass, change was trivial" | "Should" is not evidence. |
| "Skip the final review too" | One whole-branch review is the floor. |
| "Reviewer said Minor" | Re-grade by what the user gets. |
| "Fix is obvious, no failing test" | The failing test is the only proof. |
| "Fix the minors while I'm here" | Ledger them; your partner decides. |
