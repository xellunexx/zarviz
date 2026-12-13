// Turbo parallel test runner for Jarvis sidecar (drop-in replacement for test/run.mjs).
// Features:
//   1. Async parallel worker pool (--jobs N / JARVIS_TEST_JOBS, default min(14, max(4, cpus-4))).
//   2. LPT scheduling (longest-running files start at t=0 using persisted timings.json).
//   3. Isolated Phase 2 tail wave (concurrency=1) for load-sensitive timing-budget files.
//   4. Native Node 22+ V8 compile cache (NODE_COMPILE_CACHE) + fast isolated per-file HOME/TMP.
//   5. Conservative per-file transitive ESM dependency-closure PASS cache (--cold / JARVIS_TEST_COLD=1 to bypass).
//   6. Zero bail, buffered per-file output (never interleaved), exact "SUITE: pass/total files passed" contract.
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const sidecarRoot = path.resolve(dir, '..');

// Parse CLI flags: --cold / --no-cache, --jobs N, --filter <substr>, --list-slow
const argv = process.argv.slice(2);
let cold = process.env.JARVIS_TEST_COLD === '1' || process.env.JARVIS_TEST_NO_CACHE === '1';
let jobs = Number(process.env.JARVIS_TEST_JOBS || 0);
let filterSub = '';
for (let i = 0; i < argv.length; i++) {
  if (argv[i] === '--cold' || argv[i] === '--no-cache') cold = true;
  else if (argv[i] === '--jobs' && argv[i + 1]) { jobs = Number(argv[++i]); }
  else if (argv[i].startsWith('--jobs=')) { jobs = Number(argv[i].slice(7)); }
  else if (argv[i] === '--filter' && argv[i + 1]) { filterSub = argv[++i]; }
}
const cpuCount = os.cpus()?.length || 4;
if (!Number.isFinite(jobs) || jobs < 1) {
  jobs = Math.min(10, Math.max(4, Math.floor(cpuCount / 2)));
}
const testTimeoutMs = Number(process.env.JARVIS_TEST_TIMEOUT_MS || 240_000);

// Known load-sensitive timing-budget suites run alone in Phase 2 so CPU contention never flakes ms<=N checks.
// Any test file containing "// @load-sensitive" is also automatically added here.
const DEFAULT_LOAD_SENSITIVE = new Set([
  'codemap.test.mjs',
  'ctx-reconcile.test.mjs',
  'agent-stop-tree.test.mjs',
  'goallock-accept.test.mjs',
  'migrate-unify.test.mjs',
  'ctx-deep.test.mjs',
]);

// Cache & fast temp directories (fastTmpRoot MUST live outside any git repo so git-probe tests see non-git dirs)
const opsBase = process.env.AGENTOPS_ROOT || 'C:\\Users\\ochak\\agentops';
const cacheRoot = process.env.JARVIS_TEST_CACHE_DIR || path.join(opsBase, 'cache', 'jarvis-tests');
const compileCacheDir = process.env.NODE_COMPILE_CACHE || path.join(opsBase, 'cache', 'node-compile');
const homeTmpRoot = process.env.JARVIS_TEST_TMP || os.tmpdir();

for (const d of [cacheRoot, compileCacheDir, homeTmpRoot]) {
  try { fs.mkdirSync(d, { recursive: true }); } catch {}
}

const timingsPath = path.join(cacheRoot, 'timings.json');
let prevTimings = {};
try { prevTimings = JSON.parse(fs.readFileSync(timingsPath, 'utf8')); } catch {}

// Discover all *.test.mjs files
const allFiles = fs.readdirSync(dir)
  .filter((f) => f.endsWith('.test.mjs'))
  .filter((f) => !filterSub || f.includes(filterSub))
  .sort();

// --- Transitive ESM dependency-closure hashing (conservative, Rule I airtight) ---
const fileHashCache = new Map();
const fileTextCache = new Map();
const fileDirectRefsCache = new Map();
const resolveCache = new Map();
const depClosureCache = new Map();

function readFileCached(absPath) {
  let txt = fileTextCache.get(absPath);
  if (txt === undefined) {
    txt = fs.readFileSync(absPath, 'utf8');
    fileTextCache.set(absPath, txt);
  }
  return txt;
}

function hashFileCached(absPath) {
  let h = fileHashCache.get(absPath);
  if (h === undefined) {
    const buf = fs.readFileSync(absPath);
    h = crypto.createHash('sha256').update(buf).digest('hex').slice(0, 16);
    fileHashCache.set(absPath, h);
  }
  return h;
}

const IMPORT_RE = /(?:^|[\r\n;])\s*(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"]([^'"]+)['"]|import\(\s*['"]([^'"]+)['"]\s*\)/g;
const LITERAL_REF_RE = /['"`]([./\\a-zA-Z0-9_-]+\.(?:mjs|js|html|css|json|md|ps1))(?:\?[^'"`]*)?['"`]/g;
const SCAN_RE = /\breaddirSync\s*\([^)]*(?:sidecar|__dirname|\.\.)/i;
const BROAD_FILES = new Set(['codemap.mjs', 'codemap.test.mjs']);
const panelRoot = path.resolve(sidecarRoot, '..', '..', 'panel');
const jarvisWebRoot = path.resolve(sidecarRoot, '..', '..', 'jarvis');

// Broad source hash of all top-level sidecar source files (used ONLY for genuine whole-dir scanners)
let cachedBroadHash = null;
function getBroadSidecarHash() {
  if (cachedBroadHash) return cachedBroadHash;
  const h = crypto.createHash('sha256');
  const pkgPath = path.join(sidecarRoot, 'package.json');
  if (fs.existsSync(pkgPath)) h.update('package.json:' + hashFileCached(pkgPath) + '\n');
  for (const name of fs.readdirSync(sidecarRoot).sort()) {
    if (name.endsWith('.mjs') || name.endsWith('.js') || name.endsWith('.json')) {
      const full = path.join(sidecarRoot, name);
      if (fs.statSync(full).isFile()) {
        h.update(name + ':' + hashFileCached(full) + '\n');
      }
    }
  }
  cachedBroadHash = h.digest('hex').slice(0, 20);
  return cachedBroadHash;
}

function resolveCandidateFile(fromFile, ref) {
  const cacheKey = fromFile + '\0' + ref;
  if (resolveCache.has(cacheKey)) return resolveCache.get(cacheKey);
  const clean = ref.replace(/\\/g, '/');
  if (!clean || clean.includes('://')) { resolveCache.set(cacheKey, null); return null; }
  const isAbs = path.isAbsolute(ref);
  const bases = isAbs
    ? [ref]
    : clean.startsWith('.')
      ? [path.resolve(path.dirname(fromFile), clean)]
      : [
          path.resolve(path.dirname(fromFile), clean),
          path.resolve(sidecarRoot, clean),
          path.resolve(dir, clean),
          path.resolve(panelRoot, clean),
          path.resolve(jarvisWebRoot, clean),
        ];
  const hasExt = /\.[a-z0-9]+$/i.test(clean);
  let found = null;
  for (const b of bases) {
    const candidates = hasExt ? [b] : [b, b + '.mjs', b + '.js', path.join(b, 'index.mjs'), path.join(b, 'index.js')];
    for (const c of candidates) {
      try {
        if (fs.existsSync(c) && fs.statSync(c).isFile()) { found = path.normalize(c); break; }
      } catch {}
    }
    if (found) break;
  }
  resolveCache.set(cacheKey, found);
  return found;
}

function getDirectFileRefs(cur) {
  let cached = fileDirectRefsCache.get(cur);
  if (cached) return cached;
  let needsBroad = BROAD_FILES.has(path.basename(cur));
  const refs = [];
  if (/\.(?:mjs|js)$/i.test(cur)) {
    let txt = '';
    try { txt = readFileCached(cur); } catch { needsBroad = true; }
    if (txt) {
      if (SCAN_RE.test(txt)) needsBroad = true;
      IMPORT_RE.lastIndex = 0;
      let m;
      while ((m = IMPORT_RE.exec(txt)) !== null) {
        const spec = m[1] || m[2];
        if (!spec || !spec.startsWith('.')) continue;
        const target = resolveCandidateFile(cur, spec);
        if (target) refs.push(target);
        else needsBroad = true;
      }
      LITERAL_REF_RE.lastIndex = 0;
      while ((m = LITERAL_REF_RE.exec(txt)) !== null) {
        const target = resolveCandidateFile(cur, m[1]);
        if (target) refs.push(target);
      }
    }
  }
  cached = { refs: [...new Set(refs)], needsBroad };
  fileDirectRefsCache.set(cur, cached);
  return cached;
}

function computeClosure(entryAbs) {
  const visited = new Set();
  const stack = [path.normalize(entryAbs)];
  let needsBroad = false;
  let usesSidekick = false;

  while (stack.length > 0) {
    const cur = stack.pop();
    if (visited.has(cur)) continue;
    visited.add(cur);
    if (path.basename(cur) === 'sidekick.mjs') usesSidekick = true;

    const info = getDirectFileRefs(cur);
    if (info.needsBroad) needsBroad = true;
    for (const r of info.refs) {
      if (!visited.has(r)) stack.push(r);
    }
  }

  return { files: [...visited].sort(), needsBroad, usesSidekick };
}

function computeFileCacheKey(testFileName) {
  const abs = path.join(dir, testFileName);
  let cl = depClosureCache.get(abs);
  if (!cl) {
    cl = computeClosure(abs);
    depClosureCache.set(abs, cl);
  }
  const h = crypto.createHash('sha256');
  h.update(`v=2|node=${process.version}|platform=${process.platform}|arch=${process.arch}|file=${testFileName}\n`);
  const pkgPath = path.join(sidecarRoot, 'package.json');
  if (fs.existsSync(pkgPath)) h.update(`pkg=${hashFileCached(pkgPath)}\n`);
  if (cl.needsBroad) h.update(`broad=${getBroadSidecarHash()}\n`);
  for (const f of cl.files) {
    const rel = path.relative(sidecarRoot, f).replace(/\\/g, '/');
    h.update(`${rel}:${hashFileCached(f)}\n`);
  }
  return h.digest('hex').slice(0, 24);
}

function cacheEntryPath(testFileName, key) {
  const safe = testFileName.replace(/[^a-zA-Z0-9._-]/g, '_');
  return path.join(cacheRoot, 'entries', `${safe}.${key}.ok`);
}

function isLoadSensitive(testFileName) {
  if (DEFAULT_LOAD_SENSITIVE.has(testFileName)) return true;
  try {
    return readFileCached(path.join(dir, testFileName)).includes('@load-sensitive');
  } catch {
    return false;
  }
}

// --- Execute a single test file in its own isolated temp HOME/TMP ---
function runOne(testFileName) {
  return new Promise((resolve) => {
    const t0 = performance.now();
    const tmpHome = fs.mkdtempSync(path.join(homeTmpRoot, 'jarvis-test-'));
    const childEnv = {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      NODE_COMPILE_CACHE: compileCacheDir,
    };

    const chunks = [];
    let timedOut = false;
    const child = spawn(process.execPath, [path.join(dir, testFileName)], {
      cwd: sidecarRoot,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    // Keep desktop/UI/voice responsive under heavy parallel bursts without losing idle throughput.
    if (child.pid && os.constants?.priority?.PRIORITY_BELOW_NORMAL !== undefined) {
      try { os.setPriority(child.pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch {}
    }
    const timer = testTimeoutMs > 0 ? setTimeout(() => {
      timedOut = true;
      try { child.kill('SIGKILL'); } catch {}
    }, testTimeoutMs) : null;
    child.stdout.on('data', (c) => chunks.push(c));
    child.stderr.on('data', (c) => chunks.push(c));
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
      resolve({ file: testFileName, status: 1, ms: Math.round(performance.now() - t0), output: String(err) });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      try { fs.rmSync(tmpHome, { recursive: true, force: true }); } catch {}
      const out = Buffer.concat(chunks).toString('utf8');
      resolve({
        file: testFileName,
        status: timedOut ? 124 : (code ?? 1),
        ms: Math.round(performance.now() - t0),
        output: timedOut ? `${out}\n[run-turbo] TIMEOUT after ${testTimeoutMs}ms\n` : out,
      });
    });
  });
}

const maxHeavy = Math.max(1, Math.min(jobs, Number(process.env.JARVIS_TEST_HEAVY_JOBS || 4)));

async function runPool(queue, concurrency, onDone, heavyCap = concurrency) {
  const pending = [...queue];
  let active = 0;
  let activeHeavy = 0;
  await new Promise((resolve) => {
    function pump() {
      if (pending.length === 0 && active === 0) return resolve();
      while (active < concurrency && pending.length > 0) {
        const pickIdx = pending.findIndex((it) => !it.heavy || activeHeavy < heavyCap);
        if (pickIdx === -1) break;
        const [item] = pending.splice(pickIdx, 1);
        active++;
        if (item.heavy) activeHeavy++;
        runOne(item.file).then((res) => {
          active--;
          if (item.heavy) activeHeavy--;
          onDone(item, res);
          pump();
        });
      }
    }
    pump();
  });
}

// --- Main orchestration ---
const suiteStart = performance.now();
fs.mkdirSync(path.join(cacheRoot, 'entries'), { recursive: true });

const parallelQueue = [];
const tailQueue = [];
let cachedHits = 0;
const failed = [];
const runDurations = [];

for (const file of allFiles) {
  const key = computeFileCacheKey(file);
  const entry = cacheEntryPath(file, key);
  if (!cold && fs.existsSync(entry)) {
    cachedHits++;
    continue;
  }
  const cl = depClosureCache.get(path.join(dir, file));
  const item = { file, key, entry, estMs: prevTimings[file] || 500, heavy: !!cl?.usesSidekick };
  if (isLoadSensitive(file)) tailQueue.push(item);
  else parallelQueue.push(item);
}

// LPT sort: longest estimated files start first so no straggler stalls the tail
parallelQueue.sort((a, b) => b.estMs - a.estMs);
tailQueue.sort((a, b) => b.estMs - a.estMs);

function handleResult(item, res) {
  prevTimings[item.file] = res.ms;
  runDurations.push({ file: item.file, ms: res.ms, status: res.status });
  if (res.status === 0) {
    try { fs.writeFileSync(item.entry, `${Date.now()} ${res.ms}ms\n`, 'utf8'); } catch {}
  } else {
    failed.push(res);
    process.stderr.write(`\n=== FAIL: ${item.file} (${res.ms}ms, exit ${res.status}) ===\n`);
    if (res.output.trim()) process.stderr.write(res.output.trimEnd() + '\n');
  }
}

// Phase 1: parallel pool (heavy sidekick-booting tests capped at maxHeavy so boot timers never starve)
if (parallelQueue.length > 0) {
  await runPool(parallelQueue, jobs, handleResult, maxHeavy);
}
// Phase 2: isolated tail wave for load-sensitive timing assertions (concurrency=1)
if (tailQueue.length > 0) {
  await runPool(tailQueue, 1, handleResult, 1);
}

// Persist updated LPT timings
try { fs.writeFileSync(timingsPath, JSON.stringify(prevTimings, null, 2) + '\n', 'utf8'); } catch {}

const totalSec = ((performance.now() - suiteStart) / 1000).toFixed(2);
const ranCount = parallelQueue.length + tailQueue.length;
const passedCount = allFiles.length - failed.length;

if (runDurations.length > 0) {
  const slowest = [...runDurations].sort((a, b) => b.ms - a.ms).slice(0, 5);
  console.log('SLOWEST: ' + slowest.map((s) => `${s.file}=${(s.ms / 1000).toFixed(2)}s`).join(', '));
}
console.log(`TURBO: ran=${ranCount} cached=${cachedHits} jobs=${jobs} tail=${tailQueue.length} cold=${cold} wall=${totalSec}s`);
console.log(`\nSUITE: ${passedCount}/${allFiles.length} files passed`);
if (failed.length) {
  console.error('FAILED FILES: ' + failed.map((f) => f.file).join(', '));
  process.exit(1);
}
