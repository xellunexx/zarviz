// The project ledger after damage (ledger.mjs): a crash in the middle of a write, garbage in the file, a hand edit,
// a broken or out-of-date snapshot, a lock left behind. Each costs at most the one line that was damaged; the rest
// is read, and the record says what it skipped. (Measured before this was built: one torn agent record hid every
// agent after it, 4 on disk and 1 loaded.)
// Run: npm test
import assert from 'node:assert/strict';
import { fork, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLedger } from '../ledger.mjs';

const T = 1_796_000_000_000, P = 'p_abc12345', Q = 'p_def67890';
const ROOT = process.platform === 'win32' ? 'C:/work/example' : '/work/example';
const declare = (led, project, name) => led.append({ actor: { kind: 'operator', id: 'press' }, type: 'project.declared', project, ev: { class: 'operator', source: 'trusted-press' }, data: { name, root: ROOT } });
const rename = (led, project, name) => led.append({ actor: { kind: 'operator', id: 'press' }, type: 'project.updated', project, ev: { class: 'operator', source: 'trusted-press' }, data: { name } });
const names = (led) => led.projects().map((p) => p.name).sort();

// A second process: writes a snapshot, records one more event, and is killed before it can do anything else.
if (process.argv[2] === '--killed') {
  const led = createLedger({ dir: process.argv[3], now: () => T });
  declare(led, P, 'Before the snapshot');
  assert.equal(await led.saveSnapshot(), true);
  rename(led, P, 'After the snapshot, before the kill');
  process.kill(process.pid, 'SIGKILL');
  await new Promise(() => {});
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ledger-recovery-'));
const fresh = (name) => path.join(dir, name);
try {
  // ---- a crash in the middle of an append: the last line cut at every byte ----
  {
    const where = fresh('torn');
    const led = createLedger({ dir: where, now: () => T });
    declare(led, P, 'One');
    declare(led, Q, 'Two');
    const last = rename(led, Q, 'Two, renamed');
    const file = path.join(where, 'journal-2026-11.jsonl');
    const whole = fs.readFileSync(file, 'utf8'), lastLine = `${JSON.stringify(last)}\n`;
    const kept = whole.slice(0, whole.length - lastLine.length);
    for (let cut = 1; cut < lastLine.length; cut++) {
      fs.writeFileSync(file, kept + lastLine.slice(0, cut));
      const a = createLedger({ dir: where, now: () => T });
      assert.deepEqual(names(a), ['One', 'Two'], `cut at ${cut}: everything before the torn line is read`);
      assert.equal(a.health().badLines, 0, `cut at ${cut}: a line still being written is not damage yet`);
      // The next write starts on a line of its own, so it is not glued to the torn one.
      rename(a, P, 'One, after the crash');
      const b = createLedger({ dir: where, now: () => T });
      const wholeButForItsNewline = cut === lastLine.length - 1;
      assert.deepEqual(names(b), wholeButForItsNewline ? ['One, after the crash', 'Two, renamed'] : ['One, after the crash', 'Two'], `cut at ${cut}: the event written after the crash is read`);
      assert.equal(b.health().badLines, wholeButForItsNewline ? 0 : 1, `cut at ${cut}: the torn line is the only one lost, and it is counted`);
      assert.ok(fs.readFileSync(file, 'utf8').endsWith('\n'));
    }
  }

  // ---- garbage and a hand-written line in the middle ----
  {
    const where = fresh('garbage');
    const led = createLedger({ dir: where, now: () => T });
    declare(led, P, 'One');
    const file = path.join(where, 'journal-2026-11.jsonl');
    const byHand = { v: 1, id: 'handwritten01', at: T + 1, actor: { kind: 'operator', id: 'by-hand' }, type: 'project.updated', project: P, ev: { class: 'operator', source: 'hand-edit', at: T + 1 }, data: { name: 'One, renamed by hand' } };
    fs.appendFileSync(file, `\u0000\u0000 not json at all\n{"v":1}\n[1,2,3]\n\n   \n${JSON.stringify(byHand)}\r\n`);
    declare(led, Q, 'Two');
    const logged = [];
    const a = createLedger({ dir: where, log: (kind, data) => logged.push([kind, data]) });
    assert.deepEqual(names(a), ['One, renamed by hand', 'Two'], 'a valid line written by hand counts, and so does what follows the garbage');
    const h = a.health();
    assert.equal(h.badLines, 3, 'three damaged lines; empty lines are not damage');
    assert.deepEqual(h.bad.map((b) => b.why), ['not JSON', 'id is missing', 'not an event']);
    assert.ok(h.bad.every((b) => b.file === 'journal-2026-11.jsonl' && Number.isInteger(b.offset) && b.offset > 0), 'each with where it is');
    assert.equal(logged.filter(([kind]) => kind === 'ledger_bad_line').length, 3, 'and each is logged once');
    a.projects(); a.health();
    assert.equal(logged.length, 3, 'reading again does not report them again');
  }

  // ---- the snapshot is a cache: used when it matches the journal, ignored when it does not ----
  {
    const where = fresh('snapshot');
    const led = createLedger({ dir: where, now: () => T });
    declare(led, P, 'One');
    assert.equal(led.health().snapshot, 'none');
    assert.equal(await led.saveSnapshot(), true);
    const snap = path.join(where, 'snapshot.json'), file = path.join(where, 'journal-2026-11.jsonl');
    assert.ok(fs.existsSync(snap));
    assert.ok(!fs.existsSync(path.join(where, 'ledger.lock')), 'the lock is gone once the snapshot is written');
    assert.deepEqual(fs.readdirSync(where).filter((f) => f.endsWith('.tmp')), [], 'and no temporary file is left');

    let a = createLedger({ dir: where });
    assert.deepEqual(names(a), ['One']);
    assert.equal(a.health().snapshot, 'used');

    // Older than the journal: used, and caught up from where it stops.
    declare(led, Q, 'Two');
    a = createLedger({ dir: where });
    assert.deepEqual(names(a), ['One', 'Two']);
    assert.equal(a.health().snapshot, 'used');
    assert.equal(a.health().events, 2);

    // Not readable at all.
    const good = fs.readFileSync(snap, 'utf8');
    fs.writeFileSync(snap, good.slice(0, good.length / 2));
    a = createLedger({ dir: where });
    assert.deepEqual(names(a), ['One', 'Two'], 'a broken snapshot costs nothing: the journal is read instead');
    assert.equal(a.health().snapshot, 'ignored');

    // Its state changed by hand.
    fs.writeFileSync(snap, good.replace('"name":"One"', '"name":"Eve"'));
    a = createLedger({ dir: where });
    assert.deepEqual(names(a), ['One', 'Two'], 'a snapshot edited by hand is not believed');
    assert.equal(a.health().snapshot, 'ignored');

    // The journal changed under it (a line edited by hand, same length): the snapshot no longer describes it.
    fs.writeFileSync(snap, good);
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"name":"One"', '"name":"Uno"'));
    a = createLedger({ dir: where });
    assert.deepEqual(names(a), ['Two', 'Uno'], 'the journal is the truth, not the snapshot');
    assert.equal(a.health().snapshot, 'ignored');

    // A journal that got shorter while a reader had it open: read again from the start.
    const logged = [];
    const b = createLedger({ dir: where, log: (kind, data) => logged.push([kind, data]) });
    assert.deepEqual(names(b), ['Two', 'Uno']);
    fs.writeFileSync(file, `${fs.readFileSync(file, 'utf8').split('\n')[0]}\n`);
    assert.deepEqual(names(b), ['Uno']);
    assert.deepEqual(logged.filter(([kind]) => kind === 'ledger_refold').map(([, d]) => d.why), ['a journal file got shorter']);
  }

  // ---- killed between an append and the next snapshot ----
  {
    const where = fresh('killed');
    const child = fork(fileURLToPath(import.meta.url), ['--killed', where], { stdio: 'inherit' });
    const [code, signal] = await new Promise((resolve) => child.on('exit', (c, s) => resolve([c, s])));
    assert.ok(signal === 'SIGKILL' || code !== 0, `the writer was killed, it did not finish (${code}, ${signal})`);
    const a = createLedger({ dir: where });
    assert.deepEqual(names(a), ['After the snapshot, before the kill'], 'what it recorded before it died is there');
    assert.equal(a.health().snapshot, 'used', 'from the older snapshot plus the journal after it');
    assert.equal(a.health().badLines, 0);
  }

  // ---- the lock on the snapshot: a live holder is respected, one that is gone is not waited for ----
  {
    const where = fresh('lock');
    const led = createLedger({ dir: where, now: () => T });
    declare(led, P, 'One');
    const lock = path.join(where, 'ledger.lock'), snap = path.join(where, 'snapshot.json');
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() }));
    assert.equal(await led.saveSnapshot(), false, 'someone alive holds it and took it just now: not ours to write');
    assert.ok(!fs.existsSync(snap));
    assert.ok(fs.existsSync(lock), "and their lock is left alone");

    const gone = spawnSync(process.execPath, ['-e', 'process.exit(0)']).pid;
    fs.writeFileSync(lock, JSON.stringify({ pid: gone, at: Date.now() }));
    assert.equal(await led.saveSnapshot(), true, 'the holder is gone: its lock is taken over');
    fs.rmSync(snap);

    // A write takes milliseconds, so a lock half a minute old is one its holder never came back for.
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, at: Date.now() - 31_000 }));
    assert.equal(await led.saveSnapshot(), true);
    fs.rmSync(snap);

    fs.writeFileSync(lock, 'not a lock');
    assert.equal(await led.saveSnapshot(), true, 'a lock nobody can read belongs to nobody');
    assert.ok(!fs.existsSync(lock));
    assert.equal(createLedger({ dir: where }).health().snapshot, 'used');
  }
  console.log('ledger recovery tests: passed');
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
