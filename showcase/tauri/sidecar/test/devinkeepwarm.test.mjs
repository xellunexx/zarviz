// Keeping the chat's Devin session warm: DevinChatAgent.keepWarm() (devin.mjs) against the fake ACP Devin. A one-line
// message on the same session while nothing is going on, so the model's prompt cache stays fresh (2 Dec 2026: misses
// jumped after 5 idle minutes, and a miss re-reads about 90,000 tokens). It never starts a session, never touches our
// history, and a real message that arrives meanwhile cancels it and goes on in the same session. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-devinkeepwarm-')));
process.env.FAKE_DEVIN_LOG = path.join(tmp, 'devin.log');
process.env.FAKE_DEVIN_HOLD = 'HOLD-THIS-ONE';
const fake = fileURLToPath(new URL('./fakedevin.mjs', import.meta.url));
const { DEVIN_KEEP_WARM_NOTE, DEVIN_PREFIX, DEVIN_TOOL_NOTE, DevinChatAgent, KEEP_WARM_EVERY_MIN, KEEP_WARM_FOR_MIN, closeDevinChat, keepWarmMs } = await import('../devin.mjs');

// The schedule sidekick.mjs keeps (keepWarmEvery, keepWarmFor in settings): a note every minute, for 30 minutes after
// the last request. Every minute because Devin kept an idle session's cache about 60 s (2 Dec 2026: all but 140 of
// 96,396 tokens cached after 60 s idle, at most 10,240 after 120 to 300 s), so notes every 4 minutes never found it
// warm, while notes every minute found it warm 12 times in 12.
assert.equal(KEEP_WARM_EVERY_MIN, 1, 'a note every minute');
assert.equal(KEEP_WARM_FOR_MIN, 30, 'for 30 minutes after the last request');
assert.equal(keepWarmMs(undefined, KEEP_WARM_EVERY_MIN), 60_000, 'not set: the default');
assert.equal(keepWarmMs(0, KEEP_WARM_EVERY_MIN), 0, '0: off');
assert.equal(keepWarmMs(0.5, KEEP_WARM_EVERY_MIN), 30_000, 'fractions of a minute');
assert.equal(keepWarmMs(-1, KEEP_WARM_EVERY_MIN), 60_000, 'a negative number: the default');
assert.equal(keepWarmMs('4', KEEP_WARM_EVERY_MIN), 60_000, 'not a number: the default');
assert.equal(keepWarmMs(Infinity, KEEP_WARM_FOR_MIN), 1_800_000, 'not finite: the default');
const devin = { bin: process.execPath, args: [fake] };
const log = () => (fs.existsSync(process.env.FAKE_DEVIN_LOG) ? fs.readFileSync(process.env.FAKE_DEVIN_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const reset = () => { closeDevinChat(); fs.rmSync(process.env.FAKE_DEVIN_LOG, { force: true }); };
const tools = [{ name: 'echo', description: 'Echo', parameters: z.object({ text: z.string() }), execute: async ({ text }) => `JARVIS:${text}` }];
const make = (o = {}) => new DevinChatAgent({ model: `${DEVIN_PREFIX}swe-chat`, system: 'You are Jarvis.', tools, cwd: tmp, devin, sessionKey: 'k1', signal: new AbortController().signal, ...o });
async function turn(agent, content) {
  const events = [];
  for await (const e of agent.prompt(content)) events.push(e);
  return { events, text: events.filter((e) => e.type === 'text_delta').map((e) => e.text).join('') };
}
const settle = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  // 1. No session yet: nothing is sent, and none is started for it.
  let a = make();
  let r = await a.keepWarm();
  assert.equal(r.warmed, false); assert.equal(r.why, 'no session');
  assert.equal(log().filter((l) => l.argv).length, 0, 'no Devin was started for it');

  // 2. A session that has had a turn: the note goes to that same session, alone; our history is untouched.
  await turn(a, 'Hello there');
  r = await a.keepWarm();
  assert.equal(r.warmed, true, r.why);
  assert.deepEqual(r.usage, { inputTokens: 100, outputTokens: 7, cacheRead: 400 }, 'what it cost, for the log');
  let p = log().filter((l) => l.prompt);
  assert.equal(p.length, 2);
  assert.deepEqual(p[1].blocks, [{ type: 'text', text: DEVIN_KEEP_WARM_NOTE }]);
  assert.match(DEVIN_KEEP_WARM_NOTE, /nobody is waiting/);
  assert.equal(log().filter((l) => l.argv).length, 1, 'the same Devin and session');
  assert.deepEqual(a.getMessages().map((m) => m.role), ['system', 'user', 'assistant'], 'nothing of it in our conversation');
  // The next message goes on in that session, without the opening block.
  await turn(a, 'And again');
  p = log().filter((l) => l.prompt);
  assert.deepEqual(p.at(-1).blocks, [{ type: 'text', text: 'And again' }]);
  assert.equal(log().filter((l) => l.argv).length, 1);

  // 3. A real message while the note is out: the note is cancelled, the message is answered at once, same session.
  reset();
  a = make({ system: 'You are Jarvis.' });
  await turn(a, 'First');
  const warming = a.keepWarm({ note: `${DEVIN_KEEP_WARM_NOTE} HOLD-THIS-ONE` });
  await settle(400);
  const t0 = Date.now();
  const t = await turn(a, 'Quick question');
  assert.equal((await warming).why, 'cancelled');
  assert.equal(t.text, 'Echo: Quick question');
  assert.ok(Date.now() - t0 < 5000, `without waiting for the note (${Date.now() - t0} ms)`);
  assert.equal(log().filter((l) => l.argv).length, 1, 'still the same session: a cancelled note leaves nothing it would need');
  assert.deepEqual(log().filter((l) => l.prompt).at(-1).blocks, [{ type: 'text', text: 'Quick question' }]);
  console.log('devin keep-warm tests passed');
} finally {
  closeDevinChat();
  await settle(300);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
