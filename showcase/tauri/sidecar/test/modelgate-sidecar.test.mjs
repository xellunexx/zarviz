// The real sidekick.mjs, spawned with a temp HOME and data dir: (1) an API key in ~/Jarvis/.env is enough to sign in,
// with nothing pasted anywhere; (2) a pick that can't run at launch (Devin missing) gets a stand-in for that run while
// settings.json keeps the pick, and the change is logged with why; (3) once Devin is there again, the pick runs.
// Regression: on 29 Nov Jarvis moved from OpenAI to Devin on its own, saved Devin over the pick and logged nothing.
// No network, no real keys. Run: npm test
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SIDEKICK = fileURLToPath(new URL('../sidekick.mjs', import.meta.url));
const FAKE_DEVIN = fileURLToPath(new URL('./fakedevin.mjs', import.meta.url));
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-modelgate-')));
const data = path.join(home, 'data');
const jarvisDir = path.join(data, 'Jarvis');
const settings = path.join(jarvisDir, 'Data', 'settings.json');
const LOGS = path.join(jarvisDir, 'Data', 'logs');
const NO_DEVIN = path.join(home, 'no-devin.cmd'); // a Devin that isn't there, whatever this computer has installed

function start(devin) {
  const env = { ...process.env, HOME: home, USERPROFILE: home, JARVIS_DATA_DIR: data, JARVIS_DEVIN: devin };
  for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$/.test(k)) delete env[k];
  const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  child.stdout.on('data', () => {});
  return { err: () => err, async stop() { child.stdin.end(); child.kill(); await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r))); } };
}
const settle = (ms) => new Promise((r) => setTimeout(r, ms));
const logText = () => (fs.existsSync(LOGS) ? fs.readdirSync(LOGS).filter((f) => f.endsWith('.log')).map((f) => fs.readFileSync(path.join(LOGS, f), 'utf8')).join('') : '');
const events = (kind) => logText().split('\n').filter((l) => l.includes(`Z ${kind} {`)).map((l) => JSON.parse(l.slice(l.indexOf('{'))));
const config = () => { try { return JSON.parse(fs.readFileSync(settings, 'utf8')); } catch { return {}; } };
async function until(pred, what, s) {
  for (let i = 0; i < 400; i++) { if (pred()) return; await settle(50); }
  assert.fail(`timed out waiting for ${what}\nstderr:\n${s.err().slice(-1500)}`);
}

try {
  // 1. A first launch with only a .env: the key in it signs Anthropic in, and Anthropic is picked (nothing else is).
  fs.mkdirSync(jarvisDir, { recursive: true });
  fs.writeFileSync(path.join(jarvisDir, '.env'), '# my keys\nANTHROPIC_API_KEY=sk-gate-FAKE-0123456789abcdef\n');
  {
    const s = start(NO_DEVIN);
    await until(() => events('start').length === 1 && config().provider, 'the first start', s);
    assert.equal(config().provider, 'anthropic', 'the .env key signed Anthropic in');
    assert.deepEqual(events('env_keys')[0], { applied: ['ANTHROPIC_API_KEY'], unknown: [], created: false });
    const signin = events('sign_in')[0];
    assert.equal(signin.provider, 'anthropic');
    assert.equal(signin.source, 'jarvis-env', 'the .env key is the sign-in source at a cold start');
    assert.match(signin.fingerprint, /^[0-9a-f]{16}$/);
    assert.equal(signin.changed, false, 'nothing is different before a first working fingerprint');
    assert.ok(!logText().includes('sk-gate-FAKE'), 'the key itself is never in the log');
    assert.equal(events('model_change').at(-1).why, 'auto', 'no pick to keep on a first launch');
    await s.stop();
  }

  // 2. Devin picked (as the Model page saves it), then a launch where Devin isn't there: Anthropic stands in for this
  //    run, and settings.json still says Devin. Before the fix, Anthropic was saved over the pick.
  fs.writeFileSync(settings, JSON.stringify({ ...config(), provider: 'devin', model: 'devin/swe-2-1', lastModels: { devin: 'devin/swe-2-1' } }));
  {
    const s = start(NO_DEVIN);
    await until(() => events('start').length === 2, 'the second start', s);
    await until(() => events('model_change').some((e) => e.why === 'stand-in'), 'the stand-in', s);
    const c = events('model_change').find((e) => e.why === 'stand-in');
    assert.equal(c.from, 'devin:devin/swe-2-1');
    assert.match(c.to, /^anthropic:/);
    assert.equal(c.kept, 'devin:devin/swe-2-1', 'the log says which pick is kept');
    await settle(1500); // saves are debounced
    assert.equal(config().provider, 'devin', 'settings.json keeps the pick');
    assert.equal(config().model, 'devin/swe-2-1');
    await s.stop();
  }

  // 3. Devin is back: the pick runs again, nothing to stand in for.
  {
    const before = events('model_change').length;
    const s = start(FAKE_DEVIN);
    await until(() => events('start').length === 3, 'the third start', s);
    await settle(1500);
    assert.equal(config().provider, 'devin');
    assert.deepEqual(events('model_change').slice(before), [], 'no change: the pick can run');
    await s.stop();
  }
  console.log('model gate sidecar tests passed');
} finally {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
