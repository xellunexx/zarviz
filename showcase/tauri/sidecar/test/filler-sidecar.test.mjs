// Something heard within 1.5 s, end to end: the real sidekick.mjs speaking through a stand-in VoiceStudio (its HTTP
// status and its /ws/tts socket on a loopback port), on the fake Devin CLI made to think 4 s before answering. The
// VoiceStudio lines are made while nothing else is going on; a spoken request then plays one 1.5 s in, and the
// answer is said after it. With filler: false the first sound waits for the answer, as before. A quick model plays
// none. Run: npm test
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';

const SIDEKICK = fileURLToPath(new URL('../sidekick.mjs', import.meta.url));
const FAKE_DEVIN = fileURLToPath(new URL('./fakedevin.mjs', import.meta.url));
const settle = (ms) => new Promise((r) => setTimeout(r, ms));

// The stand-in VoiceStudio: ready, one engine, no saved voices; every sentence gets a little audio and "done".
const said = [];
const server = http.createServer((req, res) => {
  const json = (o) => { res.writeHead(200, { 'Content-Type': 'application/json', 'x-omnivoice-backend': 'test' }); res.end(JSON.stringify(o)); };
  if (req.url === '/health') return json({ status: 'ok', version: 'test' });
  if (req.url === '/engines/tts') return json({ active: 'omnivoice', backends: [{ id: 'omnivoice', display_name: 'OmniVoice', available: true }] });
  if (req.url === '/v1/audio/voices') return json({ voices: [] });
  res.writeHead(404); res.end();
});
const wss = new WebSocketServer({ server, path: '/ws/tts' });
wss.on('connection', (ws) => ws.on('message', (data) => {
  const m = JSON.parse(String(data));
  said.push({ at: Date.now(), text: m.text });
  ws.send(JSON.stringify({ type: 'start', sample_rate: 24000 }));
  ws.send(Buffer.from([0, 0, 0, 0, 40, 0, 80, 0, 40, 0, 0, 0, 0, 0]));
  ws.send(JSON.stringify({ type: 'done' }));
}));
await new Promise((r) => server.listen(0, '127.0.0.1', r));
const base = `http://127.0.0.1:${server.address().port}`;

async function run({ settings = {}, delayMs = 4000 } = {}, check) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-filler-')));
  const data = path.join(home, 'data'), jarvisDir = path.join(data, 'Jarvis'), LOGS = path.join(jarvisDir, 'Data', 'logs');
  fs.mkdirSync(path.join(jarvisDir, 'Data'), { recursive: true });
  fs.writeFileSync(path.join(jarvisDir, 'Data', 'settings.json'), JSON.stringify({ provider: 'devin', model: 'devin/swe-2-1', lastModels: { devin: 'devin/swe-2-1' }, onboarded: true, introDone: true, setupVersion: 99, replies: 'voice', tts: 'voicestudio', morningBrief: false, primeAhead: false, voice: true, ...settings }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, JARVIS_DATA_DIR: data, JARVIS_DEVIN: FAKE_DEVIN, FAKE_DEVIN_LOG: path.join(home, 'devin.log'), FAKE_DEVIN_CHAT: '1', FAKE_DEVIN_DELAY_MS: String(delayMs), JARVIS_VOICESTUDIO_URL: base };
  for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$/.test(k)) delete env[k];
  const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const out = [];
  let buf = '', err = '';
  child.stderr.on('data', (d) => { err += d; });
  child.stdout.on('data', (d) => { buf += d; for (let i; (i = buf.indexOf('\n')) >= 0;) { const l = buf.slice(0, i); buf = buf.slice(i + 1); try { out.push({ at: Date.now(), m: JSON.parse(l) }); } catch { /* not a message */ } } });
  const events = (kind) => (fs.existsSync(LOGS) ? fs.readdirSync(LOGS).filter((f) => f.endsWith('.log')).sort().flatMap((f) => fs.readFileSync(path.join(LOGS, f), 'utf8').split('\n')) : [])
    .filter((l) => l.split(' ')[1] === kind).map((l) => { try { return JSON.parse(l.slice(l.indexOf('{'))); } catch { return {}; } });
  const until = async (pred, what, ms = 30000) => { for (let i = 0; i < ms / 50; i++) { if (pred()) return; await settle(50); } assert.fail(`timed out waiting for ${what}\nstderr:\n${err.slice(-1500)}`); };
  const sounds = (from) => out.filter((o) => o.at >= from && o.m.type === 'ui' && o.m.msg?.kind === 'speech' && o.m.msg.pcm);
  try {
    await until(() => events('start').length === 1, 'the start');
    // typed: the ask bar opened and answered, as the app's shell does for a typed request.
    const typed = async (text) => {
      const n = out.filter((o) => o.m.msg?.kind === 'ask' && o.m.msg.bar).length;
      child.stdin.write(`${JSON.stringify({ type: 'write_tap' })}\n`);
      await until(() => out.filter((o) => o.m.msg?.kind === 'ask' && o.m.msg.bar).length > n, 'the ask bar');
      const bar = out.filter((o) => o.m.msg?.kind === 'ask' && o.m.msg.bar).at(-1).m.msg;
      const t0 = Date.now(); child.stdin.write(`${JSON.stringify({ type: 'answer', id: bar.id, text })}\n`); return t0;
    };
    await check({ events, until, sounds, typed, ask: async (text) => { const t0 = Date.now(); child.stdin.write(`${JSON.stringify({ type: 'voice', text, area: null, ms: null, via: null })}\n`); return t0; } });
  } finally {
    child.stdin.end(); child.kill();
    await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
}
const LINES = ['One sec.', 'On it.', 'Hang on.', 'Hold on.', 'Got it.', 'Okay.'];

try {
  // 1. On (the default): the lines are made while nothing else is going on, then a slow answer starts with one of them.
  await run({}, async ({ events, until, sounds, ask }) => {
    await until(() => LINES.every((l) => said.some((s) => s.text === l)), 'the VoiceStudio lines being made', 40000);
    const before = said.length;
    const t0 = await ask('what time is it');
    await until(() => events('request_done').length === 1, 'the reply');
    await until(() => said.slice(before).length >= 1 && sounds(t0).length >= 2, 'the answer said');
    const first = sounds(t0)[0];
    const firstMs = first.at - t0;
    assert.ok(firstMs >= 1300 && firstMs < 3000, `the first sound came about 1.5 s in (${firstMs} ms), not when the 4 s answer came`);
    const f = events('filler');
    assert.equal(f.length, 1, 'the filler played once');
    assert.ok(f[0].ms >= 1400 && f[0].ms < 2500, `logged at ${f[0].ms} ms`);
    assert.equal(f[0].turn, events('request')[0].turn);
    assert.equal(events('speech_beat').length, 1, 'a made line, not a sentence said live');
    assert.ok(!said.slice(before).some((s) => LINES.includes(s.text)), 'the line came from the kept audio: VoiceStudio was not asked to say it');
    const answer = said.slice(before).map((s) => s.text).join(' ');
    assert.ok(answer.startsWith('Echo: ') && answer.endsWith('what time is it'), `and the answer is said after it, all of it (${answer})`);
    assert.ok(said.slice(before)[0].at - t0 >= 3800, 'when it came');
  });
  // 2. Off in one setting: the first sound is the answer, when it comes.
  await run({ settings: { filler: false } }, async ({ events, until, sounds, ask }) => {
    await settle(4000); // as long as the lines took above, so the run is the same apart from the setting
    const t0 = await ask('what time is it');
    await until(() => events('request_done').length === 1, 'the reply');
    await until(() => sounds(t0).length >= 1, 'the answer said');
    assert.ok(sounds(t0)[0].at - t0 >= 3800, `no filler: the first sound waits for the answer (${sounds(t0)[0].at - t0} ms)`);
    assert.equal(events('filler').length, 0);
  });
  // 3. A quick answer (under 1.5 s): no filler.
  await run({ delayMs: 0 }, async ({ events, until, sounds, ask }) => {
    await until(() => LINES.every((l) => said.filter((s) => s.text === l).length >= 2), 'the lines (made again: a new home has none kept)', 40000);
    const t0 = await ask('what time is it');
    await until(() => events('request_done').length === 1, 'the reply');
    await settle(2000);
    assert.equal(events('filler').length, 0, 'the answer came first');
    assert.equal(events('speech_beat').length, 0);
    assert.ok(sounds(t0).length >= 1, 'the answer was said');
  });
  // 4. Only for a request they spoke (review, 3 Dec): not for a typed one, and not for a turn nobody asked for (a due
  //    reminder, a nudge, agent news: system lines), even with spoken replies and a slow model. Before, every turn
  //    with a voice got one, so a reminder began with "Got it." when nobody had said anything.
  await run({}, async ({ events, until, sounds, ask, typed }) => {
    await until(() => LINES.every((l) => said.filter((s) => s.text === l).length >= 3), 'the lines (made again: a new home has none kept)', 40000);
    let t0 = await typed('what time is it');
    await until(() => events('request_done').length === 1, 'the typed request');
    await until(() => sounds(t0).length >= 1, 'its answer said');
    t0 = await ask('(System, not the user: a reminder is due now: call the bank.)');
    await until(() => events('request_done').length === 2, 'the system turn');
    await until(() => sounds(t0).length >= 1, 'its words said');
    assert.equal(events('filler').length, 0, 'no filler on either');
    assert.equal(events('speech_beat').length, 0);
  });
  console.log('filler sidecar tests passed');
} finally {
  wss.close(); server.close();
}
