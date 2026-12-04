// The real sidekick.mjs with the fake Devin CLI: while a slow job is running, typed text goes to the side lane.
// The running job is not cancelled, and the side model receives the typed words with the job context.
// No network, no real keys. Run: node test\sidelane-sidecar.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SIDEKICK = fileURLToPath(new URL('../sidekick.mjs', import.meta.url));
const FAKE_DEVIN = fileURLToPath(new URL('./fakedevin.mjs', import.meta.url));
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-sidelane-')));
const data = path.join(home, 'data');
const dataDir = path.join(data, 'Jarvis', 'Data');
const fakeLog = path.join(home, 'fake-devin.ndjson');

function start() {
  const env = { ...process.env, HOME: home, USERPROFILE: home, JARVIS_DATA_DIR: data, JARVIS_DEVIN: FAKE_DEVIN, FAKE_DEVIN_LOG: fakeLog, FAKE_DEVIN_TEST_MODELS: '1' };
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
const fakeEntries = () => {
  try { return fs.readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};
async function until(pred, what, s) {
  for (let i = 0; i < 240; i++) { if (pred()) return; await settle(50); }
  assert.fail(`timed out waiting for ${what}\nfake:\n${JSON.stringify(fakeEntries()).slice(-2000)}\nstderr:\n${s.err().slice(-1500)}`);
}
async function typeText(s, text) {
  const before = s.asks().length;
  s.send({ type: 'write_tap' });
  await until(() => s.asks().length > before, 'the type-to-ask field', s);
  s.send({ type: 'answer', id: s.asks().at(-1).id, text });
}

let s = null;
try {
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
    onboarded: true,
    setupVersion: 2,
    introDone: true,
    allowActions: true,
    provider: 'devin',
    model: 'devin/swe-chatslow',
    replies: 'text',
  }));

  s = start();
  s.send({ type: 'ui_ready' });
  await until(() => s.out.some((o) => o.type === 'menu' && o.items?.some((i) => String(i.label).includes('Test Chat Slow'))), 'the fake Devin model to be registered', s);
  await typeText(s, 'work forever');
  await until(() => fakeEntries().filter((e) => e.prompt).length === 1, 'the running fake job', s);

  await typeText(s, 'how far along are you?');
  await until(() => fakeEntries().filter((e) => e.prompt).length >= 2, 'the side-lane model call', s);
  const side = fakeEntries().filter((e) => e.prompt).at(-1).prompt;
  assert.match(side, /They just said: "how far along are you\?"/, 'the typed text reached the side lane');
  assert.match(side, /work forever/, 'the side lane was told what job is running');
  assert.match(side, /"kind":"answer"\|"note"\|"interrupt"/, 'it is the side-lane prompt, not the main job');
  assert.equal(fakeEntries().filter((e) => e.cancel).length, 0, 'the running job was not aborted');
  console.log('side lane sidecar behavior: passed');
} finally {
  if (s) await s.stop().catch(() => {});
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
