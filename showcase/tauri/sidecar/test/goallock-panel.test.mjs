// Locked projects tab: rows built from real Goal Lock jobs (goal, proof, last proof, waiting card, no nonces), the
// panel tab and its Show card action, and live redraw wiring in the sidecar. Run: node test/goallock-panel.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoalLock } from '../goallock.mjs';
import { goalJobRows } from '../goallock-view.mjs';
import { createTools } from '../tools.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-goalpanel-'));
const goalLock = createGoalLock({ dataDir: tmp });
let reply = null, changes = 0;
const { tools, goalCards } = createTools({ allowActions: () => true, ui: () => {}, ask: async () => reply, openUrl: () => {}, onCommitments: () => {}, userName: 'Xel', goalLock, onGoalChange: () => { changes++; }, workdir: tmp, fileDir: () => tmp, readOnly: () => [], selfDirs: () => [], allowSelfEdit: () => false });
const goal = tools.find((t) => t.name === 'goal_lock');
const node = JSON.stringify(process.execPath);
const oracle = (name, expected) => ({ goal_sentence: name, command: `${node} -e "console.log('hello world')"`, expected, cwd: tmp, target_type: 'non-git' });
const fmt = (ms) => `t${ms > 0 ? 'X' : '0'}`;

// A job waiting for its goal card (untrusted answer leaves it waiting).
reply = { text: 'confirm', trusted: false };
await goal.execute({ action: 'start', ...oracle('Waiting job', 'hello') }, {});
assert.ok(changes >= 2, 'raising a card tells the sidecar to redraw (on screen, then off)');
let rows = goalJobRows(goalLock.listJobs(), { waiting: goalCards(), fmtWhen: fmt });
assert.equal(rows.length, 1);
assert.equal(rows[0].label, 'Waiting for you to lock the goal');
assert.equal(rows[0].card, 'goal_lock'); assert.equal(rows[0].cardLabel, 'Lock this goal'); assert.equal(rows[0].canShow, true);
assert.equal(rows[0].goal, null, 'the goal is not locked yet');
assert.ok(!JSON.stringify(goalCards()).includes('nonce'), 'the panel never sees a card nonce');

// Lock it (trusted click), verify: 'hello' is in 'hello world', so it passes and the closeout card the code raises
// gets Xel's trusted confirm -> closed. Then a second job whose proof fails.
reply = { text: 'confirm', trusted: true };
await goal.execute({ action: 'show' }, {});
const failJob = goalLock.listJobs()[0].id;
assert.match(await goal.execute({ action: 'verify', job_id: failJob }, {}), /Proof PASSED[\s\S]*Xel clicked "Close the job"/);
await goal.execute({ action: 'start', ...oracle('Failing job', 'goodbye') }, {});
const badJob = goalLock.listJobs().find((j) => j.goal?.oracle?.goalSentence === 'Failing job').id;
await goal.execute({ action: 'verify', job_id: badJob }, {});
rows = goalJobRows(goalLock.listJobs(), { waiting: goalCards(), fmtWhen: fmt });
const bad = rows.find((r) => r.id === badJob);
assert.equal(bad.label, 'Proof failed · work continues');
assert.equal(bad.failed, true); assert.equal(bad.accept.passed, false); assert.equal(bad.accept.exitCode, 0);
assert.match(bad.command, /hello world/); assert.equal(bad.expected, 'goodbye');
assert.equal(bad.canShow, false, 'no card to show for a failed proof');

const passed = rows.find((r) => r.id === failJob);
assert.equal(passed.state, 'closed', 'the trusted confirm on the closeout card closed it');
assert.equal(passed.label, 'Closed'); assert.equal(passed.terminal, true); assert.equal(passed.accept.passed, true);
assert.equal(rows.at(-1).id, failJob, 'closed jobs sort after open ones');

// Panel: the tab, its render function and the Show card action; the sidecar sends rows and redraws live.
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const panelJs = read('../../../panel/panel.js'), side = read('../sidekick.mjs');
assert.match(panelJs, /\['goals', `Locked projects/, 'a Locked projects tab next to Commitments');
assert.match(panelJs, /function goalList\(\)/);
assert.match(panelJs, /act\('goal_show'\)/);
assert.match(side, /goalJobs: goalLock \? goalJobRows\(goalLock\.listJobs\(\), \{ waiting: goalCardsWaiting\(\), fmtWhen, isProofRunning: goalProofRunning \}\) : null/);
assert.match(side, /id === 'goal_show'/);
assert.match(side, /MUTATORS = new Set\(\['createJob', 'transition', 'issueCard', 'resolveCard', 'recordEvent'\]\)/, 'every journal write redraws the panel');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('goallock-panel ok');
