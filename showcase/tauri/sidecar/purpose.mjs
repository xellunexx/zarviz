// What a lane is for, so the news says what the operator needs to hear and not what tools do on their own.
// Why (3 Dec): every Claude Code session whose process went away was told as "stopped" news, and 329 of December's
// 645 lanes were sessions a memory plugin starts in its own data folder for a few seconds each. Telling each lane once
// can not fix that: the tool makes a new lane every time. The fix is a purpose class, decided in this order:
//   1. who launched it, as the ledger has it (launchedBy): Jarvis or AgentOps → delegated-work, the operator → user-work;
//   2. a registered folder that holds its working folder (the most specific one): that folder's purpose;
//   3. nothing says: unknown. Unknown is never taken for user-work, nor for infrastructure, and stays news.
// The folders are found from what is installed (adapters: Claude Code's plugins today) and kept in a file the
// operator can edit (DATA_DIR/infrastructure-roots.json): a folder they turn off stays off, folders they add are kept,
// and no product name is written here. Only the operator writes that file by hand: Jarvis's own tools can not write
// into its Data folder (safety.mjs), so an agent can not hide its own lanes.
// Purpose is worked out from what the ledger already holds (the lane's folder and launcher), at the moment it is
// needed, so the ledger's records and their format do not change (an older Jarvis reads the same journal).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PURPOSES = ['user-work', 'delegated-work', 'infrastructure', 'system', 'unknown'];
// Whose ends are not news one by one (lanes.mjs): they are counted together instead.
export const QUIET_PURPOSES = ['infrastructure', 'system'];
export const REGISTRY_VERSION = 1;
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ABOUT = "Folders whose Claude Code sessions are tools' own background work, not yours: their ends are counted together instead of told one by one. Found from what is installed; yours to edit. Set \"enabled\": false to turn one off (it stays off), or add your own: { \"path\": \"<absolute folder>\", \"purpose\": \"infrastructure\" | \"system\" | \"user-work\", \"enabled\": true, \"source\": \"operator\" }. The most specific folder wins.";

const isDir = (p) => { try { return fs.statSync(p).isDirectory(); } catch { return false; } };
const foldOf = (platform) => (p) => { const s = String(p ?? '').replace(/\\/g, '/').replace(/\/+$/, ''); return platform === 'win32' ? s.toLowerCase() : s; };
const within = (fold, child, dir) => { const c = fold(child), d = fold(dir); return !!d && (c === d || c.startsWith(`${d}/`)); };

/** Adapter: the folders of the Claude Code plugins installed for this user. → { ok: true, roots: [{ path, owner,
 *  how }] } or { ok: false, error }. Two kinds, both read from what is on disk:
 *  - each folder in <plugins>/data: Claude Code's own data folder for a plugin (its CLAUDE_PLUGIN_DATA);
 *  - a home folder named after an installed plugin (~/.<name>), where a plugin keeps its own data.
 *  Never a root: the home folder itself, or a folder that holds the plugins folder (the host's own settings). */
export function claudePluginRoots({ home = os.homedir(), pluginsDir = path.join(home, '.claude', 'plugins'), platform = process.platform } = {}) {
  const fold = foldOf(platform);
  let list;
  try { list = JSON.parse(fs.readFileSync(path.join(pluginsDir, 'installed_plugins.json'), 'utf8')); }
  catch (e) { return e?.code === 'ENOENT' ? { ok: true, roots: [] } : { ok: false, error: "Claude Code's installed plugins list could not be read" }; }
  const ids = Object.keys(list?.plugins && typeof list.plugins === 'object' ? list.plugins : {});
  const named = new Map(); // "<name>-<marketplace>" → id, for its data folder's name
  const roots = [];
  const add = (p, owner, how) => {
    if (within(fold, home, p) || within(fold, pluginsDir, p)) return; // the home folder, or one that holds the plugins
    if (roots.some((r) => fold(r.path) === fold(p))) return;
    roots.push({ path: p, owner, how });
  };
  for (const id of ids) {
    const at = id.lastIndexOf('@'), name = at > 0 ? id.slice(0, at) : id, market = at > 0 ? id.slice(at + 1) : '';
    if (!PLAIN_NAME.test(name) || (market && !PLAIN_NAME.test(market))) continue;
    if (market) named.set(`${name}-${market}`, id);
    const own = path.join(home, `.${name}`);
    if (isDir(own)) add(own, `claude-code-plugin:${id}`, 'home-folder-named-after-plugin');
  }
  let data = [];
  try { data = fs.readdirSync(path.join(pluginsDir, 'data'), { withFileTypes: true }).filter((d) => d.isDirectory() && PLAIN_NAME.test(d.name)).map((d) => d.name); } catch { /* none */ }
  for (const d of data) {
    const id = named.get(d);
    add(path.join(pluginsDir, 'data', d), id ? `claude-code-plugin:${id}` : `claude-code-plugin-data:${d}`, 'plugin-data-folder');
  }
  return { ok: true, roots };
}

// One root as the file holds it, or null when it can not be used (counted, and left in the file as it is).
function usable(r) {
  if (!r || typeof r !== 'object' || typeof r.path !== 'string' || !path.isAbsolute(r.path) || r.path.length > 400) return null;
  if (!PURPOSES.includes(r.purpose) || r.purpose === 'unknown' || r.purpose === 'delegated-work') return null;
  return { path: r.path, purpose: r.purpose, enabled: r.enabled !== false, source: r.source === 'operator' ? 'operator' : 'discovered', owner: typeof r.owner === 'string' ? r.owner.slice(0, 160) : null };
}

/**
 * file: the registry (DATA_DIR/infrastructure-roots.json). adapters: [() → { ok, roots: [{ path, owner, how }] }].
 * log(kind, data). → { refresh(), roots(), purposeOf(lane) }. Never throws.
 * refresh(): reads the file (when it changed), asks the adapters, adds what is new as discovered and enabled, and
 * writes the file only when something was added. A file that does not parse (an edit in progress) is never written
 * over: the last good copy stands until it parses again.
 */
export function createPurposeRegistry({ file, adapters = [], now = () => Date.now(), log = () => {}, platform = process.platform } = {}) {
  const fold = foldOf(platform);
  const say = (data) => { try { log('purpose_registry', data); } catch { /* the log never breaks a look */ } };
  let raw = null, good = [], stamp = null, broken = false;
  function load() {
    let st = null;
    try { st = fs.statSync(file); } catch { /* not there yet */ }
    const s = st ? `${st.mtimeMs}:${st.size}` : 'none';
    if (s === stamp) return;
    stamp = s;
    if (!st) { raw = { version: REGISTRY_VERSION, about: ABOUT, roots: [] }; good = []; broken = false; return; }
    let j;
    try { j = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { j = null; }
    if (!j || typeof j !== 'object' || !Array.isArray(j.roots)) {
      if (!broken) say({ error: 'the registry could not be read; the last good copy stands and the file is left as it is', file });
      broken = true;
      return;
    }
    broken = false;
    raw = j;
    good = j.roots.map(usable).filter(Boolean);
    const ignored = j.roots.length - good.length;
    say({ roots: good.length, enabled: good.filter((r) => r.enabled).length, ...(ignored ? { ignored } : {}) });
  }
  function refresh() {
    try {
      load();
      if (broken) return;
      const found = [];
      for (const a of adapters) {
        let r;
        try { r = a(); } catch (e) { r = { ok: false, error: String(e?.message ?? e).slice(0, 120) }; }
        if (!r?.ok) { say({ adapter_error: r?.error ?? 'no answer' }); continue; }
        for (const x of r.roots ?? []) if (x?.path && path.isAbsolute(x.path)) found.push(x);
      }
      const known = new Set(raw.roots.map((r) => fold(r?.path)));
      const added = found.filter((x) => !known.has(fold(x.path)) && (known.add(fold(x.path)), true))
        .map((x) => ({ path: x.path, purpose: 'infrastructure', enabled: true, source: 'discovered', owner: x.owner ?? null, how: x.how ?? null, discoveredAt: new Date(now()).toISOString() }));
      if (!added.length) return;
      const next = { version: REGISTRY_VERSION, about: ABOUT, ...raw, roots: [...raw.roots, ...added] };
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const part = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(part, `${JSON.stringify(next, null, 2)}\n`);
      fs.renameSync(part, file);
      say({ added: added.map((r) => ({ path: r.path, owner: r.owner, how: r.how })) });
      stamp = null;
      load();
    } catch (e) { say({ error: String(e?.message ?? e).slice(0, 160) }); }
  }
  /** lane: the ledger's lane ({ launchedBy, where: { dir } }) or a view ({ launchedBy, dir }). →
   *  { purpose, why, root? } where root is the registered folder that decided it. */
  function purposeOf(lane) {
    const by = lane?.launchedBy;
    if (by === 'jarvis' || by === 'agentops') return { purpose: 'delegated-work', why: `launched by ${by}` };
    if (by === 'operator') return { purpose: 'user-work', why: 'launched by the operator' };
    const dir = lane?.where?.dir ?? lane?.dir;
    let best = null;
    if (dir) for (const r of good) if (r.enabled && within(fold, dir, r.path) && (!best || fold(r.path).length > fold(best.path).length)) best = r;
    if (best) return { purpose: best.purpose, why: 'registered folder', root: best };
    return { purpose: 'unknown', why: 'no producer tag and no registered folder holds it' };
  }
  return { refresh, roots: () => good.slice(), purposeOf, file };
}
