// Capability registry tests: discovery, caching, path verification/invalidation, negative caching, refresh, and zero secrets.
// Run: node showcase/tauri/sidecar/test/capabilities.test.mjs
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createCapabilityRegistry, REGISTRY_VERSION } from '../capabilities.mjs';

const T = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-cap-')));
process.on('exit', () => fs.rmSync(T, { recursive: true, force: true }));

const BIN = path.join(T, 'bin');
const DATA = path.join(T, 'Data');
const AI = path.join(T, 'ai');
const REPO = path.join(T, 'repo');
const CACHE = path.join(DATA, 'cache', 'capabilities.json');

for (const d of [BIN, DATA, path.join(AI, 'llama'), path.join(AI, 'models'), REPO]) {
  fs.mkdirSync(d, { recursive: true });
}

const isWin = process.platform === 'win32';
const ext = isWin ? '.exe' : '';
const fakeNode = path.join(BIN, `node${ext}`);
const fakePython = path.join(BIN, `python${ext}`);
const fakeGit = path.join(BIN, `git${ext}`);
const fakeRg = path.join(BIN, `rg${ext}`);
fs.writeFileSync(fakeNode, 'bin');
fs.writeFileSync(fakePython, 'bin');
fs.writeFileSync(fakeGit, 'bin');
fs.writeFileSync(fakeRg, 'bin');
fs.writeFileSync(path.join(AI, 'llama', `llama-server${ext}`), 'bin');
fs.writeFileSync(path.join(AI, 'start-local.vbs'), 'rem launcher');
fs.writeFileSync(path.join(AI, 'models', 'qwen-test.gguf'), 'gguf-bytes');

// MCP config containing sensitive env/headers that MUST NEVER appear in the capability cache!
fs.writeFileSync(path.join(DATA, 'mcp.json'), JSON.stringify({
  mcpServers: {
    'hindsight-memory': {
      command: 'npx',
      args: ['-y', '@example/hindsight', '--token', 'secret-arg-should-not-appear'],
      env: { API_KEY: 'sk-super-secret-value-1234567890' },
      enabled: true,
    },
    'remote-svc': {
      url: 'https://mcp.example.com/sse?api_key=leak_me_not',
      headers: { Authorization: 'Bearer topsecretbearer999999' },
      enabled: true,
    },
  },
}));

let clock = 1_700_000_000_000;
let versionCalls = 0;
const execVersion = async (file, args) => {
  versionCalls++;
  const b = path.basename(file).toLowerCase();
  if (b.startsWith('node')) return 'v22.99.0';
  if (b.startsWith('python')) throw new Error('spawn EPERM');
  if (b.startsWith('git')) return 'git version 2.99.0';
  if (b.startsWith('rg')) return 'ripgrep 14.1.0';
  return `mock ${args.join(' ')}`;
};

const env = { PATH: BIN, PATHEXT: '.EXE;.CMD;.BAT' };
const reg = createCapabilityRegistry({
  cacheFile: CACHE,
  dataDir: DATA,
  repoRoot: REPO,
  env,
  now: () => clock,
  negativeTtlMs: 60_000,
  execVersion,
  aiDirs: [AI],
});

// 1. Cold discovery scan + disk cache write
const data = await reg.ensureReady();
assert.equal(data.version, REGISTRY_VERSION);
assert.equal(data.tools.node.found, true);
assert.equal(data.tools.node.path, fakeNode);
assert.equal(data.tools.node.version, 'v22.99.0');
assert.ok(Array.isArray(data.tools.node.capabilities) && data.tools.node.capabilities.length > 0);
assert.equal(typeof data.tools.node.timeoutMs, 'number');
assert.equal(typeof data.tools.node.cwdReq, 'string');
assert.equal(typeof data.tools.node.projectScope, 'string');
assert.equal(typeof data.tools.node.accessClass, 'string');
assert.equal(data.tools.python.found, true, 'one unprobeable executable does not remove its discovery entry');
assert.equal(data.tools.python.version, null, 'failed version probe is best-effort metadata, not a scan failure');
assert.equal(data.tools.git.found, true);
assert.equal(data.tools.ffmpeg.found, false, 'missing tool recorded as negative entry');
assert.equal(data.tools['llama-server'].found, true, 'local AI llama-server discovered');
assert.equal(data.localAi.models.length, 1);
assert.equal(data.localAi.launchers.length, 1);
assert.equal(data.mcpServers.length, 2);
assert.equal(data.mcpServers.find((m) => m.name === 'remote-svc').url, 'https://mcp.example.com/sse', 'query string stripped from MCP URL');
assert.ok(fs.existsSync(CACHE), 'cache written to machine-local DATA_DIR path');

// 2. Zero secrets in cache file!
const rawCache = fs.readFileSync(CACHE, 'utf8');
assert.ok(!rawCache.includes('sk-super-secret-value-1234567890'), 'no MCP env secrets in cache');
assert.ok(!rawCache.includes('topsecretbearer999999'), 'no MCP header secrets in cache');
assert.ok(!rawCache.includes('leak_me_not'), 'no URL query tokens in cache');
assert.ok(!rawCache.includes('secret-arg-should-not-appear'), 'no MCP args leaked in cache');

// 3. Reload from cache in a fresh instance: ZERO version probes!
const callsBeforeReload = versionCalls;
const reg2 = createCapabilityRegistry({
  cacheFile: CACHE,
  dataDir: DATA,
  repoRoot: REPO,
  env,
  now: () => clock,
  negativeTtlMs: 60_000,
  execVersion,
  aiDirs: [AI],
});
await reg2.ensureReady();
assert.equal(versionCalls, callsBeforeReload, 'warm cache performs zero version probes');
assert.equal(reg2.resolveBin('rg'), fakeRg, 'resolveBin returns verified cached path');
assert.equal(reg2.get('node').cacheStatus, 'hit');

// 4. Negative caching: missing tool returns negative_hit within TTL without re-scanning PATH
const miss = reg2.get('ffmpeg');
assert.equal(miss.found, false);
assert.equal(miss.cacheStatus, 'negative_hit');

// Even if ffmpeg appears on disk BEFORE negative TTL expires, negative cache prevents redundant scans until TTL or refresh()
const fakeFfmpeg = path.join(BIN, `ffmpeg${ext}`);
fs.writeFileSync(fakeFfmpeg, 'bin');
assert.equal(reg2.get('ffmpeg').found, false, 'negative cache holds within TTL');

// Advance past negative TTL -> single-entry revalidation detects newly installed tool!
clock += 61_000;
const revalMiss = reg2.get('ffmpeg');
assert.equal(revalMiss.found, true, 'expired negative cache revalidates and finds newly installed tool');
assert.equal(revalMiss.path, fakeFfmpeg);
assert.equal(revalMiss.cacheStatus, 'revalidated');

// 5. Stale cached path verification & fast invalidation: delete fakeRg -> get('rg') detects removal immediately!
fs.unlinkSync(fakeRg);
const stale = reg2.get('rg');
assert.equal(stale.found, false, 'deleted cached executable is invalidated immediately');
assert.equal(stale.cacheStatus, 'revalidated');
assert.equal(reg2.resolveBin('rg'), null);

// 6. Manual refresh picks up changes cleanly
fs.writeFileSync(fakeRg, 'bin2');
await reg2.refresh();
assert.equal(reg2.resolveBin('rg'), fakeRg, 'manual refresh rediscovers tool');

// 7. Lookup & prompt summary
const qHit = reg2.lookup({ query: 'node' });
assert.equal(qHit.tool.name, 'node');
const summary = reg2.promptSummary();
assert.match(summary, /Local tool registry/);
assert.match(summary, /node=/);
assert.match(summary, /Local AI/);

console.log('capabilities tests: passed');
