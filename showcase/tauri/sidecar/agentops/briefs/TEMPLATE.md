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
