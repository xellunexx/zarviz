// The real sidekick.mjs with the fake Devin CLI: a silent model is cut off, and the three-minute notice is the first
// thing said on the retry turn's own voice. If it opens a separate voice instead, the retry's speech.start() kills it.
// No network, no real keys, no real audio. Run: node test\stallvoice-sidecar.test.mjs
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SIDEKICK = fileURLToPath(new URL('../sidekick.mjs', import.meta.url));
const FAKE_DEVIN = fileURLToPath(new URL('./fakedevin.mjs', import.meta.url));
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-stallvoice-')));
const data = path.join(home, 'data');
const dataDir = path.join(data, 'Jarvis', 'Data');
const settings = path.join(dataDir, 'settings.json');
const logs = path.join(dataDir, 'logs');
const fakeLog = path.join(home, 'fake-devin.ndjson');

// VoiceStudio's small HTTP + websocket surface, played by the test. It never synthesizes audio: what matters here
// is connection order. The first socket is the turn voice; the stall notice may open a second only after that one closes.
function startStudio() {
  const events = [], sockets = [];
  const server = http.createServer((req, res) => {
    const json = (status, o) => { res.writeHead(status, { 'content-type': 'application/json', 'x-omnivoice-backend': 'test' }); res.end(JSON.stringify(o)); };
    if (req.url === '/health') return json(200, { status: 'ok', version: 'test' });
    if (req.url === '/engines/tts') return json(200, { active: 'omnivoice', active_model: 'test/OmniVoice', backends: [{ id: 'omnivoice', display_name: 'VoiceStudio (test/OmniVoice)', available: true }] });
    if (req.url === '/v1/audio/voices') return json(200, { voices: [{ voice_id: 'test-voice', name: 'Test Voice', type: 'profile' }] });
    json(404, {});
  });
  server.on('upgrade', (req, socket) => {
    if (req.url !== '/ws/tts') return socket.destroy();
    const id = sockets.length + 1, rec = { id, texts: [], closed: false, socket };
    sockets.push(rec); events.push({ type: 'open', id });
    const accept = createHash('sha1').update(`${req.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest('base64');
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`);
    const sendJson = (o) => {
      const payload = Buffer.from(JSON.stringify(o));
      const header = payload.length < 126 ? Buffer.from([0x81, payload.length]) : Buffer.from([0x81, 126, payload.length >> 8, payload.length & 255]);
      socket.write(Buffer.concat([header, payload]));
    };
    let buf = Buffer.alloc(0);
    const closed = () => { if (!rec.closed) { rec.closed = true; events.push({ type: 'close', id }); } };
    socket.on('data', (chunk) => {
      buf = Buffer.concat([buf, chunk]);
      for (;;) {
        if (buf.length < 2) return;
        const op = buf[0] & 15, masked = (buf[1] & 128) !== 0;
        let len = buf[1] & 127, at = 2;
        if (len === 126) { if (buf.length < 4) return; len = buf.readUInt16BE(2); at = 4; }
        else if (len === 127) { if (buf.length < 10) return; len = Number(buf.readBigUInt64BE(2)); at = 10; }
        const maskAt = at;
        if (masked) at += 4;
        if (buf.length < at + len) return;
        const payload = Buffer.from(buf.subarray(at, at + len));
        if (masked) { const mask = buf.subarray(maskAt, maskAt + 4); for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]; }
        buf = buf.subarray(at + len);
        if (op === 1) {
          const text = payload.toString('utf8');
          rec.texts.push(text); events.push({ type: 'text', id, text });
          sendJson({ type: 'start', sample_rate: 24000 });
          sendJson({ type: 'done' });
        }
        else if (op === 8) { closed(); try { socket.end(); } catch { /* already closed */ } }
      }
    });
    socket.on('close', closed);
    socket.on('error', closed);
  });
  return { server, events, sockets };
}
const studio = startStudio();
await new Promise((r) => studio.server.listen(0, '127.0.0.1', r));
const studioBase = `http://127.0.0.1:${studio.server.address().port}`;

function start() {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    JARVIS_DATA_DIR: data,
    JARVIS_DEVIN: FAKE_DEVIN,
    FAKE_DEVIN_LOG: fakeLog,
    FAKE_DEVIN_TEST_MODELS: '1',
    JARVIS_MODEL_WAIT_AMBER_MS: '40',
    JARVIS_MODEL_WAIT_SPEAK_MS: '80',
    JARVIS_MODEL_ABORT_MS: '180',
    JARVIS_VOICESTUDIO_URL: studioBase,
  };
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
const logText = () => (fs.existsSync(logs) ? fs.readdirSync(logs).filter((f) => f.endsWith('.log')).map((f) => fs.readFileSync(path.join(logs, f), 'utf8')).join('') : '');
const fakeEntries = () => {
  try { return fs.readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
};
async function until(pred, what, s) {
  for (let i = 0; i < 240; i++) { if (pred()) return; await settle(50); }
  assert.fail(`timed out waiting for ${what}\nlog:\n${logText().slice(-2000)}\nstudio:\n${JSON.stringify({ events: studio.events, sockets: studio.sockets.map((x) => ({ id: x.id, closed: x.closed, texts: x.texts })) })}\nout:\n${JSON.stringify(s.out.slice(-20))}\nstderr:\n${s.err().slice(-2000)}`);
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
  fs.writeFileSync(settings, JSON.stringify({
    onboarded: true,
    setupVersion: 2,
    introDone: true,
    allowActions: true,
    provider: 'devin',
    model: 'devin/swe-chatsilent',
    replies: 'voice',
    tts: 'voicestudio',
  }));

  s = start();
  s.send({ type: 'ui_ready' });
  await until(() => s.out.some((o) => o.type === 'menu' && o.items?.some((i) => String(i.label).includes('Test Chat Silent'))), 'the fake Devin model to be registered', s);
  await typeText(s, 'stay silent');
  await until(() => fakeEntries().filter((e) => e.prompt).length === 1, 'the silent fake model call', s);
  const speechSockets = () => studio.sockets.filter((x) => !x.texts.some((t) => t.includes('"Hm."') || t.includes('Hm.')));
  await until(() => speechSockets().length >= 1, 'the turn voice socket', s);
  await until(() => / stalled /.test(logText()), 'the silent-model stall', s);

  await until(() => speechSockets().length >= 2 && speechSockets()[0].closed && speechSockets()[1].texts[0]?.includes('No answer from') && speechSockets()[1].texts[0]?.includes('trying once more'), 'the stall notice as the first text on the retry voice', s);
  const [turnVoice, retryVoice] = speechSockets();
  assert.equal(turnVoice.texts.some((t) => t.includes('trying once more')), false, 'the notice is not queued on the voice being aborted');
  const firstOpen = studio.events.findIndex((e) => e.type === 'open' && e.id === turnVoice.id);
  const firstClose = studio.events.findIndex((e) => e.type === 'close' && e.id === turnVoice.id);
  const secondOpen = studio.events.findIndex((e) => e.type === 'open' && e.id === retryVoice.id);
  assert.ok(firstOpen >= 0 && firstClose > firstOpen && secondOpen > firstClose, `the retry voice opened after the turn voice closed: ${JSON.stringify(studio.events)}`);
  await until(() => fakeEntries().filter((e) => e.prompt).length === 2, 'the retry fake model call', s);
  await until(() => retryVoice.texts.slice(1).some((t) => t.includes('Echo:') || t.includes('stay silent')), 'the retry answer on the notice-carrying voice', s);
  const answerAt = studio.events.findIndex((e) => e.type === 'text' && e.id === retryVoice.id && (e.text.includes('Echo:') || e.text.includes('stay silent')));
  const retryCloseAt = studio.events.findIndex((e) => e.type === 'close' && e.id === retryVoice.id);
  assert.ok(answerAt >= 0 && (retryCloseAt < 0 || retryCloseAt > answerAt), `the voice carrying the notice was not closed before the retry answer: ${JSON.stringify(studio.events)}`);
  await settle(250);
  assert.equal(speechSockets().length, 2, `the notice did not open a separate voice before the retry: ${JSON.stringify(studio.events)}`);
  await until(() => / request_done /.test(logText()), 'the aborted turn to finish', s);
  await until(() => fakeEntries().filter((e) => e.cancel).length === 1, 'the silent fake model call to be cancelled', s);
  assert.match(logText(), /stalled \{[^\n]*"retry":true/, 'the first stall is the one retried');
  console.log('stall notice voice ordering: passed');
} finally {
  if (s) await s.stop().catch(() => {});
  for (const rec of studio.sockets) rec.socket.destroy();
  studio.server.close();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
