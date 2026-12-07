// What Jarvis says about something added while a job runs, and the spoken Stop (live log, 7 Dec 2026): a steer is taken
// in by the engine at its next step, not when it is said, so "I'm working that in now" on every remark during a
// four-minute model call was a lie said over and over, and a spoken "stop" was only steered in where nothing could see
// it. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { steerAck, matchStopCommand, SAID } from '../sidelane.mjs';

// The first remark waiting is said once, out loud, truthfully; more while it waits are only shown; when the engine
// really takes one, that is shown, without a voice, for the oldest one waiting.
{
  const shown = [];
  const ack = steerAck((heard, text, opts) => shown.push({ heard, text, silent: !!opts?.silent }));
  ack.pushed('use blue');
  ack.pushed('and bigger');
  ack.pushed('and centred');
  assert.deepEqual(shown, [
    { heard: 'use blue', text: SAID.steerNext, silent: false },
    { heard: 'and bigger', text: SAID.steerMore, silent: true },
    { heard: 'and centred', text: SAID.steerMore, silent: true },
  ], 'one spoken acknowledgement, never a loop');
  assert.ok(!/working that in now/i.test(SAID.steerNext), 'not claimed as taken before it is');
  assert.match(SAID.steerNext, /next step/i);
  assert.match(SAID.steerNext, /stop/i, 'and it says how to cut in');
  assert.equal(ack.waiting, 3);
  shown.length = 0;
  assert.equal(ack.taken(), true);
  assert.equal(ack.taken(), true);
  assert.deepEqual(shown, [
    { heard: 'use blue', text: SAID.taken, silent: true },
    { heard: 'and bigger', text: SAID.taken, silent: true },
  ], 'taken: shown in order, silently');
  assert.equal(ack.waiting, 1);
  shown.length = 0;
  ack.pushed('one more');
  assert.equal(shown[0].silent, true, 'one is still waiting, so this one is only shown');
  assert.equal(ack.taken(), true); assert.equal(ack.taken(), true);
  assert.equal(ack.taken(), false, 'nothing waiting: nothing shown');
  shown.length = 0;
  ack.pushed('later');
  assert.deepEqual(shown, [{ heard: 'later', text: SAID.steerNext, silent: false }], 'nothing waiting again: said once more');
  ack.reset();
  assert.equal(ack.waiting, 0, 'a new job starts with nothing waiting');
}
// One entry per remark: "taken" carries the same key as the remark's own acknowledgement, so the pin is updated, not doubled.
{
  const got = [];
  const ack = steerAck((heard, text, opts) => got.push({ heard, text, key: opts?.key }));
  ack.pushed('a'); ack.pushed('b'); ack.taken(); ack.taken();
  assert.ok(got.every((g) => typeof g.key === 'string' && g.key.startsWith('steer-')), 'every acknowledgement is keyed');
  assert.equal(got[2].key, got[0].key, 'a taken is keyed like its own remark');
  assert.equal(got[3].key, got[1].key);
  assert.notEqual(got[0].key, got[1].key, 'two remarks, two entries');
  const other = [];
  steerAck((h, t, o) => other.push(o.key)).pushed('a');
  assert.notEqual(other[0], got[0].key, 'keys never repeat across runs (the overlay keeps its pins through a sidecar restart)');
}

// A whole message that is only a stop command is the Stop button; anything with more in it is not.
{
  for (const s of ['stop', 'Stop.', 'STOP!', 'stop it', 'stop that', 'stop now', 'stop stop stop', 'cancel', 'cancel that', 'abort',
    'Jarvis, stop', 'hey Jarvis stop', 'stop, Jarvis', 'stop please', 'please stop', 'ok stop', "that's enough",
    'стоп', 'Спри!', 'спри се', 'спирай', 'Джарвис, спри', 'откажи', 'прекрати', 'стига', 'спри моля', 'спри го', 'спри това', 'спрете', 'достатъчно', 'Джарвисе, спри', 'стоп стоп'])
    assert.equal(matchStopCommand(s), true, `stop command: ${s}`);
  for (const s of ['', 'stop using the green logo', "don't stop", 'stop the music and play jazz', 'how do I stop a process',
    'cancel my 3pm meeting', 'wait', 'no', 'stopwatch', 'спри музиката', 'не спирай', 'Jarvis'])
    assert.equal(matchStopCommand(s), false, `not a stop command: ${s}`);
  assert.equal(matchStopCommand('Friday, stop', { wakeWord: 'Friday' }), true, 'their own wake name');
}

// The sidekick wiring (sidekick.mjs is one big module with the app around it, so its source is checked).
{
  const src = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const at = (re, what) => { const m = src.match(re); assert.ok(m, what); return m.index; };
  // Every steer, direct or through the side lane, is acknowledged in one place, when the engine accepted it.
  at(/if \(ok\) \{ jobSteers\.push\(\{ text: String\(text\), byVoice: !!byVoice \}\); steerSaid\.pushed\(text\); \}/, 'acknowledged where it is steered');
  assert.ok(!/aside\(text, SAID\.taken\)/.test(src), 'never "taken" on push');
  at(/if \(e\.type === 'steering_message'\) steerSaid\.taken\(\);\n\s+else if \(e\.type === 'text_delta'\)/, 'shown as taken when the engine took it');
  at(/jobSteers = \[\]; steerSaid\.reset\(\);/, 'reset per job');
  // A spoken or typed stop is the Stop button, checked before anything is steered in.
  const voiceStop = at(/function heardByVoice\(text, extra = \{\}\) \{\n\s+if \(stopSaid\(text, true\)\) return;/, 'voice: stop first');
  const typedStop = at(/const clean = text\.trim\(\);\n\s+if \(stopSaid\(clean, false\)\) return;/, 'typed: stop first');
  assert.ok(voiceStop > 0 && typedStop > 0);
  at(/void onMenu\('stop', byVoice \? 'voice' : 'typed'\)/, 'the same path as the Stop button');
  // Like the button, at any moment: also while a request waits behind a warm-up or a retry, never sent to the model.
  at(/function stopSaid\(text, byVoice\) \{\n\s+if \(!matchStopCommand\(text, \{ wakeWord: wakeName\(config\) \}\)\) return false;/, 'stop is not gated on busy');
  // What the engine accepted but no turn took in is never silently left: run next, or after a retry; let go on Stop.
  at(/\+ \(typeof agent\?\.releaseUntakenSteers === 'function' \? agent\.releaseUntakenSteers\(\) : 0\);/, 'Claude Code leftovers counted');
  const retryGate = at(/if \(held && !stoppedBy && retryNext\) planOutSteers\.push\(\.\.\.jobSteers\.slice\(-held\)\);/, 'after a retry, not "as I finished"');
  const lateGate = at(/else if \(held && !stoppedBy\) lateSteers = jobSteers\.slice\(-held\);/, 'else the next request');
  assert.ok(retryGate < lateGate);
  // An aside can update its own pin.
  at(/ui\(\{ kind: 'aside', heard: String\(heard \?\? ''\), text: String\(text \?\? ''\), \.\.\.\(key \? \{ key: String\(key\) \} : \{\}\) \}\);/, 'aside carries its key');
  const host = fs.readFileSync(new URL('../../../jarvis/host.js', import.meta.url), 'utf8');
  assert.match(host, /Jarvis\.pins\?\.aside\?\.\(m\.heard, m\.text, m\.key\)/, 'the overlay passes the key on');
  // The request's turn number exists in the finally even when the request failed before it started.
  const decl = at(/\n  let turn = null;\n  try \{/, 'turn declared before the try');
  const assign = at(/\n    turn = startRequest\(\);/, 'assigned inside it');
  assert.ok(decl < assign);
  assert.ok(!/const turn = startRequest\(\)/.test(src), 'no block-scoped turn the finally cannot see');
}
console.log('steer ack tests: passed');
