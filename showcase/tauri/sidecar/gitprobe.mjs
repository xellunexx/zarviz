// The project ledger's look at a repository: where it is, its remotes, and for each worktree the branch, the commit
// and how many files are changed. Until now nothing recorded this: each time it mattered, the model ran git itself,
// and what it found was gone with the conversation.
// It only looks, and that is built in rather than hoped for:
//   - four fixed git commands (PROBE_COMMANDS), run without a shell, each one safety.mjs classes as only looking
//     (test/safety.test.mjs holds them to that);
//   - GIT_OPTIONAL_LOCKS=0, so git does not rewrite its own index while looking; core.fsmonitor=false through the
//     environment, so no program or daemon the repository names is started; no prompt, no fetch, no network;
//   - what it returns holds counts, never file names, and remote addresses without their credentials.
// A look that fails says why and returns nothing else: the ledger then keeps what it last saw, which ages.
// Tested in test/gitprobe.test.mjs.
import { execFile } from 'node:child_process';
import fs from 'node:fs';

export const GIT_ENV = { GIT_OPTIONAL_LOCKS: '0', GIT_TERMINAL_PROMPT: '0', GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'core.fsmonitor', GIT_CONFIG_VALUE_0: 'false' };
export const PROBE_COMMANDS = {
  version: ['version'],
  where: ['rev-parse', '--path-format=absolute', '--show-toplevel', '--git-common-dir'],
  worktrees: ['worktree', 'list', '--porcelain'],
  status: ['status', '--porcelain=v2', '--branch'],
  remotes: ['remote', '-v'],
};

const lines = (text) => String(text ?? '').split(/\r?\n/);
export function parseGitVersion(text) {
  const m = /^git version (\d+)\.(\d+)\.(\d+)/i.exec(String(text ?? '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}
const short = (s, n = 200) => { const t = String(s ?? '').replace(/^fatal:\s*/i, '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
// A path git put in quotes (it does when the name has bytes it would rather not print): its C-style escapes undone.
function unquote(p) {
  if (!/^".*"$/.test(p)) return p;
  const bytes = [];
  const s = p.slice(1, -1), simple = { n: 10, t: 9, r: 13, a: 7, b: 8, f: 12, v: 11, '"': 34, '\\': 92 };
  for (let i = 0; i < s.length; i++) {
    if (s[i] !== '\\') { bytes.push(...Buffer.from(s[i])); continue; }
    const oct = /^[0-7]{3}/.exec(s.slice(i + 1));
    if (oct) { bytes.push(parseInt(oct[0], 8)); i += 3; } else { bytes.push(simple[s[i + 1]] ?? s.charCodeAt(i + 1)); i++; }
  }
  return Buffer.from(bytes).toString('utf8');
}

/** A remote's address without anything that signs in: no user or token in an http(s) address, no password in any
 *  other, no query. An ssh user (git@…) is a name, not a credential, and stays. */
export function cleanRemoteUrl(url) {
  const s = String(url ?? '').trim();
  const m = /^([a-z][a-z0-9+.-]*):\/\/([^/?#]*)(.*)$/i.exec(s);
  if (!m) return s; // git@host:path or a local path: nothing to take out
  const [, scheme, authority, rest] = m;
  const at = authority.lastIndexOf('@');
  const user = at < 0 ? '' : authority.slice(0, at).split(':')[0];
  return `${scheme}://${user && !/^https?$/i.test(scheme) ? `${user}@` : ''}${at < 0 ? authority : authority.slice(at + 1)}${rest.replace(/[?#].*$/, '')}`;
}

/** `git remote -v` → [{ name, url }]: each remote once (where it is fetched from), at most 6. */
export function parseRemotes(text) {
  const out = [];
  for (const l of lines(text)) {
    const m = /^(\S+)\t(.+) \(fetch\)$/.exec(l);
    if (!m || out.some((r) => r.name === m[1]) || m[1].length > 40) continue;
    const url = cleanRemoteUrl(m[2]);
    if (url && url.length <= 300) out.push({ name: m[1], url });
    if (out.length === 6) break;
  }
  return out;
}

/** `git worktree list --porcelain` → [{ path, head, branch, detached, prunable }], the main one first. A bare
 *  repository's entry has no files to look at and is left out. */
export function parseWorktrees(text) {
  const out = [];
  for (const block of String(text ?? '').split(/\r?\n\r?\n/)) {
    const w = { path: null, head: null, branch: null, detached: false, prunable: false };
    let bare = false;
    for (const l of lines(block)) {
      if (l.startsWith('worktree ')) w.path = unquote(l.slice(9).trim());
      else if (l.startsWith('HEAD ')) { const h = l.slice(5).trim(); w.head = /^[0-9a-f]{7,64}$/.test(h) && !/^0+$/.test(h) ? h : null; }
      else if (l.startsWith('branch ')) w.branch = l.slice(7).trim().replace(/^refs\/heads\//, '');
      else if (l === 'detached') w.detached = true;
      else if (l === 'bare') bare = true;
      else if (l === 'prunable' || l.startsWith('prunable ')) w.prunable = true;
    }
    if (w.path && !bare) out.push(w);
  }
  return out;
}

/** `git status --porcelain=v2 --branch` → the branch, the commit (null before the first one), how far it is from
 *  its upstream as of the last fetch (null with none), and three counts. Never a file name. */
export function parseStatus(text) {
  const s = { head: null, branch: null, detached: false, upstream: null, ahead: null, behind: null, modified: 0, untracked: 0, conflicted: 0 };
  for (const l of lines(text)) {
    if (l.startsWith('# branch.oid ')) { const h = l.slice(13).trim(); s.head = /^[0-9a-f]{7,64}$/.test(h) ? h : null; }
    else if (l.startsWith('# branch.head ')) { const b = l.slice(14).trim(); if (b === '(detached)') s.detached = true; else s.branch = b || null; }
    else if (l.startsWith('# branch.upstream ')) s.upstream = l.slice(18).trim() || null;
    else if (l.startsWith('# branch.ab ')) { const m = /^\+(\d+) -(\d+)$/.exec(l.slice(12).trim()); if (m) { s.ahead = Number(m[1]); s.behind = Number(m[2]); } }
    else if (l.startsWith('1 ') || l.startsWith('2 ')) s.modified++;
    else if (l.startsWith('u ')) s.conflicted++;
    else if (l.startsWith('? ')) s.untracked++;
  }
  return s;
}

// git itself: an argument list, no shell, in the folder being looked at, stopped when it takes too long.
function runGit(args, { cwd, timeoutMs }) {
  const env = { ...process.env, ...GIT_ENV };
  for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_EXTERNAL_DIFF']) delete env[k]; // never somewhere else than cwd
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, env, timeout: timeoutMs, windowsHide: true, maxBuffer: 16 << 20, encoding: 'utf8' }, (err, stdout, stderr) => {
      if (!err) return resolve(stdout);
      if (err.killed || err.signal) return reject(new Error(`git ${args[0]} timed out after ${timeoutMs / 1000} s`));
      if (err.code === 'ENOENT') return reject(new Error('git is not installed, or not where programs are looked for'));
      if (/maxBuffer/i.test(String(err.message))) return reject(new Error('too many changes to count'));
      reject(new Error(lines(stderr).find((l) => l.trim()) ?? String(err.message)));
    });
  });
}

/**
 * run(args, { cwd, timeoutMs }) → Promise<text>: git (the seam for tests). timeoutMs: per command. maxWorktrees: how
 * many worktrees are looked into (the rest are counted in `more`). budgetMs: the most one look may take in all.
 */
export function createGitProbe({ run = runGit, timeoutMs = 5000, maxWorktrees = 8, budgetMs = 20_000, now = () => Date.now() } = {}) {
  // The seam may never answer: the limit is kept here too, not only by whoever runs git.
  const ask = (args, cwd) => {
    let timer;
    return Promise.race([
      Promise.resolve().then(() => run(args, { cwd, timeoutMs })),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`git ${args[0]} timed out after ${timeoutMs / 1000} s`)), timeoutMs + 250); }),
    ]).finally(() => clearTimeout(timer));
  };
  // GIT_CONFIG_COUNT only overrides core.fsmonitor on git 2.31 and newer. Before that a repository could still name
  // a program for git status to run, so an older git is refused rather than trusted.
  let supported = null;
  async function ensureSupported(cwd) {
    if (supported != null) return;
    const v = parseGitVersion(await ask(PROBE_COMMANDS.version, cwd));
    supported = !!v && (v[0] > 2 || (v[0] === 2 && v[1] >= 31));
    if (!supported) throw new Error(`git 2.31 or newer is required for a safe read-only probe${v ? ` (this is ${v.join('.')})` : ''}`);
  }
  const failed = (at) => (error) => ({ ok: false, at, error: short(error) || 'git failed' });

  /** Harmless identity only: repository root, common dir and worktree metadata. No remotes, no status, no content
   *  comparison. Registration may use this before the operator's press; measurement may not happen until after it. */
  async function identify(root, { mayLook = () => null } = {}) {
    const at = now(), no = failed(at);
    if (!fs.existsSync(root)) return no('that folder is not there');
    const refused = mayLook(root);
    if (refused) return no(refused);
    try {
      await ensureSupported(root);
      const [top, common] = lines(await ask(PROBE_COMMANDS.where, root)).map((l) => l.trim()).filter(Boolean);
      if (!top || !common) return no('git did not say where the repository is');
      const worktrees = parseWorktrees(await ask(PROBE_COMMANDS.worktrees, root));
      return { ok: true, at, data: { root: top, commonDir: common, worktrees } };
    } catch (e) { return no(e?.message ?? e); }
  }

  /** One full measured look. → { ok: true, at, data: { root, commonDir, remotes, worktrees, more } } or failure.
   *  mayLook(folder) → why not (text), or null: asked about every folder git is run in, the one named and each
   *  worktree, before git runs there. A refused worktree is listed with the reason and not looked into. */
  async function look(root, opts = {}) {
    const identity = await identify(root, opts);
    if (!identity.ok) return identity;
    const { at } = identity, t0 = Date.now(), no = failed(at), mayLook = opts.mayLook ?? (() => null);
    try {
      const listed = identity.data.worktrees;
      const remotes = parseRemotes(await ask(PROBE_COMMANDS.remotes, root));
      const worktrees = [];
      for (const w of listed.slice(0, maxWorktrees)) {
        if (w.prunable) { worktrees.push(w); continue; } // its folder is gone: listed, nothing to look into
        const keptOut = mayLook(w.path);
        if (keptOut) { worktrees.push({ ...w, error: short(keptOut) }); continue; }
        if (Date.now() - t0 > budgetMs) { worktrees.push({ ...w, error: 'the time for one look ran out' }); continue; }
        try {
          const s = parseStatus(await ask(PROBE_COMMANDS.status, w.path));
          worktrees.push({ path: w.path, head: s.head, branch: s.branch, detached: s.detached, prunable: false, upstream: s.upstream, ahead: s.ahead, behind: s.behind, modified: s.modified, untracked: s.untracked, conflicted: s.conflicted });
        } catch (e) { worktrees.push({ ...w, error: short(e?.message ?? e) || 'git failed' }); }
      }
      return { ok: true, at, data: { root: identity.data.root, commonDir: identity.data.commonDir, remotes, worktrees, more: Math.max(0, listed.length - maxWorktrees) } };
    } catch (e) { return no(e?.message ?? e); }
  }
  return { identify, look };
}
