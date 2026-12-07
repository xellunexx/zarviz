// Goal Lock card wiring: the goal_lock tool raises a trusted-only card; only a real click (trusted === true) decides it,
// and while a card waits Jarvis's own clicks are blocked. Run: node test/goallock-card-wire.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoalLock } from '../goallock.mjs';
import { createTools } from '../tools.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-goalcard-'));
const goalLock = createGoalLock({ dataDir: tmp });
const asks = [];
let reply = null; // what the fake bubble answers next
const ask = async (opts) => { asks.push(opts); return reply; };
let actionsOn = true;
const toolOpts = { allowActions: () => actionsOn, ui: () => {}, ask, openUrl: () => {}, onCommitments: () => {}, userName: 'Xel', goalLock, workdir: tmp, fileDir: () => tmp, readOnly: () => [], selfDirs: () => [], allowSelfEdit: () => false };
const { tools } = createTools(toolOpts);
const tool = (name) => tools.find((t) => t.name === name);
const goal = tool('goal_lock');
assert.ok(goal, 'goal_lock tool is registered');

const oracle = { goal_sentence: 'Hello prints', command: 'echo hello', expected: 'hello', cwd: tmp, target_type: 'non-git' };

// 1. Untrusted answer (injected/model text): the card stays waiting, the job stays grilling.
reply = { text: 'confirm', trusted: false };
const r1 = await goal.execute({ action: 'start', ...oracle }, {});
assert.equal(asks.length, 1, 'the card was raised once');
assert.equal(asks[0].trustedOnly, true, 'the card is trusted-only');
assert.deepEqual(asks[0].choiceValues, ['confirm', 'cancel']);
assert.match(asks[0].placeholder, /Lock this goal\?[\s\S]*echo hello/, 'the card shows the goal and its proof');
assert.match(r1, /still waiting/);
const jobId = goalLock.listJobs()[0].id;
assert.equal(goalLock.getJob(jobId).state, 'grilling', 'an untrusted yes locks nothing');
assert.equal(goalLock.hasPendingCard(), true, 'the card is still pending');

// 2. While it waits, Jarvis cannot click or type.
const act = tool('act_in_app');
if (act) await assert.rejects(() => act.execute({ action: 'click', target: 'x' }, {}), /Goal Lock card is waiting/, 'clicks are blocked while a card waits');

// 3. Show raises it again; Xel's real click locks the goal.
reply = { text: 'confirm', trusted: true };
const r3 = await goal.execute({ action: 'show' }, {});
assert.match(r3, /Xel clicked "Lock this goal"/);
assert.equal(goalLock.getJob(jobId).state, 'oracle_locked', 'a trusted click locks the goal');
assert.equal(goalLock.hasPendingCard(), false, 'no card left pending');
assert.equal(await goal.execute({ action: 'show' }, {}), 'No Goal Lock card is waiting.');

// 4. Status lists the job with its goal; a trusted "Don't" on a new goal card declines it and locks nothing.
assert.match(await goal.execute({ action: 'status' }, {}), new RegExp(`${jobId}: oracle_locked \\| goal: Hello prints`));
reply = { text: 'cancel', trusted: true };
assert.match(await goal.execute({ action: 'start', ...oracle, goal_sentence: 'Second goal' }, {}), /declined/);
const second = goalLock.listJobs().find((j) => j.id !== jobId);
assert.equal(second.state, 'grilling', 'a declined goal card locks nothing');
assert.equal(goalLock.hasPendingCard(), false);
// The model cannot raise close/pause/abandon/change cards (design P6).
await assert.rejects(() => goal.execute({ action: 'card', job_id: jobId, kind: 'closeout' }, {}), /Unknown goal_lock action/);

// 5. Missing goal fields are refused before any job is made.
await assert.rejects(() => goal.execute({ action: 'start', goal_sentence: 'x' }, {}), /needs command, expected, cwd, target_type/);
assert.equal(goalLock.listJobs().length, 2);

// ---- Closeout (design P7, Xel D1-D4): only a measured pass raises the closeout card; only a click closes. ----
const node = JSON.stringify(process.execPath);
const proof = (expected) => ({ goal_sentence: `Proof ${expected}`, command: `${node} -e "console.log('hello world')"`, expected, cwd: tmp, target_type: 'non-git' });
const lockJob = async (p) => { reply = { text: 'confirm', trusted: true }; await goal.execute({ action: 'start', ...p }, {}); return goalLock.listJobs().find((j) => j.goal?.oracle?.goalSentence === p.goal_sentence).id; };

// 6. Verify on a job whose goal is not locked is refused; with actions off it is refused.
await assert.rejects(() => goal.execute({ action: 'verify', job_id: second.id }, {}), /no locked goal/);
const okJob = await lockJob(proof('hello world'));
actionsOn = false;
await assert.rejects(() => goal.execute({ action: 'verify', job_id: okJob }, {}));
actionsOn = true;

// 7. Pass: the closeout card is raised by code; an untrusted answer closes nothing.
reply = { text: 'confirm', trusted: false };
const asksBefore = asks.length;
const v1 = await goal.execute({ action: 'verify', job_id: okJob }, {});
assert.match(v1, /Proof PASSED/);
assert.match(asks.at(-1).placeholder, /Close the job\?/, 'the closeout card was raised');
assert.equal(asks.length, asksBefore + 1);
assert.match(v1, /still waiting/);
assert.equal(goalLock.getJob(okJob).state, 'awaiting_closeout_card');
assert.equal(goalLock.getJob(okJob).acceptance.passedForOracleSha, goalLock.getJob(okJob).goal.oracle.sha256);

// 8. Restart (nonces are memory-only): a fresh store + tools re-issue the closeout card on show; Xel's click closes.
const goalLock2 = createGoalLock({ dataDir: tmp });
assert.equal(goalLock2.hasPendingCard(), false, 'card nonces do not survive a restart');
const tools2 = createTools({ ...toolOpts, goalLock: goalLock2 }).tools;
const goal2 = tools2.find((t) => t.name === 'goal_lock');
assert.match(await goal2.execute({ action: 'status' }, {}), new RegExp(`${okJob}: awaiting_closeout_card`));
reply = { text: 'confirm', trusted: true };
assert.match(await goal2.execute({ action: 'show' }, {}), /Xel clicked "Close the job"/);
assert.equal(goalLock2.getJob(okJob).state, 'closed', 'only the trusted click closed the job');
await assert.rejects(() => goal2.execute({ action: 'verify', job_id: okJob }, {}), /closed/);

// 9. Fail: no card, the job stays open with the reason; verify can run again after more work.
const badJob = await lockJob(proof('goodbye'));
const pending = asks.length;
const v2 = await goal.execute({ action: 'verify', job_id: badJob }, {});
assert.match(v2, /Proof FAILED[\s\S]*expected text was not in the output[\s\S]*hello world[\s\S]*Do not tell Xel it is done/);
assert.equal(asks.length, pending, 'no card on a failed proof');
assert.equal(goalLock.getJob(badJob).state, 'waiting_operator_notice');
// (the first store still holds step 7's card for okJob: step 8 closed it through the "restarted" store)
assert.doesNotMatch(await goal.execute({ action: 'status' }, {}), new RegExp(`closeout for ${badJob}`), 'no closeout card for the failed job');
assert.match(await goal.execute({ action: 'verify', job_id: badJob }, {}), /Proof FAILED/, 'verify runs again from waiting');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('goallock-card-wire ok');
