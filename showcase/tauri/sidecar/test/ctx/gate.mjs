// CTX P0 gate: runs the built checks, records honestly pending future tests, writes test/ctx/out/ctx-gate.json,
// and exits 1 on any real failure. `npm test` is included by default for S8; use --skip-npm only for iteration.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, writeJson } from './lib.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const args = parseArgs();
const outFile = path.join(here, 'out', 'ctx-gate.json');
// Node resolves the npm shim itself here; spelling npm.cmd explicitly fails with EINVAL on Windows.
const npmCmd = 'npm';
const run = (id, cmd, argv, timeout = 120000) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), `ctx-gate-${id.toLowerCase()}-`));
  const r = spawnSync(cmd, argv, { cwd: root, encoding: 'utf8', timeout, env: { ...process.env, HOME: home, USERPROFILE: home, CTX_GATE_CHILD: '1' } });
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 3 });
  return {
    id,
    command: [cmd, ...argv].join(' '),
    exit: r.status ?? (r.error ? 1 : 0),
    stdout: (r.stdout ?? '').trim().slice(-4000),
    stderr: (r.stderr ?? '').trim().slice(-4000),
    error: r.error ? String(r.error.message ?? r.error) : null,
  };
};

const results = [];
results.push(run('G01', process.execPath, [path.join(root, 'test', 'ctx-golden.test.mjs'), '--only', 'G01']));
results.push(run('G02', process.execPath, [path.join(root, 'test', 'ctx-golden.test.mjs'), '--only', 'G02']));
results.push(run('G05', process.execPath, [path.join(root, 'test', 'ctx-golden.test.mjs'), '--only', 'G05']));
results.push(run('S7', process.execPath, [path.join(root, 'test', 'ctx-safety.test.mjs')]));
results.push(run('H0-T7-synthetic', process.execPath, [path.join(root, 'test', 'ctx-harness.test.mjs')], 180000));
if (!args['skip-npm']) results.push(run('S8-npm-test', npmCmd, ['test'], 15 * 60_000));

const pending = [
  ['G01-live', 'real model behaviour probe; live.mjs reports pending and makes no fake pass'],
  ['G03-G11', 'full Working/Recall/Deep layers are P1/P2'],
  ['N01-N06/R1-R5', 'n-gram trigger and replay labelling are P2'],
  ['T1-T6/T8-T9', 'token budgets beyond P0 calibration are P1/P2'],
  ['D1-D4', 'decay/promotion is P5'],
  ['S1-S6', 'full trust safety matrix is P1/P2'],
  ['P1-P5', 'speed/live latency gates are P1/P2'],
].map(([id, reason]) => ({ id, status: 'pending', reason }));

const failed = results.filter((r) => r.exit !== 0);
const report = {
  at: new Date().toISOString(),
  status: failed.length ? 'fail' : 'pass',
  results: results.map((r) => ({ ...r, status: r.exit === 0 ? 'pass' : 'fail' })),
  pending,
  failed: failed.map((r) => r.id),
};
writeJson(outFile, report);
for (const r of results) console.log(`${r.exit === 0 ? 'pass' : 'FAIL'} ${r.id} exit=${r.exit}`);
for (const p of pending) console.log(`pending ${p.id}: ${p.reason}`);
console.log(`ctx gate ${report.status}: ${outFile}`);
if (failed.length) process.exit(1);
