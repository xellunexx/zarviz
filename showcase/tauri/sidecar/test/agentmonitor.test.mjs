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
    const alivePids = new Set([5001, 5002, 5003, 5004, 5005, 5006]);
    const isPidAlive = (pid) => alivePids.has(Number(pid));

    // (a) Active healthy run
    const activeDir = writeFixtureRun(runsDir, 'agy-active', {
      meta: { agent: 'agy', displayName: 'Antigravity CLI', status: 'running', processId: 5001, runnerPid: 5001, startedAt: new Date(now - 95_000).toISOString() },
      stdout: '\x1b[36m---\x1b[0m\nAnalyzing overlay architecture\nRunning unit tests (12/14)...\n',
      mtimeMs: now - 10_000,
    });
    const rActive = inspectExternalRun(activeDir, JSON.parse(fs.readFileSync(path.join(activeDir, 'run.json'), 'utf8')), { now, isPidAlive });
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
    const rDone = inspectExternalRun(doneDir, JSON.parse(fs.readFileSync(path.join(doneDir, 'run.json'), 'utf8')), { now, isPidAlive });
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
    const rFail = inspectExternalRun(failDir, JSON.parse(fs.readFileSync(path.join(failDir, 'run.json'), 'utf8')), { now, isPidAlive });
    assert.equal(rFail.state, 'failed');
    assert.equal(rFail.active, false);
    assert.equal(rFail.needsAttention, true);
    assert.equal(rFail.attentionKind, 'failed');
    assert.equal(rFail.attentionSeverity, 'error');
    assert.match(rFail.evidence, /TypeError/);

    // (d) Exited-unread crash (status still "running" but PID dead, no DONE.txt)
    const unreadDir = writeFixtureRun(runsDir, 'agy-crashed', {
      meta: { agent: 'agy', displayName: 'Antigravity CLI', status: 'running', processId: 9999, runnerPid: 9998, startedAt: new Date(now - 2 * 3600_000).toISOString() },
      stderr: 'FATAL ERROR: Reached heap limit\n',
      mtimeMs: now - 90 * 60_000,
    });
    const rUnread = inspectExternalRun(unreadDir, JSON.parse(fs.readFileSync(path.join(unreadDir, 'run.json'), 'utf8')), { now, isPidAlive, processTable: [] });
    assert.equal(rUnread.state, 'failed');
    assert.equal(rUnread.effectiveStatus, 'exited-unread');
    assert.equal(rUnread.attentionKind, 'failed');
    assert.equal(rUnread.active, false);

    // Regression: a quiet Devin lane whose stdout is empty is still alive when its lane PROGRESS log moves.
    // The lane log lives beside the lane prompt, not inside the run dir.
    const laneDir = path.join(base, 'lane-progress');
    fs.mkdirSync(laneDir, { recursive: true });
    const promptFile = path.join(laneDir, 'PROMPT.txt');
    const progressFile = path.join(laneDir, 'PROGRESS-devin.log');
    fs.writeFileSync(promptFile, 'work the lane\n');
    fs.writeFileSync(progressFile, '04:00 still working\n');
    fs.utimesSync(progressFile, (now - 30_000) / 1000, (now - 30_000) / 1000);
    const progressDir = writeFixtureRun(runsDir, 'devin-progress', {
      meta: { agent: 'devin', displayName: 'Devin CLI', status: 'running', processId: 9101, runnerPid: 9100, promptFile, startedAt: new Date(now - 6 * 60_000).toISOString() },
      stdout: '',
      stderr: '',
      mtimeMs: now - 6 * 60_000,
    });
    const rProgressAlive = inspectExternalRun(progressDir, JSON.parse(fs.readFileSync(path.join(progressDir, 'run.json'), 'utf8')), { now, isPidAlive, processTable: [] });
    assert.equal(rProgressAlive.state, 'running', 'recent PROGRESS activity keeps a quiet lane alive');
    assert.equal(rProgressAlive.active, true);
    assert.equal(rProgressAlive.needsAttention, false);
    assert.equal(rProgressAlive.attentionKind, null);

    // Regression: a release build can be silent for ten minutes while cargo/npm/node descendants are still busy.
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
        { pid: 9201, ppid: 9200, name: 'devin.exe' },
        { pid: 9301, ppid: 9201, name: 'cargo.exe' },
        { pid: 9302, ppid: 9301, name: 'rustc.exe' },
      ],
    });
    assert.equal(rBuildAlive.state, 'running', 'busy descendants keep a quiet build alive');
    assert.equal(rBuildAlive.active, true);
    assert.equal(rBuildAlive.needsAttention, false);
    assert.equal(rBuildAlive.attentionKind, null);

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
    const rBlocked = inspectExternalRun(blockedDir, JSON.parse(fs.readFileSync(path.join(blockedDir, 'run.json'), 'utf8')), { now, isPidAlive });
    assert.equal(rBlocked.state, 'blocked');
    assert.equal(rBlocked.needsAttention, true);
    assert.equal(rBlocked.attentionKind, 'blocked');
    assert.match(rBlocked.evidence, /Need API secret/);

    const promptBlockedDir = writeFixtureRun(runsDir, 'codex-ask', {
      meta: { agent: 'codex', displayName: 'Codex CLI', status: 'running', processId: 5003, runnerPid: 5003, startedAt: new Date(now - 80_000).toISOString() },
      stdout: 'Preparing migration plan...\nWaiting for operator confirmation before running DDL [y/N]\n',
      mtimeMs: now - 5_000,
    });
    const rPromptBlocked = inspectExternalRun(promptBlockedDir, JSON.parse(fs.readFileSync(path.join(promptBlockedDir, 'run.json'), 'utf8')), { now, isPidAlive });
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
    const rStaleNoOut = inspectExternalRun(staleNoOutDir, JSON.parse(fs.readFileSync(path.join(staleNoOutDir, 'run.json'), 'utf8')), { now, isPidAlive });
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
    const rStaleIdle = inspectExternalRun(staleIdleDir, JSON.parse(fs.readFileSync(path.join(staleIdleDir, 'run.json'), 'utf8')), { now, isPidAlive });
    assert.equal(rStaleIdle.state, 'running');
    assert.equal(rStaleIdle.needsAttention, false);
    assert.equal(rStaleIdle.attentionKind, null);

    // (h) Quota / rate-limit evidence on running process AND on failed process
    const quotaLiveDir = writeFixtureRun(runsDir, 'agy-quota', {
      meta: { agent: 'agy', displayName: 'Antigravity CLI', status: 'running', processId: 5006, runnerPid: 5006, startedAt: new Date(now - 45_000).toISOString() },
      stderr: 'WARN provider returned HTTP 429 Too Many Requests; rate limit exceeded, retry-after: 60\n',
      mtimeMs: now - 3_000,
    });
    const rQuotaLive = inspectExternalRun(quotaLiveDir, JSON.parse(fs.readFileSync(path.join(quotaLiveDir, 'run.json'), 'utf8')), { now, isPidAlive });
    assert.equal(rQuotaLive.state, 'quota');
    assert.equal(rQuotaLive.active, true);
    assert.equal(rQuotaLive.needsAttention, true);
    assert.equal(rQuotaLive.attentionKind, 'quota');

    const timeoutDir = writeFixtureRun(runsDir, 'claude-timeout', {
      meta: { agent: 'claude', displayName: 'Claude Code', status: 'failed', processId: 9009, runnerPid: 9009, exitCode: 124, startedAt: new Date(now - 300_000).toISOString(), completedAt: new Date(now - 10_000).toISOString() },
      stderr: 'Command timed out after 180s (ETIMEDOUT)\n',
      mtimeMs: now - 10_000,
    });
    const rTimeout = inspectExternalRun(timeoutDir, JSON.parse(fs.readFileSync(path.join(timeoutDir, 'run.json'), 'utf8')), { now, isPidAlive });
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
