---
name: subagent-driven-development
description: Use when executing implementation plans with independent tasks in the current session
---

# Subagent-Driven Development

Execute the plan by dispatching a fresh implementer subagent per task, a task review (spec compliance + code quality) after each, and one broad whole-branch review at the end. Subagents get exactly the context you construct, never your history; your own context stays free for coordination.

- **Narration:** at most one short line between tool calls.
- **Continuous execution:** never pause between tasks or post "should I continue?". Stop only for the four reasons below or when all tasks are done.
- **Rulings, not stalls:** decide conflicts, ambiguities, plan defects and caps. Spec is binding, plan is its argument, your judgment settles the rest. Ledger each as `Ruling: <decision> — <why> — <cost if wrong>`.
- **Only four things stop you:** irreversible/destructive operation; security-sensitive action; side effect outside the worktree that norms say to ask about (merge, shared push, publish); a plan so broken every path is a guess.

## When to use

Have a plan with mostly independent tasks? If your partner chose inline or there's no subagent tool, use executing-plans; otherwise this. Tightly coupled or no plan: execute manually or brainstorm first. Compared to inline: fresh context and a review per task, at the cost of a context per task and per review. Both share the same workspace and ledger.

Per task: dispatch implementer ([implementer-prompt.md](implementer-prompt.md)) → answer its questions → it implements, tests, commits, self-reviews → review package → task reviewer ([task-reviewer-prompt.md](task-reviewer-prompt.md)) → clean: ledger and next; not clean: fix loop. After all tasks: final review, delete the workspace, superpowers:finishing-a-development-branch.

## Setup

- Isolated workspace via superpowers:using-git-worktrees. Never implement on main/master without explicit consent.
- Track progress in a ledger, not only todos: controllers that lost their place after compaction have re-dispatched whole completed sequences.
- Run `bash scripts/sdd-workspace PLAN_FILE` (absolute path, from your working tree); it prints the plan's git-ignored directory under `<repo-root>/.superpowers/sdd/`. Never touch another plan's directory.
- If `<workspace>/progress.md` exists, read [references/resuming.md](references/resuming.md) first. Else create it with first line `# SDD ledger — plan: <plan file path>`. Trust the ledger and `git log` over recollection. `git clean -fdx` destroys it; recover from `git log`.
- Read the plan once, note Global Constraints, one todo per task. Read the Spec if named (it's the authority); none reachable: ledger a note, rulings provisional.
- Before Task 1, read [references/preflight.md](references/preflight.md) and run its conflict scan; table and rulings go in the ledger.

## Model selection

Least powerful model that can do the role; **always specify the model explicitly** (omitted = inherits your expensive session model).

- Complete code in the plan, 1-2 files, or single-file mechanical fix: cheapest tier.
- Multi-file integration, prose descriptions, debugging: standard. Mid-tier is the floor for reviewers and prose-spec implementers (cheap models take 2-3× the turns and cost more).
- Design judgment, broad codebase understanding, and the final whole-branch review: most capable.
- Task reviews scale with diff size and risk; scoped re-reviews of small fixes: cheap-to-mid.
- Fix-loop rounds 4-5: at least one tier above the stuck implementer.

## The task loop

Several small same-shape edits across files: read [references/batching.md](references/batching.md) first. Everything you paste or receive stays in your context forever: hand artifacts over as files.

**Waiting:** never poll with short timeouts or sit in one silent open-ended wait. Do local work while children run; when idle, wait in 5-10 minute stretches, posting one status line and reconciling live children between them, chasing any that finished without reporting.

### 1. Dispatch the implementer

- Record BASE (`git rev-parse HEAD`) first.
- Run `bash scripts/task-brief PLAN_FILE N`; it writes the task text to a file and prints the path. The dispatch contains only: one line on where the task fits; the brief path ("read this first — your requirements, exact values verbatim"); interfaces/decisions from earlier tasks; your resolution of ambiguities; the report-file path (`task-N-brief.md` → `task-N-report.md`) and report contract. Exact values live only in the brief. Never make it read the whole plan.
- Never paste prior-task history (one real dispatch was 42k chars, 99% pasted history).
- The no-subagents contract is in the template: implementers never spawn helpers or reviewers.
- Carry pointers to any parked ledger findings in the touched area.
- Record the implementer's agent id (fix rounds 1-3 resume it).
- Never run implementers in parallel.

### 2. Handle the report

Implementer writes the full report to file and returns status, commits, a one-line test summary, concerns.
- **DONE:** `bash scripts/review-package PLAN_FILE BASE HEAD` (recorded BASE, never `HEAD~1`), then dispatch the task reviewer with the printed path.
- **DONE_WITH_CONCERNS, NEEDS_CONTEXT, BLOCKED:** read and follow [references/handling-reports.md](references/handling-reports.md) every time.
- Answer questions fully; don't rush it into implementation.

### 3. Review the task

- Never skip it; never accept a report missing either verdict (spec compliance AND quality). Implementer self-review doesn't replace it.
- Reviewer gets three paths (brief, report, review package; without bash, `git log --oneline`, `git diff --stat`, `git diff -U10` into one file) plus the global constraints copied verbatim (exact values, formats, stated relationships). Never dispatch without a diff file.
- No open-ended directives without a task-specific reason; don't ask it to re-run tests the implementer ran.
- Never pre-judge: if your prompt says "do not flag", "don't treat X as a defect", "at most Minor" or "the plan chose", stop. Adjudicate in the loop instead.
- "⚠️ Cannot verify from diff" items: read [references/cannot-verify.md](references/cannot-verify.md) before completing.

### 4. Fix loop

Triggers on spec ❌, any Critical/Important finding, or a confirmed ⚠️ gap. Read [references/fix-loop.md](references/fix-loop.md) before EVERY round (round cap, breaker, ledger lines; your memory won't survive compaction).

### 5. Complete the task

When clean, or every open finding is parked with a ruling at the cap, append in the same message as other bookkeeping: `Task <N>: complete (commits <base7>..<head7>, review clean)` or `..., <K> parked)`. Mark todo complete. Never move on with open Critical/Important issues neither fixed nor parked.

## Final review

When every task is complete, read and follow [references/final-review.md](references/final-review.md) (whole-branch review, single fix wave, finishing).

## Rationalizations

| Excuse | Reality |
|---|---|
| "Close enough on spec" | Spec gaps = not done. Fix or hit the cap and adjudicate. |
| "I'll fix it myself" | Pollutes your context and skips review. Resume the implementer. |
| "One more round will converge" | Past the cap the failure is structural. Adjudicate and route. |
| "Reviewer will just find something new" | Scoped re-reviews can't wander; new findings go to the ledger. |
| "This finding is obviously wrong" | Adjudicate only at the cap, always ledgered. No silent discards. |
| "Fix was small, skip re-review" | Unreviewed fixes are how regressions land. |
| "Ledger is overhead" | It's what survives compaction. |
| "Implementer spawned its own reviewer, bonus" | A duplicate seat; flag it as a defect. |
