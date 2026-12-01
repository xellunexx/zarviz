# Jarvis Multi-Account CLI Authentication & 5-Hour Quota Optimization — Design

**Status:** Design only (no live source edits)
**Date:** 2026-12-01
**Target Repo:** `c:\lab\jbuz\jarvis`
**Design Pack:** `c:\lab\jbuz\jarvis\docs\designs\cli-multi-auth\`

---

## 1. Feasibility Verdict

**Yes — this is technically feasible for both Claude Code (2 accounts) and Antigravity CLI (2 accounts), subject to pre-implementation verification spikes confirming OS-level profile isolation and `agy acp` capabilities.**

| Capability | Claude Code (`claude.exe` v2.1.329) | Antigravity CLI (`agy.exe` v1.5.21) | Status |
|---|---|---|---|
| **Official CLI auth & brain loop** | **YES (already built).** `claudecode.mjs` drives `@anthropic-ai/claude-agent-sdk` + Jarvis MCP tool bridge. | **YES via `agy acp`.** `agy help acp` confirms stdio JSON-RPC 2.0 ACP server + `--login`, mirroring `devin.mjs`. | Verified from code & CLI `--help` |
| **Multi-account profile isolation** | **VERIFIED BY OPERATOR (CLI automation check pending).** Operator confirmed side-by-side accounts work on Windows; `@kenkaiiii/gg-core` already passes `CLAUDE_CONFIG_DIR` per `home` via `claudeCodeEnv({ home })`, sharing one binary. | **VERIFIED BY OPERATOR AFTER IDE UPDATE (CLI flag check pending).** Operator confirmed seamless multi-account after updating Antigravity IDE; `agy acp` documents `--app-data-dir` / `--gemini-dir`, while top-level `agy --print` does not list them. | Verify exact automated CLI env/flags (`S1`/`S2`) |
| **Exact 5-hour quota telemetry** | **YES (already emitted!).** `claudecode.mjs` receives `rate_limit_event` (`five_hour` & `seven_day` `usedPercent` + `resetsAt`), persisted by `gg-core` per profile `home`. | **NO exact meter documented.** Only HTTP 429 / low-credit failures are observed today. Requires **hybrid** tracking (429/cooldown + local 5h rolling ledger). | Verified in `gg-core/dist/index.js` & `tool-registry.json` |
| **AgentOps worker dispatch** | **YES** with schema extension (`accountProfile` → resolved `CLAUDE_CONFIG_DIR` in `agent-runner.ps1`). | **CONDITIONAL** on Spike S2 (whether `agy --print` honors profile isolation or must migrate to `agy acp`). | Verified in `agentpolicy.mjs` & `agent-runner.ps1` |
| **Jarvis safety & trust invariants** | **YES.** Operator-only sign-in UI; profile dirs locked in `safety.mjs` & `ccguard.mjs`; zero secrets in policies/logs. | **YES** once `agy acp` native tool denial is confirmed in Spike S3 (same defense-in-depth as `devin.mjs`). | Verified in `safety.mjs`, `ccguard.mjs`, `devin.mjs` |

### Key Design Boundaries

1. **Official CLI Access vs. Token Proxying (Clean Multi-Account Separation):**
   - Delegating separate projects, sessions, or lanes across accounts you legitimately pay for—using the **official `claude.exe` and `agy.exe` binaries** and their **official interactive logins**—is normal multi-profile management, not a technical bypass.
   - **What this design explicitly forbids:** scraping, copying, or replaying internal CLI OAuth tokens through third-party proxies or unofficial API clients (which vendors actively block).
   - **Operational clarity:** Always show which profile ran each session/job, keep profile creation/login operator-initiated, and default to per-project / per-session profile assignment (with optional operator-chosen `failover-on-limit` or `threshold-handoff`). *(Note: review each provider's specific subscription terms if running multiple consumer seats under one person; keeping distinct projects/sessions cleanly bound per profile avoids proxy-style multiplexing.)*
2. **Prompt Cache Physics & Multi-Project Parallelism:**
   - **Within a single session/project:** Keep the session pinned to ONE profile so its prompt cache stays hot (rotating mid-session invalidates caches and burns 5–10× more quota).
   - **Across different projects/sessions (the primary use case):** Assigning Project A to Profile 1 and Project B to Profile 2 preserves **both** prompt caches independently and unlocks **true 2× parallel 5-hour throughput** without contention.

---

## 2. Current Architecture Baseline (Measured in `c:\lab\jbuz\jarvis`)

### 2.1 Claude Code Path (Already 80% Ready)
- **Sidecar entry:** `sidekick.mjs:1202–1209` (`claudeCodeRoute`) checks a single boolean `auth.hasClaudeCodeLogin()` and returns `{ executable: claudeCode.binary(), env: claudeCodeEnv() }`.
- **SDK & `gg-core` isolation:** `@kenkaiiii/gg-core` (`chunk-T367MVTP.js:250–254, 396–404`) **already parameterizes** `claudeCodeHome(opts)`, `claudeCodeConfigDir(opts)`, `claudeCodeEnv(opts)`, `claudeCodeAuthStatus(opts)`, `loginClaudeCode(callbacks, opts)`, `logoutClaudeCode(opts)`, `readClaudeCodeUsage(opts)`, and `recordClaudeCodeRateLimit(info, opts)` by `opts.home` (defaulting to `~/.gg/claude-code`), while accepting a shared `opts.binary`!
- **5-hour window data already exists:** `claudecode.mjs:127, 565` captures SDK `rate_limit_event` → calls `recordClaudeCodeRateLimit(info)`, which in `gg-core/dist/index.js:686–746` merges `five_hour` (`kind: "current"`, `usedPercent`, `resetsAt`) and `seven_day` (`kind: "weekly"`) into `<home>/usage.json`. Today, `sidekick.mjs` **never reads** `readClaudeCodeUsage()` back!
- **Single-account bottlenecks today:**
  1. `auth.hasClaudeCodeLogin()` is a single marker in `~/.gg/auth.json` (`anthropic-claude-code`).
  2. `claudecode.mjs:332` holds a single global `warmSpare` (though `spareKey` already hashes `o.env`).
  3. `claudecode.mjs:565` calls `recordClaudeCodeRateLimit(info)` without passing `{ home }`, so all runs would overwrite one `usage.json`.
  4. `claudecode.mjs:375` (`ownSdkOptions`) strips `CLAUDE_CONFIG_DIR` for `claude_code` agents so they fall back to `~/.claude`.
  5. `sidekick.mjs:1987` calls `limits.mark(config.provider, ...)` — marking `'anthropic'` takes **all** Claude accounts offline together.

### 2.2 Antigravity Path (Needs ACP Bridge + Profile Isolation)
- Today, `codetools.mjs:62–72, 157–173` only launches the GUI `Antigravity IDE.exe chat` (fire-and-forget; nothing comes back to Jarvis).
- Meanwhile, `agy.exe` v1.5.21 (`%LOCALAPPDATA%\agy\bin\agy.exe`) is already invoked headlessly by embedded AgentOps (`agentops/seed-policies.json:54–75`) via `--print=<prompt>` and exposes:
  - `agy models` → 20 models (`gemini-4-neon-*`, `gemini-4-carbon-*`, `gemini-4-hydrogen-*`, `gemini-pro-orchestrator*`, `claude-opus-5-5-*`, `claude-sonnet-5-5-*`).
  - `agy acp` → stdio JSON-RPC 2.0 **Agent Client Protocol** with `--app-data-dir`, `--gemini-dir`, `--cli_dir_name`, `--login`, `--sandbox`, `--process-per-session`, `--disable-telemetry`.
- Jarvis **already has a complete ACP brain + subagent engine** in `devin.mjs` (`DevinLink`, `DevinAgent`, `DevinChatAgent`, `DEVIN_PROVIDER`, `devinModelInfos`, `createToolBridge` + `listenBridge` + `RELAY`). An `antigravity.mjs` module can mirror `devin.mjs` cleanly.

---

## 3. Target Architecture

```mermaid
flowchart TD
    UI["Settings UI (Trusted Operator Gate)"] -->|"add / login / logout / mode"| PM["cliProfiles.mjs\n~/Jarvis/Data/cli-profiles.json"]
    PM -->|"Profile metadata + isolated dir paths\n(zero secrets stored in JSON)"| SCHED["quotaScheduler.mjs\nSticky affinity + 5h window state"]
    LIM["limits.mjs\nKeyed by provider:profileId"] <--> SCHED

    SCHED -->|"Selected profile + env/flags"| CHAT["sidekick.mjs\nChat Brain + brain.mjs Side Calls"]
    SCHED -->|"Selected profile + env/flags"| SUB["agentrun.mjs\nBackground Subagents"]
    SCHED -->|"Resolved profileId\n(validated allowlist)"| OPS["agentops.mjs + agent-runner.ps1\nEmbedded AgentOps Workers"]

    CHAT --> CC["claudecode.mjs\nCLAUDE_CONFIG_DIR=<profile>/config"]
    CHAT --> AGY["antigravity.mjs (new, mirrors devin.mjs)\nagy acp --app-data-dir ... --gemini-dir ..."]
    SUB --> CC
    SUB --> AGY
    OPS -->|"CLAUDE_CONFIG_DIR"| CCBIN["claude.exe --print"]
    OPS -->|"Profile args/env (per Spike S2)"| AGYBIN["agy.exe"]

    CC -->|"rate_limit_event (five_hour, seven_day)"| USAGE["Per-profile usage.json\n+ rolling 5h ledger"]
    AGY -->|"429 / resetAt + turn tokens"| USAGE
    USAGE --> SCHED
```

---

## 4. Profile Registry & Credential Isolation

### 4.1 Directory Layout (Machine-Local, Owner-Only `0700`/`0600`)

All profile state lives strictly inside Jarvis's sanctioned data folder (`~/Jarvis/Data/`), **never** inside the repo, `~/Jarvis/Skills/`, or shared `~/.claude` / `~/.gemini`:

```text
~/Jarvis/Data/
  cli-profiles.json                 # Non-secret profile registry + scheduler policy (0600, atomic)
  cli-profiles/                     # Locked in safety.mjs & ccguard.mjs (0700)
    claude/
      claude-a/
        config/                     # Passed as CLAUDE_CONFIG_DIR
        usage.json                  # Exact five_hour / seven_day snapshot from rate_limit_event
      claude-b/
        config/
        usage.json
    agy/
      agy-a/
        app-data/                   # Passed as --app-data-dir
        gemini/                     # Passed as --gemini-dir
        usage.json                  # Hybrid ledger (local 5h rolling burn + 429 cooldowns)
      agy-b/
        app-data/
        gemini/
        usage.json
```

### 4.2 Registry Schema (`cli-profiles.json`)

```json
{
  "schemaVersion": 1,
  "routingPolicy": {
    "mode": "threshold-handoff",
    "claude": {
      "preferredOrder": ["claude-a", "claude-b"],
      "handoffThresholdPct": 85,
      "weeklyGuardPct": 90,
      "sessionSticky": true,
      "projectSticky": true,
      "parallelSpreadAcrossProjects": true
    },
    "agy": {
      "preferredOrder": ["agy-a", "agy-b"],
      "softBudgetTurnsPer5h": null,
      "sessionSticky": true,
      "projectSticky": true,
      "parallelSpreadAcrossProjects": true
    },
    "projectPins": {
      "c:/lab/jbuz/jarvis": { "claude": "claude-a", "agy": "agy-a" }
    }
  },
  "profiles": [
    {
      "id": "claude-a",
      "provider": "claude",
      "label": "Claude Account 1",
      "enabled": true,
      "priority": 1,
      "homeRel": "cli-profiles/claude/claude-a",
      "accountHint": "redacted/short label only (never tokens)",
      "createdAt": "2026-12-01T00:00:00Z"
    }
  ]
}
```

- **Strict validation:** `id` matches `/^[a-z0-9][a-z0-9-]{0,31}$/`; `homeRel` is constructed deterministically from `provider` + `id` and checked with `assertSanctionedDataPath()` (no arbitrary paths, no traversal).
- **Zero secrets in Jarvis JSON:** OAuth tokens remain solely under the official CLI's own management inside its isolated profile folder (or OS keyring if the CLI uses it — verified in Spikes S1/S2).
- **Single binary reuse:** Both Claude profiles share the single resolved `claude.exe` (`resolveClaudeCodeBinary()` or `~/.local/bin/claude.exe`); both Antigravity profiles share `%LOCALAPPDATA%\agy\bin\agy.exe`.

### 4.3 Authentication Lifecycle (Operator-Only)

- **Claude Code profile login:** Reuse `@kenkaiiii/gg-core`'s `loginClaudeCode(callbacks, { home: profileHome, binary })` and `claudeCodeAuthStatus({ home: profileHome, binary })`. Triggered **only** from Settings UI (`trustedOnly: true`). Opens browser OAuth URL so the operator signs into Account 1 in profile `claude-a` and Account 2 in profile `claude-b`.
- **Antigravity profile login:** Spawn `agy.exe acp --login --app-data-dir <appData> --gemini-dir <gemini>` triggered **only** from Settings UI, capturing login completion and running a non-destructive `agy models` / ACP `initialize` health probe.
- **Logout / Delete:** Runs official `logoutClaudeCode({ home })` (or removes the isolated profile directory on explicit operator confirmation) and clears its `limits.mjs` entries and warm spare.

---

## 5. Provider Bridges

### 5.1 Claude Code Multi-Profile Updates (`claudecode.mjs`)

1. **Profile-aware `claudeCodeRoute(provider, { profileId })`:** Returns `{ profileId, home, executable, env: claudeCodeEnv({ home }) }`.
2. **Scoped `onRateLimit`:** Pass `onRateLimit: (info) => onProfileRateLimit(profileId, info)` into `ClaudeCodeAgent` so `recordClaudeCodeRateLimit(info, { home })` writes to **that profile's** `usage.json` and immediately updates the in-memory `quotaScheduler`.
3. **Per-profile `warmSpare` (bounded to max 1 active warm spare, invalidated on profile switch):** Keep memory bounded (~250 MB per warm Claude process — `claudecode.mjs:21`); do not pre-warm both accounts simultaneously unless explicitly opted in.
4. **Session resume isolation:** Key `ccResume` by `{ sessionId, profileId }` (`sidekick.mjs:1201`) so switching from `claude-a` to `claude-b` never attempts to `--resume` a session UUID belonging to Account A's `CLAUDE_CONFIG_DIR` (instead cleanly seeding via `renderTranscript()`, which `claudecode.mjs:442` already supports!).
5. **Optional `claude_code` subagent profile:** Extend `ownSdkOptions` (`claudecode.mjs:376`) so an operator-approved profile can optionally pass its sanctioned `CLAUDE_CONFIG_DIR` while keeping `NOT_PASSED` stripping all raw API/OAuth token env vars.

### 5.2 Antigravity CLI Bridge (`antigravity.mjs`, mirroring `devin.mjs`)

- **Provider ID:** `AGY_PROVIDER = 'agy'`, model prefix `agy/<modelId>` (registered via `registerRuntimeModels()` on probe, identical to `DEVIN_PROVIDER` in `sidekick.mjs:689–707`, so Model page, Hybrid routing, Backups, and Subagents treat it uniformly).
- **ACP Transport (`AgyLink`, `AgyAgent`, `AgyChatAgent`):**
  - Spawns `agy.exe acp --stdio --app-data-dir <appData> --gemini-dir <gemini> --disable-telemetry` (exact flags confirmed in Spike S3).
  - Bridges Jarvis's tools via the existing `createToolBridge` + `listenBridge` + `RELAY` socket (`claudecode.mjs` / `codex.mjs`), passing `mcpServers` at `session/new`.
  - Denies all native Antigravity shell/file/web tools via `session/request_permission` (and `--settings` if supported — Spike S3), allowing **only** `mcp__jarvis__*` so every action passes through `safety.mjs` and Jarvis's Allow prompts.
  - Supports `AgyChatAgent` persistent session keyed by `[sessionKey, profileId, model, cwd, toolNames]` with `renderTranscript()` handoff on profile switch (identical to `DevinChatAgent` in `devin.mjs:453–522`).
- **Image support gate (`providers.mjs:17`):** Jarvis's main brain requires `supportsImages: true`. Spike S3 must verify `agy acp` accepts ACP `image` content blocks (`acpBlocks()`). If `agy acp` rejects images, Antigravity still works cleanly as a **subagent / AgentOps lane** (and text-only hybrid coding/research route) while keeping vision-capable models on the main screenshot chat path.

### 5.3 Embedded AgentOps Integration (`agentpolicy.mjs`, `agentops.mjs`, `agent-runner.ps1`)

- Add an **optional, schema-validated** `accountProfile` field (`null | "auto" | "<profileId>"`) to `ALLOWED_INPUT_KEYS` in `agentpolicy.mjs` (covered by `policyDigest` and trusted operator approval).
- At launch time (`agentops.mjs:start()`), Jarvis resolves `"auto"` via `quotaScheduler.pickForJob({ provider, kind: 'agentops' })` and passes **only** the resolved profile ID to the controller (or a strictly allowlisted env/arg binding generated from `cli-profiles.json` — **never** arbitrary user/LLM environment variables).
- `agent-runner.ps1` sets `CLAUDE_CONFIG_DIR` (for `claude` policies) or injects validated `--app-data-dir` / `--gemini-dir` (for `agy` policies, pending Spike S2) into `$psi.Environment` / `$psi.ArgumentList` and records `accountProfile` (ID only, no paths/tokens) in `runs/<runId>/run.json` so `agentmonitor.mjs` can show which profile ran each job!

---

## 6. 5-Hour Quota Optimization & Scheduler (`quotaScheduler.mjs`)

### 6.1 Multi-Project Parallelism, Cache Affinity & 5-Hour Window Mechanics

1. **Per-Project / Per-Session Isolation (Primary Pattern):**
   - Separate projects and separate sessions do **not** share a prompt cache anyway. Running Project A on Profile 1 and Project B on Profile 2 preserves warm caches on **both** projects, avoids cross-project quota contention, and gives **2× concurrent 5-hour capacity**.
   - **Rule:** Pin each active session (and optionally each project root via `projectPins` or soft `projectSticky`) to one profile for its lifetime; never rotate *inside* a live session unless that profile hits a hard limit.
2. **Parallel Spread vs. Sequential Staggering (5-Hour Clock Math):**
   - A 5-hour quota clock begins ticking on the **first request** after reset.
   - **When multiple projects run in parallel:** Spread concurrent projects across distinct profiles (`parallelSpreadAcrossProjects: true`) so Project A (`claude-a` / `agy-a`) and Project B (`claude-b` / `agy-b`) don't collide on one 5-hour window or rate limit.
   - **When projects run sequentially:** Drain the profile with an **already-active 5h window** that still has headroom (`< handoffThresholdPct`, e.g. `85%`) before waking the cold profile. Once Profile 1 approaches its cap at `T = 2.5h`, new sessions/projects start on Profile 2 (`resetsAt = T + 7.5h`). By `T = 5.0h`, Profile 1 resets back to `0%` while Profile 2 still has 2.5 hours left — giving **continuous staggered coverage**.
3. **Side-Call Quota Hygiene (`brain.mjs`):**
   - Memory extraction, transcript folding, and skill extraction (`brain.mjs:oneShot`) run tool-less on the cheapest summary model (`summaryModelFor`).
   - Route side calls onto the profile with **lower 5-hour pressure** (or a non-bottlenecked provider like Devin free tier / local Ollama if configured), since side calls have no shared conversation cache.
4. **Weekly Cap Guardrail (`seven_day`):**
   - Claude Code also reports `seven_day` utilization (`gg-core/dist/index.js:692`). If Profile 1 has `five_hour = 30%` but `seven_day = 92%` while Profile 2 has `seven_day = 25%`, prefer Profile 2 for new projects/sessions so neither account hits its weekly wall prematurely.

### 6.2 Scoring & Selection Algorithm (Deterministic, Pure Function)

For a session or job on `(provider, projectPath, sessionId)` at time `now`:

1. **Filter eligible profiles:** `enabled === true`, authenticated (`loggedIn`), and `!limits.isLimited("${provider}:${id}")`.
2. **Honor explicit pins & live session affinity:**
   - If `sessionId` is already pinned to an eligible profile (below hard limit), **keep it** (preserve prompt cache).
   - If `projectPath` has an explicit operator entry in `projectPins` and that profile is eligible (and below hard/handoff threshold), use it.
3. **Mode dispatch (for a new session / new project job):**
   - `manual`: Use the operator's selected profile only; never switch automatically.
   - `failover-on-limit`: Pick in `preferredOrder` (or least-busy profile when another project already has an active run on the first profile); fail over when limited (`limit`/`credit`/`busy`/`auth`) and restore after reset.
   - `threshold-handoff` *(5h optimizer)*:
     1. Exclude profiles at `fiveHourPct >= handoffThresholdPct` (default `85%`) or `weeklyPct >= weeklyGuardPct` (default `90%`) unless all profiles exceed it.
     2. If `parallelSpreadAcrossProjects` is on and another project currently holds an active run on Profile `P`, prefer an idle eligible profile `Q` so parallel projects don't contend on one bucket.
     3. Otherwise, prefer a profile with an **already-active 5h window** (`fiveHourResetsAt > now` and `fiveHourPct < handoffThresholdPct`) that **resets soonest** (drain expiring window first before waking a cold profile).
     4. Break ties by `projectSticky` (last profile used for this `projectPath`, if warm), then `preferredOrder`, then lowest `seven_day` utilization (Claude) or lowest local 5h weighted token burn (Antigravity).
4. **Per-profile cooldowns & stale-refresh resilience (`limits.mjs`):**
   - Replace coarse `limits.mark(provider, ...)` with `limits.mark("${provider}:${profileId}", lim.until, lim.kind)`.
   - **Delayed token refresh handling (operator-observed):** Because an idle profile's OAuth token can occasionally lag on refresh when woken after hours of inactivity, **do not** immediately bench a profile for `COOLDOWN.auth` (10 min) on the first auth/401 error. Instead: clear any cached status probe (bypassing the 60 s cache in `codetools.mjs:41`), spawn one fresh CLI process / status re-check (`claude auth status --json` or fresh `agy acp` handshake) to let the CLI refresh its token, and retry **once** before marking `provider:profileId` as `auth`-limited and failing over.
   - On mid-turn quota exhaustion (`limit` / `credit`): mark `provider:profileId` until `lim.until` (using exact `resetsAt` from Claude's `rate_limit_event` / `resetAt()` text parser), invalidate `agent` + `ccResume` for that profile, and retry once on the next eligible profile using `renderTranscript()` + `handoffNote()`.

### 6.3 Telemetry Model (Claude Exact vs. Antigravity Hybrid)

| Signal | Claude Code (`claude-a`, `claude-b`) | Antigravity (`agy-a`, `agy-b`) |
|---|---|---|
| Exact 5h % used | `rate_limit_event` → `five_hour.usedPercent` | Not exposed (unless Spike S4 finds stream-json metadata) |
| Exact 5h reset time | `rate_limit_event` → `five_hour.resetsAt` | Parsed from 429 error (`limits.resetAt()`) else fallback cooldown |
| Exact 7d % used | `rate_limit_event` → `seven_day.usedPercent` | Not exposed |
| Local 5h rolling ledger | Maintained as backup/audit (`turns`, `inTokens`, `outTokens`, `cacheRead`, `firstSeenAt`) | **Primary heuristic** (`rolling5hWeightedTokens`, `turns`, `last429At`, estimated window start) |
| Staleness rule | Ignore snapshot if `resetsAt <= now` (already in `gg-core:730`) | Drop ledger entries older than `now - 5h` |

---

## 7. Security, Trust & Safety Boundaries

Every rule in `AGENTS.md`, `safety.mjs`, `ccguard.mjs`, and `agentpolicy.mjs` remains enforced:

1. **Trusted operator gate for all account mutations:** Adding, logging in, logging out, deleting, or changing failover mode of a CLI profile requires an explicit UI action (`trustedOnly: true`). No LLM tool (`run_command`, `coding_tool`, `agent_policy_*`) can trigger `claude auth` or `agy acp --login`.
2. **Secret-path isolation:** Add `~/Jarvis/Data/cli-profiles` (and any active `CLAUDE_CONFIG_DIR` / `--app-data-dir` / `--gemini-dir`) to:
   - `safety.mjs` read/write/command blocklists (`HELD` + secret path patterns)
   - `ccguard.mjs` (`guardClaudeTool` write/read/search checks, currently only checking `~/.claude` at line 43)
3. **Zero credential leakage:** `cli-profiles.json`, `agent-policies.json`, `run.json`, and diagnostic logs record **only** `profileId`, `provider`, `usedPercent`, `resetsAt`, and `runId` — never OAuth tokens, refresh tokens, cookies, or raw credential file contents.
4. **No arbitrary env injection in AgentOps:** `agentpolicy.mjs` never accepts raw `env` maps from untrusted JSON. Policies only declare `accountProfile` (a validated slug or `"auto"`), which Jarvis's sidecar resolves from trusted `cli-profiles.json` into the single allowlisted variable (`CLAUDE_CONFIG_DIR`) or validated directory flags.
5. **Dual-layer tool confinement on Antigravity ACP:** Mirror `devin.mjs` — disable native `agy` tools via config/settings + deny every `session/request_permission` except `mcp__jarvis__*`.

---

## 8. Pre-Implementation Verification Spikes (Mandatory Gate)

> **Operator field evidence (2026-12-01):** Side-by-side multi-account login already works on this PC once Antigravity IDE is updated, with occasional delayed token refresh on wake (handled in Section 6.2 #4 above). The remaining spikes lock down the exact automated CLI flags and ACP wire contract before implementation:

| Spike | Question to Prove | Test Procedure (Isolated Temp Dirs) | Pass Criterion |
|---|---|---|---|
| **S1 — Claude Automated `CLAUDE_CONFIG_DIR` Parity** | Confirm `claude.exe` launched headless with `CLAUDE_CONFIG_DIR=A` vs `B` (and `gg-core`'s `claudeCodeEnv({ home })`) selects the matching account cleanly and survives token refresh after idle. | Run `claude auth status --json` under `CLAUDE_CONFIG_DIR=A` and `B`, then one short `--print` check per profile. | Distinct accounts stay active concurrently under automated env switching without logging each other out. |
| **S2 — Antigravity `--print` vs `agy acp` Profile Flags** | Confirm whether `agy --print` (used by AgentOps) accepts `--app-data-dir`/`--gemini-dir` (or env var), or whether profile isolation is `agy acp`-only. | Run isolated temp-dir check on `agy acp` and `agy --print`. | Exact automated isolation flags for both Jarvis ACP and AgentOps are measured (if `--print` lacks flags, AgentOps uses a thin `agy acp` single-turn runner). |
| **S3 — `agy acp` Protocol, MCP Bridge & Image Support** | Does `agy acp` support ACP `initialize`, `session/new` with `mcpServers`, `session/set_config_option` (`model` / `effort`), `session/request_permission` denial of built-in tools, and `image` prompt blocks? | Minimal Node harness spawning `agy acp --stdio` on a temp dir, logging JSON-RPC capabilities and permission payloads. | `mcp__jarvis__*` tool call succeeds end-to-end; native shell/edit tool is denied cleanly; `supportsImages` truth value is measured. |
| **S4 — `agy` Quota & Rate-Limit Signals** | Does `agy acp` or `agy --output-format stream-json` emit structured usage/rate-limit/reset headers or events (like Claude's `rate_limit_event`), or only HTTP 429 stderr text? | Capture one real `agy acp` turn and one `stream-json` turn (plus any 429 response shape). | Exact telemetry fields documented; confirms whether Antigravity uses exact or local-ledger 5h tracking. |

> **Decision branch on Spike S1/S2 failure:**
> - If **S1** reveals Windows Credential Manager collides on a single key for `claude.exe`, Claude multi-account on Windows cannot run concurrently without either upstream `CLAUDE_CONFIG_DIR`-hashed credential keying or OS-level separate Windows user sessions (which is out of scope for Jarvis). Stop and report before coding.
> - If **S2** shows `agy --print` does not support `--app-data-dir`, route AgentOps Antigravity runs through a thin `agy acp` single-turn runner (using the exact same `AgyLink` bridge) rather than `--print`.

---

## 9. Implementation Map & Test Plan (Post-Spike, Phased)

### Phase 1 — Profile Store, Safety & Scheduler (Core, Pure JS)
- **New:** `showcase/tauri/sidecar/cliprofiles.mjs` — schema-validated profile store (`~/Jarvis/Data/cli-profiles.json`), isolated directory management, status probes.
- **New:** `showcase/tauri/sidecar/quotascheduler.mjs` — pure-function sticky + staggered 5h scheduler, rolling local ledger, Claude `usage.json` reader.
- **Edit:** `showcase/tauri/sidecar/limits.mjs` — support profile-scoped keys (`provider:profileId` and `provider:profileId:model`) while staying backward-compatible with single-account keys.
- **Edit:** `showcase/tauri/sidecar/safety.mjs` & `ccguard.mjs` — add `~/Jarvis/Data/cli-profiles` and active `CLAUDE_CONFIG_DIR` to read/write/search blocklists.
- **Tests:** `test/cliprofiles.test.mjs`, `test/quotascheduler.test.mjs`, additions to `test/limits.test.mjs`, `test/safety.test.mjs`, `test/ccguard.test.mjs`.

### Phase 2 — Multi-Account Claude Code Integration
- **Edit:** `showcase/tauri/sidecar/claudecode.mjs` — pass `{ home }` into `recordClaudeCodeRateLimit`, support profile-scoped `onRateLimit`, key `ccResume` by `profileId`.
- **Edit:** `showcase/tauri/sidecar/sidekick.mjs` & `brain.mjs` — profile-aware `claudeCodeRoute()`, per-profile `limits.mark()`, mid-turn failover to Profile 2 with `renderTranscript()` handoff, side-call offloading.
- **Tests:** Multi-profile `ClaudeCodeAgent` fake-SDK tests (5h limit hit → automatic failover → cache-sticky continuation → automatic restoration after `resetsAt`).

### Phase 3 — Antigravity CLI (`agy acp`) Bridge & Multi-Account
- **New:** `showcase/tauri/sidecar/antigravity.mjs` — `resolveAgy`, `probeAgy`, `AgyLink`, `AgyAgent`, `AgyChatAgent`, `AGY_PROVIDER`, `agyModelInfos` (modeled on `devin.mjs`).
- **Edit:** `showcase/tauri/sidecar/sidekick.mjs` & `agentrun.mjs` — register `agy` provider/models, wire `route === 'agy'` for chat (if S3 confirms images) and background subagents.
- **Tests:** `test/antigravity.test.mjs` with fake ACP stdio process verifying MCP relay, built-in tool denial, profile args, and failover.

### Phase 4 — Embedded AgentOps & Trusted Settings UI
- **Edit:** `showcase/tauri/sidecar/agentpolicy.mjs`, `agentops.mjs`, `agentops/agentops-lib.ps1`, `agentops/agent-runner.ps1` — allowlisted `accountProfile` field, profile env/arg resolution at launch, `accountProfile` telemetry in `run.json` + `agentmonitor.mjs`.
- **Edit:** Settings UI (Model / Accounts panel) — operator-only Add/Login/Logout CLI Profile cards, live 5h/7d quota meters per profile, failover mode selector (`manual` / `failover-on-limit` / `threshold-handoff`).
- **Tests:** `test/agentpolicy.test.mjs`, `test/agentops.test.mjs`, UI wire tests, full `npm test` + `npm run build` green check.
