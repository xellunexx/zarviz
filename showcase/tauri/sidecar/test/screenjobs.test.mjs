// Scheduled jobs that work another app on the screen. Regression: on 29 Nov a job to watch a Figma tab every 5 minutes
// and type corrections into it was made as an organizer (schedule_job offered only maker, researcher and organizer), an
// agent that can't see the screen; run after run failed, and on Opus it began writing its own PowerShell UI Automation
// scripts to read Chrome. Runs against a throwaway HOME. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-screenjobs-test-'));
process.env.HOME = TMP; process.env.USERPROFILE = TMP; delete process.env.JARVIS_DATA_DIR;
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const { resolveToolSchema } = await import('@kenkaiiii/gg-ai');
const J = await import('../jobs.mjs');
const { DIR, flushWrites } = await import('../store.mjs');
const { createTools } = await import('../tools.mjs');
const { agentSystem } = await import('../agents.mjs');
assert.ok(DIR.startsWith(TMP), 'jobs must live under the test HOME');

const noop = async () => {};
const changed = [];
const { tools } = createTools({ allowActions: () => true, ui: () => {}, ask: async () => false, openUrl: noop, onCommitments: noop, showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Test', jobs: { changed: (j) => changed.push(j), run: async () => ({ id: 'a1' }) } });
const tool = (n) => tools.find((t) => t.name === n);

// schedule_job can make a screen job, and says when to.
{
  const s = resolveToolSchema(tool('schedule_job'));
  assert.deepEqual(s.properties.type.enum, ['maker', 'researcher', 'organizer', 'operator'], 'an operator can be scheduled');
  assert.match(tool('schedule_job').description, /operator for a job that works another app on the screen/, 'the description says when to pick one');
  const said = await tool('schedule_job').execute({ title: 'Watch Figma', brief: 'Look at the Figma tab and fix what is wrong.', due: 'in 10m', repeat: 'every 15 minutes', type: 'operator', keywords: ['figma'], context: 'Recurring screen-check routine for the Figma tab.' });
  const j = J.listJobs().find((x) => x.title === 'Watch Figma');
  assert.equal(j.type, 'operator', 'stored as an operator');
  assert.match(said, /Scheduled j[0-9a-f]+ "Watch Figma"/);
}

// A job made with the wrong type can be switched: update_job takes type; a wrong one is refused.
{
  const s = resolveToolSchema(tool('update_job'));
  assert.deepEqual(s.properties.type.enum, ['maker', 'researcher', 'organizer', 'operator'], 'update_job takes type');
  const old = await J.addJob({ title: 'Supervise a page', brief: 'Check the page in the open tab.', type: 'organizer', due: 'in 5m', repeat: 'every 5 minutes' });
  const said = await tool('update_job').execute({ id: old.id, type: 'operator' });
  assert.equal(J.getJob(old.id).type, 'operator', 'switched');
  assert.match(said, /now an operator/, 'the answer says what it is now');
  assert.equal(J.getJob(old.id).repeat, old.repeat, 'the schedule is untouched');
  await assert.rejects(J.updateJob(old.id, { type: 'painter' }), /type must be one of maker, researcher, organizer, operator/);
  assert.equal(J.getJob(old.id).type, 'operator', 'a refused type changes nothing');
}

// An agent that can't see the screen, given a brief that needs it, stops and says so instead of scripting around it.
{
  for (const type of ['maker', 'researcher', 'organizer']) {
    const p = agentSystem(type, { dir: '/x', userName: 'Ken' });
    assert.match(p, /you can't see the screen/);
    assert.match(p, /If the brief needs the screen or another app \(watching a page, clicking or typing in an app\), don't try to reach it another way \(no scripts that read or work other apps\): finish straight away, with needs_you saying it needs an operator \(an agent that works the screen\)\./, `${type}: stops, says why`);
  }
  assert.doesNotMatch(agentSystem('operator', { dir: '/x', userName: 'Ken' }), /needs an operator/, 'not for the operator itself');
}

// A job whose type changed starts a fresh agent of the new type: a continued run would stay the old one's type.
{
  const side = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  assert.match(side, /const prev = j\.lastAgentId \? agents\.get\(j\.lastAgentId\) : null;/);
  assert.match(side, /continue: prev\?\.type === j\.type \? prev\.id : undefined/, 'carries on only in a run of the same type');
}

await flushWrites();
console.log('screen jobs ok');
