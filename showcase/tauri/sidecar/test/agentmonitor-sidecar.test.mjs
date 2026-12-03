// Real sidekick.mjs end-to-end check for the running-agents monitor & notifications lane:
// Spawns sidekick.mjs with a temp HOME, JARVIS_DATA_DIR, and fixture AGENTOPS_RUNS_DIR, verifies
// `agent_monitor` snapshots arrive on ui_ready, attention notifications deduplicate and acknowledge via
// `agent_monitor_ack`, external run folders remain strictly untouched (read-only), and newly completed
// runs emit a fresh `finished` notification on refresh. Run: npm test
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SIDEKICK = fileURLToPath(new URL('../sidekick.mjs', import.meta.url));
const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-mon-e2e-')));
const home = path.join(root, 'home');
const data = path.join(root, 'data');
const agentOpsRoot = path.join(root, 'agentops');
const runsDir = path.join(agentOpsRoot, 'runs');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(runsDir, { recursive: true });
fs.writeFileSync(path.join(agentOpsRoot, 'dashboard.html'), '<!doctype html><title>AgentOps</title>');

// Use our own live Node process PID so the sidecar sees these active fixtures as genuinely alive!
const livePid = process.pid;
const nowIso = (deltaMs = 0) => new Date(Date.now() + deltaMs).toISOString();

function makeRun(id, { meta = {}, stdout = '', stderr = '', blocked = null, done = null } = {}) {
  const dir = path.join(runsDir, id);
  fs.mkdirSync(dir, { recursive: true });
  const stdoutPath = path.join(dir, 'stdout.log');
  const stderrPath = path.join(dir, 'stderr.log');
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({
    runId: id,
    agent: 'agy',
    displayName: 'Antigravity CLI',
    status: 'running',
    createdAt: nowIso(-30_000),
    startedAt: nowIso(-29_000),
    projectDir: 'C:\\workspace\\demo',
    runDir: dir,
    stdoutPath,
    stderrPath,
    processId: livePid,
    runnerPid: livePid,
    exitCode: null,
    model: 'gemini-4-neon',
    ...meta,
  }, null, 2));
  fs.writeFileSync(stdoutPath, stdout);
  fs.writeFileSync(stderrPath, stderr);
  if (blocked != null) fs.writeFileSync(path.join(dir, 'BLOCKED.txt'), blocked);
  if (done != null) fs.writeFileSync(path.join(dir, 'DONE.txt'), done);
  return dir;
}

const activeRunDir = makeRun('agy-live-1', { stdout: 'Checking overlay hit rects...\n' });
makeRun('devin-blocked-1', { meta: { agent: 'devin', displayName: 'Devin CLI' }, blocked: 'Need approval for staging deploy\n' });
makeRun('codex-quota-1', { meta: { agent: 'codex', displayName: 'Codex CLI' }, stderr: 'HTTP 429 Too Many Requests: rate limit exceeded\n' });

const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  JARVIS_DATA_DIR: data,
  AGENTOPS_ROOT: agentOpsRoot,
  AGENTOPS_RUNS_DIR: runsDir,
  JARVIS_DEVIN: path.join(home, 'no-devin.cmd'),
};
for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$/.test(k)) delete env[k];

const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
let err = '', buf = '';
const out = [];
child.stderr.on('data', (d) => { err += d; });
child.stdout.on('data', (d) => {
  buf += d;
  for (let k; (k = buf.indexOf('\n')) >= 0; buf = buf.slice(k + 1)) {
    try { out.push(JSON.parse(buf.slice(0, k))); } catch {}
  }
});

const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
const monitors = () => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'agent_monitor').map((o) => o.msg);
const settle = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(pred, what) {
  for (let i = 0; i < 400; i++) { if (pred()) return; await settle(50); }
  assert.fail(`timed out waiting for ${what}\nstderr:\n${err.slice(-1500)}`);
}

try {
  send({ type: 'ui_ready' });
  await until(() => monitors().length >= 1, 'initial agent_monitor snapshot');
  const first = monitors().at(-1);
  assert.equal(first.summary.activeCount, 3, 'all 3 active fixture runs seen');
  assert.equal(first.summary.unreadCount, 2, 'blocked + throttled alerts are unread');
  assert.equal(first.dashboard.available, true, 'refreshing HTML dashboard detected');
  assert.equal(first.dashboard.mode, 'static');
  assert.equal(first.agents.find((a) => a.id === 'agy-live-1').state, 'running');
  assert.equal(first.agents.find((a) => a.id === 'devin-blocked-1').state, 'blocked');
  // A burst 429 on a live run is a limit that passes by itself (providercondition.mjs): throttled, not quota (3 Dec).
  assert.equal(first.agents.find((a) => a.id === 'codex-quota-1').state, 'throttled');
  assert.equal(first.agents.find((a) => a.id === 'codex-quota-1').condition.class, 'burst_rate_limit');

  // Acknowledge all -> unread drops to 0 and persists in Jarvis's own Data dir (never inside runsDir).
  const beforeAck = monitors().length;
  send({ type: 'agent_monitor_ack', all: true });
  await until(() => monitors().length > beforeAck && monitors().at(-1).summary.unreadCount === 0, 'ack all cleared unread alerts');
  const ackFile = path.join(data, 'Jarvis', 'Data', 'agent-monitor-state.json');
  await until(() => fs.existsSync(ackFile), 'ack state file persisted in Jarvis Data dir');
  assert.ok(!fs.existsSync(path.join(runsDir, 'agent-monitor-state.json')), 'never writes into external runsDir');

  // Transition active run to finished (DONE.txt) and refresh -> fresh finished notification emitted!
  fs.writeFileSync(path.join(activeRunDir, 'DONE.txt'), 'Finished cleanly with all tests green.\n');
  const beforeFinish = monitors().length;
  send({ type: 'agent_monitor_refresh' });
  await until(() => monitors().length > beforeFinish && monitors().at(-1).summary.unreadCount === 1, 'finished notification emitted');
  const afterFinish = monitors().at(-1);
  assert.equal(afterFinish.agents.find((a) => a.id === 'agy-live-1').state, 'finished');
  assert.equal(afterFinish.notifications.find((n) => !n.acknowledged).kind, 'finished');

  // The card's Retry is the operator's press, and only for a run that ended on a limit that passes by itself (3 Dec):
  // pressed on one that is still running, nothing is launched and the card says why.
  const beforeRetry = monitors().length;
  send({ type: 'agent_monitor_retry', id: 'codex-quota-1' });
  await until(() => monitors().length > beforeRetry && monitors().at(-1).agents.find((a) => a.id === 'codex-quota-1')?.retryNote, 'retry refusal shown on the card');
  const refused = monitors().at(-1).agents.find((a) => a.id === 'codex-quota-1');
  assert.match(refused.retryNote, /did not end on a limit that passes by itself/);
  assert.equal(refused.retriedAs, null);
  assert.equal(fs.readdirSync(runsDir).length, 3, 'no run was launched');

  console.log('agentmonitor sidecar tests: passed');
} finally {
  child.stdin.end();
  child.kill();
  await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
