# AgentOps run brief template

## Mission
<one paragraph: exact outcome requested>

## Project
- repo/path: `<absolute path>`
- branch/worktree: `<branch or worktree>`

## Required implementation
1. <precise change>
2. <precise change>

## Forbidden actions
- Do not push, deploy, restart live services, or touch remote machines.
- Do not edit secrets, credentials, or unrelated projects.
- Do not merge branches.

## Canonical tool paths
Do not re-derive tool paths and do not change the machine PATH. Source: PATH-STANDARDIZATION.md (2026-12-01); the
same list is data in `canon.json` beside the AgentOps controller, and the runner puts these directories in front of
PATH for every agent it starts.

Do not use WSL bash at `C:\Windows\System32\bash.exe` for build lanes. The canonical external bash is Git Bash.

- git: `C:\Program Files\Git\cmd\git.exe`
- bash: `C:\Program Files\Git\bin\bash.exe`
- node: `C:\Users\ochak\AppData\Local\Author Software\nvm\.nodejs\node.exe`
- npm: `C:\Users\ochak\AppData\Local\Author Software\nvm\.nodejs\npm.exe`
- npm.cmd: `C:\Users\ochak\.local\bin\npm.cmd`
- npx: `C:\Users\ochak\AppData\Local\Author Software\nvm\.nodejs\npx.exe`
- npx.cmd: `C:\Users\ochak\.local\bin\npx.cmd`
- cargo: `C:\Users\ochak\.cargo\bin\cargo.exe`
- rustc: `C:\Users\ochak\.cargo\bin\rustc.exe`
- python: `C:\Python312\python.exe`
- pythonw: `C:\Python312\pythonw.exe`
- py launcher: `C:\Windows\py.exe`
- java: `C:\Program Files\Eclipse Adoptium\jdk-25.0.5.10002-hotspot\bin\java.exe`

Use the versionless nvm shim directory, never a versioned install folder:
`C:\Users\ochak\AppData\Local\Author Software\nvm\.nodejs`

If a shell you start yourself must force the tools (PowerShell 5 or 7):

```powershell
$env:Path = 'C:\Program Files\Git\cmd;C:\Program Files\Git\bin;C:\Users\ochak\AppData\Local\Author Software\nvm;C:\Users\ochak\AppData\Local\Author Software\nvm\.nodejs;C:\Users\ochak\.local\bin;C:\Users\ochak\.cargo\bin;C:\Users\ochak\AppData\Roaming\npm;C:\Python312\Scripts;C:\Python312;C:\Program Files\Eclipse Adoptium\jdk-25.0.5.10002-hotspot\bin;' + $env:Path
```

Git Bash:

```sh
export PATH="/c/Program Files/Git/cmd:/c/Program Files/Git/bin:/c/Users/ochak/AppData/Local/Author Software/nvm:/c/Users/ochak/AppData/Local/Author Software/nvm/.nodejs:/c/Users/ochak/.local/bin:/c/Users/ochak/.cargo/bin:/c/Users/ochak/AppData/Roaming/npm:/c/Python312/Scripts:/c/Python312:/c/Program Files/Eclipse Adoptium/jdk-25.0.5.10002-hotspot/bin:$PATH"
```

## Routing canon
Binding for this lane and for every lane it delegates to:
- Gemini runs as `agy` with model `gemini-4-neon-xhigh`, effort `xhigh`.
- Devin lanes run with model `swe-2-1-max`.
- Claude runs through a signed-in CLI or desktop session only.
- The metered Anthropic API is forbidden everywhere. A lane that shows `anthropic` / `api` is a misroute: stop and
  report it, do not work around it.

## Registration at birth
A lane exists for the operator only when `<run-dir>\run.json` exists from its first second. Start every agent
through the AgentOps controller (`agentctl.ps1 launch`) or, for a process started by hand, `register-lane.ps1`; both
write `run.json` before the process starts and record how it ended. Never write `run.json` by hand: a byte-order
mark in that file makes the lane invisible.

## Progress notes
Write `PROGRESS-NOTES.md` in your workspace after every completed increment: what is done, what was decided and why,
the exact next step. A lane can end at a hard time limit without warning; a continuation must be able to resume from
the notes alone within minutes.

## Acceptance criteria
- [ ] <observable result>
- [ ] <test command and expected result>
- [ ] git status/diff reviewed

## Completion protocol
When finished, write `<run-dir>\DONE.txt` containing:
- summary
- files changed
- exact test commands run
- exact test output summary
- remaining risks

If blocked, write `<run-dir>\BLOCKED.txt` containing the blocker and the exact evidence.
