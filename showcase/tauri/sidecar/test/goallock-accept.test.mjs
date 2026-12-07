// Goal Lock acceptance (R-ACCEPT): proof runs on a frozen detached worktree of HEAD with an isolated HOME; both are
// removed afterwards; pass = exit 0 + expected text in output; timeout kills the tree; BLOCK fails. Run: node test/goallock-accept.test.mjs
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { acceptRoot, matchesExpected, pruneAcceptOrphans, runAcceptance } from '../goallock-accept.mjs';
import { shellFor } from '../tools.mjs';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-accept-test-'));
const repo = path.join(tmp, 'repo');
fs.mkdirSync(path.join(repo, 'sub'), { recursive: true });
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
git('init', '-q'); git('config', 'user.email', 't@t'); git('config', 'user.name', 't');
fs.writeFileSync(path.join(repo, 'sub', 'hello.txt'), 'committed hello\n');
git('add', '.'); git('commit', '-q', '-m', 'init');
fs.writeFileSync(path.join(repo, 'sub', 'dirty.txt'), 'uncommitted\n'); // not part of the proof

const allow = () => ({ blocked: false });
const node = JSON.stringify(process.execPath);
const job = (command, expected, { cwd = path.join(repo, 'sub'), targetType = 'git' } = {}) => ({ id: 'job-test', goal: { oracle: { goalSentence: 'g', command, expected, cwd, targetType, sha256: 'abc' } } });
const worktrees = () => git('worktree', 'list').trim().split('\n').length;
const homes = () => fs.readdirSync(tmp).filter((n) => n.startsWith('jarvis-accept-home-')).length;

// matchesExpected
assert.equal(matchesExpected({ exitCode: 0, output: 'a hello b', expected: ' hello ' }), true);
assert.equal(matchesExpected({ exitCode: 1, output: 'hello', expected: 'hello' }), false, 'non-zero exit fails');
assert.equal(matchesExpected({ exitCode: 0, output: 'hullo', expected: 'hello' }), false, 'missing text fails');
assert.equal(matchesExpected({ exitCode: 0, output: 'x', expected: '   ' }), false, 'empty expected never passes');

// 1. Pass on a frozen worktree of HEAD, in the same subfolder; HOME isolated; everything removed.
const pass = await runAcceptance({ job: job(`${node} -e "const fs=require('fs');console.log(fs.readFileSync('hello.txt','utf8').trim(), process.env.HOME===process.env.USERPROFILE?'iso':'noiso', process.cwd().includes('jarvis-goallock-verify')?'frozen':'live')"`, 'committed hello iso frozen'), classify: allow, shellFor, tmpDir: tmp });
assert.equal(pass.passed, true, `pass expected: ${JSON.stringify(pass)}`);
assert.equal(pass.exitCode, 0);
assert.match(pass.headSha, /^[0-9a-f]{40}$/);
assert.equal(worktrees(), 1, 'the acceptance worktree is removed');
assert.equal(homes(), 0, 'the isolated HOME is removed');

// 2. Uncommitted work is not in the proof.
const dirty = await runAcceptance({ job: job(`${node} -e "process.exit(require('fs').existsSync('dirty.txt')?0:3)"`, ''), classify: allow, shellFor, tmpDir: tmp });
assert.equal(dirty.passed, false); assert.equal(dirty.exitCode, 3, 'dirty.txt is absent from the frozen copy');

// 3. Wrong output and non-zero exit fail; the tail is reported.
const wrong = await runAcceptance({ job: job(`${node} -e "console.log('nope')"`, 'hello'), classify: allow, shellFor, tmpDir: tmp });
assert.equal(wrong.passed, false); assert.equal(wrong.exitCode, 0); assert.equal(wrong.matched, false); assert.match(wrong.outputTail, /nope/);
const exit2 = await runAcceptance({ job: job(`${node} -e "console.log('hello');process.exit(2)"`, 'hello'), classify: allow, shellFor, tmpDir: tmp });
assert.equal(exit2.passed, false); assert.equal(exit2.exitCode, 2); assert.equal(exit2.matched, true);

// 4. Timeout kills the tree and fails; cleanup still happens.
const slow = await runAcceptance({ job: job(`${node} -e "setTimeout(()=>{},60000)"`, 'x'), classify: allow, shellFor, tmpDir: tmp, timeoutMs: 700 });
assert.equal(slow.passed, false); assert.equal(slow.timedOut, true);
assert.equal(worktrees(), 1); assert.equal(homes(), 0);

// 5. A BLOCK verdict fails without running.
const blocked = await runAcceptance({ job: job(`${node} -e "console.log('hello')"`, 'hello'), classify: () => ({ blocked: true, reason: 'test block' }), shellFor, tmpDir: tmp });
assert.equal(blocked.passed, false); assert.match(blocked.error, /Blocked for safety: test block/); assert.equal(worktrees(), 1);

// 6. Non-git target runs in place; a git target outside a repo throws and still cleans HOME.
const plain = path.join(tmp, 'plain'); fs.mkdirSync(plain);
const ng = await runAcceptance({ job: job(`${node} -e "console.log('plain ok')"`, 'plain ok', { cwd: plain, targetType: 'non-git' }), classify: allow, shellFor, tmpDir: tmp });
assert.equal(ng.passed, true); assert.equal(ng.headSha, null);
await assert.rejects(() => runAcceptance({ job: job('echo x', 'x', { cwd: plain }), classify: allow, shellFor, tmpDir: tmp }));
assert.equal(homes(), 0);
await assert.rejects(() => runAcceptance({ job: { id: 'j', goal: { oracle: null } }, classify: allow, shellFor, tmpDir: tmp }), /no locked goal/);

// 7. Boot prune removes orphans.
fs.mkdirSync(path.join(acceptRoot(tmp), 'wt-orphan-1'), { recursive: true });
fs.mkdirSync(path.join(acceptRoot(tmp), 'keep-me'), { recursive: true });
assert.equal(pruneAcceptOrphans({ tmpDir: tmp }), 1);
assert.deepEqual(fs.readdirSync(acceptRoot(tmp)), ['keep-me']);

fs.rmSync(tmp, { recursive: true, force: true });
console.log('goallock-accept ok');
