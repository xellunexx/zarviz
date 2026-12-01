# Embedded AgentOps toolkit - changelog

Changes to the files of this folder (controller, runner, library, register-lane, canon, brief template, suites).
What the sidecar does with them is recorded in the repository's own CHANGELOG.md.

## 2026-12-01 - runner lane: truthful run endings, canon as data, launch-form self-test

Everything below was measured on this machine on the day, with a harness that spends no model quota
(`C:\Users\ochak\agentops\briefs\runner-lane\harness\measure.ps1`, outputs in `...\runner-lane\evidence\`), and by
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
