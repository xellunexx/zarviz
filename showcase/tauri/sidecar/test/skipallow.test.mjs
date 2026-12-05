// "Skip Allow prompts": outside Jarvis it answers ordinary ASK command cards exactly like base; BLOCK steps still refuse
// and never ask. In-house destructive/safety-core commands keep trusted-only cards in both modes. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createTools } from '../tools.mjs';

const noop = async () => {};
const base = { allowActions: () => true, ui: () => {}, openUrl: noop, onCommitments: noop, showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Test' };

function runCommandWith({ skipAllow, answer, selfDirs = [], allowSelfEdit = false }) {
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'skipallow-'));
  const file = path.join(workdir, 'x.txt');
  const asked = [];
  const ask = async (opts) => { asked.push(opts); return answer; };
  const { tools } = createTools({ ...base, ask, workdir, skipAllow: skipAllow ? () => true : () => false, selfDirs: () => selfDirs, allowSelfEdit: () => allowSelfEdit });
  const run = tools.find((t) => t.name === 'run_command');
  return { run, file, asked, workdir };
}

// 1. Outside Jarvis, skip on: an ordinary ASK command runs without a card, exactly like base.
{
  const { run, file, asked, workdir } = runCommandWith({ skipAllow: true, answer: null });
  await run.execute({ command: `node -e "require('fs').writeFileSync('x.txt','hi')"` }, undefined);
  assert.deepEqual(asked, [], 'skipAllow on answers an outside-Jarvis ASK command');
  assert.equal(fs.existsSync(file), true, 'the outside command ran');
  fs.rmSync(workdir, { recursive: true, force: true });
}

// 2. Outside Jarvis, skip off: the normal Allow question is asked, and a "no" stops the command.
{
  const { run, file, asked, workdir } = runCommandWith({ skipAllow: false, answer: null });
  await assert.rejects(run.execute({ command: `node -e "require('fs').writeFileSync('x.txt','hi')"` }, undefined), /said no/, 'skipAllow off: a no refuses');
  assert.equal(asked.length, 1, 'skipAllow off: ask is called once');
  assert.equal(asked[0].trustedOnly, undefined, 'outside-Jarvis command uses the normal confirm card');
  assert.equal(fs.existsSync(file), false, 'skipAllow off: the command did not run');
  fs.rmSync(workdir, { recursive: true, force: true });
}

// 3. Skip on does not unblock: a BLOCK verdict still refuses, and never asks.
{
  const { run, asked, workdir } = runCommandWith({ skipAllow: true, answer: 'yes' });
  await assert.rejects(run.execute({ command: 'sudo rm -rf /' }, undefined), /Blocked for safety/, 'BLOCK stays blocked');
  assert.deepEqual(asked, [], 'BLOCK never asks, even with skip on');
  fs.rmSync(workdir, { recursive: true, force: true });
}

// 4. Outside Jarvis destructive commands follow base too: skip on lets them run, skip off asks normally.
{
  const { run, asked, workdir } = runCommandWith({ skipAllow: true, answer: null });
  fs.mkdirSync(path.join(workdir, 'victim'));
  await run.execute({ command: `node -e "require('fs').rmSync('victim',{recursive:true,force:true})"` }, undefined);
  assert.deepEqual(asked, [], 'outside destructive command is auto-allowed when Skip Allow is on');
  assert.equal(fs.existsSync(path.join(workdir, 'victim')), false, 'outside destructive command ran');
  fs.rmSync(workdir, { recursive: true, force: true });
}
{
  const { run, asked, workdir } = runCommandWith({ skipAllow: false, answer: null });
  fs.mkdirSync(path.join(workdir, 'victim'));
  await assert.rejects(run.execute({ command: `node -e "require('fs').rmSync('victim',{recursive:true,force:true})"` }, undefined), /said no/);
  assert.equal(asked.length, 1, 'outside destructive command asks when Skip Allow is off');
  assert.equal(asked[0].trustedOnly, undefined, 'outside destructive command uses the normal confirm card');
  assert.equal(fs.existsSync(path.join(workdir, 'victim')), true, 'outside destructive command did not run after no');
  fs.rmSync(workdir, { recursive: true, force: true });
}

// 5. In-house destructive and safety-core commands never skip the trusted card, in either Skip Allow mode.
for (const skip of [false, true]) {
  const probe = runCommandWith({ skipAllow: skip, answer: null, allowSelfEdit: true });
  const selfRepo = path.join(probe.workdir, 'selfrepo');
  fs.mkdirSync(path.join(selfRepo, '.git', 'hooks'), { recursive: true });
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'skipallow-home-'));
  const { tools } = createTools({ ...base, ask: async (opts) => { probe.asked.push(opts); return null; }, workdir: probe.workdir, skipAllow: skip ? () => true : () => false, selfDirs: () => [selfRepo], allowSelfEdit: () => true });
  const selfRun = tools.find((t) => t.name === 'run_command');
  await assert.rejects(selfRun.execute({ command: `node -e "require('fs').rmSync('victim',{recursive:true,force:true})"`, cwd: selfRepo }, undefined), /said no/, `in-house destructive command asks with skip ${skip ? 'on' : 'off'}`);
  assert.equal(probe.asked.at(-1).trustedOnly, true, 'in-house destructive confirmation is trusted-only');
  await assert.rejects(selfRun.execute({ command: `node -e "require('fs').rmSync('.git/hooks/x',{recursive:true,force:true})"`, cwd: selfRepo }, undefined), /said no/, `safety-core command asks with skip ${skip ? 'on' : 'off'}`);
  assert.equal(probe.asked.at(-1).trustedOnly, true, 'safety-core confirmation is trusted-only');
  fs.rmSync(homeDir, { recursive: true, force: true });
  fs.rmSync(probe.workdir, { recursive: true, force: true });
}

console.log('skipallow: ok');

// The working folder (~/Jarvis for the chat): commands run there, and the tool says so instead of "home folder".
{
  const workdir = fs.mkdtempSync(path.join(os.tmpdir(), 'workdir-'));
  const { tools } = createTools({ ...base, ask: async () => null, workdir });
  const run = tools.find((t) => t.name === 'run_command');
  assert.ok(run.description.includes(`its working folder (${workdir})`), 'run_command names its folder');
  assert.ok(!run.description.includes("the user's home folder"));
  const out = await run.execute({ command: process.platform === 'win32' ? 'cd' : 'pwd' }, undefined);
  assert.ok(String(out).includes(fs.realpathSync(workdir)) || String(out).includes(workdir), 'and runs there');
  fs.rmSync(workdir, { recursive: true, force: true });
  console.log('workdir tests: passed');
}
