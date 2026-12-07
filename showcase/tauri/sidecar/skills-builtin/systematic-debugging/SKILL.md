---
name: systematic-debugging
description: Use when encountering any bug, test failure, or unexpected behavior, before proposing fixes
triggers: debugging, debug, fix, systematic debugging, debugging skill, find the bug, fix the bug, test failure, tests failing, not working, root cause, something broke, unexpected behavior
---

# Systematic Debugging

**Core principle:** find the root cause before any fix. Symptom fixes are failure. Violating the letter of this process is violating its spirit.

## The Iron Law

```
NO FIXES WITHOUT ROOT CAUSE INVESTIGATION FIRST
```

No Phase 1, no fix proposals.

## When to use

Any technical issue: test failures, production bugs, unexpected behavior, performance, build failures, integration issues. Especially under time pressure, when a "quick fix" looks obvious, after a fix already failed, or when you don't fully understand the issue. Simple bugs have root causes too; systematic is faster than thrashing.

## The four phases (finish each before the next)

### Phase 1: Root cause investigation

1. **Read errors fully:** warnings, whole stack traces, line numbers, paths, codes. They often hold the answer.
2. **Reproduce reliably:** exact steps, every time? Not reproducible: gather more data, don't guess.
3. **Check recent changes:** git diff, commits, new dependencies, config, environment differences.
4. **Multi-component systems** (CI → build → signing, API → service → DB): before fixing, instrument every boundary. Log what enters and exits each component, check env/config propagation and state at each layer. Run once to see WHERE it breaks, then investigate that component.
5. **Trace data flow:** where does the bad value originate, what called it with that value? Keep tracing up. Fix at the source, not the symptom (root-cause-tracing.md).

### Phase 2: Pattern analysis

1. Find similar working code in the same codebase.
2. Read the reference implementation completely; don't skim.
3. List every difference between working and broken, however small. Don't assume "that can't matter".
4. Understand dependencies: components, settings, config, environment, assumptions.

### Phase 3: Hypothesis and testing

1. One hypothesis, written down: "X is the root cause because Y." Specific, not vague.
2. Smallest possible change to test it; one variable at a time.
3. Worked: Phase 4. Didn't: new hypothesis. Never stack fixes.
4. Don't know? Say "I don't understand X", research or ask. Never pretend.

### Phase 4: Implementation

1. **Failing test first:** simplest reproduction, automated if possible, a one-off script if no framework (test-driven-development skill).
2. **One fix** for the root cause. No "while I'm here" changes, no bundled refactoring.
3. **Verify:** test passes, nothing else broke, issue actually resolved (verification-before-completion skill).
4. **Fix failed?** Stop and count. Under 3: back to Phase 1 with the new information. 3 or more: stop and question the architecture.
5. **3+ failed fixes = wrong architecture**, not a failed hypothesis: each fix reveals new shared state or coupling elsewhere, needs massive refactoring, or creates new symptoms. Ask whether the pattern is sound or kept by inertia, and discuss with your human partner before Fix #4.

## Red flags: stop, return to Phase 1

- "Quick fix for now, investigate later" / "just try X and see"
- Several changes at once, then run tests
- Skipping the test: "I'll verify manually"
- "It's probably X" / "I don't fully understand but this might work"
- Adapting a pattern instead of following it
- Listing fixes before tracing data flow
- "One more fix attempt" after 2+ failures; each fix revealing a new problem elsewhere

**Partner signals you're off track:** "Is that not happening?" (assumed without verifying), "Will it show us...?" (missing evidence), "Stop guessing", "Ultra-think this", "We're stuck?". All mean: back to Phase 1.

## Rationalizations vs reality

| Excuse | Reality |
|---|---|
| Too simple for process | Simple bugs have root causes; the process is fast for them |
| Emergency, no time | Systematic is faster than guess-and-check |
| Try this first, investigate later | The first fix sets the pattern |
| Test after the fix works | Untested fixes don't stick |
| Several fixes at once saves time | You can't tell what worked; it causes new bugs |
| Reference too long, I'll adapt it | Partial understanding guarantees bugs |
| I see the problem | Seeing symptoms is not knowing the cause |

## Quick reference

| Phase | Do | Done when |
|---|---|---|
| 1 Root cause | Read errors, reproduce, check changes, gather evidence | You know WHAT and WHY |
| 2 Pattern | Find working examples, compare | Differences identified |
| 3 Hypothesis | One theory, minimal test | Confirmed or replaced |
| 4 Implement | Failing test, single fix, verify | Bug gone, tests pass |

## "No root cause" found

Truly environmental, timing-dependent or external? Document what you investigated, add proper handling (retry, timeout, error message) and monitoring. But 95% of "no root cause" cases are incomplete investigation.

**Supporting files in this folder:** root-cause-tracing.md (trace backward through the call stack), defense-in-depth.md (validate at every layer after the fix), condition-based-waiting.md (replace fixed timeouts with condition polling).
