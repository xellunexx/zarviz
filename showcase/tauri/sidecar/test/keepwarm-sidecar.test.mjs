// The chat's Devin session kept warm, end to end: the real sidekick.mjs on the fake Devin CLI, with the interval and
// the idle window set in settings.json (here in fractions of a minute). After a request, a note goes to the same
// session every interval until the window has passed, then stops; the next request goes on in that session. With
// keepWarmEvery: 0 nothing is sent. Run: npm test
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SIDEKICK = fileURLToPath(new URL('../sidekick.mjs', import.meta.url));
const FAKE_DEVIN = fileURLToPath(new URL('./fakedevin.mjs', import.meta.url));
const { DEVIN_KEEP_WARM_NOTE, DEVIN_TOOL_NOTE } = await import('../devin.mjs');
const settle = (ms) => new Promise((r) => setTimeout(r, ms));

async function run(extra, check) {
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-keepwarm-')));
  const data = path.join(home, 'data'), jarvisDir = path.join(data, 'Jarvis');
  const LOGS = path.join(jarvisDir, 'Data', 'logs'), devinLog = path.join(home, 'devin.log');
  fs.mkdirSync(path.join(jarvisDir, 'Data'), { recursive: true });
  fs.writeFileSync(path.join(jarvisDir, 'Data', 'settings.json'), JSON.stringify({ provider: 'devin', model: 'devin/swe-2-1', lastModels: { devin: 'devin/swe-2-1' }, onboarded: true, introDone: true, setupVersion: 99, replies: 'text', morningBrief: false, primeAhead: false, ...extra }));
  const env = { ...process.env, HOME: home, USERPROFILE: home, JARVIS_DATA_DIR: data, JARVIS_DEVIN: FAKE_DEVIN, FAKE_DEVIN_LOG: devinLog, FAKE_DEVIN_CHAT: '1' };
  for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$/.test(k)) delete env[k];
  const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  child.stdout.on('data', () => {});
  const events = (kind) => (fs.existsSync(LOGS) ? fs.readdirSync(LOGS).filter((f) => f.endsWith('.log')).sort().flatMap((f) => fs.readFileSync(path.join(LOGS, f), 'utf8').split('\n')) : [])
    .filter((l) => l.split(' ')[1] === kind).map((l) => ({ at: Date.parse(l.split(' ')[0]), ...JSON.parse(l.slice(l.indexOf('{'))) }));
  const devin = () => (fs.existsSync(devinLog) ? fs.readFileSync(devinLog, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
  const until = async (pred, what, ms = 20000) => { for (let i = 0; i < ms / 50; i++) { if (pred()) return; await settle(50); } assert.fail(`timed out waiting for ${what}\nstderr:\n${err.slice(-1500)}`); };
  const ask = (text) => child.stdin.write(`${JSON.stringify({ type: 'voice', text, area: null, ms: null, via: null })}\n`);
  try {
    await until(() => events('start').length === 1, 'the start');
    const send = (m) => child.stdin.write(`${JSON.stringify(m)}
`);
    await check({ events, devin, until, ask, send });
  } finally {
    child.stdin.end(); child.kill();
    await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
  }
}

// Every 2.4 s for 6 s after the last request: notes at about 2.4 and 4.8 s, none after.
await run({ keepWarmEvery: 0.04, keepWarmFor: 0.1 }, async ({ events, devin, until, ask }) => {
  ask('what time is it');
  await until(() => events('request_done').length === 1, 'the first request');
  const end = events('request_done')[0].at;
  await until(() => events('keep_warm').length >= 2, 'two keep-warm notes');
  await settle(5000);
  const k = events('keep_warm');
  assert.equal(k.length, 2, `notes while the window lasted, then none (${k.map((x) => x.at - end).join(', ')} ms after the request)`);
  assert.ok(k.every((x) => x.ok && x.why === 'warmed'), JSON.stringify(k));
  assert.ok(k[0].at - end >= 2000 && k[0].at - end < 4000, `the first one interval after the request (${k[0].at - end} ms)`);
  assert.deepEqual([k[0].in, k[0].cacheRead, k[0].out], [100, 400, 7], 'what each cost is in the log');
  const prompts = devin().filter((l) => l.prompt);
  assert.equal(prompts.filter((p) => p.prompt === DEVIN_KEEP_WARM_NOTE).length, 2, 'the note alone, on the session');
  assert.equal(devin().filter((l) => l.argv).length, 1, 'the same Devin: none was started for it');
  // The next request goes on in that session, and starts the schedule again.
  ask('and tomorrow');
  await until(() => events('request_done').length === 2, 'the second request');
  const last = devin().filter((l) => l.prompt).at(-1);
  assert.ok(!last.prompt.includes(DEVIN_TOOL_NOTE) && last.prompt.includes('and tomorrow'), 'no opening block: the session went on');
  await until(() => events('keep_warm').length >= 3, 'the schedule again after the second request');
});
// Off in one setting.
await run({ keepWarmEvery: 0 }, async ({ events, devin, until, ask }) => {
  ask('what time is it');
  await until(() => events('request_done').length === 1, 'the request');
  await settle(4000);
  assert.equal(events('keep_warm').length, 0);
  assert.equal(devin().filter((l) => l.prompt).length, 1, 'only the request went to Devin');
});
// 3. The next note comes a full interval after the last turn, not on a fixed clock (review, 3 Dec): a request that
//    ended just before a tick got a note a moment later, while its cache was warm and a follow-up was likely.
await run({ keepWarmEvery: 0.04, keepWarmFor: 0.2 }, async ({ events, until, ask }) => {
  ask('what time is it');
  await until(() => events('request_done').length === 1, 'the first request');
  await until(() => events('keep_warm').length >= 1, 'the first note');
  await settle(1000); // the old clock's next tick is about 1.4 s away
  ask('and tomorrow');
  await until(() => events('request_done').length === 2, 'the second request');
  const end2 = events('request_done')[1].at;
  await until(() => events('keep_warm').length >= 2, 'the next note');
  const gap = events('keep_warm')[1].at - end2;
  assert.ok(gap >= 2000, `the next note a full interval after the second request (${gap} ms)`);
});
// 4. Only their own requests keep the notes going (review, 3 Dec): a turn nobody asked for (a due reminder, agent
//    news) restarted the window, so a reminder that repeats kept a note going every minute all night.
await run({ keepWarmEvery: 0.04, keepWarmFor: 0.1 }, async ({ events, until, ask }) => {
  ask('what time is it');
  await until(() => events('request_done').length === 1, 'the request');
  const end = events('request_done')[0].at;
  await settle(Math.max(0, end + 4000 - Date.now()));
  ask('(System, not the user: a reminder is due now: call the bank.)');
  await until(() => events('request_done').length === 2, 'the system turn');
  await settle(Math.max(0, end + 11000 - Date.now()));
  const at = events('keep_warm').map((k) => k.at - end);
  assert.equal(at.filter((ms) => ms > 6500).length, 0, `no note once 6 s have passed since their request (notes at ${at.join(', ')} ms)`);
});
// 5. Nothing goes out while the typing bar is open (review, 3 Dec): they are writing a request, which would then have
//    had to cancel the note.
await run({ keepWarmEvery: 0.04, keepWarmFor: 0.2 }, async ({ events, until, ask, send }) => {
  ask('what time is it');
  await until(() => events('request_done').length === 1, 'the request');
  send({ type: 'write_tap' });
  await until(() => events('write_tap').length === 1, 'the bar opening');
  const opened = Date.now();
  await settle(6000);
  assert.equal(events('keep_warm').filter((k) => k.at > opened).length, 0, 'no note while the bar is open');
  send({ type: 'write_tap' }); // and closed
});
console.log('keep-warm sidecar tests passed');
