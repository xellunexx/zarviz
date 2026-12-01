// A stale writer never overwrites newer state (ledger.mjs). Jarvis's other stores write the whole object back, so
// whoever writes last wins, however old what it knew was. In the ledger nothing is overwritten: an event only adds,
// and an observation replaces the one held only when it was seen at the same time or later.
// Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLedger } from '../ledger.mjs';

const T = 1_796_000_000_000, MIN = 60_000, P = 'p_abc12345';
const ROOT = process.platform === 'win32' ? 'C:/work/example' : '/work/example';
const A = 'a'.repeat(40), B = 'b'.repeat(40), C = 'c'.repeat(40);
const git = (head, modified = 0) => ({ root: ROOT, commonDir: `${ROOT}/.git`, remotes: [], worktrees: [{ path: ROOT, head, branch: 'main', detached: false, upstream: null, ahead: null, behind: null, modified, untracked: 0, conflicted: 0 }], more: 0 });
const seen = (led, at, data) => led.append({ actor: { kind: 'probe', id: 'git' }, type: 'project.observed', project: P, ev: { class: 'measured', source: 'git', at }, data });
const failed = (led, at, error) => led.append({ actor: { kind: 'probe', id: 'git' }, type: 'project.probe_failed', project: P, ev: { class: 'measured', source: 'git', at }, data: { error } });
const headOf = (led) => led.projects()[0].observed.git.data.worktrees[0].head;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ledger-stale-'));
try {
  const where = path.join(dir, 'ledger');
  const led = createLedger({ dir: where, now: () => T });
  led.append({ actor: { kind: 'operator', id: 'press' }, type: 'project.declared', project: P, ev: { class: 'operator', source: 'trusted-press' }, data: { name: 'Example', root: ROOT } });

  // A second process that looked once, early, and holds on to what it saw.
  const slow = createLedger({ dir: where, now: () => T });
  slow.projects();

  seen(led, T + 10 * MIN, git(A));
  assert.equal(headOf(led), A);

  // ---- an older look, written later, changes nothing ----
  seen(slow, T + 5 * MIN, git(B, 7));
  assert.equal(headOf(led), A, 'the newer look stands');
  assert.equal(led.projects()[0].observed.git.data.worktrees[0].modified, 0, 'none of the older look leaks in');
  assert.equal(led.projects()[0].observed.git.at, T + 10 * MIN);
  assert.equal(led.health().late, 1, 'and it is counted, so it can be seen that someone wrote from old knowledge');
  assert.equal(headOf(slow), A, 'the slow writer itself now sees the newer state too');
  assert.equal(headOf(createLedger({ dir: where })), A, 'and so does anyone who reads the file fresh');
  assert.equal(fs.readFileSync(path.join(where, 'journal-2026-11.jsonl'), 'utf8').includes(B), true, 'the late event is still in the record: nothing is thrown away');

  // ---- seen at the same moment: file order decides, the later line stands ----
  seen(led, T + 10 * MIN, git(C));
  assert.equal(headOf(led), C);

  // ---- "the same as last time" moves the time and nothing else ----
  seen(led, T + 25 * MIN, { same: true });
  const o = led.projects()[0].observed.git;
  assert.equal(o.at, T + 25 * MIN, 'it was looked at again');
  assert.equal(o.data.worktrees[0].head, C, 'and was the same');
  assert.equal(o.changedAt, T + 10 * MIN, 'when it last changed is kept');
  seen(slow, T + 20 * MIN, { same: true });
  assert.equal(led.projects()[0].observed.git.at, T + 25 * MIN, 'an older "same" does not move the time back');
  assert.equal(led.health().late, 2);

  // "The same" with nothing on record to be the same as is refused.
  led.append({ actor: { kind: 'probe', id: 'x' }, type: 'project.observed', project: P, ev: { class: 'inferred', source: 'windows', at: T }, data: { same: true } });
  assert.equal(led.projects()[0].observed.windows, undefined);
  assert.match(led.health().rejectedLast.at(-1).why, /nothing on record/);

  // ---- a failed look keeps what was last seen; an old failure does not hide a newer success ----
  failed(led, T + 40 * MIN, 'git timed out after 5 s');
  let p = led.projects()[0];
  assert.equal(p.observed.git.data.worktrees[0].head, C, 'what was last seen stays');
  assert.equal(p.observed.git.at, T + 25 * MIN, 'with the time it was really seen, so it ages');
  assert.deepEqual(p.probeError.git, { at: T + 40 * MIN, error: 'git timed out after 5 s' });
  seen(slow, T + 30 * MIN, git(B));
  p = led.projects()[0];
  assert.equal(p.observed.git.data.worktrees[0].head, B, 'the delayed success is newer than the previous success, so it is kept');
  assert.deepEqual(p.probeError.git, { at: T + 40 * MIN, error: 'git timed out after 5 s' }, 'but it is older than the newest failure, so that failure stays visible');
  seen(led, T + 55 * MIN, git(A));
  assert.deepEqual(led.projects()[0].probeError, {}, 'a look that worked clears the error');
  failed(slow, T + 45 * MIN, 'an old failure, written late');
  assert.deepEqual(led.projects()[0].probeError, {}, 'a failure older than the last good look says nothing');
  assert.equal(led.health().late, 3);

  // ---- the operator's fields: the newest statement in the record stands, whoever's copy was older ----
  slow.append({ actor: { kind: 'operator', id: 'press' }, type: 'project.updated', project: P, ev: { class: 'operator', source: 'trusted-press' }, data: { goals: ['First goal'] } });
  led.append({ actor: { kind: 'operator', id: 'press' }, type: 'project.updated', project: P, ev: { class: 'operator', source: 'trusted-press' }, data: { name: 'Example, renamed' } });
  p = slow.projects()[0];
  assert.equal(p.name, 'Example, renamed');
  assert.deepEqual(p.goals, ['First goal'], 'an update changes the fields it names and leaves the rest: no whole-object write to lose them');
  console.log('ledger stale-write tests: passed');
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
