// The side lane and the in-flight record (sidelane.mjs, inflight.mjs).
// While a job runs, something said or typed is never an interruption. On an engine that can't take a message mid-run
// this lane decides: a question is answered alongside by a call that has no tools (it cannot act), an instruction is
// given to the job if it can take it, talk not meant for Jarvis is let go, and everything else is asked about first.
// Nothing is queued unless the operator pressed Queue it: nobody choosing lets it go, and they hear so. What Jarvis
// says back is chosen in code from what really happened. Whatever was running when Jarvis stopped, closed or crashed
// is still on record at the next launch, to be resumed or not as the operator says. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SAID, createSideLane, jobText, parseSide, sidePrompt } from '../sidelane.mjs';
import { createInflight, resumeQuestion, resumeText } from '../inflight.mjs';

// ---------- reading the side model's answer ----------
assert.deepEqual(parseSide('{"kind":"answer","say":"Two of five files are done."}'), { kind: 'answer', say: 'Two of five files are done.', note: '' });
assert.deepEqual(parseSide('Sure.\n```json\n{"kind":"note","say":"Noted.","note":"Use the blue logo."}\n```'), { kind: 'note', say: 'Noted.', note: 'Use the blue logo.' }, 'JSON inside other words is found');
assert.equal(parseSide('{"kind":"interrupt","say":"That needs me to stop."}').kind, 'interrupt');
assert.equal(parseSide('{"kind":"chatter"}').kind, 'chatter', 'talk not meant for Jarvis is a kind of its own');
assert.equal(parseSide('{"kind":"delete_everything","say":"ok"}'), null, 'a kind that isn\'t one of the four is not an answer');
assert.equal(parseSide('no json here'), null);
assert.equal(parseSide(''), null);
assert.equal(parseSide('{"kind":"answer"}'), null, 'an answer with nothing to say is not one');
assert.match(sidePrompt('Ken'), /cannot use tools/i, 'the side model is told it cannot act');
assert.match(sidePrompt('Ken'), /answer.*note.*interrupt.*chatter/s);
assert.doesNotMatch(sidePrompt('Ken'), /If you are not sure, choose interrupt/, 'no more "when unsure, interrupt": unsure is asked about, never queued');
assert.match(sidePrompt('Ken'), /never speak of passing anything on/, 'one assistant, no relay');
for (const t of Object.values(SAID)) assert.doesNotMatch(t, /pass(ed|ing)? (it |that )?on|handed|relay/i, 'what Jarvis says back is first person, never a relay');
{
  const t = jobText({ request: 'Build the landing page', doing: 'Writing index.html', recent: ['Read the brief', 'Made the folder'], agents: 'a1 "Research": working', ms: 95_000 });
  assert.match(t, /Build the landing page/);
  assert.match(t, /Writing index\.html/);
  assert.match(t, /1 min/);
  assert.match(t, /Research/);
  assert.equal(jobText(null), 'Nothing is known about the job.');
}

// ---------- the lane ----------
function lane({ reply, fail = false, noteNow = true, pick = null, busy = () => true, choose = null } = {}) {
  const calls = { asked: [], told: [], noted: [], queued: [], chosen: [], log: [] };
  const l = createSideLane({
    userName: 'Ken',
    ask: async (o) => { calls.asked.push(o); if (fail) throw new Error('no model'); return { text: reply }; },
    job: () => ({ request: 'Build the landing page', doing: 'Writing index.html', recent: [], agents: '', ms: 20_000 }),
    tell: (m) => calls.told.push(m), note: (t, heard, byVoice) => { calls.noted.push(t); calls.noteArgs = [heard, byVoice]; return noteNow; },
    choose: choose ?? (async (q) => { calls.chosen.push(q); return pick; }), busy,
    enqueue: (text, o) => calls.queued.push([text, o]), log: (ev, d) => calls.log.push([ev, d]),
  });
  return { l, calls };
}

// A question about the job: answered alongside. The job is not touched: nothing queued, nothing interrupted.
{
  const { l, calls } = lane({ reply: '{"kind":"answer","say":"I\'m writing index.html, about a third done."}' });
  assert.equal(await l.heard('how far along are you?'), 'answer');
  assert.deepEqual(calls.told, [{ heard: 'how far along are you?', text: "I'm writing index.html, about a third done." }]);
  assert.deepEqual(calls.queued, [], 'nothing joins the queue');
  assert.deepEqual(calls.noted, []);
  assert.equal(calls.asked.length, 1);
  assert.ok(!('tools' in calls.asked[0]), 'the side call is given no tools');
  assert.match(calls.asked[0].text, /Build the landing page/, 'it is told what the job is');
  assert.match(calls.asked[0].text, /how far along are you\?/);
}
// An instruction for the job: given to it while it runs. What is said back is chosen in code, not by the side model.
{
  const { l, calls } = lane({ reply: '{"kind":"note","say":"Passing that on to the job.","note":"Use the blue logo, not the green one."}' });
  assert.equal(await l.heard('use the blue logo'), 'noted');
  assert.deepEqual(calls.noted, ['Use the blue logo, not the green one.']);
  assert.deepEqual(calls.queued, [], 'taken by the running job, so nothing waits in the queue');
  // Nothing is said here: the engine takes it at its next step, and the sidekick says so where it steers (steerAck).
  assert.deepEqual(calls.told, [], 'never claimed as taken when it was only passed on');
}
// The job can't take a note mid-way (Devin's CLI): the operator is asked; queued only on a real Queue it press.
{
  const { l, calls } = lane({ reply: '{"kind":"note","say":"","note":"Use the blue logo."}', noteNow: false, pick: 'queue' });
  assert.equal(await l.heard('use the blue logo'), 'queued');
  assert.equal(calls.chosen[0].question, SAID.askNote);
  assert.deepEqual(calls.queued, [['use the blue logo', { interrupt: false, byVoice: true }]]);
  assert.equal(calls.told[0].text, SAID.queued, 'and they are told it waits, and that Stop clears it');
}
// ...and nobody chooses: it is let go, nothing is queued, and they hear that.
{
  const { l, calls } = lane({ reply: '{"kind":"note","say":"","note":"Use the blue logo."}', noteNow: false });
  assert.equal(await l.heard('use the blue logo'), 'let_go');
  assert.deepEqual(calls.queued, [], 'nothing queued that nobody chose');
  assert.deepEqual(calls.told, [{ heard: 'use the blue logo', text: SAID.letGo }]);
}
// Talk not meant for Jarvis: let go, silently. Nothing asked, queued or said.
{
  const { l, calls } = lane({ reply: '{"kind":"chatter"}' });
  assert.equal(await l.heard('yeah I told him about the meeting'), 'ignored');
  assert.deepEqual([calls.chosen, calls.queued, calls.told, calls.noted], [[], [], [], []]);
  assert.deepEqual(calls.log.at(-1)[1].why, 'chatter', 'the log says what the side model made of it');
}
// Something that would interrupt: asked first. A Queue it press: it waits its turn.
{
  const { l, calls } = lane({ reply: '{"kind":"interrupt","say":"That would mean dropping the landing page for now."}', pick: 'queue' });
  assert.equal(await l.heard('forget that, book me a flight'), 'queued');
  assert.equal(calls.chosen.length, 1, 'the operator is asked');
  assert.match(calls.chosen[0].question, /dropping the landing page/);
  assert.deepEqual(calls.queued, [['forget that, book me a flight', { interrupt: false, byVoice: true }]], 'queued, not interrupting');
}
// Nobody chooses: let go, never queued (this used to queue it, and it ran later for no reason the operator saw).
{
  const { l, calls } = lane({ reply: '{"kind":"interrupt","say":"Stop the landing page?"}' });
  assert.equal(await l.heard('forget that, book me a flight'), 'let_go');
  assert.deepEqual(calls.queued, []);
  assert.equal(calls.told[0].text, SAID.letGo);
}
// They choose to interrupt: only then does it interrupt.
{
  const { l, calls } = lane({ reply: '{"kind":"interrupt","say":"Stop and do that instead?"}', pick: 'interrupt' });
  assert.equal(await l.heard('stop, do this instead'), 'interrupted');
  assert.deepEqual(calls.queued, [['stop, do this instead', { interrupt: true, byVoice: true }]]);
}
// They choose to drop it: nothing happens to the job, nothing is queued.
{
  const { l, calls } = lane({ reply: '{"kind":"interrupt","say":"Stop?"}', pick: 'drop' });
  assert.equal(await l.heard('never mind'), 'dropped');
  assert.deepEqual(calls.queued, []);
}
// No side model (signed out, offline), or an answer that can't be read: never an interruption, never queued unasked.
for (const o of [{ fail: true }, { reply: 'I am not JSON' }]) {
  const { l, calls } = lane(o);
  assert.equal(await l.heard('what time is it'), 'let_go');
  assert.equal(calls.chosen[0].question, SAID.askUnclear, 'the operator is asked');
  assert.deepEqual(calls.queued, []);
  assert.equal(calls.told.length, 1, 'and they hear it was let go');
}
// Extra parts of a spoken request (a picture, marks) ride along when it is queued.
{
  const { l, calls } = lane({ fail: true, pick: 'queue' });
  await l.heard('what is this', { image: 'IMG' });
  assert.deepEqual(calls.queued, [['what is this', { image: 'IMG', interrupt: false, byVoice: true }]]);
}
// Typed text goes through the same lane and stays marked as typed when queued.
{
  const { l, calls } = lane({ fail: true, pick: 'queue' });
  await l.heard('what time is it', { byVoice: false });
  assert.deepEqual(calls.queued, [['what time is it', { byVoice: false, interrupt: false }]]);
}
// Typed text is always meant for Jarvis: "chatter" on typed text is asked about, never dropped silently.
{
  const { l, calls } = lane({ reply: '{"kind":"chatter"}', pick: 'queue' });
  assert.equal(await l.heard('check the build logs', { byVoice: false }), 'queued');
  assert.equal(calls.chosen[0].question, SAID.askUnclear);
}
// A note with a picture or marks can't go into the job as words alone: asked about, so the picture isn't lost.
{
  const { l, calls } = lane({ reply: '{"kind":"note","note":"Use this one."}', pick: 'queue' });
  assert.equal(await l.heard('use this one', { image: 'IMG' }), 'queued');
  assert.deepEqual(calls.noted, [], 'not steered as text without its picture');
  assert.deepEqual(calls.queued, [['use this one', { image: 'IMG', interrupt: false, byVoice: true }]]);
}
// The note path passes what was heard and how, for the record of what the job was told.
{
  const { l, calls } = lane({ reply: '{"kind":"note","note":"Use the blue logo."}' });
  await l.heard('make it blue', { byVoice: false });
  assert.deepEqual(calls.noteArgs, ['make it blue', false]);
}
// The job ended while the side model was reading it: nothing to interrupt, it simply runs next. No question.
{
  const { l, calls } = lane({ reply: '{"kind":"interrupt","say":"Stop?"}', busy: () => false });
  assert.equal(await l.heard('open my mail'), 'after_job');
  assert.deepEqual(calls.chosen, []);
  assert.deepEqual(calls.queued, [['open my mail', { interrupt: false, byVoice: true }]]);
}
// The job ends while they are being asked: the question closes and what was said runs next (settle). Stop instead
// (clearPending) lets it go.
for (const [how, want, queuedN] of [['settle', 'after_job', 1], ['clearPending', 'replaced', 0]]) {
  let release;
  const { l, calls } = lane({ reply: '{"kind":"interrupt","say":"Stop?"}', choose: ({ signal }) => new Promise((r) => { release = r; signal.addEventListener('abort', () => r(null)); }) });
  const p = l.heard('book a flight');
  await new Promise((r) => setTimeout(r, 10));
  l[how]();
  assert.equal(await p, want, how);
  assert.equal(calls.queued.length, queuedN, how);
  void release;
}
// Stop while the side model is still reading a remark: it is let go, whether the job has ended meanwhile or not.
for (const ended of [true, false]) {
  let release, isBusy = true;
  const calls = { queued: [], chosen: [] };
  const l = createSideLane({
    ask: () => new Promise((r) => { release = r; }), job: () => ({ request: 'x', ms: 1, doing: '', recent: [] }),
    tell: () => {}, note: () => false, busy: () => isBusy,
    choose: async (q) => { calls.chosen.push(q); return 'queue'; }, enqueue: (t, o) => calls.queued.push([t, o]),
  });
  const p = l.heard('email Bob');
  await new Promise((r) => setTimeout(r, 5));
  l.clearPending(); // Stop
  if (ended) isBusy = false;
  release({ text: '{"kind":"interrupt","say":"Stop?"}' });
  assert.equal(await p, 'cancelled');
  l.settle();
  assert.deepEqual(calls.queued, [], 'nothing runs after Stop');
  assert.deepEqual(calls.chosen, [], 'and nothing is asked');
}
// The job it was said during ended and another started while it was read: not steered into, nor asked against, the
// new one; it is the next request.
{
  let release, job = { id: 'A' };
  const calls = { queued: [], noted: [], chosen: [] };
  const l = createSideLane({
    ask: () => new Promise((r) => { release = r; }), job: () => ({ request: 'x', ms: 1, doing: '', recent: [] }),
    tell: () => {}, note: (t) => { calls.noted.push(t); return true; }, busy: () => true, owner: () => job,
    choose: async (q) => { calls.chosen.push(q); return 'queue'; }, enqueue: (t, o) => calls.queued.push([t, o]),
  });
  const p = l.heard('use the second file');
  await new Promise((r) => setTimeout(r, 5));
  job = { id: 'B' };
  release({ text: '{"kind":"note","note":"Use the second file."}' });
  assert.equal(await p, 'after_job');
  assert.deepEqual(calls.noted, []);
  assert.deepEqual(calls.chosen, []);
  assert.equal(calls.queued.length, 1);
}
console.log('side lane tests: passed');

// ---------- what was running when Jarvis stopped ----------
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-inflight-'));
try {
  const file = path.join(dir, 'inflight.json');
  let t = 1_000_000;
  const mk = () => createInflight({ file, now: () => t });
  const a = mk();
  assert.deepEqual(a.pending(), [], 'a first launch has nothing to resume');

  // A turn starts: on record before any work is done. Its steps are added as they happen.
  const id = a.begin({ text: 'Build the landing page', byVoice: false, session: 's1' });
  a.step('Read the brief'); a.step('Writing index.html');
  assert.ok(fs.existsSync(file), 'written at once: a crash a moment later still finds it');

  // Jarvis is killed here (no end). The next launch finds it, marked as cut off, with what had been done.
  t += 60_000;
  const b = mk();
  const found = b.pending();
  assert.equal(found.length, 1);
  assert.equal(found[0].id, id);
  assert.equal(found[0].text, 'Build the landing page');
  assert.equal(found[0].why, 'stopped', 'cut off by Jarvis stopping');
  assert.deepEqual(found[0].steps, ['Read the brief', 'Writing index.html']);
  assert.match(resumeText(found[0]), /Build the landing page/);
  assert.match(resumeText(found[0]), /Writing index\.html/, 'a resumed job is told what had been done');
  assert.match(resumeQuestion(found, [], t), /Build the landing page/);
  assert.match(resumeQuestion(found, [], t), /started 1 min ago/, 'the question says how long ago it started');

  // "Not now" keeps it: it is offered again at the launch after.
  assert.equal(mk().pending().length, 1, 'still there until the operator decides');
  // Resumed or discarded: gone for good.
  assert.equal(b.resolve(id), true);
  assert.deepEqual(mk().pending(), []);

  // A turn that ends normally leaves nothing behind.
  const c = mk();
  c.begin({ text: 'What time is it?', session: 's1' });
  c.end();
  assert.deepEqual(mk().pending(), []);

  // Typed text interrupted a job: it is kept, marked as interrupted by them, while the new request runs.
  const d = mk();
  const first = d.begin({ text: 'Research the three vendors', session: 's1' });
  d.step('Searching the web');
  d.preempt();
  const second = d.begin({ text: 'Quick: what is 2 + 2?', session: 's1' });
  d.end();
  const kept = d.pending();
  assert.equal(kept.length, 1, 'the interrupted job is still on record after the interrupting one finished');
  assert.equal(kept[0].id, first);
  assert.equal(kept[0].why, 'interrupted');
  assert.notEqual(first, second);
  assert.match(resumeQuestion(kept, []), /interrupted/i);
  d.resolve(first);

  // Agents that were cut off are asked about in the same question.
  assert.match(resumeQuestion([], [{ id: 'a1', title: 'Landing page' }, { id: 'a2', title: 'Research' }]), /Landing page.*Research/s);
  assert.equal(resumeQuestion([], []), '', 'nothing cut off: no question');

  // An unreadable record never stops a launch.
  fs.writeFileSync(file, '{broken');
  assert.deepEqual(mk().pending(), []);
  console.log('in-flight record tests: passed');
} finally {
  fs.rmSync(dir, { recursive: true, force: true });
}
