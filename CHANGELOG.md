# Changelog

## Unreleased

### Added
- **Devin as a subagent engine** (`showcase/tauri/sidecar/devin.mjs`). A crew slot on the Subagents page can now be
  set to "Devin (local)", next to Codex. The agent runs on the local Devin CLI (`devin acp`, the Agent Client
  Protocol over stdio) with its own sign-in (`devin auth login`). Jarvis's tools reach it as an MCP server given at
  `session/new` (the same tool bridge and socket relay as the Codex route), so every file, command and URL still goes
  through `safety.mjs` and the Allow prompts. One Devin process and session last for an agent's whole run, so later
  turns keep the conversation.
  - Devin's own tools are kept off the machine twice over:
    - It runs on a Jarvis-owned config (`%TEMP%\jarvis-devin-config.json`, rewritten before every start). The config
      denies `Exec`, `Edit`, `Write`, `Fetch`, `WriteToProcess`, `Computer`, `BrowserTab` and `Chrome`, has no permission
      bypass and no hooks, and imports nothing from Claude, Windsurf, Cursor or Codex. The user's own Devin config is
      never read or changed.
    - Permission requests that still come in are allowed only for Jarvis's own MCP tools (`mcp__jarvis__*`), once
      at a time, and rejected otherwise. Nothing is ever "allow always".
  - Devin is checked at startup and when the panel opens (installed, signed in, models from `devin models`). It is
    offered only when it can run, with a disabled option saying why otherwise.
  - On Windows the real `devin.exe` behind the `devin.cmd` / sh wrappers on PATH is run directly, with no shell.
  - Measured against devin 3000.15.14:
    - Devin called a Jarvis tool through the bridge, and both of its own `mkdir` attempts were denied, with the work
      folder left empty.
    - Its cached context fell from about 129k to 77k tokens once the Claude/Windsurf/Cursor/Codex imports were off.
  - Still loaded: Devin's own global rules and skills (its `AGENTS.md` and skills folder). They live in Devin's home
    folder alongside the sign-in, which this doesn't move.
- `test/devinrun.test.mjs` with a fake ACP Devin (`test/fakedevin.mjs`). It covers the run end to end, the
  locked-down config, permission answers, two turns on one session, a refused model, stop, the CLI checks and the
  Windows wrapper resolution.

### Changed
- `codex.mjs` exports `RELAY`, `ndjson`, `listenBridge` and `eventQueue` so the Devin route can share them.
- `test/cp13-providers.test.mjs` pins the new `crewRunnable` source, which now has the Devin branch.
