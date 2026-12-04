// Ordered activity stream events: sequence, wording and privacy. The renderer must be able to sort by seq alone.
import assert from 'node:assert/strict';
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

// Command wording exposes only the executable basename, not arguments.
assert.deepEqual(streamToolWords('run_command', { command: '"C:\\Tools\\node.exe" secret-script.js --key=abc' }), ['Running node.exe', 'Ran node.exe']);
console.log('activitystream tests: passed');
