// The Goal Lock lane check is wired: a job is tied to the AgentOps lane doing its work (goal_lock link, or ship_brief's
// job_id), the 15-minute lane check runs on linked jobs only, a lane that started (its PROGRESS.log, written since the
// link, names it) is adopted, silence and a missing start are reported once, and a lane that ended (its last
// PROGRESS.log line closes it) moves the job back to where goal_lock verify runs its proof. Before this, nothing tied a
// job to a lane and nothing ran the check, so no hook ever fired.
// Run: node test/goallock-lanes.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { createGoalLock } from '../goallock.mjs';
import { createGoalLockLanes, laneOfBrief } from '../goallock-lanes.mjs';
import { laneLineState } from '../goallock-sweep.mjs';
import { goalJobRows } from '../goallock-view.mjs';
import { createTools } from '../tools.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-golanes-'));
const lanesRoot = path.join(tmp, 'agentops', 'lanes');
fs.mkdirSync(lanesRoot, { recursive: true });
let clock = Date.parse('2026-12-07T15:00:00Z');
const said = [], logged = [], intervals = [], watched = [];
const boot = ({ wrap = (g) => g } = {}) => {
  const goalLock = wrap(createGoalLock({ dataDir: tmp, now: () => clock }));
  const lanes = createGoalLockLanes({
    goalLock, lanesRoot, now: () => clock,
    say: (t) => said.push(t), log: (k, d) => logged.push([k, d]),
    sweepOpts: { now: () => clock, setIntervalFn: (fn, ms) => { intervals.push(ms); return { unref() {} }; }, clearIntervalFn: () => {}, setTimeoutFn: () => 0, clearTimeoutFn: () => {}, watchFn: (dir, cb) => { const w = { dir, cb, closed: false, close() { this.closed = true; }, unref() {} }; watched.push(w); return w; } },
  });
  let reply = { text: 'confirm', trusted: true };
  const made = createTools({ allowActions: () => true, ui: () => {}, ask: async () => reply, openUrl: () => {}, onCommitments: () => {}, userName: 'Xel', goalLock, goalLockLanes: lanes, workdir: tmp, fileDir: () => tmp, readOnly: () => [], selfDirs: () => [], allowSelfEdit: () => false });
  return { goalLock, lanes, ...made, goal: made.tools.find((t) => t.name === 'goal_lock'), setReply: (r) => { reply = r; } };
};
const node = JSON.stringify(process.execPath);
const oracle = (name) => ({ goal_sentence: name, command: `${node} -e "console.log('hello world')"`, expected: 'hello', cwd: tmp, target_type: 'non-git' });
const lineOf = (status, id) => status.split('\n').find((l) => l.startsWith(`${id}:`)) ?? '';
const laneDir = (id) => path.join(lanesRoot, id);
const touch = (p, ageMin = 0) => { const t = new Date(clock - ageMin * 60_000); fs.utimesSync(p, t, t); };
const progress = (id, lines, ageMin = 0) => {
  fs.mkdirSync(laneDir(id), { recursive: true });
  const p = path.join(laneDir(id), 'PROGRESS.log');
  fs.writeFileSync(p, lines.map((l) => `${l}\n`).join(''));
  touch(p, ageMin);
};
const handoff = (id, text, ageMin = 0) => { const p = path.join(laneDir(id), 'HANDOFF.md'); fs.writeFileSync(p, text); touch(p, ageMin); };
const newJob = async (J, name) => { await J.goal.execute({ action: 'start', ...oracle(name) }, {}); return J.goalLock.listJobs().find((j) => j.goal?.oracle?.goalSentence === name).id; };
const journalCount = (J, jobId, type) => fs.readFileSync(path.join(J.goalLock.dataDir, 'jobs', `${jobId}.events.jsonl`), 'utf8').split('\n').filter((l) => l.includes(`"type":"${type}"`)).length;

// ---- 1. The brief's lane, the protocol's closing lines, and what can be linked. ----
assert.equal(laneOfBrief('C:/Users/x/agentops/briefs/docautomate-kompas-t1-claude-brief.md'), 'docautomate-kompas-t1-claude');
assert.equal(laneOfBrief('C:/x/briefs/foo-t2-devin-brief.worker.md'), 'foo-t2-devin');
assert.equal(laneOfBrief('C:/x/briefs/foo-t2-devin-brief.worker.worker.md'), 'foo-t2-devin', 'a doubled .worker suffix is not part of the lane');
assert.equal(laneOfBrief(path.join(lanesRoot, 'codemap-fix5', 'BRIEF.worker.md'), lanesRoot), 'codemap-fix5', 'a brief kept inside a lane folder belongs to that lane, not to "BRIEF"');
assert.deepEqual(laneLineState('[a-t1] 17:48 DONE item 3: x'), { state: 'DONE', closing: true, final: false, paused: false }, 'DONE item N follows every item: closing, not final');
assert.equal(laneLineState('DONE').final, true);
assert.equal(laneLineState('[a-t1] 03:24 PARTIAL').final, true);
assert.equal(laneLineState('[codemap-review] 21:59 END (Devin): VERDICT FIX FIRST').final, true, 'an END with no step is the last line');
assert.equal(laneLineState('[codemap-fix2] 23:09 END item 7: full npm exit 0').final, false, 'END item N closes one step, not the lane');
assert.equal(laneLineState('[codemap-fix4] 01:12 END verify: npm_test_exit=0').final, false);
assert.equal(laneLineState('[codemap-fix4] 01:12 END verify: npm_test_exit=0').closing, true);
for (const l of ['[lrv1] 10:02 PARKED item 1: wrote QUESTIONS.md (1 BLOCKING); awaiting ANSWERS.md', 'QUESTIONS: 3', '[x] 22:14 BLOCKED: COLLISION, QUESTIONS Q6 (B)', 'BLOCKED', '[mem-recall-fix-t2] 19:31 ERROR item 17: BLOCKED: COLLISION (exit 3)']) {
  const s = laneLineState(l);
  assert.ok(s.paused && !s.final && !s.closing, `a pause waits for answers, never an end: ${l}`);
}
assert.equal(laneLineState('[a-t1] 18:01 STILL item -: running').closing, false);
// The brief's own <LANE>= names the lane (a turn-2 brief often names the turn-1 folder); else the documented file name.
fs.mkdirSync(path.join(tmp, 'agentops', 'briefs'), { recursive: true });
const t2brief = path.join(tmp, 'agentops', 'briefs', 'jarvis-gaps-t2-brief.md');
fs.writeFileSync(t2brief, '| `<LANE>=<OPS>\\lanes\\jarvis-gaps` | same lane as turn 1 |\n');
assert.equal(laneOfBrief(t2brief, lanesRoot), 'jarvis-gaps', 'the declared lane, not the file name');
assert.equal(laneOfBrief('C:/repo/docs/BRIEF.md', lanesRoot), null, 'a BRIEF.md outside the lanes folder names no lane');
assert.equal(laneOfBrief('C:/x/briefs/DELEGATION-BRIEF-v4.template.md', lanesRoot), null, 'a template names no lane');
let J = boot();
const id = await newJob(J, 'Lane job');
assert.equal(J.goalLock.getJob(id).state, 'oracle_locked');
J.setReply({ text: 'confirm', trusted: false });
await J.goal.execute({ action: 'start', ...oracle('Not locked yet') }, {});
const grilling = J.goalLock.listJobs().find((j) => j.state === 'grilling').id;
J.setReply({ text: 'confirm', trusted: true });
await assert.rejects(() => J.goal.execute({ action: 'link', job_id: grilling, lane: 'a-t1-claude' }, {}), /goal is locked/, 'a job whose goal is not locked cannot take a lane');
await assert.rejects(() => J.goal.execute({ action: 'link', job_id: id, lane: '../../etc' }, {}), /lane/i, 'a lane is a name under the AgentOps lanes folder');
await assert.rejects(() => J.goal.execute({ action: 'link', job_id: id, lane: path.join(tmp, 'elsewhere') }, {}), /AgentOps lanes folder/, 'never a folder outside it');
let status = await J.goal.execute({ action: 'status' }, {});
assert.match(lineOf(status, id), /lane: none tied, so whether its work moves is not measured/, 'an unlinked locked job: its lane status is not measured');
console.log('goallock-lanes: what can be linked');

// ---- 2. Linked: the check runs on it, a started lane is adopted and reported alive. ----
await J.lanes.start();
assert.deepEqual(intervals, [15 * 60_000], 'the unconditional 15-minute lane check is armed');
assert.deepEqual(await J.lanes.sweep.sweepAll(), [], 'no linked job: nothing swept, nothing journaled');
progress('kompas-t1-claude', ['[kompas-t1-claude] 15:10 START item 0: hi (Claude Code CLI)', '[kompas-t1-claude] 15:20 item 1 DONE: tokens']);
const linked = await J.goal.execute({ action: 'link', job_id: id, lane: 'kompas-t1-claude' }, {});
assert.match(linked, /Lane kompas-t1-claude is now tied to .*lane check: alive/s, 'linking says what the first check saw');
let job = J.goalLock.getJob(id);
assert.equal(job.state, 'running_turn', 'a lane whose PROGRESS.log names it is adopted');
assert.equal(job.activeTurn.turnId, `${id}.t1`);
assert.equal(job.activeTurn.laneDir, laneDir('kompas-t1-claude'));
assert.equal(job.latestSweep.verdict, 'alive');
status = await J.goal.execute({ action: 'status' }, {});
assert.match(lineOf(status, id), /lane kompas-t1-claude is working on it[\s\S]*last lane check: alive/, 'status says which lane works on it and what the check saw');
await assert.rejects(() => J.goal.execute({ action: 'link', job_id: id, lane: 'other-t1-devin' }, {}), /already has lane kompas-t1-claude working on it/, 'one lane at a time while it works');
await assert.rejects(() => J.goal.execute({ action: 'verify', job_id: id }, {}), /working on it[\s\S]*goal_lock verify runs once it ends/, 'a lane measured working is not cut off by verify');
console.log('goallock-lanes: a started lane is adopted and alive');

// ---- 3. Silence: no PROGRESS.log line for two intervals is reported once, as stalled; HANDOFF.md is not an end. ----
clock += 20 * 60_000; touch(path.join(laneDir('kompas-t1-claude'), 'PROGRESS.log'), 20);
handoff('kompas-t1-claude', '# HANDOFF\nitem 1 done, item 2 next\n', 21); // kept current after every item (E4), before its next line
let rows = await J.lanes.sweep.sweepAll();
assert.equal(rows[0].verdict, 'not measured', 'one silent interval (no process id to look at): not measured yet; a current HANDOFF.md does not end the lane');
assert.equal(J.goalLock.getJob(id).state, 'running_turn');
clock += 15 * 60_000; touch(path.join(laneDir('kompas-t1-claude'), 'PROGRESS.log'), 35);
rows = await J.lanes.sweep.sweepAll();
assert.equal(rows[0].verdict, 'stalled', 'silent two intervals: stalled');
assert.match(said.at(-1), new RegExp(`Goal Lock ${id}: lane kompas-t1-claude has written nothing to its PROGRESS.log for 35 minutes`), 'Jarvis says it once');
let n = said.length;
clock += 15 * 60_000; touch(path.join(laneDir('kompas-t1-claude'), 'PROGRESS.log'), 50);
await J.lanes.sweep.sweepAll();
await J.lanes.sweep.sweepJob(id, { trigger: 'event' });
assert.equal(said.length, n, 'not said again while nothing changed, whatever starts the check');
status = await J.goal.execute({ action: 'status' }, {});
assert.match(lineOf(status, id), /Lane silent; lane kompas-t1-claude has written nothing/, 'the panel says silent');
console.log('goallock-lanes: silence is reported once; HANDOFF.md alone is not an end');

// ---- 4. A busy lane costs about one journal event per interval, not one per PROGRESS.log line. ----
const busy = ['[kompas-t1-claude] 15:10 START item 0: hi'];
let before = journalCount(J, id, 'sweep.recorded');
for (let i = 0; i < 10; i++) {
  clock += 30_000; busy.push(`[kompas-t1-claude] 16:${String(i).padStart(2, '0')} STILL item 2: step ${i}`);
  progress('kompas-t1-claude', busy);
  await J.lanes.sweep.sweepJob(id);
}
assert.equal(J.goalLock.getJob(id).latestSweep.verdict, 'alive');
assert.equal(journalCount(J, id, 'sweep.recorded') - before, 1, '10 lane writes in 5 minutes: one journal event (stalled -> alive), not ten');
before = journalCount(J, id, 'sweep.recorded');
await J.lanes.sweep.sweepAll();
assert.equal(journalCount(J, id, 'sweep.recorded') - before, 0, 'the 15-minute check right after a journaled one with the same verdict adds only its local row');
console.log('goallock-lanes: a busy lane is journaled once per change or interval');

// ---- 5. The lane ends: its last line closes it. The job goes back to where verify runs its proof. ----
busy.push('[kompas-t1-claude] 16:20 DONE item 2: closing, handoff final');
progress('kompas-t1-claude', busy);
rows = await J.lanes.sweep.sweepAll();
assert.equal(rows[0].verdict, 'alive', 'DONE item N is written after every item: just written, the lane still works');
clock += 16 * 60_000;
rows = await J.lanes.sweep.sweepAll();
assert.equal(rows[0].verdict, 'ended', 'a closing line followed by a full interval of silence: ended');
job = J.goalLock.getJob(id);
assert.equal(job.state, 'waiting_operator_notice', 'an ended lane hands the job back');
assert.equal(job.activeTurn, null, 'no lane works on it now');
assert.equal(job.lastTurn.outcome, 'ended');
assert.match(said.at(-1), new RegExp(`Goal Lock ${id}: lane kompas-t1-claude finished \\(its last line ".*DONE item 2.*", then nothing written for at least 15 minutes\\)\\. goal_lock verify runs the proof`, 's'));
assert.deepEqual(await J.lanes.sweep.sweepAll(), [], 'an ended lane is not swept again');
status = await J.goal.execute({ action: 'status' }, {});
assert.match(lineOf(status, id), /Lane finished · proof not run yet; lane kompas-t1-claude finished[\s\S]*goal_lock verify runs the proof[\s\S]*lane: none tied[\s\S]*last lane kompas-t1-claude: ended/);
console.log('goallock-lanes: an ended lane hands the job to verify');

// ---- 6. Relinking a lane folder that already holds an earlier turn's files: they neither adopt nor end the new turn. ----
n = said.length;
clock += 24 * 60 * 60_000;
const relinked = await J.goal.execute({ action: 'link', job_id: id, lane: 'kompas-t1-claude' }, {});
job = J.goalLock.getJob(id);
assert.equal(job.state, 'dispatched_manual', 'old PROGRESS.log and HANDOFF.md from turn 1 do not adopt turn 2');
assert.equal(job.activeTurn.turnId, `${id}.t2`);
assert.equal(journalCount(J, id, 'turn.ended'), 1, 'and do not end it: no turn.ended for t2');
assert.equal(said.length, n, 'nothing is said about the old files');
assert.match(relinked, /PROGRESS\.log was last written before this link .* counts only from its next line/, 'the link says why the lane is not adopted yet');
busy.push('[kompas-t1-claude] 16:30 START item 3: turn 2');
clock += 60_000; progress('kompas-t1-claude', busy);
rows = await J.lanes.sweep.sweepAll();
assert.equal(J.goalLock.getJob(id).state, 'running_turn', 'its next line adopts turn 2');
busy.push('DONE');
progress('kompas-t1-claude', busy);
rows = await J.lanes.sweep.sweepAll();
assert.equal(rows[0].verdict, 'ended', 'a bare closing word ends the lane at once');
assert.match(said.at(-1), /lane kompas-t1-claude finished \("DONE"\)/);
assert.match(await J.goal.execute({ action: 'verify', job_id: id }, {}), /Proof PASSED/, 'verify runs on it');
console.log('goallock-lanes: a reused lane folder counts only what is written since the link');

// ---- 7. A lane that never starts is reported once; a closing line still ends it; a restart neither repeats the
//         notice nor loses the link. A wrong lane can be replaced, and verify ends a link that is not working. ----
const id2 = await newJob(J, 'Second job');
assert.match(await J.goal.execute({ action: 'link', job_id: id2, lane: 'never-t1-devin' }, {}), /tied[\s\S]*folder does not exist yet/);
assert.equal(J.goalLock.getJob(id2).state, 'dispatched_manual', 'linked, not started yet');
assert.ok(watched.some((w) => !w.closed && path.resolve(w.dir) === path.resolve(lanesRoot)), 'a lane folder not there yet: its parent is watched');
status = await J.goal.execute({ action: 'status' }, {});
assert.match(lineOf(status, id2), /lane never-t1-devin is linked but has not started/);
clock += 6 * 60_000;
rows = await J.lanes.sweep.sweepAll();
assert.equal(rows.find((r) => r.jobId === id2).verdict, 'unadopted');
assert.match(said.at(-1), new RegExp(`Goal Lock ${id2}: lane never-t1-devin has not started.*its folder does not exist.*goal_lock link ties the right lane`, 's'));
n = said.length;
const unadoptedEvents = journalCount(J, id2, 'turn.unadopted');
clock += 40 * 60_000;
J = boot();
const caught = await J.lanes.start();
assert.ok(caught.missedCount >= 2, 'a restart counts the missed checks');
assert.ok(caught.catchUpRows.some((r) => r.jobId === id2 && r.missed && r.verdict === 'unadopted'), 'and checks the linked lane at once');
assert.equal(said.length, n, 'a restart does not say an unchanged missing start again');
assert.equal(journalCount(J, id2, 'turn.unadopted'), unadoptedEvents, 'nor journal it again');
// A lane whose PROGRESS.log never names it in the expected way still ends with a closing line (end outranks a missing start).
progress('never-t1-devin', ['hi, a greeting with no tag', 'PARTIAL']);
rows = await J.lanes.sweep.sweepAll();
assert.equal(rows.find((r) => r.jobId === id2).verdict, 'ended', 'a closing line ends a lane that was never adopted');
assert.equal(J.goalLock.getJob(id2).state, 'waiting_operator_notice');
// A wrongly named lane is replaced by linking the right one; verify ends a link not measured working.
const id4 = await newJob(J, 'Fourth job');
await J.goal.execute({ action: 'link', job_id: id4, lane: 'typo-t1-claude' }, {});
assert.match(await J.goal.execute({ action: 'link', job_id: id4, lane: 'right-t1-claude' }, {}), /tied to .*turn .*\.t2/, 'a lane not measured working is replaced by the next link');
assert.equal(J.goalLock.getJob(id4).lastTurn.outcome, 'replaced');
assert.match(await J.goal.execute({ action: 'verify', job_id: id4 }, {}), /Proof PASSED/, 'verify ends a link that is not working and runs the proof');
assert.equal(J.goalLock.getJob(id4).lastTurn.outcome, 'superseded_by_verify');
console.log('goallock-lanes: missing starts, restarts, replacing a lane, verify on a link');

// ---- 8. Lane names: another case, a greeting before the tag; one lane, one job. ----
progress('Foo-T1', ['hi, foo-t1 started by Devin CLI (shell: bash)', '[FOO-T1] 17:00 START item 0: rules read']);
const id5 = await newJob(J, 'Fifth job');
await J.goal.execute({ action: 'link', job_id: id5, lane: 'foo-t1' }, {});
job = J.goalLock.getJob(id5);
assert.equal(job.activeTurn.laneDir, laneDir('Foo-T1'), 'the folder\'s own name is kept');
clock += 60_000; progress('Foo-T1', ['hi, foo-t1 started by Devin CLI (shell: bash)', '[FOO-T1] 17:00 START item 0: rules read', '[FOO-T1] 17:01 START item 1: x']);
await J.lanes.sweep.sweepAll();
assert.equal(J.goalLock.getJob(id5).state, 'running_turn', 'a tag in another case, after a greeting line, adopts the lane');
const id6 = await newJob(J, 'Sixth job');
await assert.rejects(() => J.goal.execute({ action: 'link', job_id: id6, lane: 'foo-t1' }, {}), /already tied to .*one job at a time/, 'a lane another open job holds is refused');
assert.equal(J.goalLock.getJob(id6).state, 'oracle_locked');
console.log('goallock-lanes: lane names and one lane per job');

// ---- 9. An end that cannot be recorded is said as such and tried again by the next check. ----
let failOnce = true;
const J2 = boot({ wrap: (g) => ({ ...g, transition: (jobId, to, ev) => { if (failOnce && to === 'turn_ended') { failOnce = false; throw new Error('EBUSY: journal locked'); } return g.transition(jobId, to, ev); } }) });
progress('Foo-T1', ['hi, foo-t1 started by Devin CLI (shell: bash)', '[FOO-T1] 17:00 START item 0: rules read', 'PARTIAL']);
rows = await J2.lanes.sweep.sweepAll();
assert.match(said.at(-1), /lane Foo-T1 ended, but the job could not be moved \(EBUSY: journal locked\); the next lane check tries again/);
assert.equal(J2.goalLock.getJob(id5).state, 'running_turn', 'not moved, still watched');
await J2.lanes.sweep.sweepAll();
assert.equal(J2.goalLock.getJob(id5).state, 'waiting_operator_notice', 'the next check moves it');
assert.match(said.at(-1), /lane Foo-T1 finished \("PARTIAL"\)/);
J2.lanes.stop();
// Only the park step fails: the end is recorded, the lane check no longer sees the job, and the wiring finishes it.
const id7 = await newJob(J, 'Seventh job');
progress('park-t1', ['[park-t1] 18:00 START item 0: hi']);
await J.goal.execute({ action: 'link', job_id: id7, lane: 'park-t1' }, {});
let failPark = true;
const J3 = boot({ wrap: (g) => ({ ...g, transition: (jobId, to, ev) => { if (failPark && to === 'waiting_operator_notice') { failPark = false; throw new Error('EPERM: state locked'); } return g.transition(jobId, to, ev); } }) });
progress('park-t1', ['[park-t1] 18:00 START item 0: hi', 'DONE']);
await J3.lanes.sweep.sweepAll();
assert.equal(J3.goalLock.getJob(id7).state, 'turn_ended', 'half done: the end is recorded');
assert.match(said.at(-1), /lane park-t1 ended and its end is recorded, but the job could not be parked yet \(EPERM: state locked\); the next lane check finishes it/);
await J3.lanes.sweep.sweepAll();
assert.equal(J3.goalLock.getJob(id7).state, 'waiting_operator_notice', 'the next full check parks it');
assert.match(said.at(-1), /lane park-t1's end is now recorded\. goal_lock verify runs the proof/);
J3.lanes.stop();
// A restart after a failed move: the journaled "ended" of a turn still open alerts again and the move is retried.
const id8 = await newJob(J, 'Eighth job');
progress('restart-t1', ['[restart-t1] 18:00 START item 0: hi']);
await J.goal.execute({ action: 'link', job_id: id8, lane: 'restart-t1' }, {});
const J4 = boot({ wrap: (g) => ({ ...g, transition: (jobId, to, ev) => { if (jobId === id8 && to === 'turn_ended') throw new Error('EBUSY'); return g.transition(jobId, to, ev); } }) });
progress('restart-t1', ['[restart-t1] 18:00 START item 0: hi', 'DONE']);
await J4.lanes.sweep.sweepAll();
assert.equal(J4.goalLock.getJob(id8).latestSweep.verdict, 'ended');
assert.equal(J4.goalLock.getJob(id8).state, 'running_turn');
J4.lanes.stop();
const J5 = boot();
await J5.lanes.sweep.sweepAll();
assert.equal(J5.goalLock.getJob(id8).state, 'waiting_operator_notice', 'after a restart the unrecorded end is acted on');
J5.lanes.stop();
console.log('goallock-lanes: a failed move is retried, also half done and across a restart');

// ---- 9b. How real lanes write: END item N, pauses, a heartbeat then HANDOFF, busy out/ files, a closing line and verify. ----
const lane = async (name, lines, ageMin = 0) => { const jid = await newJob(J5, `Job ${name}`); progress(name, lines, ageMin); await J5.goal.execute({ action: 'link', job_id: jid, lane: name }, {}); return jid; };
const verdictOf = async (jid) => (await J5.lanes.sweep.sweepJob(jid))?.verdict ?? J5.goalLock.getJob(jid).state;
const ja = await lane('enditem-t1', ['[enditem-t1] 23:00 START item 0: hi', '[enditem-t1] 23:09 END item 7: full npm exit 0']);
assert.equal(J5.goalLock.getJob(ja).state, 'running_turn', 'END item 7 just written: the lane goes on to item 8, not ended');
const jq = await lane('ask-t1', ['[ask-t1] 10:00 START item 0: hi', 'QUESTIONS: 2']);
n = said.length;
assert.equal(J5.goalLock.getJob(jq).latestSweep.verdict, 'not measured', 'a lane waiting for answers is not measured, not ended');
assert.match(said.at(-1), /lane ask-t1 stopped and waits for answers \("QUESTIONS: 2"\); it goes on once they are in ANSWERS\.md/, 'said once');
clock += 40 * 60_000;
assert.equal(await verdictOf(jq), 'not measured', 'still waiting 40 minutes later: never stalled, never ended');
assert.equal(said.filter((s) => s.includes('ask-t1')).length, 1, 'and not said again');
const J6 = boot();
await J6.lanes.sweep.sweepJob(jq);
assert.equal(said.filter((s) => s.includes('ask-t1')).length, 1, 'nor after a restart');
J6.lanes.stop();
assert.match(goalJobRows([J5.goalLock.getJob(jq)], { waiting: [] })[0].label, /Lane waiting for answers/);
// The real pause line is PARKED (E2): with HANDOFF.md written after it and 16 quiet minutes, still a pause, not an end.
const jpk = await lane('parked-t1', ['[parked-t1] 10:00 START item 0: hi', '[parked-t1] 10:05 PARKED item 2: wrote QUESTIONS.md (3 B rows); awaiting ANSWERS.md']);
handoff('parked-t1', '# HANDOFF\nparked on QUESTIONS.md\n');
clock += 16 * 60_000;
assert.equal(await verdictOf(jpk), 'not measured', 'a PARKED lane with HANDOFF.md after it and 16 quiet minutes waits for answers: not ended');
assert.equal(J5.goalLock.getJob(jpk).state, 'running_turn');
assert.equal(said.filter((s) => /lane parked-t1 stopped and waits for answers \("\[parked-t1\] 10:05 PARKED item 2/.test(s)).length, 1, 'the pause is said once');
// A pause seen by a check that would not have been journaled (same verdict, soon after the last one) is journaled, so
// a restart does not say it again.
const jun = await lane('unj-t1', ['[unj-t1] 10:00 START item 0: hi']);
clock += 17 * 60_000;
assert.equal(await verdictOf(jun), 'not measured', '17 quiet minutes, no process: not measured');
clock += 2 * 60_000;
progress('unj-t1', ['[unj-t1] 10:00 START item 0: hi', 'QUESTIONS: 2']);
assert.equal(await verdictOf(jun), 'not measured');
assert.equal(said.filter((s) => s.includes('lane unj-t1 stopped')).length, 1);
const J8 = boot();
await J8.lanes.sweep.sweepJob(jun);
assert.equal(said.filter((s) => s.includes('lane unj-t1 stopped')).length, 1, 'a restart does not say a pause again');
J8.lanes.stop();
// A ledger lane whose start is unknown (startedAt null) gives its process id; a dead one with no closing line crashed.
const deadPid = spawnSync(process.execPath, ['-e', '0']).pid;
const jpid = await lane('pid-t1', ['[pid-t1] 10:00 START item 0: hi']);
J5.lanes.sweep.onLaneEvent({ dir: laneDir('pid-t1'), pid: deadPid, lane: { process: { pid: deadPid, startedAt: null } } });
assert.equal(await verdictOf(jpid), 'crashed', 'a process id with an unknown start is measured, not dropped');
// A lane waiting for answers whose process exits (a headless run ends on QUESTIONS) is paused, not crashed, and the
// gone process does not make its next line a crash.
const jqd = await lane('qdead-t1', ['[qdead-t1] 10:00 START item 0: hi', 'QUESTIONS: 1']);
J5.lanes.sweep.onLaneEvent({ dir: laneDir('qdead-t1'), pid: deadPid, lane: { process: { pid: deadPid, startedAt: null } } });
assert.equal(await verdictOf(jqd), 'not measured', 'a paused lane whose process is gone is not crashed');
assert.equal(J5.goalLock.getJob(jqd).state, 'running_turn');
clock += 60_000; progress('qdead-t1', ['[qdead-t1] 10:00 START item 0: hi', 'QUESTIONS: 1', '[qdead-t1] 11:00 START item 3: answers in']);
assert.equal(await verdictOf(jqd), 'alive', 'answers in, the lane goes on: alive, not crashed by the old process id');
// verify decides from the check it runs now, not from the journal's older line.
const jrl = await lane('rel-t1', ['[rel-t1] 10:00 START item 0: hi', '[rel-t1] 10:05 DONE item 1: x']);
clock += 60_000; progress('rel-t1', ['[rel-t1] 10:00 START item 0: hi', '[rel-t1] 10:05 DONE item 1: x', '[rel-t1] 10:06 START item 2: y']);
await assert.rejects(() => J5.goal.execute({ action: 'verify', job_id: jrl }, {}), /already has lane rel-t1 working on it/, 'the journal says DONE item 1, the lane now works on item 2: verify waits');
assert.equal(J5.goalLock.getJob(jrl).state, 'running_turn');
const je4 = await lane('e4-t1', ['[e4-t1] 10:00 START item 0: hi']);
clock += 2 * 60_000; handoff('e4-t1', '# HANDOFF\nitem 1 done, item 2 next\n', 1);
progress('e4-t1', ['[e4-t1] 10:00 START item 0: hi', '[e4-t1] 10:02 START item 2: next']);
assert.equal(await verdictOf(je4), 'alive', 'HANDOFF.md refreshed this turn after an item (E4), then the next item started: working, not ended');
const jh = await lane('handed-t1',['[handed-t1] 10:00 START item 0: hi', '[handed-t1] 10:20 STILL item -: running npm-full (480s elapsed)']);
handoff('handed-t1', '# HANDOFF\nREVIEW written, verdict INSTALL\n');
clock += 16 * 60_000;
assert.equal(await verdictOf(jh), 'ended', 'HANDOFF.md written after the last line, then nothing for 15 minutes: the lane handed off');
assert.match(said.at(-1), /lane handed-t1 finished \(HANDOFF\.md written after its last line ".*STILL item.*", then nothing written for at least 15 minutes\)/);
const jo = await lane('busy-t1', ['[busy-t1] 09:00 START item 0: hi', '[busy-t1] 09:05 DONE item verify: npm_test_exit=1']);
clock += 10 * 60_000;
fs.mkdirSync(path.join(laneDir('busy-t1'), 'out'), { recursive: true });
fs.writeFileSync(path.join(laneDir('busy-t1'), 'out', 'retry-1.txt'), 'x'); touch(path.join(laneDir('busy-t1'), 'out', 'retry-1.txt'));
clock += 6 * 60_000;
assert.equal(await verdictOf(jo), 'alive', 'a closing line 16 minutes old, but the lane wrote out/ files 6 minutes ago: still working');
assert.match(await J5.goal.execute({ action: 'verify', job_id: jo }, {}), /Proof PASSED/, 'its last line closes its work, so verify may run (the observation ends)');
assert.equal(J5.goalLock.getJob(jo).lastTurn.outcome, 'superseded_by_verify');
console.log('goallock-lanes: real lane writing patterns');

// ---- 9c. A deleted lane folder is waited for again; one failed boot write never leaves the check unarmed. ----
const jd = await lane('gone-t1', ['[gone-t1] 11:00 START item 0: hi']);
const lw = watched.filter((w) => !w.closed && path.resolve(w.dir) === path.resolve(laneDir('gone-t1'))).at(-1);
assert.ok(lw, 'the lane folder is watched');
fs.rmSync(laneDir('gone-t1'), { recursive: true, force: true });
lw.cb('rename', laneDir('gone-t1'));
assert.ok(lw.closed, 'a deleted folder\'s dead handle is closed (it floods events on Windows)');
assert.ok(watched.some((w) => !w.closed && path.resolve(w.dir) === path.resolve(lanesRoot)), 'and its parent is watched until it is back');
assert.ok(jd);
J5.lanes.stop();
const armedBefore = intervals.length;
clock += 60 * 60_000;
const J7 = boot({ wrap: (g) => ({ ...g, recordEvent: (jobId, ev) => { if (ev.type === 'sweep.missed') throw new Error('EBUSY'); return g.recordEvent(jobId, ev); } }) });
await J7.lanes.start();
assert.equal(intervals.length, armedBefore + 1, 'a failed sweep.missed write still arms the 15-minute check');
J7.lanes.stop();
console.log('goallock-lanes: deleted folders and a failed boot write');

// ---- 10. Jobs, panel, wiring. ----
const fake = { id: 'PJ-x', state: 'running_turn', activeTurn: { turnId: 'PJ-x.t1', laneDir: laneDir('z-t1') }, latestSweep: { turnId: 'PJ-x.t1', verdict: 'not measured' }, goal: {}, acceptance: {} };
assert.match(goalJobRows([fake], { waiting: [] })[0].label, /activity not measured/, 'a started lane whose last check measured nothing is not called working');
assert.doesNotMatch(goalJobRows([fake], { waiting: [] })[0].next, /is working on it/);
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const sidekick = read('../sidekick.mjs'), tools = read('../tools.mjs');
assert.match(sidekick, /createGoalLockLanes\(\{[\s\S]{0,300}lanesRoot: path\.join\(LEGACY_AGENTOPS_ROOT, 'lanes'\)/, 'sidecar: the lane check is made with the AgentOps lanes folder');
assert.match(sidekick, /goalLockSweep: goalLockLanes\?\.sweep/, 'sidecar: lanes.reconcile hands its lanes to the check');
assert.match(sidekick, /goalLockLanes\?\.start\(\)/, 'sidecar: the check starts at boot');
assert.match(tools, /const briefFile = at\(brief_path\);[\s\S]{0,200}briefPath: briefFile,[\s\S]{0,3000}goalLockLanes\.laneOfBrief\(briefFile\)[\s\S]{0,400}goalLockLanes\.link\(job_id, \{ lane,/, 'ship_brief reads the lane from the very file the gate checked, and links it');
const ship = J.tools.find((t) => t.name === 'ship_brief');
assert.ok(ship.parameters.safeParse({ brief_path: 'x', agent: 'claude', issue: 'y', job_id: id }).success, 'ship_brief takes job_id');
await assert.rejects(() => J.goal.execute({ action: 'close', job_id: id5 }, {}), /Unknown goal_lock action|Invalid/, 'the model still cannot close (design P6)');
J.lanes.stop();
fs.rmSync(tmp, { recursive: true, force: true });
console.log('goallock-lanes tests: passed');
