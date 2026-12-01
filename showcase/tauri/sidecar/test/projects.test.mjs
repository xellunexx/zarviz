// The project registry over the ledger (projects.mjs): which projects are tracked, a look at each one's git state at
// launch and every 15 minutes, and the status view. Real temp repositories, the real ledger and the real probe; only
// the clock and the operator's press are stood in.
//   - A project is tracked only on the operator's own press: never on the model's say, never by an untrusted answer.
//   - The same repository is one project, however its folder is spelled and whichever worktree it is found from.
//   - What was last seen is kept when a look fails, and the view says how old it is and that the look failed.
// Before this, Jarvis had no record of any project's state: it lived in the conversation.
// Run: npm test
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createGitProbe } from '../gitprobe.mjs';
import { createLedger } from '../ledger.mjs';
import { ACTIVE_EVERY_MS, CYCLE_BUDGET_MS, createProjects, statusText } from '../projects.mjs';

assert.equal(ACTIVE_EVERY_MS, 15 * 60_000);
assert.equal(CYCLE_BUDGET_MS, 30_000);

const MIN = 60_000;
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-projects-')));
const git = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
function makeRepo(name) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  git(dir, 'init', '-b', 'main');
  for (const f of ['a.txt', 'b.txt']) fs.writeFileSync(path.join(dir, f), `${f}\n`);
  git(dir, 'add', '.');
  git(dir, 'commit', '-m', 'first');
  return dir;
}
const journal = (where) => fs.readdirSync(where).filter((f) => f.endsWith('.jsonl')).flatMap((f) => fs.readFileSync(path.join(where, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)));

try {
  let T = 1_796_000_000_000, answer = null, down = null, looks = 0;
  const asked = [], logged = [], sequence = [];
  const where = path.join(tmp, 'ledger');
  const ledger = createLedger({ dir: where, now: () => T });
  const real = createGitProbe({ now: () => T });
  // The probe, with a switch to make it fail the way a hung git does.
  const probe = {
    identify: async (root, opts) => { sequence.push('identify'); return real.identify(root, opts); },
    look: async (root, opts) => { sequence.push('look'); looks++; return down ? { ok: false, at: T, error: down } : real.look(root, opts); },
  };
  const make = (over = {}) => createProjects({
    ledger, probe, userName: 'Sam', now: () => T, log: (kind, data) => logged.push([kind, data]),
    ask: async (o) => { sequence.push('ask'); asked.push(o); return answer; },
    checkRoot: (p) => (/forbidden/.test(p) ? { level: 'block', reason: 'That folder holds passwords or keys.', path: p } : { level: 'safe', path: p }),
    ...over,
  });
  const projects = make();
  const repo = makeRepo('example');
  const head = () => git(repo, 'rev-parse', 'HEAD');

  assert.deepEqual(projects.tools.map((t) => t.name), ['project_status', 'project_register']);
  assert.equal(projects.liveLine(), '', 'nothing tracked: nothing in the live state');
  assert.match(await projects.status(), /No project is tracked yet/);

  // ---- tracked only on the operator's own press ----
  looks = 0;
  for (const [what, a] of [['no answer', null], ['an answer that is not a real press', { text: 'yes', trusted: false }], ['a plain string, as an untrusted question returns', 'yes'], ["a real press on Don't", { text: 'no', trusted: true }]]) {
    answer = a;
    await assert.rejects(projects.register({ name: 'Example', root: repo }), /Not recorded: Sam didn't confirm/, what);
    assert.equal(looks, 0, `${what}: no full git measurement before the press`);
  }
  assert.deepEqual(ledger.projects(), [], 'nothing was recorded');
  assert.ok(!fs.existsSync(where), 'and nothing was written at all');
  assert.equal(asked.length, 4);
  assert.equal(asked[0].trustedOnly, true, 'the question is the kind only a real press answers');
  assert.match(asked[0].placeholder, /Track "Example"/);
  assert.ok(asked[0].placeholder.toLowerCase().includes(repo.split(path.sep).join('/').toLowerCase()), `it names the folder: ${asked[0].placeholder}`);
  assert.match(asked[0].placeholder, /read-only/);
  assert.deepEqual([asked[0].choices, asked[0].choiceValues], [['Track it', "Don't"], ['yes', 'no']]);

  answer = { text: 'yes', trusted: true };
  fs.appendFileSync(path.join(repo, 'a.txt'), 'changed\n');
  fs.writeFileSync(path.join(repo, 'new.txt'), 'x');
  looks = 0;
  sequence.length = 0;
  const made = await projects.register({ name: 'Example', root: repo });
  assert.deepEqual(sequence, ['identify', 'ask', 'look'], 'harmless identification, then the press, then the first full measurement');
  assert.equal(made.created, true);
  let events = journal(where);
  assert.deepEqual(events.map((e) => [e.type, e.actor.kind, e.ev.class, e.ev.source]), [['project.declared', 'operator', 'operator', 'trusted-press'], ['project.observed', 'probe', 'measured', 'git']]);
  let p = ledger.projects()[0];
  assert.equal(p.name, 'Example');
  assert.equal(p.observed.git.data.worktrees[0].head, head());

  // ---- the view: measured facts, their age, and what is not known ----
  let view = await projects.status('Example');
  assert.match(view, /^PROJECT Example$/m);
  assert.match(view, /Git: measured just now/);
  assert.ok(view.includes(`main @ ${head().slice(0, 7)}`), view);
  assert.match(view, /1 modified, 1 untracked/);
  assert.match(view, /no upstream/);
  assert.match(view, /Not measured: who is working here/);
  assert.ok(!/a\.txt|new\.txt/.test(view), 'no file names');
  assert.equal(looks, 1, 'asked for within the minute of the look that registered it: it does not look again');
  assert.equal(statusText(p, { now: T }), view.split('\n\n')[0], 'the view of one project is statusText');
  assert.match(projects.liveLine(), /^- Projects on record \(.*project_status.*\): Example: main @ [0-9a-f]{7}, 1 modified, 1 untracked \(measured just now\)\.$/);

  // ---- the same repository is one project ----
  const before = journal(where).length;
  let again = await projects.register({ name: 'example', root: `${repo}${path.sep}` });
  assert.deepEqual([again.created, again.project.id], [false, p.id], 'a trailing slash and other letter case in the name');
  if (process.platform === 'win32') again = await projects.register({ name: 'Example', root: repo.toUpperCase().split(path.sep).join('/') });
  assert.equal(again.project.id, p.id, 'another spelling of the folder');
  const side = path.join(tmp, 'example-side');
  git(repo, 'worktree', 'add', '-b', 'side', side);
  again = await projects.register({ name: 'Example', root: side });
  assert.equal(again.project.id, p.id, 'found from its other worktree');
  assert.equal(ledger.projects().length, 1);
  assert.equal(asked.length, 5, 'already tracked under that name: nothing to ask');
  assert.ok(journal(where).slice(before).every((e) => e.type === 'project.observed'), 'only looks were added');
  assert.equal(ledger.projects()[0].roots[0].path.toLowerCase(), repo.split(path.sep).join('/').toLowerCase(), 'its root is the main checkout, not the worktree it was found from');

  // Another name for it: asked, and kept as another name.
  again = await projects.register({ name: 'Sample', root: side });
  assert.match(asked.at(-1).placeholder, /"Example" is already tracked for this repository\. Also call it "Sample"\?/);
  assert.deepEqual(ledger.projects()[0].aliases, ['Sample']);
  assert.equal(projects.find('sample').id, p.id, 'found by its other name');
  assert.equal(projects.find(path.join(side, 'deep', 'inside')).id, p.id, 'and by a folder inside any of its worktrees');
  assert.equal(projects.find('nothing like it'), null);

  // A name that is another project's: refused before anyone is asked.
  const other = makeRepo('other');
  const n = asked.length;
  await assert.rejects(projects.register({ name: 'sample', root: other }), /already the name of another tracked project/);
  assert.equal(asked.length, n);
  await projects.register({ name: 'Other', root: other });
  assert.equal(ledger.projects().length, 2);

  // What can not be tracked says why.
  await assert.rejects(projects.register({ name: 'Keys', root: path.join(tmp, 'forbidden') }), /Can't track .*passwords or keys/);
  const plain = path.join(tmp, 'plain');
  fs.mkdirSync(plain);
  await assert.rejects(projects.register({ name: 'Plain', root: plain }), /not a git repository.*Only git repositories/i);
  await assert.rejects(projects.register({ name: '  ', root: repo }), /needs a name/);
  await assert.rejects(projects.register({ name: 'No folder' }), /needs the project's folder/);

  // ---- looking again: at launch and every 15 minutes ----
  logged.length = 0;
  T += 15 * MIN;
  let seen = journal(where).length;
  let r = await projects.reconcile();
  assert.deepEqual([r.projects, r.ok, r.failed, r.skipped], [2, 2, 0, 0]);
  events = journal(where).slice(seen);
  assert.deepEqual(events.map((e) => [e.type, e.data]), [['project.observed', { same: true }], ['project.observed', { same: true }]], 'nothing changed: the look is recorded, the facts are not written again');
  assert.equal(ledger.projects()[0].observed.git.at, T, 'and the knowledge is fresh again');
  assert.deepEqual(logged.filter(([k]) => k === 'ledger_reconcile').map(([, d]) => [d.projects, d.ok, d.failed]), [[2, 2, 0]]);
  assert.ok(fs.existsSync(path.join(where, 'snapshot.json')), 'the state is saved for the next start');
  assert.equal(createLedger({ dir: where }).health().snapshot, 'used');

  // A new commit is seen, with when it was seen.
  fs.writeFileSync(path.join(repo, 'new.txt'), 'y');
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'second');
  T += 15 * MIN;
  await projects.reconcile();
  p = ledger.projects()[0];
  assert.equal(p.observed.git.data.worktrees[0].head, head());
  assert.equal(p.observed.git.changedAt, T);
  assert.equal(p.observed.git.data.worktrees.length, 2, 'both worktrees');

  // Two calls at once are one cycle.
  looks = 0;
  const [x, y] = await Promise.all([projects.reconcile(), projects.reconcile()]);
  assert.equal(x, y);
  assert.equal(looks, 2, 'each project looked at once');

  // ---- a look that fails: what was last seen stays, and ages ----
  down = 'git timed out after 5 s';
  T += 20 * MIN;
  seen = journal(where).length;
  r = await projects.reconcile();
  assert.deepEqual([r.ok, r.failed], [0, 2]);
  view = await projects.status('Example');
  assert.match(view, /Git: STALE, last measured 20 min ago; could not be looked at just now: git timed out after 5 s/);
  assert.ok(view.includes(`main @ ${head().slice(0, 7)}`), 'the last known commit is still shown');
  assert.match(projects.liveLine(), /Example: main @ [0-9a-f]{7}, clean, \+1 worktree \(STALE, measured 20 min ago\)/);
  T += 15 * MIN;
  await projects.reconcile();
  assert.deepEqual(journal(where).slice(seen).map((e) => e.type), ['project.probe_failed', 'project.probe_failed'], 'the same failure again adds nothing: one line per project, not one every 15 minutes');
  assert.match(await projects.status('Example'), /STALE, last measured 35 min ago; could not be looked at since 15 min ago: git timed out/);

  // It works again: fresh, and the error is gone.
  down = null;
  view = await projects.status('Example');
  assert.match(view, /Git: measured just now; unchanged for 35 min/);
  assert.ok(!/could not be looked at/.test(view));

  // The folder is gone.
  fs.rmSync(other, { recursive: true, force: true });
  T += 20 * MIN;
  view = await projects.status('Other');
  assert.match(view, /STALE, last measured 55 min ago; could not be looked at just now: that folder is not there/);
  assert.match(view, /main @ [0-9a-f]{7}/, 'what was last known about it is still there');

  // Asked about something that is not tracked.
  assert.match(await projects.status('Unknown thing'), /No tracked project matches "Unknown thing"\. Tracked: Example, Other\./);
  // All of them, when none is named.
  assert.deepEqual((await projects.status()).match(/^PROJECT .*$/gm), ['PROJECT Example (also: Sample)', 'PROJECT Other']);

  // Out of time: the projects not reached wait for the next cycle, and are counted.
  r = await make({ cycleBudgetMs: -1 }).reconcile();
  assert.deepEqual([r.projects, r.ok, r.failed, r.skipped], [2, 0, 0, 2]);

  // ---- no longer tracked: off the list, still on record, and trackable again ----
  const tool = Object.fromEntries(projects.tools.map((t) => [t.name, t.execute]));
  answer = { text: 'no', trusted: true };
  await assert.rejects(tool.project_register({ name: 'Other', remove: true }), /Not recorded/);
  answer = { text: 'yes', trusted: true };
  assert.match(await tool.project_register({ name: 'Other', remove: true }), /No longer tracking "Other"/);
  assert.match(asked.at(-1).placeholder, /Stop tracking "Other"\?/);
  assert.deepEqual(ledger.projects().map((q) => q.name), ['Example']);
  assert.equal(ledger.projects({ archived: true }).length, 2);
  await assert.rejects(tool.project_register({ name: 'Other', remove: true }), /No tracked project matches/);
  // Tracked again: the same record carries on (asked first, like any tracking).
  const otherId = ledger.projects({ archived: true }).find((q) => q.name === 'Other').id;
  fs.mkdirSync(other);
  git(other, 'init', '-b', 'main');
  assert.match(await tool.project_register({ name: 'Other', root: other }), /^Tracking "Other" again\./);
  assert.match(asked.at(-1).placeholder, /Track "Other" again\?/);
  assert.deepEqual(ledger.projects().map((q) => [q.name, q.id === otherId || q.name === 'Example']), [['Example', true], ['Other', true]]);

  // The tools, as the chat calls them.
  assert.match(await tool.project_status({ project: 'Example' }), /^PROJECT Example/);
  assert.match(await tool.project_register({ name: 'Example', root: repo }), /Already tracked as "Example"/);

  // ---- switched off: the tools say so, nothing is looked at, nothing is written ----
  {
    const off = make({ enabled: () => false });
    looks = 0;
    const size = journal(where).length;
    assert.equal((await off.reconcile()).off, true);
    assert.equal(off.liveLine(), '');
    for (const t of off.tools) assert.match(await t.execute({ name: 'X', root: repo, project: 'Example' }), /The project ledger is switched off/);
    assert.deepEqual([looks, journal(where).length], [0, size]);
  }

  // ---- the record itself is in trouble: said in the view, and the request still gets its answer ----
  fs.appendFileSync(path.join(where, fs.readdirSync(where).find((f) => f.endsWith('.jsonl'))), 'damaged line\n');
  assert.match(await projects.status('Example'), /The record has 1 line that could not be read/);
  const broken = make({ ledger: { ...ledger, append: () => { throw new Error('disk full'); } } });
  T += 20 * MIN;
  view = await broken.status('Example');
  assert.match(view, /^PROJECT Example/, 'a ledger that can not be written still answers from what it has');
  assert.ok(logged.some(([k, d]) => k === 'ledger_error' && /disk full/.test(d.error)), 'and the failure is logged');
  r = await broken.reconcile();
  assert.deepEqual([r.projects, r.ok, r.failed], [2, 0, 2], 'a look that could not be recorded counts as failed');

  // ---- a Stop while the question is up reaches it, and a repository with no commit yet has a view ----
  {
    const signals = [];
    const p2 = make({ ask: async (o, signal) => { asked.push(o); signals.push(signal); return answer; } });
    const fresh = path.join(tmp, 'fresh');
    fs.mkdirSync(fresh);
    git(fresh, 'init', '-b', 'main');
    const ctl = new AbortController();
    const said = await p2.tools.find((t) => t.name === 'project_register').execute({ name: 'Fresh', root: fresh }, { signal: ctl.signal });
    assert.equal(signals.at(-1), ctl.signal, "the request's own signal goes with the question, so Stop closes it");
    assert.match(said, /^Tracking "Fresh"\.\nPROJECT Fresh\n/);
    assert.match(said, /: main @ no commit yet, clean, no upstream/, 'before the first commit there is a branch and no commit, and it says so');
    answer = null; // as a question closed by Stop answers
    await assert.rejects(p2.tools.find((t) => t.name === 'project_register').execute({ name: 'Fresh', remove: true }, { signal: ctl.signal }), /Not recorded/);
    assert.equal(signals.at(-1), ctl.signal);
    assert.ok(ledger.projects().some((q) => q.name === 'Fresh'), 'and nothing was changed');
  }

  // ---- the folder rule covers every folder that is looked at, not only the one that was named ----
  // Before this it was asked once, about the folder named when tracking began: a repository named by a harmless
  // worktree had its main checkout looked at unasked, and so had every other worktree, at every look.
  {
    const refuse = (re) => (p) => (re.test(p.split(path.sep).join('/')) ? { level: 'block', reason: 'That folder is locked.', path: p } : { level: 'safe', path: p });
    const locked = makeRepo('locked-main'), harmless = path.join(tmp, 'locked-main-side');
    git(locked, 'worktree', 'add', '-b', 'side', harmless);
    answer = { text: 'yes', trusted: true };
    // (The journal holds a damaged line by now, so it is measured in bytes here.)
    const bytes = () => fs.readdirSync(where).filter((f) => f.endsWith('.jsonl')).reduce((n, f) => n + fs.statSync(path.join(where, f)).size, 0);
    const n2 = asked.length, size = bytes();
    await assert.rejects(make({ checkRoot: refuse(/\/locked-main$/i) }).register({ name: 'Locked', root: harmless }), /Can't track .*: its main checkout is .*locked-main\. That folder is locked\./);
    assert.deepEqual([asked.length, bytes()], [n2, size], 'refused before anyone is asked, and nothing is recorded');

    // A worktree of a tracked project that the rule refuses: listed, not looked into, and the view says why.
    T += 2 * MIN;
    view = await make({ checkRoot: refuse(/\/example-side$/i) }).status('Example', { refresh: true });
    assert.match(view, /example-side: side @ [0-9a-f]{7}; not looked at: That folder is locked\./i);
    assert.match(view, /example: main @ [0-9a-f]{7}, clean/i, 'its other worktree is looked at as usual');

    // The rule changed since tracking began (its own folder is refused now): it is not looked at, and the view says so.
    T += 20 * MIN;
    view = await make({ checkRoot: refuse(/\/example$/i) }).status('Example', { refresh: true });
    assert.match(view, /Git: STALE, last measured 20 min ago; could not be looked at just now: That folder is locked\./);
  }
  console.log('projects tests: passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
