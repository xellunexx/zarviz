// Two channels, two tiers (sidelane.mjs, inflight.mjs).
// Voice is the conversation lane: while a job runs, something said is never an interruption. A question is answered
// alongside by a call that has no tools (it cannot act), an instruction is noted for the job, and anything that
// would interrupt asks first, with "queue it" as the answer when nobody chooses. Typed text is the command lane: it
// may interrupt, and what it interrupts is kept. And whatever was running when Jarvis stopped, closed or crashed is
// still on record at the next launch, to be resumed or not as the operator says. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createSideLane, jobText, parseSide, sidePrompt } from '../sidelane.mjs';
import { createInflight, resumeQuestion, resumeText } from '../inflight.mjs';

// ---------- reading the side model's answer ----------
assert.deepEqual(parseSide('{"kind":"answer","say":"Two of five files are done."}'), { kind: 'answer', say: 'Two of five files are done.', note: '' });
assert.deepEqual(parseSide('Sure.\n```json\n{"kind":"note","say":"Noted.","note":"Use the blue logo."}\n```'), { kind: 'note', say: 'Noted.', note: 'Use the blue logo.' }, 'JSON inside other words is found');
assert.equal(parseSide('{"kind":"interrupt","say":"That needs me to stop."}').kind, 'interrupt');
assert.equal(parseSide('{"kind":"delete_everything","say":"ok"}'), null, 'a kind that isn\'t one of the three is not an answer');
assert.equal(parseSide('no json here'), null);
assert.equal(parseSide(''), null);
assert.equal(parseSide('{"kind":"answer"}'), null, 'an answer with nothing to say is not one');
assert.match(sidePrompt('Ken'), /cannot use tools/i, 'the side model is told it cannot act');
assert.match(sidePrompt('Ken'), /answer.*note.*interrupt/s);
{
  const t = jobText({ request: 'Build the landing page', doing: 'Writing index.html', recent: ['Read the brief', 'Made the folder'], agents: 'a1 "Research": working', ms: 95_000 });
  assert.match(t, /Build the landing page/);
  assert.match(t, /Writing index\.html/);
  assert.match(t, /1 min/);
  assert.match(t, /Research/);
  assert.equal(jobText(null), 'Nothing is known about the job.');
}

// ---------- the lane ----------
function lane({ reply, fail = false, noteNow = true, pick = 'queue' } = {}) {
  const calls = { asked: [], told: [], noted: [], queued: [], chosen: [], log: [] };
  const l = createSideLane({
    userName: 'Ken',
    ask: async (o) => { calls.asked.push(o); if (fail) throw new Error('no model'); return { text: reply }; },
    job: () => ({ request: 'Build the landing page', doing: 'Writing index.html', recent: [], agents: '', ms: 20_000 }),
    tell: (m) => calls.told.push(m), note: (t) => { calls.noted.push(t); return noteNow; },
    choose: async (q) => { calls.chosen.push(q); return pick; },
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
// An instruction for the job: handed to it while it runs.
{
  const { l, calls } = lane({ reply: '{"kind":"note","say":"Noted, blue logo.","note":"Use the blue logo, not the green one."}' });
  assert.equal(await l.heard('use the blue logo'), 'noted');
  assert.deepEqual(calls.noted, ['Use the blue logo, not the green one.']);
  assert.deepEqual(calls.queued, [], 'taken by the running job, so nothing waits in the queue');
  assert.equal(calls.told[0].text, 'Noted, blue logo.');
}
// The job can't take a note mid-way (a CLI route): it waits for the job to finish. Still no interruption.
{
  const { l, calls } = lane({ reply: '{"kind":"note","say":"","note":"Use the blue logo."}', noteNow: false });
  assert.equal(await l.heard('use the blue logo'), 'queued');
  assert.deepEqual(calls.queued, [['use the blue logo', { interrupt: false, byVoice: true }]]);
  assert.match(calls.told[0].text, /done|finished|after/i, 'and they are told it waits');
}
// Something that would interrupt: asked first. Nobody chooses (or "queue"): it waits its turn.
{
  const { l, calls } = lane({ reply: '{"kind":"interrupt","say":"That would mean dropping the landing page for now."}' });
  assert.equal(await l.heard('forget that, book me a flight'), 'queued');
  assert.equal(calls.chosen.length, 1, 'the operator is asked');
  assert.match(calls.chosen[0].question, /dropping the landing page/);
  assert.deepEqual(calls.queued, [['forget that, book me a flight', { interrupt: false, byVoice: true }]], 'queued, not interrupting');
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
// No side model (signed out, offline), or an answer that can't be read: never an interruption. It waits its turn.
for (const o of [{ fail: true }, { reply: 'I am not JSON' }]) {
  const { l, calls } = lane(o);
  assert.equal(await l.heard('what time is it'), 'queued');
  assert.deepEqual(calls.queued, [['what time is it', { interrupt: false, byVoice: true }]]);
  assert.equal(calls.told.length, 1, 'and they hear that it is queued');
}
// Extra parts of a spoken request (a picture, marks) ride along when it is queued.
{
  const { l, calls } = lane({ fail: true });
  await l.heard('what is this', { image: 'IMG' });
  assert.deepEqual(calls.queued, [['what is this', { image: 'IMG', interrupt: false, byVoice: true }]]);
}
// Typed text goes through the same lane and stays marked as typed when queued.
{
  const { l, calls } = lane({ fail: true });
  await l.heard('what time is it', { byVoice: false });
  assert.deepEqual(calls.queued, [['what time is it', { byVoice: false, interrupt: false }]]);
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
