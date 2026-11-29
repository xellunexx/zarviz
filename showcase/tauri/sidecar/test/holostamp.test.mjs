// The hologram renderer's bundle (showcase/holo/bundle.mjs) and the build stamp that keeps an old bundle from drawing
// for a newer Jarvis ("nothing on my screen" in jarvis-live was a stale bundle). Run: npm test
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { OWN_BUILD, checkStamp } from '../holo/stamp.mjs';

assert.deepEqual(checkStamp('abc-1', 'abc-1'), { ok: true, why: null });
assert.equal(checkStamp('abc-1', 'dev').ok, true, 'tests and unbundled runs');
assert.match(checkStamp('old-1', 'new-2').why, /from another build \(seen old-1, expected new-2\)\. Rebuild Jarvis \(start-jarvis\.ps1 -Build\)\./);
assert.equal(checkStamp(null, 'new-2').ok, false, 'no word from the overlay yet');
assert.match(checkStamp(null, 'new-2').why, /hasn't said which build/);
assert.equal(OWN_BUILD, 'dev', 'unbundled, the sidecar is a dev build');

const holo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../holo');
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'holo-bundle-'));
try {
  execFileSync(process.execPath, [path.join(holo, 'bundle.mjs'), out, 'test-1'], { stdio: 'pipe' });
  const js = fs.readFileSync(path.join(out, 'holo.js'), 'utf8');
  assert.match(js, /test-1/, 'the stamp is inside the bundle');
  assert.match(js, /Jarvis\.holo/, 'it puts itself on window.Jarvis');
  assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'stamp.json'), 'utf8')).build, 'test-1');
  assert.ok(fs.existsSync(path.join(out, 'decoders', 'draco_decoder.wasm')), 'Draco decoder shipped, never fetched');
} finally { fs.rmSync(out, { recursive: true, force: true }); }
console.log('holostamp ok');
