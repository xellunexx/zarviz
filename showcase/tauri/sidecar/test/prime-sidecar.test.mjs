// A new Devin session made ready while nothing is going on, end to end: the real sidekick.mjs on the fake Devin CLI
// (which writes down what it is sent). A few seconds after launch, with no request, the opening block has gone to
// Devin; the first request then goes without it. With primeAhead off, the first request carries it as before.
// Run: npm test
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SIDEKICK = fileURLToPath(new URL('../sidekick.mjs', import.meta.url));
const FAKE_DEVIN = fileURLToPath(new URL('./fakedevin.mjs', import.meta.url));
const { DEVIN_PRIME_NOTE, DEVIN_TOOL_NOTE } = await import('../devin.mjs');
const settle = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(extraSettings, check) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-prime-')));
  const data = path.join(home, 'data'), jarvisDir = path.join(data, 'Jarvis');
  const LOGS = path.join(jarvisDir, 'Data', 'logs'), devinLog = path.join(home, 'devin.log');
  fs.mkdirSync(path.join(jarvisDir, 'Data'), { recursive: true });
  fs.writeFileSync(path.join(jarvisDir, 'Data', 'settings.json'), JSON.stringify({ provider: 'devin', model: 'devin/swe-2-1', lastModels: { devin: 'devin/swe-2-1' }, onboarded: true, introDone: true, setupVersion: 99, replies: 'text', morningBrief: false, ...extraSettings }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, JARVIS_DATA_DIR: data, JARVIS_DEVIN: FAKE_DEVIN, FAKE_DEVIN_LOG: devinLog, FAKE_DEVIN_CHAT: '1' };
  for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$/.test(k)) delete env[k];
  const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  child.stdout.on('data', () => {});
  const events = (kind) => (fs.existsSync(LOGS) ? fs.readdirSync(LOGS).filter((f) => f.endsWith('.log')).sort().flatMap((f) => fs.readFileSync(path.join(LOGS, f), 'utf8').split('\n')) : [])
    .filter((l) => l.split(' ')[1] === kind).map((l) => { try { return JSON.parse(l.slice(l.indexOf('{'))); } catch { return {}; } });
  const prompts = () => (fs.existsSync(devinLog) ? fs.readFileSync(devinLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.prompt) : []);
  const until = async (pred, what, ms = 20000) => { for (let i = 0; i < ms / 50; i++) { if (pred()) return; await settle(50); } assert.fail(`timed out waiting for ${what}\nstderr:\n${err.slice(-1500)}`); };
  try {
    await check({ events, prompts, until, send: (m) => child.stdin.write(`${JSON.stringify(m)}\n`) });
  } finally {
    child.stdin.end(); child.kill();
    await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

// 1. On by default: the session is made ready by itself, and the first request goes without the opening block.
await run({}, async ({ events, prompts, until, send }) => {
  await until(() => events('prime').length === 1, 'the warm-up after launch');
  const p = events('prime')[0];
  assert.equal(p.ok, true, JSON.stringify(p));
  assert.equal(p.why, 'primed');
  assert.equal(typeof p.ms, 'number');
  assert.deepEqual([p.in, p.cacheRead, p.out], [100, 400, 7], 'what it cost is in the log');
  assert.equal(events('request').length, 0, 'no request was made: it happened while nothing was going on');
  assert.equal(prompts().length, 1);
  assert.ok(prompts()[0].prompt.startsWith(DEVIN_TOOL_NOTE) && prompts()[0].prompt.endsWith(DEVIN_PRIME_NOTE), 'the opening block went ahead, alone');

  send({ type: 'voice', text: 'what time is it', area: null, ms: null, via: null });
  await until(() => events('request_done').length === 1, 'the first request');
  assert.equal(prompts().length, 2);
  assert.ok(!prompts()[1].prompt.includes(DEVIN_TOOL_NOTE), 'the first request is sent without the opening block');
  assert.ok(prompts()[1].prompt.includes('<live-state>') && prompts()[1].prompt.includes('what time is it'), 'just its live state and their words');
  // Nothing more to make ready afterwards: the same session goes on.
  await settle(4500);
  assert.equal(events('prime').length, 1, 'no second warm-up once Devin knows the conversation');
  assert.equal(prompts().length, 2);
});

// 2. Switched off in one setting: nothing is sent ahead, and the first request carries the opening block as it always did.
await run({ primeAhead: false }, async ({ events, prompts, until, send }) => {
  await until(() => events('start').length === 1, 'the start');
  await settle(4500);
  assert.equal(events('prime').length, 0);
  assert.equal(prompts().length, 0, 'nothing went to Devin by itself');
  send({ type: 'voice', text: 'what time is it', area: null, ms: null, via: null });
  await until(() => events('request_done').length === 1, 'the first request');
  assert.ok(prompts()[0].prompt.startsWith(DEVIN_TOOL_NOTE), 'the opening block rides with the first request');
  assert.ok(!prompts()[0].prompt.includes(DEVIN_PRIME_NOTE));
});
console.log('prime sidecar tests passed');
