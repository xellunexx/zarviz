// The project ledger's record (ledger.mjs): what may be written, and how the state is worked out from it.
// Before this there was no record of projects at all: what was open lived in the conversation and in prose skills.
//   - Only known kinds of events with known fields are written; "stale" can never be written (it is worked out from
//     a fact's age when it is read).
//   - A project's name, other names and goals change only on the operator's own statement.
//   - What a newer version wrote is kept and counted, never applied and never an error.
//   - Nothing secret reaches the file.
// Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ACTORS, CLASSES, LEDGER_VERSION, MAX_LINE_BYTES, TTL_MS, TYPES, applyEvent, createLedger, emptyState, freshness, newId, newProjectId, validateEvent } from '../ledger.mjs';
import { scrubAuditText } from '../selfedit.mjs';

const T = 1_796_000_000_000;
const P = 'p_abc12345';
const ROOT = process.platform === 'win32' ? 'C:/work/example' : '/work/example';
const base = (type, data, over = {}) => ({ v: 1, id: newId(T), at: T, actor: { kind: 'operator', id: 'press' }, type, project: P, ev: { class: 'operator', source: 'trusted-press', at: T }, data, ...over });
const probe = (type, data, over = {}) => base(type, data, { actor: { kind: 'probe', id: 'git' }, ev: { class: 'measured', source: 'git', at: T }, ...over });
const wt = (head = 'a'.repeat(40), over = {}) => ({ path: ROOT, head, branch: 'main', detached: false, upstream: 'origin/main', ahead: 0, behind: 0, modified: 0, untracked: 0, conflicted: 0, ...over });
const gitData = (head) => ({ root: ROOT, commonDir: `${ROOT}/.git`, remotes: [{ name: 'origin', url: 'https://github.com/someone/example.git' }], worktrees: [wt(head)], more: 0 });
const bad = (e, re, what) => { const v = validateEvent(e); assert.equal(v.ok, false, what); assert.match(v.error, re, what); };

// ---- the constants the design fixes ----
assert.equal(LEDGER_VERSION, 1);
assert.equal(MAX_LINE_BYTES, 8192);
assert.deepEqual(CLASSES, ['measured', 'inferred', 'operator', 'unverified']);
assert.ok(!CLASSES.includes('stale'), 'stale is worked out when read, never a class that is written');
assert.deepEqual(ACTORS, ['jarvis', 'operator', 'probe', 'agent', 'migration']);
// The project events come first and are as they were; slice 2 added the item, lane and notify events after them
// (pinned in full in ledger-lanes.test.mjs).
assert.deepEqual(TYPES.slice(0, 5), ['project.declared', 'project.updated', 'project.archived', 'project.observed', 'project.probe_failed']);
assert.ok(TYPES.slice(5).every((t) => /^(item|lane|notify)\./.test(t)), 'every later kind is an item, lane or notify event');
assert.equal(TTL_MS.git, 15 * 60_000);

// ---- ids: sortable by time, unique without anyone handing them out ----
assert.ok(newId(T) < newId(T + 1), 'a later id sorts after an earlier one');
assert.equal(new Set(Array.from({ length: 5000 }, () => newId(T))).size, 5000, 'no two alike in the same millisecond');
assert.match(newProjectId(), /^p_[0-9a-z]{8}$/);

// ---- what may be written ----
for (const e of [
  base('project.declared', { name: 'Example', root: ROOT }),
  base('project.declared', { name: 'Example', root: ROOT, aliases: ['ex'], commonDir: `${ROOT}/.git`, remotes: [{ name: 'origin', url: 'https://github.com/someone/example.git' }], goals: ['Ship it'] }),
  base('project.updated', { name: 'Example 2' }),
  base('project.updated', { aliases: ['ex', 'sample'], goals: ['Ship it'] }),
  base('project.archived', { archived: true }),
  probe('project.observed', gitData()),
  probe('project.observed', { same: true }),
  probe('project.observed', { anything: 1 }, { ev: { class: 'inferred', source: 'windows', at: T } }),
  probe('project.probe_failed', { error: 'git timed out after 5 s' }),
]) assert.deepEqual(validateEvent(e), { ok: true, event: e }, `${e.type} ${JSON.stringify(e.data).slice(0, 60)}`);

bad(base('decision.made', {}), /type/, 'a kind of event this version does not write');
bad(base('project.updated', { name: 'x' }, { ev: { class: 'stale', source: 's', at: T } }), /class/, 'stale can not be written');
bad({ ...base('project.updated', { name: 'x' }), extra: 1 }, /extra/, 'an unknown field on the event');
bad(base('project.updated', { name: 'x' }, { ev: { class: 'operator', source: 's', at: T, mood: 'fine' } }), /mood/, 'an unknown field on the evidence');
bad(base('project.updated', { name: 'x', colour: 'blue' }), /colour/, 'an unknown field in the data');
bad(base('project.updated', { name: 'x' }, { ev: { class: 'operator', at: T } }), /source/, 'evidence without a source');
bad(base('project.updated', {}), /name, aliases or goals/, 'an update that changes nothing');
bad(base('project.updated', { goals: ['g'.repeat(301)] }), /300/, 'a goal over 300 characters');
bad(base('project.declared', { name: 'Example', root: 'work/example' }), /root/, 'a root that is not a full path');
bad(base('project.declared', { name: '', root: ROOT }), /name/, 'no name');
bad(base('project.declared', { name: 'x', root: ROOT }, { project: 'jarvis' }), /project/, 'a project id that was not minted');
bad(base('project.declared', { name: 'x', root: ROOT }, { actor: { kind: 'robot', id: 'x' } }), /actor/, 'an unknown kind of actor');
bad(base('project.declared', { name: 'x', root: ROOT }, { v: 2 }), /version/, 'another version');
bad(probe('project.observed', { ...gitData(), worktrees: [wt('zz')] }), /head/, 'a head that is not a commit id');
bad(probe('project.observed', { ...gitData(), files: ['secret.txt'] }), /files/, 'file names are never part of an observation');
bad(probe('project.observed', { ...gitData(), worktrees: Array.from({ length: 60 }, (_, i) => wt(undefined, { path: `${ROOT}/${'w'.repeat(180)}${i}` })) }), /worktrees|8192/, 'more than fits');
assert.equal(validateEvent(null).ok, false);
assert.equal(validateEvent([]).ok, false);

// ---- how the state is worked out: one step at a time ----
{
  const s = emptyState();
  applyEvent(s, base('project.declared', { name: 'Example', root: ROOT, aliases: ['ex'] }));
  assert.deepEqual(s.projects[P].roots, [{ path: ROOT, role: 'main' }]);
  assert.deepEqual(s.projects[P].declared, { class: 'operator', source: 'trusted-press' });

  // A second declaration for the same id is refused, not merged.
  applyEvent(s, base('project.declared', { name: 'Other', root: ROOT }));
  assert.equal(s.projects[P].name, 'Example');
  assert.equal(s.counts.rejected, 1);
  assert.match(s.rejected[0].why, /already/);

  // Its name and goals are the operator's: a probe or an agent can not change them.
  applyEvent(s, probe('project.updated', { name: 'Renamed by a probe' }));
  assert.equal(s.projects[P].name, 'Example', 'a probe does not rename a project');
  assert.equal(s.counts.rejected, 2);
  assert.match(s.rejected[1].why, /operator/);
  applyEvent(s, base('project.updated', { name: 'Example 2', goals: ['Ship it'] }));
  assert.equal(s.projects[P].name, 'Example 2');
  assert.deepEqual(s.projects[P].goals, ['Ship it']);
  assert.deepEqual(s.projects[P].aliases, ['ex'], 'what the update did not name is left alone');

  // An event for a project nobody declared is refused.
  applyEvent(s, probe('project.observed', gitData(), { project: 'p_zzzzzzzz' }));
  assert.equal(s.counts.rejected, 3);
  assert.match(s.rejected[2].why, /no such project/);

  applyEvent(s, base('project.archived', { archived: true }));
  assert.equal(s.projects[P].archived, true);
  assert.equal(s.counts.events, 6, 'every event read is counted, applied or not');
}

// ---- how old a fact is: stale is worked out, with the time-to-live of where it came from ----
assert.deepEqual(freshness('git', T, T + 14 * 60_000), { ageMs: 14 * 60_000, stale: false });
assert.deepEqual(freshness('git', T, T + 16 * 60_000), { ageMs: 16 * 60_000, stale: true });
assert.deepEqual(freshness('git', T, T - 5), { ageMs: 0, stale: false }, 'a clock that went backwards is not a negative age');

// ---- on disk ----
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ledger-schema-'));
try {
  const where = path.join(dir, 'ledger');
  let now = T;
  const led = createLedger({ dir: where, now: () => now, scrub: (s) => scrubAuditText(s, 20_000) });
  assert.ok(!fs.existsSync(where), 'making a ledger writes nothing');
  assert.deepEqual(led.projects(), [], 'and reading an empty one writes nothing either');
  assert.ok(!fs.existsSync(where));

  // append fills in the version, the id and the times.
  const e = led.append({ actor: { kind: 'operator', id: 'press' }, type: 'project.declared', project: P, ev: { class: 'operator', source: 'trusted-press' }, data: { name: 'Example', root: ROOT } });
  assert.equal(e.v, 1);
  assert.equal(e.at, T);
  assert.equal(e.ev.at, T);
  const file = path.join(where, 'journal-2026-11.jsonl');
  assert.ok(fs.existsSync(file), `one file a month, named by the event's own time (UTC): ${fs.readdirSync(where)}`);
  assert.equal(fs.readFileSync(file, 'utf8'), `${JSON.stringify(e)}\n`, 'one event, one line');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600, 'the record is private');
    assert.equal(fs.statSync(where).mode & 0o777, 0o700);
  }
  assert.equal(led.projects().length, 1);
  assert.equal(led.projects()[0].name, 'Example');

  // What is refused is not written, and says why.
  const before = fs.readFileSync(file, 'utf8');
  assert.throws(() => led.append({ actor: { kind: 'operator', id: 'press' }, type: 'project.updated', project: P, ev: { class: 'stale', source: 's' }, data: { name: 'x' } }), /Not recorded: .*class/);
  assert.throws(() => led.append({ actor: { kind: 'probe', id: 'git' }, type: 'project.observed', project: P, ev: { class: 'measured', source: 'other' }, data: { blob: 'x'.repeat(9000) } }), /Not recorded: .*8192/);
  assert.equal(fs.readFileSync(file, 'utf8'), before);

  // Nothing secret reaches the file: every event goes through the scrubber as text first.
  led.append({ actor: { kind: 'operator', id: 'press' }, type: 'project.updated', project: P, ev: { class: 'operator', source: 'trusted-press' }, data: { goals: ['Deploy with api_key=sk-abcdefghijklmnop123456 before Friday'] } });
  const text = fs.readFileSync(file, 'utf8');
  assert.ok(!text.includes('sk-abcdefghijklmnop123456'), 'a key in a goal never lands in the record');
  assert.match(led.projects()[0].goals[0], /redacted/);
  assert.throws(() => createLedger({ dir: path.join(dir, 'broken'), scrub: () => 'mangled' }).append({ actor: { kind: 'operator', id: 'press' }, type: 'project.declared', project: P, ev: { class: 'operator', source: 's' }, data: { name: 'x', root: ROOT } }), /Not recorded/);
  assert.throws(() => createLedger({ dir: path.join(dir, 'broken'), scrub: () => { throw new Error('the scrubber broke'); } }).append({ actor: { kind: 'operator', id: 'press' }, type: 'project.declared', project: P, ev: { class: 'operator', source: 's' }, data: { name: 'x', root: ROOT } }), /Not recorded: .*scrub/);
  assert.ok(!fs.existsSync(path.join(dir, 'broken')), 'and what did not survive scrubbing is not written');
  // Scrubbing takes secrets out; it does not tidy. The app's scrubber also squeezes spacing, and a folder whose name
  // has two spaces in a row must stay exactly that folder.
  {
    const odd = createLedger({ dir: path.join(dir, 'odd'), now: () => T, scrub: (s) => scrubAuditText(s, 20_000) });
    const oddRoot = `${ROOT}/two  spaces  here/x`;
    odd.append({ actor: { kind: 'operator', id: 'press' }, type: 'project.declared', project: P, ev: { class: 'operator', source: 'trusted-press' }, data: { name: 'Odd  name', root: oddRoot, goals: ['Keep  the   spacing', 'password: hunter2  and   the rest'] } });
    const got = odd.projects()[0];
    assert.equal(got.roots[0].path, oddRoot, 'a path is never rewritten by the scrubber');
    assert.equal(got.name, 'Odd  name');
    assert.equal(got.goals[0], 'Keep  the   spacing');
    assert.ok(!got.goals[1].includes('hunter2') && /redacted/.test(got.goals[1]), 'where there was a secret, the scrubbed text is what is kept');
  }

  // The next month goes to the next file, and both are read in order.
  now = Date.UTC(2026, 11, 2);
  led.append({ actor: { kind: 'operator', id: 'press' }, type: 'project.updated', project: P, ev: { class: 'operator', source: 'trusted-press' }, data: { name: 'Example in December' } });
  assert.deepEqual(fs.readdirSync(where).sort(), ['journal-2026-11.jsonl', 'journal-2026-12.jsonl']);
  assert.equal(createLedger({ dir: where }).projects()[0].name, 'Example in December', 'a fresh reader gets the same state from the files alone');

  // A clock that jumps back (or an event dated in the past) never writes into an older file: the newest file is the
  // one written to, so the order of the lines stays the order things were recorded in.
  now = T;
  const back = led.append({ actor: { kind: 'operator', id: 'press' }, type: 'project.updated', project: P, ev: { class: 'operator', source: 'trusted-press' }, at: T - 40 * 24 * 3600_000, data: { name: 'Written after the clock went back' } });
  assert.deepEqual(fs.readdirSync(where).sort(), ['journal-2026-11.jsonl', 'journal-2026-12.jsonl'], 'no file for an earlier month appears');
  assert.ok(fs.readFileSync(path.join(where, 'journal-2026-12.jsonl'), 'utf8').endsWith(`${JSON.stringify(back)}\n`), 'it is the last line of the newest file');
  assert.equal(createLedger({ dir: where }).projects()[0].name, 'Written after the clock went back', 'and so it is the last word, as it was when written');
  now = Date.UTC(2026, 11, 2);

  // What a newer version wrote: kept in the file, counted, never applied, and what comes after it still is.
  const later = [
    { ...base('decision.made', { rule: 'continuity' }), id: newId(now + 1) },
    { ...base('project.updated', { name: 'x' }), v: 2, id: newId(now + 2) },
    { ...base('project.updated', { name: 'After the unknown ones' }), id: newId(now + 3), at: now + 3 },
  ];
  fs.appendFileSync(path.join(where, 'journal-2026-12.jsonl'), later.map((x) => `${JSON.stringify(x)}\n`).join(''));
  const fresh = createLedger({ dir: where });
  assert.equal(fresh.projects()[0].name, 'After the unknown ones');
  const h = fresh.health();
  assert.equal(h.unknown, 2, 'two events of a kind or version this one does not know');
  assert.equal(h.badLines, 0, 'and none of them is damage');
  assert.equal(led.projects()[0].name, 'After the unknown ones', 'a reader that was already open sees what another writer added');

  // Archived projects are off the list, and still on record.
  led.append({ actor: { kind: 'operator', id: 'press' }, type: 'project.archived', project: P, ev: { class: 'operator', source: 'trusted-press' }, data: { archived: true } });
  assert.deepEqual(led.projects(), []);
  assert.equal(led.projects({ archived: true }).length, 1);

  // What a caller is handed is a copy: changing it changes nothing on record.
  led.projects({ archived: true })[0].name = 'scribbled';
  assert.equal(led.projects({ archived: true })[0].name, 'After the unknown ones');
  console.log('ledger schema tests: passed');
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
