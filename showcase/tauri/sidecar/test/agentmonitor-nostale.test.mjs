// The lane watcher never raises stale/no-output alerts; real blocked/quota/failed signals still alert.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { inspectExternalRun, createAgentMonitor } from '../agentmonitor.mjs';
const T = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-nostale-'));
process.on('exit', () => fs.rmSync(T, { recursive: true, force: true }));
const runsDir = path.join(T, 'runs');
function fixture(id, { stdout = '', stderr = '', ageMs = 6 * 60_000, meta = {} } = {}) {
  const dir = path.join(runsDir, id); fs.mkdirSync(dir, { recursive: true });
  const now = 1_800_000_000_000;
  const full = { runId: id, status: 'running', startedAt: new Date(now - ageMs).toISOString(), processId: 4100, stdoutPath: path.join(dir, 'stdout.log'), stderrPath: path.join(dir, 'stderr.log'), ...meta };
  fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify(full));
  fs.writeFileSync(full.stdoutPath, stdout); fs.writeFileSync(full.stderrPath, stderr);
  const sec = (now - ageMs) / 1000; fs.utimesSync(full.stdoutPath, sec, sec); fs.utimesSync(full.stderrPath, sec, sec);
  return { dir, meta: full, now };
}
const isPidAlive = () => true;
const silent = fixture('silent-six-minutes');
const r = inspectExternalRun(silent.dir, silent.meta, { now: silent.now, isPidAlive, processTable: [] });
assert.notEqual(r.state, 'stale', 'six silent minutes is not a stale state');
assert.notEqual(r.attentionKind, 'stale');
assert.equal(r.needsAttention, false, 'silence alone never needs operator attention');
assert.equal(typeof r.quietMs, 'number', 'quiet duration remains as neutral metadata');

const blocked = fixture('blocked-real', { stderr: 'BLOCKED: waiting for operator input\n' });
const rb = inspectExternalRun(blocked.dir, blocked.meta, { now: blocked.now, isPidAlive, processTable: [] });
assert.equal(rb.attentionKind, 'blocked', 'blocked still alerts');
const quota = fixture('quota-real', { stderr: 'HTTP 429 Too Many Requests: quota exceeded\n' });
const rq = inspectExternalRun(quota.dir, quota.meta, { now: quota.now, isPidAlive, processTable: [] });
assert.equal(rq.attentionKind, 'quota', 'quota still alerts');

const events = [];
const mon = createAgentMonitor({ runsDir, now: () => silent.now, isPidAlive, onNotification: (e) => events.push(e) });
mon.poll({ forceEmit: true });
assert.equal(events.some((e) => e.kind === 'stale'), false, 'monitor never emits stale events');
assert.equal(mon.pendingNews().some((n) => n.kind === 'stale' || /appears stale/.test(n.text ?? n.title ?? '')), false, 'operator news never says appears stale');
console.log('agentmonitor no-stale tests: passed');
