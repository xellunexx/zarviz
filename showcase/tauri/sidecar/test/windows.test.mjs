// Ambient window awareness (windows.mjs): a live registry of the open windows, kept in the background, so "do this
// in X" names a window Jarvis already knows about. The window does not have to be opened, focused or in front: the
// registry resolves the words to one window's id, and the tools work on that id.
// Before this there was no registry: only the front window was described, and a window's id could not be read.
// Run: npm test
import assert from 'node:assert/strict';
import { createWindowRegistry, handsSpec } from '../windows.mjs';

// ---- a target, as the helper wants it: a window id stays a window id ----
assert.equal(handsSpec('front'), 'front');
assert.equal(handsSpec(''), 'front');
assert.equal(handsSpec('window:1234'), 'window:1234', 'a window id is passed as one (it used to be wrapped as an app name and never matched)');
assert.equal(handsSpec(' Window:1234 '), 'window:1234');
assert.equal(handsSpec('Chrome'), 'app:Chrome');
assert.equal(handsSpec('app:Chrome'), 'app:Chrome');

let T = 100_000, now = [];
const reg = createWindowRegistry({ list: async () => { if (now instanceof Error) throw now; return { windows: now, frontApp: now[0]?.app ?? '' }; }, now: () => T });
const win = (id, app, title, bounds = [0, 0, 800, 600]) => ({ id, app, title, bounds });

assert.deepEqual(reg.all(), [], 'nothing known before the first look');
assert.equal(reg.text(), '');

// ---- the first look: every open window, front to back ----
now = [win(11, 'Chrome', 'Inbox - Gmail'), win(12, 'Code', 'sidekick.mjs - jarvis'), win(13, 'Chrome', 'Quarterly report - Google Docs'), win(14, 'Explorer', 'Downloads')];
await reg.refresh();
assert.deepEqual(reg.all().map((w) => [w.id, w.app, w.z, w.front]), [[11, 'Chrome', 0, true], [12, 'Code', 1, false], [13, 'Chrome', 2, false], [14, 'Explorer', 3, false]]);
assert.equal(reg.all()[0].since, T, 'when each was first seen');

// ---- it follows what changes: a new title, a new front window, a window closed, a window opened ----
T += 4000;
now = [win(12, 'Code', 'windows.mjs - jarvis'), win(11, 'Chrome', 'Inbox - Gmail'), win(13, 'Chrome', 'Quarterly report - Google Docs'), win(15, 'Notepad', 'notes.txt')];
await reg.refresh();
const code = reg.get(12);
assert.equal(code.front, true, 'the front window is the first one now');
assert.equal(code.title, 'windows.mjs - jarvis');
assert.equal(code.changed, T, 'its title changed just now');
assert.equal(code.since, 100_000, 'but it is the same window as before');
assert.equal(reg.get(14), null, 'a closed window is gone');
assert.equal(reg.get(15).since, T, 'a new one is noticed');
assert.equal(reg.get(11).changed, 100_000, 'one that did not change keeps its time');

// ---- "in X": the words become one window, without opening or focusing anything ----
assert.equal(reg.find('window:13').window.id, 13, 'an id');
assert.equal(reg.find('Notepad').window.id, 15, 'an app with one window');
assert.equal(reg.find('notepad').window.id, 15, 'whatever the case');
assert.equal(reg.find('quarterly report').window.id, 13, 'words from its title: a window that is behind others');
assert.equal(reg.find('the docs report').window.id, 13, 'several words, each found in its app or title');
// One app, two windows: the registry says which ones instead of picking.
{
  const r = reg.find('Chrome');
  assert.equal(r.window, null);
  assert.deepEqual(r.candidates.map((w) => w.id), [11, 13], 'both, front to back');
  assert.match(r.why, /2 windows/);
}
assert.equal(reg.find('Photoshop').window, null);
assert.match(reg.find('Photoshop').why, /No open window/);
assert.equal(reg.find('window:999').window, null, 'an id that is no longer open');
assert.equal(reg.find('').window, null);

// ---- what a window showed when it was last read is kept with it ----
reg.noteRead(13, { controls: 42, summary: 'Quarterly report: Revenue table, Summary heading' });
assert.equal(reg.get(13).read.controls, 42);
assert.equal(reg.get(13).read.at, T);
T += 4000;
now = [win(12, 'Code', 'windows.mjs - jarvis'), win(11, 'Chrome', 'Inbox - Gmail'), win(13, 'Chrome', 'Budget - Google Docs'), win(15, 'Notepad', 'notes.txt')];
await reg.refresh();
assert.equal(reg.get(13).read, null, 'the window moved on to something else: what was read no longer describes it');

// ---- the live state the model is given: every window, not only the front one ----
{
  const t = reg.text();
  assert.match(t, /^Open windows \(front to back/);
  assert.match(t, /window:12 {2}Code — windows\.mjs - jarvis {2}\(in front\)/);
  assert.match(t, /window:13 {2}Chrome — Budget - Google Docs/);
  assert.equal(t.split('\n').length, 5, 'one line each, under one heading');
  assert.match(t, /without bringing it forward/, 'and it is told they can be worked on where they are');
}
// Many windows: the list is capped, and says how many more.
now = Array.from({ length: 40 }, (_, i) => win(100 + i, `App${i}`, `Window ${i}`));
await reg.refresh();
assert.equal(reg.all().length, 40);
assert.match(reg.text({ max: 12 }), /and 28 more/);

// ---- the helper fails (busy, gone): the last known windows stay, marked with how old they are ----
T += 30_000;
now = new Error('hands helper failed');
await reg.refresh();
assert.equal(reg.all().length, 40, 'what was known is not thrown away on one failed look');
assert.equal(reg.age(), 30_000);
assert.match(reg.text({ max: 3 }), /as of 30 s ago/);
// Old enough to mislead: nothing is claimed about the windows.
T += 5 * 60_000;
assert.equal(reg.text(), '', 'after minutes without a successful look, nothing is claimed about what is open');
assert.equal(reg.find('App3').window, null);
assert.match(reg.find('App3').why, /don't know what is open/);
console.log('window registry tests: passed');
