// The front window read ahead of the model, end to end: the real sidekick.mjs with a fake hands helper (the screen)
// and the fake Devin CLI (which writes down exactly what it was sent). A request about the screen arrives with the
// front window's text already in its live state; one about something else does not; a screen job under way carries
// over to the next request; a slow read never holds a request up. Run: npm test
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

if (!['darwin', 'win32'].includes(process.platform)) { console.log('screen ahead sidecar tests: skipped (no hands helper on this platform)'); process.exit(0); }
const SIDEKICK = fileURLToPath(new URL('../sidekick.mjs', import.meta.url));
const FAKE_DEVIN = fileURLToPath(new URL('./fakedevin.mjs', import.meta.url));
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-screenahead-')));
const data = path.join(home, 'data');
const jarvisDir = path.join(data, 'Jarvis');
const settings = path.join(jarvisDir, 'Data', 'settings.json');
const LOGS = path.join(jarvisDir, 'Data', 'logs');
const devinLogFile = path.join(home, 'devin.log');
// The fake hands helper (a .mjs runs on this Node): one Chrome window with two controls; logs every call; a "slow"
// file beside it makes reading a window take 1.5 s.
const handsLog = path.join(home, 'hands.jsonl'), handsFake = path.join(home, 'hands.mjs'), slow = path.join(home, 'slow');
fs.writeFileSync(handsFake, `import fs from 'node:fs'; const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(handsLog)}, JSON.stringify(a) + '\\n');
const win = { id: 7, app: 'Chrome', title: 'Cards', bounds: [0, 0, 800, 600] };
let o = { ok: true, window: win };
if (a[0] === 'front') o = { ok: true, app: 'Chrome', title: 'Cards' };
if (a[0] === 'ui') o = { ok: true, window: win, controls: [{ id: 1, role: 'button', label: 'Video +', bounds: [10, 10, 80, 24] }, { id: 2, role: 'link', label: 'Upload', bounds: [10, 50, 80, 24] }], texts: ['Info cards'] };
if (a[0] === 'windows') o = { ok: true, windows: [{ id: 7, app: 'Chrome', title: 'Cards', frontApp: true }] };
if (a[0] === 'ui' && fs.existsSync(${JSON.stringify(slow)})) await new Promise((r) => setTimeout(r, 1500));
console.log(JSON.stringify(o));
`);

function start() {
  const env = { ...process.env, HOME: home, USERPROFILE: home, JARVIS_DATA_DIR: data, JARVIS_DEVIN: FAKE_DEVIN, FAKE_DEVIN_LOG: devinLogFile, FAKE_DEVIN_CHAT: '1', JARVIS_HANDS: handsFake };
  for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_AGENT$/.test(k)) delete env[k];
  const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  child.stdout.on('data', () => {});
  return { err: () => err, send: (m) => child.stdin.write(`${JSON.stringify(m)}\n`), async stop() { child.stdin.end(); child.kill(); await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r))); } };
}
const settle = (ms) => new Promise((r) => setTimeout(r, ms));
const events = (kind) => (fs.existsSync(LOGS) ? fs.readdirSync(LOGS).filter((f) => f.endsWith('.log')).sort().flatMap((f) => fs.readFileSync(path.join(LOGS, f), 'utf8').split('\n')) : [])
  .filter((l) => l.split(' ')[1] === kind).map((l) => { try { return JSON.parse(l.slice(l.indexOf('{'))); } catch { return {}; } });
const sent = () => (fs.existsSync(devinLogFile) ? fs.readFileSync(devinLogFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l)).filter((l) => l.prompt).map((l) => l.prompt) : []);
const uiReads = () => (fs.existsSync(handsLog) ? fs.readFileSync(handsLog, 'utf8').trim().split('\n').filter((l) => JSON.parse(l)[0] === 'ui').length : 0);
const MARK = 'The front window, read for this request just now';

fs.mkdirSync(path.dirname(settings), { recursive: true });
fs.writeFileSync(settings, JSON.stringify({ provider: 'devin', model: 'devin/swe-2-1', lastModels: { devin: 'devin/swe-2-1' }, onboarded: true, introDone: true, setupVersion: 99, replies: 'text', morningBrief: false, allowActions: true, skipAllow: true }));
const s = start();
let turnsDone = 0;
async function ask(text) {
  s.send({ type: 'voice', text, area: null, ms: null, via: null });
  turnsDone++;
  for (let i = 0; i < 600; i++) { if (events('request_done').length >= turnsDone) return sent().at(-1); await settle(50); }
  assert.fail(`timed out on "${text}"\nstderr:\n${s.err().slice(-1500)}`);
}
try {
  for (let i = 0; i < 400 && events('start').length < 1; i++) await settle(50);

  // 1. Nothing about the screen: nothing is read and nothing is attached.
  let got = await ask('what is seven times eight?');
  assert.ok(!got.includes(MARK), 'a request about something else is sent as before');
  assert.equal(uiReads(), 0, 'and no window was read for it');
  assert.equal(events('front_read').length, 0);

  // 2. About the screen, by the router's words: the front window is read as the request arrives and is in what the model gets.
  got = await ask('click the Upload button');
  assert.ok(got.includes(MARK), 'the reading is in the live state of the request');
  assert.ok(got.includes('Chrome — Cards'), 'which window');
  assert.match(got, /Upload/, 'and its controls, as read_window lists them');
  assert.ok(got.indexOf(MARK) < got.indexOf('click the Upload button'), 'ahead of their words, inside the live state');
  assert.equal(uiReads(), 1, 'one read of the window');
  const first = events('front_read')[0];
  assert.equal(first.why, 'words');
  assert.equal(first.turn, events('request')[1].turn, 'made for this very request (so its ids are good for act_in_app)');
  assert.ok(first.chars > 0 && first.ms >= 0 && !first.late);

  // 3. The model looks at the screen itself: no words of the router's in the request, so nothing ahead of it, but a
  //    screen job is now under way…
  got = await ask('call read_window {}');
  assert.ok(!got.includes(MARK));
  assert.equal(uiReads(), 2, 'the model\'s own read');
  // …and the next request, which says nothing about the screen, gets the reading.
  got = await ask('and the one below it?');
  assert.ok(got.includes(MARK), 'a screen job under way carries over');
  assert.equal(events('front_read').at(-1).why, 'job');
  assert.equal(uiReads(), 3);
  // Chit-chat never does.
  got = await ask('thanks');
  assert.ok(!got.includes(MARK));
  assert.equal(uiReads(), 3);

  // 4. A slow read never holds the request up: it goes without, and the log says the reading came too late.
  fs.writeFileSync(slow, '');
  got = await ask('click the Upload button');
  assert.ok(!got.includes(MARK), 'sent without the reading');
  const late = events('front_read').at(-1);
  assert.equal(late.late, true);
  assert.equal(late.chars, 0);
  assert.ok(late.ms >= 350 && late.ms < 1200, `waited about 0.4 s, not the 1.5 s the read took (${late.ms} ms)`);
  console.log('screen ahead sidecar tests passed');
} finally {
  await s.stop();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}
