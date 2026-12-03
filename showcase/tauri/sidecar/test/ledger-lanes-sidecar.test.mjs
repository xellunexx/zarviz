// The real sidekick.mjs, started with a temp HOME that holds an AgentOps runs folder and a Claude Code session file:
// the lane registry is wired in, looks by itself at launch, and a run that finishes while Jarvis is closed is told
// exactly once after the restart, however often Jarvis is started again.
// Before this a run that finished while Jarvis was closed was never told (the monitor takes what it finds at launch
// as its baseline), and nothing on disk said which lanes existed.
//   - Launch: the lanes found are on record (a running run, a session), and what had already ended is adopted:
//     an old run, and one of Jarvis's own agents that ended 31 days ago (its folder is there; the agents manager,
//     which keeps 30 days, no longer lists it).
//   - Killed, a run finishes meanwhile, launched again: its end is on record, queued once and marked delivered once.
//   - Launched a third time: nothing is queued or delivered again.
//   - With "ledger": false nothing is looked at and nothing is written.
//   - A session in an installed plugin's own folder (3 Dec, purpose.mjs): its folder is found and kept in the Data
//     folder's infrastructure-roots.json, and when its process goes its end is on record and not told.
// No network, no real keys, and nothing outside the temp folders is read. Run: npm test
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SIDEKICK = fileURLToPath(new URL('../sidekick.mjs', import.meta.url));
const TOOLS = fileURLToPath(new URL('../tools.mjs', import.meta.url));
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ledger-lanes-sidecar-')));
const data = path.join(home, 'data'), dataDir = path.join(data, 'Jarvis', 'Data'), where = path.join(dataDir, 'ledger'), LOGS = path.join(dataDir, 'logs');
const settings = path.join(dataDir, 'settings.json');
const runs = path.join(home, 'agentops', 'runs'), sessions = path.join(home, '.claude', 'sessions'), proj = path.join(home, 'work', 'example');
const agentsDir = path.join(data, 'Jarvis', 'Agents'), DAY = 24 * 3600_000;

function start() {
  const env = { ...process.env, HOME: home, USERPROFILE: home, JARVIS_DATA_DIR: data, JARVIS_DEVIN: path.join(home, 'no-devin.cmd') };
  for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$|^AGENTOPS_/.test(k)) delete env[k];
  const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  child.stdout.on('data', () => {});
  const gone = () => new Promise((r) => (child.exitCode != null || child.signalCode != null ? r() : child.once('exit', r)));
  return { err: () => err, send: (m) => child.stdin.write(JSON.stringify(m) + '\n'), async kill() { child.kill('SIGKILL'); await gone(); }, async stop() { child.stdin.end(); child.kill(); await gone(); } };
}
const settle = (ms) => new Promise((r) => setTimeout(r, ms));
const logText = () => (fs.existsSync(LOGS) ? fs.readdirSync(LOGS).filter((f) => f.endsWith('.log')).map((f) => fs.readFileSync(path.join(LOGS, f), 'utf8')).join('') : '');
const cycles = () => [...logText().matchAll(/ ledger_lanes (\{.*\})/g)].map((m) => JSON.parse(m[1]));
const journal = () => (fs.existsSync(where) ? fs.readdirSync(where).filter((f) => f.endsWith('.jsonl')).sort().flatMap((f) => fs.readFileSync(path.join(where, f), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))) : []);
const of = (type) => journal().filter((e) => e.type === type);
async function until(pred, what, s, tries = 500) {
  for (let i = 0; i < tries; i++) { if (pred()) return; await settle(50); }
  assert.fail(`timed out waiting for ${what}\nstderr:\n${s.err().slice(-1500)}\nlog:\n${logText().slice(-1500)}`);
}
const iso = (t) => new Date(t).toISOString();

let observer = null;
try {
  for (const d of [dataDir, path.join(runs, 'agy-live'), path.join(runs, 'agy-old'), sessions, proj, path.join(agentsDir, '2026-10-31 Old page')]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(agentsDir, '2026-10-31 Old page', '.agent.json'), JSON.stringify({ id: 'aold', type: 'maker', title: 'Old page', brief: 'a private brief', folder: '2026-10-31 Old page', runs: 1, state: 'done', started: Date.now() - 31 * DAY - 60_000, ended: Date.now() - 31 * DAY, told: true, seen: true, model: { provider: 'p', model: 'm0', route: 'api' }, result: { outcome: 'a private outcome', files: [] } }));
  fs.writeFileSync(settings, JSON.stringify({ onboarded: true, introDone: true, allowActions: true }));
  // A run that is going (its process is this test, so it is alive), one that finished long ago, and a session.
  fs.writeFileSync(path.join(runs, 'agy-live', 'run.json'), JSON.stringify({ runId: 'agy-live', agent: 'agy', displayName: 'Fix the tests', status: 'running', processId: process.pid, startedAt: iso(Date.now() - 4000), projectDir: proj }));
  fs.writeFileSync(path.join(runs, 'agy-live', 'stdout.log'), 'working on private-plan.txt\n');
  fs.writeFileSync(path.join(runs, 'agy-old', 'run.json'), JSON.stringify({ runId: 'agy-old', agent: 'agy', displayName: 'Old notes', status: 'completed', exitCode: 0, startedAt: iso(Date.now() - 7200_000), completedAt: iso(Date.now() - 7000_000), projectDir: proj }));
  fs.writeFileSync(path.join(sessions, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: '22222222-aaaa-bbbb-cccc-000000000001', cwd: proj, startedAt: Date.now() - 60_000, name: 'ledger work', status: 'idle', updatedAt: Date.now() }));
  // A Claude Code plugin that keeps its work in a home folder named after it, and a session it started there (kept
  // alive by a child process of this test, which is stopped while Jarvis is closed).
  const plugins = path.join(home, '.claude', 'plugins'), toolDir = path.join(home, '.memtool'), obsDir = path.join(toolDir, 'observer-sessions', '7');
  fs.mkdirSync(plugins, { recursive: true });
  fs.mkdirSync(obsDir, { recursive: true });
  fs.writeFileSync(path.join(plugins, 'installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'memtool@someone': [{ scope: 'user' }] } }));
  observer = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  fs.writeFileSync(path.join(sessions, `${observer.pid}.json`), JSON.stringify({ pid: observer.pid, sessionId: '33333333-aaaa-bbbb-cccc-000000000002', cwd: obsDir, startedAt: Date.now() - 1000, name: 'memtool observer', status: 'busy', updatedAt: Date.now() + 1000 }));
  const LIVE = 'agentops:agy-live', OLD = 'agentops:agy-old', SESSION = 'claude-code:22222222-aaaa-bbbb-cccc-000000000001', AGENT = 'jarvis-agent:aold';
  const OBS = 'claude-code:33333333-aaaa-bbbb-cccc-000000000002';

  // 1. Launch: it looks by itself. What is going is registered, what was already over is adopted and not announced.
  {
    const s = start();
    s.send({ type: 'ui_ready' });
    await until(() => cycles().length >= 1, 'the first look at the lanes', s);
    const c = cycles()[0];
    assert.deepEqual([c.registered, c.adopted, c.ended, c.queued, c.failed], [3, 2, 2, 0, 0], JSON.stringify(c));
    assert.deepEqual(of('lane.registered').map((e) => e.data.lane).sort(), [LIVE, SESSION, OBS].sort());
    const roots = JSON.parse(fs.readFileSync(path.join(dataDir, 'infrastructure-roots.json'), 'utf8')).roots;
    assert.deepEqual(roots.map((r) => [r.path, r.purpose, r.enabled, r.source, r.owner]), [[toolDir, 'infrastructure', true, 'discovered', 'claude-code-plugin:memtool@someone']], 'the plugin\'s folder is found and kept in the Data folder');
    assert.deepEqual(of('lane.adopted').map((e) => [e.data.lane, e.ev.class]).sort(), [[OLD, 'unverified'], [AGENT, 'unverified']].sort());
    assert.deepEqual(of('lane.ended').map((e) => [e.data.lane, e.data.state, e.data.evidence, e.ev.class]).sort(), [[OLD, 'finished', 'exit=0', 'measured'], [AGENT, 'finished', 'agent=done', 'unverified']].sort(), 'the 31-day-old agent is adopted from its folder');
    assert.equal(of('notify.queued').length, 0, 'history is not announced');
    assert.ok(fs.existsSync(path.join(where, 'snapshot.json')), 'the state is saved for the next start');
    await s.kill();
  }

  // Meanwhile, with Jarvis closed: the run finishes and leaves its marker, and the plugin's session process ends.
  fs.writeFileSync(path.join(runs, 'agy-live', 'DONE.txt'), '# DONE\nFixed the tests in private-plan.txt\n');
  await new Promise((r) => { observer.once('exit', r); observer.kill(); });

  // 2. The launch after: its end is on record, queued once, and told once (with no model signed in, in a plain line).
  {
    const s = start();
    s.send({ type: 'ui_ready' });
    await until(() => of('notify.queued').length === 1, 'the finished run to be queued for telling', s);
    assert.deepEqual(of('lane.ended').filter((e) => e.data.lane === LIVE).map((e) => [e.data.state, e.data.evidence, e.ev.class]), [['finished', 'marker=done', 'measured']]);
    const q = of('notify.queued')[0];
    assert.deepEqual([q.data.lane, q.data.kind, q.data.subject], [LIVE, 'finished', 'Fix the tests']);
    await until(() => of('notify.delivered').length === 1, 'the finished run to be told', s, 700);
    assert.equal(of('notify.delivered')[0].data.key, q.data.key);
    await settle(2500);
    assert.deepEqual([of('notify.queued').length, of('notify.delivered').length], [1, 1], 'told once while it stays open');
    assert.deepEqual(of('lane.ended').filter((e) => e.data.lane === OBS).map((e) => [e.data.state, e.data.evidence]), [['stopped', 'process-gone']], "the plugin's session ended on record");
    assert.ok(!of('notify.queued').some((e) => e.data.lane === OBS), 'and is not told');
    assert.ok(cycles().some((x) => x.quiet === 1), 'it is counted in the look instead');
    await s.kill();
  }

  // 3. Launched again: nothing is queued or told a second time, and the session is still the same lane.
  {
    const s = start();
    s.send({ type: 'ui_ready' });
    const n = cycles().length;
    await until(() => cycles().length > n, 'the look after the second restart', s);
    await settle(4000);
    assert.deepEqual([of('notify.queued').length, of('notify.delivered').length, of('lane.registered').length, of('lane.adopted').length, of('lane.ended').length], [1, 1, 3, 2, 4], 'a restart neither repeats nor loses it');
    assert.deepEqual(cycles().at(-1).ended, 0);
    await s.stop();
  }
  const text = journal().map((e) => JSON.stringify(e)).join('\n');
  assert.ok(!/private-plan|Fixed the tests in|private brief|private outcome/.test(text), 'what a run printed or wrote in its marker, and what an agent was asked or said, is not in the journal');

  // 4. Switched off: nothing is looked at, nothing is written.
  {
    fs.writeFileSync(settings, JSON.stringify({ onboarded: true, introDone: true, allowActions: true, ledger: false }));
    const size = journal().length, n = cycles().length;
    const s = start();
    s.send({ type: 'ui_ready' });
    await settle(4500);
    assert.deepEqual([cycles().length, journal().length], [n, size], 'no look and no write with the ledger switched off');
    await s.stop();
  }
  console.log('ledger lanes sidecar tests: passed');
} finally {
  if (observer && observer.exitCode == null && observer.signalCode == null) observer.kill();
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}

// ---- the wiring, in the sidecar's own source ----
{
  const src = fs.readFileSync(SIDEKICK, 'utf8'), tools = fs.readFileSync(TOOLS, 'utf8');
  assert.match(src, /const ledger = createLedger\(\{ dir: path\.join\(DATA_DIR, 'ledger'\)/, 'one ledger, shared by the projects and the lanes');
  assert.match(src, /lanes = createLanes\(\{ ledger, agentsManager: agents,[^\n]*enabled: \(\) => config\.ledger !== false/, 'made after the ledger, behind the same setting');
  assert.match(src, /lanes = createLanes\(\{[^\n]*agentsDir: path\.join\(agentsRoot\(\), 'Agents'\)/, "given the agents' own folders, so an agent older than the manager keeps is still adopted");
  assert.match(src, /tools\.push\(\.\.\.lanes\.tools\);/, "lane_status is among the chat's tools");
  assert.match(src, /hooks: \{ started: \(a\) => lanes\?\.laneStarted\(a\), finished: \(a\) => lanes\?\.laneFinished\(a\) \}/, 'the agents manager tells the registry of every start and end');
  assert.match(src, /\$\{projectsLine\(\)\}\$\{lanesLine\(\)\}/, 'the lanes are in the live state of every request');
  assert.match(src, /projects\.reconcile\(\)[^\n]*\n?[^\n]*lanes\.reconcile\(\)/, 'looked at with the projects: at launch and every 15 minutes');
  assert.match(src, /news: \(\) => withLaneNews\(\[\.\.\.agents\.news\(\), \.\.\.agentMonitor\.pendingNews\(\)\]\)/, "the ledger's untold ends join the news, less what is already being told");
  assert.match(src, /markTold: \(ids\) => \{ agents\.markTold\(ids\); agentMonitor\.markReported\(ids\); laneNewsTold\(ids\); \}/, 'and what was told is marked in the ledger');
  assert.match(tools, /lanes: z\.array\(z\.object\(\{ step: z\.number\(\)\.int\(\), lanes: z\.array\(z\.string\(\)/, 'plan_steps takes the lanes working on a step');
  assert.match(tools, /const kept = onPlan\(args\); return kept\?\.refused\?\.length \? `ok\. Not wired: /, 'and says in words what was not wired');
  // The visible to-do: its steps are kept as items, a ticked step is told to the ledger, and each step shows its lanes.
  assert.match(src, /const kept = lanePlan\(\{ steps: steps\?\.length \? this\.steps\.map\(\(s\) => s\.text\) : undefined, now, skipped, lanes: wiring, unwire \}\);/, 'plan_steps reaches the ledger with its steps, what is being done, what was skipped, the lanes and what to unwire');
  assert.match(tools, /unwire: z\.array\(z\.string\(\)\.max\(200\)\)\.max\(8\)\.optional\(\)/, 'plan_steps can take a lane off the step it serves (a lane serves one open step at a time)');
  assert.match(src, /laneStep\(i \+ 1, s\.state === 'ok'\)/, 'a step that ticks (or fails) is told to the ledger');
  assert.match(src, /text: `\$\{text\}\$\{laneSuffix\(i \+ 1\)\}`/, 'each step on the card is followed by the lanes working on it');
  assert.match(src, /case 'lane_status':/, 'the tool has its tag on screen');
  console.log('ledger lanes wiring tests: passed');
}
