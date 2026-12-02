// What a turn leaves in the activity log for timing its stages: when the talk keys went down and up, when the words
// arrived (Windows' voice helper sends no time of its own), whether the request was spoken, how long it waited before
// it started, and when the model's first thought and first words came. The real sidekick.mjs, spawned with a temp HOME
// and data dir on the fake Devin CLI, driven by the lines the app's shell sends for a spoken request and a typed one.
// No network, no real keys. Run: npm test
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SIDEKICK = fileURLToPath(new URL('../sidekick.mjs', import.meta.url));
const FAKE_DEVIN = fileURLToPath(new URL('./fakedevin.mjs', import.meta.url));
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-turnstages-')));
const data = path.join(home, 'data');
const jarvisDir = path.join(data, 'Jarvis');
const settings = path.join(jarvisDir, 'Data', 'settings.json');
const LOGS = path.join(jarvisDir, 'Data', 'logs');

function start() {
  // FAKE_DEVIN_CHAT: the fake answers every prompt the way its chat model does (a thought, then the reply in two pieces).
  const env = { ...process.env, HOME: home, USERPROFILE: home, JARVIS_DATA_DIR: data, JARVIS_DEVIN: FAKE_DEVIN, FAKE_DEVIN_LOG: path.join(home, 'devin.log'), FAKE_DEVIN_CHAT: '1' };
  for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$/.test(k)) delete env[k];
  const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const out = [];
  let buf = '', err = '';
  child.stderr.on('data', (d) => { err += d; });
  child.stdout.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0;) { const line = buf.slice(0, i); buf = buf.slice(i + 1); try { out.push(JSON.parse(line)); } catch { /* not a message */ } }
  });
  return {
    out, err: () => err, send: (m) => child.stdin.write(`${JSON.stringify(m)}\n`),
    async stop() { child.stdin.end(); child.kill(); await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r))); },
  };
}
const settle = (ms) => new Promise((r) => setTimeout(r, ms));
const logLines = () => (fs.existsSync(LOGS) ? fs.readdirSync(LOGS).filter((f) => f.endsWith('.log')).sort().flatMap((f) => fs.readFileSync(path.join(LOGS, f), 'utf8').split('\n')) : []).filter(Boolean);
// The log as [{ kind, at (the time on its line), data }]. Lines are appended without waiting for one another, so two
// events of the same millisecond can sit in the file in either order: the time on the line is what orders them.
const log = () => logLines().map((l) => { const [, stamp, kind, rest] = /^(\S+) (\S+) ?(.*)$/.exec(l) ?? []; let d = null; try { d = JSON.parse(rest); } catch { /* a plain line */ } return { kind, at: Date.parse(stamp), data: d }; });
const events = (kind) => log().filter((e) => e.kind === kind);
async function until(pred, what, s) {
  for (let i = 0; i < 600; i++) { if (pred()) return; await settle(50); }
  assert.fail(`timed out waiting for ${what}\nlog kinds: ${log().map((e) => e.kind).join(' ')}\nstderr:\n${s.err().slice(-1500)}`);
}
const ms = (v, what) => { assert.equal(typeof v, 'number', `${what} is a number of milliseconds`); assert.ok(v >= 0 && v < 60_000, `${what} is a sane time (${v})`); };

fs.mkdirSync(path.dirname(settings), { recursive: true });
// Devin picked, set up, replies as text (no voice service is called).
fs.writeFileSync(settings, JSON.stringify({ provider: 'devin', model: 'devin/swe-2-1', lastModels: { devin: 'devin/swe-2-1' }, onboarded: true, introDone: true, setupVersion: 99, replies: 'text', morningBrief: false }));
const s = start();
try {
  await until(() => events('start').length === 1, 'the start', s);

  // 1. A spoken request, the way the shell passes it on: keys down, keys up, then the words (no time with them).
  s.send({ type: 'voice_state', state: 'listening', mode: 'hold' });
  await settle(80);
  s.send({ type: 'voice_state', state: 'processing' });
  await settle(80);
  s.send({ type: 'voice', text: 'what time is it', area: null, ms: null, via: null });
  s.send({ type: 'voice_state', state: 'idle' });
  await until(() => events('request_done').length === 1, 'the spoken turn to end', s);

  assert.deepEqual(events('voice_state').map((e) => e.data.state), ['listening', 'processing', 'idle'], 'each step of the microphone is logged, in order');
  const finals = events('voice_final');
  assert.equal(finals.length, 1, 'the words arriving are logged although the helper sent no time');
  assert.equal(finals[0].data.chars, 15, 'by their length, never the words themselves');
  assert.equal(finals[0].data.ms, null, 'no time is made up when the helper sent none');
  assert.ok(!logLines().some((l) => l.includes('what time is it')), 'what was said is not in the log');

  const req = events('request')[0];
  assert.equal(req.data.voice, true, 'the request is marked as spoken');
  ms(req.data.waited, 'the wait from being asked to starting');
  ms(req.data.ready, 'the time to get the agent ready');
  assert.ok(req.data.ready <= req.data.waited, 'getting ready is part of the wait');

  const thought = events('first_thought'), text = events('first_text');
  assert.equal(thought.length, 1, 'the first thought is logged once');
  assert.equal(text.length, 1, 'the first words are logged once, though the reply came in two pieces');
  assert.equal(thought[0].data.turn, req.data.turn);
  assert.equal(text[0].data.turn, req.data.turn);
  ms(thought[0].data.ms, 'the time to the first thought');
  ms(text[0].data.ms, 'the time to the first words');
  assert.ok(thought[0].data.ms <= text[0].data.ms, 'the thought came before the words');
  const done = events('request_done')[0];
  assert.ok(text[0].data.ms <= done.data.ms, 'and the words before the end');
  const order = ['voice_final', 'request', 'first_thought', 'first_text', 'request_done'].map((k) => events(k)[0].at);
  assert.deepEqual(order, [...order].sort((a, b) => a - b), 'the times on the lines put the stages in the order they happened');
  assert.ok(events('voice_state')[0].at < events('voice_state')[1].at, 'keys down, then keys up');
  assert.ok(events('voice_state')[1].at < finals[0].at, 'keys up is logged before the words arrive');

  // 2. A typed request: the ask bar opens (a tap), the text is sent from it. Marked as not spoken; its own first words.
  s.send({ type: 'write_tap' });
  await until(() => s.out.some((m) => m.msg?.kind === 'ask' && m.msg.bar), 'the ask bar', s);
  const bar = s.out.find((m) => m.msg?.kind === 'ask' && m.msg.bar).msg;
  s.send({ type: 'answer', id: bar.id, text: 'and tomorrow' });
  await until(() => events('request_done').length === 2, 'the typed turn to end', s);
  const typed = events('request')[1];
  assert.equal(typed.data.voice, false, 'a typed request is marked as not spoken');
  ms(typed.data.waited, 'the typed request\'s wait');
  assert.equal(events('voice_final').length, 1, 'typing logs no spoken words');
  assert.deepEqual(events('first_text').map((e) => e.data.turn), [req.data.turn, typed.data.turn], 'each turn logs its own first words');
  assert.deepEqual(events('first_thought').map((e) => e.data.turn), [req.data.turn, typed.data.turn]);
  console.log('turn stage log tests passed');
} finally {
  await s.stop();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
