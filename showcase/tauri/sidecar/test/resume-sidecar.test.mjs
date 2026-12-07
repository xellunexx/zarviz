// The real sidekick.mjs, spawned with a temp HOME and data dir: a request that was running when Jarvis stopped is
// asked about at the next launch, by a question only the operator can answer.
//   - It is asked even with "Skip Allow prompts" on (that switch never answers it).
//   - An answer that is not a real press (not trusted) changes nothing: the request stays on record.
//   - "Not now" keeps it for the launch after; "Discard" takes it off the record.
// Before this, nothing was on record: a job cut off by a crash or a close was simply gone.
// Also: the sidecar's source no longer aborts the running request when the talk keys are pressed, and neither spoken
// nor typed text is queued as an interruption by itself. No network, no real keys. Run: npm test
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SIDEKICK = fileURLToPath(new URL('../sidekick.mjs', import.meta.url));
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-resume-')));
const data = path.join(home, 'data');
const dataDir = path.join(data, 'Jarvis', 'Data');
const settings = path.join(dataDir, 'settings.json');
const record = path.join(dataDir, 'inflight.json');
const LOGS = path.join(dataDir, 'logs');

function start() {
  const env = { ...process.env, HOME: home, USERPROFILE: home, JARVIS_DATA_DIR: data, JARVIS_DEVIN: path.join(home, 'no-devin.cmd') };
  for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$/.test(k)) delete env[k];
  const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '', buf = '';
  const out = [];
  child.stderr.on('data', (d) => { err += d; });
  child.stdout.on('data', (d) => { buf += d; for (let k; (k = buf.indexOf('\n')) >= 0; buf = buf.slice(k + 1)) { try { out.push(JSON.parse(buf.slice(0, k))); } catch { /* not a message */ } } });
  return {
    err: () => err, out,
    send: (m) => child.stdin.write(JSON.stringify(m) + '\n'),
    asks: () => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').map((o) => o.msg),
    async stop() { child.stdin.end(); child.kill(); await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r))); },
  };
}
const settle = (ms) => new Promise((r) => setTimeout(r, ms));
const items = () => { try { return JSON.parse(fs.readFileSync(record, 'utf8')).items; } catch { return []; } };
const logText = () => (fs.existsSync(LOGS) ? fs.readdirSync(LOGS).filter((f) => f.endsWith('.log')).map((f) => fs.readFileSync(path.join(LOGS, f), 'utf8')).join('') : '');
async function until(pred, what, s) {
  for (let i = 0; i < 400; i++) { if (pred()) return; await settle(50); }
  assert.fail(`timed out waiting for ${what}\nstderr:\n${s.err().slice(-1500)}`);
}

try {
  // Jarvis was killed mid-request: the record still says "running". Skip Allow prompts is on, and onboarding is done.
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ onboarded: true, introDone: true, allowActions: true, skipAllow: true }));
  fs.writeFileSync(record, JSON.stringify({ items: [{ id: 't1', text: 'Build the landing page for the dog brand', byVoice: false, session: null, at: Date.now() - 60_000, steps: ['Read the brief', 'Writing index.html'], state: 'running', why: null }] }));

  // 1. The launch asks, and the question is the trusted kind.
  {
    const s = start();
    s.send({ type: 'ui_ready' });
    await until(() => s.asks().length === 1, 'the resume question', s);
    const q = s.asks()[0];
    assert.match(q.placeholder, /Build the landing page for the dog brand/, 'it names the job');
    assert.match(q.placeholder, /Resume it\?/);
    assert.deepEqual(q.choices, ['Resume', 'Not now', 'Discard']);
    assert.equal(q.trustedOnly, true, 'only a real press answers it (Skip Allow prompts is on here, and it is still asked)');
    await until(() => /resume_ask/.test(logText()), 'the question to be logged', s); // the log line lands a moment after the question
    assert.match(logText(), /resume_ask \{"why":"launch","turns":1,"agents":0\}/);

    // An answer that is not a real press (a script, the model): nothing is resumed, nothing is discarded.
    s.send({ type: 'answer', id: q.id, text: 'discard' });
    await until(() => /resume_answer/.test(logText()), 'the answer to be taken', s);
    assert.match(logText(), /resume_answer \{"why":"launch","pick":"later"\}/, 'an untrusted answer counts as "Not now"');
    assert.equal(items().length, 1, 'still on record');
    assert.equal(items()[0].state, 'cut');
    assert.equal(items()[0].why, 'stopped');
    await s.stop();
  }

  // 2. The launch after: asked again (nothing was decided). A real press on Discard takes it off the record.
  {
    const s = start();
    s.send({ type: 'ui_ready' });
    await until(() => s.asks().length === 1, 'the question again', s);
    s.send({ type: 'answer', id: s.asks()[0].id, text: 'discard', trusted: true });
    await until(() => items().length === 0, 'the record to be cleared', s);
    assert.match(logText(), /resume_answer \{"why":"launch","pick":"discard"\}/);
    await s.stop();
  }

  // 3. Nothing cut off: nothing is asked.
  {
    const s = start();
    s.send({ type: 'ui_ready' });
    await settle(1500);
    assert.equal(s.asks().length, 0, 'no question when there is nothing to resume');
    await s.stop();
  }
  console.log('resume sidecar tests: passed');
} finally {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}

// ---- the two lanes, in the sidecar's own source ----
{
  const src = fs.readFileSync(SIDEKICK, 'utf8');
  assert.ok(!/state === 'listening'\) \{ interruptQuietly/.test(src), 'pressing the talk keys no longer aborts the running request');
  const voiceInterrupts = [...src.matchAll(/enqueue\([^\n]*(?:byVoice:\s*true[^\n]*interrupt:\s*true|interrupt:\s*true[^\n]*byVoice:\s*true)[^\n]*\)/g)].map((m) => m[0]);
  assert.deepEqual(voiceInterrupts, [
    'enqueue(kw.point, { ...extra, interrupt: true, byVoice: true })',
    'enqueue(text, { ...extra, interrupt: true, byVoice: true })',
  ], 'only the two deliberate spoken focus paths may queue an interruption');
  assert.match(src, /function heardByVoice\(text, extra = \{\}\) \{\s+if \(stopSaid\(text, true\)\) return;\s+if \(busy && currentJob\) \{ if \(steerRunning\(text, extra, true\)\) return; return sideLane\.heard\(/, 'while a job runs, what is said is steered into it, else goes to the side lane');
  assert.match(src, /if \(busy && currentJob\) \{ if \(!steerRunning\(clean, \{\}, false\)\) void sideLane\.heard\(clean, \{ byVoice: false \}\)/, 'typed text: the same, as Claude Code\'s prompt box does');
  assert.doesNotMatch(src, /sideLane\.heard\([^\n]*\.catch\([^\n]*enqueue\(/, 'a side lane failure never queues what was said');
  assert.doesNotMatch(src, /enqueue\(clean, \{ interrupt: true/, 'typed text never aborts the running job by itself');
  assert.match(src, /if \(ownRequest\) inflight\.end\(\);/, 'what the operator stopped or replaced themselves is never offered back to them');
  assert.doesNotMatch(src, /offerResume\('interrupted'\)/, 'no resume question pops up after their own interruption');
  assert.match(src, /const cleared = clearQueue\('stop'\);\s+sideLane\.clearPending\(\); activeInterruptCtl\?\.abort\(\);/, 'Stop clears the queue and any open question');
  console.log('two lanes wiring tests: passed');
}
