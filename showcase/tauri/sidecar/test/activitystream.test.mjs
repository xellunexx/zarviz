// Ordered activity stream events: sequence, wording and privacy. The renderer must be able to sort by seq alone.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createActivityStream, streamToolWords } from '../activitystream.mjs';

let t = 1_000;
const sent = [], logged = [];
const stream = createActivityStream({ now: () => (t += 100), send: (e) => sent.push({ ...e }), log: (e) => logged.push({ ...e }) });

stream.heard('turn-1');
stream.thinking('turn-1', 'Claude Fable 5.2');
stream.toolStart('turn-1', 'one', 'read_file', { path: 'C:\\Users\\me\\secret\\notes.md' });
stream.toolStart('turn-1', 'two', 'unknown_future_tool', { anything: 'secret' });
t += 900;
stream.toolEnd('turn-1', 'two', false);
t += 900;
stream.toolEnd('turn-1', 'one', false);
stream.answering('turn-1');
stream.done('turn-1', 4_200, 2);

assert.deepEqual(sent.map((e) => e.seq), [1, 2, 3, 4, 5, 6, 7, 8], 'strict emission order');
assert.deepEqual(logged, sent, 'the day-log record is the same stream');
assert.equal(sent[0].phase, 'heard');
assert.equal(sent[2].text, 'Reading notes.md', 'file basename only');
assert.equal(sent[3].text, 'Using unknown_future_tool', 'unknown tools are never invisible');
assert.equal(sent[4].text, 'Used unknown_future_tool');
assert.equal(sent[5].text, 'Read notes.md');
assert.ok(sent[4].ms < sent[5].ms, 'parallel tools keep independent elapsed times');
assert.equal(sent.at(-1).text, 'Done in 4s · 2 model calls');
for (const e of sent) {
  assert.ok(!/[\\/]/.test(e.text), `no path separator in ${e.text}`);
  assert.ok(!/secret|--version|-rf|sk-|token/i.test(e.text), `no private args or values in ${e.text}`);
}

// A refusal/stall/stop row is plain, ordered and stateful.
stream.refused('turn-2', 'My Claude login stopped working. Sign in again.');
stream.stalled('turn-2', 'Still waiting for Claude (20 s)', 20_000);
stream.stopped('turn-2', 21_000);
assert.deepEqual(sent.slice(-3).map((e) => [e.phase, e.state]), [['refused', 'failed'], ['stalled', 'waiting'], ['stopped', 'failed']]);

// send_agent's tool end is the launch, never the lane's end; the lane end is emitted separately when it really finishes.
stream.toolStart('turn-agent', 'agent-call', 'send_agent', {}, 'agent');
stream.toolEnd('turn-agent', 'agent-call', false, 'agent');
stream.agentDone('turn-agent', 'Build the report', false, 61_000);
assert.deepEqual(sent.slice(-3).map((e) => [e.phase, e.state, e.text]), [
  ['agent', 'running', 'Starting agent'],
  ['agent', 'done', 'Agent started'],
  ['agent', 'done', 'Build the report finished'],
]);

// Every failed or cut-off turn closes its open Speaking row, then closes the turn itself.
stream.speaking('turn-3');
stream.close('turn-3', { speaking: true, ms: 1200 });
assert.deepEqual(sent.slice(-2).map((e) => [e.phase, e.state, e.text]), [
  ['speaking', 'failed', 'Speaking stopped'],
  ['stopped', 'failed', 'Stopped'],
]);

// The sidecar uses that close-out in prompt()'s finally, and the capsule ends the turn on a refusal too.
const sidekick = fs.readFileSync(fileURLToPath(new URL('../sidekick.mjs', import.meta.url)), 'utf8');
const notch = fs.readFileSync(fileURLToPath(new URL('../../../jarvis/notch.js', import.meta.url)), 'utf8');
assert.match(sidekick, /if \(!stalled && !controller\.signal\.aborted\) \{ activityStream\.done/, 'done is only for a successful turn');
assert.match(sidekick, /if \(activityTurn && !activityClosed\) activityStream\.close\(activityTurn, \{ speaking: speakingOpen/, 'every other prompt exit closes the stream');
assert.match(notch, /ev\.phase === 'done' \|\| ev\.phase === 'refused' \|\| ev\.phase === 'stopped'/, 'refusals end the open activity turn');

// The pinned plan is per turn: it clears at turn start/end, the × applies only to that turn, and cards still receive it.
const host = fs.readFileSync(fileURLToPath(new URL('../../../jarvis/host.js', import.meta.url)), 'utf8');
assert.match(sidekick, /type: 'trail', turn: requestNo/, 'trail events carry their request turn');
assert.match(notch, /ev\.phase === 'heard'\) \{ st\.activityOpen = true; st\.activityDoneAt = 0; st\.plan = null/, 'a new request clears the old plan');
assert.match(notch, /st\.activityDoneAt = performance\.now\(\); st\.plan = null/, 'the end of a request clears its plan');
assert.match(notch, /e\.turn != null && e\.turn === st\.planDismissedTurn/, 'the plan close applies only to its own turn');
assert.match(notch, /st\.activityDoneAt = 0; close\(\)/, 'the idle close consumes the done timestamp');
assert.match(host, /case 'trail': if \(notchOn\(\)\) N\(\)\.setPlan\?\.\(e\); a\.cards\?\.trail\(e\); break;/, 'cards receive the trail even while the capsule shows it');
assert.match(sidekick, /finished: \(a\) => \{ lanes\?\.laneFinished\(a\); agentActivityDone\(a\); \}/, 'the activity stream hears the real agent lane end');
assert.match(sidekick, /activityStream\.agentDone\(a\.turn, a\.title/, 'the lane-end row carries its launching turn and agent name');

// Command wording exposes only the executable basename, not arguments.
assert.deepEqual(streamToolWords('run_command', { command: '"C:\\Tools\\node.exe" secret-script.js --key=abc' }), ['Running node.exe', 'Ran node.exe']);
console.log('activitystream tests: passed');
