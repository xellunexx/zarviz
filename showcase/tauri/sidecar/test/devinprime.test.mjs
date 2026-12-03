// A new Devin session made ready ahead of the first message: DevinChatAgent.prime() (devin.mjs) against the fake ACP
// Devin (test/fakedevin.mjs). A new session's first call reads its instructions and the conversation so far uncached
// (2 Dec 2026: 76,000 to 97,000 tokens, and the first round on a new session took 27.5 s against 16.7 s on a running
// one). prime() sends that opening block alone, at a moment when nobody is waiting, so the first real message goes
// without it. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-devinprime-')));
process.env.FAKE_DEVIN_LOG = path.join(tmp, 'devin.log');
process.env.FAKE_DEVIN_HOLD = 'HOLD-THIS-ONE';
const fake = fileURLToPath(new URL('./fakedevin.mjs', import.meta.url));
const { DEVIN_PREFIX, DEVIN_PRIME_NOTE, DEVIN_TOOL_NOTE, DevinChatAgent, closeDevinChat } = await import('../devin.mjs');
const devin = { bin: process.execPath, args: [fake] };
const log = () => (fs.existsSync(process.env.FAKE_DEVIN_LOG) ? fs.readFileSync(process.env.FAKE_DEVIN_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const reset = () => { closeDevinChat(); fs.rmSync(process.env.FAKE_DEVIN_LOG, { force: true }); };
const tools = [{ name: 'echo', description: 'Echo', parameters: z.object({ text: z.string() }), execute: async ({ text }) => `JARVIS:${text}` }];
const LIVE = '\n[live block]\nLAST LINE';
const transformContext = async (msgs) => msgs.map((m, i) => (i === msgs.length - 1 ? { ...m, content: `${m.content}${LIVE}` } : m));
const make = (o = {}) => new DevinChatAgent({ model: `${DEVIN_PREFIX}swe-chat`, system: 'You are Jarvis.', tools, cwd: tmp, devin, transformContext, sessionKey: 's1', signal: new AbortController().signal, ...o });
async function turn(agent, content) {
  const events = [];
  for await (const e of agent.prompt(content)) events.push(e);
  return { events, text: events.filter((e) => e.type === 'text_delta').map((e) => e.text).join('') };
}
const settle = (ms) => new Promise((r) => setTimeout(r, ms));

try {
  // 1. A new conversation: the opening block goes ahead, alone; the first message then goes without it.
  let a = make();
  let r = await a.prime();
  assert.equal(r.primed, true, r.why);
  assert.equal(typeof r.ms, 'number');
  assert.deepEqual(r.usage, { inputTokens: 100, outputTokens: 7, cacheRead: 400 }, 'what the warm-up cost is reported, for the log');
  let p = log().filter((l) => l.prompt);
  assert.equal(p.length, 1, 'one prompt went to Devin');
  assert.equal(p[0].blocks.length, 1);
  assert.ok(p[0].blocks[0].text.startsWith(`${DEVIN_TOOL_NOTE}\n\nYou are Jarvis.`), 'its tool note and the agent prompt, as a first message carries them');
  assert.ok(p[0].blocks[0].text.endsWith(DEVIN_PRIME_NOTE), 'then that nobody is waiting yet');
  assert.match(DEVIN_PRIME_NOTE, /ready/);
  assert.match(DEVIN_PRIME_NOTE, /don't call any tool/, 'it asks for no tool call: the warm-ups that listed the tools took 20 to 24 s, against 8 to 14');
  assert.deepEqual(a.getMessages().map((m) => m.role), ['system'], 'nothing of the warm-up is in our conversation');

  let t = await turn(a, 'Hello there');
  assert.equal(t.text, 'Echo: LAST LINE');
  p = log().filter((l) => l.prompt);
  assert.equal(p.length, 2);
  assert.deepEqual(p[1].blocks, [{ type: 'text', text: `Hello there${LIVE}` }], 'the first message goes alone: Devin already has the opening block');
  assert.equal(log().filter((l) => l.argv).length, 1, 'on the same Devin and session');
  assert.deepEqual(a.getMessages().map((m) => m.role), ['system', 'user', 'assistant']);

  // Nothing to do once Devin knows the conversation: no second warm-up, before or after a rebuild of the agent.
  r = await a.prime();
  assert.equal(r.primed, false);
  assert.equal(r.why, 'known');
  a = make({ priorMessages: a.getMessages().filter((m) => m.role !== 'system') });
  assert.equal((await a.prime()).why, 'known');
  assert.equal(log().filter((l) => l.prompt).length, 2, 'no prompt was sent for either');
  t = await turn(a, 'And again');
  assert.deepEqual(log().filter((l) => l.prompt).at(-1).blocks, [{ type: 'text', text: `And again${LIVE}` }]);

  // 2. A conversation that started before this session: the warm-up carries it as the transcript, once.
  reset();
  const past = [{ role: 'user', content: 'Remember the number 42.' }, { role: 'assistant', content: [{ type: 'text', text: 'Got it: 42.' }] }];
  a = make({ sessionKey: 's2', priorMessages: past });
  assert.equal((await a.prime()).primed, true);
  p = log().filter((l) => l.prompt);
  assert.match(p[0].blocks[0].text, /<conversation_so_far>[\s\S]*Remember the number 42\.[\s\S]*Got it: 42\./, 'the conversation so far rides along');
  await turn(a, 'What was it?');
  p = log().filter((l) => l.prompt);
  assert.deepEqual(p[1].blocks, [{ type: 'text', text: `What was it?${LIVE}` }], 'and is not sent again');
  assert.equal(log().filter((l) => l.argv).length, 1);

  // 3. The conversation changed after the warm-up (a fold replaced old turns): that session no longer fits, so the
  //    next message starts a fresh one with the opening block, as it always did.
  reset();
  a = make({ sessionKey: 's3', priorMessages: past });
  assert.equal((await a.prime()).primed, true);
  a = make({ sessionKey: 's3', priorMessages: [{ role: 'user', content: '[Summary of the earlier conversation] They like 42.' }, { role: 'assistant', content: [{ type: 'text', text: 'Noted.' }] }] });
  await turn(a, 'Go on');
  p = log().filter((l) => l.prompt);
  assert.equal(log().filter((l) => l.argv).length, 2, 'a new Devin for the changed conversation');
  assert.ok(p.at(-1).blocks[0].text.startsWith(DEVIN_TOOL_NOTE), 'which gets the opening block with the message');
  assert.match(p.at(-1).blocks[0].text, /They like 42\./);
  assert.ok(!p.at(-1).blocks[0].text.includes(DEVIN_PRIME_NOTE), 'a real message never carries the warm-up note');

  // 4. A message arrives while the warm-up is still being read: it waits for the warm-up, then goes on that session
  //    without the opening block. Cancelling it instead (as this first did) threw away a block Devin was already
  //    reading and started a second Devin: measured live, 4 of 5 such first requests then took 12.3 to 36.7 s.
  reset();
  process.env.FAKE_DEVIN_DELAY_MS = '1500'; // Devin takes 1.5 s over each prompt
  a = make({ sessionKey: 's4' });
  let warming = a.prime();
  await settle(400);
  t = await turn(a, 'Quick question');
  assert.equal((await warming).primed, true, 'the warm-up finished');
  assert.equal(t.text, 'Echo: LAST LINE', 'the message is answered');
  assert.equal(log().filter((l) => l.argv).length, 1, 'on the same Devin');
  assert.deepEqual(log().filter((l) => l.prompt).at(-1).blocks, [{ type: 'text', text: `Quick question${LIVE}` }], 'without the opening block');
  delete process.env.FAKE_DEVIN_DELAY_MS;

  // 5. A warm-up still going past the wait (primeWaitMs, 20 s unless set): the message cancels it and goes to a fresh
  //    session with the opening block, as before.
  reset();
  a = make({ sessionKey: 's5', system: 'You are Jarvis. HOLD-THIS-ONE', primeWaitMs: 1000 });
  warming = a.prime();
  await settle(400);
  const t0 = Date.now();
  // The real message must not be held: its own first block carries the same system text, so this Devin holds it too;
  // a second agent on the same conversation with a system text the fake answers at once stands in for "the message".
  const b = make({ sessionKey: 's5', system: 'You are Jarvis.', primeWaitMs: 1000 });
  t = await turn(b, 'Quick question');
  assert.equal((await warming).primed, false);
  assert.equal((await warming).why, 'cancelled');
  assert.equal(t.text, 'Echo: LAST LINE', 'the message is answered');
  assert.ok(Date.now() - t0 < 5000, `after the wait, not the whole warm-up (${Date.now() - t0} ms)`);
  assert.ok(log().filter((l) => l.prompt).at(-1).blocks[0].text.startsWith(DEVIN_TOOL_NOTE), 'with the opening block, on a session that never had the warm-up');

  // 6. Stopped while it waits for the warm-up (Stop, or a typed request that interrupts it): it stops at once and its
  //    message never goes to Devin. Before, the wait ignored the stop until the warm-up ended (up to 20 s) and then
  //    sent the message anyway: Devin ran it in full, its tool calls included, with nobody listening (review, 3 Dec).
  reset();
  process.env.FAKE_DEVIN_DELAY_MS = '1500';
  const stop6 = new AbortController();
  a = make({ sessionKey: 's6', signal: stop6.signal });
  warming = a.prime();
  await settle(300);
  const s6 = Date.now();
  const stopped6 = turn(a, 'Delete the old builds');
  await settle(200);
  stop6.abort();
  t = await stopped6;
  const took6 = Date.now() - s6;
  assert.ok(took6 < 900, `it stopped when told, not when the warm-up ended (${took6} ms)`);
  assert.equal(t.text, '', 'nothing was answered');
  assert.equal((await warming).primed, true, 'the warm-up itself goes on and finishes');
  await settle(300);
  assert.equal(log().filter((l) => l.prompt?.includes('Delete the old builds')).length, 0, 'the stopped message never reached Devin');
  delete process.env.FAKE_DEVIN_DELAY_MS;
  // The next message is answered. The stopped one stays in the history, as any stopped request does; Devin never
  // had it, so it gets the conversation again, with it.
  a.setSignal(new AbortController().signal);
  t = await turn(a, 'What time is it');
  assert.equal(t.text, 'Echo: LAST LINE', 'the next message is answered');
  const next6 = log().filter((l) => l.prompt).at(-1);
  assert.ok(next6.blocks[0].text.startsWith(DEVIN_TOOL_NOTE) && next6.blocks[0].text.includes('Delete the old builds'), 'with the conversation, the stopped message in it');

  // 7. A stop that comes after the waits but before the message goes out (here while the live block is being made)
  //    still keeps the message from Devin: the cancel alone only reaches a turn that is already running.
  reset();
  const stop7 = new AbortController();
  a = make({ sessionKey: 's7', signal: stop7.signal });
  t = await turn(a, 'Warm this session up');
  assert.equal(t.text, 'Echo: LAST LINE');
  const sent7 = log().filter((l) => l.prompt).length;
  a.options = { ...a.options, transformContext: async (msgs) => { stop7.abort(); return transformContext(msgs); } };
  t = await turn(a, 'Format the disk');
  await settle(300);
  assert.equal(t.text, '', 'nothing was answered');
  assert.equal(log().filter((l) => l.prompt).length, sent7, 'nothing more went to Devin');
  console.log('devin prime tests passed');
} finally {
  closeDevinChat();
  await settle(300);
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
