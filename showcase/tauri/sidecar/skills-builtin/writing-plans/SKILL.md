---
name: writing-plans
description: Use when you have a spec or requirements for a multi-step task, before touching code
---

# Writing Plans

Write plans for an engineer who hasn't seen this codebase or spec. They write idiomatic code once they know the exact interface and test, and make reasonable choices where the plan leaves one open. What they can't know is what you decided: files, names and signatures, the spec's values, the tests proving each task. Document those, as bite-sized tasks. DRY. YAGNI. TDD. Frequent commits.

**Announce:** "I'm using the writing-plans skill to create the implementation plan."
**Worktree:** if isolated, created via superpowers:using-git-worktrees at execution.
**Save to:** `docs/superpowers/plans/YYYY-MM-DD-<feature-name>.md` (user preference overrides).

## Scope check

Several independent subsystems in one spec? Suggest one plan per subsystem; each must yield working, testable software alone.

## File structure

Before tasks, map files created/modified and each one's responsibility. One clear responsibility per file, clear interfaces, prefer small focused files, files that change together live together (split by responsibility, not layer). In existing code follow established patterns; split an unwieldy file only if you're modifying it.

## Task right-sizing

A task is the smallest unit with its own test cycle worth a reviewer's gate. Fold setup, config, scaffolding and docs into the task that needs them; split only where a reviewer could reject one task and approve its neighbour. Each ends with an independently testable deliverable. Each step is one action with a checkable result: write failing test; run it, see it fail; minimal code; run, see it pass; commit.

## Plan header (required)

```markdown
# [Feature Name] Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** [one sentence]
**Architecture:** [2-3 sentences]
**Tech Stack:** [key technologies]
**Spec:** [path to the spec/design doc; executors read both]

## Global Constraints

[Project-wide requirements (version floors, dependency limits, naming/copy rules, platforms), one line each, exact values verbatim from the spec. Implicitly part of every task.]

## Review Focus

[The five input classes or failure modes the spec implies but no task's tests exercise, most likely to bite a user first: one line each naming the input and the behaviour a reasonable person expects. Spec silence is not permission to break. Then add each line's pinning test to the owning task.]

---
```

## Task structure

````markdown
### Task N: [Component Name]

**Files:**
- Create: `exact/path/to/file.py`
- Modify: `exact/path/to/existing.py:123-145`
- Test: `tests/exact/path/to/test.py`

**Interfaces:**
- Consumes: [what it uses from earlier tasks: exact signatures]
- Produces: [what later tasks rely on: exact names, parameter and return types]

- [ ] **Step 1: Write the failing test**
```python
def test_specific_behavior():
    assert function(input) == expected
```
- [ ] **Step 2: Run it to verify it fails**
Run: `pytest tests/path/test.py::test_name -v`  Expected: FAIL with "function not defined"
- [ ] **Step 3: Implement `function(input: InputType) -> ResultType` in `exact/path/to/file.py`**
One line on approach where signature and test leave a choice; a code block only for an algorithm they don't determine.
- [ ] **Step 4: Run it to verify it passes**
Run: `pytest tests/path/test.py::test_name -v`  Expected: PASS
- [ ] **Step 5: Commit**
`git add tests/path/test.py src/path/file.py && git commit -m "feat: add specific feature"`
````

## What a step contains

A step is done when the implementer can write exactly one reasonable thing from it: unambiguous, not complete.
- **Test step:** test name and assertions as code, with the spec's exact values.
- **Code step:** exact signature, file, pinned values. Body only for an undetermined algorithm or spec-fixed copy.
- **Verification step:** command plus the output that means pass.
- **Reference to another task:** its Interfaces block; don't repeat its code.

A plan longer than its code has written the code. Lines that decide nothing ("TBD", "handle edge cases", "add validation", "write tests for the above", an undefined type) are the opposite failure.

## Self-review (yourself, not a subagent)

1. **Spec coverage:** every requirement maps to a task; add missing tasks.
2. **Step scan:** each step yields exactly one reasonable thing; no empty lines, no transcribed bodies.
3. **Type consistency:** names and signatures match across tasks (`clearLayers()` vs `clearFullLayers()` is a bug).
4. **Review Focus:** top five uncovered failure modes listed, each with its test in the owning task. Empty means checked, not skipped.
5. **Proportion:** several times longer than the spec, or mostly code blocks? Replace bodies with signatures, test names and assertions.

Fix inline; no re-review.

## Execution handoff

Link the plan for your partner. If they already chose an execution method, ask them to confirm the plan captures what they want, wait, then use that method. Otherwise ask them to review and choose:

**"Plan complete and saved to `docs/superpowers/plans/<filename>.md`. Please review the plan. Which execution approach would you prefer?**
- **Subagent-driven** - a fresh subagent implements each task and a fresh reviewer checks it before the next, then a whole-branch review. Most thorough; a fresh context per task and review.
- **Native** - I implement every task myself in this session, then one fresh reviewer on the most capable model checks the whole branch. Cheapest and fastest; runs well on a mid-tier model since the plan carries the design.

**For this plan I recommend <one>, because <one sentence: interface coupling, task count, cost of a shipped mistake>. Does the plan capture what you want, and which approach should we use?"**

Method already given: **"Plan complete and saved to `docs/superpowers/plans/<filename>.md`. Please review the plan. Does it capture what you want?"**

Subagent-driven → REQUIRED SUB-SKILL superpowers:subagent-driven-development. Native → REQUIRED SUB-SKILL superpowers:executing-plans.
