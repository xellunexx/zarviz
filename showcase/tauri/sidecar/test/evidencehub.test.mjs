// The evidence hub (evidencehub.mjs): a vendor's own log as a work signal, attributed to a run from the vendor's files
// alone, read "as of" a moment (so a past moment can be replayed), never guessed when two candidates fit.
// Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { advancedAt, createEvidenceHub, devinCliLogAdapter, stampOf } from '../evidencehub.mjs';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-evidence-')));
try {
  const logDir = path.join(tmp, 'logs');
  fs.mkdirSync(logDir);
  const iso = (ms) => new Date(ms).toISOString().replace(/\.(\d{3})Z$/, '.$1000Z');
  // Windows FILETIME (100 ns since 1601) for a start time, as run.json records processStartTicks.
  const ticks = (ms) => String((BigInt(ms) + 11_644_473_600_000n) * 10_000n);
  const T0 = Date.parse('2026-12-03T07:13:26.000Z');
  const write = (name, lines, mtime) => { const f = path.join(logDir, name); fs.writeFileSync(f, lines.join('\n') + '\n'); if (mtime) fs.utimesSync(f, mtime / 1000, mtime / 1000); return f; };

  // A launcher (pid 30736) that spawned its agent child 374 ms after start; the child (12724) logged from 417 ms on.
  write(`devin_${stampOf(T0)}_30736.log`, [`${iso(T0 + 17)}  INFO chisel: logging initialized`, `${iso(T0 + 374)}  INFO cli_startup: spawned ACP agent child`, `${iso(T0 + 10_000)}  INFO connect_post: close`], T0 + 10_000);
  const childLines = [`${iso(T0 + 417)}  INFO chisel: logging initialized`, `${iso(T0 + 467)}  INFO prepare_acp_server: chisel_server::acp: ACP server PID: 12724`];
  for (let m = 1; m <= 20; m++) childLines.push(`${iso(T0 + m * 60_000)}  INFO tool call ${m}`);
  write(`devin_${stampOf(T0)}_12724.log`, childLines, T0 + 20 * 60_000);
  // An unrelated Devin process (the chat's own) started 40 s later: outside the window, never attributed.
  write(`devin_${stampOf(T0 + 40_000)}_9999.log`, [`${iso(T0 + 40_000)}  INFO chisel: logging initialized`, `${iso(T0 + 40_050)}  INFO ACP server PID: 9999`], T0 + 41_000);

  const meta = { runId: 'devin-20261203-091323-v9rpb', agent: 'devin', provider: 'devin', processId: 30736, processStartTicks: ticks(T0), startedAt: new Date(T0).toISOString() };
  const hub = createEvidenceHub({ adapters: [devinCliLogAdapter({ logDir })] });

  // Live (asOf after every write): the child's log is the newest work signal.
  let r = hub.externalChannels('x', meta, { now: T0 + 21 * 60_000 });
  assert.equal(r.length, 1);
  assert.equal(r[0].channel, 'vendor-log');
  assert.equal(r[0].attribution, 'spawn-correlation');
  assert.deepEqual(r[0].files.sort(), [`devin_${stampOf(T0)}_12724.log`, `devin_${stampOf(T0)}_30736.log`].sort());
  assert.equal(r[0].at, T0 + 20 * 60_000);
  // Replay of a past moment (6 min 16 s in): the last line written at or before it, not the file's later mtime.
  r = hub.externalChannels('x', meta, { now: T0 + 376_000 });
  assert.equal(r[0].at, T0 + 6 * 60_000);

  // Two children that both fit the window: ambiguous, so only the launcher's own log is read (not guessed).
  const T1 = T0 + 3600_000;
  write(`devin_${stampOf(T1)}_40000.log`, [`${iso(T1)}  INFO logging initialized`, `${iso(T1 + 300)}  INFO spawned ACP agent child`], T1 + 1000);
  write(`devin_${stampOf(T1)}_40001.log`, [`${iso(T1 + 400)}  INFO logging initialized`, `${iso(T1 + 450)}  INFO ACP server PID: 40001`], T1 + 9 * 60_000);
  write(`devin_${stampOf(T1)}_40002.log`, [`${iso(T1 + 500)}  INFO logging initialized`, `${iso(T1 + 550)}  INFO ACP server PID: 40002`], T1 + 9 * 60_000);
  const amb = hub.externalChannels('x', { runId: 'amb', agent: 'devin', processId: 40000, processStartTicks: ticks(T1) }, { now: T1 + 10 * 60_000 });
  assert.equal(amb[0].attribution, 'ambiguous-child');
  assert.equal(amb[0].at, T1 + 1000, "only the launcher's log, whose last write was at its start");

  // Not a Devin run, no recorded process, or no log yet: nothing (never a made-up reading).
  assert.deepEqual(hub.externalChannels('x', { runId: 'a', agent: 'agy', processId: 30736, processStartTicks: ticks(T0) }, { now: T0 }), []);
  assert.deepEqual(hub.externalChannels('x', { runId: 'b', agent: 'devin', processStartTicks: ticks(T0) }, { now: T0 }), []);
  assert.deepEqual(hub.externalChannels('x', { runId: 'c', agent: 'devin', processId: 1234, processStartTicks: ticks(T0) }, { now: T0 }), []);
  // An adapter that throws gives nothing for that look, and says so.
  const said = [];
  const bad = createEvidenceHub({ adapters: [{ id: 'boom', applies: () => true, readings: () => { throw new Error('x'); } }], log: (k, d) => said.push([k, d]) });
  assert.deepEqual(bad.externalChannels('x', meta, { now: T0 }), []);
  assert.equal(said[0][0], 'evidence_adapter_error');
  assert.equal(advancedAt(path.join(logDir, 'missing.log'), T0), null);
  console.log('evidencehub tests: passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
