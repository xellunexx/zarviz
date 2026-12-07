// Goal Lock acceptance (design P7 / R-ACCEPT): Jarvis's own code runs the locked proof command on a frozen copy of
// the work and decides pass/fail against the locked `expected`. Never delegated, never decided by the model, never
// closes anything itself: a pass only lets the closeout card be raised; closing still takes Xel's trusted click.
// Git targets run in an ephemeral detached worktree of HEAD (uncommitted changes are not part of the proof); every
// run gets an isolated HOME/USERPROFILE; both are removed in `finally`. Worktrees live under the OS temp folder, not
// ~/Jarvis/Data (a locked folder for commands), and orphans from a crash are removed at boot by pruneAcceptOrphans().
import { execFileSync, execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ACCEPT_TIMEOUT_MS = 15 * 60_000;
export const OUTPUT_TAIL_CHARS = 2000;
const MAX_OUTPUT_BYTES = 4 << 20;
const GIT_ENV = { GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' };
export const acceptRoot = (tmpDir = os.tmpdir()) => path.join(tmpDir, 'jarvis-goallock-verify');

/** Pass rule (Xel D2, 2026-12-07): exit code 0 AND the trimmed expected text appears in stdout+stderr. */
export function matchesExpected({ exitCode, output, expected }) {
  const want = String(expected ?? '').trim();
  return exitCode === 0 && want.length > 0 && String(output ?? '').includes(want);
}

const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true, env: { ...process.env, ...GIT_ENV }, stdio: ['ignore', 'pipe', 'pipe'] });

function killTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') execFile('taskkill', ['/PID', String(child.pid), '/T', '/F'], { windowsHide: true }, () => {});
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch {} } }
}

/** Runs one shell command; on timeout kills the whole process tree. shellFor is tools.mjs's (run_command's shell). */
export function runShell(command, { cwd, env, timeoutMs = ACCEPT_TIMEOUT_MS, shellFor }) {
  const [sh, args, opts] = shellFor(command);
  return new Promise((resolve) => {
    let stdout = '', stderr = '', bytes = 0, timedOut = false, settled = false;
    const child = spawn(sh, args, { ...opts, cwd, env, windowsHide: true, detached: process.platform !== 'win32' });
    const take = (which) => (d) => { if (bytes > MAX_OUTPUT_BYTES) return; bytes += d.length; if (which === 'out') stdout += d; else stderr += d; };
    child.stdout?.on('data', take('out'));
    child.stderr?.on('data', take('err'));
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, timeoutMs);
    const done = (exitCode, error = null) => { if (settled) return; settled = true; clearTimeout(timer); resolve({ exitCode, stdout, stderr, timedOut, error }); };
    child.on('error', (e) => done(null, String(e?.message ?? e)));
    child.on('close', (code) => done(timedOut ? null : code));
  });
}

const tail = (s, n = OUTPUT_TAIL_CHARS) => (s.length > n ? `…${s.slice(-n)}` : s);

/**
 * Runs the job's locked oracle. classify(command, cwd) -> { blocked, reason } is run_command's safety classifier;
 * a BLOCK fails acceptance (no Allow prompt: Xel's click on the goal card approved this exact, SHA-frozen command).
 */
export async function runAcceptance({ job, classify, shellFor, timeoutMs = ACCEPT_TIMEOUT_MS, now = () => Date.now(), tmpDir = os.tmpdir(), baseEnv = process.env }) {
  const o = job?.goal?.oracle;
  if (!o?.sha256) throw new Error(`Goal Lock job ${job?.id ?? '?'} has no locked goal to verify.`);
  const started = now();
  const home = fs.mkdtempSync(path.join(tmpDir, 'jarvis-accept-home-'));
  let wt = null, top = null, headSha = null;
  try {
    let runCwd = path.resolve(o.cwd);
    if (o.targetType === 'git') {
      top = git(['rev-parse', '--show-toplevel'], runCwd).trim();
      const rel = path.relative(path.resolve(top), runCwd);
      fs.mkdirSync(acceptRoot(tmpDir), { recursive: true });
      wt = path.join(acceptRoot(tmpDir), `wt-${job.id}-${started}`);
      git(['worktree', 'add', '--detach', wt, 'HEAD'], top);
      headSha = git(['rev-parse', 'HEAD'], wt).trim();
      runCwd = path.join(wt, rel);
    }
    const v = classify(o.command, runCwd);
    if (v?.blocked) return { passed: false, exitCode: null, timedOut: false, matched: false, headSha, outputTail: '', ms: now() - started, error: `Blocked for safety: ${v.reason}` };
    const env = { ...baseEnv, HOME: home, USERPROFILE: home };
    const r = await runShell(o.command, { cwd: runCwd, env, timeoutMs, shellFor });
    const output = `${r.stdout}${r.stderr ? `\n${r.stderr}` : ''}`;
    const matched = String(output).includes(String(o.expected).trim());
    const passed = !r.timedOut && !r.error && matchesExpected({ exitCode: r.exitCode, output, expected: o.expected });
    return { passed, exitCode: r.exitCode, timedOut: r.timedOut, matched, headSha, outputTail: tail(output.trim()), ms: now() - started, error: r.error };
  } finally {
    if (wt) {
      try { git(['worktree', 'remove', '--force', wt], top); } catch {}
      try { fs.rmSync(wt, { recursive: true, force: true }); } catch {}
      try { git(['worktree', 'prune'], top); } catch {}
    }
    try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
  }
}

/** Boot: remove acceptance worktrees left by a crash (their repos drop the stale entries on the next prune/gc). */
export function pruneAcceptOrphans({ tmpDir = os.tmpdir() } = {}) {
  const root = acceptRoot(tmpDir);
  let removed = 0;
  let names = [];
  try { names = fs.readdirSync(root); } catch { return 0; }
  for (const n of names) {
    if (!n.startsWith('wt-')) continue;
    try { fs.rmSync(path.join(root, n), { recursive: true, force: true }); removed++; } catch {}
  }
  return removed;
}
