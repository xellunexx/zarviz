// Pinned outputs (showcase/jarvis/pins.js): an output that is about to be replaced (a new reply, the talk keys, a new
// conversation) is kept in a stack instead of vanishing, and stays there, through restarts, until it is dismissed on
// purpose. Here: the store behind it. And the three places that used to drop an output hand it over instead.
// Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const SRC = fs.readFileSync(new URL('../../../jarvis/pins.js', import.meta.url), 'utf8');
const makeStorage = (map = new Map()) => ({ map, getItem: (k) => (map.has(k) ? map.get(k) : null), setItem: (k, v) => { map.set(k, String(v)); }, removeItem: (k) => { map.delete(k); } });
// No document: only the store is made (the box itself is checked on the real page).
function load(storage) {
  const window = { Jarvis: {} };
  let t = 1000;
  vm.runInNewContext(SRC, { window, localStorage: storage, JSON, Math, Map, Array, Object, String, Number, Date: { now: () => (t += 1000) } });
  return window.Jarvis.pins;
}
const texts = (P) => Array.from(P.list(), (p) => p.text);

const storage = makeStorage();
const P = load(storage);
assert.deepEqual(texts(P), [], 'nothing pinned to begin with');

// ---- kept, newest first ----
let changes = 0;
P.onChange(() => { changes++; });
const a = P.add('const a = 1;', { from: 'capsule' });
assert.ok(a.id, 'each pin has an id');
assert.equal(a.from, 'capsule');
P.add('Dear Sam,\nThanks for the note.', { from: 'bubble' });
assert.deepEqual(texts(P), ['Dear Sam,\nThanks for the note.', 'const a = 1;']);
assert.equal(changes, 2);
// The same output handed over twice in a row (two surfaces showed it) is one pin, not two.
P.add('Dear Sam,\nThanks for the note.', { from: 'card' });
assert.equal(P.list().length, 2);
// Nothing to keep: nothing kept.
assert.equal(P.add('   \n  '), null);
assert.equal(P.add(null), null);
assert.equal(P.list().length, 2);

// ---- still there after a restart ----
assert.ok(storage.map.size === 1, 'saved');
const again = load(storage);
assert.deepEqual(texts(again), ['Dear Sam,\nThanks for the note.', 'const a = 1;'], 'a new launch has them back');
assert.equal(again.list()[1].from, 'capsule');

// ---- gone only when dismissed on purpose ----
for (let i = 0; i < 60; i++) again.add(`output number ${i}`);
assert.equal(again.list().length, 62, 'nothing is dropped to make room, however many there are');
assert.equal(again.list().at(-1).text, 'const a = 1;', 'the oldest is still there');
const gone = again.list()[0].id;
assert.equal(again.remove(gone), true);
assert.equal(again.remove(gone), false, 'once');
assert.equal(again.list().length, 61);
assert.equal(load(storage).list().length, 61, 'a dismissal is saved too');
again.clear();
assert.deepEqual(texts(again), []);
assert.deepEqual(texts(load(storage)), [], 'cleared for good');

// ---- a broken or full store never loses what is on screen ----
assert.deepEqual(texts(load(makeStorage(new Map([['jarvis.pins', '{not json']])))), [], 'unreadable saved pins: it starts empty instead of failing');
const full = makeStorage();
full.setItem = () => { throw new Error('QuotaExceededError'); };
const F = load(full);
F.add('kept in memory');
assert.deepEqual(texts(F), ['kept in memory'], 'the store is full: the pin is still shown');
assert.equal(F.saved, false, 'and it says it could not be saved');
assert.equal(P.saved, true);
const none = load(undefined);
none.add('no storage at all');
assert.deepEqual(texts(none), ['no storage at all']);
// ---- a spoken aside answered while a job runs is kept like any output ----
{
  const A = load(makeStorage());
  const p = A.aside('how far along are you?', 'About a third: index.html is written.');
  assert.equal(p.from, 'aside');
  assert.match(p.text, /^Aside, you said "how far along are you\?":\n\nAbout a third/);
  assert.equal(A.aside('anything', '  '), null, 'no answer: nothing kept');
  assert.equal(A.list().length, 1);
}
// ---- a keyed aside (a steer, then the same steer taken) updates its own pin instead of adding one ----
{
  const K = load(makeStorage());
  const first = K.aside('use blue', "Got it. I'll add that at my next step.", 'steer-x-1');
  K.aside('and bigger', 'Added that too, for my next step.', 'steer-x-2');
  const again = K.aside('use blue', 'Working that in now.', 'steer-x-1');
  assert.equal(again.id, first.id, 'the same pin');
  assert.equal(K.list().length, 2, 'two remarks, two pins, not four');
  assert.match(K.list().find((p) => p.id === first.id).text, /Working that in now\.$/, 'now says it was taken');
  assert.equal(K.aside('use blue', 'x', '').id === first.id, false, 'no key: a pin of its own, as before');
}
console.log('pins store tests: passed');

// ---- the places that used to drop an output hand it over instead ----
{
  const read = (f) => fs.readFileSync(new URL(`../../../jarvis/${f}`, import.meta.url), 'utf8');
  const notch = read('notch.js'), agent = read('agent.js'), card = read('agent-panel.js');
  // The capsule: the pinned text is only ever changed through setPinned, which hands the old one over; the one direct
  // assignment left is the operator's own close.
  const direct = [...notch.matchAll(/st\.pinnedText = /g)].length;
  assert.equal(direct, 2, 'capsule: pinnedText is set in setPinned and cleared in dismissOutput, nowhere else');
  assert.match(notch, /const setPinned = \(next\) => \{[^}]*R\.pins\?\.add\(/s, 'capsule: replacing the pinned output hands it to the pins');
  // The cursor bubble: replaced or hidden goes through keepOutput.
  assert.match(agent, /const keepOutput = \(bb\) => \{[\s\S]{0,400}R\.pins\?\.add\(/, 'bubble: keepOutput hands a reply to the pins');
  assert.equal([...agent.matchAll(/if \(b\) \{ keepOutput\(b\); close\(b\); \}/g)].length, 2, 'bubble: both a new bubble and hide() keep the old reply');
  // The answer card: a new answer reusing the card keeps the old one.
  assert.match(card, /R\.pins\?\.add\(text, \{ from: 'card' \}\)/, 'card: the answer it showed is kept when a new one takes the card');
  console.log('pins hand-over tests: passed');
}
