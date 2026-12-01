// The project ledger's look at a repository (gitprobe.mjs): branch, commit, how many files are changed, the other
// worktrees and the remotes, by four fixed git commands that only look. It never writes (not even git's own index),
// never runs a program the repository names, never goes to the network, and stores counts, not file names.
// Before this Jarvis recorded no git state for any project: each time it was needed, the model ran git itself.
// Run: npm test
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { GIT_ENV, PROBE_COMMANDS, cleanRemoteUrl, createGitProbe, parseGitVersion, parseRemotes, parseStatus, parseWorktrees } from '../gitprobe.mjs';

const A = 'a'.repeat(40), B = 'b'.repeat(40);

// ---- what it runs: fixed, and only looking ----
assert.deepEqual(PROBE_COMMANDS, {
  version: ['version'],
  where: ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'],
  worktrees: ['worktree', 'list', '--porcelain'],
  status: ['status', '--porcelain=v2', '--branch'],
  remotes: ['remote', '-v'],
});
assert.equal(GIT_ENV.GIT_OPTIONAL_LOCKS, '0', "git's own index is not rewritten by a look");
assert.equal(GIT_ENV.GIT_TERMINAL_PROMPT, '0', 'nothing ever waits for a password');
assert.deepEqual([GIT_ENV.GIT_CONFIG_COUNT, GIT_ENV.GIT_CONFIG_KEY_0, GIT_ENV.GIT_CONFIG_VALUE_0], ['1', 'core.fsmonitor', 'false'], 'no program or daemon the repository names is started');
assert.deepEqual(parseGitVersion('git version 2.31.0.windows.1'), [2, 31, 0]);
assert.deepEqual(parseGitVersion('git version 2.40.1'), [2, 40, 1]);
assert.equal(parseGitVersion('not a version'), null);

// ---- reading git's answers ----
assert.deepEqual(parseStatus([
  `# branch.oid ${A}`, '# branch.head main', '# branch.upstream origin/main', '# branch.ab +2 -1',
  '1 .M N... 100644 100644 100644 1111111 1111111 notes.txt',
  '2 R. N... 100644 100644 100644 1111111 1111111 R100 new name.txt\told name.txt',
  'u UU N... 100644 100644 100644 100644 1111111 1111111 1111111 conflict.txt',
  '? untracked.txt', '? a folder/', '! ignored.txt', '',
].join('\n')), { head: A, branch: 'main', detached: false, upstream: 'origin/main', ahead: 2, behind: 1, modified: 2, untracked: 2, conflicted: 1 });
assert.deepEqual(parseStatus(`# branch.oid ${A}\n# branch.head (detached)\n`), { head: A, branch: null, detached: true, upstream: null, ahead: null, behind: null, modified: 0, untracked: 0, conflicted: 0 }, 'a detached HEAD, no upstream');
assert.deepEqual(parseStatus('# branch.oid (initial)\n# branch.head main\n? first.txt\n'), { head: null, branch: 'main', detached: false, upstream: null, ahead: null, behind: null, modified: 0, untracked: 1, conflicted: 0 }, 'a repository with no commit yet');
assert.deepEqual(parseStatus(`# branch.oid ${A}\r\n# branch.head main\r\n# branch.upstream origin/main\r\n`), { head: A, branch: 'main', detached: false, upstream: 'origin/main', ahead: null, behind: null, modified: 0, untracked: 0, conflicted: 0 }, 'an upstream that is gone has no ahead/behind');

assert.deepEqual(parseWorktrees([
  'worktree C:/work/example', `HEAD ${A}`, 'branch refs/heads/main', '',
  'worktree C:/work/example-side', `HEAD ${B}`, 'detached', '',
  'worktree C:/work/gone', `HEAD ${B}`, 'branch refs/heads/feature/x', 'prunable gitdir file points to non-existent location', '',
  'worktree C:/work/bare.git', 'bare', '',
].join('\n')), [
  { path: 'C:/work/example', head: A, branch: 'main', detached: false, prunable: false },
  { path: 'C:/work/example-side', head: B, branch: null, detached: true, prunable: false },
  { path: 'C:/work/gone', head: B, branch: 'feature/x', detached: false, prunable: true },
], 'a bare entry has no files to look at and is left out');

// Credentials never leave the probe.
assert.equal(cleanRemoteUrl('https://someone:s3cret@github.com/a/b.git'), 'https://github.com/a/b.git');
assert.equal(cleanRemoteUrl('https://ghp_abcdefghijklmnopqrstuvwxyz0123@github.com/a/b.git'), 'https://github.com/a/b.git');
assert.equal(cleanRemoteUrl('https://github.com/a/b.git?access_token=abc#frag'), 'https://github.com/a/b.git');
assert.equal(cleanRemoteUrl('ssh://deploy:pw@host.example:22/a/b.git'), 'ssh://deploy@host.example:22/a/b.git', 'an ssh user stays, its password does not');
assert.equal(cleanRemoteUrl('git@github.com:a/b.git'), 'git@github.com:a/b.git');
assert.equal(cleanRemoteUrl('C:/work/other.git'), 'C:/work/other.git');
assert.deepEqual(parseRemotes('origin\thttps://u:p@github.com/a/b.git (fetch)\norigin\thttps://u:p@github.com/a/b.git (push)\nupstream\tgit@github.com:c/d.git (fetch)\nupstream\tgit@github.com:c/d.git (push)\n'),
  [{ name: 'origin', url: 'https://github.com/a/b.git' }, { name: 'upstream', url: 'git@github.com:c/d.git' }]);

// ---- on real repositories ----
const slash = (p) => p.split(path.sep).join('/');
const same = (a, b) => (process.platform === 'win32' ? slash(a).toLowerCase() === slash(b).toLowerCase() : slash(a) === slash(b));
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-gitprobe-')));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
const count = (cwd, re) => git(cwd, 'status', '--porcelain').split('\n').filter((l) => re.test(l)).length;
// Everything under .git: names, sizes and times. A look must leave it exactly as it was.
const snapshot = (dir) => { const out = []; const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else { const st = fs.statSync(p); out.push(`${slash(path.relative(dir, p))} ${st.size} ${st.mtimeMs}`); } } }; walk(dir); return out.sort(); };
try {
  const probe = createGitProbe();
  const repo = path.join(tmp, 'example');
  fs.mkdirSync(repo);
  git(repo, 'init', '-b', 'main');

  // No commit yet.
  fs.writeFileSync(path.join(repo, 'first.txt'), 'one\n');
  let r = await probe.look(repo);
  assert.equal(r.ok, true, r.error);
  assert.ok(Number.isFinite(r.at));
  assert.ok(same(r.data.root, repo), `root is the repository's own folder: ${r.data.root}`);
  assert.ok(same(r.data.commonDir, path.join(repo, '.git')), r.data.commonDir);
  assert.deepEqual(r.data.remotes, []);
  assert.equal(r.data.worktrees.length, 1);
  assert.deepEqual({ ...r.data.worktrees[0], path: null }, { path: null, head: null, branch: 'main', detached: false, prunable: false, upstream: null, ahead: null, behind: null, modified: 0, untracked: 1, conflicted: 0 }, 'before the first commit there is no head, and nothing throws');
  assert.equal(r.data.more, 0);

  // One commit, then changes: the counts are git's own, and no file name is kept.
  for (const f of ['a.txt', 'b.txt', 'c.txt']) fs.writeFileSync(path.join(repo, f), `${f}\n`);
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'first');
  fs.appendFileSync(path.join(repo, 'a.txt'), 'changed\n');
  fs.appendFileSync(path.join(repo, 'b.txt'), 'changed\n');
  fs.writeFileSync(path.join(repo, 'new-secret-plan.txt'), 'x');
  fs.mkdirSync(path.join(repo, 'new folder'));
  fs.writeFileSync(path.join(repo, 'new folder', 'one.txt'), 'x');
  fs.writeFileSync(path.join(repo, 'new folder', 'two.txt'), 'x');
  git(repo, 'remote', 'add', 'origin', 'https://someone:s3cret@example.invalid/a/b.git');
  r = await probe.look(repo);
  assert.equal(r.ok, true, r.error);
  const w = r.data.worktrees[0];
  assert.equal(w.head, git(repo, 'rev-parse', 'HEAD'));
  assert.equal(w.branch, 'main');
  assert.equal(w.modified, count(repo, /^( M|M |MM|A |R |D | D)/), 'as many changed files as git status lists');
  assert.equal(w.modified, 2);
  assert.equal(w.untracked, count(repo, /^\?\?/), 'as many untracked entries as git status lists (a new folder is one)');
  assert.equal(w.untracked, 2);
  assert.deepEqual(r.data.remotes, [{ name: 'origin', url: 'https://example.invalid/a/b.git' }]);
  const text = JSON.stringify(r);
  assert.ok(!/s3cret|someone/.test(text), 'the remote is kept without its credentials');
  assert.ok(!/new-secret-plan|new folder|a\.txt/.test(text), 'file names are not part of what is kept');

  // A look changes nothing under .git, even when git's index is out of date (a file touched without being changed
  // makes a plain `git status` rewrite it).
  const later = new Date(Date.now() + 5000);
  fs.utimesSync(path.join(repo, 'c.txt'), later, later);
  const before = snapshot(path.join(repo, '.git'));
  r = await probe.look(repo);
  assert.equal(r.ok, true);
  assert.deepEqual(snapshot(path.join(repo, '.git')), before, 'nothing under .git is created, removed or rewritten by a look');

  // A program the repository names for git to run (core.fsmonitor) is not run by a look.
  {
    const marker = path.join(tmp, 'hook-ran.txt'), hook = path.join(repo, '.git', 'fsm.sh');
    fs.writeFileSync(hook, `#!/bin/sh\necho ran > "${slash(marker)}"\n`, { mode: 0o755 });
    git(repo, 'config', 'core.fsmonitor', slash(hook));
    try { git(repo, 'status', '--porcelain'); } catch { /* the stand-in hook answers nothing git understands */ }
    if (fs.existsSync(marker)) {
      fs.rmSync(marker);
      r = await probe.look(repo);
      assert.equal(r.ok, true, r.error);
      assert.ok(!fs.existsSync(marker), "the repository's own program was not started by a look");
    } else console.log('gitprobe: (this git does not run a core.fsmonitor program here; that check was skipped)');
    git(repo, 'config', '--unset', 'core.fsmonitor');
    fs.rmSync(marker, { force: true });
  }

  // A second worktree: listed with its own branch, commit and counts; looking from inside it finds the same repository.
  const side = path.join(tmp, 'example-side');
  git(repo, 'worktree', 'add', '-b', 'side', side);
  fs.writeFileSync(path.join(side, 'only-here.txt'), 'x');
  r = await probe.look(repo);
  assert.equal(r.data.worktrees.length, 2);
  assert.ok(same(r.data.worktrees[1].path, side), r.data.worktrees[1].path);
  assert.deepEqual([r.data.worktrees[1].branch, r.data.worktrees[1].head, r.data.worktrees[1].modified, r.data.worktrees[1].untracked], ['side', git(side, 'rev-parse', 'HEAD'), 0, 1]);
  assert.equal(r.data.worktrees[0].untracked, 2, 'each worktree has its own counts');
  const fromSide = await probe.look(side);
  assert.ok(same(fromSide.data.commonDir, r.data.commonDir), 'the same repository, found from its other worktree');
  assert.ok(same(fromSide.data.root, side));

  // More worktrees than it looks at: the rest are counted, not dropped silently.
  r = await createGitProbe({ maxWorktrees: 1 }).look(repo);
  assert.deepEqual([r.data.worktrees.length, r.data.more], [1, 1]);

  // A worktree whose folder is gone: still listed, marked, and the rest is looked at as usual.
  fs.rmSync(side, { recursive: true, force: true });
  r = await probe.look(repo);
  assert.equal(r.ok, true, r.error);
  assert.deepEqual([r.data.worktrees[1].prunable, r.data.worktrees[1].modified], [true, undefined]);
  assert.equal(r.data.worktrees[0].modified, 2);

  // A folder named in another alphabet.
  const cyr = path.join(tmp, 'проект-тест');
  fs.mkdirSync(cyr);
  git(cyr, 'init', '-b', 'main');
  fs.writeFileSync(path.join(cyr, 'файл.txt'), 'x');
  r = await probe.look(cyr);
  assert.equal(r.ok, true, r.error);
  assert.ok(same(r.data.root, cyr), `the folder's name comes back as it is: ${r.data.root}`);
  assert.ok(same(r.data.worktrees[0].path, cyr), r.data.worktrees[0].path);
  assert.equal(r.data.worktrees[0].untracked, 1);

  // Not a repository, and not there at all: said, never thrown.
  const plain = path.join(tmp, 'plain');
  fs.mkdirSync(plain);
  r = await probe.look(plain);
  assert.equal(r.ok, false);
  assert.match(r.error, /not a git repository/i);
  r = await probe.look(path.join(tmp, 'nope'));
  assert.deepEqual([r.ok, r.error], [false, 'that folder is not there']);

  // Before git 2.31 the environment can not be trusted to switch off a repository-named fsmonitor program: refuse rather than measure.
  {
    const calls = [];
    r = await createGitProbe({ run: async (args) => { calls.push(args.join(' ')); if (args[0] === 'version') return 'git version 2.30.2'; throw new Error('must not measure'); } }).look(repo);
    assert.equal(r.ok, false);
    assert.match(r.error, /git 2\.31 or newer/);
    assert.deepEqual(calls, ['version'], 'nothing except the version check ran');
  }

  // git that never answers: given up on after the time limit, and said.
  const t0 = Date.now();
  r = await createGitProbe({ run: () => new Promise(() => {}), timeoutMs: 150 }).look(repo);
  assert.equal(r.ok, false);
  assert.match(r.error, /timed out/);
  assert.ok(Date.now() - t0 < 3000, 'within the time limit, not after it');

  // Every folder git is run in is asked about first (mayLook: the folder rule of whoever looks). A worktree that is
  // refused is listed and not looked into; a refused folder is not looked at at all. Before this the rule was asked
  // only about the folder that was named, and git ran in each worktree wherever the repository said it was.
  {
    const keptOut = path.join(tmp, 'example-kept-out');
    git(repo, 'worktree', 'add', '-b', 'kept-out', keptOut);
    const ran = [], asked = [];
    const run = async (args, o) => { ran.push(o.cwd); return execFileSync('git', args, { cwd: o.cwd, encoding: 'utf8', env: { ...process.env, ...GIT_ENV }, stdio: ['ignore', 'pipe', 'pipe'] }); };
    const mayLook = (dir) => { asked.push(dir); return same(dir, keptOut) ? 'That folder is locked.' : null; };
    r = await createGitProbe({ run }).look(repo, { mayLook });
    assert.equal(r.ok, true, r.error);
    const kept = r.data.worktrees.find((x) => same(x.path, keptOut));
    assert.deepEqual([kept.branch, kept.error, kept.modified], ['kept-out', 'That folder is locked.', undefined], 'listed with why, and nothing was counted there');
    assert.ok(!ran.some((d) => same(d, keptOut)), 'git was never run in the folder that was refused');
    assert.ok(asked.some((d) => same(d, repo)) && asked.some((d) => same(d, keptOut)), 'the folder named and each worktree were asked about');
    assert.equal(r.data.worktrees[0].modified, 2, 'the rest is looked at as usual');
    ran.length = 0;
    r = await createGitProbe({ run }).look(repo, { mayLook: () => 'That folder is locked.' });
    assert.deepEqual([r.ok, r.error, ran.length], [false, 'That folder is locked.', 0], 'a refused folder: git is not run at all');
  }

  // The seam is asked for exactly the fixed commands, in the folder being looked at.
  const asked = [];
  await createGitProbe({ run: async (args, o) => { asked.push([args.join(' '), o.cwd]); if (args[0] === 'version') return 'git version 2.31.0'; throw new Error('stop here'); } }).look(repo);
  assert.deepEqual(asked, [[PROBE_COMMANDS.version.join(' '), repo], [PROBE_COMMANDS.where.join(' '), repo]]);
  console.log('gitprobe tests: passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
