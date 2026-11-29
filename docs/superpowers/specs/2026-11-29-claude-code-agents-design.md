# Claude Code and Antigravity from Jarvis: design

Date: 29 Nov 2026. Status: draft for the user's approval.

## Intent

The user wants Jarvis to hand real work to the coding tools installed on this PC, Claude Code and Antigravity, using
what their command lines offer, and let that work run in the background while they keep talking to Jarvis. Nothing
starts without the user's explicit yes, given once per run (decided 29 Nov: "Once per run"). After that yes, the run
works on its own and Jarvis reports the result.

Why: today Jarvis only uses Claude Code as a *brain* (Sign in with Claude, with Jarvis's own tools). Claude Code's own
tools, skills, plugins, MCP servers and CLAUDE.md, and Antigravity's agent, are out of Jarvis's reach except by
clicking around on screen.

## What's on this PC (measured 29 Nov)

- Claude Code 2.1.329 at `~/.local/bin/claude.exe`, signed in with an API key (`authMethod: api_key`, first party).
  Its config is `~/.claude` (skills, plugins, MCP servers, settings, CLAUDE.md). Headless: `claude -p`
  (`--output-format stream-json`, `--permission-mode`, `--model`, `--add-dir`, `--resume`). Own background sessions:
  `claude --bg`, `agents`, `logs`, `stop`, `attach`, `rm`. Management: `mcp`, `plugin`, `doctor`, `update`. Risky or
  billed: `purge`, `auth`, `setup-token`, `ultrareview`, `install`, `gateway`, `import`, `respawn`.
- Antigravity IDE 1.107.0 at `%LOCALAPPDATA%/Programs/Antigravity IDE`, CLI `bin/antigravity-ide.cmd` (a VS Code
  fork). It has no headless mode: `antigravity-ide chat [-m ask|edit|agent] [-a file] [-n|-r] <prompt>` opens an agent
  chat in the IDE window for the current working directory, and the IDE asks its own approvals there. Also
  `--list-extensions`, `--install-extension`, `--uninstall-extension`, `--add-mcp <json>`, `--version`; and
  `tunnel` / `serve-web`, which open this PC to remote access.
- Jarvis already bundles `@anthropic-ai/claude-agent-sdk` and drives it in `claudecode.mjs` (`ClaudeCodeAgent`,
  `sdkOptions`): today with `tools: []`, `settingSources: []`, `strictMcpConfig`, only Jarvis's tools through an
  in-process MCP bridge, and `canUseTool` denying everything else.
- Background agents: `agents.mjs` (`createAgents`, `start`, `send_agent`, rows in the corner, news, stop, history,
  the "waiting for a yes" state answered on the row or with `answer_agent`) and `agentrun.mjs` (one child process per
  run, routes `api`, `claude-code`, `codex`, `devin`).

## Goals

1. A new background agent type, `claude_code`: Claude Code itself does the task, with its own tools and the user's
   own Claude Code setup (skills, plugins, MCP servers, CLAUDE.md, settings), in a folder.
2. Every `claude_code` run waits for the user's explicit yes before anything runs, even with "Skip Allow prompts" on.
   The question shows the task, the folder, the access level and the model.
3. Two access levels, named in the question:
   - **Edit files**: Claude Code may read and edit files; shell commands are refused (`permissionMode: 'acceptEdits'`,
     Bash not allowed).
   - **Full access**: edits and any command (`permissionMode: 'bypassPermissions'`). The question says plainly that
     commands are not limited to the folder.
   Jarvis picks the level from the request (commands needed → full); the user can say no and ask for the other.
4. While it runs: its row shows what it is doing (the tool it is on, from the SDK's events), it can be stopped, and
   when it ends its result comes back as agent news like any other agent (outcome, report, files).
5. Antigravity hand-off: a tool that, after the user's yes, opens an agent chat in Antigravity on a folder with a
   prompt (`antigravity-ide chat -m agent -n <prompt>`, cwd = the folder). Jarvis says it is running in Antigravity's
   window; results stay there.
6. Management of both tools through one tool with a fixed list of subcommands:
   - Read-only, no question: `claude mcp list|get`, `claude plugin list`, `claude agents` (list),
     `claude doctor`, `claude --version`; `antigravity-ide --list-extensions`, `--version`.
   - Changes, asked every time (even with Skip Allow prompts on): `claude mcp add|remove`,
     `claude plugin install|uninstall|enable|disable`, `claude update`; `antigravity-ide --install-extension`,
     `--uninstall-extension`, `--add-mcp`.

## Non-goals (this version)

- Scheduled `claude_code` jobs (a yes per run needs someone there; `schedule_job` refuses the type for now).
- Claude Code's own `--bg` sessions, cloud sessions, `attach`, `--remote-control`.
- Antigravity results coming back to Jarvis (it has no headless mode).
- Cursor, VS Code, Codex, Devin changes (Devin and Codex routes stay as they are).

## Anti-goals (a failure even if it works)

- Anything running in Claude Code or Antigravity without the user's yes for that run, including when Skip Allow
  prompts is on, in a Live call, or from an agent's or a job's own initiative.
- A route around Jarvis's self-protection: Jarvis must not be able to get its own program or settings changed this
  way. A `claude_code` run is refused when its folder is inside a locked folder (`lockedDirs`: Jarvis's checkout or
  install folder, `~/Jarvis/Data`, the second brain's raw folders), and when the brief names one
  (`namedReadOnly`, as for commands).
- Secrets passing through: Jarvis passes no API keys or tokens to Claude Code (it uses its own sign-in); logs record
  key names and run ids only.
- The excluded commands (`purge`, `auth`, `setup-token`, `ultrareview`, `install`, `gateway`, `import`, `respawn`,
  `tunnel`, `serve-web`) reachable through the management tool.

## Approaches considered

1. **Claude Code as a new agent type, through the SDK Jarvis already ships (picked by the user).** Structured events,
   clean result, stop, rows and news come from the existing agent machinery. Inside a run only Claude Code's own
   permission rules apply, which is what "once per run" means.
2. Claude Code's own background sessions (`claude --bg` + `agents`/`logs`/`stop`). Sessions outlive Jarvis and can be
   attached, but Jarvis sees only terminal output, has no clean end or result, and a session that hits a permission
   prompt waits for someone to attach.
3. One generic "run this command line" tool. Covers every subcommand with the least code, but the user judges raw
   command lines, Jarvis guesses flags, and there is no progress or result.

## Decided

- Approach 1; yes once per run; Antigravity as an opened chat; the management list above with the exclusions.
- The yes reuses the agents' existing "waiting for a yes" state: the run is created as waiting, with its question on
  its row (answered there, or by telling Jarvis), and nothing is spawned until the answer is yes. A no ends it as
  stopped ("not started"). Unanswered, it stays waiting like other asks.
- Claude Code binary: the user's own `claude` on PATH (`~/.local/bin/claude.exe`) when present, else the one Jarvis
  resolves today (`resolveClaudeCodeBinary`). Its own sign-in is used; Jarvis's Anthropic key is not passed.

## Decided by the user after the builder check

- **Jarvis uses Claude Code only when the user names it** ("have Claude Code fix…", "use Claude Code for…"), and
  Antigravity only when they name Antigravity. Otherwise the usual agents do the work, and nothing asks. The tool
  descriptions say so, for the chat and for Live.

## Settled after the builder check (the designer's calls; the user can overrule any of them)

1. **Jarvis's hard blocks still apply inside a run, at both levels.** An SDK `PreToolUse` hook runs `safety.mjs` on
   every tool call: file reads of secrets (`checkRead` blocks), file writes into locked folders (`checkWrite` with
   `lockedDirs`), and shell or PowerShell commands that `classifyCommand` *blocks* (not ones it would only ask about),
   including the excluded `claude` / `antigravity-ide` subcommands and code that names a locked folder. Hooks run in
   every permission mode, so Full access means "anything Claude Code allows, minus Jarvis's blocks". A command
   guard only matches text, so the question still says commands aren't confined to the folder. The builder confirms
   the hook fires under `bypassPermissions` with a test.
2. **Folders outside the home folder are allowed** (the user's projects are in `C:\lab`). A folder is refused when it
   is or is inside a locked folder, a system folder (the `NO_WRITE` / `SYSTEM_ROOTS` roots: `C:\Windows`,
   `Program Files`, `ProgramData`, and so on), a secrets folder, or is a drive root or the home folder itself. The same
   rule applies to Antigravity's folder. This is its own check, not `checkWrite` (which allows home only).
3. **Edit files:** `permissionMode: 'acceptEdits'` and a `canUseTool` that denies the shell tools (Bash, PowerShell
   and their output/kill tools) and allows the rest (reading, edits, web, search, subagents, MCP tools). **Settings
   loaded:** `user` always; `project` and `local` only when Claude Code already trusts that folder (its entry in
   `~/.claude.json` has the trust dialog accepted), so a cloned repo's hooks never run unasked. The user's own hooks,
   plugins and MCP servers load: that is their setup, which is goal 1.
4. **What counts as the yes:** the Start button on the run's row, or `answer_agent` only when the user's own words
   in that turn (typed or said in a Live call) are a plain yes (`isYes`), and only for the run it names. System turns
   (agent news, jobs, reminders) never approve one. With two runs waiting, a bare "yes" approves neither, and Jarvis
   asks which.
5. **Limits for `claude_code` runs:** up to 2 hours of work, no turn cap of Jarvis's own (Claude Code's), a stall
   timeout of 15 minutes (a tool call only reports when it ends), and a run waiting for its yes holds no slot of the 3.
   No spending cap: the run's cost (the SDK result's total cost) goes in its report and the log.
6. **Model:** Claude Code's own default (from the user's Claude Code settings) unless the user names one; the question
   says which ("Claude Code's default model" or the name). Effort: Claude Code's default.
7. **Who gets it:** only users with their own Claude Code installed and signed in (`claude` on PATH or the standard
   install path, `claude auth status` logged in, checked at launch and before each run). No fallback to Jarvis's
   pinned binary, which runs on a separate config and sign-in. Without it, the type isn't offered and asking for it
   says why. Antigravity's tools appear only when its CLI is found.

## Left to the builder

- Where the yes is checked: `agents.start` is the one gate (so `send_agent`, `continue`, Live hand-offs and any future
  caller all pass through it); how the waiting state is entered before the child process starts.
- The SDK options for an own-tools run, in `claudecode.mjs` next to `sdkOptions` (a separate function, so the brain
  route is unchanged): the `claude_code` tool preset, `settingSources: ['user', 'project', 'local']`, the permission
  mode per access level, `cwd`, `systemPrompt` as the `claude_code` preset with an appended note about reporting, and
  Jarvis's `plan` and `finish` tools through the existing MCP bridge so the result lands the usual way (with the final
  text as the report when `finish` is never called).
- Mapping SDK events to the row (`tool`, `plan`, usage) and to `.agent.json` / `history.md`.
- Folder: a folder the user named (`folder`), else the agent's own `~/Jarvis/Agents/<name>` folder; checked with
  `safety.checkWrite` and the locked-folder rules before the question is asked.
- Names and descriptions of the new tools, so the chat and Live pick them correctly; the Antigravity CLI path lookup
  (PATH, then the default install folder); the management tool's argument shape.
- Tests: the yes gate (no spawn before yes, with Skip Allow prompts on; a no spawns nothing), the locked-folder and
  named-folder refusals, the permission mode per level, the management allow-list and exclusions, the Antigravity
  command line, and a fake Claude Code run through the agent machinery (as `JARVIS_FAKE_AGENT` does).
- CHANGELOG entry; About text if it lists agent types.
