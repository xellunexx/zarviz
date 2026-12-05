// Machine-local capability registry for Jarvis (cached under ~/Jarvis/Data/cache/capabilities.json; NEVER committed).
// Discovers local developer toolchains, symbolizers, media/search utilities, WebView2, local LLM launchers/models,
// MCP server command paths (zero secrets), and Jarvis project roots/sanctioned commands.
//
// Design invariants:
// - Scan once, cache results, and reuse them across turns and restarts.
// - Verify cached executable/path existence & mtime before use; invalidate stale entries quickly without full rescan.
// - Cache negative lookups (found: false) with a TTL so missing tools never trigger repeated PATH/disk scans.
// - Support explicit manual refresh().
// - Never scan the whole filesystem; never store credentials, tokens, env values, or auth headers.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scrubAuditText } from './selfedit.mjs';

export const REGISTRY_VERSION = 1;
export const DEFAULT_NEGATIVE_TTL_MS = 15 * 60_000; // 15m negative cache for missing tools
export const DEFAULT_POSITIVE_TTL_MS = 6 * 3600_000; // 6h soft TTL before background refresh

const isWin = (p) => p === 'win32';
const firstLine = (s) => String(s ?? '').split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';

function statSafe(p) {
  try { return fs.statSync(p); } catch { return null; }
}

function searchOnPath(name, { env = process.env, platform = process.platform } = {}) {
  const pathVal = env.PATH ?? env.Path ?? '';
  const dirs = String(pathVal).split(isWin(platform) ? ';' : ':').filter(Boolean);
  const exts = isWin(platform)
    ? (env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean).map((e) => e.toLowerCase())
    : [''];
  const hasExt = isWin(platform) && /\.[a-z0-9]+$/i.test(name);
  const tries = hasExt ? [''] : isWin(platform) ? ['', ...exts] : [''];
  for (const dir of dirs) {
    for (const ext of tries) {
      const full = path.join(dir, name + ext);
      const st = statSafe(full);
      if (st?.isFile()) return { path: full, mtimeMs: st.mtimeMs };
    }
  }
  return null;
}

function defaultExecVersion(file, args, timeoutMs = 2500) {
  return new Promise((resolve) => {
    execFile(file, args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 512 * 1024 }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') return resolve(null);
      const line = firstLine(stdout) || firstLine(stderr);
      resolve(line ? line.slice(0, 120) : null);
    });
  });
}

// Well-known tool catalog: metadata + locator hints (no machine-specific hardcoded user paths).
const TOOL_SPECS = [
  // Python & package tools
  { name: 'python', bin: 'python', versionCmd: ['--version'], capabilities: ['python', 'scripting', 'diagnostics'], cwdReq: 'any', timeoutMs: 30_000, projectScope: 'global', accessClass: 'write-capable' },
  { name: 'python3', bin: 'python3', versionCmd: ['--version'], capabilities: ['python', 'scripting', 'diagnostics'], cwdReq: 'any', timeoutMs: 30_000, projectScope: 'global', accessClass: 'write-capable' },
  { name: 'pip', bin: 'pip', versionCmd: ['--version'], capabilities: ['python-pkg'], cwdReq: 'any', timeoutMs: 60_000, projectScope: 'global', accessClass: 'write-capable' },
  { name: 'uv', bin: 'uv', versionCmd: ['--version'], capabilities: ['python-pkg', 'venv', 'fast-runner'], cwdReq: 'any', timeoutMs: 60_000, projectScope: 'global', accessClass: 'write-capable' },
  { name: 'uvx', bin: 'uvx', versionCmd: ['--version'], capabilities: ['python-tool-runner'], cwdReq: 'any', timeoutMs: 60_000, projectScope: 'global', accessClass: 'write-capable' },
  // Node / JS runtimes
  { name: 'node', bin: 'node', versionCmd: ['--version'], capabilities: ['js-runtime', 'sidecar', 'syntax-check', 'test-runner'], cwdReq: 'any', timeoutMs: 60_000, projectScope: 'jarvis', accessClass: 'write-capable' },
  { name: 'npm', bin: 'npm', versionCmd: ['--version'], capabilities: ['js-pkg', 'build', 'test'], cwdReq: 'project-root', timeoutMs: 120_000, projectScope: 'jarvis', accessClass: 'write-capable' },
  { name: 'npx', bin: 'npx', versionCmd: ['--version'], capabilities: ['js-runner', 'mcp-launcher'], cwdReq: 'any', timeoutMs: 60_000, projectScope: 'global', accessClass: 'write-capable' },
  { name: 'bun', bin: 'bun', versionCmd: ['--version'], capabilities: ['js-runtime', 'bundler'], cwdReq: 'any', timeoutMs: 60_000, projectScope: 'global', accessClass: 'write-capable' },
  // Git & VCS
  { name: 'git', bin: 'git', versionCmd: ['--version'], capabilities: ['vcs', 'diff', 'status', 'log', 'rollback'], cwdReq: 'repo-root', timeoutMs: 30_000, projectScope: 'jarvis', accessClass: 'read-only' },
  { name: 'gh', bin: 'gh', versionCmd: ['--version'], capabilities: ['github-cli', 'pr', 'releases'], cwdReq: 'repo-root', timeoutMs: 30_000, projectScope: 'jarvis', accessClass: 'write-capable' },
  // Rust toolchain
  { name: 'cargo', bin: 'cargo', versionCmd: ['--version'], capabilities: ['rust-build', 'rust-test', 'tauri'], cwdReq: 'crate-root', timeoutMs: 180_000, projectScope: 'jarvis', accessClass: 'write-capable' },
  { name: 'rustc', bin: 'rustc', versionCmd: ['--version'], capabilities: ['rust-compiler'], cwdReq: 'any', timeoutMs: 60_000, projectScope: 'jarvis', accessClass: 'read-only' },
  { name: 'rustup', bin: 'rustup', versionCmd: ['--version'], capabilities: ['rust-toolchain'], cwdReq: 'any', timeoutMs: 30_000, projectScope: 'jarvis', accessClass: 'read-only' },
  // Symbolizers / dump tools
  { name: 'cdb', bin: 'cdb', versionCmd: ['-version'], capabilities: ['crash-dump', 'symbolizer', 'stack-trace'], cwdReq: 'any', timeoutMs: 60_000, projectScope: 'jarvis', accessClass: 'read-only' },
  { name: 'windbg', bin: 'windbg', versionCmd: null, capabilities: ['crash-dump', 'debugger'], cwdReq: 'any', timeoutMs: 60_000, projectScope: 'jarvis', accessClass: 'read-only' },
  { name: 'symchk', bin: 'symchk', versionCmd: null, capabilities: ['pdb-verify', 'symbolizer'], cwdReq: 'any', timeoutMs: 60_000, projectScope: 'jarvis', accessClass: 'read-only' },
  { name: 'llvm-symbolizer', bin: 'llvm-symbolizer', versionCmd: ['--version'], capabilities: ['symbolizer', 'pdb-lookup'], cwdReq: 'any', timeoutMs: 30_000, projectScope: 'jarvis', accessClass: 'read-only' },
  // Media, search, diagnostics & shells
  { name: 'ffmpeg', bin: 'ffmpeg', versionCmd: ['-version'], capabilities: ['media', 'audio', 'video'], cwdReq: 'any', timeoutMs: 120_000, projectScope: 'global', accessClass: 'write-capable' },
  { name: 'ffprobe', bin: 'ffprobe', versionCmd: ['-version'], capabilities: ['media-inspect'], cwdReq: 'any', timeoutMs: 30_000, projectScope: 'global', accessClass: 'read-only' },
  { name: 'rg', bin: 'rg', versionCmd: ['--version'], capabilities: ['fast-search', 'regex'], cwdReq: 'any', timeoutMs: 15_000, projectScope: 'global', accessClass: 'read-only' },
  { name: 'fd', bin: 'fd', versionCmd: ['--version'], capabilities: ['fast-find'], cwdReq: 'any', timeoutMs: 15_000, projectScope: 'global', accessClass: 'read-only' },
  { name: 'sqlite3', bin: 'sqlite3', versionCmd: ['--version'], capabilities: ['sqlite', 'db-inspect'], cwdReq: 'any', timeoutMs: 30_000, projectScope: 'global', accessClass: 'read-only' },
  { name: 'docker', bin: 'docker', versionCmd: ['--version'], capabilities: ['containers'], cwdReq: 'any', timeoutMs: 60_000, projectScope: 'global', accessClass: 'write-capable' },
  { name: 'pwsh', bin: 'pwsh', versionCmd: ['--version'], capabilities: ['shell', 'diagnostics'], cwdReq: 'any', timeoutMs: 30_000, projectScope: 'global', accessClass: 'write-capable' },
  { name: 'powershell', bin: 'powershell', versionCmd: ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.ToString()'], capabilities: ['shell', 'diagnostics'], cwdReq: 'any', timeoutMs: 30_000, projectScope: 'global', accessClass: 'write-capable' },
  { name: 'nvidia-smi', bin: 'nvidia-smi', versionCmd: ['--query-gpu=name,driver_version,memory.total', '--format=csv,noheader'], capabilities: ['gpu-telemetry'], cwdReq: 'any', timeoutMs: 10_000, projectScope: 'local-ai', accessClass: 'read-only' },
  // Local LLM & coding CLIs
  { name: 'ollama', bin: 'ollama', versionCmd: ['--version'], capabilities: ['local-llm', 'models'], cwdReq: 'any', timeoutMs: 30_000, projectScope: 'local-ai', accessClass: 'write-capable' },
  { name: 'claude', bin: 'claude', versionCmd: ['--version'], capabilities: ['coding-agent'], cwdReq: 'project-root', timeoutMs: 120_000, projectScope: 'global', accessClass: 'approval-required' },
  { name: 'devin', bin: 'devin', versionCmd: ['--version'], capabilities: ['coding-agent'], cwdReq: 'project-root', timeoutMs: 120_000, projectScope: 'global', accessClass: 'approval-required' },
  { name: 'codex', bin: 'codex', versionCmd: ['--version'], capabilities: ['coding-agent'], cwdReq: 'project-root', timeoutMs: 120_000, projectScope: 'global', accessClass: 'approval-required' },
  { name: 'antigravity-ide', bin: 'antigravity-ide', versionCmd: null, capabilities: ['ide', 'coding-agent'], cwdReq: 'project-root', timeoutMs: 30_000, projectScope: 'global', accessClass: 'approval-required' },
];

function newestSubdir(dir, filter = () => true) {
  try {
    const ents = fs.readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && filter(e.name))
      .map((e) => e.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    return ents[0] ? path.join(dir, ents[0]) : null;
  } catch { return null; }
}

/** Dynamically locates MSVC, Windows SDK, dbghelp.dll, and WebView2 on Windows without hardcoded user paths. */
async function discoverWindowsPlatformTools({ env = process.env, platform = process.platform, execVersion = defaultExecVersion, now = Date.now }) {
  const out = {};
  if (!isWin(platform)) return out;
  const ts = now();
  const pf86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const pf = env.ProgramFiles || 'C:\\Program Files';
  const sysRoot = env.SystemRoot || 'C:\\Windows';
  const localApp = env.LOCALAPPDATA || '';

  const makeEntry = (name, filePath, version, versionCmd, capabilities, accessClass = 'read-only', projectScope = 'jarvis') => {
    const st = filePath ? statSafe(filePath) : null;
    return {
      name,
      found: !!st,
      path: st ? filePath : null,
      versionCmd,
      version: st ? (version ?? null) : null,
      capabilities,
      cwdReq: 'any',
      timeoutMs: 30_000,
      projectScope,
      accessClass,
      checkedAt: ts,
      mtimeMs: st?.mtimeMs ?? null,
    };
  };

  // 1. vswhere + MSVC Build Tools (cl.exe, dumpbin.exe)
  const vswherePath = path.join(pf86, 'Microsoft Visual Studio', 'Installer', 'vswhere.exe');
  const vswhereSt = statSafe(vswherePath);
  out.vswhere = makeEntry('vswhere', vswhereSt ? vswherePath : null, null, ['-latest', '-products', '*', '-property', 'installationVersion'], ['msvc-discovery'], 'read-only');

  let msvcBin = null;
  let msvcVer = null;
  if (vswhereSt) {
    const installRoot = await execVersion(vswherePath, ['-latest', '-products', '*', '-property', 'installationPath']);
    const vsVer = await execVersion(vswherePath, ['-latest', '-products', '*', '-property', 'installationVersion']);
    out.vswhere.version = vsVer;
    if (installRoot) {
      const vcTools = path.join(installRoot, 'VC', 'Tools', 'MSVC');
      const latestVc = newestSubdir(vcTools, (n) => /^\d+\.\d+/.test(n));
      if (latestVc) {
        msvcVer = path.basename(latestVc);
        const hostX64 = path.join(latestVc, 'bin', 'Hostx64', 'x64');
        if (statSafe(hostX64)?.isDirectory()) msvcBin = hostX64;
      }
    }
  }
  const clPath = msvcBin ? path.join(msvcBin, 'cl.exe') : searchOnPath('cl', { env, platform })?.path ?? null;
  const dumpbinPath = msvcBin ? path.join(msvcBin, 'dumpbin.exe') : searchOnPath('dumpbin', { env, platform })?.path ?? null;
  out.cl = makeEntry('cl', clPath, msvcVer, null, ['msvc', 'c-cpp-compiler'], 'write-capable');
  out.dumpbin = makeEntry('dumpbin', dumpbinPath, msvcVer, null, ['pe-inspect', 'pdb-inspect', 'symbolizer'], 'read-only');

  // 2. Windows SDK (signtool, Debugging Tools cdb/windbg/symchk if installed under Windows Kits)
  const kitsBin = path.join(pf86, 'Windows Kits', '10', 'bin');
  const latestSdk = newestSubdir(kitsBin, (n) => /^10\./.test(n));
  const sdkVer = latestSdk ? path.basename(latestSdk) : null;
  const signtoolPath = latestSdk ? path.join(latestSdk, 'x64', 'signtool.exe') : null;
  out.signtool = makeEntry('signtool', signtoolPath, sdkVer, null, ['windows-sdk', 'signing'], 'approval-required');

  const debuggersDir = path.join(pf86, 'Windows Kits', '10', 'Debuggers', 'x64');
  for (const [key, exe, caps] of [
    ['cdb', 'cdb.exe', ['crash-dump', 'symbolizer', 'stack-trace']],
    ['windbg', 'windbg.exe', ['crash-dump', 'debugger']],
    ['symchk', 'symchk.exe', ['pdb-verify', 'symbolizer']],
  ]) {
    const p = path.join(debuggersDir, exe);
    if (statSafe(p)?.isFile()) {
      out[key] = makeEntry(key, p, sdkVer, key === 'cdb' ? ['-version'] : null, caps, 'read-only');
    }
  }

  // 3. dbghelp.dll (native Windows symbol/minidump library)
  const dbghelpPath = path.join(sysRoot, 'System32', 'dbghelp.dll');
  out.dbghelp = makeEntry('dbghelp', dbghelpPath, null, null, ['symbol-library', 'minidump-api'], 'read-only');

  // 4. WebView2 Runtime (Tauri 2 Windows webview engine)
  const wvRoots = [
    path.join(pf86, 'Microsoft', 'EdgeWebView', 'Application'),
    path.join(pf, 'Microsoft', 'EdgeWebView', 'Application'),
    ...(localApp ? [path.join(localApp, 'Microsoft', 'EdgeWebView', 'Application')] : []),
  ];
  let wvPath = null, wvVer = null;
  for (const r of wvRoots) {
    const latest = newestSubdir(r, (n) => /^\d+\.\d+/.test(n));
    if (latest) {
      const exe = path.join(latest, 'msedgewebview2.exe');
      if (statSafe(exe)?.isFile()) { wvPath = exe; wvVer = path.basename(latest); break; }
    }
  }
  out.webview2 = makeEntry('webview2', wvPath, wvVer, null, ['tauri-webview', 'runtime'], 'read-only');
  return out;
}

/** Shallow, bounded discovery (depth <= 2) of local LLM launchers & models (e.g. C:\ai) — never scans whole disk. */
function discoverLocalAi({ env = process.env, platform = process.platform, aiDirs = null, now = Date.now }) {
  const roots = aiDirs ?? (isWin(platform)
    ? [env.JARVIS_AI_DIR || 'C:\\ai'].filter(Boolean)
    : [env.JARVIS_AI_DIR].filter(Boolean));
  const launchers = [];
  const servers = [];
  const models = [];
  const existingRoots = [];
  const seen = new Set();

  for (const root of roots) {
    if (!statSafe(root)?.isDirectory()) continue;
    existingRoots.push(root);
    let top = [];
    try { top = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const e of top) {
      const full = path.join(root, e.name);
      if (e.isFile()) {
        if (/\.(vbs|bat|cmd|ps1|sh)$/i.test(e.name)) launchers.push({ name: e.name, path: full });
        else if (/^llama-server(\.exe)?$/i.test(e.name) && !seen.has(full.toLowerCase())) {
          seen.add(full.toLowerCase());
          servers.push({ name: e.name, path: full, mtimeMs: statSafe(full)?.mtimeMs ?? null });
        } else if (/\.gguf$/i.test(e.name)) {
          const st = statSafe(full);
          models.push({ name: e.name, path: full, sizeMB: st ? Math.round(st.size / (1024 * 1024)) : null });
        }
      } else if (e.isDirectory()) {
        let sub = [];
        try { sub = fs.readdirSync(full, { withFileTypes: true }); } catch { continue; }
        for (const s of sub) {
          if (!s.isFile()) continue;
          const sp = path.join(full, s.name);
          if (/^llama-server(\.exe)?$/i.test(s.name) && !seen.has(sp.toLowerCase())) {
            seen.add(sp.toLowerCase());
            servers.push({ name: `${e.name}/${s.name}`, path: sp, mtimeMs: statSafe(sp)?.mtimeMs ?? null });
          } else if (/\.gguf$/i.test(s.name)) {
            const st = statSafe(sp);
            models.push({ name: s.name, path: sp, sizeMB: st ? Math.round(st.size / (1024 * 1024)) : null });
          }
        }
      }
    }
  }
  return { roots: existingRoots, servers, launchers, models, checkedAt: now() };
}

/** Reads MCP server command metadata from ~/Jarvis/Data/mcp.json — NEVER stores env values, headers, or tokens. */
function discoverMcpServers({ dataDir = '', env = process.env, platform = process.platform }) {
  if (!dataDir) return [];
  const file = path.join(dataDir, 'mcp.json');
  if (!statSafe(file)?.isFile()) return [];
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8'));
    const servers = raw?.mcpServers ?? {};
    return Object.entries(servers).map(([name, cfg]) => {
      const enabled = cfg?.enabled !== false;
      if (cfg?.url) {
        let safeUrl = '';
        try { const u = new URL(String(cfg.url)); safeUrl = `${u.protocol}//${u.host}${u.pathname}`; } catch { safeUrl = '[invalid-url]'; }
        return { name, enabled, transport: cfg.type || 'http', url: safeUrl, command: null, resolvedCommand: null, accessClass: 'read-only' };
      }
      const cmd = typeof cfg?.command === 'string' ? cfg.command : null;
      let resolved = null;
      if (cmd) {
        if (path.isAbsolute(cmd) || /^[a-z]:[\\/]/i.test(cmd)) resolved = statSafe(cmd)?.isFile() ? cmd : null;
        else resolved = searchOnPath(cmd, { env, platform })?.path ?? null;
      }
      return { name, enabled, transport: 'stdio', url: null, command: cmd, resolvedCommand: resolved, accessClass: 'read-only' };
    });
  } catch { return []; }
}

/** Builds sanctioned Jarvis project lifecycle/test/build command definitions. */
function buildProjectCommands(repoRoot) {
  if (!repoRoot) return {};
  const sidecarDir = path.join(repoRoot, 'showcase', 'tauri', 'sidecar');
  const tauriDir = path.join(repoRoot, 'showcase', 'tauri');
  const handsWinDir = path.join(tauriDir, 'src-tauri', 'hands-win');
  return {
    safety_test: { command: 'node test/safety.test.mjs', cwdReq: sidecarDir, timeoutMs: 30_000, projectScope: 'jarvis', accessClass: 'approval-required', capabilities: ['safety-tests'] },
    selfedit_test: { command: 'node test/selfedit.test.mjs', cwdReq: sidecarDir, timeoutMs: 30_000, projectScope: 'jarvis', accessClass: 'approval-required', capabilities: ['approval-tests'] },
    sidecar_test: { command: 'npm test', cwdReq: sidecarDir, timeoutMs: 120_000, projectScope: 'jarvis', accessClass: 'approval-required', capabilities: ['unit-tests'] },
    sidecar_build: { command: 'npm run build', cwdReq: sidecarDir, timeoutMs: 60_000, projectScope: 'jarvis', accessClass: 'approval-required', capabilities: ['bundle'] },
    hands_win_test: { command: 'cargo test', cwdReq: handsWinDir, timeoutMs: 120_000, projectScope: 'jarvis', accessClass: 'approval-required', capabilities: ['rust-tests'] },
    git_status: { command: 'git status -sb', cwdReq: repoRoot, timeoutMs: 15_000, projectScope: 'jarvis', accessClass: 'read-only', capabilities: ['vcs-inspect'] },
    git_diff: { command: 'git diff --stat', cwdReq: repoRoot, timeoutMs: 15_000, projectScope: 'jarvis', accessClass: 'read-only', capabilities: ['vcs-inspect'] },
    dev_build: { command: './build.sh dev', cwdReq: tauriDir, timeoutMs: 300_000, projectScope: 'jarvis', accessClass: 'approval-required', capabilities: ['dev-build'] },
  };
}

/** Creates the machine-local capability registry with instant cache lookup, path validation, negative caching, and refresh. */
export function createCapabilityRegistry({
  cacheFile = '',
  dataDir = '',
  repoRoot = '',
  env = process.env,
  platform = process.platform,
  now = () => Date.now(),
  negativeTtlMs = DEFAULT_NEGATIVE_TTL_MS,
  positiveTtlMs = DEFAULT_POSITIVE_TTL_MS,
  execVersion = defaultExecVersion,
  aiDirs = null,
} = {}) {
  let state = null;
  let scanning = null;

  function loadDisk() {
    if (!cacheFile) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (parsed && parsed.version === REGISTRY_VERSION && parsed.tools && typeof parsed.tools === 'object') {
        return parsed;
      }
    } catch { /* missing or corrupt -> will rebuild */ }
    return null;
  }

  function saveDisk(data) {
    if (!cacheFile) return;
    try {
      const clean = JSON.parse(scrubAuditText(JSON.stringify(data), 500_000));
      fs.mkdirSync(path.dirname(cacheFile), { recursive: true, mode: 0o700 });
      const tmp = `${cacheFile}.tmp-${process.pid}`;
      fs.writeFileSync(tmp, JSON.stringify(clean, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, cacheFile);
    } catch { /* never fail startup on cache write */ }
  }

  async function probeSingleSpec(spec) {
    const ts = now();
    const hit = searchOnPath(spec.bin, { env, platform });
    if (!hit) {
      return {
        name: spec.name,
        found: false,
        path: null,
        versionCmd: spec.versionCmd,
        version: null,
        capabilities: spec.capabilities,
        cwdReq: spec.cwdReq,
        timeoutMs: spec.timeoutMs,
        projectScope: spec.projectScope,
        accessClass: spec.accessClass,
        checkedAt: ts,
        mtimeMs: null,
      };
    }
    let version = null;
    if (spec.versionCmd) {
      try { version = await execVersion(hit.path, spec.versionCmd, Math.min(2500, spec.timeoutMs)); } catch { /* best-effort metadata only */ }
    }
    return {
      name: spec.name,
      found: true,
      path: hit.path,
      versionCmd: spec.versionCmd,
      version,
      capabilities: spec.capabilities,
      cwdReq: spec.cwdReq,
      timeoutMs: spec.timeoutMs,
      projectScope: spec.projectScope,
      accessClass: spec.accessClass,
      checkedAt: ts,
      mtimeMs: hit.mtimeMs,
    };
  }

  /** Full scan of local tools, Windows platform tools, local AI stack, MCP commands, and project commands. */
  async function refresh() {
    if (scanning) return scanning;
    scanning = (async () => {
      const [probed, winTools] = await Promise.all([
        Promise.all(TOOL_SPECS.map(probeSingleSpec)),
        discoverWindowsPlatformTools({ env, platform, execVersion, now }),
      ]);
      const tools = {};
      for (const entry of probed) tools[entry.name] = entry;
      // Merge platform-discovered entries (preferring found paths over PATH misses).
      for (const [name, entry] of Object.entries(winTools)) {
        if (!tools[name] || (!tools[name].found && entry.found) || name === 'vswhere' || name === 'cl' || name === 'dumpbin' || name === 'signtool' || name === 'dbghelp' || name === 'webview2') {
          tools[name] = entry;
        }
      }
      const localAi = discoverLocalAi({ env, platform, aiDirs, now });
      if (localAi.servers.length) {
        const primary = localAi.servers[0];
        tools['llama-server'] = {
          name: 'llama-server',
          found: true,
          path: primary.path,
          versionCmd: ['--version'],
          version: null,
          capabilities: ['local-llm', 'gguf', 'openai-compatible'],
          cwdReq: 'any',
          timeoutMs: 30_000,
          projectScope: 'local-ai',
          accessClass: 'write-capable',
          checkedAt: now(),
          mtimeMs: primary.mtimeMs,
        };
      } else if (!tools['llama-server']) {
        tools['llama-server'] = {
          name: 'llama-server',
          found: false,
          path: null,
          versionCmd: ['--version'],
          version: null,
          capabilities: ['local-llm', 'gguf', 'openai-compatible'],
          cwdReq: 'any',
          timeoutMs: 30_000,
          projectScope: 'local-ai',
          accessClass: 'write-capable',
          checkedAt: now(),
          mtimeMs: null,
        };
      }
      const mcpServers = discoverMcpServers({ dataDir, env, platform });
      const commands = buildProjectCommands(repoRoot);
      state = {
        version: REGISTRY_VERSION,
        platform,
        scannedAt: now(),
        tools,
        localAi,
        mcpServers,
        projectRoots: repoRoot ? {
          repo: repoRoot,
          sidecar: path.join(repoRoot, 'showcase', 'tauri', 'sidecar'),
          tauri: path.join(repoRoot, 'showcase', 'tauri', 'src-tauri'),
          handsWin: path.join(repoRoot, 'showcase', 'tauri', 'src-tauri', 'hands-win'),
          voiceWin: path.join(repoRoot, 'showcase', 'tauri', 'src-tauri', 'voice-win'),
          jarvisUi: path.join(repoRoot, 'showcase', 'jarvis'),
          panelUi: path.join(repoRoot, 'showcase', 'panel'),
        } : {},
        commands,
      };
      saveDisk(state);
      return state;
    })().finally(() => { scanning = null; });
    return scanning;
  }

  // Load persisted cache synchronously on construction (< 1ms).
  state = loadDisk();

  /** Fast synchronous validation of a single cached entry: checks file stat/mtime for hits, TTL for negative hits. */
  function verifyAndGetSync(name) {
    if (!state) state = loadDisk();
    if (!state) return null;
    const key = String(name ?? '').toLowerCase();
    const entry = state.tools[key];
    if (!entry) return null;
    const t = now();
    if (entry.found && entry.path) {
      const st = statSafe(entry.path);
      if (st && (entry.mtimeMs == null || Math.abs(st.mtimeMs - entry.mtimeMs) < 1000)) {
        return { ...entry, cacheStatus: 'hit' };
      }
      // Stale cached path! Re-probe ONLY this tool on PATH immediately.
      const spec = TOOL_SPECS.find((s) => s.name === key);
      const hit = spec ? searchOnPath(spec.bin, { env, platform }) : null;
      const updated = {
        ...entry,
        found: !!hit,
        path: hit ? hit.path : null,
        mtimeMs: hit?.mtimeMs ?? null,
        checkedAt: t,
      };
      state.tools[key] = updated;
      saveDisk(state);
      return { ...updated, cacheStatus: 'revalidated' };
    }
    // Negative cache hit: avoid re-scanning PATH while within negativeTtlMs.
    if (!entry.found) {
      if (t - (entry.checkedAt ?? 0) < negativeTtlMs) {
        return { ...entry, cacheStatus: 'negative_hit' };
      }
      const spec = TOOL_SPECS.find((s) => s.name === key);
      const hit = spec ? searchOnPath(spec.bin, { env, platform }) : null;
      const updated = {
        ...entry,
        found: !!hit,
        path: hit ? hit.path : null,
        mtimeMs: hit?.mtimeMs ?? null,
        checkedAt: t,
      };
      state.tools[key] = updated;
      saveDisk(state);
      return { ...updated, cacheStatus: 'revalidated' };
    }
    return entry;
  }

  /** Returns a verified cached executable path for `name`, or null if missing/unloaded. */
  function resolveBin(name) {
    const e = verifyAndGetSync(name);
    return e?.found && e.path ? e.path : null;
  }

  /** Ensures the registry is populated (uses cache if fresh; scans once on cold start). */
  async function ensureReady() {
    if (!state) state = loadDisk();
    if (!state || now() - (state.scannedAt ?? 0) > positiveTtlMs) {
      return refresh();
    }
    return state;
  }

  /** Fast lookup for `local_lookup` tool (never rescans disk unless refresh() is called). */
  function lookup({ query = '', section = 'all' } = {}) {
    if (!state) state = loadDisk();
    if (!state) return { status: 'not_scanned_yet', hint: 'Call local_lookup with refresh: true to populate cache.' };
    const q = String(query ?? '').trim().toLowerCase();
    if (q) {
      const exact = verifyAndGetSync(q);
      if (exact) return { tool: exact };
      const matchedTools = Object.values(state.tools)
        .filter((t) => t.name.toLowerCase().includes(q) || (t.capabilities ?? []).some((c) => c.toLowerCase().includes(q)))
        .map((t) => verifyAndGetSync(t.name) ?? t);
      const matchedModels = (state.localAi?.models ?? []).filter((m) => m.name.toLowerCase().includes(q));
      const matchedLaunchers = (state.localAi?.launchers ?? []).filter((l) => l.name.toLowerCase().includes(q));
      const matchedMcp = (state.mcpServers ?? []).filter((s) => s.name.toLowerCase().includes(q));
      const matchedCmds = Object.fromEntries(Object.entries(state.commands ?? {}).filter(([k, v]) => k.toLowerCase().includes(q) || v.command.toLowerCase().includes(q)));
      return { query: q, tools: matchedTools, localAi: { models: matchedModels, launchers: matchedLaunchers }, mcpServers: matchedMcp, commands: matchedCmds };
    }
    if (section === 'tools') return { scannedAt: state.scannedAt, tools: state.tools };
    if (section === 'llm') return { localAi: state.localAi, ollama: state.tools.ollama ?? null, llamaServer: state.tools['llama-server'] ?? null };
    if (section === 'mcp') return { mcpServers: state.mcpServers };
    if (section === 'commands') return { commands: state.commands, projectRoots: state.projectRoots };
    return {
      scannedAt: state.scannedAt,
      foundTools: Object.values(state.tools).filter((t) => t.found).map(({ name, path: p, version, accessClass }) => ({ name, path: p, version, accessClass })),
      missingTools: Object.values(state.tools).filter((t) => !t.found).map((t) => t.name),
      localAi: state.localAi,
      mcpServers: state.mcpServers,
      commands: state.commands,
    };
  }

  /** Compact, stable summary block for the system prompt (prompt-cached, zero secrets). */
  function promptSummary() {
    if (!state) state = loadDisk();
    if (!state) return '';
    const found = Object.values(state.tools).filter((t) => t.found);
    const missing = Object.values(state.tools).filter((t) => !t.found).map((t) => t.name);
    const fmtTool = (t) => `${t.name}=${t.path}${t.version ? ` (${t.version.slice(0, 32)})` : ''}`;
    const priority = ['node', 'npm', 'python', 'git', 'cargo', 'rustc', 'rg', 'fd', 'cl', 'dumpbin', 'dbghelp', 'webview2', 'cdb', 'llvm-symbolizer', 'ffmpeg', 'llama-server', 'ollama', 'pwsh'];
    const shown = priority.map((k) => state.tools[k]).filter((t) => t?.found).map(fmtTool);
    const lines = [
      'Local tool registry (cached; call local_lookup for full details or refresh:true):',
      `- Installed (${found.length}): ${shown.join('; ')}`,
    ];
    if (missing.length) lines.push(`- Not installed (negative-cached, do not search): ${missing.join(', ')}`);
    if (state.localAi?.roots?.length) {
      lines.push(`- Local AI (${state.localAi.roots.join(', ')}): ${state.localAi.servers.length} server(s), ${state.localAi.launchers.length} launcher(s), ${state.localAi.models.length} GGUF model(s)`);
    }
    if (state.mcpServers?.length) {
      const enabledMcp = state.mcpServers.filter((m) => m.enabled).map((m) => `${m.name}(${m.transport})`);
      if (enabledMcp.length) lines.push(`- MCP servers configured: ${enabledMcp.join(', ')}`);
    }
    return lines.join('\n');
  }

  return {
    get: verifyAndGetSync,
    resolveBin,
    ensureReady,
    refresh,
    lookup,
    promptSummary,
    getState: () => state,
    cacheFile,
  };
}
