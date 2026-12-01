# Orchestration ledger, slice 1: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or
> superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Ask Jarvis for a project's status and get measured git facts with their age, surviving a kill.

**Architecture:** An append-only journal of events under `~/Jarvis/Data/ledger/` is the only source of truth; the
current state is folded from it and a validated snapshot is a disposable cache. A read-only git probe observes each
registered project; a small registry reconciles at launch and every 15 minutes and renders the status view.

**Tech stack:** Node ESM, `node:fs`, `node:child_process` (`execFile`, no shell), zod for tool parameters, the
repo's `node:assert` test files run by `test/run.mjs`.

**Spec:** `docs/superpowers/specs/2026-12-01-orchestration-ledger-design.md` (approved 2026-12-01; this plan builds
its section 14 only).

## Global constraints

- Base: `main` @ `6978012`. `tools.mjs` is not edited (an unmerged branch changes it heavily).
- One event per line, at most 8192 bytes, newline-terminated; file order is the order of record.
- Evidence classes: `measured`, `inferred`, `operator`, `unverified`. `stale` is computed, never written.
- Git time-to-live 15 minutes; reconcile at launch and every 15 minutes; 5 s per git command, 30 s per cycle.
- Probes read only: fixed argument lists, no shell, no `-c`, no fetch, no network; `GIT_OPTIONAL_LOCKS=0` and
  `core.fsmonitor=false` through the environment (no index write, no hook, no daemon left running).
- Dirty state is stored as counts, never file names. Remote URLs lose their credentials before they are stored.
- A project is registered only by a trusted press (`ask` with `trustedOnly`), never by the model or Skip Allow.
- A ledger failure never blocks a request: every call from `sidekick.mjs` is wrapped.
- `ledger: false` in settings makes the timer and both tools no-ops.
- Files private (0600 / 0700), under `DATA_DIR`, never synced.
- No commit, release build or restart without the operator's say. CHANGELOG in this session.

## Review focus

Inputs the spec implies and a person will meet first; each has its test in the owning task.

1. A repository with no commit yet (`# branch.oid (initial)`): status shows "no commit yet", nothing throws. (Task 2)
2. A registered folder that was deleted or moved: last values kept and shown stale, the error named. (Task 3)
3. The same repository given under another spelling (case, backslashes, trailing slash, a worktree of it): one
   project, not two. (Task 3)
4. A folder name with non-ASCII letters (Cyrillic): probed and matched like any other. (Task 2)
5. A torn last line followed by a new append: the new event is on its own line and is read. (Task 1)

---

### Task 1: the journal, the fold and the snapshot

**Files:** Create `showcase/tauri/sidecar/ledger.mjs`. Tests: `test/ledger-schema.test.mjs`,
`test/ledger-concurrent.test.mjs`, `test/ledger-recovery.test.mjs`, `test/ledger-stale-write.test.mjs`.

**Interfaces — produces:**

- `LEDGER_VERSION = 1`, `MAX_LINE_BYTES = 8192`, `CLASSES`, `ACTORS`,
  `TYPES = ['project.declared','project.updated','project.archived','project.observed','project.probe_failed']`,
  `TTL_MS = { git: 15 * 60_000 }`.
- `newId(now) → string` (sortable, unique without coordination), `newProjectId() → 'p_' + 8 chars [0-9a-z]`.
- `validateEvent(e) → { ok: true, event } | { ok: false, error }` (strict: unknown keys refused).
- `emptyState()`, `applyEvent(state, event) → state` (pure fold step), `freshness(obs, now) → { ageMs, stale }`.
- `createLedger({ dir, now, log, scrub }) → { append(e) → event, refresh() → n, state(), projects(), health(),
  saveSnapshot() → Promise<boolean>, dir }`. Loading is lazy (first use), so constructing it never logs.
- Event: `{ v, id, at, actor: { kind, id }, type, project, ev: { class, source, at, ref? }, data }`.
- State: `{ projects: { [id]: { id, name, aliases, roots: [{ path, role }], commonDir, remotes, goals, declaredAt,
  declared: { class, source }, archived, observed: { [source]: { at, class, data, eventId } },
  probeError: { [source]: { at, error } } } }, counts: { events, unknown, late, rejected }, rejected: [...] }`.
- Fold rules: `project.observed` replaces the held observation for its source only when `ev.at` is not older
  (older → `counts.late`); `data: { same: true }` moves `at` and keeps the data; a successful observation clears
  `probeError`. `project.updated` of `name`, `aliases`, `goals` is applied only with class `operator` (else
  rejected, with the reason). A second `project.declared` for an id is rejected.
- Reading: empty lines ignored; a line that is not a JSON object or fails validation is a bad line (counted with its
  file and byte offset, never applied); an unknown `type` or a higher `v` is kept and counted as unknown. Only
  complete lines are consumed. Before an append, a file not ending in a newline gets one first.
- Snapshot `snapshot.json`: `{ v, at, files: [{ name, bytes, sha256 }], state, bad }`, written under `ledger.lock`
  (exclusive create holding `{ pid, at }`; taken over when that pid is gone or the lock is older than 30 s, which a
  write that takes milliseconds cannot be) with unique temp + fsync + rename, rename retried on EPERM/EBUSY/EACCES.
  On load each listed file's first `bytes` must hash to `sha256`, else the snapshot is ignored and everything is
  refolded. A file shorter than its folded offset also forces a refold.

- [ ] Write `ledger-schema.test.mjs`: valid events of each type pass; refused with a reason: unknown type, class
      not in `CLASSES`, unknown key, missing `ev.source`, a line over 8192 bytes, a goal over 300 characters, a
      relative root, a non-operator `project.updated` of `name` (rejected by the fold, counted). An unknown type
      *read* from the file is kept and counted, and the events after it still apply.
- [ ] Run it: fails (module missing). Implement validation and the fold. Run: passes.
- [ ] Write `ledger-concurrent.test.mjs`: 8 forked writers × 150 appends each, every fifth line padded to just
      under the cap; afterwards 1,200 events in the state, 0 bad lines, every `(writer, n)` present once.
- [ ] Write `ledger-recovery.test.mjs`: the last line cut at every byte, then a normal append → the cut line is one
      bad line, the new event is read (review focus 5); garbage in the middle skipped and counted; corrupt
      snapshot ignored; a snapshot whose state was edited by hand ignored (it carries a checksum of itself); a
      journal line edited by hand, same length, after the snapshot → its hash differs → refold, asserted;
      a child process that saves a snapshot, appends and is killed with SIGKILL → the parent reads the appended
      event; a stale lock from a dead pid is taken over; a truncated journal forces a refold.
- [ ] Write `ledger-stale-write.test.mjs`: an observation with an older `ev.at` appended after a newer one changes
      nothing and is counted late; `same: true` moves the time only; a snapshot older than the journal catches up.
- [ ] Implement the journal, `refresh`, the snapshot and the lock. Run the four files: pass.

### Task 2: the read-only git probe

**Files:** Create `showcase/tauri/sidecar/gitprobe.mjs`. Test: `test/gitprobe.test.mjs`. Modify
`showcase/tauri/sidecar/safety.mjs` (`READ_ONLY_SUB.git`: `worktree list` only looks; new `checkLedgerRoot`) and
`test/safety.test.mjs`.

**Interfaces — produces:**

- `GIT_ENV`, `PROBE_COMMANDS = { where: ['rev-parse','--path-format=absolute','--show-toplevel','--git-common-dir'],
  worktrees: ['worktree','list','--porcelain'], status: ['status','--porcelain=v2','--branch'], remotes: ['remote','-v'] }`.
- `cleanRemoteUrl(url)`, `parseRemotes(text) → [{ name, url }]`, `parseWorktrees(text) → [{ path, head, branch,
  detached, prunable }]`, `parseStatus(text) → { head, branch, upstream, ahead, behind, modified, untracked, conflicted }`
  (`head: null` before the first commit).
- `createGitProbe({ run, timeoutMs = 5000, maxWorktrees = 8, budgetMs = 20_000, now }) → { look(root) →
  Promise<{ ok: true, at, data: { root, commonDir, remotes, worktrees: [{ path, head, branch, detached, upstream,
  ahead, behind, modified, untracked, conflicted, error? }], more } } | { ok: false, at, error }> }`.
  `run(args, { cwd, timeoutMs }) → Promise<string>` is the seam; the default is `execFile('git', …)`.
- `safety.mjs`: `checkLedgerRoot(p, home, { exists }) → { level, reason, path }`: the folders a coding tool may
  work in, plus Jarvis's own checkout (the ledger only looks).

- [ ] Write `gitprobe.test.mjs`: the parsers on fixed text (detached HEAD, no upstream, no commit yet, prunable
      worktree, credentials in a URL); with real `git` in a temp folder: fresh repo with no commit (focus 1); one
      commit, then 2 modified + 1 untracked + 1 untracked folder → counts equal to `git status --porcelain` line
      counts; a second worktree is listed with its own HEAD and counts; a repo inside a folder named in Cyrillic
      (focus 4); a folder that is not a repository → `ok: false`; a `run` that never answers → `ok: false` with
      "timed out" inside `timeoutMs`; nothing in `.git` is newer after a look (index mtime unchanged).
- [ ] Add to `safety.test.mjs`: `git worktree list` and `git worktree list --porcelain` SAFE; `git worktree add
      ../x`, `git worktree remove x`, `git worktree prune` not SAFE; every `PROBE_COMMANDS` entry SAFE through
      `classifyCommand`; `checkLedgerRoot`: a project folder SAFE, Jarvis's own checkout SAFE, a drive root, the
      home folder, `~/.ssh` and a missing folder BLOCK.
- [ ] Run both: fail. Implement. Run: pass.

### Task 3: the project registry, the reconcile and the status view

**Files:** Create `showcase/tauri/sidecar/projects.mjs`. Test: `test/projects.test.mjs`.

**Interfaces — consumes** Task 1's ledger and Task 2's probe. **Produces:**

- `ACTIVE_EVERY_MS = 15 * 60_000`, `CYCLE_BUDGET_MS = 30_000`.
- `createProjects({ ledger, probe, checkRoot, ask, userName, enabled, now, log }) → { register({ name, root }),
  remove(q), reconcile() → Promise<{ projects, ok, failed, skipped, ms }>, status(q, { refresh }) → Promise<string>,
  liveLine() → string, find(q), tools }`; `statusText(project, { now, health })`.
- Tools: `project_status({ project?, refresh? })` (read-only; re-measures when the newest look is older than 60 s
  unless `refresh: false`) and `project_register({ name, root, remove? })`.
- Identity: git common directory compared case-insensitively on Windows and with either slash; a root that
  resolves to a common directory already on record is that project (a new name becomes an alias after the press).
- Until lanes and items exist, every registered project counts as active (15 minutes).
- `reconcile`: one cycle at a time (a second call joins the running one); stops starting new projects after
  `CYCLE_BUDGET_MS`; writes `project.observed` (`same: true` when nothing changed), or `project.probe_failed` when
  the error is new; saves the snapshot; logs `ledger_reconcile`.

- [ ] Write `projects.test.mjs` with an injected clock, a fake `ask` and real temp repositories: no press, an
      untrusted answer or "Don't" → nothing recorded; a trusted yes → `project.declared` (class `operator`) and a
      first measured observation; the status text shows branch, short HEAD, counts and "measured just now"; the
      same repository under another spelling or from its worktree → the same project (focus 3); a name already
      used by another project → refused; clock + 20 min with the probe failing → values kept, "STALE", the age,
      and the error (done-when 4); folder deleted → the same (focus 2); `reconcile` twice with no change → the
      second event is `same: true`; a blocked root → the safety reason; `enabled() === false` → the tools say the
      ledger is switched off and `reconcile` does nothing; `liveLine()` is one line per project and '' with none.
- [ ] Run: fails. Implement. Run: passes.

### Task 4: wiring, the restart test, the sweep

**Files:** Modify `showcase/tauri/sidecar/sidekick.mjs` (imports; create the ledger, probe and registry next to the
other tool sources near `tools.push(...agents.tools)`; `projectsLine()` in the live state next to `windowsLine()`;
the launch look after 2 s and the 15-minute interval next to `scheduleJobs()`; two cases in the tool-label switch),
`test/toolschema.test.mjs` (the two tools join the checked list). Create `test/ledger-restart-sidecar.test.mjs`.
Modify `CHANGELOG.md`.

- [ ] Write `ledger-restart-sidecar.test.mjs` on the `resume-sidecar` harness: seed a journal with one declared
      project (a real temp repository); start the real sidecar; wait for `ledger_reconcile {"projects":1,"ok":1`
      in its log and a measured observation in the journal; kill it with SIGKILL; append half a line to the
      journal; start it again; wait for a second `ledger_reconcile` with `projects: 1`; the journal's last line is
      a whole event, exactly one bad line is reported, the project is still declared once. With `ledger: false`
      in settings: no `ledger_reconcile` within 4 s and no journal growth.
- [ ] Run: fails. Wire `sidekick.mjs`. Run: passes; `node --check sidekick.mjs`.
- [ ] Extend `toolschema.test.mjs`; run it.
- [ ] Measure the two real repositories with a throwaway script and a scratch ledger folder: the status view
      against `git` run by hand at that moment (done-when 3); then the same view with the clock moved 20 minutes
      and the probe blocked.
- [ ] Sweep: every `test/*.test.mjs` on its own, from one shell, on `6978012` (base) and on the changed tree; no
      new failing file.
- [ ] `CHANGELOG.md`: what was added, what was measured and how, what was not.
- [ ] Verify no process started here is left; report and ask for the commit.
