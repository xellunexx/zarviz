// Real sidekick.mjs end-to-end check for the running-agents monitor & notifications lane:
// Spawns sidekick.mjs with a temp HOME and JARVIS_DATA_DIR and fixture runs in Jarvis's own AgentOps state
// (<data>/Jarvis/Data/agentops/runs), verifies `agent_monitor` snapshots arrive on ui_ready, the rows are Jarvis
// AgentOps sessions, a foreign AgentOps folder named by the old environment variables is not watched, there is no
// dashboard, attention notifications deduplicate and acknowledge via `agent_monitor_ack`, newly completed runs emit
// a fresh `finished` notification on refresh, and a Stop from the box goes to the embedded controller, which ends
// nothing it cannot prove to be the run's own process. Run: npm test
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
const dataDir = path.join(data, 'Jarvis', 'Data');
const stateRoot = path.join(dataDir, 'agentops');
const runsDir = path.join(stateRoot, 'runs');
// A foreign AgentOps folder, as the monitor used to watch (~/agentops): a run and a dashboard file. Not Jarvis's.
const foreignRoot = path.join(root, 'foreign-agentops');
const foreignRuns = path.join(foreignRoot, 'runs');
fs.mkdirSync(home, { recursive: true });
fs.mkdirSync(runsDir, { recursive: true });
fs.mkdirSync(path.join(foreignRuns, 'foreign-run-1'), { recursive: true });
fs.writeFileSync(path.join(foreignRoot, 'dashboard.html'), '<!doctype html><title>AgentOps</title>');
fs.writeFileSync(path.join(stateRoot, 'dashboard.html'), '<!doctype html><title>AgentOps</title>');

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
fs.writeFileSync(path.join(foreignRuns, 'foreign-run-1', 'run.json'), JSON.stringify({ runId: 'foreign-run-1', agent: 'agy', status: 'running', processId: livePid, runnerPid: livePid, startedAt: nowIso(-10_000) }));
makeRun('devin-blocked-1', { meta: { agent: 'devin', displayName: 'Devin CLI' }, blocked: 'Need approval for staging deploy\n' });
makeRun('codex-quota-1', { meta: { agent: 'codex', displayName: 'Codex CLI' }, stderr: 'HTTP 429 Too Many Requests: rate limit exceeded\n' });

const env = {
  ...process.env,
  HOME: home,
  USERPROFILE: home,
  JARVIS_DATA_DIR: data,
  AGENTOPS_ROOT: foreignRoot,
  AGENTOPS_RUNS_DIR: foreignRuns,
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
  assert.equal(first.summary.unreadCount, 2, 'blocked + quota alerts are unread');
  assert.equal(first.dashboard, undefined, 'no dashboard block, even with dashboard files lying around');
  assert.ok(!first.agents.some((a) => a.id === 'foreign-run-1'), 'a foreign AgentOps folder is not watched');
  assert.ok(first.agents.every((a) => a.source === 'agentops' && a.lane.startsWith('Jarvis AgentOps · ')), 'rows are Jarvis AgentOps sessions');
  if (process.platform !== 'win32') assert.ok(first.agents.every((a) => a.canStop === false), 'no stop where the controller cannot run');
  assert.equal(first.agents.find((a) => a.id === 'agy-live-1').state, 'running');
  assert.equal(first.agents.find((a) => a.id === 'devin-blocked-1').state, 'blocked');
  assert.equal(first.agents.find((a) => a.id === 'codex-quota-1').state, 'quota');

  // Acknowledge all -> unread drops to 0 and persists in Jarvis's own Data dir (never inside runsDir).
  const beforeAck = monitors().length;
  send({ type: 'agent_monitor_ack', all: true });
  await until(() => monitors().length > beforeAck && monitors().at(-1).summary.unreadCount === 0, 'ack all cleared unread alerts');
  const ackFile = path.join(dataDir, 'agent-monitor-state.json');
  await until(() => fs.existsSync(ackFile), 'ack state file persisted in Jarvis Data dir');
  assert.ok(!fs.existsSync(path.join(runsDir, 'agent-monitor-state.json')), 'the monitor never writes into the runs folder');

  // Transition active run to finished (DONE.txt) and refresh -> fresh finished notification emitted!
  fs.writeFileSync(path.join(activeRunDir, 'DONE.txt'), 'Finished cleanly with all tests green.\n');
  const beforeFinish = monitors().length;
  send({ type: 'agent_monitor_refresh' });
  await until(() => monitors().length > beforeFinish && monitors().at(-1).summary.unreadCount === 1, 'finished notification emitted');
  const afterFinish = monitors().at(-1);
  assert.equal(afterFinish.agents.find((a) => a.id === 'agy-live-1').state, 'finished');
  assert.equal(afterFinish.notifications.find((n) => !n.acknowledged).kind, 'finished');

  // Stop from the box: the sidecar hands it to the embedded controller. These fixture runs name this test's own
  // process as theirs, with nothing that proves it. The controller must refuse, end nothing, and leave an audit line.
  if (process.platform === 'win32' && afterFinish.agents.some((a) => a.canStop)) {
    const target = afterFinish.agents.find((a) => a.canStop);
    send({ type: 'agent_stop', id: target.id, source: 'agentops' });
    const auditFile = path.join(dataDir, 'logs', 'agent-policy-audit.jsonl');
    const stopLine = () => (fs.existsSync(auditFile) ? fs.readFileSync(auditFile, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).find((r) => r.event === 'run_stop' && r.runId === target.id) : null);
    await until(() => !!stopLine(), 'audit record of the stop request');
    assert.equal(stopLine().actor, 'operator_ui');
    assert.equal(stopLine().ok, false, 'the controller refused: this process is not provably the run\'s');
    assert.match(stopLine().detail, /stop refused|cannot verify/i);
    assert.equal(JSON.parse(fs.readFileSync(path.join(runsDir, target.id, 'run.json'), 'utf8')).status, 'running', 'a refused stop changes nothing');
  }

  console.log('agentmonitor sidecar tests: passed');
} finally {
  child.stdin.end();
  child.kill();
  await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
}
