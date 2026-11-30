// Project knowledge cache tests: map generation, incremental section invalidation, zero secrets, machine-local path.
// Run: node showcase/tauri/sidecar/test/projectmap.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createProjectMap, PROJECT_MAP_VERSION } from '../projectmap.mjs';

const T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-pmap-')));
process.on('exit', () => fs.rmSync(T, { recursive: true, force: true }));

const HOME = path.join(T, 'home');
const REPO = path.join(T, 'repo');
const SIDECAR = path.join(REPO, 'showcase', 'tauri', 'sidecar');
const SRC_TAURI = path.join(REPO, 'showcase', 'tauri', 'src-tauri');
const HANDS_WIN = path.join(SRC_TAURI, 'hands-win');
const DATA = path.join(HOME, 'Jarvis', 'Data');
const LOGS = path.join(DATA, 'logs');
const DUMPS = path.join(T, 'CrashDumps');
const CACHE = path.join(DATA, 'cache', 'project-map.json');

for (const d of [
  path.join(SIDECAR, 'test'),
  path.join(HANDS_WIN, 'src'),
  path.join(SRC_TAURI, 'target', 'release'),
  path.join(REPO, '.githooks'),
  LOGS,
  DUMPS,
  path.join(HOME, '.gg'),
]) {
  fs.mkdirSync(d, { recursive: true });
}

fs.writeFileSync(path.join(SIDECAR, 'safety.mjs'), 'export const SAFE = "safe";\n');
fs.writeFileSync(path.join(SIDECAR, 'selfedit.mjs'), 'export const X = 1;\n');
fs.writeFileSync(path.join(SIDECAR, 'test', 'safety.test.mjs'), '// tests\n');
fs.writeFileSync(path.join(HANDS_WIN, 'src', 'logic.rs'), '// hands\n');
fs.writeFileSync(path.join(SRC_TAURI, 'target', 'release', 'jarvis.pdb'), 'pdb-bytes');
fs.writeFileSync(path.join(LOGS, '2026-11-29.log'), 'line 1\n');
fs.writeFileSync(path.join(DUMPS, 'jarvis.exe.1234.dmp'), 'dmp-bytes');
// Secret files MUST NEVER have their contents read or cached!
fs.writeFileSync(path.join(DATA, 'secrets.json'), JSON.stringify({ apiKey: 'sk-never-read-this-secret-123456' }));
fs.writeFileSync(path.join(HOME, '.gg', 'auth.json'), JSON.stringify({ token: 'ghp_never_leak_this_token_1234567890' }));
fs.writeFileSync(path.join(DATA, 'settings.json'), JSON.stringify({ provider: 'devin' }));

let clock = 1_700_000_000_000;
const makeMap = () => createProjectMap({
  cacheFile: CACHE,
  repoRoot: REPO,
  dataDir: DATA,
  workdir: path.join(HOME, 'Jarvis'),
  home: HOME,
  crashDumpDirs: [DUMPS],
  now: () => clock,
});

// 1. Cold build populates all required sections & writes machine-local cache outside repo
const pm = makeMap();
const data = pm.ensureReady();
assert.equal(data.version, PROJECT_MAP_VERSION);
assert.equal(data.roots.repo, REPO);
assert.equal(data.safetyArchitecture.safetyPolicy.exists, true);
assert.equal(typeof data.safetyArchitecture.safetyPolicy.sha256, 'string');
assert.equal(data.helperBinaries.jarvisReleasePdb.exists, true);
assert.equal(data.logs.latestActivityLog.name, '2026-11-29.log');
assert.equal(data.crashDumps.count, 1);
assert.equal(data.crashDumps.dumps[0].jarvisRelated, true);
assert.ok(data.boundaries.sacredNoTouch.length >= 4);
assert.ok(data.commands.safetyTests.cmd.includes('safety.test.mjs'));
assert.ok(fs.existsSync(CACHE), 'cache created under DATA/cache');
assert.ok(!CACHE.startsWith(REPO), 'machine-local cache is NOT inside repo');

// 2. Zero secrets in cache file!
const raw = fs.readFileSync(CACHE, 'utf8');
assert.ok(!raw.includes('sk-never-read-this-secret-123456'), 'secrets.json contents never in cache');
assert.ok(!raw.includes('ghp_never_leak_this_token_1234567890'), 'auth.json contents never in cache');

// 3. Reload from disk -> warm cache hit with ZERO rebuilds
const pm2 = makeMap();
pm2.ensureReady();
assert.equal(pm2.getStats().hits, 1, 'warm reload hits cache directly');
assert.equal(pm2.getStats().fullRebuilds, 0);
assert.equal(pm2.getStats().sectionRebuilds, 0);

// 4. Incremental invalidation: adding a new dated log rebuilds ONLY the logs section (1 section rebuild, 0 full rebuilds!)
clock += 5000;
fs.writeFileSync(path.join(LOGS, '2026-11-30.log'), 'fresh log line\n');
const updated = pm2.get();
assert.equal(updated.logs.latestActivityLog.name, '2026-11-30.log');
assert.equal(pm2.getStats().sectionRebuilds, 1, 'only 1 section (logs) rebuilt incrementally');
assert.equal(pm2.getStats().fullRebuilds, 0, 'no full rebuild needed');

// Subsequent read with no changes -> pure cache hit
pm2.get();
assert.equal(pm2.getStats().hits, 2);

// 5. Changing safety.mjs invalidates safetyArchitecture section and updates its sha256 hash
const oldHash = updated.safetyArchitecture.safetyPolicy.sha256;
clock += 5000;
fs.writeFileSync(path.join(SIDECAR, 'safety.mjs'), 'export const SAFE = "safe"; // modified\n');
const updated2 = pm2.get();
assert.notEqual(updated2.safetyArchitecture.safetyPolicy.sha256, oldHash, 'safetyPolicy hash refreshed on change');
assert.equal(pm2.getStats().sectionRebuilds, 2, 'only safetyArchitecture rebuilt');

// 6. Query lookups & prompt summary
assert.ok(pm2.lookup({ query: 'safety' }).safetyArchitecture.safetyPolicy.exists);
assert.equal(pm2.lookup({ section: 'dumps' }).crashDumps.count, 1);
const summary = pm2.promptSummary();
assert.match(summary, /Jarvis project map/);
assert.match(summary, /safety\.mjs/);
assert.match(summary, /jarvis\.pdb/);

console.log('projectmap tests: passed');
