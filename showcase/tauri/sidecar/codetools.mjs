// The coding tools on this computer that Jarvis can hand work to: the user's own Claude Code (as the claude_code agent
// type, agents.mjs) and Antigravity (an agent chat opened in its window), plus a fixed list of their management
// commands. Nothing here runs through a shell: programs get an argument list.
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const WIN = process.platform === 'win32';

/** A program on PATH (with Windows' extensions), or null. */
export function which(name, { env = process.env } = {}) {
  const exts = WIN ? (env.PATHEXT || '.EXE;.CMD;.BAT').split(';').filter(Boolean) : [''];
  for (const dir of String(env.PATH ?? env.Path ?? '').split(path.delimiter).filter(Boolean)) {
    for (const ext of ['', ...exts]) {
      const p = path.join(dir, name + ext.toLowerCase());
      try { if (fs.statSync(p).isFile()) return p; } catch {}
    }
  }
  return null;
}

/** Runs a program with an argument list (no shell) and gives back its output; rejects on a timeout. */
export function runCapture(file, args, { cwd, env, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    execFile(file, args, { cwd, env: env ? { ...process.env, ...env } : process.env, timeout: timeoutMs, windowsHide: true, maxBuffer: 4 << 20 }, (err, stdout, stderr) => {
      if (err && (err.killed || err.code === 'ENOENT')) return reject(err);
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
    });
  });
}

/** Only whether `claude auth status` says it's signed in; nothing else of its output is kept. */
export function parseAuthStatus(text) {
  try { return { loggedIn: JSON.parse(String(text)).loggedIn === true }; } catch { return { loggedIn: false }; }
}

/** The user's own Claude Code: on PATH, else its standard install path. null when it isn't installed. */
export async function findClaudeCode({ which: find = which, run = runCapture, home = os.homedir() } = {}) {
  const local = path.join(home, '.local', 'bin', WIN ? 'claude.exe' : 'claude');
  const executable = find('claude') ?? (fs.existsSync(local) ? local : null);
  if (!executable) return null;
  const status = await run(executable, ['auth', 'status']).catch(() => null);
  const version = await run(executable, ['--version']).then((r) => String(r.stdout).trim().split(/\s/)[0] || null, () => null);
  return { executable, loggedIn: !!status && status.code === 0 && parseAuthStatus(status.stdout).loggedIn, version };
}

/** Antigravity's command line as its bin/antigravity-ide.cmd runs it: the IDE program running cli.js as Node. */
export function findAntigravity({ which: find = which, localAppData = process.env.LOCALAPPDATA ?? '' } = {}) {
  const roots = [];
  const onPath = find('antigravity-ide');
  if (onPath) roots.push(path.dirname(path.dirname(onPath)));
  if (localAppData) roots.push(path.join(localAppData, 'Programs', 'Antigravity IDE'));
  for (const root of roots) {
    const exe = path.join(root, 'Antigravity IDE.exe'), cli = path.join(root, 'resources', 'app', 'out', 'cli.js');
    if (fs.existsSync(exe) && fs.existsSync(cli)) return { exe, cli, env: { VSCODE_DEV: '', ELECTRON_RUN_AS_NODE: '1' } };
  }
  return null;
}
