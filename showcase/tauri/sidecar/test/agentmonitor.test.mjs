// Unified running-agents monitor and notifications lane (agentmonitor.mjs):
// Tests fixture AgentOps run metadata/logs across active, completed/finished, failed, exited-unread,
// blocked/needs-input, stale/no-output, timeout, and quota/rate-limit evidence; verifies strict read-only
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

// Round 3's cases run through check(): JARVIS_TEST_COLLECT=1 runs every one and prints which fail instead of stopping at
// the first, which is how this same file is shown red on the commit before the fix.
const collect = process.env.JARVIS_TEST_COLLECT === '1';
const outcome = {};
function check(name, fn) {
  try { fn(); outcome[name] = 'pass'; } catch (e) { outcome[name] = `FAIL ${String(e?.message ?? e).split('\n')[0].slice(0, 200)}`; if (!collect) throw e; }
}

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
      meta: { agent: 'agy', displayName: 'Antigravity CLI', status: 'running', processId: 9999, runnerPid: 9998, startedAt: new Date(now - 120_000).toISOString() },
      stderr: 'FATAL ERROR: Reached heap limit\n',
      mtimeMs: now - 30_000,
    });
    const rUnread = inspectExternalRun(unreadDir, JSON.parse(fs.readFileSync(path.join(unreadDir, 'run.json'), 'utf8')), { now, isPidAlive });
    assert.equal(rUnread.state, 'failed');
    assert.equal(rUnread.effectiveStatus, 'exited-unread');
    assert.equal(rUnread.attentionKind, 'failed');
    assert.equal(rUnread.active, false);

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

    // (f) A live run with 0-byte pipes and no other work signal: progress NOT MEASURED, never "stale" (3 Dec: four
    // Devin lanes worked 20 minutes with 0-byte stdout). The legacy switch still gives the old verdict, for rollback.
    const staleNoOutDir = writeFixtureRun(runsDir, 'devin-silent', {
      meta: { agent: 'devin', displayName: 'Devin CLI', status: 'running', processId: 5004, runnerPid: 5004, startedAt: new Date(now - 6 * 60_000).toISOString() },
      stdout: '',
      stderr: '',
      mtimeMs: now - 6 * 60_000,
    });
    const silentMeta = JSON.parse(fs.readFileSync(path.join(staleNoOutDir, 'run.json'), 'utf8'));
    const rStaleNoOut = inspectExternalRun(staleNoOutDir, silentMeta, { now, isPidAlive });
    assert.equal(rStaleNoOut.state, 'running');
    assert.equal(rStaleNoOut.active, true);
    assert.equal(rStaleNoOut.needsAttention, false);
    assert.equal(rStaleNoOut.attentionKind, null);
    assert.equal(rStaleNoOut.progressMeasured, false);
    assert.match(rStaleNoOut.evidence, /progress not measured/);
    assert.equal(rStaleNoOut.lastActivityAt <= now - 6 * 60_000 + 1000, true, 'last activity is evidence time, never the look');
    const rLegacySilent = inspectExternalRun(staleNoOutDir, silentMeta, { now, isPidAlive, measuredStale: false });
    assert.equal(rLegacySilent.state, 'stale', 'rollback switch keeps the old rule');
    assert.match(rLegacySilent.evidence, /No output for 6m/);
    // The same silent pipes, but the vendor's own log advanced 20 s ago: running, work measured there.
    const rVendor = inspectExternalRun(staleNoOutDir, silentMeta, { now, isPidAlive, evidence: [{ channel: 'vendor-log', at: now - 20_000 }] });
    assert.equal(rVendor.state, 'running');
    assert.equal(rVendor.progressChannel, 'vendor-log');
    assert.match(rVendor.evidence, /work measured on vendor-log/);
    // …and a vendor log silent for 11 minutes is measured lack of work: stale.
    const rVendorIdle = inspectExternalRun(staleNoOutDir, { ...silentMeta, startedAt: new Date(now - 15 * 60_000).toISOString() }, { now, isPidAlive, evidence: [{ channel: 'vendor-log', at: now - 11 * 60_000 }] });
    assert.equal(rVendorIdle.state, 'stale');
    assert.match(rVendorIdle.evidence, /No measured progress since .* \(last on vendor-log\)/);

    // (g) Stale / idle run (had output, then silent past staleIdleMs): measured lack of work.
    const staleIdleDir = writeFixtureRun(runsDir, 'agy-idle', {
      meta: { agent: 'agy', displayName: 'Antigravity CLI', status: 'running', processId: 5005, runnerPid: 5005, startedAt: new Date(now - 15 * 60_000).toISOString() },
      stdout: 'Starting long build...\n',
      mtimeMs: now - 11 * 60_000,
    });
    const rStaleIdle = inspectExternalRun(staleIdleDir, JSON.parse(fs.readFileSync(path.join(staleIdleDir, 'run.json'), 'utf8')), { now, isPidAlive });
    assert.equal(rStaleIdle.state, 'stale');
    assert.equal(rStaleIdle.attentionKind, 'stale');
    assert.match(rStaleIdle.evidence, /No measured progress since .* \(last on stdout\)/);

    // (h) A burst rate limit on a running process: throttled (it passes by itself), never quota; current until its
    // reset (60 s after the line was written) or newer work. The legacy switch still says quota.
    const quotaLiveDir = writeFixtureRun(runsDir, 'agy-quota', {
      meta: { agent: 'agy', displayName: 'Antigravity CLI', status: 'running', processId: 5006, runnerPid: 5006, startedAt: new Date(now - 45_000).toISOString() },
      stderr: 'WARN provider returned HTTP 429 Too Many Requests; rate limit exceeded, retry-after: 60\n',
      mtimeMs: now - 3_000,
    });
    const quotaMeta = JSON.parse(fs.readFileSync(path.join(quotaLiveDir, 'run.json'), 'utf8'));
    const rQuotaLive = inspectExternalRun(quotaLiveDir, quotaMeta, { now, isPidAlive });
    assert.equal(rQuotaLive.state, 'throttled');
    assert.equal(rQuotaLive.active, true);
    assert.equal(rQuotaLive.needsAttention, true);
    assert.equal(rQuotaLive.attentionKind, 'throttled');
    assert.equal(rQuotaLive.condition.class, 'burst_rate_limit');
    assert.equal(rQuotaLive.condition.resetAt, now - 3_000 + 60_000);
    assert.equal(inspectExternalRun(quotaLiveDir, quotaMeta, { now: now + 60_000, isPidAlive }).state, 'running', 'its reset passed: no longer current');
    assert.equal(inspectExternalRun(quotaLiveDir, quotaMeta, { now, isPidAlive, evidence: [{ channel: 'vendor-log', at: now }] }).state, 'running', 'newer work supersedes it');
    assert.equal(inspectExternalRun(quotaLiveDir, quotaMeta, { now, isPidAlive, conditions: false }).state, 'quota', 'rollback switch keeps the old verdict');
    // A hard quota (billing) on a running process stays quota.
    const hardDir = writeFixtureRun(runsDir, 'codex-billing', {
      meta: { agent: 'codex', displayName: 'Codex CLI', status: 'running', processId: 5007, runnerPid: 5007, startedAt: new Date(now - 45_000).toISOString() },
      stderr: 'ERROR: You exceeded your current quota, please check your plan and billing details (insufficient_quota)\n',
      mtimeMs: now - 3_000,
    });
    const rHard = inspectExternalRun(hardDir, JSON.parse(fs.readFileSync(path.join(hardDir, 'run.json'), 'utf8')), { now, isPidAlive });
    assert.equal(rHard.state, 'quota');
    assert.equal(rHard.condition.class, 'hard_quota');

    // (h2) Independent review, 3 Dec: every log line has its own observation. The reviewer's probes, as they ran:
    // an error followed by newer work in the same file read "quota" while the lane kept working (the file's time was
    // taken as the error's), and a line's own time stamp was read as the provider's reset time, so a real quota
    // alone read "reset-passed" and the card said running.
    alivePids.add(5011);
    const iso = (t) => new Date(t).toISOString();
    const sameFile = (id, stdout) => {
      const d = writeFixtureRun(runsDir, id, { meta: { agent: 'devin-test', status: 'running', processId: 5011, runnerPid: 5011, startedAt: iso(now - 3_600_000) }, stdout, mtimeMs: now - 1_000 });
      return inspectExternalRun(d, JSON.parse(fs.readFileSync(path.join(d, 'run.json'), 'utf8')), { now, isPidAlive });
    };
    const QUOTA_LINE = 'Error: You have exceeded your current quota, please check your plan and billing details (insufficient_quota)';
    const p1 = sameFile('rev-probe1', `${QUOTA_LINE}\nnewer normal work output after the error\nstill working and writing output\n`);
    assert.deepEqual([p1.state, p1.attentionKind, p1.condition?.status], ['running', null, 'superseded'], 'newer work in the same file clears it');
    const p2 = sameFile('rev-probe2', `${iso(now - 21 * 60_000)} ${QUOTA_LINE}\n${iso(now - 60_000)} newer normal work output after the error\n`);
    assert.deepEqual([p2.state, p2.condition?.status, p2.condition?.resetAt, p2.condition?.observedAt], ['running', 'superseded', null, now - 21 * 60_000], 'running because newer work came, not because a made-up reset passed');
    const p3 = sameFile('rev-probe3', `${iso(now - 21 * 60_000)} Error: You have exceeded your current quota (insufficient_quota). Please try again after checking your plan.\n`);
    assert.deepEqual([p3.state, p3.attentionKind, p3.condition?.status, p3.condition?.resetAt], ['quota', 'quota', 'current-reset-unmeasured', null], 'a quota alone stays quota: its own stamp is not its reset');
    // (h3) Re-review, 3 Dec: the error's own report lines are not recovery, and a clock time that says when the failure
    // happened is not a reset. The re-reviewer's probes, as they ran; real output after the report still supersedes.
    const r1 = sameFile('rr-header', 'Error: 429 Too Many Requests\nRetry-After: 45\n');
    assert.deepEqual([r1.state, r1.condition?.class], ['throttled', 'burst_rate_limit'], 'Retry-After is the error\'s header, not work');
    const r2 = sameFile('rr-brace', 'Error: 429 Too Many Requests\n{\n"errorKind": "rate_limit",\n"retryable": true\n}\n');
    assert.deepEqual([r2.state, r2.condition?.status], ['throttled', 'current-reset-unmeasured'], 'a brace on its own line is the error\'s JSON');
    const r3 = sameFile('rr-prose', 'Error: You have exceeded your current quota.\nPlease check your plan and billing details.\n');
    assert.deepEqual([r3.state, r3.condition?.status], ['quota', 'current-reset-unmeasured'], "the provider's own advice is the error's");
    const r4 = sameFile('rr-prose-then-work', 'Error: You have exceeded your current quota.\nPlease check your plan and billing details.\nnewer normal work output\n');
    assert.deepEqual([r4.state, r4.condition?.status], ['running', 'superseded'], 'real output after the whole report supersedes it');
    const r5 = sameFile('rr-happened', `${iso(now - 5 * 60_000)} Error: You have exceeded your current quota (insufficient_quota). The failure happened at ${iso(now - 3_600_000).slice(11, 16)} UTC; contact support.\n`);
    assert.deepEqual([r5.state, r5.condition?.status, r5.condition?.resetAt], ['quota', 'current-reset-unmeasured', null], 'when it happened is not when it resets');
    const p4 = sameFile('rev-probe4', `${QUOTA_LINE}\n`);
    assert.deepEqual([p4.state, p4.condition?.observedAt], ['quota', now - 1_000], 'the last thing written: the file\'s time is its time');

    // (h4) Round 3 (round3-verdict.md; DESIGN-ROUND3.md §7): the monitor reads provider-error EVENTS, rebuilt from the
    // whole retained tail of both pipes, and a live run and an ended one are judged by the same function.
    alivePids.add(5011);
    const text = (lines) => `${lines.join('\n')}\n`;
    const pipes = (id, { stdout = '', stderr = '', stdoutAt = now - 1_000, stderrAt = now - 1_000, alive = true, at = now, opts = {} } = {}) => {
      const pid = alive ? 5011 : 9911;
      const d = writeFixtureRun(runsDir, id, { meta: { agent: 'devin-test', status: 'running', processId: pid, runnerPid: pid, startedAt: iso(now - 3_600_000) }, stdout, stderr });
      fs.utimesSync(path.join(d, 'stdout.log'), stdoutAt / 1000, stdoutAt / 1000);
      fs.utimesSync(path.join(d, 'stderr.log'), stderrAt / 1000, stderrAt / 1000);
      return inspectExternalRun(d, JSON.parse(fs.readFileSync(path.join(d, 'run.json'), 'utf8')), { now: at, isPidAlive, ...opts });
    };
    const view = (r) => [r.state, r.attentionKind, r.condition?.class ?? null, r.condition?.status ?? null];
    const E429 = 'Error: 429 Too Many Requests';
    const QHEAD = 'Error: You have exceeded your current quota.';
    const WORK = 'wrote output file and continued tests';
    const ADVICE = ['Please check your plan and billing details.', 'Visit https://example.com/billing for help.', 'Your account subscription is currently out of credits.', 'Contact support if this continues.', 'Documentation: https://example.com/docs/quotas', 'Upgrade your plan for more usage.', 'For more information, read the billing documentation.'];
    const JSON7 = [E429, '{', '"errorKind": "rate_limit",', '"retryable": true,', '"message": "slow down",', '"requestId": "abc"', '}'];

    // Break 1: a report longer than a fixed slice of lines no longer vanishes.
    check('b1 control: a 3-line quota report surfaces', () => assert.deepEqual(view(pipes('r3-short', { stdout: text([QHEAD, ...ADVICE.slice(0, 2)]) })), ['quota', 'quota', 'hard_quota', 'current-reset-unmeasured']));
    check('b1 a quota report of 8 lines, no work after it, surfaces', () => assert.deepEqual(view(pipes('r3-long8', { stdout: text([QHEAD, ...ADVICE]) })), ['quota', 'quota', 'hard_quota', 'current-reset-unmeasured']));
    check('b1 a quota report of 14 lines surfaces', () => assert.deepEqual(view(pipes('r3-long14', { stdout: text([QHEAD, ...ADVICE, ...ADVICE.map((x) => `${x} Again.`).slice(0, 6)]) })), ['quota', 'quota', 'hard_quota', 'current-reset-unmeasured']));
    check('b1 a 429 with a 6-line JSON body surfaces as throttled', () => assert.deepEqual(view(pipes('r3-json7', { stdout: text(JSON7) })), ['throttled', 'throttled', 'burst_rate_limit', 'current-reset-unmeasured']));
    check('b1 control: work after that JSON body supersedes it', () => assert.deepEqual(view(pipes('r3-json7work', { stdout: text([...JSON7, WORK]) })), ['running', null, 'burst_rate_limit', 'superseded']));
    const frames = (n) => Array.from({ length: n }, (_, i) => `    at step${i} (C:\\agent\\node_modules\\pkg\\lib\\file${i}.js:${i + 1}:5)`);
    check('b1 a header that lies before the 32 KiB window is found by reading back', () => {
      const r = pipes('r3-backread', { stderr: text([E429, ...frames(900)]) });
      assert.ok(r.stderrBytes > 40 * 1024, 'the report is longer than the window');
      assert.deepEqual(view(r), ['throttled', 'throttled', 'burst_rate_limit', 'current-reset-unmeasured']);
    });
    check('b1 a report cut beyond the read-back cap: no condition from it, and it is not work', () => {
      const cut = pipes('r3-cut', { stderr: text([QHEAD, ...frames(6000)]) });
      assert.ok(cut.stderrBytes > 256 * 1024);
      assert.deepEqual(view(cut), ['running', null, null, null], 'its header was not found: said as no condition, never guessed');
      const cross = pipes('r3-cut-cross', { stdout: text([QHEAD]), stdoutAt: now - 60_000, stderr: text([E429, ...frames(6000)]), stderrAt: now - 1_000 });
      assert.deepEqual(view(cross), ['quota', 'quota', 'hard_quota', 'current-reset-unmeasured'], 'a headless body written later on the other pipe is not recovery');
    });

    // Break 2: a continuation on the other pipe is the error's, whatever the gap between the two flushes.
    const T = now - 120_000;
    for (const [name, delta] of [['in the same second', 0], ['1 s later', 1_000], ['3 s later', 3_000]]) {
      check(`b2 a reset field flushed on stdout ${name} is joined to the error on stderr`, () => {
        const r = pipes(`r3-split-${delta}`, { stderr: text([E429]), stderrAt: T, stdout: text(['Retry-After: 45']), stdoutAt: T + delta, at: T + 10_000 });
        assert.deepEqual([...view(r), r.condition?.resetBasis, r.condition?.resetAt, r.condition?.joined], ['throttled', 'throttled', 'burst_rate_limit', 'current', 'relative', T + 45_000, 'stdout']);
      });
    }
    check('b2 the same field flushed 4 minutes later is still the error\'s: its reset is measured from the header', () => {
      const short = pipes('r3-split-4m', { stderr: text([E429]), stderrAt: now - 300_000, stdout: text(['Retry-After: 45']), stdoutAt: now - 60_000 });
      assert.deepEqual([short.condition?.status, short.condition?.resetBasis, short.condition?.resetAt], ['reset-passed', 'relative', now - 300_000 + 45_000], 'not "superseded": the 45 s, counted from the header, are over');
      const long = pipes('r3-split-4m-600', { stderr: text([E429]), stderrAt: now - 300_000, stdout: text(['Retry-After: 600']), stdoutAt: now - 60_000 });
      assert.deepEqual([...view(long), long.condition?.resetAt], ['throttled', 'throttled', 'burst_rate_limit', 'current', now - 300_000 + 600_000]);
    });
    check('b2 a JSON continuation on stdout, 4 minutes later, is the error\'s', () => {
      const r = pipes('r3-split-json', { stderr: text([E429]), stderrAt: now - 300_000, stdout: text(['{', '"errorKind": "rate_limit",', '"retryable": true', '}']), stdoutAt: now - 60_000 });
      assert.deepEqual([...view(r), r.condition?.retryableSource], ['throttled', 'throttled', 'burst_rate_limit', 'current-reset-unmeasured', 'vendor']);
    });
    check('b2 a bare prompt on the other pipe, 3 s later, is not recovery', () => assert.deepEqual(view(pipes('r3-split-prompt', { stderr: text([QHEAD]), stderrAt: T, stdout: text(['PS C:\\lab\\jbuz>']), stdoutAt: T + 3_000, at: T + 10_000 })), ['quota', 'quota', 'hard_quota', 'current-reset-unmeasured']));
    check('b2 control: real work on the other pipe, 3 s later, supersedes', () => assert.deepEqual(view(pipes('r3-split-work', { stderr: text([QHEAD]), stderrAt: T, stdout: text([WORK]), stdoutAt: T + 3_000, at: T + 10_000 })), ['running', null, 'hard_quota', 'superseded']));
    check('b2 work then a heartbeat on the other pipe, unstamped: the work\'s order is not measured', () => assert.deepEqual(view(pipes('r3-split-work-beat', { stderr: text([QHEAD]), stderrAt: T, stdout: text([WORK, 'heartbeat: lane still alive']), stdoutAt: T + 3_000, at: T + 10_000 })), ['quota', 'quota', 'hard_quota', 'current-reset-unmeasured']));
    check('b2 both pipes stamped: work stamped 10 s after the error supersedes it', () => assert.deepEqual(view(pipes('r3-stamped-after', { stderr: text([`${iso(T)} ${E429}`]), stdout: text([`${iso(T + 10_000)} ${WORK}`]) })), ['running', null, 'burst_rate_limit', 'superseded']));
    check('b2 both pipes stamped: work stamped before the error does not, whenever its file was flushed', () => assert.deepEqual(view(pipes('r3-stamped-before', { stderr: text([`${iso(T)} ${E429}`]), stderrAt: T, stdout: text([`${iso(T - 10_000)} ${WORK}`]), stdoutAt: now - 1_000 })), ['throttled', 'throttled', 'burst_rate_limit', 'current-reset-unmeasured']));
    check('b2 two errors on stderr and a lone field on stdout: the field is attributed to neither, and is not work', () => {
      const r = pipes('r3-split-two', { stderr: text([E429, '', 'Error: 503 Service Unavailable']), stderrAt: T, stdout: text(['Retry-After: 45']), stdoutAt: T + 3_000, at: T + 10_000 });
      assert.deepEqual([...view(r), r.condition?.resetBasis, r.condition?.joined], ['throttled', 'throttled', 'capacity_overload', 'current-reset-unmeasured', null, null]);
    });

    // Break 3: noise after the error is neither its continuation nor recovery.
    check('b3 a bare prompt after a quota', () => assert.deepEqual(view(pipes('r3-prompt', { stdout: text([QUOTA_LINE, 'PS C:\\lab\\jbuz>']) })), ['quota', 'quota', 'hard_quota', 'current-reset-unmeasured']));
    check('b3 a heartbeat after a quota', () => assert.deepEqual(view(pipes('r3-heartbeat', { stdout: text([QUOTA_LINE, 'heartbeat: lane still alive']) })), ['quota', 'quota', 'hard_quota', 'current-reset-unmeasured']));
    check('b3 periodic liveness lines (the measured apex shape) after a stamped quota', () => {
      const beat = (n) => `[${iso(T + n * 30_000)}] HEARTBEAT OK: http=200 pid=51788 uptime=${n * 30}s port=8765`;
      const r = pipes('r3-apex-beats', { stdout: text([`[${iso(T)}] ${QUOTA_LINE}`, beat(1), beat(2), beat(3)]) });
      assert.deepEqual([...view(r), r.condition?.observedAt], ['quota', 'quota', 'hard_quota', 'current-reset-unmeasured', T]);
    });
    check('b3 control: a punctuation rule after a quota', () => assert.deepEqual(view(pipes('r3-rule', { stdout: text([QUOTA_LINE, '────────────']) })), ['quota', 'quota', 'hard_quota', 'current-reset-unmeasured']));
    check('b3 control: a heartbeat, then real work', () => assert.deepEqual(view(pipes('r3-beat-work', { stdout: text([QUOTA_LINE, 'heartbeat: lane still alive', WORK]) })), ['running', null, 'hard_quota', 'superseded']));

    // Break 4: a time that says when something happened is not when the limit resets.
    for (const [name, tail] of [['a failed attempt', 'The retry attempt at 06:30 UTC failed; contact support.'], ['retried until', 'We retried until 06:30 UTC and then gave up.'], ['a check that found', 'Reset check at 06:30 UTC found quota still exhausted.']]) {
      check(`b4 ${name}: the quota stays, with no reset`, () => {
        const at = Date.parse('2026-12-03T07:05:00Z');
        const r = pipes(`r3-reset-${name.replace(/\W+/g, '-')}`, { stdout: text([`Error: You have exceeded your current quota (insufficient_quota). ${tail}`]), stdoutAt: at - 300_000, at });
        assert.deepEqual([...view(r), r.condition?.resetAt], ['quota', 'quota', 'hard_quota', 'current-reset-unmeasured', null]);
      });
    }
    check('b4 control: a stated future reset is read', () => {
      const at = Date.parse('2026-12-03T07:05:00Z');
      const r = pipes('r3-reset-future', { stdout: text(['Error: You have exceeded your current quota (insufficient_quota). It resets at 15:00 UTC.']), stdoutAt: at - 300_000, at });
      assert.deepEqual([...view(r), r.condition?.resetAt], ['quota', 'quota', 'hard_quota', 'current', Date.parse('2026-12-03T15:00:00Z')]);
    });

    // One judgement for a run that ended, too (the end path read 14 lines of each pipe alone).
    check('ended run: a 20-line quota report that ended it is found', () => {
      const r = pipes('r3-ended-long', { alive: false, stdout: text([QHEAD, ...ADVICE, ...ADVICE.map((x) => `${x} Again.`), ...ADVICE.slice(0, 5).map((x) => `${x} Once more.`)]) });
      assert.deepEqual([r.state, r.effectiveStatus, r.attentionKind, r.condition?.class], ['quota', 'exited-unread', 'quota', 'hard_quota']);
    });
    check('ended run: a reset field on the other pipe is joined, so when to retry is measured', () => {
      const r = pipes('r3-ended-split', { alive: false, stderr: text([E429]), stderrAt: T, stdout: text(['Retry-After: 45']), stdoutAt: T + 3_000 });
      assert.deepEqual([r.state, r.attentionKind, r.retryable, r.retryAt, r.condition?.end, r.condition?.joined], ['failed', 'throttled', true, T + 45_000, 'closed', 'stdout']);
    });
    check('ended run, control: work written after the error means the error did not end it', () => {
      const r = pipes('r3-ended-work', { alive: false, stdout: text([E429, WORK]) });
      assert.deepEqual([r.state, r.attentionKind, r.condition], ['failed', 'failed', null]);
    });
    check('rollback: eventReconstruction off reads the last six lines of each pipe, as before', () => {
      assert.deepEqual(view(pipes('r3-long8-off', { stdout: text([QHEAD, ...ADVICE]), opts: { eventReconstruction: false } })), ['running', null, null, null]);
      assert.deepEqual(view(pipes('r3-short-off', { stdout: text([QHEAD, ...ADVICE.slice(0, 2)]), opts: { eventReconstruction: false } })), ['quota', 'quota', 'hard_quota', 'current-reset-unmeasured']);
    });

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

    // Active run that printed one line 30 s ago (a measured work channel) -> NOT stale yet
    const runDir = writeFixtureRun(runsDir, 'live-run-1', {
      meta: { agent: 'agy', displayName: 'Antigravity CLI', status: 'running', processId: 6001, runnerPid: 6001, startedAt: new Date(clock - 30_000).toISOString() },
      stdout: 'Booting agent...\n',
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
      staleNoOutputMs: 5 * 60_000,
      staleIdleMs: 10 * 60_000,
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

    // Advance the clock past staleIdleMs with no channel advancing -> measured lack of work: STALE, 1 notification.
    clock += 10 * 60_000;
    const sStale1 = mon.poll();
    assert.equal(sStale1.summary.unreadCount, 1);
    assert.equal(emittedEvents.length, 1);
    assert.equal(emittedEvents[0].kind, 'stale');
    assert.equal(mon.pendingNews().length, 1, 'stale event is available internally to Jarvis');

    // Poll again 2 minutes later while still stale (duration ticks from 6m to 8m): MUST DEDUPE!
    clock += 2 * 60_000;
    const sStale2 = mon.poll();
    assert.equal(sStale2.summary.unreadCount, 1, 'still 1 deduped stale alert');
    assert.equal(emittedEvents.length, 1, 'must NOT emit duplicate stale notification as elapsed minutes tick');

    // Operator acknowledges the stale alert -> unreadCount becomes 0 and stays 0 on further polls!
    const ackRes = mon.acknowledge({ id: emittedEvents[0].id });
    assert.equal(ackRes.acknowledged, 1);
    assert.equal(ackRes.unreadCount, 0);
    clock += 60_000;
    const sAfterAck = mon.poll();
    assert.equal(sAfterAck.summary.unreadCount, 0, 'acknowledged stale alert must not re-blink');
    assert.equal(emittedEvents.length, 1);

    // Reload a fresh monitor pointing to the same stateFile -> acknowledgement persists!
    const mon2 = createAgentMonitor({
      runsDir,
      agentOpsRoot: root,
      stateFile,
      isPidAlive,
      now: () => clock,
      staleNoOutputMs: 5 * 60_000,
    });
    const sReload = mon2.poll();
    assert.equal(sReload.summary.unreadCount, 0, 'acknowledged alert stays acknowledged across restarts');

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
    assert.equal(emittedEvents.length, 2);
    assert.equal(emittedEvents[1].kind, 'finished');

    // Runner subsequently updates run.json to status: completed -> MUST NOT emit a second finished alert!
    const metaFin = JSON.parse(fs.readFileSync(path.join(runDir, 'run.json'), 'utf8'));
    metaFin.status = 'completed';
    metaFin.exitCode = 0;
    metaFin.completedAt = new Date(clock + 1000).toISOString();
    fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify(metaFin, null, 2));
    clock += 2000;
    const sFin2 = mon.poll();
    assert.equal(sFin2.summary.unreadCount, 1, 'DONE.txt + status=completed must dedupe to one finished alert');
    assert.equal(emittedEvents.length, 2);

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
    internal.push({
      id: 'a3', title: 'Billing run', type: 'researcher', state: 'failed',
      started: clock - 60_000, ended: clock - 5_000, workMs: 55_000,
      reason: 'Error: You exceeded your current quota, please check your plan and billing details (insufficient_quota)',
      dir: path.join(tmp, 'internal-a3'),
    });
    // A working agent whose own plan line talks about quotas (aqpk, 3 Dec) is working, not "quota".
    internal.push({
      id: 'a4', title: 'Audit quota contradiction', type: 'researcher', state: 'working',
      started: clock - 60_000, lastEventAt: clock - 1_000, workMs: 59_000, step: 'Reporting the proven quota mechanism',
      dir: path.join(tmp, 'internal-a4'),
    });
    const sMerged = mon.poll();
    const a1 = sMerged.agents.find((x) => x.id === 'a1');
    const a2 = sMerged.agents.find((x) => x.id === 'a2');
    const a3 = sMerged.agents.find((x) => x.id === 'a3');
    const a4 = sMerged.agents.find((x) => x.id === 'a4');
    assert.equal(a1.source, 'internal');
    assert.equal(a1.state, 'waiting');
    assert.equal(a1.canAnswer, true);
    assert.equal(a1.canStop, true);
    assert.equal(a2.state, 'failed', 'a burst limit ended it: failed, retryable');
    assert.equal(a2.attentionKind, 'throttled');
    assert.equal(a2.retryable, true);
    assert.equal(a2.condition.class, 'burst_rate_limit');
    assert.equal(a3.state, 'quota', 'a billing stop is a hard quota');
    assert.equal(a4.state, 'running');
    assert.equal(a4.lastActivityAt, clock - 1_000, 'its last event, not the time of the look');
    // Internal throttled/quota failures surface in pendingNews while internal done/failed/waiting stay owned by agents.news()
    assert.ok(mon.pendingNews().some((n) => n.agentId === 'a2' && n.kind === 'throttled'));
    assert.ok(mon.pendingNews().some((n) => n.agentId === 'a3' && n.kind === 'quota'));
    assert.ok(!mon.pendingNews().some((n) => n.agentId === 'a1'), 'internal ask is not double-announced with agents.news()');

    // Ack all clears every unread notification cleanly.
    const allRes = mon.acknowledge({ all: true });
    assert.equal(allRes.unreadCount, 0);
    assert.equal(mon.snapshot().summary.unreadCount, 0);

    // newsText formatting check for new event kinds
    const formatted = newsText([
      { id: 'e1', title: 'Devin', type: 'external · devin', kind: 'blocked', evidence: 'Need staging key' },
      { id: 'e2', title: 'Codex', type: 'external · codex', kind: 'quota', evidence: '429 rate limit exceeded' },
      { id: 'e3', title: 'Antigravity', type: 'external · agy', kind: 'stale', evidence: 'No output for 6m' },
      { id: 'e4', title: 'Claude', type: 'external · claude', kind: 'timeout', evidence: 'ETIMEDOUT' },
      { id: 'e5', title: 'Devin', type: 'external · devin', kind: 'throttled', evidence: 'rate-limited (a short burst limit), retryable; resets ~07:36:00 UTC' },
    ], 'Alex');
    assert.match(formatted, /hit a limit that passes by itself \(not quota\): rate-limited \(a short burst limit\), retryable; resets ~07:36:00 UTC/);
    assert.match(formatted, /blocked \/ needs input: Need staging key/);
    assert.match(formatted, /hit quota\/rate limit: 429 rate limit exceeded/);
    assert.match(formatted, /appears stale \(no recent output\): No output for 6m/);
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

  if (collect) {
    console.log(JSON.stringify(outcome, null, 1));
    if (Object.values(outcome).some((v) => v !== 'pass')) process.exitCode = 1;
  }
  console.log('agentmonitor tests: passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
