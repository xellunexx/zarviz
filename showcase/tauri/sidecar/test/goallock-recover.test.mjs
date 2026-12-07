// Goal Lock jobs never hang without a way out, and Jarvis never has to guess what a job waits for:
// - the proposed goal is kept in the job's journal, so a goal card lost when Jarvis restarts comes back on "show";
// - a goal card Xel declined is not raised again, and status says so;
// - status says, per job, in words, whether a card waits and what moves the job next (the same words as the panel);
// - Xel can abandon any open job from the Locked projects tab: the panel raises the trusted Abandon card, only Xel's
//   own click on it decides, and the model still has no way to raise it (its "show" leaves the Abandon card alone);
// - a card whose job ended while it waited is never raised; the panel sees every card of a job;
// - a proof cut off by a restart is not reported as running, and verify runs it again;
// - a proposal read back from a journal is kept only if it could be locked; an oversized goal is refused by name.
// Run: node test/goallock-recover.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGoalLock, ORACLE_MAX_BYTES } from '../goallock.mjs';
import { goalJobRows } from '../goallock-view.mjs';
import { createTools } from '../tools.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-goalrecover-'));
const asks = [];
let reply = null;
let onAsk = null; // runs while a card is on screen, before the answer comes back
const boot = () => {
  const goalLock = createGoalLock({ dataDir: tmp });
  const made = createTools({ allowActions: () => true, ui: () => {}, ask: async (o) => { asks.push(o); if (onAsk) await onAsk(o); return reply; }, openUrl: () => {}, onCommitments: () => {}, userName: 'Xel', goalLock, workdir: tmp, fileDir: () => tmp, readOnly: () => [], selfDirs: () => [], allowSelfEdit: () => false });
  return { goalLock, ...made, goal: made.tools.find((t) => t.name === 'goal_lock') };
};
const node = JSON.stringify(process.execPath);
const oracle = (name, expected = 'hello') => ({ goal_sentence: name, command: `${node} -e "console.log('hello world')"`, expected, cwd: tmp, target_type: 'non-git' });
const lineOf = (status, id) => status.split('\n').find((l) => l.startsWith(`${id}:`)) ?? '';

// ---- 1. A goal card lost on restart comes back. ----
let J = boot();
reply = { text: 'confirm', trusted: false }; // not Xel's click: the card stays waiting
await J.goal.execute({ action: 'start', ...oracle('Survives a restart') }, {});
const lostId = J.goalLock.listJobs()[0].id;
const created = JSON.parse(fs.readFileSync(path.join(tmp, 'goallock', 'jobs', `${lostId}.events.jsonl`), 'utf8').split('\n')[0]);
assert.equal(created.data.proposedOracle?.goalSentence, 'Survives a restart', 'the proposed goal is in the journal');
assert.equal('nonce' in created.data, false, 'never a card nonce in the journal');

J = boot(); // Jarvis restarted: card nonces are memory-only, the journal is not
let status = await J.goal.execute({ action: 'status' }, {});
assert.match(lineOf(status, lostId), /goal card was lost when Jarvis restarted[\s\S]*show raises it again/, 'status says the card can come back');
let rows = goalJobRows(J.goalLock.listJobs(), { waiting: J.goalCards() });
assert.equal(rows[0].canShow, true, 'the panel offers Show card for it');
reply = { text: 'confirm', trusted: true };
const n = asks.length;
assert.match(await J.goal.execute({ action: 'show' }, {}), /Xel clicked "Lock this goal"/, 'show raises the goal card again and Xel locks it');
assert.equal(asks.length, n + 1);
assert.match(asks.at(-1).placeholder, /Lock this goal\?[\s\S]*Survives a restart/, 'the raised card shows the kept goal');
assert.equal(J.goalLock.getJob(lostId).state, 'oracle_locked');
assert.equal(J.goalLock.getJob(lostId).goal.oracle.goalSentence, 'Survives a restart');
console.log('goallock-recover: a lost goal card comes back after a restart');

// ---- 2. A declined goal card is not raised again; status and panel say what's left. ----
reply = { text: 'cancel', trusted: true };
await J.goal.execute({ action: 'start', ...oracle('Declined goal') }, {});
const declinedId = J.goalLock.listJobs().find((j) => j.id !== lostId).id;
J = boot();
reply = { text: 'confirm', trusted: true };
const before = asks.length;
assert.equal(await J.goal.execute({ action: 'show' }, {}), 'No Goal Lock card is waiting.', 'a declined goal card is never raised again');
assert.equal(asks.length, before);
status = await J.goal.execute({ action: 'status' }, {});
assert.match(lineOf(status, declinedId), /declined its goal card[\s\S]*no card exists[\s\S]*Abandon/, 'status says it was declined and how it ends');
rows = goalJobRows(J.goalLock.listJobs(), { waiting: J.goalCards() });
const dRow = rows.find((r) => r.id === declinedId);
assert.equal(dRow.canShow, false); assert.equal(dRow.canAbandon, true);
assert.match(dRow.label, /declined/i, 'the panel does not say it waits for Xel to lock it');
console.log('goallock-recover: a declined goal card stays declined');

// ---- 3. A job made before goals were kept (no proposal in its journal), as on 2026-12-07 06:33. ----
const oldId = 'PJ-20261207-0633-old-job';
const ev = (seq, type, data, actor = 'jarvis') => JSON.stringify({ v: 1, seq, at: 1796617991960 + seq, jobId: oldId, type, actor, data });
fs.writeFileSync(path.join(tmp, 'goallock', 'jobs', `${oldId}.events.jsonl`), `${ev(1, 'job.created', { slug: 'old-job', projectRoot: tmp, repoBranch: '', baseSha: '', skillsRequired: [], unattended: true })}\n`);
J = boot();
status = await J.goal.execute({ action: 'status' }, {});
assert.match(lineOf(status, oldId), /no goal card exists[\s\S]*Abandon/, 'an old job without a kept goal says no card exists and how it ends');
assert.equal(await J.goal.execute({ action: 'show' }, {}), 'No Goal Lock card is waiting.');
console.log('goallock-recover: an old job without a kept goal is told plainly');

// ---- 3b. A state.json cache written by older code (no derivation mark) is replayed from the journal, so a goal card
// declined before this change is known as declined (as job PJ-20261207-0633 was).
const oldDeclined = 'PJ-20261207-0633-old-declined';
const ev2 = (seq, type, data, actor = 'jarvis') => JSON.stringify({ v: 1, seq, at: 1796617991960 + seq, jobId: oldDeclined, type, actor, data });
const journal = `${ev2(1, 'job.created', { slug: 'old-declined', projectRoot: tmp, repoBranch: '', baseSha: '', skillsRequired: [], unattended: true })}\n${ev2(2, 'card.declined', { cardId: 'card_0', kind: 'goal_lock' }, 'operator')}\n`;
fs.writeFileSync(path.join(tmp, 'goallock', 'jobs', `${oldDeclined}.events.jsonl`), journal);
const { createHash } = await import('node:crypto');
const staleState = { id: oldDeclined, slug: 'old-declined', createdAt: 1, updatedAt: 2, lastSeq: 2, state: 'grilling', goal: { sentence: null, oracle: null, lockedAt: null, lockedCardId: null, history: [] }, acceptance: {}, closeout: {} };
fs.writeFileSync(path.join(tmp, 'goallock', 'jobs', `${oldDeclined}.state.json`), JSON.stringify({ v: 1, jobId: oldDeclined, journalBytes: Buffer.byteLength(journal), journalSha256: createHash('sha256').update(journal).digest('hex'), state: staleState }));
J = boot();
assert.equal(J.goalLock.getJob(oldDeclined).goal.proposalDeclined, true, 'an old cache is replayed: the decline is known');
assert.match(lineOf(await J.goal.execute({ action: 'status' }, {}), oldDeclined), /declined its goal card/);
console.log('goallock-recover: an old state cache is replayed from the journal');

// ---- 4. A failed proof: no card is expected, and status says so (not "waiting for Xel"). ----
reply = { text: 'confirm', trusted: true };
await J.goal.execute({ action: 'start', ...oracle('Failing proof', 'goodbye') }, {});
const failId = J.goalLock.listJobs().find((j) => j.goal?.oracle?.goalSentence === 'Failing proof').id;
assert.match(await J.goal.execute({ action: 'verify', job_id: failId }, {}), /Proof FAILED/);
status = await J.goal.execute({ action: 'status' }, {});
assert.match(lineOf(status, failId), /^PJ-\S+: waiting_operator_notice \| goal: Failing proof/, 'the old status fields stay first');
assert.match(lineOf(status, failId), /proof failed \(exit 0\)[\s\S]*no card is expected[\s\S]*verify again/, 'a failed proof says no card is expected');
assert.match(lineOf(status, lostId), /goal locked[\s\S]*no card is expected/, 'a locked goal says no card is expected');
assert.match(status, /lane check[\s\S]*not measured/i, 'with no lane check recorded, lane health is reported as not measured');
console.log('goallock-recover: status says what each job waits for');

// ---- 5. Abandon from the Locked projects tab: raised by the panel, decided only by Xel's own click. ----
assert.equal(typeof J.raisePanelCard, 'function', 'tools give the sidecar a panel-only card raiser');
await assert.rejects(() => J.raisePanelCard(failId, 'closeout'), /Abandon/, 'the panel raises only the Abandon card');
reply = { text: 'confirm', trusted: false };
assert.match(await J.raisePanelCard(declinedId, 'abandon'), /not answered/, 'an untrusted answer decides nothing');
assert.equal(J.goalLock.getJob(declinedId).state, 'grilling');
assert.match(asks.at(-1).placeholder, /Abandon the job\?/); assert.equal(asks.at(-1).trustedOnly, true);
reply = { text: 'confirm', trusted: true };
const asksBeforeShow = asks.length;
assert.match(await J.goal.execute({ action: 'show' }, {}), /Only an Abandon card is waiting; Xel raises it from the Locked projects tab/, "the model's show never raises the Abandon card (design P6)");
assert.equal(asks.length, asksBeforeShow, 'nothing was put on screen by show');
assert.match(lineOf(await J.goal.execute({ action: 'status' }, {}), declinedId), /"Abandon the job" card is waiting for Xel; it is raised only from the Locked projects tab/, 'status says where the Abandon card comes from');
rows = goalJobRows(J.goalLock.listJobs(), { waiting: J.goalCards() });
assert.equal(rows.find((r) => r.id === declinedId).canShow, false, 'no Show card when the only card waiting is Abandon');
assert.match(await J.raisePanelCard(declinedId, 'abandon'), /Xel clicked "Abandon the job"/, 'the waiting Abandon card is raised again from the panel and Xel decides it');
assert.equal(J.goalLock.getJob(declinedId).state, 'abandoned');
assert.match(await J.raisePanelCard(oldId, 'abandon'), /Xel clicked "Abandon the job"/);
assert.equal(J.goalLock.getJob(oldId).state, 'abandoned', 'an old stuck job can be abandoned too');
await assert.rejects(() => J.raisePanelCard(oldId, 'abandon'), /terminal/, 'a finished job cannot be abandoned again');
rows = goalJobRows(J.goalLock.listJobs(), { waiting: J.goalCards() });
assert.equal(rows.find((r) => r.id === oldId).canAbandon, false, 'no Abandon on a finished job');
// A job whose goal card still waits, abandoned: no card of it is left pending (it would keep Jarvis's clicks blocked).
reply = { text: 'confirm', trusted: false };
await J.goal.execute({ action: 'start', ...oracle('Abandoned while its card waits') }, {});
const busyId = J.goalLock.listJobs().find((j) => j.goal?.proposed?.goalSentence === 'Abandoned while its card waits').id;
assert.equal(J.goalLock.hasPendingCard(), true);
reply = { text: 'confirm', trusted: true };
assert.match(await J.raisePanelCard(busyId, 'abandon'), /Xel clicked "Abandon the job"/);
assert.equal(J.goalLock.getJob(busyId).state, 'abandoned');
assert.equal(J.goalLock.hasPendingCard(), false, 'its goal card went with it');
assert.equal(J.goalCards().some((c) => c.jobId === busyId), false, 'and is gone from the waiting list');
await assert.rejects(() => J.goal.execute({ action: 'abandon', job_id: failId }, {}), /Unknown goal_lock action/, 'the model still cannot abandon (design P6)');
for (const f of fs.readdirSync(path.join(tmp, 'goallock', 'jobs'))) assert.equal(/"nonce"/.test(fs.readFileSync(path.join(tmp, 'goallock', 'jobs', f), 'utf8')), false, `no nonce in ${f}`);
console.log('goallock-recover: Abandon from the panel, decided by Xel only');

// ---- 7. Review fixes. ----
// (a) show raises a list it read once: a card whose job ended while an earlier card was on screen is never raised.
reply = { text: 'confirm', trusted: false };
await J.goal.execute({ action: 'start', ...oracle('Card A') }, {});
await J.goal.execute({ action: 'start', ...oracle('Card B') }, {});
const idOf = (s) => J.goalLock.listJobs().find((j) => j.goal?.proposed?.goalSentence === s).id;
const idA = idOf('Card A'), idB = idOf('Card B');
reply = { text: 'confirm', trusted: true };
const asksBeforeA = asks.length;
onAsk = async (o) => { if (/Card A/.test(o.placeholder)) { onAsk = null; assert.match(await J.raisePanelCard(idB, 'abandon'), /Xel clicked "Abandon the job"/); } };
const shown = await J.goal.execute({ action: 'show' }, {});
onAsk = null;
assert.equal(J.goalLock.getJob(idA).state, 'oracle_locked', 'card A was answered');
assert.equal(J.goalLock.getJob(idB).state, 'abandoned', 'job B was abandoned from the panel meanwhile');
assert.match(shown, /no longer waiting/, 'show says the card of the ended job is gone');
assert.equal(asks.slice(asksBeforeA).filter((o) => /Card B/.test(o.placeholder) && /Lock this goal/.test(o.placeholder)).length, 0, "job B's goal card was never put on screen");
assert.equal(J.goalLock.hasPendingCard(), false, 'no card is left pending');
console.log('goallock-recover: a card of a job that ended meanwhile is never raised');

// (b) Panel and status see every card of a job: while one is on screen there is no Show or Abandon for that job.
reply = { text: 'confirm', trusted: false };
await J.goal.execute({ action: 'start', ...oracle('Card C') }, {});
const idC = idOf('Card C');
const both = [{ cardId: 'x1', jobId: idC, kind: 'goal_lock', onScreen: false }, { cardId: 'x2', jobId: idC, kind: 'abandon', onScreen: true }];
const rowC = goalJobRows(J.goalLock.listJobs(), { waiting: both }).find((r) => r.id === idC);
assert.deepEqual(rowC.cards, ['goal_lock', 'abandon'], 'the row lists every card of the job');
assert.equal(rowC.onScreen, true, 'a card of the job is on screen');
assert.equal(rowC.canShow, false, 'no Show card while one is on screen');
assert.equal(rowC.canAbandon, false, 'no Abandon while one is on screen');
assert.match(rowC.next, /Abandon the job" card is waiting for you \(on screen now\)/, 'the next step names the card on screen');
console.log('goallock-recover: one card at a time per job in the panel');

// (c) A proof cut off by a restart is not reported as running, and verify runs it again.
reply = { text: 'confirm', trusted: true };
await J.goal.execute({ action: 'start', ...oracle('Cut off proof') }, {});
const idD = J.goalLock.listJobs().find((j) => j.goal?.oracle?.goalSentence === 'Cut off proof').id;
J.goalLock.transition(idD, 'waiting_operator_notice', { type: 'accept.requested', data: { origin: 'attended' } });
J.goalLock.transition(idD, 'accept_running', { type: 'accept.started' });
J = boot(); // Jarvis stopped while the proof ran
status = await J.goal.execute({ action: 'status' }, {});
assert.doesNotMatch(lineOf(status, idD), /running now/, 'a cut-off proof is not "running now"');
assert.match(lineOf(status, idD), /Proof cut off by a restart; the proof was cut off \(Jarvis restarted while it ran\)[\s\S]*verify runs it again/);
assert.equal(goalJobRows(J.goalLock.listJobs(), { waiting: [] }).find((r) => r.id === idD).label, 'Running the proof', 'without the live check the panel keeps the old label');
reply = { text: 'cancel', trusted: true };
assert.match(await J.goal.execute({ action: 'verify', job_id: idD }, {}), /Proof PASSED/, 'verify runs the cut-off proof again');
const evD = fs.readFileSync(path.join(tmp, 'goallock', 'jobs', `${idD}.events.jsonl`), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
assert.ok(evD.some((e) => e.type === 'accept.failed' && /cut off/.test(e.data.error ?? '')), 'the cut-off run is journaled as failed');
console.log('goallock-recover: a proof cut off by a restart is run again');

// (d) A proposal read back from a journal is kept only if it could be locked; a goal too big to journal is refused.
reply = { text: 'confirm', trusted: false };
await J.goal.execute({ action: 'start', ...oracle('Card E') }, {});
const idE = idOf('Card E');
const jPath = path.join(tmp, 'goallock', 'jobs', `${idE}.events.jsonl`);
const lines = fs.readFileSync(jPath, 'utf8').split('\n');
const first = JSON.parse(lines[0]); first.data.proposedOracle.targetType = 'somewhere'; lines[0] = JSON.stringify(first);
fs.writeFileSync(jPath, lines.join('\n'));
J = boot();
assert.equal(J.goalLock.getJob(idE).goal.proposed, null, 'a proposal that could not be locked is not kept');
assert.match(lineOf(await J.goal.execute({ action: 'status' }, {}), idE), /No goal card/, 'and status does not offer to raise it');
await assert.rejects(() => J.goal.execute({ action: 'start', ...oracle('x'.repeat(ORACLE_MAX_BYTES)) }, {}), /too long \(\d+ bytes; at most 7000\)/, 'a goal too big for its journal events is refused by name');
console.log('goallock-recover: journaled proposals are re-checked; oversized goals are refused');

// ---- 8. Check round: one card of a job on screen at a time; show and the panel agree; the cache is re-checked. ----
// (a) While the panel's Abandon card is up, the model's show puts no second card of that job on screen.
reply = { text: 'confirm', trusted: false };
await J.goal.execute({ action: 'start', ...oracle('Card F') }, {});
const idF = idOf('Card F');
reply = { text: 'confirm', trusted: true };
let asksBefore = asks.length;
let inner = null;
onAsk = async (o) => { if (/Abandon the job\?/.test(o.placeholder)) { onAsk = null; inner = await J.goal.execute({ action: 'show' }, {}); } };
assert.match(await J.raisePanelCard(idF, 'abandon'), /Xel clicked "Abandon the job"/);
onAsk = null;
assert.match(inner, /already on screen/, "show says a card of that job is already on screen");
assert.equal(asks.slice(asksBefore).filter((o) => /Card F/.test(o.placeholder) && /Lock this goal/.test(o.placeholder)).length, 0, 'no second card of the job went on screen');
assert.equal(J.goalLock.getJob(idF).state, 'abandoned');
assert.equal(J.goalLock.hasPendingCard(), false);
// ...and the other way round: while the model's goal card is up, the panel's Abandon waits its turn.
reply = { text: 'confirm', trusted: false };
await J.goal.execute({ action: 'start', ...oracle('Card G') }, {});
const idG = idOf('Card G');
reply = { text: 'cancel', trusted: true };
asksBefore = asks.length;
onAsk = async (o) => { if (/Card G/.test(o.placeholder)) { onAsk = null; inner = await J.raisePanelCard(idG, 'abandon'); } };
assert.match(await J.goal.execute({ action: 'show' }, {}), /Xel declined the Lock this goal card/);
onAsk = null;
assert.match(inner, /already on screen/, 'the panel says a card of that job is already on screen');
assert.equal(asks.slice(asksBefore).filter((o) => /Abandon the job\?/.test(o.placeholder)).length, 0, 'the Abandon card did not stack on it');
// (b) A card answered after its job ended elsewhere tells so, instead of throwing.
reply = { text: 'confirm', trusted: false };
await J.goal.execute({ action: 'start', ...oracle('Card H') }, {});
const idH = idOf('Card H');
reply = { text: 'confirm', trusted: true };
onAsk = async () => { onAsk = null; const c = J.goalLock.issueCard(idH, 'abandon'); J.goalLock.resolveCard({ cardId: c.cardId, nonce: c.nonce, choice: 'confirm', trusted: true }); };
const late = await J.goal.execute({ action: 'show' }, {});
onAsk = null;
assert.match(late, /has ended|no longer waiting/, 'a card whose job ended while it was up says so');
assert.equal(J.goalLock.getJob(idH).state, 'abandoned');
console.log('goallock-recover: one card of a job on screen at a time');

// (c) After a restart, a waiting Abandon card does not stop show from bringing back the lost closeout card.
reply = { text: 'confirm', trusted: true };
await J.goal.execute({ action: 'start', ...oracle('Card I') }, {});
const idI = J.goalLock.listJobs().find((j) => j.goal?.oracle?.goalSentence === 'Card I').id;
reply = { text: 'cancel', trusted: true };
assert.match(await J.goal.execute({ action: 'verify', job_id: idI }, {}), /Proof PASSED/);
J = boot(); // the closeout card is lost
reply = { text: 'confirm', trusted: false };
assert.match(await J.raisePanelCard(idI, 'abandon'), /not answered[\s\S]*Locked projects tab/, 'an unanswered Abandon card points to the Locked projects tab, not to show');
rows = goalJobRows(J.goalLock.listJobs(), { waiting: J.goalCards() });
assert.equal(rows.find((r) => r.id === idI).canShow, true, 'the panel offers Show card');
reply = { text: 'cancel', trusted: true };
asksBefore = asks.length;
assert.match(await J.goal.execute({ action: 'show' }, {}), /declined the Close the job card/, 'and show really raises the closeout card');
assert.equal(asks.slice(asksBefore).filter((o) => /Close the job\?/.test(o.placeholder)).length, 1);
console.log('goallock-recover: show and the panel agree on what Show card raises');

// (d) A state cache is re-checked: a proposal that could not be locked is dropped there too.
reply = { text: 'confirm', trusted: false };
await J.goal.execute({ action: 'start', ...oracle('Card K') }, {});
const idK = idOf('Card K');
const sPath = path.join(tmp, 'goallock', 'jobs', `${idK}.state.json`);
const cache = JSON.parse(fs.readFileSync(sPath, 'utf8'));
cache.state.goal.proposed.targetType = 'bogus';
fs.writeFileSync(sPath, JSON.stringify(cache));
J = boot();
assert.equal(J.goalLock.getJob(idK).goal.proposed, null, 'a cached proposal that could not be locked is dropped');
assert.match(await J.goal.execute({ action: 'show' }, {}), /^(?![\s\S]*Card K)/, 'show raises no card for it');
console.log('goallock-recover: a state cache proposal is re-checked');

// ---- 6. Wiring: the panel shows the next step and an Abandon link; the sidecar routes it to the panel-only raiser. ----
const read = (p) => fs.readFileSync(new URL(p, import.meta.url), 'utf8');
const panelJs = read('../../../panel/panel.js'), sidekick = read('../sidekick.mjs');
assert.match(panelJs, /x\.canAbandon[\s\S]{0,200}act\(`goal_abandon:\$\{x\.id\}`\)/, 'panel: Abandon link per open job');
assert.match(panelJs, /x\.next/, 'panel: the next step is shown');
assert.match(sidekick, /isProofRunning: goalProofRunning/, 'sidecar: the panel knows whether a proof really runs');
assert.match(sidekick, /id\.startsWith\('goal_abandon:'\)[\s\S]{0,300}raisePanelCard\(id\.slice\(13\), 'abandon'\)/, 'sidecar: goal_abandon routes to raisePanelCard');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('goallock-recover tests: passed');
