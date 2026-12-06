// Verified process-tree termination for Stop on agent/lane cards (S02 / O14 / R13 / T26).
// Snapshots descendant PIDs BEFORE killing so detached grandchildren cannot escape via reparenting,
// kills the full tree by PID (never by image name), and polls until zero processes remain alive.
import { execFile } from 'node:child_process';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function isPidAlive(pid) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0) return false;
  try { process.kill(n, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

function execText(cmd, args, timeoutMs = 4000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true }, (err, stdout) => {
      resolve({ ok: !err, stdout: String(stdout ?? ''), error: err ? String(err.message ?? err) : null });
    });
  });
}

/** Lists all descendant PIDs of rootPid (excluding rootPid itself), breadth-first. */
export async function listDescendantPids(rootPid, { platform = process.platform, run = execText } = {}) {
  const root = Number(rootPid);
  if (!Number.isInteger(root) || root <= 0) return [];
  let out = '';
  if (platform === 'win32') {
    const r = await run('powershell.exe', [
      '-NoProfile', '-NonInteractive', '-Command',
      'Get-CimInstance Win32_Process | ForEach-Object { "$($_.ProcessId) $($_.ParentProcessId)" }',
    ], 4000);
    if (!r.ok) return [];
    out = r.stdout;
  } else {
    const r = await run('ps', ['-eo', 'pid=,ppid='], 4000);
    if (!r.ok) return [];
    out = r.stdout;
  }
  const byParent = new Map();
  for (const line of out.split(/\r?\n/)) {
    const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]), ppid = Number(m[2]);
    if (!byParent.has(ppid)) byParent.set(ppid, []);
    byParent.get(ppid).push(pid);
  }
  const seen = new Set([root]);
  const queue = [root];
  const descendants = [];
  while (queue.length) {
    const cur = queue.shift();
    for (const child of byParent.get(cur) ?? []) {
      if (seen.has(child) || child === process.pid) continue;
      seen.add(child);
      descendants.push(child);
      queue.push(child);
    }
  }
  return descendants;
}

async function defaultKillPid(pid, { platform = process.platform, run = execText } = {}) {
  const n = Number(pid);
  if (!Number.isInteger(n) || n <= 0 || n === process.pid) return { ok: true };
  if (platform === 'win32') {
    const r = await run('taskkill.exe', ['/PID', String(n), '/T', '/F'], 4000);
    return { ok: r.ok || !isPidAlive(n), error: r.error };
  }
  try { process.kill(-n, 'SIGKILL'); } catch {
    try { process.kill(n, 'SIGKILL'); } catch {}
  }
  return { ok: !isPidAlive(n) };
}

/**
 * Ends rootPid and its entire descendant tree, then verifies zero processes remain alive within timeoutMs.
 * Returns { ok: true, killed: number[], survivors: [] } or { ok: false, killed: number[], survivors: number[], error: string }.
 */
export async function killTreeVerified(rootPid, {
  timeoutMs = 5000,
  pollMs = 100,
  listDescendants = listDescendantPids,
  killPid = defaultKillPid,
  isAlive = isPidAlive,
} = {}) {
  const root = Number(rootPid);
  if (!Number.isInteger(root) || root <= 0 || root === process.pid) {
    return { ok: false, killed: [], survivors: [], error: `Invalid PID: ${rootPid}` };
  }
  const descendants = await Promise.resolve(listDescendants(root)).catch(() => []);
  const targets = [...new Set([root, ...descendants.filter((p) => Number.isInteger(p) && p > 0 && p !== process.pid)])];
  let lastError = null;

  // Kill root tree first (handles active children), then any pre-snapshotted detached descendants still alive.
  for (const pid of targets) {
    if (!isAlive(pid)) continue;
    const r = await Promise.resolve(killPid(pid)).catch((e) => ({ ok: false, error: String(e?.message ?? e) }));
    if (r && r.ok === false && r.error) lastError = r.error;
  }

  const deadline = Date.now() + Math.max(200, timeoutMs);
  let survivors = targets.filter((p) => isAlive(p));
  while (survivors.length && Date.now() < deadline) {
    await sleep(pollMs);
    for (const pid of survivors) {
      if (!isAlive(pid)) continue;
      await Promise.resolve(killPid(pid)).catch(() => {});
    }
    survivors = targets.filter((p) => isAlive(p));
  }

  const killed = targets.filter((p) => !survivors.includes(p));
  if (survivors.length) {
    return {
      ok: false,
      killed,
      survivors,
      error: lastError || `Process(es) still alive after stop: PID ${survivors.join(', ')}`,
    };
  }
  return { ok: true, killed, survivors: [] };
}
