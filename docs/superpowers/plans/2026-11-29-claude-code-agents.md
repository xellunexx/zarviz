# Claude Code and Antigravity from Jarvis: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Jarvis can hand a task to the user's own Claude Code as a background agent (after the user's yes for that
run), open an agent chat in Antigravity (after a yes), and manage both tools' MCP servers, plugins and extensions.

**Architecture:** A new agent type `claude_code` goes through the existing agent manager (`agents.mjs`): it is created
in the "waiting for a yes" state and only spawned on the yes. The runner (`agentrun.mjs`) gets a route `claude-own`
that drives the Claude Agent SDK with Claude Code's own tools (`claudecode.mjs`), guarded by a `PreToolUse` hook that
applies Jarvis's hard blocks (`ccguard.mjs`). Antigravity and the management commands are chat tools in a new
`codetools.mjs`, run without a shell.

**Tech stack:** Node ESM, `@anthropic-ai/claude-agent-sdk` 0.3.321 (already a dependency), zod, the repo's
`node:assert` test files run by `test/run.mjs`.

**Spec:** `docs/superpowers/specs/2026-11-29-claude-code-agents-design.md` (approved 29 Nov).

## Global constraints

- Nothing runs in Claude Code or Antigravity, and no change command runs, without the user's yes for that action,
  also with "Skip Allow prompts" on, in a Live call, or from an agent, job or news turn.
- A yes counts from the row's Start button, or `answer_agent` only during a classic request whose own words
  `isYes`, for the run it names; with two runs waiting for a start, a chat yes approves neither.
- Access levels: `edit` → `permissionMode: 'acceptEdits'`, shell tools denied; `full` → `'bypassPermissions'`.
- Claude Code runs: work cap 2 h, stall 15 min, no Jarvis turn cap, a run waiting for its start yes holds no slot.
- Folder refused: locked (`lockedDirs`), system roots, secrets folders, a drive root, the home folder itself.
- Claude Code: only the user's own (`claude` on PATH or `~/.local/bin/claude.exe`) signed in (`claude auth status`
  `loggedIn: true`); no fallback to Jarvis's pinned binary; no keys passed to it.
- Used only when the user names Claude Code / Antigravity (tool descriptions say so).
- Excluded subcommands, never reachable: `purge`, `auth`, `setup-token`, `ultrareview`, `install`, `gateway`,
  `import`, `respawn`, `tunnel`, `serve-web`.
- Repo rules: CRLF working tree, commit subject `<emoji> [type] scope: subject`, a test for every safety rule change,
  CHANGELOG entry, tests with a throwaway HOME.

## Review focus

1. A prompt or name with quotes, `&`, `|`, `%` or newlines reaching Antigravity or a management command: it must
   arrive as one argument, never run as shell (Task 6 test: argv with `a & calc | "x" %PATH%`).
2. A folder given as `~/x`, relative, with a trailing slash or other letter case: the locked check and the trust
   lookup must see the same real path (Tasks 1 and 3 tests).
3. Jarvis restarts while a run waits for its start yes: on load it is stopped ("Jarvis closed") and never starts
   later (Task 5 test).
4. A "yes" said in a turn that isn't the user's (agent news, a job, a reminder), or a stale typed yes during a Live
   call: refused (Task 5 tests through `userYes`).
5. Claude Code uninstalled or signed out between the question and the yes: the yes fails with a plain reason and
   nothing is spawned (Task 5 test).

---

### Task 1: The folder rule

**Files:** Modify `showcase/tauri/sidecar/safety.mjs` (export a new function next to `checkWrite`); Test:
`showcase/tauri/sidecar/test/safety.test.mjs` (new block "safety (project folders)").

**Interfaces:** Produces `checkProjectFolder(dir: string, home: string, { readOnly = [], exists = fs.existsSync })
→ { level: 'safe' | 'block', reason?: string, path: string }` (`path`: the resolved real path, `~` expanded).

- [ ] **Step 1: failing tests** in a temp HOME with `lab/app`, `Jarvis/Data`, `.ssh`:
  `checkProjectFolder('C:/lab/app' or tmp equivalent)` → safe with real path; `~/proj` expands; `tmp/lab/app/`
  (trailing slash) same path; a locked folder and a folder inside one → block with that entry's `why`;
  `C:\Windows\System32`, `C:\Program Files\x` → block; `~/.ssh` → block; `C:\` and the home folder → block; a
  missing folder → block "doesn't exist"; a file → block "isn't a folder".
- [ ] **Step 2:** run `node test/safety.test.mjs` → fails (`checkProjectFolder` not exported).
- [ ] **Step 3:** implement with the existing `SECRET`, `NO_WRITE` drive patterns, `SYSTEM_ROOTS`, `inReadOnly` /
  `roReason` helpers; real path via `fs.realpathSync.native` when it exists.
- [ ] **Step 4:** run it → passes, with every older block in the file.
- [ ] **Step 5:** commit `🔒 [security] safety: which folders a coding tool may work in`.

### Task 2: Jarvis's hard blocks inside a Claude Code run

**Files:** Create `showcase/tauri/sidecar/ccguard.mjs`; Test: `test/ccguard.test.mjs`.

**Interfaces:** Consumes `checkRead`, `checkWrite`, `classifyCommand`, `BLOCK` from `safety.mjs`. Produces
`guardClaudeTool(name: string, input: object, { home, cwd, readOnly }) → string | null` (a reason to deny, or null)
and `preToolUseHook(opts) → HookCallbackMatcher[]` for the SDK (`{ hooks: [cb], onFailure: 'block' }`, the callback
returning `{ hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny',
permissionDecisionReason } }` or `{}`).

- [ ] **Step 1: failing tests:** `Read {file_path: ~/.ssh/id_rsa}` → reason; `Write`/`Edit`/`MultiEdit`/
  `NotebookEdit` into a locked folder → its `why`; `Bash {command: 'claude auth logout'}` and
  `PowerShell {command: 'antigravity-ide tunnel'}` → reason; `Bash` with `node -e` writing into a locked folder →
  reason; `Bash {command: 'npm test'}`, `Edit` in the project, `Grep {path: project}` → null; unknown tool → null;
  the hook callback returns the deny shape for a blocked call and `{}` otherwise.
- [ ] **Step 2:** run `node test/ccguard.test.mjs` → fails (module missing).
- [ ] **Step 3:** implement. Paths from `file_path` / `notebook_path` / `path`, relative to `cwd`. Commands through
  `classifyCommand(cmd, home, { cwd, readOnly, exists })`, denying only `BLOCK`; the excluded subcommands are added
  as `classifyCommand` blocks in `safety.mjs` (a pattern for `claude (purge|auth|setup-token|ultrareview|install|
  gateway|import|respawn)` and `antigravity-ide (tunnel|serve-web)`, with a safety test case each).
- [ ] **Step 4:** run both test files → pass.
- [ ] **Step 5:** commit `🔒 [security] claude code: Jarvis's hard blocks inside its runs`.

### Task 3: Claude Code with its own tools (SDK options)

**Files:** Modify `showcase/tauri/sidecar/claudecode.mjs`; Test: `test/claudecodeown.test.mjs`.

**Interfaces:** Produces `ownSdkOptions({ access: 'edit' | 'full', cwd, model?, append, trusted, guard, bridge })
→ options` (pure, no SDK call) and `trustedByClaudeCode(dir: string, claudeJson: object) → boolean` (key: the real
path with `/` separators, matched case-insensitively on Windows, `hasTrustDialogAccepted === true`).
`ClaudeCodeAgent` accepts `own: { access, trusted, guard }`; with it, `sdkOptions` is replaced by `ownSdkOptions`
(the brain route stays byte-for-byte as it is).

- [ ] **Step 1: failing tests:** `edit` → `permissionMode 'acceptEdits'`, `canUseTool('Bash'|'PowerShell'|
  'BashOutput'|'KillShell')` deny, `canUseTool('Edit')` allow; `full` → `'bypassPermissions'`; both →
  `tools: { type: 'preset', preset: 'claude_code' }`, `systemPrompt: { type: 'preset', preset: 'claude_code',
  append }`, `hooks.PreToolUse` present, bridge server under `mcpServers.gg` and its tools in `allowedTools`;
  `settingSources` `['user']` untrusted, `['user', 'project', 'local']` trusted; no `env` key with an API key; `model`
  only when given. `trustedByClaudeCode` with keys `C:/lab/app` vs dir `c:\lab\app\` → true; untrusted → false.
- [ ] **Step 2:** run → fails.
- [ ] **Step 3:** implement next to `sdkOptions`; the loop and events stay shared.
- [ ] **Step 4:** run it and `node test/claudecode.test.mjs` → pass.
- [ ] **Step 5:** commit `✨ [feat] claude code: runs with its own tools and your setup`.

### Task 4: Finding the tools

**Files:** Create `showcase/tauri/sidecar/codetools.mjs`; Test: `test/codetools.test.mjs`.

**Interfaces:** Produces `findClaudeCode({ which, run }) → Promise<{ executable, loggedIn, version } | null>`,
`parseAuthStatus(text) → { loggedIn: boolean }`, `findAntigravity({ which, env }) → { exe, cli } | null` (the IDE exe
and its `resources/app/out/cli.js`, read from `bin/antigravity-ide.cmd`, so it runs with `ELECTRON_RUN_AS_NODE=1` and
an argv array, no shell). `run` / `which` are injectable for tests.

- [ ] **Step 1: failing tests:** auth JSON with `"loggedIn": true` / false / garbage; PATH hit, fallback
  `~/.local/bin/claude.exe`, none → null; Antigravity found from the default install folder (fake fs), missing → null.
- [ ] **Step 2:** run → fails.
- [ ] **Step 3:** implement; `claude auth status` with a 15 s timeout; nothing of its output logged but `loggedIn`.
- [ ] **Step 4:** run → passes.
- [ ] **Step 5:** commit `✨ [feat] code tools: find Claude Code and Antigravity`.

### Task 5: The `claude_code` agent type and its start yes

**Files:** Modify `agents.mjs` (type, gate, limits, `use_claude_code` tool, `send_agent` and `answer_agent`),
`agentrun.mjs` (route `claude-own`), `jobs.mjs` (refuse the type), `sidekick.mjs` (config wiring), `test/fakeagent.mjs`
(log its options when `FAKE_OPTS_LOG` is set); Test: `test/claudecodeagent.test.mjs`.

**Interfaces:** Consumes Tasks 1 to 4. `AGENT_TYPES` gains `'claude_code'`; `send_agent`'s type enum and
`schedule_job` / `addJob` exclude it. `createAgents` config gains `claudeCode: () => Promise<{ executable } | null>`
and `userYes: () => boolean`. `start({ type: 'claude_code', title, brief, folder?, access = 'edit', model?, continue? })`
→ the agent, state `'waiting'`, `ask: { id: 'start', start: true, question }`, nothing spawned. `answer(id, allow,
{ via = 'row' } = {})`: for a start ask, `allow` spawns (route `'claude-own'`, `agent.project`, `agent.access`),
`!allow` → state `'stopped'`, reason `'Not started: you said no'`; `via: 'chat'` needs `config.userYes()` and only
one start ask waiting. Tool `use_claude_code { title, brief, folder?, access?, model?, continue? }`, offered only when
Claude Code is found.

- [ ] **Step 1: failing tests** (temp HOME, `JARVIS_FAKE_AGENT=test/fakeagent.mjs`, `skipAllow: () => true`):
  start → waiting, no child, question includes the brief's start, the real folder, "Edit files" or "Full access
  (commands aren't limited to the folder)", and "Claude Code's default model" or the named model; row yes → child
  spawned, fake logs `route: 'claude-own'`, `access`, `cwd` = folder; row no → stopped, no child; chat yes without
  `userYes` → error, still waiting; chat yes with `userYes` and one waiting → spawned; two waiting + chat yes →
  error; locked folder or a brief naming one → throws before waiting; `claudeCode()` null at start → throws "Claude
  Code isn't installed or signed in"; null at the yes → error, nothing spawned; a start-waiting run loaded after a
  restart → stopped "Jarvis closed"; limits: no turn cap, stall 15 min, work 2 h, waiting holds no slot;
  `schedule_job` / `addJob` with `claude_code` → refused.
- [ ] **Step 2:** run `node test/claudecodeagent.test.mjs` → fails.
- [ ] **Step 3:** implement. Split `start` into prepare (checks, record, question) and `launch(a)` (the existing
  spawn part, cap check at launch). Per-type limits through one `limitsOf(a)`. Runner: route `claude-own` →
  `new ClaudeCodeAgent({ ...common, executable, cwd: a.project ?? a.dir, own: { access, trusted, guard } })`,
  `common.system` from `agentSystem('claude_code')` (a short note: the brief, report with `finish`), no `maxTurns`;
  the result's `total_cost_usd` goes to `agent_end` as `costUsd` and into the report. Sidekick: `claudeCode` from
  `findClaudeCode` (cached, refreshed before each start), `userYes: () => busy && !!turnWords && isYes(turnWords)`.
  `use_claude_code` description: only when the user names Claude Code; full access only when commands are needed.
- [ ] **Step 4:** run it, `agents`, `agentrun`, `jobs`, `screenjobs`, `toolschema`, `prompt` tests → pass.
- [ ] **Step 5:** commit `✨ [feat] agents: hand a task to Claude Code, after your yes for each run`.

### Task 6: Antigravity hand-off and the management tool

**Files:** Modify `codetools.mjs`, `sidekick.mjs` (add the tools for the chat and Live); Test: `test/codetools.test.mjs`.

**Interfaces:** Produces `manageArgv(tool: 'claude' | 'antigravity', action: string, { name?, json? }) →
{ argv: string[], change: boolean } | { error }` and `createCodeTools({ ask, skipAllow, findClaude, findAntigravity,
checkFolder, spawnDetached, runCapture, userName }) → tools[]` with `use_antigravity { folder, prompt, mode? =
'agent' }` and `coding_tool { tool, action, name?, json? }`.

- [ ] **Step 1: failing tests:** reads (`mcp_list`, `mcp_get`, `plugin_list`, `doctor`, `version`;
  `list_extensions`, `version`) run with no ask; changes (`mcp_add` → `mcp add-json <name> <json>`, `mcp_remove`,
  `plugin_install|uninstall|enable|disable`, `update`; `install_extension`, `uninstall_extension`, `add_mcp`) ask
  every time, also with `skipAllow` true, the question showing the exact command, and a no runs nothing; every
  excluded subcommand and any unknown action → error; names outside `^[\w@./:-]{1,200}$` → error; JSON is parsed and
  re-serialized; `use_antigravity` asks (also with `skipAllow`), then `spawnDetached(exe, [cli, 'chat', '-m', mode,
  '-n', prompt], { cwd: folder, env: ELECTRON_RUN_AS_NODE })` with the prompt `a & calc | "x" %PATH%` as one argv
  item; a refused folder → error before asking; Antigravity missing → its tools are absent.
- [ ] **Step 2:** run → fails.
- [ ] **Step 3:** implement; output captured and cut to 8,000 characters; no shell anywhere.
- [ ] **Step 4:** run it and `toolschema` (every new schema converts, also for Live) → pass.
- [ ] **Step 5:** commit `✨ [feat] code tools: Antigravity hand-off and MCP, plugin and extension management`.

### Task 7: Ship

- [ ] **Step 1:** CHANGELOG entry (what, why, the yes rule, the guard, what's excluded); the About text if it lists
  agent types or connections.
- [ ] **Step 2:** full suite with a throwaway HOME (scratchpad `runall.mjs`): all pass except the known
  `brainsetup-sidecar` (your real OneDrive Desktop).
- [ ] **Step 3:** commit, fast-forward main, rebuild and restart with `start-jarvis.ps1 -Build`; start log shows
  Claude Code found and signed in.
- [ ] **Step 4:** a real run, only with the user's yes in this session: a `claude_code` run with Edit files in a
  scratch folder that writes a note, and a probe that asks it to write `~/Jarvis/Data/probe.txt` with Full access →
  refused by the guard (if the file appears, delete it and stop: the guard failed). Read the log and the result.
