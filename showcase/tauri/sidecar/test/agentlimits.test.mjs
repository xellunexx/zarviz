// The turn and time budgets of Jarvis's own background agents (send_agent): the settings behind them, what an agent
// is told, the warning before a limit, the hand-in at it, and what is kept when a run still fails on one.
// Part A drives the manager (agents.mjs) with a fake fork and a fake clock. Part B runs the real worker
// (agentrun.mjs) in its own process with a stand-in model (test/fakelimits.mjs), and at its end with the real Devin
// engine (devin.mjs) on a stand-in for the Devin CLI (test/fakedevin.mjs). No real model is called.
// Run: npm test
import assert from 'node:assert/strict';
import { fork as realFork } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-agentlimits-')));
// The worker's home is the temp folder too, so nothing it does can reach the real one.
process.env.HOME = process.env.USERPROFILE = tmp;
process.env.JARVIS_DATA_DIR = path.join(tmp, 'data');
process.env.JARVIS_FAKE_AGENT = fileURLToPath(new URL('./fakelimits.mjs', import.meta.url));
process.env.FAKE_STEP_MS = '15';
const { AGENT_BUDGET, AGENT_BUDGET_MAX, AGENT_BUDGET_MIN, agentBudget, agentSystem, agentsRoot, budgetText, checkFinish, createAgents, leftWords, newsDesk, newsText } = await import('../agents.mjs');
const { checkOpen, checkRead, checkWrite } = await import('../safety.mjs');
const MIN = 60_000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const until = async (ok, ms = 10_000, what = 'it') => { for (const t0 = Date.now(); !ok();) { if (Date.now() - t0 > ms) throw new Error(`waited ${ms} ms for ${what}`); await sleep(10); } };

// ---------- part A: the manager, with a fake fork and a fake clock ----------
// One agent to a manager: time passes for every agent a manager holds, and each must be heard from to count as alive.
let seq = 0;
function manager({ saved, route = 'api' } = {}) {
  const home = path.join(tmp, `mgr${++seq}`), root = path.join(home, 'Jarvis');
  fs.mkdirSync(home, { recursive: true });
  let T = new Date(2026, 11, 4, 10, 0).getTime();
  const children = [], events = [], logs = [];
  const fork = () => {
    const c = new EventEmitter();
    Object.assign(c, { sent: [], connected: true, signals: [], send(m) { c.sent.push(m); }, kill(sig) { c.signals.push(sig); if (sig === 'SIGTERM') setImmediate(() => c.emit('close', null, sig)); } });
    children.push(c);
    return c;
  };
  const mgr = createAgents({
    fork, ui: (m) => { if (m.kind === 'agents') events.push(m.e); }, root, userName: 'Ken', runner: '/x/agentrun.mjs', home, now: () => T, checkEvery: 0,
    log: (kind, data) => logs.push([kind, data]), safety: { checkRead, checkWrite, checkOpen },
    config: {
      model: async () => ({ provider: 'openai', model: 'm1', route }), creds: async () => ({}), allowActions: () => true, image: () => null, open: async () => {}, reveal: async () => {},
      agentLimits: () => saved, claudeCode: async () => ({ loggedIn: true, executable: '/x/claude' }),
    },
  });
  return {
    mgr, children, events, logs, home,
    // Time passes while it works: the clock moves, the agent is heard from (as a live one is), and the manager looks.
    work(c, ms) { T += ms; c.emit('message', { t: 'tick' }); mgr.check(); },
    // Time passes with its heart beating and nothing else heard from it.
    idle(c, ms) { T += ms; c.emit('message', { t: 'beat' }); mgr.check(); },
    turns(c, n) { for (let i = 0; i < n; i++) c.emit('message', { t: 'turn', usage: { in: 10, out: 1 } }); },
    budgets: (c) => c.sent.filter((m) => m.t === 'budget'),
    // Ended, with its record written and its end told to the overlay.
    closed: (a) => until(() => events.some((e) => ['fail', 'done', 'gone'].includes(e.type) && e.agent.id === a.id), 5000, `${a.id} to end`),
  };
}

// ---- 1. The limits are settings: 250 turns and 120 minutes unless the settings say otherwise
assert.deepEqual(AGENT_BUDGET, { turns: 250, minutes: 120 });
assert.deepEqual(AGENT_BUDGET_MIN, { turns: 10, minutes: 10 });
for (const none of [undefined, null, {}]) assert.deepEqual(agentBudget(none), { turns: 250, minutes: 120, ignored: [] }, 'nothing saved: the defaults');
assert.deepEqual(agentBudget({ turns: 400, minutes: 180 }), { turns: 400, minutes: 180, ignored: [] });
assert.deepEqual(agentBudget({ minutes: 45 }), { turns: 250, minutes: 45, ignored: [] }, 'one of the two may be set');
assert.deepEqual(agentBudget({ turns: 10, minutes: 10 }), { turns: 10, minutes: 10, ignored: [] }, 'the least allowed is allowed');
// Not a whole number, or under the least allowed: the default is used, and what was ignored is there for the log.
for (const bad of ['400', 12.5, null, true, [], {}, NaN, Infinity, -5, 0, 9]) {
  const b = agentBudget({ turns: bad, minutes: bad });
  assert.deepEqual([b.turns, b.minutes], [250, 120], `${JSON.stringify(bad)} is not used`);
  assert.equal(b.ignored.length, 2, `${JSON.stringify(bad)} is reported, for turns and for minutes`);
}
assert.equal(agentBudget({ turns: 9 }).ignored[0], 'turns: 9 is under the least allowed (10)');
assert.equal(agentBudget({ minutes: 12.5 }).ignored[0], 'minutes: 12.5 is not a whole number');
assert.equal(agentBudget({ turns: '400' }).ignored[0], 'turns: "400" is not a whole number');
assert.equal(agentBudget({ turns: 400, minutes: 5 }).turns, 400, 'a bad value does not take a good one with it');
// There is a most allowed too: 1,000 turns and 480 minutes. A setting over it is ignored like one under the least
// (the default is used and the log says why), so a run that loops is still stopped by its budget.
// (Before: { turns: 1000000000, minutes: 100000000 } was taken as it stood, and such a run was in practice never stopped.)
assert.deepEqual(agentBudget({ turns: 1000, minutes: 480 }), { turns: 1000, minutes: 480, ignored: [] }, 'the most allowed is allowed');
assert.deepEqual(agentBudget({ turns: 1001, minutes: 481 }), { turns: 250, minutes: 120, ignored: ['turns: 1001 is over the most allowed (1000)', 'minutes: 481 is over the most allowed (480)'] }, 'one over the most: not used');
assert.deepEqual(agentBudget({ turns: 1e9, minutes: 1e9 }), { turns: 250, minutes: 120, ignored: ['turns: 1000000000 is over the most allowed (1000)', 'minutes: 1000000000 is over the most allowed (480)'] });
assert.deepEqual(agentBudget({ turns: 1000000000, minutes: 100000000 }), { turns: 250, minutes: 120, ignored: ['turns: 1000000000 is over the most allowed (1000)', 'minutes: 100000000 is over the most allowed (480)'] });
assert.deepEqual(agentBudget({ turns: 1001, minutes: 480 }), { turns: 250, minutes: 480, ignored: ['turns: 1001 is over the most allowed (1000)'] }, 'each limit on its own');
assert.deepEqual(agentBudget({ turns: 1000, minutes: 481 }), { turns: 1000, minutes: 120, ignored: ['minutes: 481 is over the most allowed (480)'] });
assert.deepEqual(AGENT_BUDGET_MAX, { turns: 1000, minutes: 480 });
for (const bad of ['fast', 300, [250, 120], true]) assert.deepEqual([agentBudget(bad).turns, agentBudget(bad).minutes, agentBudget(bad).ignored.length], [250, 120, 1], `${JSON.stringify(bad)} is not a pair of limits`);
{
  // What a run is started with: the settings' numbers, in the worker's start message and on its own record.
  const d = manager();
  const a = await d.mgr.start({ type: 'maker', title: 'Defaults', brief: 'x' });
  assert.deepEqual([d.children[0].sent[0].agent.maxTurns, d.children[0].sent[0].agent.minutes], [250, 120]);
  assert.deepEqual(d.mgr.get(a.id).budget, { turns: 250, minutes: 120 });
  const s = manager({ saved: { turns: 40, minutes: 90 } });
  await s.mgr.start({ type: 'maker', title: 'Set', brief: 'x' });
  assert.deepEqual([s.children[0].sent[0].agent.maxTurns, s.children[0].sent[0].agent.minutes], [40, 90]);
  assert.deepEqual(s.logs.filter(([k]) => k === 'agent_limits'), [], 'settings that can be used are not news for the log');
  const b = manager({ saved: { turns: 3, minutes: '90' } });
  await b.mgr.start({ type: 'maker', title: 'Bad', brief: 'x' });
  assert.deepEqual([b.children[0].sent[0].agent.maxTurns, b.children[0].sent[0].agent.minutes], [250, 120], 'settings that cannot be used: the defaults');
  assert.deepEqual(b.logs.filter(([k]) => k === 'agent_limits').map(([, v]) => v), [{ ignored: ['turns: 3 is under the least allowed (10)', 'minutes: "90" is not a whole number'], using: { turns: 250, minutes: 120 } }]);
  // Settings far over the most allowed: the run starts on the defaults, and is stopped by them like any other.
  const h = manager({ saved: { turns: 1000000000, minutes: 100000000 } });
  const big = await h.mgr.start({ type: 'maker', title: 'Huge', brief: 'x' });
  assert.deepEqual([h.children[0].sent[0].agent.maxTurns, h.children[0].sent[0].agent.minutes], [250, 120]);
  assert.deepEqual(h.logs.filter(([k]) => k === 'agent_limits').map(([, v]) => v), [{ ignored: ['turns: 1000000000 is over the most allowed (1000)', 'minutes: 100000000 is over the most allowed (480)'], using: { turns: 250, minutes: 120 } }]);
  h.turns(h.children[0], 250 + 4 + 1);
  assert.deepEqual(h.children[0].signals, ['SIGTERM'], 'a run that goes on and on is stopped past its 250 turns');
  await h.closed(big);
  assert.equal(h.mgr.get(big.id).reason, 'Used all its 250 turns');
  for (const x of [d, s, b, h]) x.mgr.stopAll();
}
// The wording of a limit failure carries the limit the run really had (it said 80 turns and 30 minutes whatever).
for (const [saved, turns, mins, said] of [[{ turns: 40, minutes: 90 }, 40, 90, '90 minutes'], [undefined, 250, 120, '2 hours'], [{ minutes: 60 }, 250, 60, '1 hour']]) {
  const s = manager({ saved });
  const a = await s.mgr.start({ type: 'maker', title: 'Turns', brief: 'x' });
  // (Since the hand-in, item 4 below: the manager stops it only past the room left for handing in, 4 turns and
  // 2 minutes. The wording still names the limit itself.)
  s.turns(s.children[0], turns + 4);
  assert.deepEqual(s.children[0].signals, [], `${turns} turns are its own, and the room to hand in on top`);
  s.turns(s.children[0], 1);
  assert.deepEqual(s.children[0].signals, ['SIGTERM']);
  await s.closed(a);
  assert.deepEqual([s.mgr.get(a.id).state, s.mgr.get(a.id).reason], ['failed', `Used all its ${turns} turns`]);
  const t = manager({ saved });
  const b = await t.mgr.start({ type: 'maker', title: 'Time', brief: 'x' });
  t.work(t.children[0], mins * MIN - 1000); t.work(t.children[0], 2 * MIN);
  assert.deepEqual(t.children[0].signals, [], `${mins} minutes are its own, and two more to hand in`);
  t.work(t.children[0], 2000);
  assert.deepEqual(t.children[0].signals, ['SIGTERM']);
  await t.closed(b);
  assert.deepEqual([t.mgr.get(b.id).state, t.mgr.get(b.id).reason], ['failed', `Took longer than ${said}`]);
  s.mgr.stopAll(); t.mgr.stopAll();
}
{
  // A Claude Code run (use_claude_code) keeps its own limits whatever the setting says: no turn cap, two hours.
  const d = manager({ saved: { turns: 20, minutes: 15 } });
  const a = await d.mgr.start({ type: 'claude_code', title: 'Fix the build', brief: 'Fix it.' });
  assert.deepEqual(await d.mgr.answer(a.id, true), { started: true });
  const c = d.children[0];
  assert.equal(c.sent[0].agent.maxTurns, null);
  d.turns(c, 400);
  d.work(c, 2 * 60 * MIN - 1000);
  assert.deepEqual(c.signals, [], 'no turn cap, and its two hours');
  d.work(c, 2000);
  assert.deepEqual(c.signals, ['SIGTERM']);
  await d.closed(a);
  assert.equal(d.mgr.get(a.id).reason, 'Took longer than 2 hours');
  assert.deepEqual(d.budgets(c), [], 'and no word about a budget before it: a Claude Code run is as it was');
  d.mgr.stopAll();
}

// ---- 3. A warning before the limit: once at 85 percent of the turns, once 5 minutes before the time is up
for (const [saved, turns, at] of [[undefined, 250, 213], [{ turns: 40 }, 40, 34], [{ turns: 10 }, 10, 9], [{ turns: 60 }, 60, 51]]) {
  const d = manager({ saved });
  const a = await d.mgr.start({ type: 'researcher', title: 'Warned', brief: 'x' });
  const c = d.children[0];
  d.turns(c, at - 1);
  assert.deepEqual(d.budgets(c), [], `${at - 1} of ${turns} turns: nothing is said yet`);
  d.turns(c, 1);
  assert.deepEqual(d.budgets(c), [{ t: 'budget', text: budgetText('warn-turns', { used: at, turns }) }], `said at turn ${at} of ${turns}`);
  assert.equal(d.budgets(c)[0].text, `(Budget: you have used ${at} of this run's ${turns} turns. Start no new work: write down what you have in your files and call finish in the next few turns.)`);
  d.turns(c, turns - at);
  assert.equal(d.budgets(c).length, 1, 'said once');
  assert.deepEqual(d.logs.filter(([k]) => k === 'agent_budget').map(([, v]) => [v.id, v.kind, v.turns]), [[a.id, 'warn-turns', at]], 'and logged');
  d.mgr.stopAll();
}
for (const [saved, mins, said] of [[undefined, 120, '2 hours'], [{ minutes: 90 }, 90, '90 minutes'], [{ minutes: 10 }, 10, '10 minutes']]) {
  const d = manager({ saved });
  const a = await d.mgr.start({ type: 'maker', title: 'Warned', brief: 'x' });
  const c = d.children[0];
  d.work(c, (mins - 5) * MIN - 1000);
  assert.deepEqual(d.budgets(c), [], 'more than 5 minutes left: nothing is said yet');
  d.work(c, 1000);
  assert.deepEqual(d.budgets(c), [{ t: 'budget', text: budgetText('warn-time', { left: 5, limit: said }) }], `said 5 minutes before the ${mins}`);
  assert.equal(d.budgets(c)[0].text, `(Budget: about 5 minutes of this run's ${said} are left. Start no new work: write down what you have in your files and call finish now.)`);
  d.work(c, MIN); d.work(c, MIN);
  assert.equal(d.budgets(c).length, 1, 'said once');
  assert.deepEqual(d.logs.filter(([k]) => k === 'agent_budget').map(([, v]) => [v.id, v.kind]), [[a.id, 'warn-time']]);
  assert.deepEqual(c.signals, [], 'a warning stops nothing');

  // ---- 4. Out of time: told to hand in what it has, and stopped only two minutes of work later
  d.work(c, 3 * MIN - 1000);
  assert.equal(d.budgets(c).length, 1, 'not yet over');
  d.work(c, 2000);
  assert.deepEqual(d.budgets(c)[1], { t: 'budget', text: budgetText('out-of-time', { limit: said, grace: 2 }), handin: true, reason: `Took longer than ${said}` });
  assert.equal(d.budgets(c)[1].text, `(Out of time: this run's ${said} are used up. Hand in what you have now: call finish, listing the files you already wrote and saying in outcome what is done and what is not. Do no other work: the run is stopped in 2 minutes.)`);
  assert.deepEqual(c.signals, [], 'told to hand in, not stopped');
  d.work(c, MIN);
  assert.deepEqual([d.budgets(c).length, c.signals], [2, []], 'told once, and still going inside the two minutes');
  assert.deepEqual(d.logs.filter(([k]) => k === 'agent_budget').map(([, v]) => v.kind), ['warn-time', 'out-of-time']);
  if (mins === 120) {
    // It hands in inside the two minutes: done, like any other run.
    fs.writeFileSync(path.join(a.dir, 'files', 'part.md'), 'x');
    c.emit('message', { t: 'finish', result: checkFinish({ outcome: 'Half of it is done.', files: [{ path: 'files/part.md' }] }, { dir: a.dir }).result });
    c.emit('message', { t: 'end', ok: true }); c.emit('close', 0, null);
    await d.closed(a);
    assert.deepEqual([d.mgr.get(a.id).state, d.mgr.get(a.id).result.outcome, c.signals], ['done', 'Half of it is done.', []]);
  } else if (mins === 90) {
    // It ends by itself with nothing handed in, saying what the manager told it the run failed on.
    c.emit('message', { t: 'end', ok: false, error: `Took longer than ${said}` }); c.emit('close', 0, null);
    await d.closed(a);
    assert.deepEqual([d.mgr.get(a.id).state, d.mgr.get(a.id).reason], ['failed', 'Took longer than 90 minutes']);
  } else {
    // It goes on: stopped when the two minutes of work are over. Waiting for a yes is not work time here either.
    c.emit('message', { t: 'ask', id: 1, question: 'Run it?' });
    d.work(c, 30 * MIN);
    assert.deepEqual(c.signals, [], 'a wait for a yes inside the two minutes does not use them up');
    assert.ok(d.mgr.answer(a.id, true));
    d.work(c, MIN - 2000);
    assert.deepEqual(c.signals, []);
    d.work(c, 2000);
    assert.deepEqual(c.signals, ['SIGTERM']);
    await d.closed(a);
    assert.deepEqual([d.mgr.get(a.id).state, d.mgr.get(a.id).reason], ['failed', 'Took longer than 10 minutes']);
  }
  d.mgr.stopAll();
}
{
  // Out of turns is the worker's to handle (part B): it says so, and the manager's count leaves it the room.
  const d = manager({ saved: { turns: 20 } });
  const a = await d.mgr.start({ type: 'maker', title: 'Last turn', brief: 'x' });
  const c = d.children[0];
  d.turns(c, 20);
  c.emit('message', { t: 'handin', why: 'turns' });
  d.turns(c, 2); // the hand-in turn, and one more for a finish that was refused
  assert.deepEqual(c.signals, []);
  assert.deepEqual(d.logs.filter(([k]) => k === 'agent_budget').map(([, v]) => [v.kind, v.turns]), [['warn-turns', 17], ['out-of-turns', 20]]);
  fs.writeFileSync(path.join(a.dir, 'files', 'part.md'), 'x');
  c.emit('message', { t: 'finish', result: checkFinish({ outcome: 'Handed in one part.', files: [{ path: 'files/part.md' }] }, { dir: a.dir }).result });
  c.emit('message', { t: 'end', ok: true }); c.emit('close', 0, null);
  await d.closed(a);
  assert.deepEqual([d.mgr.get(a.id).state, d.mgr.get(a.id).turns], ['done', 22]);
  assert.equal(d.mgr.get(a.id).left, null, 'it handed in: nothing is "left"');
  d.mgr.stopAll();
}

// ---- 5. A run that still fails on a limit keeps what it made: its files and its last plan line are on record
assert.equal(leftWords(null), '');
assert.equal(leftWords({ files: [], step: null }), '. It left no files');
assert.equal(leftWords({ files: ['files/a.md'], step: 'Writing part 1' }), '. It left 1 file in its folder: files/a.md. Its last step: "Writing part 1"');
assert.equal(leftWords({ files: Array.from({ length: 9 }, (_, i) => `files/${i}.md`), step: null }), '. It left 9 files in its folder: files/0.md, files/1.md, files/2.md, files/3.md, files/4.md, files/5.md and 3 more');
assert.equal(leftWords({ files: ['files/a.md', 'files/b.md'], step: 'Writing part 2' }, { names: false }), '. It left 2 files in its folder', 'the spoken line has no file names');
for (const why of ['turns', 'time']) {
  const d = manager({ saved: { turns: 20, minutes: 30 } });
  const a = await d.mgr.start({ type: 'researcher', title: 'Long review', brief: 'Review it.' });
  const c = d.children[0];
  fs.mkdirSync(path.join(a.dir, 'files', 'sub'));
  for (const f of ['files/review.md', 'files/sub/table.csv', 'work/notes.md', 'inputs/brief.txt']) fs.writeFileSync(path.join(a.dir, f), 'x');
  c.emit('message', { t: 'plan', text: 'Writing part 1' }); c.emit('message', { t: 'plan', text: 'Writing part 2' });
  if (why === 'turns') d.turns(c, 25); else { d.work(c, 30 * MIN + 1000); d.work(c, 2 * MIN); }
  assert.deepEqual(c.signals, ['SIGTERM']);
  await d.closed(a);
  const reason = why === 'turns' ? 'Used all its 20 turns' : 'Took longer than 30 minutes', got = d.mgr.get(a.id);
  assert.deepEqual([got.state, got.reason, got.result], ['failed', reason, null]);
  assert.deepEqual(got.left, { files: ['files/review.md', 'files/sub/table.csv'], step: 'Writing part 2' }, 'the files in its files folder (not its scratch, not what it was sent) and its last plan line');
  const said = `${reason}. It left 2 files in its folder: files/review.md, files/sub/table.csv. Its last step: "Writing part 2"`;
  // The chat is told so: in the news turn, in the live state, and in the plain line said when no model is signed in.
  const news = d.mgr.news();
  assert.deepEqual(news.map((n) => [n.id, n.kind, n.left]), [[a.id, 'failed', got.left]]);
  assert.ok(newsText(news, 'Ken').includes(`- ${a.id} "Long review" (researcher): couldn't finish: ${said}`), newsText(news, 'Ken'));
  assert.ok(newsText(news, 'Ken', { along: true }).includes(`couldn't finish: ${said}`));
  assert.ok(d.mgr.liveText().includes(`(not told yet): ${said}`), d.mgr.liveText());
  {
    let t = 0;
    const spoken = [], desk = newsDesk({ gates: () => ({}), news: () => d.mgr.news(), markTold: () => {}, enqueue: () => {}, say: (text) => spoken.push(text), signedIn: () => false, userName: 'Ken', now: () => t });
    desk.tick(); t += 2000;
    assert.equal(desk.tick(), 'said');
    assert.deepEqual(spoken, [`Long review couldn't finish: ${reason}. It left 2 files in its folder.`]);
  }
  // On record: its saved state, its history (what agent_report shows), and the log's end line.
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(a.dir, '.agent.json'), 'utf8')).left, got.left);
  assert.ok(fs.readFileSync(path.join(a.dir, 'history.md'), 'utf8').includes(`Outcome: ${reason}\nLeft: files/review.md, files/sub/table.csv\nLast step: Writing part 2\n`));
  assert.match(await d.mgr.report(a.id), /Left: files\/review\.md, files\/sub\/table\.csv/);
  assert.equal(d.logs.filter(([k]) => k === 'agent_end').at(-1)[1].left, 2);
  // Carried on in the same folder: the next run is told what was left, and its own record starts clean.
  const b = await d.mgr.start({ type: 'researcher', title: 'Long review', brief: 'Finish it.', continue: a.id });
  assert.equal(b.left, null);
  assert.match(d.children[1].sent[0].content, /Earlier runs:[^]*Left: files\/review\.md, files\/sub\/table\.csv\nLast step: Writing part 2[^]*Files so far:\n[^]*files\/review\.md/);
  d.mgr.stopAll();
}
{
  // Nothing in its files folder: it says so, rather than nothing at all.
  const d = manager({ saved: { turns: 20 } });
  const a = await d.mgr.start({ type: 'maker', title: 'Empty', brief: 'x' });
  d.turns(d.children[0], 25);
  await d.closed(a);
  assert.deepEqual(d.mgr.get(a.id).left, { files: [], step: null });
  assert.ok(d.mgr.liveText().includes("couldn't finish at 10:00 (not told yet): Used all its 20 turns. It left no files"), d.mgr.liveText());
  assert.ok(fs.readFileSync(path.join(a.dir, 'history.md'), 'utf8').includes('Outcome: Used all its 20 turns\nLeft: no files\n'));
  d.mgr.stopAll();
}
{
  // A failure that is not a limit (a crash, a stall) is told as it was: this record is for limits.
  const d = manager();
  const a = await d.mgr.start({ type: 'maker', title: 'Crash', brief: 'x' });
  fs.writeFileSync(path.join(a.dir, 'files', 'half.md'), 'x');
  d.children[0].emit('close', 1, null);
  await d.closed(a);
  assert.deepEqual([d.mgr.get(a.id).reason, d.mgr.get(a.id).left], ['It crashed (1)', null]);
  assert.ok(!newsText(d.mgr.news(), 'Ken').includes('It left'));
  const s = manager();
  const b = await s.mgr.start({ type: 'maker', title: 'Stuck', brief: 'x' });
  fs.writeFileSync(path.join(b.dir, 'files', 'half.md'), 'x');
  s.idle(s.children[0], 3 * MIN + 1000);
  await s.closed(b);
  assert.deepEqual([s.mgr.get(b.id).reason, s.mgr.get(b.id).left], ['Got stuck (nothing happened for 3 minutes)', null]);
  d.mgr.stopAll(); s.mgr.stopAll();
}
{
  // A Claude Code run works in a project folder, not in files/: its end at its two hours is told as it was.
  const d = manager();
  const a = await d.mgr.start({ type: 'claude_code', title: 'Fix the build', brief: 'Fix it.' });
  await d.mgr.answer(a.id, true);
  d.work(d.children[0], 2 * 60 * MIN + 1000);
  await d.closed(a);
  assert.deepEqual([d.mgr.get(a.id).reason, d.mgr.get(a.id).left], ['Took longer than 2 hours', null]);
  d.mgr.stopAll();
}
{
  // Waiting for a yes is not work time: a long wait brings no warning.
  const d = manager();
  await d.mgr.start({ type: 'maker', title: 'Waiting', brief: 'x' });
  const c = d.children[0];
  d.work(c, 100 * MIN);
  c.emit('message', { t: 'ask', id: 1, question: 'Run it?' });
  d.work(c, 3 * 60 * MIN);
  assert.deepEqual([d.budgets(c), c.signals], [[], []]);
  d.mgr.stopAll();
}

// ---- 2. The agent is told its budget: how many turns and minutes, to save work as it goes, and to finish in time
for (const type of ['maker', 'researcher', 'organizer', 'operator']) {
  const sys = agentSystem(type, { dir: '/x/a', userName: 'Ken', budget: { turns: 250, minutes: 120 } });
  assert.ok(sys.includes('This run has a budget: 250 turns (each reply of yours is one turn) and 120 minutes of work.'), `${type} is told its turns and minutes`);
  assert.ok(sys.includes('save your work to files as you go (finished things in files/, notes in work/)'), `${type} is told to save as it goes`);
  assert.ok(sys.includes('call finish before the budget ends'), `${type} is told to finish in time`);
  assert.ok(sys.includes('When you are told the budget is nearly used, start nothing new: write down what you have and call finish.'), `${type} is told what a warning asks of it`);
  assert.ok(agentSystem(type, { dir: '/x/a', budget: { turns: 30, minutes: 15 } }).includes('This run has a budget: 30 turns (each reply of yours is one turn) and 15 minutes of work.'), 'the numbers are the run\'s own');
  // No budget given (a caller that has none): nothing is said about one, and the rest of the prompt is as it was.
  const plain = agentSystem(type, { dir: '/x/a', userName: 'Ken' });
  assert.ok(!/budget/i.test(plain), `${type}: no budget, no word of one`);
  assert.equal(sys.replace(/\nThis run has a budget:[^\n]*/, ''), plain, `${type}: the budget is one added line`);
}

// ---------- part B: the real worker in its own process, with a stand-in model ----------
// live(): a manager that forks agentrun.mjs for real. Its clock is the test's (it only moves when the test says), and
// the test asks it to look (check) itself, so nothing here depends on how fast the machine is.
function live({ saved, route = 'api', model = { provider: 'openai', model: 'fake', route } } = {}) {
  let T = Date.now(), onEnd = null;
  const events = [], logs = [];
  const mgr = createAgents({
    fork: realFork, root: agentsRoot(), userName: 'Ken', home: tmp, runner: fileURLToPath(new URL('../agentrun.mjs', import.meta.url)), now: () => T, checkEvery: 0,
    log: (kind, data) => logs.push([kind, data]), safety: { checkRead, checkWrite, checkOpen },
    config: { model: async () => model, creds: async () => ({}), allowActions: () => true, image: () => null, open: async () => {}, reveal: async () => {}, agentLimits: () => saved },
    ui: (m) => {
      if (m.kind !== 'agents') return;
      events.push(m.e);
      if (m.e.type === 'ask') setTimeout(() => mgr.answer(m.e.agent.id, true), 20);
      if (['done', 'fail', 'gone'].includes(m.e.type)) onEnd?.(m.e);
    },
  });
  let n = 0;
  return {
    mgr, events, logs,
    // Starts one, on a log of its own: → { a, end (how it ended), said() (what the stand-in model logged so far) }.
    async run(mode, title) {
      const file = path.join(tmp, `fake-${++seq}-${++n}.log`);
      process.env.FAKE_LOG = file;
      const end = new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`${title}: no end in 30 s: ${JSON.stringify(events.map((e) => e.type))}`)), 30_000);
        onEnd = (e) => { clearTimeout(t); onEnd = null; resolve(e); };
      });
      const a = await mgr.start({ type: 'maker', title, brief: `MODE=${mode} Write the parts.` });
      return { a, end, said: () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) };
    },
    // Work time passes: the clock moves, then the worker is heard from again (so it counts as alive), then the manager looks.
    async work(a, ms) { T += ms; const at = mgr.get(a.id).turns; await until(() => mgr.get(a.id).turns > at || mgr.get(a.id).state !== 'working', 10_000, 'the next turn'); mgr.check(); },
    // The same for a run that is one long turn (Devin): heard from again through a tool call or a plan line.
    async workInTurn(a, ms) { await this.passTime(a, ms); mgr.check(); },
    // The clock moves and the worker is heard from again, but the manager has not looked yet (the test calls check).
    async passTime(a, ms) { T += ms; await until(() => (mgr.get(a.id).lastEventAt ?? 0) >= T || mgr.get(a.id).state !== 'working', 10_000, 'word from the worker'); },
  };
}
{
  // The setting reaches the worker: it runs with the turn cap from the settings, and says that number when it runs out.
  const x = live({ saved: { turns: 10, minutes: 10 } });
  const r = await x.run('ignore', 'Ten turns');
  const end = await r.end;
  assert.equal(r.said().find((l) => l.prompt).maxTurns, 10, 'the model runs under the cap from the settings');
  assert.deepEqual([end.type, end.agent.reason], ['fail', 'Used all its 10 turns']);
  // (Item 4: before it failed it was given its last turn, held to one turn, and this one did not hand in.)
  assert.deepEqual(r.said().filter((l) => l.prompt).map((l) => [l.prompt.split('\n').at(-1).slice(0, 13), l.maxTurns]), [['MODE=ignore W', 10], ['(Out of turns', 1]]);
  assert.equal(r.said().filter((l) => l.prompt)[1].prompt, budgetText('out-of-turns', { turns: 10 }));
  assert.equal(x.mgr.get(r.a.id).turns, 11, 'ten turns and the last one');
  // (Item 5: it failed, and what it had written is on record and told, not lost.)
  assert.deepEqual(x.mgr.get(r.a.id).left, { files: Array.from({ length: 11 }, (_, i) => `files/part-${i + 1}.md`).sort(), step: 'Writing part 10' });
  assert.match(newsText(x.mgr.news(), 'Ken'), /couldn't finish: Used all its 10 turns\. It left 11 files in its folder: files\/part-1\.md, .* and 5 more\. Its last step: "Writing part 10"/);
  // And it was told: the worker's system prompt carries this run's own numbers.
  assert.ok(r.said()[0].system.includes('This run has a budget: 10 turns (each reply of yours is one turn) and 10 minutes of work.'), 'the worker tells the model its budget');
  x.mgr.stopAll();
}
{
  // On the defaults the model is told the defaults.
  const x = live();
  const r = await x.run('wrap', 'Defaults told');
  await until(() => x.mgr.get(r.a.id).turns >= 2, 10_000, 'two turns');
  fs.writeFileSync(path.join(r.a.dir, 'work', 'stop'), '');
  assert.equal((await r.end).type, 'done');
  assert.ok(r.said()[0].system.includes('This run has a budget: 250 turns (each reply of yours is one turn) and 120 minutes of work.'));
  x.mgr.stopAll();
}
{
  // The warning reaches a working model mid-run (the API route's steering), in the manager's words, and one that
  // heeds it hands in with turns to spare: done, where it used to run into the cap.
  const x = live({ saved: { turns: 20, minutes: 10 } });
  const r = await x.run('heed', 'Heeds the warning');
  const end = await r.end;
  assert.deepEqual(r.said().filter((l) => l.steer).map((l) => l.steer), [budgetText('warn-turns', { used: 17, turns: 20 })], 'steered once, at turn 17 of 20');
  assert.equal(end.type, 'done', end.agent.reason);
  assert.match(end.agent.result.outcome, /^Handed in \d+ parts; the rest is not done\.$/);
  assert.ok(end.agent.result.files.length >= 16, 'what it wrote is handed in');
  assert.equal(r.said().filter((l) => l.prompt).length, 1, 'one prompt: the warning came in while it worked');
  x.mgr.stopAll();
}
{
  // Routes with no mid-run steering (Claude Code, Codex, Devin): the warning waits for the current turn to end and is
  // said then, as the next message. Here the time warning, to a model that stops without finish.
  const x = live({ saved: { turns: 1000, minutes: 10 }, route: 'devin' });
  const r = await x.run('pause', 'Told between turns');
  await until(() => x.mgr.get(r.a.id).turns >= 2, 10_000, 'two turns');
  await x.work(r.a, 5 * MIN + 1000);
  assert.deepEqual(x.logs.filter(([k]) => k === 'agent_budget').map(([, v]) => v.kind), ['warn-time']);
  await sleep(200); // the note has reached the worker
  fs.writeFileSync(path.join(r.a.dir, 'work', 'stop'), '');
  const end = await r.end;
  assert.equal(end.type, 'done', end.agent.reason);
  assert.deepEqual(r.said().filter((l) => l.steer), [], 'nothing could be said mid-run');
  assert.deepEqual(r.said().filter((l) => l.prompt).map((l) => l.prompt).slice(1), [budgetText('warn-time', { left: 5, limit: '10 minutes' })], 'said when its turn ended');
  x.mgr.stopAll();
}
{
  // The same wait, but the model hands in by itself before the note can be said: the note is dropped, not sent as
  // one more prompt to an agent that is done.
  const x = live({ saved: { turns: 1000, minutes: 10 }, route: 'devin' });
  const r = await x.run('wrap', 'Done before the note');
  await until(() => x.mgr.get(r.a.id).turns >= 2, 10_000, 'two turns');
  await x.work(r.a, 5 * MIN + 1000);
  assert.deepEqual(x.logs.filter(([k]) => k === 'agent_budget').map(([, v]) => v.kind), ['warn-time']);
  await sleep(200);
  fs.writeFileSync(path.join(r.a.dir, 'work', 'stop'), '');
  const end = await r.end;
  assert.equal(end.type, 'done', end.agent.reason);
  assert.equal(r.said().filter((l) => l.prompt).length, 1, 'no second prompt');
  x.mgr.stopAll();
}

// ---- 4. A hand-in instead of a kill
{
  // Out of turns: one last turn, with a message to hand in what it has. A model that does is done, with its files.
  // (Before: "failed: Used all its N turns", result none, whatever it had written.)
  const x = live({ saved: { turns: 10, minutes: 10 } });
  const r = await x.run('obey', 'Hands in at the cap');
  const end = await r.end;
  assert.equal(end.type, 'done', end.agent.reason);
  assert.equal(end.agent.result.outcome, 'Handed in 10 parts; the rest is not done.');
  assert.deepEqual(end.agent.result.files.map((f) => f.rel), Array.from({ length: 10 }, (_, i) => `files/part-${i + 1}.md`), 'the files it had already written are the result');
  assert.deepEqual(r.said().filter((l) => l.prompt).map((l) => l.maxTurns), [10, 1], 'the last turn is one turn');
  assert.equal(r.said().filter((l) => l.prompt)[1].prompt, `(Out of turns: this run's 10 turns are used up, and this is your last one. Hand in what you have now: call finish, listing the files you already wrote and saying in outcome what is done and what is not. Call nothing else.)`);
  assert.equal(x.mgr.get(r.a.id).turns, 11);
  assert.deepEqual(x.logs.filter(([k]) => k === 'agent_budget').map(([, v]) => [v.kind, v.turns]), [['warn-turns', 9], ['out-of-turns', 10]], 'the manager heard it was handing in');
  x.mgr.stopAll();
}
{
  // Its finish is refused on that last turn (an outcome over 90 characters): one more turn to put it right.
  const x = live({ saved: { turns: 10, minutes: 10 } });
  const r = await x.run('refused', 'Finish refused once');
  const end = await r.end;
  assert.equal(end.type, 'done', end.agent.reason);
  const prompts = r.said().filter((l) => l.prompt);
  assert.deepEqual(prompts.map((l) => l.maxTurns), [10, 1, 1]);
  assert.match(prompts[2].prompt, /^\(finish was refused: outcome is \d+ characters; keep it under 90 \(one short sentence\)\. Call finish again now, corrected, and nothing else\.\)$/);
  assert.equal(end.agent.result.files.length, 10);
  assert.equal(x.mgr.get(r.a.id).turns, 12);
  x.mgr.stopAll();
}
{
  // Out of time, mid-run (the API route's steering): told to hand in, and a model that does is done inside the grace.
  const x = live({ saved: { turns: 1000, minutes: 10 } });
  const r = await x.run('obey', 'Hands in when time is up');
  await until(() => x.mgr.get(r.a.id).turns >= 2, 10_000, 'two turns');
  await x.work(r.a, 10 * MIN + 1000);
  const end = await r.end;
  assert.equal(end.type, 'done', end.agent.reason);
  assert.match(end.agent.result.outcome, /^Handed in \d+ parts?; the rest is not done\.$/);
  assert.deepEqual(r.said().filter((l) => l.steer).map((l) => l.steer), [budgetText('out-of-time', { limit: '10 minutes', grace: 2 })]);
  assert.equal(r.said().filter((l) => l.prompt).length, 1);
  x.mgr.stopAll();
}
{
  // One that goes on regardless is stopped when the two minutes are over, and says which limit it was.
  const x = live({ saved: { turns: 1000, minutes: 10 } });
  const r = await x.run('ignore', 'Ignores time');
  await until(() => x.mgr.get(r.a.id).turns >= 2, 10_000, 'two turns');
  await x.work(r.a, 10 * MIN + 1000);
  await until(() => r.said().some((l) => l.steer), 5000, 'the hand-in message');
  assert.equal(x.mgr.get(r.a.id).state, 'working', 'told, not stopped');
  await x.work(r.a, MIN);
  assert.equal(x.mgr.get(r.a.id).state, 'working', 'one minute on: still its own');
  await x.work(r.a, MIN + 1000);
  const end = await r.end;
  assert.deepEqual([end.type, end.agent.reason], ['fail', 'Took longer than 10 minutes']);
  // (Item 5: stopped, and what it had written is on record.)
  const left = x.mgr.get(r.a.id).left;
  assert.ok(left.files.length >= 2 && left.files.every((f) => /^files\/part-\d+\.md$/.test(f)), JSON.stringify(left));
  assert.match(left.step, /^Writing part \d+$/);
  x.mgr.stopAll();
}
{
  // One that stops by itself with nothing handed in, after being told its time was up: it failed on its time, and
  // says so (not "Ended without a result"), and what it wrote is on record.
  const x = live({ saved: { turns: 1000, minutes: 10 } });
  const r = await x.run('quit', 'Stops without handing in');
  await until(() => x.mgr.get(r.a.id).turns >= 2, 10_000, 'two turns');
  await x.work(r.a, 10 * MIN + 1000);
  const end = await r.end;
  assert.deepEqual([end.type, end.agent.reason], ['fail', 'Took longer than 10 minutes']);
  assert.ok(x.mgr.get(r.a.id).left.files.length >= 2);
  assert.match(r.said().filter((l) => l.prompt).at(-1).prompt, /^\(You stopped without calling finish/, 'asked once more for a finish, as any run that stops without one');
  x.mgr.stopAll();
}
{
  // Out of time on a route with no mid-run steering and no way to cut a turn short (Codex, Claude Code): the message
  // waits for the turn to end. A turn that ends inside the two minutes gets it as its next message and can still
  // hand in.
  const x = live({ saved: { turns: 1000, minutes: 10 }, route: 'codex' });
  const r = await x.run('pause', 'Told when its turn ends');
  await until(() => x.mgr.get(r.a.id).turns >= 2, 10_000, 'two turns');
  await x.work(r.a, 10 * MIN + 1000);
  await sleep(200); // the message has reached the worker
  fs.writeFileSync(path.join(r.a.dir, 'work', 'stop'), '');
  const end = await r.end;
  assert.equal(end.type, 'done', end.agent.reason);
  assert.deepEqual(r.said().filter((l) => l.steer), []);
  assert.deepEqual(r.said().filter((l) => l.prompt).map((l) => l.prompt).slice(1), [budgetText('out-of-time', { limit: '10 minutes', grace: 2 })]);
  x.mgr.stopAll();
}
{
  // The same route, and the turn does not end in time: nothing reaches the model, and it is stopped after the grace.
  // (The Devin route ended this way too, until its turn could be cancelled: below.)
  const x = live({ saved: { turns: 1000, minutes: 10 }, route: 'codex' });
  const r = await x.run('pause', 'Turn outlasts the grace');
  await until(() => x.mgr.get(r.a.id).turns >= 2, 10_000, 'two turns');
  await x.work(r.a, 10 * MIN + 1000);
  await x.work(r.a, 2 * MIN);
  const end = await r.end;
  assert.deepEqual([end.type, end.agent.reason], ['fail', 'Took longer than 10 minutes']);
  assert.equal(r.said().filter((l) => l.prompt).length, 1, 'the message never reached it');
  x.mgr.stopAll();
}

// ---- 4, on the Devin route: the hand-in reaches a turn that would not end by itself
// A Devin run is one long turn, and Devin takes no message while a turn runs. (Measured 29 Nov to 4 Dec 2026: all 15
// "took longer than 30 minutes" runs were on this route, each stopped mid-turn having heard nothing.) So at the time
// limit the turn is cancelled on its session, the way the chat's Stop does it (the session stays), and the hand-in
// message is the session's next turn. These runs use the real Devin engine (devin.mjs) on a stand-in for the Devin
// CLI (test/fakedevin.mjs): still no real model.
const devinCli = fileURLToPath(new URL('./fakedevin.mjs', import.meta.url));
// engine: a module for the worker to load in place of its own DevinAgent (the real engine with one more tool).
async function devinRun(model, title, { engine = null } = {}) {
  const x = live({ saved: { turns: 1000, minutes: 10 }, model: { provider: 'devin', model, route: 'devin', devin: { bin: process.execPath, args: [devinCli] } } });
  const file = path.join(tmp, `devin-${++seq}.log`), standIn = process.env.JARVIS_FAKE_AGENT;
  if (engine) process.env.JARVIS_FAKE_AGENT = engine; else delete process.env.JARVIS_FAKE_AGENT; // this worker runs the real engine
  process.env.FAKE_DEVIN_LOG = file;
  let r;
  try { r = await x.run('', title); } finally { process.env.JARVIS_FAKE_AGENT = standIn; delete process.env.FAKE_DEVIN_LOG; }
  await until(() => /^Working, step/.test(x.mgr.get(r.a.id).step ?? ''), 20_000, 'Devin to be at work, its file written');
  return { x, a: r.a, end: r.end, said: r.said, devin: () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) };
}
{
  // A turn that outlasts the time limit is cancelled, hears the hand-in message, and ends done with its files.
  // (Before: nothing reached it, and it was stopped two minutes later: "failed: Took longer than 10 minutes".)
  const { x, a, end, devin } = await devinRun('swe-overtime', 'Devin hands in when time is up');
  // Five minutes before: the warning. It does not cut the turn short; it waits for the turn to end, as it did.
  await x.workInTurn(a, 5 * MIN + 1000);
  assert.deepEqual(x.logs.filter(([k]) => k === 'agent_budget').map(([, v]) => v.kind), ['warn-time']);
  await sleep(300); // the warning has reached the worker
  assert.equal(devin().filter((l) => l.cancel).length, 0, 'a warning cancels nothing');
  await x.workInTurn(a, 5 * MIN);
  assert.deepEqual(x.logs.filter(([k]) => k === 'agent_budget').map(([, v]) => v.kind), ['warn-time', 'out-of-time'], 'the manager says its time is up');
  await until(() => devin().some((l) => l.cancel), 10_000, 'the running turn to be cancelled');
  const e = await end;
  assert.equal(e.type, 'done', e.agent.reason);
  assert.equal(e.agent.result.outcome, 'Handed in 1 part; the rest is not done.');
  assert.deepEqual(e.agent.result.files.map((f) => f.rel), ['files/part-1.md'], 'the file it had already written is the result');
  assert.equal(fs.readFileSync(path.join(a.dir, 'files', 'part-1.md'), 'utf8'), 'part 1');
  const log = devin(), prompts = log.filter((l) => l.prompt);
  assert.equal(log.filter((l) => l.cancel).length, 1, 'cancelled once');
  assert.equal(log.filter((l) => l.argv).length, 1, 'one Devin process: the cancel did not end it');
  assert.equal(log.filter((l) => l.sessionNew).length, 1, 'one session: the next turn goes on from there');
  assert.deepEqual(prompts.map((p) => [p.turn, p.pid]), [[1, prompts[0].pid], [2, prompts[0].pid]], 'two turns, on the same Devin');
  assert.equal(prompts[1].prompt, budgetText('out-of-time', { limit: '10 minutes', grace: 2 }), 'the hand-in message is what it hears next, in the manager\'s words (the warning that waited is moot)');
  x.mgr.stopAll();
}
{
  // One that hears it and still hands in nothing: failed on its time limit, and what it wrote is on record. What the
  // user said to it meanwhile is said with the hand-in message, and the warning that waited is not said after it.
  const { x, a, end, devin } = await devinRun('swe-overtime-mute', 'Devin hears it and hands in nothing');
  await x.workInTurn(a, 5 * MIN + 1000);
  await x.mgr.steer(a.id, 'Use metric units.');
  await sleep(300); // the warning and the user's words have reached the worker
  await x.workInTurn(a, 5 * MIN);
  const e = await end;
  assert.deepEqual([e.type, e.agent.reason], ['fail', 'Took longer than 10 minutes']);
  assert.deepEqual(x.mgr.get(a.id).left.files, ['files/part-1.md']);
  const prompts = devin().filter((l) => l.prompt).map((l) => l.prompt);
  assert.equal(devin().filter((l) => l.cancel).length, 1);
  const [theirs, ...handIn] = prompts[1].split('\n');
  assert.match(theirs, /^\(Message from the user while you work: .*Use metric units\./);
  assert.equal(handIn.join('\n'), budgetText('out-of-time', { limit: '10 minutes', grace: 2 }));
  assert.match(prompts[2], /^\(You stopped without calling finish/, 'asked once more for a finish, as any run that stops without one');
  assert.equal(prompts.length, 3);
  x.mgr.stopAll();
}
{
  // One that had already handed in and was still going when its time ran out: its turn is cut short and it is done,
  // with nothing more said to it. (Before: stopped two minutes later as failed, and its result dropped.)
  const { x, a, end, devin } = await devinRun('swe-overtime-done', 'Devin handed in and went on');
  await x.workInTurn(a, 10 * MIN + 1000);
  const e = await end;
  assert.equal(e.type, 'done', e.agent.reason);
  assert.equal(e.agent.result.outcome, 'Made 1 part.');
  // This Devin never ends its turn by itself, so "done" here means the worker cut the turn short. Whether Devin got
  // as far as noting the cancel is not checked: with the result in, the worker ends at once and Devin goes with it
  // (measured: in 3 of 14 such runs Devin was gone before it logged the cancel; all 14 ended done).
  assert.deepEqual(x.logs.filter(([k]) => k === 'agent_budget').map(([, v]) => v.kind), ['out-of-time']);
  assert.equal(x.mgr.get(a.id).workMs, 10 * MIN + 1000, 'it ended at its limit, not at the stop two minutes later');
  assert.equal(devin().filter((l) => l.prompt).length, 1, 'no second prompt to an agent that is done');
  x.mgr.stopAll();
}
{
  // A file write is running when the time is up. The cancel gives every tool call of the turn a stop signal, but
  // only a tool that listens to it stops. write_file, edit_file and run_command (tools.mjs) do not listen, so they run
  // to their end: no file is left half written. Here a write like theirs, slowed down (test/devinslowwrite.mjs: the
  // real engine with that one tool more), is half done when the turn is cancelled. It finishes, the file is whole,
  // the hand-in message is said after it has come back, and the run ends done with that file.
  const engine = fileURLToPath(new URL('./devinslowwrite.mjs', import.meta.url));
  const { SLOW_WRITE } = await import('./devinslowwrite.mjs');
  const { x, a, end, devin, said } = await devinRun('swe-slowwrite', 'A write is running when time is up', { engine });
  await x.passTime(a, 10 * MIN + 1000); // its time is up; the manager has not looked yet
  fs.writeFileSync(path.join(a.dir, 'work', 'go'), ''); // now Devin starts the slow write
  const file = path.join(a.dir, 'files', 'slow.md');
  await until(() => fs.existsSync(file) && fs.readFileSync(file, 'utf8') === SLOW_WRITE.first, 10_000, 'the write to be half done');
  x.mgr.check(); // the manager looks: out of time, with the write under way
  assert.deepEqual(x.logs.filter(([k]) => k === 'agent_budget').map(([, v]) => v.kind), ['out-of-time']);
  const e = await end;
  assert.equal(e.type, 'done', e.agent.reason);
  assert.equal(fs.readFileSync(file, 'utf8'), SLOW_WRITE.first + SLOW_WRITE.second, 'the file is whole');
  assert.deepEqual(said().filter((l) => l.slowWrite), [{ slowWrite: 'start', toldToStop: false }, { slowWrite: 'end', toldToStop: true }], 'told to stop while it wrote, it wrote to the end');
  const log = devin(), at = (is) => log.findIndex(is);
  assert.equal(log.filter((l) => l.cancel).length, 1);
  assert.ok(at((l) => l.cancel) < at((l) => 'wrote' in l), 'the cancel came while the write was running');
  assert.match(JSON.stringify(log.find((l) => 'wrote' in l).wrote), /Wrote files\/slow\.md\./, 'and the write came back to Devin as done, not as an error');
  assert.ok(at((l) => 'wrote' in l) < at((l) => l.prompt && l.turn === 2), 'the hand-in message is said after the write has come back');
  assert.equal(log.filter((l) => l.prompt)[1].prompt, budgetText('out-of-time', { limit: '10 minutes', grace: 2 }));
  assert.deepEqual([e.agent.result.outcome, e.agent.result.files.map((f) => f.rel)], ['Handed in the file.', ['files/slow.md']]);
  x.mgr.stopAll();
}
{
  // A Devin that takes no notice of the cancel. Its turn never ends, so the hand-in is never said: the next prompt
  // waits for the cancelled turn (DevinLink.prompt), with no limit of its own. The run must not hang on that. The
  // manager's own stop ends it when the two minutes are over: failed on its time limit, its file on record, and the
  // Devin process gone with it. (The limit is 10 minutes and the grace 2, so the test moves the manager's clock.)
  const started = Date.now();
  const { x, a, end, devin } = await devinRun('swe-deaf', 'Devin ignores the cancel');
  await x.workInTurn(a, 10 * MIN + 1000);
  await until(() => devin().some((l) => l.cancel), 10_000, 'the cancel to reach Devin');
  const { pid } = devin().find((l) => l.argv);
  await x.workInTurn(a, 2 * MIN - 2000); // one second short of the two minutes
  await sleep(300);
  assert.equal(x.mgr.get(a.id).state, 'working', 'inside the two minutes it is left to itself');
  assert.equal(devin().filter((l) => l.prompt).length, 1, 'the hand-in could not be said: the cancelled turn has not ended');
  assert.doesNotThrow(() => process.kill(pid, 0), 'Devin is still running');
  const over = Date.now();
  await x.workInTurn(a, 2000); // the two minutes are over
  const e = await end;
  assert.deepEqual([e.type, e.agent.reason], ['fail', 'Took longer than 10 minutes']);
  assert.ok(Date.now() - over < 10_000, `it ended ${Date.now() - over} ms after the two minutes were over`);
  assert.deepEqual(x.mgr.get(a.id).left.files, ['files/part-1.md'], 'what it wrote is on record');
  assert.match(x.mgr.get(a.id).left.step, /^Working, step \d+$/);
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 5000, 'the Devin process to end with the run');
  assert.deepEqual([devin().filter((l) => l.cancel).length, devin().filter((l) => l.prompt).length], [1, 1], 'one cancel, and still only its first prompt');
  assert.ok(Date.now() - started < 2 * MIN + 10_000, 'the whole of it took less than the grace and a few seconds');
  x.mgr.stopAll();
}
{
  // The engine on its own. cancelTurn stops the turn in progress the way the chat's Stop does: a tool call it had
  // running that listens to the stop signal is cut off (one that does not runs to its end: above), its stream ends
  // with no error and no turn_end, and the next prompt goes to the same Devin.
  // The run's own signal still ends Devin with the turn, as it did.
  const { DevinAgent } = await import('../devin.mjs');
  const file = process.env.FAKE_DEVIN_LOG = path.join(tmp, `devin-${++seq}.log`);
  const said = () => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const wait = { name: 'wait', description: 'Waits until it is cut off.', parameters: z.object({}), execute: (_, { signal }) => new Promise((resolve) => { signal.addEventListener('abort', () => resolve('cut off'), { once: true }); }) };
  const ctl = new AbortController();
  const agent = new DevinAgent({ model: 'swe-waits', system: 'You are an agent.', tools: [wait], signal: ctl.signal, cwd: tmp, devin: { bin: process.execPath, args: [devinCli] } });
  // Runs one prompt; at its first tool call does `then`. → the types of the events it gave. A turn that does not end
  // fails here, in words, rather than hanging the file.
  const turn = async (text, then) => {
    const seen = [];
    let timer;
    const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`the turn "${text}" did not end in 15 s: ${seen}`)), 15_000); });
    const run = (async () => { for await (const e of agent.prompt(text)) { seen.push(e.type); if (e.type === 'tool_call_start') then?.(); } return seen; })();
    try { return await Promise.race([run, late]); } finally { clearTimeout(timer); }
  };
  assert.equal(agent.cancelTurn(), false, 'no turn running: nothing to cancel');
  let cancelled = null;
  let seen = await turn('Wait.', () => { cancelled = agent.cancelTurn(); });
  assert.equal(cancelled, true);
  assert.ok(seen.includes('tool_call_start') && !seen.includes('error') && !seen.includes('turn_end'), `a cancelled turn just ends: ${seen}`);
  await until(() => said().some((l) => 'waited' in l), 5000, 'the tool call to come back');
  assert.match(JSON.stringify(said().find((l) => 'waited' in l)), /cut off/, 'the tool call it had running listens to the stop signal, and was cut off');
  assert.equal(agent.cancelTurn(), false, 'the turn is over');
  seen = await turn('Go on.');
  assert.ok(seen.includes('turn_end') && !seen.includes('error'), `the next turn runs: ${seen}`);
  assert.equal(said().filter((l) => l.cancel).length, 1);
  assert.equal(said().filter((l) => l.argv).length, 1, 'on the same Devin');
  assert.deepEqual(said().filter((l) => l.prompt).map((l) => l.turn), [1, 2], 'and the same session');
  const { pid } = said().find((l) => l.argv);
  assert.doesNotThrow(() => process.kill(pid, 0), 'Devin is still there');
  seen = await turn('Wait.', () => ctl.abort());
  assert.ok(!seen.includes('error') && !seen.includes('turn_end'));
  await until(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 5000, 'Devin to end with a run that was stopped');
  agent.close();
  delete process.env.FAKE_DEVIN_LOG;
}

await sleep(300); // the last records are written
try { fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }); } catch {}
console.log('agentlimits tests: passed');
