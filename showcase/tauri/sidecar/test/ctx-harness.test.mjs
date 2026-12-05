// CTX P0 harness proof on synthetic data: harvest is read-only/redacting, H0 reconstructs usage,
// and T7 reports only the calibrated old-policy half (the new policy is pending in P1).
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-harness-'));
const run = (file, args) => execFileSync(process.execPath, [path.join(root, 'test', 'ctx', file), ...args], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
const assertHarvestRefusal = (args) => assert.throws(
  () => run('harvest.mjs', args),
  (err) => {
    assert.match(String(err.stderr), /refuses --out inside --data/);
    return true;
  },
  'harvest refuses --out inside --data',
);
const hashTree = (dir) => {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) out.push(`${path.relative(dir, p)}:${createHash('sha256').update(fs.readFileSync(p)).digest('hex')}`);
    }
  };
  if (fs.existsSync(dir)) walk(dir);
  return JSON.stringify(out);
};

try {
  const data = path.join(tmp, 'synthetic-home', 'Jarvis', 'Data');
  run('mksynth.mjs', ['--data', data]);
  const before = hashTree(data);
  assertHarvestRefusal(['--data', data, '--out', path.join(data, 'inside-replay')]);
  const dataLink = path.join(tmp, 'data-link');
  fs.symlinkSync(data, dataLink, process.platform === 'win32' ? 'junction' : 'dir');
  assertHarvestRefusal(['--data', data, '--out', path.join(dataLink, 'inside-via-junction')]);
  assertHarvestRefusal(['--data', dataLink, '--out', path.join(data, 'inside-real-data')]);
  const replay = path.join(tmp, 'replay');
  const harvestOut = run('harvest.mjs', ['--data', data, '--out', replay, '--days', '14']);
  assert.equal(hashTree(data), before, 'harvest left the synthetic Data folder byte-identical');
  assert.ok(fs.existsSync(path.join(replay, 'turns.jsonl')), 'harvest wrote turns.jsonl');
  assert.ok(fs.existsSync(path.join(replay, 'claude-events.jsonl')), 'harvest wrote normalized Claude events');
  assert.ok(fs.existsSync(path.join(replay, 'store', 'memory.json')), 'harvest copied the redacted store');
  const harvestedText = fs.readFileSync(path.join(replay, 'turns.jsonl'), 'utf8') + fs.readFileSync(path.join(replay, 'store', 'memory.json'), 'utf8');
  assert.equal(harvestedText.includes('sk-test-secret-123456789'), false, 'secret-looking text is redacted');
  assert.ok(/turns=2/.test(harvestOut), 'harvest reports two synthetic user turns');

  const h0out = run('breakdown.mjs', ['--replay', replay]);
  assert.ok(/H0 pass/.test(h0out), `H0 passes on synthetic data: ${h0out}`);
  const breakdown = JSON.parse(fs.readFileSync(path.join(replay, 'breakdown.json'), 'utf8'));
  assert.equal(breakdown.pass, true);
  assert.ok(Math.abs(breakdown.maxRelativeError) <= 0.10, 'usage reconstruction within ±10%');

  const t7out = run('replay.mjs', ['--tokens', '--replay', replay]);
  assert.ok(/T7 calibration pass/.test(t7out), `T7 calibration passes: ${t7out}`);
  const t7 = JSON.parse(fs.readFileSync(path.join(replay, 'replay-tokens.json'), 'utf8'));
  assert.equal(t7.calibration.pass, true);
  assert.equal(t7.newPolicy.status, 'pending', 'P1 half is honestly pending, never a fake pass');
  console.log('ctx harness synthetic proof: passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
