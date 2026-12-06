---
name: writing-skills
description: Use when creating new skills, editing existing skills, or verifying skills work before deployment
---

# Writing Skills

**Writing skills IS Test-Driven Development applied to process documentation.** Write pressure scenarios with subagents, watch them fail (baseline), write the skill, watch them pass, refactor to close loopholes.

**Core principle:** if you didn't watch an agent fail without the skill, you don't know if the skill teaches the right thing.

**REQUIRED BACKGROUND:** superpowers:test-driven-development (RED-GREEN-REFACTOR). Anthropic's official authoring practices: references/anthropic-best-practices.md.

**Where skills live:** your runtime's skills directory (`~/.claude/skills/` on Claude Code; see [codex-tools.md](../using-superpowers/references/codex-tools.md) / [gemini-tools.md](../using-superpowers/references/gemini-tools.md)). `~/.agents/skills/` is a cross-runtime alias.

## What a skill is

A reusable reference for proven techniques, patterns or tools. Not a narrative of how you solved something once.

| TDD | Skill creation |
|---|---|
| Test case | Pressure scenario with subagent |
| Production code | SKILL.md |
| RED | Agent violates rule without the skill (baseline) |
| GREEN | Agent complies with the skill present |
| Refactor | Close loopholes, keep compliance |

**Create when:** not intuitively obvious, reusable across projects, broadly applicable. **Don't** for one-offs, well-documented standards, project conventions (instructions file), or mechanical constraints (automate with regex/validation).

**Types:** Technique (concrete steps), Pattern (way of thinking), Reference (API/syntax docs).

## Structure

`skills/<skill-name>/SKILL.md` plus supporting files only for heavy reference (100+ lines) or reusable tools/scripts; keep principles and short code (<50 lines) inline. Flat namespace. Invoke bundled scripts through their interpreter (`bash scripts/tool.sh`, `node scripts/tool.js`), never by bare path (packagers strip exec bits).

**Description** says only when to use it: triggers and symptoms, starting "Use when...", third person, never a workflow summary (agents follow the summary instead of reading the skill). When changing frontmatter, name, description or size, read [references/discovery.md](references/discovery.md) (template, keywords, naming, token budgets, cross-references). Adding a flowchart: read [references/flowcharts.md](references/flowcharts.md) first.

**Code examples:** one excellent, complete, runnable, commented-why example from a real scenario in the most relevant language. Not 5 languages, not fill-in templates, not contrived.

## The Iron Law (same as TDD)

```
NO SKILL WITHOUT A FAILING TEST FIRST
```

Applies to new skills AND edits. Wrote or edited before testing? Delete it, start over. No exceptions for "simple additions", "just a section" or "doc updates"; don't keep untested changes as reference; delete means delete.

## Testing by skill type

- **Discipline (rules):** academic questions plus pressure scenarios combining time, sunk cost and exhaustion; add counters for each rationalization. Success: complies under maximum pressure.
- **Technique:** application, variation and missing-information scenarios. Success: applies it to a new case.
- **Pattern:** recognition, application, counter-examples. Success: knows when and when not.
- **Reference:** retrieval, application, gap testing. Success: finds and applies it correctly.

| Excuse for skipping tests | Reality |
|---|---|
| "Obviously clear" / "I'm confident" | Clear to you isn't clear to agents. Test. |
| "Just a reference" | References have gaps. Test retrieval. |
| "Overkill / tedious / no time" | 15 minutes of testing saves hours of debugging a bad skill. |
| "I'll test if problems emerge" | Problems mean agents already failed. |
| "Academic review is enough" | Reading isn't using. |

## Match the form to the failure

| Baseline failure | Right form | Wrong form |
|---|---|---|
| Knows the rule, breaks it under pressure | Prohibition + rationalization table + red flags (references/bulletproofing.md) | Soft "prefer/consider" |
| Complies but output has wrong shape | Positive recipe: what the output IS, parts in order | Prohibition list |
| Omits a required element | REQUIRED slot in the template | Prose reminders |
| Behaviour depends on a condition | Conditional on an observable predicate | Rule + exemption clauses |

Prohibitions backfire on shaping problems: in wording tests the prohibition arm produced more unwanted content than the recipe, trending worse than no guidance. No nuance clauses ("don't X unless it matters" reopens negotiation; one degraded a winning recipe to noise). Exemption clauses don't scope; restructure instead. For discipline failures, read [references/bulletproofing.md](references/bulletproofing.md) first.

## RED-GREEN-REFACTOR

- **RED:** run the scenario WITHOUT the skill; record choices, verbatim rationalizations, triggering pressures.
- **GREEN:** minimal skill addressing those exact failures; rerun WITH it until compliant.
- **REFACTOR:** new rationalization? Add a counter, re-test until bulletproof.

**Micro-test wording first** (cheap, before full scenarios): one fresh-context sample per call, system prompt = the realistic full context, user message tempting the failure; always a no-guidance control (no failure there = nothing to fix); 5+ reps per variant; manually read every flagged match; variance is a metric (divergent reps mean the wording isn't binding: tighten form before adding words). Micro-tests don't replace pressure scenarios for discipline skills. Full methodology: [references/testing-skills-with-subagents.md](references/testing-skills-with-subagents.md).

## Anti-patterns

Narrative examples ("in session 2025-10-03 we found..."); multi-language dilution; code inside flowcharts; generic labels (helper1, step3).

## Stop before the next skill

Finish deployment for EACH skill before starting another. No untested batches.

**Checklist (a todo per item):**
- RED: 3+ combined-pressure scenarios; baseline run recorded verbatim; failure patterns identified.
- GREEN: name only letters, numbers, hyphens; frontmatter `name` + `description` (max 1024 chars); description "Use when...", third person, specific triggers; searchable keywords; overview with core principle; addresses the baseline failures; form matches failure; behaviour-shaping wording micro-tested vs control (5+ reps, read manually; N/A for pure reference); code inline or linked; one excellent example; scenarios pass WITH skill.
- REFACTOR: new rationalizations countered; rationalization table; red flags list; re-tested.
- Quality: flowchart only for non-obvious decisions; quick-reference table; common mistakes; no storytelling; supporting files only for tools or heavy reference.
- Deploy: commit and push to your fork if configured; consider a PR upstream.

## Discovery

Agents hit a problem, search descriptions, find the skill, scan the overview, read the quick reference, load the example only when implementing. Put searchable terms early and often.
