// Compact machine-local project knowledge cache for Jarvis (~/Jarvis/Data/cache/project-map.json; NEVER committed).
// Maps project roots, safety architecture, sanctioned commands, helper binaries/PDBs, log files, crash dumps,
// runtime data paths (metadata only, zero secrets), and hard ownership/no-touch boundaries.
//
// Incremental invalidation:
// - Each section stores lightweight stat sentinels (existence, mtimeMs, size).
// - On lookup(), only stale sections are rebuilt (zero full-repo scans per prompt).
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { syncCodemapPointerToIndex } from './memunify.mjs';
import { tempDiagDir } from './safety.mjs';
import { scrubAuditText } from './selfedit.mjs';

export const PROJECT_MAP_VERSION = 1;

/** Pure-fs git HEAD short SHA reader (0 child processes; supports normal repos and worktrees). */
export function readGitHeadShort(repoDir) {
  if (!repoDir) return '';
  try {
    let gitDir = path.join(repoDir, '.git');
    if (!fs.existsSync(gitDir)) return '';
    if (fs.statSync(gitDir).isFile()) {
      const m = fs.readFileSync(gitDir, 'utf8').match(/^gitdir:\s*(.+)$/im);
      if (!m) return '';
      gitDir = path.resolve(repoDir, m[1].trim());
    }
    const headRaw = fs.readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
    if (/^[0-9a-f]{7,40}$/i.test(headRaw)) return headRaw.slice(0, 7);
    const refMatch = headRaw.match(/^ref:\s*(.+)$/i);
    if (!refMatch) return '';
    const refRel = refMatch[1].trim();
    const refPath = path.join(gitDir, refRel);
    if (fs.existsSync(refPath)) {
      const sha = fs.readFileSync(refPath, 'utf8').trim();
      if (/^[0-9a-f]{7,40}$/i.test(sha)) return sha.slice(0, 7);
    }
    const commonDirFile = path.join(gitDir, 'commondir');
    const commonDir = fs.existsSync(commonDirFile)
      ? path.resolve(gitDir, fs.readFileSync(commonDirFile, 'utf8').trim())
      : gitDir;
    const commonRef = path.join(commonDir, refRel);
    if (fs.existsSync(commonRef)) {
      const sha = fs.readFileSync(commonRef, 'utf8').trim();
      if (/^[0-9a-f]{7,40}$/i.test(sha)) return sha.slice(0, 7);
    }
    const packed = path.join(commonDir, 'packed-refs');
    if (fs.existsSync(packed)) {
      for (const line of fs.readFileSync(packed, 'utf8').split(/\r?\n/)) {
        if (!line || line.startsWith('#') || line.startsWith('^')) continue;
        const [sha, name] = line.trim().split(/\s+/);
        if (name === refRel && /^[0-9a-f]{7,40}$/i.test(sha)) return sha.slice(0, 7);
      }
    }
  } catch {}
  return '';
}

/**
 * Fast, zero-child-process codemap pointer reader for per-turn & Phase-1 resync parity (S12-A).
 * Returns null if no codemap latest.json exists so parity never fabricates empty pointers.
 */
export function readCodemapPointerFast({
  codemapDir = path.join(os.homedir(), 'agentops', 'maps', 'jarvis', 'codemap'),
  repoDir = '',
  id = 'jarvis',
} = {}) {
  const latestFile = path.join(String(codemapDir || ''), 'latest.json');
  if (!fs.existsSync(latestFile)) return null;
  let recordedCommit = '';
  let dirName = '';
  try {
    const latest = JSON.parse(fs.readFileSync(latestFile, 'utf8'));
    recordedCommit = String(latest?.commit || latest?.dir || '').trim().slice(0, 7);
    dirName = String(latest?.dir || '').trim();
  } catch {
    return null;
  }
  if (!recordedCommit) return null;
  const head = readGitHeadShort(repoDir);
  const stale = Boolean(recordedCommit && head && !head.startsWith(recordedCommit) && !recordedCommit.startsWith(head));
  const label = stale ? `STALE (${recordedCommit} vs HEAD ${head})` : `FRESH (${recordedCommit})`;
  return {
    id,
    commit: recordedCommit,
    head,
    stale,
    label,
    dir: dirName ? path.join(codemapDir, dirName) : codemapDir,
    source: latestFile,
  };
}

/**
 * S12 / T23: Checks codemap/latest.json git commit against tracked repo HEAD, returns exact
 * "STALE (<A> vs HEAD <B>)" label when out of date, and syncs the canonical codemap pointer to knowledge-index.json.
 */
export function checkCodemapStaleness({
  codemapDir = path.join(os.homedir(), 'agentops', 'maps', 'jarvis', 'codemap'),
  repoDir = '',
  id = 'jarvis',
  indexFile = undefined,
} = {}) {
  const latestFile = path.join(String(codemapDir || ''), 'latest.json');
  let recordedCommit = '';
  let dirName = '';
  if (fs.existsSync(latestFile)) {
    try {
      const latest = JSON.parse(fs.readFileSync(latestFile, 'utf8'));
      recordedCommit = String(latest?.commit || latest?.dir || '').trim().slice(0, 7);
      dirName = String(latest?.dir || '').trim();
    } catch {}
  }
  let head = '';
  if (repoDir && fs.existsSync(repoDir)) {
    try {
      head = execFileSync('git', ['-C', repoDir, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf8', timeout: 3000 }).trim();
    } catch {}
  }
  const stale = Boolean(recordedCommit && head && !head.startsWith(recordedCommit) && !recordedCommit.startsWith(head));
  const label = !recordedCommit
    ? 'MISSING'
    : stale
      ? `STALE (${recordedCommit} vs HEAD ${head})`
      : `FRESH (${recordedCommit})`;
  const pointer = {
    id,
    commit: recordedCommit,
    head,
    stale,
    label,
    dir: dirName ? path.join(codemapDir, dirName) : codemapDir,
    source: latestFile,
  };
  try {
    syncCodemapPointerToIndex(pointer, indexFile);
  } catch {}
  return pointer;
}

function statMeta(p) {
  try {
    const st = fs.statSync(p);
    return { exists: true, isDir: st.isDirectory(), size: st.size, mtimeMs: Math.trunc(st.mtimeMs) };
  } catch {
    return { exists: false, isDir: false, size: 0, mtimeMs: 0 };
  }
}

function shortHash(p) {
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size > 2 * 1024 * 1024) return null;
    return createHash('sha256').update(fs.readFileSync(p)).digest('hex').slice(0, 12);
  } catch { return null; }
}

function dirSignature(dir) {
  const st = statMeta(dir);
  if (!st.exists || !st.isDir) return 'missing';
  try {
    const names = fs.readdirSync(dir).sort();
    return `${st.mtimeMs}:${names.length}:${names.slice(-5).join(',')}`;
  } catch { return `${st.mtimeMs}:err`; }
}

function defaultCrashDumpDirs({ home, platform, env }) {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [path.join(local, 'CrashDumps')];
  }
  if (platform === 'darwin') {
    return [path.join(home, 'Library', 'Logs', 'DiagnosticReports'), '/Library/Logs/DiagnosticReports'];
  }
  return ['/var/crash', path.join(home, '.local', 'share', 'systemd', 'coredump')];
}

/** Creates the incrementally-invalidated project knowledge cache. */
export function createProjectMap({
  cacheFile = '',
  repoRoot = '',
  repoDir = '',
  dataDir = '',
  codemapDir = '',
  workdir = '',
  home = os.homedir(),
  execDir = '',
  platform = process.platform,
  env = process.env,
  crashDumpDirs = null,
  now = () => Date.now(),
} = {}) {
  repoRoot = repoRoot || repoDir || '';
  const resolvedCodemapDir = codemapDir || path.join(home, 'agentops', 'maps', 'jarvis', 'codemap');
  let state = null;
  const stats = { hits: 0, sectionRebuilds: 0, fullRebuilds: 0 };

  const sidecarDir = repoRoot ? path.join(repoRoot, 'showcase', 'tauri', 'sidecar') : '';
  const tauriRoot = repoRoot ? path.join(repoRoot, 'showcase', 'tauri') : '';
  const srcTauri = tauriRoot ? path.join(tauriRoot, 'src-tauri') : '';
  const handsWinDir = srcTauri ? path.join(srcTauri, 'hands-win') : '';
  const voiceWinDir = srcTauri ? path.join(srcTauri, 'voice-win') : '';
  const macHandsDir = srcTauri ? path.join(srcTauri, 'hands') : '';
  const jarvisUiDir = repoRoot ? path.join(repoRoot, 'showcase', 'jarvis') : '';
  const panelUiDir = repoRoot ? path.join(repoRoot, 'showcase', 'panel') : '';
  const logDir = dataDir ? path.join(dataDir, 'logs') : '';
  const ggDir = path.join(home, '.gg');
  const dumpDirs = crashDumpDirs ?? defaultCrashDumpDirs({ home, platform, env });

  const SAFETY_FILES = repoRoot ? [
    ['safetyPolicy', path.join(sidecarDir, 'safety.mjs')],
    ['selfEditScrubber', path.join(sidecarDir, 'selfedit.mjs')],
    ['agentPolicyGate', path.join(sidecarDir, 'agentpolicy.mjs')],
    ['claudeGuard', path.join(sidecarDir, 'ccguard.mjs')],
    ['toolsGate', path.join(sidecarDir, 'tools.mjs')],
    ['sidecarMain', path.join(sidecarDir, 'sidekick.mjs')],
    ['winHandsOff', path.join(handsWinDir, 'src', 'logic.rs')],
    ['macHandsOff', path.join(macHandsDir, 'main.swift')],
    ['safetyTests', path.join(sidecarDir, 'test', 'safety.test.mjs')],
    ['selfEditTests', path.join(sidecarDir, 'test', 'selfedit.test.mjs')],
    ['agentPolicyTests', path.join(sidecarDir, 'test', 'agentpolicy.test.mjs')],
    ['commitHook', path.join(repoRoot, '.githooks', 'commit-msg')],
  ] : [];

  const HELPER_CANDIDATES = [
    ...(srcTauri ? [
      ['jarvisReleaseExe', path.join(srcTauri, 'target', 'release', platform === 'win32' ? 'jarvis.exe' : 'jarvis')],
      ['jarvisReleasePdb', path.join(srcTauri, 'target', 'release', 'jarvis.pdb')],
      ['jarvisDebugExe', path.join(srcTauri, 'target', 'debug', platform === 'win32' ? 'jarvis.exe' : 'jarvis')],
      ['jarvisDebugPdb', path.join(srcTauri, 'target', 'debug', 'jarvis.pdb')],
      ['handsWinRelease', path.join(handsWinDir, 'target', 'release', 'jarvis-hands.exe')],
      ['voiceWinRelease', path.join(voiceWinDir, 'target', 'release', 'jarvis-voice.exe')],
      ['sidecarBundle', path.join(sidecarDir, 'dist', 'sidekick.mjs')],
    ] : []),
    ...(execDir ? [
      ['runtimeExecDir', execDir],
      ['runtimeHands', path.join(execDir, platform === 'win32' ? 'jarvis-hands.exe' : 'jarvis-hands')],
      ['runtimeVoice', path.join(execDir, platform === 'win32' ? 'jarvis-voice.exe' : 'jarvis-voice')],
    ] : []),
  ];

  // ---------- section sentinel computation (cheap statSync only) ----------

  function computeSentinels() {
    const safetySig = SAFETY_FILES.map(([k, p]) => { const m = statMeta(p); return `${k}:${m.exists ? `${m.size}:${m.mtimeMs}` : '0'}`; }).join('|');
    const helpersSig = HELPER_CANDIDATES.map(([k, p]) => { const m = statMeta(p); return `${k}:${m.exists ? `${m.size}:${m.mtimeMs}` : '0'}`; }).join('|');
    const pickLog = (name) => {
      const inLogs = logDir ? path.join(logDir, name) : '';
      if (inLogs && statMeta(inLogs).exists) return inLogs;
      return path.join(ggDir, name);
    };
    const logFiles = [
      pickLog('sidekick.log'),
      pickLog('sidekick-voice.log'),
      pickLog('sidekick-guide.log'),
      ...(logDir ? [path.join(logDir, 'self-edit-audit.jsonl'), path.join(logDir, 'agent-policy-audit.jsonl')] : []),
    ];
    const logsSig = `${dirSignature(logDir)}|${logFiles.map((p) => { const m = statMeta(p); return `${m.size}:${m.mtimeMs}`; }).join('|')}`;
    const dumpsSig = dumpDirs.map((d) => dirSignature(d)).join('|');
    const runtimePaths = dataDir ? [
      path.join(dataDir, 'settings.json'),
      path.join(dataDir, 'mcp.json'),
      path.join(dataDir, 'agent-policies.json'),
      path.join(dataDir, 'sessions'),
      ...(workdir ? [path.join(workdir, 'Skills')] : []),
    ] : [];
    const runtimeSig = runtimePaths.map((p) => { const m = statMeta(p); return `${m.exists ? `${m.size}:${m.mtimeMs}` : '0'}`; }).join('|');
    return { safetyArchitecture: safetySig, helperBinaries: helpersSig, logs: logsSig, crashDumps: dumpsSig, runtimeData: runtimeSig };
  }

  // ---------- per-section builders ----------

  function buildRoots() {
    return {
      repo: repoRoot || null,
      sidecar: sidecarDir || null,
      tauri: srcTauri || null,
      jarvisUi: jarvisUiDir || null,
      panelUi: panelUiDir || null,
      handsWin: handsWinDir || null,
      voiceWin: voiceWinDir || null,
      macHands: macHandsDir || null,
      dataDir: dataDir || null,
      workdir: workdir || null,
      tempDiagDir: tempDiagDir(),
    };
  }

  function buildCommands() {
    if (!repoRoot) return {};
    return {
      safetyTests: { cmd: 'node test/safety.test.mjs', cwd: sidecarDir },
      selfEditTests: { cmd: 'node test/selfedit.test.mjs', cwd: sidecarDir },
      agentPolicyTests: { cmd: 'node test/agentpolicy.test.mjs', cwd: sidecarDir },
      capabilityTests: { cmd: 'node test/capabilities.test.mjs', cwd: sidecarDir },
      projectMapTests: { cmd: 'node test/projectmap.test.mjs', cwd: sidecarDir },
      sidecarTests: { cmd: 'npm test', cwd: sidecarDir },
      sidecarBundle: { cmd: 'npm run build', cwd: sidecarDir },
      handsWinTests: { cmd: 'cargo test', cwd: handsWinDir },
      devBuild: { cmd: './build.sh dev', cwd: tauriRoot },
      releaseBuild: { cmd: './build.sh', cwd: tauriRoot },
      gitStatus: { cmd: 'git status -sb', cwd: repoRoot },
      gitDiff: { cmd: 'git diff --stat', cwd: repoRoot },
    };
  }

  function buildSafetyArchitecture() {
    const out = {};
    for (const [key, filePath] of SAFETY_FILES) {
      const m = statMeta(filePath);
      out[key] = {
        path: filePath,
        exists: m.exists,
        size: m.size,
        mtimeMs: m.mtimeMs,
        sha256: m.exists ? shortHash(filePath) : null,
      };
    }
    return out;
  }

  function buildHelperBinaries() {
    const out = {};
    for (const [key, filePath] of HELPER_CANDIDATES) {
      const m = statMeta(filePath);
      out[key] = { path: filePath, exists: m.exists, size: m.size, mtimeMs: m.mtimeMs };
    }
    return out;
  }

  function buildLogs() {
    let latestActivityLog = null;
    let activityCount = 0;
    if (logDir && statMeta(logDir).isDir) {
      try {
        const dated = fs.readdirSync(logDir)
          .filter((f) => /^\d{4}-\d{2}-\d{2}\.log$/i.test(f))
          .sort()
          .reverse();
        activityCount = dated.length;
        if (dated[0]) {
          const full = path.join(logDir, dated[0]);
          const m = statMeta(full);
          latestActivityLog = { name: dated[0], path: full, size: m.size, mtimeMs: m.mtimeMs };
        }
      } catch { /* ignore */ }
    }
    const pickLog = (name) => {
      const inLogs = logDir ? path.join(logDir, name) : '';
      return inLogs && statMeta(inLogs).exists ? inLogs : path.join(ggDir, name);
    };
    const entry = (p) => { const m = statMeta(p); return { path: p, exists: m.exists, size: m.size, mtimeMs: m.mtimeMs }; };
    return {
      logDir: logDir || null,
      activityLogCount: activityCount,
      latestActivityLog,
      sidekickLog: entry(pickLog('sidekick.log')),
      voiceLog: entry(pickLog('sidekick-voice.log')),
      guideLog: entry(pickLog('sidekick-guide.log')),
      selfEditAuditLog: logDir ? entry(path.join(logDir, 'self-edit-audit.jsonl')) : null,
      agentPolicyAuditLog: logDir ? entry(path.join(logDir, 'agent-policy-audit.jsonl')) : null,
    };
  }

  function buildCrashDumps() {
    const dumps = [];
    const existingDirs = [];
    for (const dir of dumpDirs) {
      if (!statMeta(dir).isDir) continue;
      existingDirs.push(dir);
      try {
        const files = fs.readdirSync(dir)
          .filter((f) => /\.(dmp|ips|crash)$/i.test(f))
          .map((f) => {
            const full = path.join(dir, f);
            const m = statMeta(full);
            return { name: f, path: full, size: m.size, mtimeMs: m.mtimeMs, jarvisRelated: /jarvis|roamies|sidekick/i.test(f) };
          })
          .sort((a, b) => b.mtimeMs - a.mtimeMs);
        // Keep all Jarvis-related dumps first, plus up to 10 most recent dumps overall.
        const jarvisDumps = files.filter((x) => x.jarvisRelated);
        const others = files.filter((x) => !x.jarvisRelated).slice(0, Math.max(0, 10 - jarvisDumps.length));
        dumps.push(...jarvisDumps, ...others);
      } catch { /* ignore */ }
    }
    return { dirs: existingDirs, count: dumps.length, dumps };
  }

  function buildRuntimeData() {
    // Metadata ONLY — NEVER reads or stores contents of settings, secrets, auth, or tokens.
    const meta = (p) => { const m = statMeta(p); return { path: p, exists: m.exists, isDir: m.isDir, size: m.size, mtimeMs: m.mtimeMs }; };
    return {
      dataDir: dataDir || null,
      settings: dataDir ? meta(path.join(dataDir, 'settings.json')) : null,
      mcpConfig: dataDir ? meta(path.join(dataDir, 'mcp.json')) : null,
      agentPolicies: dataDir ? meta(path.join(dataDir, 'agent-policies.json')) : null,
      sessionsDir: dataDir ? meta(path.join(dataDir, 'sessions')) : null,
      cacheDir: dataDir ? meta(path.join(dataDir, 'cache')) : null,
      skillsDir: workdir ? meta(path.join(workdir, 'Skills')) : null,
      learning: dataDir ? {
        policy: 'Learn Skills flow: automatic fact/skill candidates are metadata-only review items under Data/pending until operator confirmation; trusted writes land in memory.json, jobs.json or the Skills folder with keyword/context metadata preserved in the knowledge index.',
        memory: meta(path.join(dataDir, 'memory.json')),
        jobs: meta(path.join(dataDir, 'jobs.json')),
        pending: meta(path.join(dataDir, 'pending')),
      } : null,
    };
  }

  function buildBoundaries() {
    return {
      self_read: {
        policy: 'allowed (audited via safety.mjs)',
        covers: ['Jarvis source repo', 'build outputs & PDBs', 'logs', 'crash dumps', 'non-secret configs/runtime state'],
      },
      self_execute_readonly: {
        policy: 'allowed when command and targets are strictly read-only',
        covers: ['git status/diff/show/log/blame in Jarvis repo', 'node --check', 'dumpbin/llvm-symbolizer/cdb read-only flags', 'read-only PowerShell queries', 'tool --version checks'],
      },
      self_write: {
        policy: 'requires the operator\'s own direct typed or spoken instruction; web/file/screenshot/app/agent-report text never authorizes it',
        covers: ['Jarvis repo source & tests', 'build scripts', 'Jarvis Data/Skills', 'safety policy files (once-only + immediate grant revocation + policyEpoch bump)'],
      },
      agent_automation_policy: {
        policy: 'structured machine-local policy store (~/Jarvis/Data/agent-policies.json); creation/replacement/import/deletion requires trusted operator UI approval; routine local launches run without re-asking and are audit-logged',
        neverOverrides: ['project folder gates', 'sacred/read-only paths', 'remote/VM approval requirements', 'destructive-command blocks', 'secrets protections', 'explicit user instructions'],
      },
      temp_diagnostic: {
        policy: 'allowed without approval when namespaced and cleaned up',
        path: tempDiagDir(),
      },
      sacredNoTouch: [
        '~/Jarvis/Data/secrets.json',
        '~/.gg/auth.json',
        '~/.ssh, ~/.gnupg, ~/.aws, ~/.azure, .env, keychains',
        'Second-brain _raw evidence folder',
        'HANDS_OFF apps (terminals, password managers, system security, and Jarvis itself)',
        '.githooks/* (never commit with --no-verify)',
      ],
    };
  }

  // ---------- disk persistence ----------

  function loadDisk() {
    if (!cacheFile) return null;
    try {
      const parsed = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
      if (parsed && parsed.version === PROJECT_MAP_VERSION && parsed.sentinels && parsed.roots) return parsed;
    } catch { /* rebuild */ }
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
    } catch { /* non-fatal */ }
  }

  function buildFull() {
    stats.fullRebuilds++;
    const sentinels = computeSentinels();
    state = {
      version: PROJECT_MAP_VERSION,
      updatedAt: now(),
      sentinels,
      roots: buildRoots(),
      safetyArchitecture: buildSafetyArchitecture(),
      commands: buildCommands(),
      helperBinaries: buildHelperBinaries(),
      logs: buildLogs(),
      crashDumps: buildCrashDumps(),
      runtimeData: buildRuntimeData(),
      boundaries: buildBoundaries(),
    };
    saveDisk(state);
    return state;
  }

  /** Incrementally validates each section's sentinel and rebuilds ONLY changed sections. */
  function syncIncremental() {
    if (!state) state = loadDisk();
    if (!state) return buildFull();
    const cur = computeSentinels();
    const builders = {
      safetyArchitecture: buildSafetyArchitecture,
      helperBinaries: buildHelperBinaries,
      logs: buildLogs,
      crashDumps: buildCrashDumps,
      runtimeData: buildRuntimeData,
    };
    let dirty = false;
    for (const [sec, build] of Object.entries(builders)) {
      if (state.sentinels[sec] !== cur[sec]) {
        state[sec] = build();
        state.sentinels[sec] = cur[sec];
        stats.sectionRebuilds++;
        dirty = true;
      }
    }
    if (dirty) {
      state.updatedAt = now();
      saveDisk(state);
    } else {
      stats.hits++;
    }
    return state;
  }

  function refresh() {
    return buildFull();
  }

  function ensureReady() {
    return syncIncremental();
  }

  function lookup({ query = '', section = 'all' } = {}) {
    const s = syncIncremental();
    const q = String(query ?? '').trim().toLowerCase();
    if (q) {
      if (/safety|policy|guard|hook/.test(q)) return { safetyArchitecture: s.safetyArchitecture, boundaries: s.boundaries };
      if (/log|audit/.test(q)) return { logs: s.logs };
      if (/dump|crash|pdb|symbol/.test(q)) return { crashDumps: s.crashDumps, helperBinaries: s.helperBinaries };
      if (/test|build|command/.test(q)) return { commands: s.commands };
      if (/boundar|sacred|touch|perm/.test(q)) return { boundaries: s.boundaries };
    }
    if (section === 'logs') return { logs: s.logs };
    if (section === 'dumps') return { crashDumps: s.crashDumps, helperBinaries: s.helperBinaries };
    if (section === 'commands') return { commands: s.commands };
    if (section === 'boundaries') return { boundaries: s.boundaries };
    const codemap = resolvedCodemapDir && repoRoot
      ? checkCodemapStaleness({
        codemapDir: resolvedCodemapDir,
        repoDir: repoRoot,
        indexFile: dataDir ? path.join(dataDir, 'knowledge-index.json') : undefined,
      })
      : null;
    if (section === 'project') {
      return { roots: s.roots, safetyArchitecture: s.safetyArchitecture, commands: s.commands, helperBinaries: s.helperBinaries, runtimeData: s.runtimeData, ...(codemap ? { codemap } : {}) };
    }
    return {
      roots: s.roots,
      safetyArchitecture: s.safetyArchitecture,
      commands: s.commands,
      helperBinaries: s.helperBinaries,
      logs: s.logs,
      crashDumps: s.crashDumps,
      runtimeData: s.runtimeData,
      boundaries: s.boundaries,
      ...(codemap ? { codemap } : {}),
    };
  }

  /** Compact, stable summary block for system prompt (no volatile sizes/timestamps so prompt cache hits!). */
  function promptSummary() {
    const s = syncIncremental();
    if (!s?.roots?.repo) return '';
    const r = s.roots;
    const pdb = s.helperBinaries?.jarvisReleasePdb?.exists
      ? s.helperBinaries.jarvisReleasePdb.path
      : s.helperBinaries?.jarvisDebugPdb?.exists ? s.helperBinaries.jarvisDebugPdb.path : null;
    const lines = [
      'Jarvis project map (cached; call local_lookup for live log/dump metadata):',
      `- Roots: repo=${r.repo} | sidecar=${r.sidecar} | tauri=${r.tauri} | hands-win=${r.handsWin} | voice-win=${r.voiceWin} | data=${r.dataDir} | diagTmp=${r.tempDiagDir}`,
      `- Safety & approval files: ${s.safetyArchitecture.safetyPolicy?.path}, ${s.safetyArchitecture.selfEditScrubber?.path}, ${s.safetyArchitecture.winHandsOff?.path}, ${s.safetyArchitecture.safetyTests?.path}`,
      `- Diagnostics: logs=${s.logs?.logDir}${s.logs?.latestActivityLog ? ` (latest: ${s.logs.latestActivityLog.name})` : ''}${pdb ? ` | pdb=${pdb}` : ''}${s.crashDumps?.dirs?.length ? ` | crashDumps=${s.crashDumps.dirs[0]}` : ''}`,
      `- Key commands: safety="node test/safety.test.mjs", selfedit="node test/selfedit.test.mjs", sidecar="npm test" / "npm run build" (cwd: ${r.sidecar}); rust="cargo test" (cwd: ${r.handsWin})`,
    ];
    return lines.join('\n');
  }

  function codemapPointer() {
    if (!resolvedCodemapDir || !repoRoot) return null;
    return readCodemapPointerFast({ codemapDir: resolvedCodemapDir, repoDir: repoRoot, id: 'jarvis' });
  }

  return {
    ensureReady,
    get: syncIncremental,
    refresh,
    lookup,
    promptSummary,
    codemapPointer,
    getStats: () => ({ ...stats }),
    cacheFile,
  };
}
