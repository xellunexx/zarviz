// Failed agent requests must not crash the sidecar. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { AgentStream } from '@kenkaiiii/gg-agent';
import { agentEvents, modelWatch, retryAfterSilentModel, stallWatch } from '../agentstream.mjs';

const unhandled = [];
process.on('unhandledRejection', (e) => unhandled.push(e));

async function* failing() { yield { type: 'text_delta', text: 'Hi' }; throw new Error('Insufficient Balance'); }

// Regression: a provider error (no credits, bad sign-in) left an unhandled rejection that killed the sidecar.
const seen = [];
await assert.rejects(async () => {
  for await (const e of agentEvents(new AgentStream(failing(), () => {}))) seen.push(e.type);
}, /Insufficient Balance/, 'the error still reaches the caller');
assert.deepEqual(seen, ['text_delta'], 'events before the error still arrive');
await new Promise((r) => setTimeout(r, 50));
assert.deepEqual(unhandled, [], 'no unhandled rejection');

async function* ok() { yield { type: 'text_delta', text: 'OK' }; return 'done'; }
const types = [];
for await (const e of agentEvents(new AgentStream(ok(), () => {}))) types.push(e.type);
assert.deepEqual(types, ['text_delta'], 'a normal run is unchanged');
// Regression: a request that stopped hearing back from the model waited forever with no word to the user.
{
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));
  let stalls = 0;
  const w = stallWatch(60, () => stalls++);
  await wait(30); w.event({ type: 'text_delta' }); await wait(40);
  assert.equal(stalls, 0, 'each event restarts the wait');
  await wait(40);
  assert.equal(stalls, 1, 'silence past the limit stalls, once');
  let held = 0;
  const t = stallWatch(40, () => held++);
  t.event({ type: 'tool_call_start', toolCallId: 'a' }); await wait(80);
  assert.equal(held, 0, 'a running tool (maybe waiting on the user) pauses it');
  t.event({ type: 'tool_call_end', toolCallId: 'a' }); await wait(60);
  assert.equal(held, 1, 'the wait starts again once the tool is done');
  let stopped = 0;
  const u = stallWatch(30, () => stopped++); u.stop(); await wait(50);
  assert.equal(stopped, 0, 'stop() cancels it');
}
// Fake-clock thresholds: amber at 20, spoken at 60 once, abort at 180; tools pause the whole watchdog.
{
  let now = 0, next = 1; const timers = [];
  const setTimer = (fn, ms) => { const t = { id: next++, at: now + ms, fn, off: false }; timers.push(t); return t; };
  const clearTimer = (t) => { t.off = true; };
  const advance = (ms) => {
    now += ms;
    for (;;) {
      const due = timers.filter((t) => !t.off && t.at <= now).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      due.off = true; due.fn();
    }
  };
  const waiting = []; let stalls = 0;
  const w = modelWatch({ amberMs: 20, speakMs: 60, abortMs: 180, onWaiting: (ms) => waiting.push(ms), onStall: () => stalls++, setTimer, clearTimer });
  advance(20); assert.deepEqual(waiting, [20]);
  advance(40); assert.deepEqual(waiting, [20, 60]);
  advance(119); assert.equal(stalls, 0);
  advance(1); assert.equal(stalls, 1, 'the silent model call is aborted at 180');

  now = 0; waiting.length = 0; stalls = 0; timers.length = 0;
  const held = modelWatch({ amberMs: 20, speakMs: 60, abortMs: 180, onWaiting: (ms) => waiting.push(ms), onStall: () => stalls++, setTimer, clearTimer });
  held.event({ type: 'tool_call_start', toolCallId: 'a' });
  advance(500); assert.equal(stalls, 0, 'a running tool is never aborted');
  held.event({ type: 'tool_call_end', toolCallId: 'a' });
  advance(180); assert.equal(stalls, 1, 'the wait starts again only after the tool ends');
  held.stop();

  // Regression: the retry after a silent model must resend the operator's request, not Jarvis's own warning.
  const original = { text: 'build the activity stream', image: 'IMG', note: '', byVoice: false, listenAfter: false, news: null };
  let retried = null;
  now = 0; timers.length = 0;
  modelWatch({
    amberMs: 20, speakMs: 60, abortMs: 180,
    onStall: () => { retried = retryAfterSilentModel(original, 'No answer from the fake silent model.', 1); },
    setTimer, clearTimer,
  });
  advance(180);
  assert.equal(retried.text, original.text, 'the retried prompt is the original request');
  assert.equal(retried.info.text, 'No answer from the fake silent model.', 'the warning is only retry metadata');
  assert.equal(retried.info.requestText, original.text, 'the retry can recognize its own request');
  assert.equal(retried.info.count, 1);
}
// Regression: the one-minute warning rides on the turn's already-open voice. The three-minute stall notice does not:
// that voice is aborted at once, so the notice gets a fresh voice after the abort (covered behaviorally in stallvoice-sidecar).
{
  const sidekick = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  assert.match(sidekick, /function voiceOnly\(text, openVoice = null\)/, 'warnings can use the open turn voice');
  assert.match(sidekick, /voiceOnly\(waiting, voice\)/, 'the one-minute warning uses the turn voice');
  assert.doesNotMatch(sidekick, /voiceOnly\(notice, voice\)/, 'the stall notice is not queued on the voice being aborted');
  assert.match(sidekick, /if \(stallNotice\) voiceOnly\(stallNotice\)/, 'the stall notice is spoken after the abort');
}
console.log('agent stream ok');
