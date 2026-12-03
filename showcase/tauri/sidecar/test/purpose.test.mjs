// What a lane is for (purpose.mjs), and the folders that hold tools' own background work. 3 Dec: 329 of December's
// 645 lanes were Claude Code sessions a memory plugin starts in its own data folder, each a few seconds long, and
// every one was told as "stopped" news. The fix is a purpose class, never a product name: the folders are found from
// what is installed and kept in a registry the operator can edit; a folder nothing says anything about stays unknown.
//   A. Discovery from a Claude Code plugins folder (installed_plugins.json), on a fake home.
//   B. The registry file: discovered roots added once, the operator's own edits kept, a broken file never written over.
//   C. purposeOf: launched by Jarvis or AgentOps, under a root (the most specific one wins), or unknown.
//   D. The lane registry (lanes.mjs): an infrastructure session's end is recorded and not told; a project session's
//      end is told; lane_status and the live line show the infrastructure ones as one count; the switch puts it back.
// Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createLedger } from '../ledger.mjs';
import { createLanes } from '../lanes.mjs';
import { PURPOSES, claudePluginRoots, createPurposeRegistry } from '../purpose.mjs';

const T = 1_796_000_000_000, MIN = 60_000;
const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-purpose-')));
const mk = (...p) => { const d = path.join(...p); fs.mkdirSync(d, { recursive: true }); return d; };
const slash = (p) => p.split(path.sep).join('/');

try {
  // ---------- A. discovery from what is installed ----------
  const home = mk(tmp, 'home');
  const plugins = mk(home, '.claude', 'plugins');
  fs.writeFileSync(path.join(plugins, 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: {
    'memtool@someone': [{ scope: 'user', installPath: path.join(plugins, 'cache', 'someone', 'memtool', '1.0.0') }],
    'quiet@market': [{ scope: 'user' }], // installed, and no folder of its own anywhere
    'claude@trick': [{ scope: 'user' }], // a home folder by its name would be the plugins' own host: never a root
    '../escape@bad': [{ scope: 'user' }], // not a plain name: ignored
  } }));
  const memData = mk(home, '.memtool'); // a plugin that keeps its work in a home folder named after it
  mk(memData, 'observer-sessions', '17');
  const pluginData = mk(plugins, 'data', 'memtool-someone'); // Claude Code's own per-plugin data folder
  mk(plugins, 'data', 'skills-inline'); // a data folder for a plugin the desktop app synced (not in the list)
  mk(home, '.escape');
  const found = claudePluginRoots({ home });
  assert.equal(found.ok, true);
  const byPath = Object.fromEntries(found.roots.map((r) => [r.path, r]));
  assert.deepEqual(Object.keys(byPath).sort(), [memData, pluginData, path.join(plugins, 'data', 'skills-inline')].sort(), 'each installed plugin\'s own folders, and nothing else');
  assert.deepEqual([byPath[memData].owner, byPath[memData].how], ['claude-code-plugin:memtool@someone', 'home-folder-named-after-plugin']);
  assert.deepEqual([byPath[pluginData].owner, byPath[pluginData].how], ['claude-code-plugin:memtool@someone', 'plugin-data-folder']);
  assert.equal(byPath[path.join(plugins, 'data', 'skills-inline')].owner, 'claude-code-plugin-data:skills-inline');
  assert.ok(!found.roots.some((r) => r.path === path.join(home, '.claude')), 'the folder that holds the plugins is never a root');
  assert.deepEqual(claudePluginRoots({ home: path.join(tmp, 'nobody') }), { ok: true, roots: [] }, 'no Claude Code: nothing found, nothing wrong');
  fs.writeFileSync(path.join(mk(tmp, 'broken', '.claude', 'plugins'), 'installed_plugins.json'), '{ not json');
  assert.equal(claudePluginRoots({ home: path.join(tmp, 'broken') }).ok, false, 'an unreadable list is said, not taken for none');

  // ---------- B. the registry file ----------
  const file = path.join(mk(tmp, 'data'), 'infrastructure-roots.json');
  const logged = [];
  let now = T;
  const reg = createPurposeRegistry({ file, adapters: [() => claudePluginRoots({ home })], now: () => now, log: (k, d) => logged.push([k, d]) });
  reg.refresh();
  let saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.version, 1);
  assert.equal(saved.roots.length, 3);
  assert.ok(saved.roots.every((r) => r.source === 'discovered' && r.enabled === true && r.purpose === 'infrastructure'));
  const written = fs.statSync(file).mtimeMs;
  now += MIN;
  reg.refresh();
  assert.equal(fs.statSync(file).mtimeMs, written, 'nothing new found: the file is not written again');

  // The operator turns one off and adds their own folders; a later look keeps both and adds what is new.
  saved.roots.find((r) => r.path === pluginData).enabled = false;
  const mine = mk(memData, 'my-notes');
  saved.roots.push({ path: mine, purpose: 'user-work', enabled: true, source: 'operator' });
  saved.roots.push({ path: 'relative/path', purpose: 'infrastructure', enabled: true, source: 'operator' }); // not absolute: ignored
  saved.roots.push({ path: mk(tmp, 'svc'), purpose: 'made-up', enabled: true, source: 'operator' }); // no such purpose: ignored
  fs.writeFileSync(file, JSON.stringify(saved, null, 2));
  const late = mk(plugins, 'data', 'late-plugin');
  now += MIN;
  reg.refresh();
  saved = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.equal(saved.roots.find((r) => r.path === pluginData).enabled, false, 'a root the operator turned off stays off');
  assert.ok(saved.roots.some((r) => r.path === mine && r.source === 'operator'), "the operator's own root is kept");
  assert.ok(saved.roots.some((r) => r.path === late && r.source === 'discovered'), 'a newly found one is added');
  assert.ok(saved.roots.some((r) => r.path === 'relative/path'), "a line the operator wrote is never removed, even one that is not used");
  assert.ok(logged.some(([k, d]) => k === 'purpose_registry' && d.ignored === 2), 'the two it can not use are counted in the log');

  // A broken file (the operator in the middle of an edit) is never written over, and the last good copy stands.
  const good = reg.roots().length;
  fs.writeFileSync(file, '{ "roots": [ oops');
  now += MIN;
  reg.refresh();
  assert.equal(fs.readFileSync(file, 'utf8'), '{ "roots": [ oops', 'never written over');
  assert.equal(reg.roots().length, good, 'the last good copy stands');
  assert.ok(logged.some(([k, d]) => k === 'purpose_registry' && /could not be read/.test(d.error ?? '')));

  // ---------- C. what a lane is for ----------
  fs.writeFileSync(file, JSON.stringify(saved, null, 2));
  reg.refresh();
  const lane = (launchedBy, dir) => ({ launchedBy, where: { dir } });
  assert.deepEqual(PURPOSES, ['user-work', 'delegated-work', 'infrastructure', 'system', 'unknown']);
  assert.equal(reg.purposeOf(lane('jarvis', memData)).purpose, 'delegated-work', 'who launched it comes first');
  assert.equal(reg.purposeOf(lane('agentops', '/x')).purpose, 'delegated-work');
  assert.equal(reg.purposeOf(lane('operator', '/x')).purpose, 'user-work');
  const obs = reg.purposeOf(lane('unknown', path.join(memData, 'observer-sessions', '17')));
  assert.deepEqual([obs.purpose, obs.root.path, obs.root.owner], ['infrastructure', memData, 'claude-code-plugin:memtool@someone']);
  assert.equal(reg.purposeOf(lane('unknown', slash(path.join(memData, 'observer-sessions', '17')))).purpose, 'infrastructure', 'either slash');
  assert.equal(reg.purposeOf(lane('unknown', path.join(mine, 'today'))).purpose, 'user-work', 'the most specific root wins');
  assert.equal(reg.purposeOf(lane('unknown', path.join(pluginData, 'x'))).purpose, 'unknown', 'a root turned off says nothing');
  assert.equal(reg.purposeOf(lane('unknown', `${memData}-other`)).purpose, 'unknown', 'a folder whose name only starts the same is not inside');
  assert.equal(reg.purposeOf(lane('unknown', path.join(tmp, 'project'))).purpose, 'unknown', 'nothing says: unknown, never user-work');

  // ---------- D. the lane registry ----------
  {
    const where = path.join(tmp, 'ledger');
    let t = T, alive = true, sessions = [];
    const ledger = createLedger({ dir: where, now: () => t });
    let on = true;
    const lanes = createLanes({ ledger, now: () => t, purposes: reg, purposeClasses: () => on, probes: { agents: async () => ({ ok: true, views: [] }), agentops: async () => ({ ok: true, views: [] }), sessions: async () => ({ ok: true, views: sessions }) }, isPidAlive: () => alive, processStarts: async (pids) => new Map(pids.map((p) => [p, T - MIN])) });
    const session = (id, dir, pid) => ({ id: `claude-code:${id}`, kind: 'claude-code', title: id, launchedBy: 'unknown', dir, process: { pid, startedAt: T - MIN }, engine: 'claude-code', model: null, parent: null, source: 'claude-sessions', cls: 'measured', state: 'running', detail: { alive: true, identity: 'verified' } });
    sessions = [session('obs1', path.join(memData, 'observer-sessions', '17'), 101), session('obs2', path.join(memData, 'observer-sessions', '18'), 102), session('work1', path.join(tmp, 'project'), 103)];
    await lanes.reconcile();
    t += MIN;
    alive = false;
    sessions = [];
    const r = await lanes.reconcile();
    assert.deepEqual([r.ended, r.queued, r.quiet], [3, 1, 2], 'all three end on record; only the project session is news');
    assert.deepEqual(ledger.notifications().map((n) => n.lane), ['claude-code:work1']);
    assert.deepEqual(ledger.lanes().filter((l) => l.ended).map((l) => l.ended.evidence).sort(), ['process-gone', 'process-gone', 'process-gone'], 'the record itself is the same for all three');
    const all = await lanes.status(undefined, { refresh: false });
    assert.match(all, /claude-code:work1/);
    assert.ok(!/claude-code:obs1/.test(all), 'not listed one by one');
    assert.match(all, /Tools' own background sessions \(not news\): 2 ended in the last day, under .*\.memtool \(claude-code-plugin:memtool@someone\)/);
    assert.match(await lanes.status('claude-code:obs1', { refresh: false }), /Purpose: infrastructure \(under .*\.memtool, claude-code-plugin:memtool@someone, discovered\)/);
    assert.match(await lanes.status('claude-code:work1', { refresh: false }), /Purpose: unknown \(no producer tag and no registered folder holds it\)/);
    assert.match(lanes.liveLine(), /ended in the last day: 1 stopped.*tools' own background sessions: 2 ended \(not news\)/);

    // Switched off ("orchestrationRepair": { "purposeClasses": false }): as before, every stop is news.
    on = false;
    alive = true;
    sessions = [session('obs3', path.join(memData, 'observer-sessions', '19'), 104)];
    t += MIN;
    await lanes.reconcile();
    alive = false;
    sessions = [];
    t += MIN;
    const off = await lanes.reconcile();
    assert.deepEqual([off.ended, off.queued], [1, 1], 'switched off: the observer session is news again');
    assert.match(await lanes.status(undefined, { refresh: false }), /claude-code:obs1/, 'and listed one by one');
  }
  console.log('purpose tests: passed');
} finally {
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
