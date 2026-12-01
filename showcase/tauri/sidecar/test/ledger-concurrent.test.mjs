// The project ledger under several writers at once (ledger.mjs): 8 processes append to one journal at the same time,
// some of their lines as long as a line may be. Nothing is lost, nothing is torn, and every reader ends with the
// same state. Jarvis's other state files do not survive this (measured before the ledger was built: of 1,200 updates
// by 4 processes, 106 to 376 survived, depending on how the file was written).
// Run: npm test
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { LEDGER_VERSION, MAX_LINE_BYTES, createLedger, newId } from '../ledger.mjs';

const WRITERS = 8, EACH = 150, T = 1_796_000_000_000;
const ROOT = process.platform === 'win32' ? 'C:/work/example' : '/work/example';
const projectOf = (k) => `p_writer0${k}`;

if (process.argv[2] === '--writer') {
  const dir = process.argv[3], k = Number(process.argv[4]);
  const led = createLedger({ dir });
  led.append({ actor: { kind: 'operator', id: 'test' }, type: 'project.declared', project: projectOf(k), ev: { class: 'operator', source: 'test' }, data: { name: `Writer ${k}`, root: ROOT } });
  for (let n = 0; n < EACH; n++) {
    const e = { v: LEDGER_VERSION, id: newId(T + n), at: T + n, actor: { kind: 'probe', id: `w${k}` }, type: 'project.observed', project: projectOf(k), ev: { class: 'measured', source: 'count', at: T + n }, data: { w: k, n, pad: '' } };
    // Every fifth line is exactly as long as a line may be, newline included.
    if (n % 5 === 0) e.data.pad = 'x'.repeat(MAX_LINE_BYTES - 1 - Buffer.byteLength(JSON.stringify(e)));
    led.append(e);
  }
  process.exit(0);
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ledger-many-'));
try {
  const where = path.join(dir, 'ledger');
  const codes = await Promise.all(Array.from({ length: WRITERS }, (_, k) => new Promise((resolve) => {
    fork(fileURLToPath(import.meta.url), ['--writer', where, String(k)], { stdio: 'inherit' }).on('exit', resolve);
  })));
  assert.deepEqual(codes, Array(WRITERS).fill(0), 'every writer finished without an error');

  // The file itself: every line is one whole event, and each writer's every event is there exactly once.
  const lines = fs.readdirSync(where).filter((f) => f.endsWith('.jsonl')).flatMap((f) => fs.readFileSync(path.join(where, f), 'utf8').split('\n').filter(Boolean));
  assert.equal(lines.length, WRITERS + WRITERS * EACH, 'no line lost, none doubled');
  const seen = new Set();
  let longest = 0;
  for (const line of lines) {
    const e = JSON.parse(line); // throws on a torn line
    longest = Math.max(longest, Buffer.byteLength(line) + 1);
    if (e.type === 'project.observed') seen.add(`${e.data.w}:${e.data.n}`);
  }
  assert.equal(seen.size, WRITERS * EACH, 'every (writer, number) is on record');
  assert.equal(longest, MAX_LINE_BYTES, 'lines of the full allowed length were among them');

  // And the state any reader works out from it.
  const led = createLedger({ dir: where });
  const h = led.health();
  assert.equal(h.events, WRITERS + WRITERS * EACH);
  assert.equal(h.badLines, 0, 'no damaged line');
  assert.equal(h.rejected, 0);
  assert.equal(h.late, 0, "each writer's own events arrived in its own order");
  const ps = led.projects();
  assert.equal(ps.length, WRITERS);
  for (const p of ps) assert.equal(p.observed.count.data.n, EACH - 1, `${p.name}: its last event is the one that stands`);
  console.log(`ledger concurrent tests: passed (${WRITERS} writers, ${lines.length} events)`);
} finally {
  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
}
