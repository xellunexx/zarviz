# Embedded AgentOps toolkit - changelog

Changes to the files of this folder (controller, runner, library, register-lane, canon, brief template, suites).
What the sidecar does with them is recorded in the repository's own CHANGELOG.md.

## 2026-12-01 - integration: records every reader can read, the hardening under test, registry re-measured

Where the hardening is: the entry below this one describes it, and it is already in commit `c8fc98d` (that commit's
subject calls the folder a "pre-hardening baseline"; it is not: it holds the files as the runner lane left them, and
the state before the hardening is commit `55bcfaa` on branch `claude/agentops-runner-defects-67dfcb`). The legacy
toolkit `~\agentops\` was never hardened: it is the original (one commit, `727999d`), still reads with
`ConvertFrom-Json` and writes with `Set-Content -Encoding UTF8`. A lane started through it still has the old defects.

### What this entry adds

1. **A run record that this toolkit could read and Jarvis could not.** `Read-AgentOpsJson` tolerates a UTF-8
   byte-order mark on run.json; Jarvis reads the file with a plain `JSON.parse`, to which a marked record does not
   exist. So a record written by anything but this library (Windows PowerShell 5.1: `Set-Content -Encoding UTF8`
   writes a mark, `Out-File` and `>` write UTF-16) was a run the controller listed and no card showed. Now such a
   record is rewritten under the run lock as the same text in UTF-8 without a mark
   (`Repair-AgentOpsRunRecordEncoding`, agentops-lib.ps1). It happens in the sweep (`reconcile`, and before every
   `launch`) and for the one run that `status`, `tail` or `stop` is asked about.
2. **A record nobody can read was passed over in silence.** The sweep swallowed the error. Now `reconcile` lists
   such runs under `unreadable` with the reason, says `ok: false` and exits 1; `launch` still starts and carries a
   warning naming the run. The file itself is left as it is.
3. **`status` says what the record says about the route.** It now prints `provider`, `route`, `model`, `effort`,
   `launchForm` and `canonNote`. A controller launch records `launchForm: "policies.json"`, so every started run
   says where its launch form came from (`policies.json`, `seed-policies.json`, or `caller-arguments`).
4. **The hardening had no case in the suites.** Neither suite had one case for `forms`, `reconcile`, `failureKind`,
   the API variables, `launchForm` / `canonNote`, or register-lane; it was measured by a harness outside this
   repository. `tests\Test-AgentOps.ps1` now has 15 cases for it (and `-Only <regex>` to run some):
   the launch-form self-test with the operator's canon pinned (agy `gemini-4-neon-xhigh` `xhigh`, devin
   `swe-2-1-max`, no form on `anthropic/api`); four canon refusals (bare `--print`, another agy model, another devin
   model, claude on the metered API), each by `validate` and by `dry-run`; a failed run's reason; a claude-family
   agent started without the five API variables while an agent outside the family inherits them, and no value in
   run.json; every installed tool of the canon found first in its canonical directory from inside an agent (asked
   of Windows' `where.exe`, started as an agent); `reconcile` for a killed runner, for
   a marked record (UTF-8 mark, UTF-16), and for an unreadable one; `status` on a marked record; register-lane
   with arguments of the caller's own, and attached to a process that exits 3.
   No real agent CLI is started by any of them.
5. **The Node fixture did not run where the suite now lives.** `tests\helpers\echo-agent.js` is CommonJS; embedded,
   it lies under the sidecar's `package.json` (`"type": "module"`) and Node refused it (`require is not defined in
   ES module scope`). Run in place, `e2e-direct-exe-embedded-argument` and `e2e-stdin-transport` failed and two
   FACT cases printed empty measurements. It is `echo-agent.cjs` now, which is CommonJS wherever it lies.
6. **Registry re-measured for the Claude CLI.** The CLI updated itself from 2.1.329 to 2.1.333 during the day.
   `tool-registry.json`, `claude-help.txt` and `seed-policies.json` now say 2.1.333 (416165024 bytes). The help text
   differs in one place (lines 276-277), after every line the registry cites. Only `--version` and `--help` ran.

### Interface changes (all additive)
- `agentctl reconcile` output: `repaired`, `unreadable`; `ok` is false and the exit code 1 when a record is unreadable.
- `agentctl launch` output: `repaired`. `agentctl status` output: `provider`, `route`, `model`, `effort`,
  `launchForm`, `canonNote`. run.json of a controller launch: `launchForm`.

### Measured
- Both suites on this folder's files as committed here, before the commit was made (a copy with `policies.json` =
  `seed-policies.json`, the suite files run from inside the repository): `Test-AgentOps.ps1 -RealLaunch` 81 pass,
  0 fail, 0 skip, 3 facts (was 64 pass, 1 fail with the 65 cases it had); `Test-AgentOps-Adoption.ps1
  -JarvisImporter` 84 pass, 0 fail, 1 skip (was 83 pass, 1 fail, 1 skip; the skip is the dashboard checker, which
  is not shipped). The one failure each had before was the Claude CLI version (item 6).
- `test\clilanes.test.mjs` of the sidecar: 3 of 3 runs pass. `agentctl validate`, `probe` and `forms`: ok, 0 problems.
- The 15 new cases against the committed toolkit (`c8fc98d`): 9 pass, 6 fail. The 9 are the hardening of the
  entry below, which holds. The 6: the two marked-record cases, the unreadable-record case and the status case
  (items 1 and 2), `launchForm` (item 3), and the PATH case (item 5).
- Defects 1, 2 and 4 of the runner brief on this folder (`integration-check.ps1` of the runner-lane harness, local
  test agent): the record existed 947 ms after `launch` was called, `starting`, with the runner's id and start time
  and the runner alive; `createdAt` was the same 33 characters after 5 rewrites; run.json and args.json start with
  `{` and `[` and Node's `JSON.parse` reads both.
- A fact found on the way: two programs on this machine are started through a launcher that puts a directory of
  its own in front of PATH, before the directories the runner put there: a Store-installed pwsh
  (`...\WindowsApps\Microsoft.PowerShell_8wekyb3d8bbwe`) and the node of nvm (`...\nvm\installs\v22.23.3`). The
  canonical directories follow at once, in canon order. So the PATH inside a node-based agent starts with the
  versioned install folder, not with the versionless shim. The runner cannot change what a program does to its
  own PATH; which `node` a bare name then starts there is not measured.

## 2026-12-01 - runner lane: truthful run endings, canon as data, launch-form self-test

Everything below was measured on this machine on the day, with a harness that spends no model quota
(`~\agentops\briefs\runner-lane\harness\measure.ps1`, outputs in `...\runner-lane\evidence\`), and by
three real `agy` lanes started through this folder's controller. Nothing here is "should work".

### The illnesses, and where each one is closed

1. **A run could be recorded as ended while its runner still held the run's things.**
   - The log files: `stdout.log` was still open in the runner when run.json already said `completed`; a reader that
     opened it at that moment was refused (one adoption-suite case failed on it; harness: 2 of 16 runs before, 0 of
     16 after). Now the logs are closed first and the result is recorded second
     (`Close-AgentOpsLogStreams`, agentops-lib.ps1; called in agent-runner.ps1 and register-lane.ps1).
   - The project folder: the runner's working directory kept the folder locked until the runner process was gone.
     The sidecar test `test\clilanes.test.mjs` died in its own cleanup with EPERM in 2 of 3 runs; after: 7 of 7 pass.
     Runner and watcher now leave the project folder at once (`Exit-AgentOpsProjectDirectory`).
2. **A lane could end without a truthful record.**
   - `register-lane.ps1 -AttachPid`: a process that exited with code 3 was recorded `completed`, exitCode null. The
     watcher now holds a handle on the process from the start and records its real exit code (`failed`, exitCode 3).
     When the exit code cannot be read and there is no DONE.txt, the record says `failed` / `exit-code-unknown`,
     never `completed`.
   - A runner that was killed left its run `running` for ever unless someone asked for that run's status. New
     command `agentctl reconcile` records every such run of the state root as `runner-lost`; `agentctl launch` does
     the same sweep before it starts a new run (`Update-RunIfLost`, `Invoke-RunSweep`, agentctl.ps1).
   - Every failure now carries its reason: `failureKind` (`exit-code`, `runner-error`, `runner-lost`,
     `launch-error`, `exit-code-unknown`) and `error` (for an exit code: the code and the agent's last error line).
     The status vocabulary itself is unchanged.
3. **The launch forms existed twice and the canon was code.**
   - `register-lane.ps1` had its own hard-coded copy of the agy / devin / claude argument lists and executable
     paths. They are gone: a manual lane is built from the agent's entry in `seed-policies.json` by the same
     function as every controller launch (`New-AgentOpsLaunchPlan`).
   - New file `canon.json`: the routing canon (families, provider, route, the model and effort the canon fixes,
     required arguments, the prompt form, forbidden routes) and the PATH standard, as data. The hard-coded switch in
     `Get-AgentOpsCanonicalRoute` is replaced by a lookup in it (same results, same refusal text).
   - A policy that breaks the canon is refused before anything starts (`Get-AgentOpsCanonAgentProblems`). Measured:
     the exact form of the rejected run `agy-20261201-041541-lgeam` (bare `--print`, then `--model`) and an `agy`
     entry with another model were both ACCEPTED by dry-run before; both are refused now.
   - New command `agentctl forms`: the self-test that renders every form of `seed-policies.json` (and of the state
     root's `policies.json`) exactly as a launch would and checks it against the canon. Starts nothing.
4. **An agent inherited whatever environment its launcher had.**
   - With `ANTHROPIC_API_KEY` and `ANTHROPIC_BASE_URL` set in the launcher, an agent of the claude family saw both
     (a key there bills the metered API under a `claude-cli` label), and bare `bash` was WSL. Now the variables a
     canon family lists are removed and the canonical tool directories lead PATH (`Set-AgentOpsChildEnvironment`);
     run.json records the names removed and the directories put in front (`environment`), never a value.
     Measured: both variables unset inside the agent, `bash` = `C:\Program Files\Git\bin\bash.exe`; the same inside
     a real agy lane (`where bash`).
5. **Nothing kept the two older defects from coming back.** `agentctl validate` now reports any use, in this
   folder's own scripts, of the JSON reader that turns date-like strings into dates or of a writer that can add a
   byte-order mark (`Get-AgentOpsToolkitHygieneProblems`). It also checks `canon.json`, reports how the canonical
   tools resolve on an agent's PATH (`pathCanon`, `warnings`), and requires the four default sections of the brief
   template.
6. **`briefs\TEMPLATE.md`** carries by default: Canonical tool paths, Routing canon, Registration at birth,
   Progress notes.

### Interface changes (all additive)
- `agentctl launch` output: `reconciled` (ids recorded as lost by the sweep). `status` output: `failureKind`.
  `validate` output: `warnings`, `pathCanon`. New commands: `forms`, `reconcile`.
- run.json: `failureKind`, `environment`; from register-lane also `launchForm`, `canonNote`, `completionEvidence`.
- `canon.json` must ship beside `agentops-lib.ps1`: without it nothing is launched (fail closed).

### Measured
- Real agy lanes through this folder's controller (state root outside the repository): `agy-20261201-225237-j0gks`,
  `agy-20261201-225924-5gwrn`, `agy-20261201-231019-4enlz` (the last on the final code). Each: Node `JSON.parse` of
  the raw run.json bytes ok, first bytes `123,13,10` (no byte-order mark), `running` with runner and agent alive,
  model `gemini-4-neon-xhigh`, then `completed`, exitCode 0 (67 s, 74 s, 65 s).
- Suites on a copy of this folder plus `policies.json` = `seed-policies.json` (the suites expect the policy file
  beside the toolkit): `Test-AgentOps.ps1` 64 pass / 1 fail before and after; `Test-AgentOps-Adoption.ps1`
  (`-JarvisImporter`) 83 pass / 1 fail / 1 skip after. The failures left are not this folder's code: the installed
  Claude CLI is 2.1.333, the registry was measured against 2.1.329.
- `test\clilanes.test.mjs` (sidecar): 7 of 7 runs pass after the change.

### Not measured
- A real `devin` or `claude` lane (their forms are rendered and checked by `agentctl forms`, not started).
- That the Claude CLI really switches to key billing when `ANTHROPIC_API_KEY` is set: the removal of the variable is
  measured, its effect on the CLI is taken from the CLI's documentation.
- A settings-file `apiKeyHelper` of the Claude CLI: it is not an environment variable and is not covered.
- The lane card on screen (the sidecar's side).
