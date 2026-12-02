// The filler (filler.mjs): when a spoken reply has said nothing 1.5 s after the request, one ready-made line plays
// (the voice's beat), and the model's own short line before a tool is then not said as well. Logged turns had their
// first sound 17.8 s after the request in the middle case (2 Dec 2026). A hand-driven clock, nothing real. Run: npm test
import assert from 'node:assert/strict';
import { FILLER_HOLD_CHARS, FILLER_MS, createFiller } from '../filler.mjs';

function clock() {
  const timers = new Set();
  return {
    set(f, ms) { const t = { f, ms }; timers.add(t); return t; },
    clear(t) { timers.delete(t); },
    fire() { const all = [...timers]; timers.clear(); for (const t of all) t.f(); return all.map((t) => t.ms); },
    get pending() { return timers.size; },
  };
}
const voice = (ok = true) => ({ beats: 0, beat() { this.beats++; return ok; } });
const make = (o = {}) => {
  const c = clock(), said = [], played = [];
  const f = createFiller({ voice: voice(), push: (t) => said.push(t), setTimer: c.set, clearTimer: c.clear, onPlayed: (ms) => played.push(ms), ...o });
  return { c, said, played, f, v: o.voice };
};

assert.equal(FILLER_MS, 1500);
assert.equal(FILLER_HOLD_CHARS, 40, 'the same length the screen uses to tell a beat from an answer (sidekick releaseBeat)');

{ // The model says something first: no filler, and its words go to the voice as they come.
  const { c, said, played, f } = make();
  assert.equal(c.pending, 1, 'a timer is set as the reply starts');
  f.text('It is ');
  assert.equal(c.pending, 0, 'the first words cancel it');
  f.text('3 pm.');
  assert.deepEqual(said, ['It is ', '3 pm.']);
  assert.deepEqual(played, []);
}
{ // Nothing by 1.5 s: the filler plays once; then a short line before a tool is dropped (the filler said one).
  const v = voice();
  const { c, said, played, f } = make({ voice: v });
  assert.deepEqual(c.fire(), [1500]);
  assert.equal(v.beats, 1);
  assert.equal(played.length, 1);
  f.text('On it, checking ');
  f.text('Paris.');
  assert.deepEqual(said, [], 'held: it may be the line before a tool');
  f.tool();
  assert.deepEqual(said, [], 'a tool started: it was that line, and it is not said');
  f.text('It is 18 degrees and sunny in Paris today.');
  assert.deepEqual(said, ['It is 18 degrees and sunny in Paris today.'], 'the answer after the tool is said as usual');
}
{ // After the filler, an answer (longer than a beat, or more than one line) is said, all of it, in order.
  const { c, said, f } = make();
  c.fire();
  f.text('Seven times eight is ');
  assert.deepEqual(said, []);
  f.text('fifty-six, and that is the whole answer.');
  assert.deepEqual(said, ['Seven times eight is fifty-six, and that is the whole answer.'], 'past 40 characters it is an answer');
  f.text(' More.');
  assert.deepEqual(said.at(-1), ' More.');
}
{ // A short answer with no tool after it is said when the turn ends.
  const { c, said, f } = make();
  c.fire();
  f.text('Fifty-six.');
  assert.deepEqual(said, []);
  f.flush();
  assert.deepEqual(said, ['Fifty-six.']);
  f.flush();
  assert.deepEqual(said, ['Fifty-six.'], 'once');
}
{ // A new line ends the hold too (the screen's rule): it is an answer.
  const { c, said, f } = make();
  c.fire();
  f.text('Sure.\n');
  assert.deepEqual(said, ['Sure.\n']);
}
{ // The voice had nothing to play (VoiceStudio without its lines yet, or it already said something): nothing held.
  const { c, said, played, f } = make({ voice: voice(false) });
  c.fire();
  assert.deepEqual(played, []);
  f.text('Hi.');
  assert.deepEqual(said, ['Hi.']);
}
{ // Off, no voice, or the reply ended first: no timer, or it is cleared.
  assert.equal(make({ ms: 0 }).c.pending, 0, 'off');
  assert.equal(make({ voice: null }).c.pending, 0, 'replies are text');
  const { c, said, f } = make();
  f.stop();
  assert.equal(c.pending, 0, 'the reply ended before 1.5 s');
  f.text('late');
  assert.deepEqual(said, ['late'], 'and nothing is held after that');
}
{ // stop() after the filler says what was held (the reply ended without a tool).
  const { c, said, f } = make();
  c.fire();
  f.text('Okay.');
  f.stop();
  assert.deepEqual(said, ['Okay.']);
}
console.log('filler tests passed');
