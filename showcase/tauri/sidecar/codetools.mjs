// The coding tools on this computer that Jarvis can hand work to: the user's own Claude Code (as the claude_code agent
// type, agents.mjs) and Antigravity (an agent chat opened in its window), plus a fixed list of their management
// commands. Nothing here runs through a shell: programs get an argument list.
import { actionsOffLine } from './toggles.mjs';
import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import { resolveConfirm } from './goallock-confirm.mjs';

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
let claudeCache = null; // { value, at } for default (non-test) lookups, 60 s TTL
export async function findClaudeCode(opts = {}) {
  const { which: find = which, run = runCapture, home = os.homedir(), refresh = false } = opts;
  const useCache = !refresh && opts.which === undefined && opts.run === undefined && opts.home === undefined;
  if (useCache && claudeCache && Date.now() - claudeCache.at < 60_000) return claudeCache.value;
  const local = path.join(home, '.local', 'bin', WIN ? 'claude.exe' : 'claude');
  const executable = find('claude') ?? (fs.existsSync(local) ? local : null);
  if (!executable) {
    if (useCache) claudeCache = { value: null, at: Date.now() };
    return null;
  }
  const [status, version] = await Promise.all([
    run(executable, ['auth', 'status']).catch(() => null),
    run(executable, ['--version']).then((r) => String(r.stdout).trim().split(/\s/)[0] || null, () => null),
  ]);
  const res = { executable, loggedIn: !!status && status.code === 0 && parseAuthStatus(status.stdout).loggedIn, version };
  if (useCache) claudeCache = { value: res, at: Date.now() };
  return res;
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

/** Starts a program that keeps running on its own (Antigravity's window): an argument list, no shell, not waited for. */
export function spawnDetached(file, args, { cwd, env } = {}) {
  const child = spawn(file, args, { cwd, env: { ...process.env, ...env }, detached: true, stdio: 'ignore', windowsHide: false });
  child.on('error', () => {});
  child.unref();
}

// ---------- managing them: a fixed list ----------
// Looking needs no yes; a change is asked every time. Never here (safety.mjs refuses them as commands too): signing
// in or out, purge, setup-token, the billed ultrareview, install, gateway, import, respawn, tunnel, serve-web.
const NAME = /^[\w@./:][\w@./:-]{0,199}$/;
const ACTIONS = {
  claude: {
    mcp_list: { argv: () => ['mcp', 'list'] },
    mcp_get: { name: true, argv: ({ name }) => ['mcp', 'get', name] },
    plugin_list: { argv: () => ['plugin', 'list'] },
    agents_list: { argv: () => ['agents', '--json'] },
    doctor: { argv: () => ['doctor'] },
    version: { argv: () => ['--version'] },
    mcp_add: { change: true, name: true, json: true, argv: ({ name, json }) => ['mcp', 'add-json', '-s', 'user', name, json] },
    mcp_remove: { change: true, name: true, argv: ({ name }) => ['mcp', 'remove', name] },
    plugin_install: { change: true, name: true, argv: ({ name }) => ['plugin', 'install', name] },
    plugin_uninstall: { change: true, name: true, argv: ({ name }) => ['plugin', 'uninstall', name] },
    plugin_enable: { change: true, name: true, argv: ({ name }) => ['plugin', 'enable', name] },
    plugin_disable: { change: true, name: true, argv: ({ name }) => ['plugin', 'disable', name] },
    update: { change: true, argv: () => ['update'] },
  },
  antigravity: {
    list_extensions: { argv: () => ['--list-extensions'] },
    version: { argv: () => ['--version'] },
    install_extension: { change: true, name: true, argv: ({ name }) => ['--install-extension', name] },
    uninstall_extension: { change: true, name: true, argv: ({ name }) => ['--uninstall-extension', name] },
    add_mcp: { change: true, json: true, argv: ({ json }) => ['--add-mcp', json] },
  },
};
const ACTION_NAMES = [...new Set(Object.values(ACTIONS).flatMap((a) => Object.keys(a)))];
/** The argument list for one management action, and whether it changes anything; or { error }. */
export function manageArgv(tool, action, { name, json } = {}) {
  const a = ACTIONS[tool]?.[action];
  if (!a) return { error: `${tool} ${action} isn't one Jarvis runs. It runs: ${Object.entries(ACTIONS).map(([t, list]) => `${t}: ${Object.keys(list).join(', ')}`).join('; ')}.` };
  if (a.name && !NAME.test(String(name ?? ''))) return { error: 'name is needed, as a plain name (letters, digits and @ . / : _ -, not starting with -).' };
  let j;
  if (a.json) { try { j = JSON.stringify(JSON.parse(String(json ?? ''))); } catch { return { error: 'json must be valid JSON.' }; } }
  return { argv: a.argv({ name: a.name ? String(name) : undefined, json: j }), change: !!a.change };
}

const cut = (t, n) => (t.length > n ? `${t.slice(0, n)}\n…(cut off)` : t);
const one = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const shown = (argv) => argv.map((a) => (/[\s"']/.test(a) ? JSON.stringify(a) : a)).join(' ');

/** The chat's tools for them: coding_tool (the list above) and, when Antigravity is installed, use_antigravity. ask is
 *  the plain yes/no (asked even with Skip Allow prompts on); checkFolder is safety's checkProjectFolder. */
export function createCodeTools({ ask, isYes, userName = 'the user', findClaude = findClaudeCode, findAntigravity: findAg = findAntigravity, checkFolder, runCapture: runIt = runCapture, spawnDetached: start = spawnDetached, named = () => null, allowActions = () => true }) {
  // Review fixes (29 Nov): a change or a hand-off needs "Allow file edits and commands" on, and never carries text that
  // names a folder no coding tool may change (Antigravity's agent has no guard of Jarvis's).
  const actionsOff = actionsOffLine(userName);
  const notNamed = (...texts) => { for (const t of texts) { const why = t ? named(String(t)) : null; if (why) throw new Error(`That names a folder no coding tool may change. ${why}`); } };
  const tools = [{
    name: 'coding_tool',
    description: `Manage ${userName}'s coding tools, only when they ask: Claude Code (tool claude) and Antigravity (tool antigravity). Looking needs no yes: claude mcp_list, mcp_get, plugin_list, agents_list (its background sessions), doctor, version; antigravity list_extensions, version. A change asks ${userName} first: claude mcp_add (name and json, the server's definition, added for all their projects), mcp_remove, plugin_install, plugin_uninstall, plugin_enable, plugin_disable (name, like plugin@marketplace), update; antigravity install_extension, uninstall_extension (name: publisher.extension), add_mcp (json with name and command or url).`,
    parameters: z.object({ tool: z.enum(['claude', 'antigravity']), action: z.enum(ACTION_NAMES), name: z.string().max(200).optional(), json: z.string().max(4000).optional() }),
    execute: async ({ tool, action, name, json }, ctx) => {
      const m = manageArgv(tool, action, { name, json });
      if (m.error) throw new Error(m.error);
      if (m.change && !allowActions()) throw new Error(actionsOff);
      notNamed(name, json);
      let file, args = m.argv, env;
      if (tool === 'claude') {
        const cc = await findClaude();
        if (!cc) throw new Error(`Claude Code isn't installed on this computer, so there's nothing to manage. Tell ${userName}.`);
        file = cc.executable;
      } else {
        const ag = findAg();
        if (!ag) throw new Error(`Antigravity isn't installed on this computer. Tell ${userName}.`);
        file = ag.exe; args = [ag.cli, ...args]; env = ag.env;
      }
      const label = `${tool === 'claude' ? 'claude' : 'antigravity-ide'} ${shown(m.argv)}`;
      if (m.change) {
        const runRaw = await ask({ placeholder: `Run ${label}?`, choices: ['Run it', "Don't"] }, ctx?.signal);
        const runAns = resolveConfirm(runRaw, {
          aborted: !!ctx?.signal?.aborted,
          legacyNullAsNo: true,
          isYesFn: isYes,
          userName,
          noMessage: `${userName} said no, so nothing changed.`,
          actionDesc: 'nothing changed.',
        });
        if (!runAns.ok) throw new Error(runAns.message);
      }
      const r = await runIt(file, args, { env, timeoutMs: m.change ? 300_000 : 60_000 });
      const text = `${r.stdout}${r.stderr ? `\n${r.stderr}` : ''}`.trim() || '(no output)';
      return `${label} ${r.code === 0 ? 'ran' : `ended with code ${r.code}`}:\n${cut(text, 8000)}`;
    },
  }];
  if (findAg()) tools.push({
    name: 'use_antigravity',
    description: `Open an agent chat in Antigravity, ${userName}'s coding app, on a project folder with a task: only when ${userName} names Antigravity. It asks them first, then the work happens in Antigravity's own window (its approvals there too) and nothing comes back to you: after it opens, say so in one short line. folder: the project folder (a path). prompt: the task, complete and specific. mode: agent (the default, it makes changes), edit, or ask (questions only).`,
    parameters: z.object({ folder: z.string().min(1).max(400), prompt: z.string().min(1).max(8000), mode: z.enum(['agent', 'edit', 'ask']).optional() }),
    execute: async ({ folder, prompt, mode = 'agent' }, ctx) => {
      if (!allowActions()) throw new Error(actionsOff);
      if (/^\s*-/.test(prompt)) throw new Error("The prompt can't start with a dash (it would be read as an option). Start it with a word.");
      notNamed(prompt);
      const ag = findAg();
      if (!ag) throw new Error(`Antigravity isn't installed on this computer. Tell ${userName}.`);
      const v = checkFolder(folder);
      if (v.level === 'block') throw new Error(v.reason);
      const openRaw = await ask({ placeholder: `Open an agent chat in Antigravity on ${v.path}, in ${mode} mode, with: "${one(prompt, 200)}"?`, choices: ['Open it', "Don't"] }, ctx?.signal);
      const openAns = resolveConfirm(openRaw, {
        aborted: !!ctx?.signal?.aborted,
        legacyNullAsNo: true,
        isYesFn: isYes,
        userName,
        noMessage: `${userName} said no, so nothing was opened.`,
        actionDesc: 'nothing was opened.',
      });
      if (!openAns.ok) throw new Error(openAns.message);
      start(ag.exe, [ag.cli, 'chat', '-m', mode, '-n', prompt], { cwd: v.path, env: ag.env });
      return `Opened an agent chat in Antigravity on ${v.path}. The work happens in its window; nothing comes back here.`;
    },
  });
  return tools;
}
