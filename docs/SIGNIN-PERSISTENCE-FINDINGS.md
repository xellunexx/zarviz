# Claude sign-in persistence findings

Date: 2026-12-04, machine time UTC+2. This diagnosis used source code, file metadata, key names and 8-character SHA-256 fingerprints only. No credential, token, account value or `.env` value was printed or copied.

## What Jarvis's Claude Code uses

Proven from `showcase/tauri/sidecar/sidekick.mjs` and gg-core 5.108.0:

- Jarvis treats Claude as signed in when `auth.hasClaudeCodeLogin()` is true. That check reads only the non-secret marker `anthropic-claude-code: { via: "claude-code" }` in `C:\Users\ochak\.gg\auth.json`; it does not validate the Claude Code token.
- The token itself is not in `auth.json`. Claude Code keeps it in its config directory.
- Jarvis starts Claude Code with `CLAUDE_CONFIG_DIR=C:\Users\ochak\.gg\claude-code\config`. On this machine the OAuth credential is therefore `C:\Users\ochak\.gg\claude-code\config\.credentials.json` unless Claude Code internally chooses another file; the binary's internals were not inspected.
- Both the installed build's bundled `sidecar\sidekick.mjs` and the dev release build's bundled `target\release\sidecar\sidekick.mjs` contain the same gg-core path logic: `os.homedir() + "\\.gg"` and `claude-code\config`. Under the same Windows user they resolve the same sign-in files. The two bundle files are not identical overall, but this logic is the same in both.
- `claudeCodeEnv()` already strips `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_BASE_URL`, `CLAUDE_CODE_OAUTH_TOKEN`, `CLAUDE_CODE_OAUTH_REFRESH_TOKEN` and related provider overrides before starting the chat's Claude Code child, then sets the config directory itself. A terminal's stray `ANTHROPIC_*` or `CLAUDE_CODE_OAUTH_TOKEN` is therefore not the credential source for Jarvis's Claude chat child.
- The separate Claude-Code-agent path in `claudecode.mjs` has its own environment filter. It strips `ANTHROPIC_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `CLAUDE_CODE_OAUTH_TOKEN` and `CLAUDE_CONFIG_DIR`, but currently not `ANTHROPIC_BASE_URL` or `CLAUDE_CODE_OAUTH_REFRESH_TOKEN`.

## Metadata measured on this machine

- `C:\Users\ochak\Jarvis\.env` exists, size 675, modified 2026-11-30 00:49:22 local. It has no `ANTHROPIC_API_KEY`, `OPENAI_API_KEY` or other provider key name that `envkeys.mjs` can apply. Its one valued key name is unrelated to Jarvis's model providers.
- `C:\Users\ochak\.gg\auth.json` exists, size 4417, modified 2026-12-04 15:33:18 local. Top-level key names: `anthropic-claude-code`, `gemini-api`, `openai`, `openai-chatgpt`. There is no `anthropic` API-key entry.
- `anthropic-claude-code` contains only the marker shape described above; its `via` value fingerprint is `28e17439` (the value itself is not secret and is `claude-code` in the source, but no file value was printed during measurement).
- `C:\Users\ochak\.gg\claude-code\config\.credentials.json` exists, size 559, modified 2026-12-04 15:33:13 local. It contains `claudeAiOauth` with `accessToken`, `refreshToken`, expiry and plan fields. Fingerprints: access token `fcc2ce49`, refresh token `8ab00d93`, subscription type `9baf3a40`. Its access-token expiry reads 2026-12-04 23:33:13 local; its refresh-token expiry reads 2027-01-02 07:34:34 local.
- `C:\Users\ochak\.claude\.credentials.json` (the operator's own Claude CLI store) also exists. It holds a different OAuth access/refresh token pair (`d31f4ea2` / `23c56d02`) for the same measured account and organization fingerprints (`accountUuid` `7bc1b16d`, organization `f8ac9874`, email hash `f512dea5`) as Jarvis's current `.claude.json` profile. The subscription-type fingerprint is also the same (`9baf3a40`).
- Jarvis's current Claude Code profile and the operator's own Claude profile therefore now name the same account. They are still separate credential stores with separate tokens.
- `auth.json` and `.credentials.json` were both rewritten within seconds of the manual repair described in the incident report (15:33 local). That proves a fresh Claude Code sign-in or re-sign-in was written then; it does not prove what the overwritten credential was before 15:33.

## Why there were no `env_keys` log lines

Proven from `envkeys.mjs` and the measured `.env` key names:

- `envKeys()` runs before every sign-in check, but logs only when a key was applied, an unknown `*_API_KEY` name was seen, or the template file was created.
- The `.env` file has no provider key to apply. Its unrelated token name does not end in `_API_KEY`, so it is not even reported as an unknown provider key.
- Therefore the absence of `env_keys` across nine starts is expected. It does not mean `.env` was lost across the reboot; the file itself persisted since 30 November. It means the file does not currently contain a model-provider key.

## What can change or remove the effective Claude sign-in

Proven from code:

- A manual Jarvis sign-out calls `signOutOfClaudeCode(auth)`: it clears the `anthropic-claude-code` marker in the shared `auth.json` and runs Claude Code's logout in the shared `.gg` Claude config.
- GG Coder uses the same gg-core paths. The repository itself documents `auth.json` as shared with GG Coder, and `envkeys.mjs` notes that GG Coder can delete a key a provider rejects. A GG Coder sign-in, sign-out, refresh or repair can therefore change the same marker and the same `.gg` Claude config Jarvis uses.
- Claude Code can refresh or rewrite `.credentials.json` in its config directory. Token expiry does not by itself delete the sign-in while a valid refresh token remains, but the exact refresh-failure behavior is inside the Claude Code binary and was not proven.
- The installed and dev Jarvis builds do not use separate per-build credential locations today; both point at the same `.gg` location. One cannot usefully isolate a bad sign-in from the other.
- A reboot is not a deletion mechanism in any Jarvis code path inspected. Nothing in Jarvis deletes `.env`, `auth.json` or `.credentials.json` merely because the process starts.

Inferred, not proven:

- If the operator or another tool signed Jarvis/GG Coder's shared Claude Code store into a different account before the reboot, both Jarvis builds would inherit that account after the reboot because they share that store.
- If GG Coder or Claude Code refreshed, revoked or replaced the shared credential while Jarvis was off, Jarvis would likewise inherit the result silently because `hasClaudeCodeLogin()` checks only the marker.
- The operator's report of "different credentials" is plausible for the pre-15:33 state, but the overwritten credential is gone and no credential backup from before the repair was found. It cannot be proven.

## Why a restart came up refused and a manual sign-out/re-pick fixed it

Proven:

- The current credential files were rewritten at 15:33:13–15:33:18 local, immediately before Claude began answering again at 15:33:36.
- The refusal text before that was a weekly-limit refusal, not a missing-file error. Jarvis's sign-in check would not have caught a wrong or refused Claude Code credential in advance, because it checks only the marker.
- The automatic post-sign-out pick then chose `openai:gpt-6.1-terra`, which the ChatGPT plan could not run. That is a separate model-selection defect, not proof that Claude's credential itself was missing.

Not proven:

- Whether the pre-15:33 Claude credential belonged to another account, was expired or revoked, was rate-limited on the same account, or was otherwise rejected by the provider.
- Whether the reboot itself caused any credential change. No code or metadata found shows reboot deletion; the measured files are ordinary persistent files.

## Cause-level implications for the fix

- `.env` cannot preserve the Claude subscription sign-in as it exists today. It can preserve only API keys; Claude Code OAuth is a separate credential in Claude Code's config.
- A durable fix needs a Jarvis-owned persistent Claude Code config location shared identically by installed and dev builds, plus a non-secret fingerprint/pin of the sign-in Jarvis intends. The shared `.gg` marker may remain for gg-core compatibility, but cannot be the source of truth.
- The first run of such a fix will need one explicit Claude sign-in in Jarvis unless credentials are migrated. Since copying real credentials is outside this lane's authority, the operator's single step should be: open Jarvis's Model page and sign in to Claude once with the intended account.
