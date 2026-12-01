# Rearranged Prompt — Jarvis Multi-Account CLI Auth & 5-Hour Quota Design

> **Mode:** Design only (no edits to live source files, configs, or credentials).
> **Workspace:** `c:\lab\jbuz\jarvis`
> **Deliverable Folder:** `c:\lab\jbuz\jarvis\docs\designs\cli-multi-auth\`

---

## Objective

Assess feasibility and produce an implementation-ready architecture design enabling **Jarvis** (chat brain, background subagents, and embedded AgentOps lanes) to authenticate through official **CLI access** across multiple operator-owned accounts:

- **2 × Claude Code accounts** (`claude.exe`, v2.1.329)
- **2 × Antigravity accounts** (`agy.exe`, v1.5.21)

The operational goal is **5-hour rolling quota optimization** across **distinct projects, sessions, and agent lanes** on both CLI providers—using official CLI binaries and logins, preserving per-session prompt caches, and keeping all Jarvis safety invariants intact.

---

## Grounding & Reference Inputs

Inspect (and copy read-only snapshots into `docs/designs/cli-multi-auth/reference/`) the exact existing Jarvis modules involved:

- `showcase/tauri/sidecar/claudecode.mjs` — current `@anthropic-ai/claude-agent-sdk` bridge, `warmSpare()`, `rate_limit_event` → `recordClaudeCodeRateLimit()`
- `showcase/tauri/sidecar/devin.mjs` — existing ACP stdio JSON-RPC 2.0 + local MCP relay bridge (`DevinLink`, `DevinChatAgent`, `DevinAgent`) serving as the structural blueprint for `agy acp`
- `showcase/tauri/sidecar/limits.mjs` — cooldowns, `resetAt()`, `limitFrom()`, `createLimits()`, `firstFree()`, `planOutSwitch()`
- `showcase/tauri/sidecar/mainmodel.mjs` — stand-in/restore state machine (`pickMain`, `savedMain`)
- `showcase/tauri/sidecar/providers.mjs` — `AuthStorage`, image-capability gate (`seesImages`), setup cards
- `showcase/tauri/sidecar/codetools.mjs` — `findClaudeCode()`, `findAntigravity()`
- `showcase/tauri/sidecar/agentops.mjs` & `agentops/seed-policies.json` — embedded AgentOps controller and current `claude` / `agy` launch specs
- `showcase/tauri/sidecar/ccguard.mjs` & `safety.mjs` — hard security boundaries protecting `.claude`, `.gg`, `secrets.json`, and forbidding LLM-driven auth commands
- `showcase/tauri/sidecar/brain.mjs` & `route.mjs` — side calls (summary/memory/skills) and hybrid job-kind routing
- Relevant `sidekick.mjs` wiring (`claudeCodeRoute`, `makeAgent`, `agentModel`, `limits.mark`, `refreshDevin`) and `@kenkaiiii/gg-core` (`claudeCodeEnv`, `claudeCodeConfigDir`, `mergeClaudeCodeRateLimit`, `readClaudeCodeUsage`)

Also verify installed CLI capabilities strictly via documented `--help` / `models` commands (never by reading or modifying live credential stores).

---

## Required Design Deliverables

Create `c:\lab\jbuz\jarvis\docs\designs\cli-multi-auth\` containing:

1. `PROMPT.md` — this tightened brief.
2. `DESIGN.md` — complete technical design covering:
   - **Feasibility Verdict:** explicit YES / CONDITIONAL / NO per provider and per capability (auth isolation, chat brain, subagent/AgentOps execution, 5-hour quota telemetry), separating **verified facts** from **unmeasured spikes** that must pass before writing code.
   - **Account & Profile Isolation Architecture:** directory layout under Jarvis's private machine-local data dir, per-profile `CLAUDE_CONFIG_DIR` isolation for Claude Code, `--app-data-dir` / `--gemini-dir` (ACP vs `--print`) isolation for Antigravity, and operator-only sign-in/sign-out lifecycle.
   - **Antigravity CLI (`agy acp`) Brain & Worker Bridge:** how to mirror `devin.mjs` to drive `agy acp` over stdio JSON-RPC with Jarvis's MCP tool bridge, built-in tool denial, image-input verification, and model catalog registration.
   - **5-Hour Quota Optimization & Scheduler:**
     - Real quota telemetry (Claude Code `rate_limit_event` `five_hour`/`seven_day` windows) vs. hybrid telemetry (Antigravity 429 parsing + local 5-hour rolling ledger).
     - Prompt-cache-preserving **sticky session affinity** (why naive turn-by-turn round-robin destroys cache and burns 5-hour quota faster).
     - Window-staggering, failover, and cross-lane allocation (chat vs. side calls vs. background/AgentOps jobs).
     - Profile-keyed cooldowns in `limits.mjs` (`claude:<profileId>`, `agy:<profileId>` instead of coarse single-provider keys).
   - **Security, Trust & Policy Compliance:**
     - Strict adherence to `safety.mjs`, `ccguard.mjs`, and `agentpolicy.mjs` (profile mutations require trusted operator UI approval; LLM tools can never read/write profile auth dirs or invoke login/logout; AgentOps env allowlisting).
     - Strict official-CLI boundary (zero OAuth token scraping or unofficial proxies) with per-project / per-session profile isolation and operator-controlled routing modes (`manual`, `failover-on-limit`, `threshold-handoff`).
   - **Pre-Implementation Verification Spikes:** concrete, minimal, non-destructive experiments to prove OS credential isolation and `agy acp` MCP/tool-denial behavior before building.
   - **File-by-File Change Map & Test Plan:** exact modules to create/modify and unit/integration tests required to keep CI green.
3. `MANIFEST.md` — index of all files copied into `reference/` with source paths and exact relevant line ranges.
4. `reference/` — read-only snapshots of the source files listed above.

---

## Constraints & Non-Goals

- **Design only:** do not edit any existing tracked file in `c:\lab\jbuz\jarvis`, do not install packages, and do not touch live auth stores (`~/.gg`, `~/.claude`, `~/.gemini`, Windows Credential Manager).
- **Official CLI paths only:** no credential scraping, no replaying internal OAuth tokens against undocumented vendor endpoints, no bypassing provider auth checks.
- **No secrets in design artifacts:** never copy or print tokens, emails, cookies, or `.env` files.
- **Keep live git worktree clean of unintended edits:** isolate everything inside `c:\lab\jbuz\jarvis\docs\designs\cli-multi-auth\`.

---

## Acceptance Checks

- Every feasibility claim cites either a measured local file/line or CLI `--help` output, or is explicitly tagged `[UNMEASURED — SPIKE REQUIRED]`.
- Prompt-cache impact on 5-hour quota is analyzed explicitly rather than assumed away with naive round-robin.
- Both Jarvis execution surfaces are covered: (1) Jarvis chat/subagent runtime (`sidekick.mjs` / `agentrun.mjs`) and (2) embedded AgentOps worker launches (`agentops.mjs` / `agentpolicy.mjs`).
- All Jarvis security invariants (`safety.mjs`, `ccguard.mjs`, `agentpolicy.mjs` trusted operator gate) remain intact.
- `git diff` on tracked files remains unchanged.
