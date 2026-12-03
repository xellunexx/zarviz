// The claude_code agent type: the user's own Claude Code does a task in the background, and nothing runs before the
// user's yes for that run (the Start on its row, or their own words in a turn of theirs), Skip Allow prompts or not.
// Runs against a throwaway HOME with a stand-in for the runner's process. Run: npm test
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const TMP = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ccagent-')));
process.env.HOME = TMP; process.env.USERPROFILE = TMP; delete process.env.JARVIS_DATA_DIR;
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const { resolveToolSchema } = await import('@kenkaiiii/gg-ai');
const { createAgents } = await import('../agents.mjs');
const { takeLaunchCommit } = await import('../launchcommits.mjs');
const { checkLink, checkOpen, checkRead, checkWrite } = await import('../safety.mjs');
const J = await import('../jobs.mjs');

const home = path.join(TMP, 'home'), root = path.join(home, 'Jarvis'), project = path.join(TMP, 'lab', 'app'), DATA = path.join(home, 'Jarvis', 'Data');
for (const d of [project, DATA, path.join(TMP, 'lab', 'docs')]) fs.mkdirSync(d, { recursive: true });
const slashed = (p) => p.split(path.sep).join('/');
const OWN = 'OWN DATA';
let T = new Date(2026, 10, 29, 15, 0).getTime();
const children = [], events = [];
const fork = (runner, args, opts) => {
  const c = new EventEmitter();
  Object.assign(c, { sent: [], connected: true, send(m) { c.sent.push(m); }, kill(sig) { if (sig === 'SIGTERM') setImmediate(() => c.emit('close', null, sig)); } });
  children.push(c);
  return c;
};
const CC = { executable: 'C:/Users/k/.local/bin/claude.exe', loggedIn: true, version: '2.1.329' };
let cc = CC, yes = () => false, words = '', actionsOn = true;
const config = {
  model: async () => ({ provider: 'anthropic', model: 'm1', route: 'api' }), creds: async () => ({}), allowActions: () => actionsOn, skipAllow: () => true,
  image: () => null, open: async () => {}, reveal: async () => {}, readOnly: () => [{ path: DATA, why: OWN }],
  claudeCode: async () => cc, userYes: (askedAt) => yes(askedAt), userWords: () => words,
};
const mk = () => createAgents({ fork, ui: (m) => events.push(m.e), config, root, userName: 'Ken', runner: '/x/agentrun.mjs', safety: { checkRead, checkWrite, checkOpen, checkLink }, home, now: () => T });
const mgr = mk();
const tool = (n) => mgr.tools.find((t) => t.name === n);

// Asked first: waiting on its row with the task, the folder, the access level and the model; nothing runs yet, even
// with Skip Allow prompts on.
const a = await mgr.start({ type: 'claude_code', title: 'Fix the build', brief: 'Fix the failing build in the app.', folder: project });
assert.equal(a.state, 'waiting');
assert.equal(children.length, 0, 'nothing spawned before the yes');
assert.match(a.ask.question, /Fix the failing build in the app\./);
assert.ok(a.ask.question.toLowerCase().includes(slashed(project).toLowerCase()), a.ask.question);
assert.match(a.ask.question, /Edit files \(no commands\)/);
assert.match(a.ask.question, /Claude Code's default model/);
assert.equal(events.at(-1).type, 'ask');
const b = await mgr.start({ type: 'claude_code', title: 'Run the tests', brief: 'Run the tests and fix what fails.', folder: project, access: 'full', model: 'claude-sonnet-5-5' });
assert.match(b.ask.question, /Full access \(commands aren't limited to the folder\)/);
assert.match(b.ask.question, /claude-sonnet-5-5/);

// A yes on its row starts it on Claude Code's own route, in that folder, with that access, and no turn cap of ours.
assert.deepEqual(await mgr.answer(a.id, true), { started: true });
assert.equal(children.length, 1);
const startMsg = children[0].sent[0];
assert.equal(startMsg.t, 'start');
assert.equal(startMsg.model.route, 'claude-own');
assert.equal(startMsg.model.cc.executable, CC.executable);
assert.equal(startMsg.model.own.trusted, false, 'Claude Code has never trusted this folder');
assert.equal(startMsg.agent.access, 'edit');
assert.equal(slashed(startMsg.agent.project).toLowerCase(), slashed(project).toLowerCase());
assert.equal(startMsg.agent.maxTurns, null);
assert.equal(a.state, 'working');
// A no on its row: stopped, never started.
assert.deepEqual(await mgr.answer(b.id, false), { started: false });
assert.equal(b.state, 'stopped');
assert.equal(b.reason, 'Not started: you said no');
assert.equal(children.length, 1);

// From the chat: only when the turn is the user's own and says yes, after the question was asked.
const c = await mgr.start({ type: 'claude_code', title: 'Tidy the code', brief: 'Tidy the code.', folder: project });
await assert.rejects(tool('answer_agent').execute({ id: c.id, allow: true }), /Only Ken can start it: Start on its row, or Ken saying yes/);
assert.equal(c.state, 'waiting');
let askedAtSeen = null;
yes = (at) => { askedAtSeen = at; return true; };
assert.match(await tool('answer_agent').execute({ id: c.id, allow: true }), /Started/);
assert.equal(askedAtSeen, c.ask?.at ?? askedAtSeen, 'the question time is passed on');
assert.equal(children.length, 2);
// Two waiting: a bare yes approves neither; naming one starts that one.
const d1 = await mgr.start({ type: 'claude_code', title: 'Write the docs', brief: 'Write the docs.', folder: path.join(TMP, 'lab', 'docs') });
const d2 = await mgr.start({ type: 'claude_code', title: 'Bump versions', brief: 'Bump the versions.', folder: project });
words = 'yes';
await assert.rejects(tool('answer_agent').execute({ id: d1.id, allow: true }), /Two Claude Code runs are waiting/);
assert.equal(children.length, 2);
words = 'yes, the docs one';
assert.match(await tool('answer_agent').execute({ id: d1.id, allow: true }), /Started/);
assert.equal(children.length, 3);
// A no from the chat needs no check.
yes = () => false;
await tool('answer_agent').execute({ id: d2.id, allow: false });
assert.equal(d2.state, 'stopped');

// Its result says what the run cost (Claude Code reports it at the end; it runs on the user's own Claude Code sign-in).
{
  const run = children[1];
  run.emit('message', { t: 'cost', usd: 0.4 });
  run.emit('message', { t: 'finish', result: { outcome: 'Tidied the code.', report: 'Renamed three helpers.', place: null, needs_you: null, files: [] } });
  run.emit('message', { t: 'end', ok: true });
  run.emit('close', 0, null);
  for (let i = 0; i < 100 && c.state !== 'done'; i++) await new Promise((res) => setTimeout(res, 20));
  assert.equal(c.state, 'done');
  assert.equal(c.result.report, 'Renamed three helpers.\n\nCost: $0.40');
}

// Refused before anything is asked: Jarvis's own folders, a brief that names one, no Claude Code.
await assert.rejects(mgr.start({ type: 'claude_code', title: 'X', brief: 'Tidy it.', folder: DATA }), new RegExp(OWN));
await assert.rejects(mgr.start({ type: 'claude_code', title: 'X', brief: `Edit ${slashed(DATA)}/settings.json`, folder: project }), new RegExp(OWN));
await assert.rejects(mgr.start({ type: 'claude_code', title: 'X', brief: 'Tidy it.', folder: project, access: 'root' }), /access is edit or full/);
cc = null;
await assert.rejects(mgr.start({ type: 'claude_code', title: 'X', brief: 'Tidy it.', folder: project }), /Claude Code isn't installed or signed in/);
cc = { ...CC, loggedIn: false };
await assert.rejects(mgr.start({ type: 'claude_code', title: 'X', brief: 'Tidy it.', folder: project }), /Claude Code isn't installed or signed in/);
// Signed out between the question and the yes: nothing runs, and the row says why.
cc = CC;
const e = await mgr.start({ type: 'claude_code', title: 'Lint', brief: 'Lint it.', folder: project });
cc = null;
const r = await mgr.answer(e.id, true);
assert.match(r.error, /Claude Code isn't installed or signed in/);
assert.equal(e.state, 'failed');
assert.equal(children.length, 3);
cc = CC;

// Review fixes (29 Nov). One answer per question: two Starts make one run; a no and a yes at once never both count.
{
  const r1 = await mgr.start({ type: 'claude_code', title: 'Race one', brief: 'Race.', folder: project });
  const before = children.length;
  const [x, y] = await Promise.all([mgr.answer(r1.id, true), mgr.answer(r1.id, true)]);
  assert.equal(children.length, before + 1, 'two Starts: one run');
  assert.deepEqual([x.started, y.error ? 'answered' : y.started], [true, 'answered']);
  const r2 = await mgr.start({ type: 'claude_code', title: 'Race two', brief: 'Race.', folder: project });
  const [no, late] = await Promise.all([mgr.answer(r2.id, false), mgr.answer(r2.id, true)]);
  assert.deepEqual(no, { started: false });
  assert.ok(late === false || /already answered/.test(late.error ?? ''), `the late yes is refused: ${JSON.stringify(late)}`);
  assert.equal(r2.state, 'stopped');
  assert.equal(children.length, before + 1, "a yes after Don't starts nothing");
  mgr.stop(r1.id);
  await new Promise((res) => setTimeout(res, 50));
  const r3 = await mgr.start({ type: 'claude_code', title: 'Race three', brief: 'Race.', folder: project });
  const [yes3, no3] = await Promise.all([mgr.answer(r3.id, true), mgr.answer(r3.id, false)]);
  assert.equal(yes3.started, true);
  assert.match(no3.error ?? '', /already answered/);
  assert.notEqual(r3.reason, 'Not started: you said no');
  mgr.stop(r3.id);
  await new Promise((res) => setTimeout(res, 50));
}
// The Allow file edits and commands switch, turned off after the question: the yes doesn't start it.
{
  const r = await mgr.start({ type: 'claude_code', title: 'Switch off', brief: 'Switch.', folder: project });
  const before = children.length;
  actionsOn = false;
  assert.match((await mgr.answer(r.id, true)).error ?? '', /Allow file edits and commands/);
  assert.equal(r.state, 'waiting');
  assert.equal(children.length, before);
  actionsOn = true;
  await mgr.answer(r.id, false);
}
// Carrying on a run: the folder it will use is checked again, also the one saved in its record.
{
  d2.project = DATA; // as if its .agent.json had been changed
  await assert.rejects(mgr.start({ type: 'claude_code', title: 'Bump versions', brief: 'Again.', continue: d2.id }), new RegExp(OWN));
}

// Its own limits: no turn cap of ours, 15 minutes without news before it counts as stuck, 2 hours of work.
{
  const run = children[0];
  for (let i = 0; i < 120; i++) run.emit('message', { t: 'turn', usage: { in: 1, out: 1 } });
  assert.equal(a.state, 'working', 'no turn cap');
  T += 10 * 60_000; run.emit('message', { t: 'beat' }); mgr.check();
  assert.equal(a.state, 'working', 'ten quiet minutes: still working (a long build reports only when it ends)');
  T += 6 * 60_000; run.emit('message', { t: 'beat' }); mgr.check();
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(a.state, 'failed');
  assert.match(a.reason, /nothing happened for 15 minutes/);
}

// A run waiting for its yes holds none of the three working slots; at the yes, the cap applies.
{
  for (let i = 0; i < 3; i++) await mgr.start({ type: 'maker', title: `Page ${i}`, brief: 'Make a page.' });
  const w = await mgr.start({ type: 'claude_code', title: 'Wait', brief: 'Wait.', folder: project });
  assert.equal(w.state, 'waiting', 'asked even with three agents working');
  const full = await mgr.answer(w.id, true);
  assert.match(full.error, /3 agents are already working/);
  assert.equal(w.state, 'waiting', 'still waiting for a free slot');
}

// The chat's ways in: use_claude_code asks (its answer says so); send_agent and scheduled jobs can't make one.
{
  const said = await tool('use_claude_code').execute({ title: 'Fix CSS', brief: 'Fix the CSS.', folder: project }, { toolCallId: 'cc-1' });
  assert.match(said, /waiting for Ken's yes on its row/);
  // Handed off: its launch is committed, so the post-launch gate arms on it (independent review, 3 Dec).
  const handed = takeLaunchCommit('cc-1');
  assert.equal(handed?.tool, 'use_claude_code');
  assert.match(handed?.lane ?? '', /^jarvis-agent:/);
  assert.ok(said.startsWith(handed.runId), 'the commit names the agent that is waiting');
  assert.ok(!resolveToolSchema(tool('send_agent')).properties.type.enum.includes('claude_code'), 'not through send_agent');
  assert.deepEqual(resolveToolSchema(tool('use_claude_code')).properties.access.enum, ['edit', 'full']);
  await assert.rejects(J.addJob({ title: 'Nightly fix', brief: 'Fix things.', type: 'claude_code', due: 'in 1h' }), /can't be scheduled/);
  const job = await J.addJob({ title: 'Nightly notes', brief: 'Sum up the day.', type: 'researcher', due: 'in 1h' });
  await assert.rejects(J.updateJob(job.id, { type: 'claude_code' }), /can't be scheduled/);
  assert.equal(J.getJob(job.id).type, 'researcher');
}

// After a restart, a run that was waiting for its yes is stopped and never starts by itself.
{
  const waiting = await mgr.start({ type: 'claude_code', title: 'Later', brief: 'Later.', folder: project });
  await new Promise((res) => setTimeout(res, 100));
  const before = children.length;
  const mgr2 = mk();
  await mgr2.loaded;
  const saved = JSON.parse(fs.readFileSync(path.join(waiting.dir, '.agent.json'), 'utf8'));
  assert.equal(saved.state, 'stopped');
  assert.equal(saved.reason, 'Jarvis closed');
  assert.equal(await mgr2.answer(waiting.id, true), false, 'nothing left to say yes to');
  assert.equal(children.length, before);
}
// In the app: a chat yes counts only during a request of the user's own (busy, their words), said after the question;
// agent news, jobs and reminders have no words of theirs, and a Live call isn't a request. Claude Code is looked up fresh.
{
  const side = fs.readFileSync(process.env.SIDEKICK_FILE ?? new URL('../sidekick.mjs', import.meta.url), 'utf8');
  assert.match(side, /userYes: \(askedAt\) => busy && !!turnWords && !turnFromInk && turnAt > \(askedAt \?\? 0\) && \(isYes\(turnWords\) \|\| \/\^\\s\*start\\b\/i\.test\(turnWords\)\)/);
  assert.match(side, /turnWords = news \|\| intro \|\| String\(text\)\.startsWith\('\('\) \? '' : String\(text\);\r?\n  turnAt = Date\.now\(\);\r?\n  turnFromInk = inkAsks\.delete\(String\(text\)\);/);
  assert.match(side, /claudeCode: \(\) => findClaudeCode\(\)/);
  // Review fix (29 Nov): a button Jarvis drew sends its value as a request; those words are Jarvis's, not the user's.
  assert.match(side, /if \(a\.do === 'ask'\) \{ const text = a\.value\.slice\(0, 600\); inkAsks\.add\(text\); enqueue\(text, \{ interrupt: true \}\); \}/);
  // The code tools get the switch and the locked-folder check for the text they pass on.
  assert.match(side, /createCodeTools\(\{ ask, isYes, userName, allowActions: \(\) => !!config\.allowActions, named: \(t\) => \{ const d = namedReadOnly\(t, HOME, lockedDirs\(\)\); return d \? d\.why \?\? READ_ONLY_REASON : null; \}, checkFolder:/);
}
console.log('claude code agent ok');
process.exit(0);
