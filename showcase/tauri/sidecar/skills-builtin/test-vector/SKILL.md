---
name: test-vector
description: First understand the rig's intended human outcome, then validate it with observable input-to-output test vectors and evidence. Use for testing, debugging, verifying fixes, or acceptance checks where a green test suite alone is not proof.
---

# Test Vector

## Step 0 — know what the rig is for

"Test it" means prove a meaningful outcome, not run the checks that exist. The
first job is not choosing a command; it is understanding the system under test —
why it exists and what a human needs it to accomplish. Build success, type
checks, HTTP 200s, log lines, and `N/N passed` are signals, not proof: report
them as supporting evidence, separately from outcome evidence.

Reconstruct a compact outcome brief from the request and product context:

    Purpose:       What real problem the rig is meant to solve.
    Human outcome: The result a user, operator, or downstream consumer relies on.
    Success rule:  What must be true for that outcome to count as achieved.
    Inputs/states: The real conditions that materially affect success.
    Source of truth: Where the outcome can actually be observed.

Do not substitute an implementation detail for the purpose — a job completing or
an endpoint returning 200 is not success unless it produces the relied-upon
outcome. If the purpose or success rule stays unclear after examining context,
ask the smallest focused question needed to define it.

Scale the brief to the fix: a one-line change gets a one-line brief. What never
scales to zero is the vector — every claimed fix needs at least one real-path
observation of its effect.

Do not invent the expected result, source data, price, quantity, state, or
provenance. When there is no defensible oracle, extract it from the request and
product rules; if still ambiguous, ask one specific question before claiming
validation.

## Step 1 — define the vector

Express each check compactly:

    Claim:         The success rule being verified.
    Starting state: Relevant data, configuration, user/role, dependencies.
    Input/action:  Concrete request, file, record, UI action, event, command.
    Expected:      Observable output and the comparison rule.
    Evidence:      Where actual output will be observed.

Use the least mocked, least bypassed vector that exercises the behavior in
scope: a UI flow includes the UI and its real backend path; ingestion includes a
representative artifact through the persisted or rendered result; an API
includes the consumer-visible response and durable side effects. A unit test
supports but never replaces a vector that crosses a boundary.

Start from a known, safe state; prefer isolated or reversible test data. Add
vectors only where the outcome materially depends on input shape, business
state, permissions, format, or a known edge — one happy path is not coverage.
Label purely technical checks as diagnostic, not acceptance proof.

## Step 2 — run, observe, compare

1. Capture pre-state when the outcome changes persistent data, files, or
   messages.
2. Execute through the actual requested path.
3. Observe output where a user or downstream system would rely on it: rendered
   result, API payload, created document, event, DB row, calculation.
4. Compare explicitly; record diffs or precise mismatches.

Check the interfaces that can invalidate the conclusion: normalization, config,
caches, queues, API contracts, persistence, rendering. Never claim a money,
matching, or data-quality result from a successful request alone.

## Debugging: evidence, not repetition

When a vector fails:

1. State the violated expectation and the exact observed divergence.
2. Trace the concrete path — logs, correlation IDs, inputs, rows, intermediate
   artifacts, downstream outputs; inspect the real source of truth, not a proxy.
3. Form a falsifiable hypothesis about the responsible layer. Make the smallest
   authorized change, or say why none is justified yet.
4. Re-run the same failed vector from a clean state; compare against both the
   expectation and earlier evidence.
5. No improvement → change the diagnostic angle: a different layer, input
   variant, state transition, or observation point. Never repeat an action that
   yields no new information. Improvement → validate a neighboring vector so the
   fix is not a one-case accident.

Keep hypotheses, changes, and observed effects distinct. A repair counts only
when it moves a meaningful vector toward the outcome and new evidence shows it.
Run the project-required suite before declaring a code fix valid, but label it
regression evidence, not acceptance proof.

## Escalate honestly

Blocked by missing access, unavailable dependencies, unobservable output, unsafe
test data, or an unclear oracle? Say what was observed, name the blocker, and
give the smallest next step — never substitute a green count for evidence. Ask
the user only when their decision is needed to define the oracle or authorize a
consequential action.

## Report in outcome terms

- **Proven:** vector + expected-vs-actual + observation source demonstrate the
  requested behavior.
- **Partially validated:** which vector works; which relevant condition stays
  unproven.
- **Failed:** the observable mismatch, likely responsible path, and the next
  evidence-producing action.
- **Inconclusive:** the concrete missing oracle, access, or observation.

Always distinguish outcome evidence, supporting automated checks, changes made,
test state used, and remaining uncertainty. Never close on a passing count alone.

## Vector examples

Patterns, read top-to-bottom as: representative artifact → real path →
authoritative sink. The ERP rows are this workspace's concrete instances.

| Rig | Vector | Observation point |
|---|---|---|
| Excel BOQ import | real `.xlsx` → `POST /api/v1/boq/import/preview/` then `…/import/auto/` | response JSON field types/values; `oe_boq_position` rows; rendered grid cells |
| Corpus match / pricing | bill line + corpus state → run match | `oe_cost_match_result.suggested_rate`, position `unit_rate`, queue item state |
| Frontend money/qty render | position payload (Decimals serialize as strings) → open BOQ editor | rendered cell text; error boundary stays absent |
| Seed → corpus | enriched JSON → `scripts/load_corpus_bg.py` | `oe_costs_item` row: rate, `metadata.seed_file`, `canonical_work` |
| TenderOps estimate | bill line → estimate run | `tenderops.sqlite3` priced row + estimate total |
| API contract change | endpoint call → consumer-visible payload | exact field names/types a consumer parses |
| Any ingestion | representative source artifact | persisted record + rendered result, not the parser's stdout |

Caught example (this repo, 2026-10): the import preview typed
`unit_rate: number` while the API serializes `Decimal` as string — every row's
`.toFixed` crashed and the whole dialog fell into the error boundary. The TS
types and the test suite both said number; only the live payload showed the
truth. That is why a vector reads the wire, not the schema.
