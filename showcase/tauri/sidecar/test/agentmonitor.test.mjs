// Unified running-agents monitor and notifications lane (agentmonitor.mjs):
// Tests fixture AgentOps run metadata/logs across active, completed/finished, failed, exited-unread,
// blocked/needs-input, timeout, and quota/rate-limit evidence; verifies strict read-only
// behavior on external run artifacts, deduplication and acknowledgement persistence, internal Jarvis
// agent merging + newsDesk/liveText signals, and backward-compatible refreshing HTML dashboard integration.
// Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  classifyBlockedEvidence,
  classifyQuotaEvidence,
  classifyTimeoutEvidence,
  createAgentMonitor,
  formatDuration,
  inspectDashboard,
  inspectExternalRun,
  stripAnsi,
} from '../agentmonitor.mjs';
import { newsDesk, newsText } from '../agents.mjs';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-agentmon-')));

function writeFixtureRun(runsDir, runId, { meta = {}, stdout = '', stderr = '', done = null, blocked = null, mtimeMs = null } = {}) {
  const dir = path.join(runsDir, runId);
  fs.mkdirSync(dir, { recursive: true });
  const stdoutPath = path.join(dir, 'stdout.log');
  const stderrPath = path.join(dir, 'stderr.log');
  const fullMeta = {
    runId,
    agent: 'agy',
    displayName: 'Antigravity CLI',
    status: 'running',
    createdAt: new Date(1_700_000_000_000).toISOString(),
    startedAt: new Date(1_700_000_001_000).toISOString(),
    projectDir: 'C:\\workspace\\demo',
    runDir: dir,
    stdoutPath,
    stderrPath,
    processId: 4001,
    runnerPid: 4000,
    exitCode: null,
    model: 'gemini-4-neon',
    effort: 'xhigh',
    permissionProfile: 'operator-approved',
    ...meta,
  };
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify(fullMeta, null, 2));
  fs.writeFileSync(stdoutPath, stdout);
  fs.writeFileSync(stderrPath, stderr);
  if (done != null) fs.writeFileSync(path.join(dir, 'DONE.txt'), done);
  if (blocked != null) fs.writeFileSync(path.join(dir, 'BLOCKED.txt'), blocked);
  if (mtimeMs != null) {
    const sec = mtimeMs / 1000;
    for (const f of [path.join(dir, 'run.json'), stdoutPath, stderrPath]) {
      fs.utimesSync(f, sec, sec);
    }
  }
  return dir;
}

function treeFingerprint(rootDir) {
  const rows = [];
  const walk = (d) => {
    for (const ent of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, ent.name);
      if (ent.isDirectory()) { rows.push(`D:${path.relative(rootDir, p)}`); walk(p); }
      else { const st = fs.statSync(p); rows.push(`F:${path.relative(rootDir, p)}:${st.size}:${Math.trunc(st.mtimeMs)}`); }
    }
  };
  walk(rootDir);
  return rows.join('\n');
}

try {
  // ---------- 1. General evidence classifiers (not keyed to one exact log line) ----------
  assert.equal(stripAnsi('\x1b[32mPASS\x1b[0m\r\nstep 1\rstep 2'), 'PASS\nstep 2');
  assert.equal(formatDuration(9000), '9s');
  assert.equal(formatDuration(258_000), '4m 18s');
  assert.equal(formatDuration(3_900_000), '1h 05m');

  for (const sample of [
    'HTTP 429 Too Many Requests: slow down',
    'google.api_core.exceptions.ResourceExhausted: 429 RESOURCE_EXHAUSTED quota exceeded',
    'Error: You have exceeded your current quota, please check your plan and billing details (insufficient_quota)',
    'Rate limit exceeded for tokens per minute (TPM). Retry-After: 45',
    'API failed with 402 Payment Required: credit balance is too low',
    'Usage limit reached; try again in 15 minutes',
    'anthropic overloaded_error 529 overloaded',
  ]) {
    const q = classifyQuotaEvidence(sample);
    assert.ok(q && q.matched && q.kind === 'quota', `should classify quota/rate-limit: ${sample}`);
  }
  assert.equal(classifyQuotaEvidence('✓ quota tests: passed\nAll 42 tests green'), null, 'must not false-positive on passing test logs');
  assert.equal(classifyQuotaEvidence('Building module src/app.mjs\nBundled in 210ms'), null);

  for (const sample of [
    'BLOCKED: Missing database credentials in staging environment',
    'Waiting for operator approval before deploying migration',
    'Confirm (y/n): apply destructive change [y/N]',
    'Authentication required: session expired, please run login',
    'Press Enter to continue...',
  ]) {
    const b = classifyBlockedEvidence(sample);
    assert.ok(b && b.matched && b.kind === 'blocked', `should classify blocked/needs-input: ${sample}`);
  }

  for (const sample of [
    'Error: request ETIMEDOUT after 60000ms',
    'Task timed out waiting for build step',
    'Deadline exceeded while fetching artifacts',
    'Got stuck (nothing happened for 3 minutes)',
  ]) {
    const to = classifyTimeoutEvidence(sample);
    assert.ok(to && to.matched && to.kind === 'timeout', `should classify timeout: ${sample}`);
  }

  // ---------- 2. External AgentOps fixture mapping across all required states ----------
  {
    const base = path.join(tmp, 'fixtures');
    const runsDir = path.join(base, 'runs');
    fs.mkdirSync(runsDir, { recursive: true });
    const now = 1_700_000_600_000; // 10 minutes after 1_700_000_000_000
    const alivePids = new Set([5001, 5002, 5003, 5004, 5005, 5006, 9100, 9101, 9200, 9201]);
    const isPidAlive = (pid) => alivePids.has(Number(pid));

    // (a) Active healthy run
    const activeDir = writeFixtureRun(runsDir, 'agy-active', {
      meta: { agent: 'agy', displayName: 'Antigravity CLI', status: 'running', processId: 5001, runnerPid: 5001, startedAt: new Date(now - 95_000).toISOString() },
      stdout: '\x1b[36m---\x1b[0m\nAnalyzing overlay architecture\nRunning unit tests (12/14)...\n',
      mtimeMs: now - 10_000,
    });
    const rActive = inspectExternalRun(activeDir, JSON.parse(fs.readFileSync(path.join(activeDir, 'run.json'), 'utf8')), { now, isPidAlive, processTable: [] });
    assert.equal(rActive.state, 'running');
    assert.equal(rActive.active, true);
    assert.equal(rActive.needsAttention, false);
    assert.equal(rActive.attentionKind, null);
    assert.equal(rActive.latestActivity, 'Running unit tests (12/14)...');
    assert.equal(rActive.elapsedMs, 95_000);

    // (b) Completed / finished run (DONE.txt)
    const doneDir = writeFixtureRun(runsDir, 'codex-done', {
      meta: { agent: 'codex', displayName: 'Codex CLI', status: 'completed', processId: 9001, runnerPid: 9000, exitCode: 0, startedAt: new Date(now - 300_000).toISOString(), completedAt: new Date(now - 60_000).toISOString() },
      stdout: 'All tests passed.\n',
      done: '# DONE\nImplemented parser refactor and verified 24 tests pass.\n',
      mtimeMs: now - 60_000,
    });
    const rDone = inspectExternalRun(doneDir, JSON.parse(fs.readFileSync(path.join(doneDir, 'run.json'), 'utf8')), { now, isPidAlive, processTable: [] });
    assert.equal(rDone.state, 'finished');
    assert.equal(rDone.active, false);
    assert.equal(rDone.attentionKind, 'finished');
    assert.match(rDone.evidence, /Implemented parser refactor/);

    // (c) Failed run (exitCode 1 + stderr)
    const failDir = writeFixtureRun(runsDir, 'claude-fail', {
      meta: { agent: 'claude', displayName: 'Claude Code', status: 'failed', processId: 9002, runnerPid: 9002, exitCode: 1, startedAt: new Date(now - 120_000).toISOString(), completedAt: new Date(now - 20_000).toISOString() },
      stderr: 'TypeError: Cannot read properties of undefined (reading "map")\n',
      mtimeMs: now - 20_000,
    });
    const rFail = inspectExternalRun(failDir, JSON.parse(fs.readFileSync(path.join(failDir, 'run.json'), 'utf8')), { now, isPidAlive, processTable: [] });
    assert.equal(rFail.state, 'failed');
    assert.equal(rFail.active, false);
    assert.equal(rFail.needsAttention, true);
    assert.equal(rFail.attentionKind, 'failed');
    assert.equal(rFail.attentionSeverity, 'error');
    assert.match(rFail.evidence, /TypeError/);

    // (d) Exited-unread crash (status still "running" but PID dead, no DONE.txt)
    const unreadDir = writeFixtureRun(runsDir, 'agy-crashed', {
      meta: { agent: 'agy', displayName: 'Antigravity CLI', status: 'running', processId: 9999, runnerPid: 9998, startedAt: new Date(now - 120_000).toISOString() },
      stderr: 'FATAL ERROR: Reached heap limit\n',
      mtimeMs: now - 30_000,
    });
    const rUnread = inspectExternalRun(unreadDir, JSON.parse(fs.readFileSync(path.join(unreadDir, 'run.json'), 'utf8')), { now, isPidAlive, processTable: [] });
    assert.equal(rUnread.state, 'failed');
    assert.equal(rUnread.effectiveStatus, 'exited-unread');
    assert.equal(rUnread.attentionKind, 'failed');
    assert.equal(rUnread.active, false);

    // Review probe 1: even a crash written 30 s ago is death evidence, not life evidence, once recorded PIDs are gone.
    const freshCrashDir = writeFixtureRun(runsDir, 'agy-crash-30s', {
      meta: { agent: 'agy', displayName: 'Antigravity CLI', status: 'running', processId: 9899, runnerPid: 9898, startedAt: new Date(now - 2 * 3600_000).toISOString() },
      stdout: 'last line before dying\n',
      stderr: 'FATAL ERROR: Reached heap limit\n',
      mtimeMs: now - 2 * 3600_000,
    });
    fs.utimesSync(path.join(freshCrashDir, 'stderr.log'), (now - 30_000) / 1000, (now - 30_000) / 1000);
    const rFreshCrash = inspectExternalRun(freshCrashDir, JSON.parse(fs.readFileSync(path.join(freshCrashDir, 'run.json'), 'utf8')), { now, isPidAlive, processTable: [] });
    assert.equal(rFreshCrash.state, 'failed');
    assert.equal(rFreshCrash.effectiveStatus, 'exited-unread');
    assert.equal(rFreshCrash.active, false);

    // Regression: quiet stdout with live recorded PIDs stays running.
    // The lane log lives beside the lane prompt, not inside the run dir.
    const laneDir = path.join(base, 'lane-progress');
    fs.mkdirSync(laneDir, { recursive: true });
    const promptFile = path.join(laneDir, 'PROMPT.txt');
    const progressFile = path.join(laneDir, 'PROGRESS-devin.log');
    fs.writeFileSync(promptFile, 'work the lane\n');
    fs.writeFileSync(progressFile, '04:00 still working\n');
    fs.utimesSync(progressFile, (now - 30_000) / 1000, (now - 30_000) / 1000);
    const progressDir = writeFixtureRun(runsDir, 'devin-live-pids-quiet', {
      meta: { agent: 'devin', displayName: 'Devin CLI', status: 'running', processId: 9101, runnerPid: 9100, promptFile, startedAt: new Date(now - 6 * 60_000).toISOString() },
      stdout: '',
      stderr: '',
      mtimeMs: now - 6 * 60_000,
    });
    const rProgressAlive = inspectExternalRun(progressDir, JSON.parse(fs.readFileSync(path.join(progressDir, 'run.json'), 'utf8')), { now, isPidAlive, processTable: [] });
    assert.equal(rProgressAlive.state, 'running', 'quiet stdout with live recorded PIDs stays running');
    assert.equal(rProgressAlive.active, true);
    assert.equal(rProgressAlive.needsAttention, false);
    assert.equal(rProgressAlive.attentionKind, null);

    // R4-R6: with no recorded PID and every run artifact older than the activity window,
    // the lane PROGRESS log is the evidence that decides between running and failed.
    const noPidProgressResult = (name, progressAgeMs) => {
      const noPidLaneDir = path.join(base, `${name}-lane`);
      fs.mkdirSync(noPidLaneDir, { recursive: true });
      const noPidPromptFile = path.join(noPidLaneDir, 'PROMPT.txt');
      const noPidProgressFile = path.join(noPidLaneDir, 'PROGRESS.log');
      fs.writeFileSync(noPidPromptFile, 'work the lane\n');
      if (progressAgeMs != null) {
        fs.writeFileSync(noPidProgressFile, 'still working\n');
        fs.utimesSync(noPidProgressFile, (now - progressAgeMs) / 1000, (now - progressAgeMs) / 1000);
      }
      const dir = writeFixtureRun(runsDir, name, {
        meta: { agent: 'devin', displayName: 'Devin CLI', status: 'running', processId: null, runnerPid: null, promptFile: noPidPromptFile, startedAt: new Date(now - 2 * 3600_000).toISOString() },
        stdout: '',
        stderr: '',
        mtimeMs: now - 50 * 60_000,
      });
      fs.utimesSync(dir, (now - 50 * 60_000) / 1000, (now - 50 * 60_000) / 1000);
      return inspectExternalRun(dir, JSON.parse(fs.readFileSync(path.join(dir, 'run.json'), 'utf8')), { now, isPidAlive, processTable: [] });
    };
    const rNoPidProgressFresh = noPidProgressResult('nopid-progress-fresh', 30_000);
    assert.equal(rNoPidProgressFresh.state, 'running', 'R4: fresh PROGRESS keeps a no-PID quiet lane running');
    assert.equal(rNoPidProgressFresh.active, true);
    const rNoPidProgressAbsent = noPidProgressResult('nopid-progress-absent', null);
    assert.equal(rNoPidProgressAbsent.state, 'failed', 'R5: without PROGRESS the same no-PID fixture is failed');
    assert.equal(rNoPidProgressAbsent.active, false);
    const rNoPidProgressOld = noPidProgressResult('nopid-progress-old', 2 * 3600_000);
    assert.equal(rNoPidProgressOld.state, 'failed', 'R6: two-hour-old PROGRESS does not keep the same no-PID fixture running');
    assert.equal(rNoPidProgressOld.active, false);

    // Regression: a release build can be silent for ten minutes while its recorded PIDs are live.
    const buildDir = writeFixtureRun(runsDir, 'release-build', {
      meta: { agent: 'devin', displayName: 'Devin CLI', status: 'running', processId: 9201, runnerPid: 9200, startedAt: new Date(now - 12 * 60_000).toISOString() },
      stdout: 'Starting release build...\n',
      stderr: '',
      mtimeMs: now - 11 * 60_000,
    });
    const rBuildAlive = inspectExternalRun(buildDir, JSON.parse(fs.readFileSync(path.join(buildDir, 'run.json'), 'utf8')), {
      now,
      isPidAlive,
      processTable: [
        { pid: 9201, ppid: 9200, name: 'devin.exe', createdAtMs: now - 12 * 60_000 },
        { pid: 9301, ppid: 9201, name: 'cargo.exe', createdAtMs: now - 11 * 60_000 },
        { pid: 9302, ppid: 9301, name: 'rustc.exe', createdAtMs: now - 10 * 60_000 },
      ],
    });
    assert.equal(rBuildAlive.state, 'running', 'live recorded PIDs keep a quiet build running');
    assert.equal(rBuildAlive.active, true);
    assert.equal(rBuildAlive.needsAttention, false);
    assert.equal(rBuildAlive.attentionKind, null);

    // Review probe 2A: a descendant started by the run cannot keep it alive forever after the run's files go quiet.
    const orphanDir = writeFixtureRun(runsDir, 'orphan-dev-server', {
      meta: { agent: 'devin', displayName: 'Devin CLI', status: 'running', processId: 7001, runnerPid: 7000, startedAt: new Date(now - 10 * 3600_000).toISOString() },
      stdout: 'dev server started on :5173\n',
      stderr: '',
      mtimeMs: now - 10 * 3600_000,
    });
    const rOrphan = inspectExternalRun(orphanDir, JSON.parse(fs.readFileSync(path.join(orphanDir, 'run.json'), 'utf8')), {
      now,
      isPidAlive,
      processTable: [
        { pid: 7101, ppid: 7001, name: 'node.exe', createdAtMs: now - 9.5 * 3600_000 },
        { pid: 7102, ppid: 7101, name: 'esbuild.exe', createdAtMs: now - 9 * 3600_000 },
      ],
    });
    assert.equal(rOrphan.state, 'failed');
    assert.equal(rOrphan.effectiveStatus, 'exited-unread');
    assert.equal(rOrphan.active, false);

    // Review probe 2B: an unrelated old process whose parent number collides with runnerPid is not this run's descendant.
    const collisionDir = writeFixtureRun(runsDir, 'parent-pid-collision', {
      meta: { agent: 'devin', displayName: 'Devin CLI', status: 'running', processId: 7300, runnerPid: 7000, startedAt: new Date(now - 3 * 3600_000).toISOString() },
      stdout: 'new run started\n',
      stderr: '',
      mtimeMs: now - 3 * 3600_000,
    });
    const rCollision = inspectExternalRun(collisionDir, JSON.parse(fs.readFileSync(path.join(collisionDir, 'run.json'), 'utf8')), {
      now,
      isPidAlive,
      processTable: [{ ProcessId: 5555, ParentProcessId: 7000, Name: 'conhost.exe', CreationDate: `/Date(${now - 10 * 3600_000})/` }],
    });
    assert.equal(rCollision.state, 'failed');
    assert.equal(rCollision.effectiveStatus, 'exited-unread');
    assert.equal(rCollision.active, false);

    // R1: a young process below an old parent-PID collision must not keep a crashed run alive.
    const collisionYoungDir = writeFixtureRun(runsDir, 'collision-young-grandchild', {
      meta: { agent: 'devin', displayName: 'Devin CLI', status: 'running', processId: 7300, runnerPid: 7000, startedAt: new Date(now - 1 * 3600_000).toISOString() },
      stdout: 'new run started\n',
      stderr: 'FATAL ERROR: crashed\n',
      mtimeMs: now - 1 * 3600_000,
    });
    fs.utimesSync(path.join(collisionYoungDir, 'stderr.log'), (now - 30_000) / 1000, (now - 30_000) / 1000);
    const rCollisionYoung = inspectExternalRun(collisionYoungDir, JSON.parse(fs.readFileSync(path.join(collisionYoungDir, 'run.json'), 'utf8')), {
      now,
      isPidAlive,
      processTable: [
        { pid: 5555, ppid: 7000, name: 'explorer.exe', createdAtMs: now - 10 * 3600_000 },
        { pid: 5600, ppid: 5555, name: 'notepad.exe', createdAtMs: now - 60_000 },
      ],
    });
    assert.equal(rCollisionYoung.state, 'failed', 'old parent-PID collision descendants must not keep a dead run running');
    assert.equal(rCollisionYoung.effectiveStatus, 'exited-unread');
    assert.equal(rCollisionYoung.active, false);

    // R2: the same death verdict holds when the rejected collision row has no CreationDate.
    const collisionNoDateDir = writeFixtureRun(runsDir, 'collision-nodate-grandchild', {
      meta: { agent: 'devin', displayName: 'Devin CLI', status: 'running', processId: 7300, runnerPid: 7000, startedAt: new Date(now - 1 * 3600_000).toISOString() },
      stdout: 'new run started\n',
      stderr: 'FATAL ERROR: crashed\n',
      mtimeMs: now - 1 * 3600_000,
    });
    fs.utimesSync(path.join(collisionNoDateDir, 'stderr.log'), (now - 30_000) / 1000, (now - 30_000) / 1000);
    const rCollisionNoDate = inspectExternalRun(collisionNoDateDir, JSON.parse(fs.readFileSync(path.join(collisionNoDateDir, 'run.json'), 'utf8')), {
      now,
      isPidAlive,
      processTable: [
        { pid: 5556, ppid: 7000, name: 'explorer.exe' },
        { pid: 5601, ppid: 5556, name: 'notepad.exe', createdAtMs: now - 60_000 },
      ],
    });
    assert.equal(rCollisionNoDate.state, 'failed', 'a dateless parent-PID collision must not keep a dead run running');
    assert.equal(rCollisionNoDate.effectiveStatus, 'exited-unread');
    assert.equal(rCollisionNoDate.active, false);

    // R3: even a genuine young orphan is leftover work once the recorded PIDs are gone;
    // an empty then full process table must not flip the verdict or multiply notifications.
    // F5 (TEST-BROKEN fix): inject deterministic clock and explicit post-launch stdout mtime so Windows NTFS
    // mtime granularity (~15.6 ms) cannot race against launchAt and randomly suppress the notification.
    let firstPollClock = 1_700_000_000_000;
    const firstPollRoot = path.join(tmp, 'firstpoll');
    const firstPollRuns = path.join(firstPollRoot, 'runs');
    fs.mkdirSync(firstPollRuns, { recursive: true });
    const firstPollDir = writeFixtureRun(firstPollRuns, 'live-orphan-no-flip', {
      meta: { agent: 'devin', displayName: 'Devin CLI', status: 'running', processId: process.ppid, runnerPid: null, startedAt: new Date(firstPollClock - 60_000).toISOString() },
      stdout: 'compiling...\n',
      stderr: '',
      mtimeMs: firstPollClock - 60_000,
    });
    const firstPollMeta = JSON.parse(fs.readFileSync(path.join(firstPollDir, 'run.json'), 'utf8'));
    const explicitEmpty = inspectExternalRun(firstPollDir, firstPollMeta, { now: firstPollClock, isPidAlive: () => false, processTable: [] });
    assert.equal(explicitEmpty.state, 'failed', 'empty process table: dead recorded PID is failed');
    const explicitFull = inspectExternalRun(firstPollDir, firstPollMeta, {
      now: firstPollClock,
      isPidAlive: () => false,
      processTable: [{ pid: process.pid, ppid: process.ppid, name: 'node.exe', createdAtMs: firstPollClock - 20_000 }],
    });
    assert.equal(explicitFull.state, 'failed', 'full process table: dead recorded PID stays failed');
    const firstPollEvents = [];
    const firstPollMonitor = createAgentMonitor({
      runsDir: firstPollRuns,
      onNotification: (e) => firstPollEvents.push(e),
      isPidAlive: () => false,
      now: () => firstPollClock,
      processStarts: async () => new Map([[process.pid, firstPollClock - 20_000]]),
    });
    firstPollClock += 5_000;
    const firstPollStdout = path.join(firstPollDir, 'stdout.log');
    fs.appendFileSync(firstPollStdout, 'still compiling\n');
    fs.utimesSync(firstPollStdout, firstPollClock / 1000, firstPollClock / 1000);
    const firstPollNow = firstPollMonitor.poll();
    assert.equal(firstPollNow.agents.find((a) => a.id === 'live-orphan-no-flip').state, 'failed');
    firstPollClock += 2_000;
    await new Promise((resolve) => setTimeout(resolve, 25));
    const firstPollLater = firstPollMonitor.poll();
    assert.equal(firstPollLater.agents.find((a) => a.id === 'live-orphan-no-flip').state, 'failed', 'process-table arrival must not flip failed back to running');
    assert.equal(firstPollEvents.filter((e) => e.agentId === 'live-orphan-no-flip' && e.kind === 'failed').length, 1, 'one failed notification only');

    // R7-R9: hitting the tree-walk cap must not discard fresh evidence already seen,
    // and recorded-PID death still outranks every file write.
    const treeOldMs = now - 90 * 60_000;
    const setTreeOld = (p) => fs.utimesSync(p, treeOldMs / 1000, treeOldMs / 1000);
    const cappedTreeFixture = (name, { deep = false, oldFiles = 0, pids = null } = {}) => {
      const dir = writeFixtureRun(runsDir, name, {
        meta: { agent: 'devin', displayName: 'Devin CLI', status: 'running', processId: pids?.processId ?? null, runnerPid: pids?.runnerPid ?? null, startedAt: new Date(now - 2 * 3600_000).toISOString() },
        stdout: 'old output\n',
        stderr: '',
        mtimeMs: treeOldMs,
      });
      const notesFile = path.join(dir, 'notes.md');
      fs.writeFileSync(notesFile, 'working\n');
      fs.utimesSync(notesFile, (now - 60_000) / 1000, (now - 60_000) / 1000);
      if (deep) {
        fs.mkdirSync(path.join(dir, 'a', 'b', 'c', 'd'), { recursive: true });
        for (const p of ['a', 'a/b', 'a/b/c', 'a/b/c/d']) setTreeOld(path.join(dir, p));
      }
      if (oldFiles) {
        const workDir = path.join(dir, 'work');
        fs.mkdirSync(workDir, { recursive: true });
        for (let i = 0; i < oldFiles; i++) {
          const f = path.join(workDir, `f${i}.txt`);
          fs.writeFileSync(f, 'x');
          setTreeOld(f);
        }
        setTreeOld(workDir);
      }
      setTreeOld(dir);
      return dir;
    };
    const r7Dir = cappedTreeFixture('nopid-cap-deep', { deep: true });
    const r7 = inspectExternalRun(r7Dir, JSON.parse(fs.readFileSync(path.join(r7Dir, 'run.json'), 'utf8')), { now, isPidAlive, processTable: [] });
    const r8Dir = cappedTreeFixture('nopid-cap-many-files', { oldFiles: 2500 });
    const r8 = inspectExternalRun(r8Dir, JSON.parse(fs.readFileSync(path.join(r8Dir, 'run.json'), 'utf8')), { now, isPidAlive, processTable: [] });
    assert.deepEqual([r7.state, r8.state], ['running', 'running'], 'R7/R8: capped tree walks keep fresh file mtimes already seen');
    assert.equal(r7.treeActivityUnknown, true, 'R7 must really hit the depth cap');
    assert.equal(r8.treeActivityUnknown, true, 'R8 must really hit the entry cap');

    const r9Dir = cappedTreeFixture('pid-cap-deep', { deep: true, pids: { processId: 9501, runnerPid: 9500 } });
    const r9Meta = JSON.parse(fs.readFileSync(path.join(r9Dir, 'run.json'), 'utf8'));
    const r9Live = inspectExternalRun(r9Dir, r9Meta, { now, isPidAlive: (pid) => [9500, 9501].includes(Number(pid)), processTable: [] });
    const r9Dead = inspectExternalRun(r9Dir, r9Meta, { now, isPidAlive: () => false, processTable: [] });
    assert.deepEqual([r9Live.state, r9Dead.state], ['running', 'failed'], 'R9: live recorded PIDs survive a capped walk; dead recorded PIDs do not');

    // Regression: a scheduled job's clock belongs to the new run, not the lane's previous quiet period.
    const scheduledDir = writeFixtureRun(runsDir, 'scheduled-next-run', {
      meta: { agent: 'devin', displayName: 'Devin CLI', status: 'running', processId: null, runnerPid: null, startedAt: new Date(now - 30_000).toISOString() },
      stdout: '',
      stderr: '',
      mtimeMs: now - 30_000,
    });
    const rScheduled = inspectExternalRun(scheduledDir, JSON.parse(fs.readFileSync(path.join(scheduledDir, 'run.json'), 'utf8')), { now, isPidAlive, processTable: [] });
    assert.equal(rScheduled.state, 'running');
    assert.equal(rScheduled.active, true);
    assert.equal(rScheduled.needsAttention, false);
    assert.ok(rScheduled.quietMs < 60_000, 'the new run resets the quiet clock');

    // A truly dead run: no verified pid, no descendant, and no file activity inside the activity window.
    const deadDir = writeFixtureRun(runsDir, 'truly-dead', {
      meta: { agent: 'devin', displayName: 'Devin CLI', status: 'running', processId: 9401, runnerPid: 9400, startedAt: new Date(now - 2 * 3600_000).toISOString() },
      stdout: 'Last line before disappearing\n',
      stderr: '',
      mtimeMs: now - 90 * 60_000,
    });
    const rDead = inspectExternalRun(deadDir, JSON.parse(fs.readFileSync(path.join(deadDir, 'run.json'), 'utf8')), { now, isPidAlive, processTable: [] });
    assert.equal(rDead.state, 'failed');
    assert.equal(rDead.effectiveStatus, 'exited-unread');
    assert.equal(rDead.needsAttention, true);
    assert.equal(rDead.attentionKind, 'failed');

    // (e) Blocked run (BLOCKED.txt) + active prompt-blocked run
    const blockedDir = writeFixtureRun(runsDir, 'devin-blocked', {
      meta: { agent: 'devin', displayName: 'Devin CLI', status: 'running', processId: 5002, runnerPid: 5002, startedAt: new Date(now - 200_000).toISOString() },
      blocked: '# BLOCKED\nNeed API secret for staging verification.\n',
      mtimeMs: now - 15_000,
    });
    const rBlocked = inspectExternalRun(blockedDir, JSON.parse(fs.readFileSync(path.join(blockedDir, 'run.json'), 'utf8')), { now, isPidAlive, processTable: [] });
    assert.equal(rBlocked.state, 'blocked');
    assert.equal(rBlocked.needsAttention, true);
    assert.equal(rBlocked.attentionKind, 'blocked');
    assert.match(rBlocked.evidence, /Need API secret/);

    const promptBlockedDir = writeFixtureRun(runsDir, 'codex-ask', {
      meta: { agent: 'codex', displayName: 'Codex CLI', status: 'running', processId: 5003, runnerPid: 5003, startedAt: new Date(now - 80_000).toISOString() },
      stdout: 'Preparing migration plan...\nWaiting for operator confirmation before running DDL [y/N]\n',
      mtimeMs: now - 5_000,
    });
    const rPromptBlocked = inspectExternalRun(promptBlockedDir, JSON.parse(fs.readFileSync(path.join(promptBlockedDir, 'run.json'), 'utf8')), { now, isPidAlive, processTable: [] });
    assert.equal(rPromptBlocked.state, 'blocked');
    assert.equal(rPromptBlocked.active, true);
    assert.equal(rPromptBlocked.attentionKind, 'blocked');

    // (f) Stale / no-output run (0 bytes for 6+ minutes)
    const staleNoOutDir = writeFixtureRun(runsDir, 'devin-silent', {
      meta: { agent: 'devin', displayName: 'Devin CLI', status: 'running', processId: 5004, runnerPid: 5004, startedAt: new Date(now - 6 * 60_000).toISOString() },
      stdout: '',
      stderr: '',
      mtimeMs: now - 6 * 60_000,
    });
    const rStaleNoOut = inspectExternalRun(staleNoOutDir, JSON.parse(fs.readFileSync(path.join(staleNoOutDir, 'run.json'), 'utf8')), { now, isPidAlive, processTable: [] });
    assert.equal(rStaleNoOut.state, 'running');
    assert.equal(rStaleNoOut.active, true);
    assert.equal(rStaleNoOut.needsAttention, false);
    assert.equal(rStaleNoOut.attentionKind, null);

    // (g) Stale / idle run (had output, then silent past staleIdleMs)
    const staleIdleDir = writeFixtureRun(runsDir, 'agy-idle', {
      meta: { agent: 'agy', displayName: 'Antigravity CLI', status: 'running', processId: 5005, runnerPid: 5005, startedAt: new Date(now - 15 * 60_000).toISOString() },
      stdout: 'Starting long build...\n',
      mtimeMs: now - 11 * 60_000,
    });
    const rStaleIdle = inspectExternalRun(staleIdleDir, JSON.parse(fs.readFileSync(path.join(staleIdleDir, 'run.json'), 'utf8')), { now, isPidAlive, processTable: [] });
    assert.equal(rStaleIdle.state, 'running');
    assert.equal(rStaleIdle.needsAttention, false);
    assert.equal(rStaleIdle.attentionKind, null);

    // (h) Quota / rate-limit evidence on running process AND on failed process
    const quotaLiveDir = writeFixtureRun(runsDir, 'agy-quota', {
      meta: { agent: 'agy', displayName: 'Antigravity CLI', status: 'running', processId: 5006, runnerPid: 5006, startedAt: new Date(now - 45_000).toISOString() },
      stderr: 'WARN provider returned HTTP 429 Too Many Requests; rate limit exceeded, retry-after: 60\n',
      mtimeMs: now - 3_000,
    });
    const rQuotaLive = inspectExternalRun(quotaLiveDir, JSON.parse(fs.readFileSync(path.join(quotaLiveDir, 'run.json'), 'utf8')), { now, isPidAlive, processTable: [] });
    assert.equal(rQuotaLive.state, 'quota');
    assert.equal(rQuotaLive.active, true);
    assert.equal(rQuotaLive.needsAttention, true);
    assert.equal(rQuotaLive.attentionKind, 'quota');

    const timeoutDir = writeFixtureRun(runsDir, 'claude-timeout', {
      meta: { agent: 'claude', displayName: 'Claude Code', status: 'failed', processId: 9009, runnerPid: 9009, exitCode: 124, startedAt: new Date(now - 300_000).toISOString(), completedAt: new Date(now - 10_000).toISOString() },
      stderr: 'Command timed out after 180s (ETIMEDOUT)\n',
      mtimeMs: now - 10_000,
    });
    const rTimeout = inspectExternalRun(timeoutDir, JSON.parse(fs.readFileSync(path.join(timeoutDir, 'run.json'), 'utf8')), { now, isPidAlive, processTable: [] });
    assert.equal(rTimeout.state, 'failed');
    assert.equal(rTimeout.attentionKind, 'timeout');
    assert.equal(rTimeout.attentionSeverity, 'error');
  }

  // ---------- 3. Deduplication, acknowledgement, persistence, recovery, read-only guarantee ----------
  {
    const root = path.join(tmp, 'lifecycle');
    const runsDir = path.join(root, 'runs');
    const stateFile = path.join(tmp, 'jarvis-data', 'agent-monitor-state.json');
    fs.mkdirSync(runsDir, { recursive: true });

    // Create existing refreshing HTML dashboard fixtures (static + live server).
    fs.writeFileSync(path.join(root, 'dashboard.html'), '<!doctype html><html></html>');
    fs.writeFileSync(path.join(root, 'dashboard-data.json'), '{"generatedAt":"2026-12-01","runs":[]}');
    fs.writeFileSync(path.join(root, 'live-server.pid'), '7777');
    fs.writeFileSync(path.join(root, 'live-server.url'), 'http://127.0.0.1:8765/?token=secret-tok-123');

    let clock = 1_700_001_000_000;
    const alivePids = new Set([7777, 6001]);
    const isPidAlive = (pid) => alivePids.has(Number(pid));

    // Historical terminal run from BEFORE monitor launch -> baseline (should NOT blink on startup!)
    writeFixtureRun(runsDir, 'old-run-1', {
      meta: { agent: 'agy', status: 'completed', processId: 1111, runnerPid: 1110, exitCode: 0, startedAt: new Date(clock - 3600_000).toISOString(), completedAt: new Date(clock - 1800_000).toISOString() },
      done: 'Old completed task',
      mtimeMs: clock - 1800_000,
    });

    // Active run that starts clean (0 bytes initially, 30s old -> NOT stale yet)
    const runDir = writeFixtureRun(runsDir, 'live-run-1', {
      meta: { agent: 'agy', displayName: 'Antigravity CLI', status: 'running', processId: 6001, runnerPid: 6001, startedAt: new Date(clock - 30_000).toISOString() },
      stdout: '',
      stderr: '',
      mtimeMs: clock - 30_000,
    });

    const beforeTree = treeFingerprint(runsDir);
    const updates = [];
    const emittedEvents = [];
    const internal = [];

    const mon = createAgentMonitor({
      runsDir,
      agentOpsRoot: root,
      internalAgents: () => internal,
      stateFile,
      onUpdate: (s) => updates.push(s),
      onNotification: (e) => emittedEvents.push(e),
      isPidAlive,
      now: () => clock,
    });

    // Initial poll: old-run-1 is baseline (no unread alert), live-run-1 is running cleanly.
    const s0 = mon.poll();
    assert.equal(s0.summary.activeCount, 1);
    assert.equal(s0.summary.unreadCount, 0, 'baseline historical run must not blink on startup');
    assert.equal(emittedEvents.length, 0);
    assert.equal(s0.dashboard.available, true);
    assert.equal(s0.dashboard.mode, 'live');
    assert.equal(s0.dashboard.liveRunning, true);
    assert.ok(!JSON.stringify(s0).includes('secret-tok-123'), 'live server token must never be exposed in overlay snapshot');
    assert.equal(mon.resolveOpenTarget({ kind: 'dashboard' }).target, 'http://127.0.0.1:8765/?token=secret-tok-123');

    // Backward-compatible dashboard data shape check.
    const dashData = mon.toDashboardData();
    assert.equal(dashData.activeCount, 1);
    assert.ok(Array.isArray(dashData.runs) && dashData.runs.length === 2);
    const dashLive = dashData.runs.find((r) => r.runId === 'live-run-1');
    assert.equal(dashLive.agent, 'agy');
    assert.equal(dashLive.childRunning, true);
    assert.equal(dashLive.state, 'running');
    assert.ok(Array.isArray(dashLive.stdoutTail));

    // Read-only check: external runsDir untouched.
    assert.equal(treeFingerprint(runsDir), beforeTree, 'monitor must be strictly read-only on external runsDir');

    // Steady unchanged poll: no extra update emitted!
    const updatesBefore = updates.length;
    clock += 15_000;
    mon.poll();
    assert.equal(updates.length, updatesBefore, 'unchanged poll must not flood UI updates');

    // Advance clock far beyond the old five-minute stale threshold: the lane stays visible as running,
    // but silence is never an alert, a notification, or Jarvis news.
    clock += 6 * 60_000;
    const sQuiet1 = mon.poll();
    assert.equal(sQuiet1.summary.unreadCount, 0);
    assert.equal(emittedEvents.length, 0);
    assert.equal(mon.pendingNews().length, 0, 'silent running lanes are not Jarvis news');
    assert.equal(sQuiet1.agents.find((a) => a.id === 'live-run-1').state, 'running');

    clock += 2 * 60_000;
    const sQuiet2 = mon.poll();
    assert.equal(sQuiet2.summary.unreadCount, 0, 'still no alert as silence grows');
    assert.equal(emittedEvents.length, 0, 'no stale notification exists to dedupe');

    clock += 60_000;
    const sQuiet3 = mon.poll();
    assert.equal(sQuiet3.summary.unreadCount, 0);

    // Reload a fresh monitor pointing to the same stateFile: quietness still creates no event.
    const mon2 = createAgentMonitor({
      runsDir,
      agentOpsRoot: root,
      stateFile,
      isPidAlive,
      now: () => clock,
    });
    const sReload = mon2.poll();
    assert.equal(sReload.summary.unreadCount, 0, 'restart never manufactures a stale alert');

    // Run writes fresh output -> recovers to healthy running, then later writes DONE.txt -> NEW finished alert!
    fs.writeFileSync(path.join(runDir, 'stdout.log'), 'Back online, finishing build...\n');
    fs.utimesSync(path.join(runDir, 'stdout.log'), clock / 1000, clock / 1000);
    const sRecov = mon.poll();
    assert.equal(sRecov.agents.find((a) => a.id === 'live-run-1').state, 'running');

    clock += 20_000;
    alivePids.delete(6001);
    fs.writeFileSync(path.join(runDir, 'DONE.txt'), 'All acceptance checks passed.\n');
    const sFin1 = mon.poll();
    assert.equal(sFin1.summary.unreadCount, 1);
    assert.equal(emittedEvents.length, 1);
    assert.equal(emittedEvents[0].kind, 'finished');

    // Runner subsequently updates run.json to status: completed -> MUST NOT emit a second finished alert!
    const metaFin = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'));
    metaFin.status = 'completed';
    metaFin.exitCode = 0;
    metaFin.completedAt = new Date(clock + 1000).toISOString();
    fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify(metaFin, null, 2));
    clock += 2000;
    const sFin2 = mon.poll();
    assert.equal(sFin2.summary.unreadCount, 1, 'DONE.txt + status=completed must dedupe to one finished alert');
    assert.equal(emittedEvents.length, 1);

    // liveText stability across ticking seconds (prompt cache hygiene)
    const lt1 = mon.liveText();
    clock += 5000;
    const lt2 = mon.liveText();
    assert.equal(lt1, lt2, 'liveText must stay deterministic across seconds so prompt cache hits');
    assert.match(lt1, /Unacknowledged agent notifications/);
    assert.match(lt1, /\[FINISHED\] live-run-1/);

    // Verify newsDesk integration: Jarvis receives structured signal once, then markReported stops repeats.
    const sentTurns = [];
    const desk = newsDesk({
      gates: () => ({ busy: false, queued: false, barOpen: false, voice: false, saidPending: false, autoListen: false, asking: false, onboarding: false, intro: false, loggingIn: false }),
      news: () => mon.pendingNews(),
      markTold: (ids) => mon.markReported(ids),
      enqueue: (text, ids) => { sentTurns.push({ text, ids }); mon.markReported(ids); },
      say: () => {},
      signedIn: () => true,
      userName: 'Alex',
      now: () => clock,
    });
    desk.tick(); // initializes quiet clock
    clock += 2000;
    assert.equal(desk.tick(), 'turn', 'newsDesk delivers external agent events to Jarvis');
    assert.equal(sentTurns.length, 1);
    assert.match(sentTurns[0].text, /Antigravity CLI/);
    assert.equal(mon.pendingNews().length, 0, 'reported events are not repeated to Jarvis');
    clock += 5000;
    assert.equal(desk.tick(), null, 'no repeated chat notifications');

    // Internal Jarvis agent merging: waiting -> blocked attention, quota failure -> quota news!
    internal.push({
      id: 'a1', title: 'Deploy script', type: 'maker', state: 'waiting',
      started: clock - 30_000, workMs: 12_000,
      ask: { id: 7, question: 'Run npm publish?' },
      dir: path.join(tmp, 'internal-a1'),
    });
    internal.push({
      id: 'a2', title: 'Research run', type: 'researcher', state: 'failed',
      started: clock - 60_000, ended: clock - 5_000, workMs: 55_000,
      reason: 'HTTP 429 Too Many Requests: rate limit exceeded',
      dir: path.join(tmp, 'internal-a2'),
    });
    const sMerged = mon.poll();
    const a1 = sMerged.agents.find((x) => x.id === 'a1');
    const a2 = sMerged.agents.find((x) => x.id === 'a2');
    assert.equal(a1.source, 'internal');
    assert.equal(a1.state, 'waiting');
    assert.equal(a1.canAnswer, true);
    assert.equal(a1.canStop, true);
    assert.equal(a2.state, 'quota');
    assert.equal(a2.attentionKind, 'quota');
    // Internal quota failure surfaces in pendingNews while internal done/failed/waiting stay owned by agents.news()
    assert.ok(mon.pendingNews().some((n) => n.agentId === 'a2' && n.kind === 'quota'));
    assert.ok(!mon.pendingNews().some((n) => n.agentId === 'a1'), 'internal ask is not double-announced with agents.news()');

    // Ack all clears every unread notification cleanly.
    const allRes = mon.acknowledge({ all: true });
    assert.equal(allRes.unreadCount, 0);
    assert.equal(mon.snapshot().summary.unreadCount, 0);

    // newsText formatting check for new event kinds
    const formatted = newsText([
      { id: 'e1', title: 'Devin', type: 'external · devin', kind: 'blocked', evidence: 'Need staging key' },
      { id: 'e2', title: 'Codex', type: 'external · codex', kind: 'quota', evidence: '429 rate limit exceeded' },
      { id: 'e4', title: 'Claude', type: 'external · claude', kind: 'timeout', evidence: 'ETIMEDOUT' },
    ], 'Alex');
    assert.match(formatted, /blocked \/ needs input: Need staging key/);
    assert.match(formatted, /hit quota\/rate limit: 429 rate limit exceeded/);
    assert.match(formatted, /timed out: ETIMEDOUT/);
  }

  // ---------- 4. Dashboard inspection safety (rejects non-loopback tampered URL, falls back to dashboard.html) ----------
  {
    const dRoot = path.join(tmp, 'dash-safety');
    fs.mkdirSync(dRoot, { recursive: true });
    fs.writeFileSync(path.join(dRoot, 'dashboard.html'), '<html></html>');
    fs.writeFileSync(path.join(dRoot, 'live-server.pid'), '8888');
    fs.writeFileSync(path.join(dRoot, 'live-server.url'), 'https://evil.example.com/?token=x');
    const info = inspectDashboard(dRoot, { isPidAlive: (p) => p === 8888 });
    assert.equal(info.liveRunning, false, 'non-loopback live URL must be rejected');
    assert.equal(info.liveUrl, null);
    assert.equal(info.available, true, 'falls back to static dashboard.html');
    assert.equal(info.mode, 'static');
    assert.equal(info.staticHtmlPath, path.join(dRoot, 'dashboard.html'));

    // Dead live-server.pid also falls back cleanly to static dashboard.html
    fs.writeFileSync(path.join(dRoot, 'live-server.url'), 'http://127.0.0.1:8765/?token=ok');
    const deadInfo = inspectDashboard(dRoot, { isPidAlive: () => false });
    assert.equal(deadInfo.liveRunning, false);
    assert.equal(deadInfo.mode, 'static');
  }

  console.log('agentmonitor tests: passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
