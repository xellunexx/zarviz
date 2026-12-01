# Design Pack Reference Manifest

**Created:** 2026-12-01
**Repo Snapshot Branch:** `gemini/agent-visual-notifications`
**Mode:** Read-only copies for design context (zero secrets copied; zero live files modified).

## Copied Reference Files (`reference/`)

| Reference File | Source Path in `c:\lab\jbuz\jarvis` | Why Included / Key Anchors |
|---|---|---|
| `reference/claudecode.mjs` | `showcase/tauri/sidecar/claudecode.mjs` | Current Claude Code SDK bridge (`sdkOptions`, `warmSpare` L332–424, `ownSdkOptions` L375–402, `rate_limit_event` L127 & L565, `resumeId` L522–527). |
| `reference/devin.mjs` | `showcase/tauri/sidecar/devin.mjs` | Production ACP stdio JSON-RPC 2.0 + MCP bridge blueprint (`DevinLink` L245–371, `DevinAgent` L394–417, `DevinChatAgent` L453–522, `permissionAnswer` L202–208) to mirror for `agy acp`. |
| `reference/limits.mjs` | `showcase/tauri/sidecar/limits.mjs` | Quota/cooldown detection (`resetAt` L34–61, `limitFrom` L68–75, `planOutSwitch` L95–101, `createLimits` L104–117, `firstFree` L120–129). |
| `reference/mainmodel.mjs` | `showcase/tauri/sidecar/mainmodel.mjs` | Stand-in and automatic restore state machine (`pickMain`, `savedMain`). |
| `reference/providers.mjs` | `showcase/tauri/sidecar/providers.mjs` | `AuthStorage`, image-capability requirement (`seesImages` L18), sign-in card helpers. |
| `reference/codetools.mjs` | `showcase/tauri/sidecar/codetools.mjs` | Current `findClaudeCode` (L42–59) and `findAntigravity` (GUI IDE, L62–72) discovery. |
| `reference/agentops.mjs` | `showcase/tauri/sidecar/agentops.mjs` | Embedded AgentOps controller launch pipeline (`runtimeAgentEntry` L81–100, `start` L226–245). |
| `reference/agentops-seed-policies.json` | `showcase/tauri/sidecar/agentops/seed-policies.json` | Measured `claude` (v2.1.329) and `agy` (v1.5.21) CLI launch policies. |
| `reference/ccguard.mjs` | `showcase/tauri/sidecar/ccguard.mjs` | Claude Code `PreToolUse` safety guard (`~/.claude` write block at L43–44; must expand to `~/Jarvis/Data/cli-profiles`). |
| `reference/brain.mjs` | `showcase/tauri/sidecar/brain.mjs` | Side-call execution (`once` L36–59, `oneShot` L66–76) for offloading memory/fold/skill turns off hot 5h windows. |
| `reference/route.mjs` | `showcase/tauri/sidecar/route.mjs` | Hybrid job classification and model routing (`JOB_KINDS`, `pickHeavy`). |

## Large / External Files Referenced (Not Copied in Full)

To keep the design pack lean and free of `node_modules` bloat, the following were inspected directly in-place and summarized below:

1. `showcase/tauri/sidecar/sidekick.mjs` (294 KB):
   - L543–560: `refreshAuthNow()` (`auth.hasClaudeCodeLogin()`)
   - L638–710: `ensureModel()`, `limits = createLimits()`, `refreshDevin()` runtime model registration pattern
   - L1201–1250: `ccResume`, `claudeCodeRoute()`, `agentModel()`
   - L1275–1327: `makeAgent()` (`ClaudeCodeAgent`, `DevinChatAgent`, `Agent`)
   - L1965–2000: `planOutSwitch()`, `limits.mark(config.provider, ...)`, `retryNext` failover loop
2. `showcase/tauri/sidecar/safety.mjs` (82 KB):
   - L26, L45, L277: Protected secret & config directories (`.gg`, `.claude`, `.config/gcloud`, `Jarvis/Data/secrets.json`)
   - L371–384: `codingNever` blocking LLM invocation of `claude auth`, `setup-token`, `purge`, etc.
3. `showcase/tauri/sidecar/agentpolicy.mjs` (64 KB) & `agentops/agent-runner.ps1`:
   - `ALLOWED_INPUT_KEYS` (L81–84), `policyDigest`, trusted operator gate (`trusted: true`)
   - `agent-runner.ps1` L85–96: `ProcessStartInfo.Environment` injection point
4. `showcase/tauri/sidecar/node_modules/@kenkaiiii/gg-core/dist/`:
   - `chunk-T367MVTP.js` L250–254, L385–480: `claudeCodeHome(opts)`, `claudeCodeConfigDir(opts)`, `claudeCodeEnv(opts)` (`env.CLAUDE_CONFIG_DIR`), `claudeCodeAuthStatus(opts)`, `loginClaudeCode(callbacks, opts)`
   - `index.js` L686–752: `WINDOWS` (`five_hour` / `seven_day`), `mergeClaudeCodeRateLimit()`, `readClaudeCodeUsage(opts)`, `recordClaudeCodeRateLimit(info, opts)`
5. Local CLI Help Captures (read-only verification on 2026-12-01):
   - `claude.exe` (`C:\Users\ochak\.local\bin\claude.exe`, v2.1.329): `claude auth login|logout|status`
   - `agy.exe` (`C:\Users\ochak\AppData\Local\agy\bin\agy.exe`, v1.5.21): `agy models` (20 models), `agy acp` flags (`--app-data-dir`, `--gemini-dir`, `--cli_dir_name`, `--login`, `--stdio`, `--sandbox`, `--process-per-session`, `--disable-telemetry`)
