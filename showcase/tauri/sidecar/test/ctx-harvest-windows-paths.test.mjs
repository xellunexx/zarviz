// Windows extended-length and UNC output paths must hit the same harvest containment guard as ordinary paths.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const harvest = path.join(here, 'ctx', 'harvest.mjs');

if (process.platform !== 'win32') {
  console.log('ctx harvest Windows paths: skipped');
} else {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-harvest-paths-'));
  try {
    const data = path.join(tmp, 'Data');
    fs.mkdirSync(data, { recursive: true });
    fs.writeFileSync(path.join(data, 'memory.json'), '{"version":1,"facts":[],"commitments":[]}\n');
    const runHarvest = (outArg) => spawnSync(process.execPath, [harvest, '--data', data, '--out', outArg], { encoding: 'utf8' });
    const firstLine = (text) => String(text ?? '').split(/\r?\n/).filter(Boolean)[0] ?? '';
    const assertRefusal = (name, outArg) => {
      const r = runHarvest(outArg);
      assert.equal(r.status, 1, `${name}: expected refusal exit 1, got ${r.status}; first stderr: ${firstLine(r.stderr)}`);
      assert.match(r.stderr, /refuses --out inside --data/, `${name}: expected the containment refusal, got: ${firstLine(r.stderr)}`);
      assert.equal(fs.existsSync(outArg), false, `${name}: refused output must not be created`);
    };
    const asExtendedDrive = (p) => `\\\\?\\${p}`;
    const asLocalUnc = (p) => {
      const match = /^([A-Za-z]):[\\/](.+)$/.exec(p);
      assert.ok(match, `test setup needs a drive-letter path, got ${p}`);
      return `\\\\localhost\\${match[1].toUpperCase()}$\\${match[2]}`;
    };
    const asExtendedUnc = (p) => `\\\\?\\UNC\\${p.slice(2)}`;

    assertRefusal('extended-length inside data', `${asExtendedDrive(data)}\\inside-extended`);
    assertRefusal('UNC localhost inside data', `${asLocalUnc(data)}\\inside-unc`);
    assertRefusal('extended-length UNC localhost inside data', `${asExtendedUnc(asLocalUnc(data))}\\inside-extended-unc`);

    const outside = asExtendedDrive(path.join(tmp, 'outside-extended', 'replay'));
    const outsideRun = runHarvest(outside);
    assert.equal(outsideRun.status, 0, `extended-length outside data: expected exit 0, got ${outsideRun.status}; first stderr: ${firstLine(outsideRun.stderr)}`);
    assert.ok(fs.existsSync(outside), 'extended-length outside data is allowed');
    console.log('ctx harvest Windows paths: passed');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}
