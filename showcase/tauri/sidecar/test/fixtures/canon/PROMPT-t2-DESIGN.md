# mem-recall-audit — TURN 2: DESIGN (same conversation, effort HIGH)

Turn 1 is accepted. Jarvis reviewed it and spot-checked it against 96ac744 and live Data. Read first, in full:
C:\Users\ochak\agentops\lanes\mem-recall-audit-review\JARVIS-REVIEW.md

## Goal
Design the fix that makes Xel's rules, skills, memory and routines CANON: enforced by code, so no setting or model choice can skip them. This turn is design only. Write no product code.

## Must cover (each gets file:line wiring, a test, and a slice owner: X or S04-S12, no new parallel system)
1. Delegation policy as LAW: a code gate so every agent prompt hand-off (clipboard, PROMPTS file, lane send) needs check-brief-v4 CANON OK. Store the policy as canon with real paths: template, check-brief-v4.ps1, lane-*.ps1, LANE-RULES-v2.md, v4.1 guide/installer.
2. Intent triggers instead of word triggers: an alias table (cloud code -> Claude Code, Jimmy -> Gemini). The "write a prompt for an agent" intent loads the policy and the delegation skills in full.
3. Kill filler: drop auto-derived keywords (memunify.mjs:47-57) and require curated keywords. Remove the bidirectional prefix match (ctxtrigger.mjs:47-49). Carry ACTIVE_TURNS (knowledge.mjs:14) over only within the same topic.
4. Skills: when a skill card fires on intent, inject the skill body or force use_skill. No lazy slug.
5. Per-turn recall trace: log injected ids, the trigger token and the ids actually used, at sidekick.mjs:1386 and :2432.
6. Wire or delete the dead code: refreshDeepRecall (sidekick.mjs:1239), syncCanonEntriesToIndex (memunify.mjs:542), detectStaleBriefs, migrate-unify.
7. Clean up junk only through the existing 4-batch confirm cards (S10). Never delete anything silently.
8. Settings: learnSkills -> false per rule f7399fb. Fix the ctxDeep.mcp shape.

## Corrections from Jarvis's review (fix in this turn)
- C1: fix the stale policy label in out\golden-replay.txt so it matches report A7 (partially, f2b5724).
- C2: downgrade root cause 7 to an attention-distance problem. Still design the fix: re-send Core memory when the delegation intent fires, or pin it every N turns.
- C3: check sidekick.mjs:1940. If memory-pass fact learning is gated on learnSkills instead of learnFacts, record it as a D3 wiring bug and design the fix.

## Rules
- Read only from C:\lab\jbuz\jarvis-wt\recall-audit (96ac744). Any patch sketch targets the copy at C:\Users\ochak\imaclown, never live Jarvis code. No commits, pushes or deploys.
- PowerShell only, no bash. Write "hi, turn 2 started" to PROGRESS.log, then a line per item.
- If anything is unclear, ask in QUESTIONS.md and grill Jarvis. Do not guess.
- Deliver DESIGN-mem-recall-audit-t2.md in the lane folder, with a ranked slice plan, ACs and the tests per item. Then write HANDOFF.md, and put DONE as the last line of PROGRESS.log.
