// The real sidekick.mjs, spawned with a temp HOME and data dir, and a real temp repository as the tracked project:
// after Jarvis is killed and started again, the project it was tracking is still there and is looked at again,
// without anyone reminding it.
//   - Launch: the tracked project's git state is measured and written to the journal.
//   - Killed hard, with a line of the journal cut short as a crash mid-write leaves it: the next launch still has the
//     project, sees the commit made meanwhile, writes its new line on a line of its own, and reports the one damaged
//     line instead of losing the rest.
//   - With "ledger": false in the settings nothing is looked at and nothing is written.
// Before this, nothing about a project was on disk at all. No network, no real keys. Run: npm test
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLedger, newProjectId } from '../ledger.mjs';

const SIDEKICK = fileURLToPath(new URL('../sidekick.mjs', import.meta.url));
const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-ledger-restart-')));
const data = path.join(home, 'data');
const dataDir = path.join(data, 'Jarvis', 'Data');
const settings = path.join(dataDir, 'settings.json');
const where = path.join(dataDir, 'ledger');
const LOGS = path.join(dataDir, 'logs');
const repo = path.join(home, 'work', 'example');
const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', '-c', 'core.autocrlf=false', ...args], { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

function start() {
  const env = { ...process.env, HOME: home, USERPROFILE: home, JARVIS_DATA_DIR: data, JARVIS_DEVIN: path.join(home, 'no-devin.cmd') };
  for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$/.test(k)) delete env[k];
  const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });
  child.stdout.on('data', () => {});
  const gone = () => new Promise((r) => (child.exitCode != null || child.signalCode != null ? r() : child.once('exit', r)));
  return {
    err: () => err,
    send: (m) => child.stdin.write(JSON.stringify(m) + '\n'),
    // The way a crash or the task manager ends it: no goodbye, nothing flushed.
    async kill() { child.kill('SIGKILL'); await gone(); },
    async stop() { child.stdin.end(); child.kill(); await gone(); },
  };
}
const settle = (ms) => new Promise((r) => setTimeout(r, ms));
const logText = () => (fs.existsSync(LOGS) ? fs.readdirSync(LOGS).filter((f) => f.endsWith('.log')).map((f) => fs.readFileSync(path.join(LOGS, f), 'utf8')).join('') : '');
const looks = () => [...logText().matchAll(/ ledger_reconcile (\{.*\})/g)].map((m) => JSON.parse(m[1]));
const journalFile = () => path.join(where, fs.readdirSync(where).filter((f) => f.endsWith('.jsonl')).sort().at(-1));
const lines = () => fs.readFileSync(journalFile(), 'utf8').split('\n').filter(Boolean);
async function until(pred, what, s) {
  for (let i = 0; i < 500; i++) { if (pred()) return; await settle(50); }
  assert.fail(`timed out waiting for ${what}\nstderr:\n${s.err().slice(-1500)}`);
}

try {
  fs.mkdirSync(repo, { recursive: true });
  git('init', '-b', 'main');
  fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
  git('add', '.');
  git('commit', '-m', 'first');
  const first = git('rev-parse', 'HEAD');
  fs.mkdirSync(dataDir, { recursive: true });
  fs.writeFileSync(settings, JSON.stringify({ onboarded: true, introDone: true, allowActions: true }));
  // An earlier run of Jarvis recorded the operator's press to track this project. Nothing was measured yet.
  const id = newProjectId();
  createLedger({ dir: where }).append({ actor: { kind: 'operator', id: 'press' }, type: 'project.declared', project: id, ev: { class: 'operator', source: 'trusted-press' }, data: { name: 'Example', root: repo.split(path.sep).join('/') } });
  assert.equal(lines().length, 1);

  // 1. Launch: it looks at the project by itself and writes what it measured.
  {
    const s = start();
    s.send({ type: 'ui_ready' });
    await until(() => looks().length === 1, 'the first look at the tracked project', s);
    assert.deepEqual([looks()[0].projects, looks()[0].ok, looks()[0].failed, looks()[0].skipped], [1, 1, 0, 0]);
    const seen = JSON.parse(lines().at(-1));
    assert.deepEqual([seen.type, seen.project, seen.actor.kind, seen.ev.class, seen.ev.source], ['project.observed', id, 'probe', 'measured', 'git']);
    assert.equal(seen.data.worktrees[0].head, first, 'the commit it is on, as git has it');
    assert.equal(seen.data.worktrees[0].branch, 'main');
    assert.ok(fs.existsSync(path.join(where, 'snapshot.json')), 'the state is saved for the next start');
    await s.kill();
  }

  // Meanwhile: a commit lands, and the journal's last line is cut short, as a crash in the middle of a write leaves it.
  fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
  git('add', '.');
  git('commit', '-m', 'second');
  const second = git('rev-parse', 'HEAD');
  fs.appendFileSync(journalFile(), '{"v":1,"id":"01torn","at":17960');

  // 2. The launch after the kill: the same project, the new commit, one damaged line reported, nothing else lost.
  {
    const s = start();
    s.send({ type: 'ui_ready' });
    await until(() => looks().length === 2, 'the look after the restart', s);
    assert.deepEqual([looks()[1].projects, looks()[1].ok, looks()[1].failed], [1, 1, 0], 'the project is still tracked: nobody had to say so again');
    assert.ok(fs.readFileSync(journalFile(), 'utf8').endsWith('\n'));
    const last = JSON.parse(lines().at(-1));
    assert.equal(last.type, 'project.observed', 'its new line is a whole event on a line of its own');
    assert.equal(last.data.worktrees[0].head, second, 'and holds the commit made while Jarvis was down');
    await until(() => /ledger_bad_line/.test(logText()), 'the damaged line to be logged', s);
    assert.equal(logText().match(/ ledger_bad_line /g).length, 1, 'the cut line is reported once');
    await s.stop();
    const led = createLedger({ dir: where });
    assert.deepEqual(led.projects().map((p) => [p.id, p.name]), [[id, 'Example']], 'one project, declared once');
    assert.equal(led.projects()[0].observed.git.data.worktrees[0].head, second);
    assert.equal(led.health().badLines, 1);
    assert.equal(lines().filter((l) => l.includes('"project.declared"')).length, 1);
  }

  // 3. Switched off: nothing is looked at, nothing is written.
  {
    fs.writeFileSync(settings, JSON.stringify({ onboarded: true, introDone: true, allowActions: true, ledger: false }));
    const size = fs.statSync(journalFile()).size, n = looks().length;
    const s = start();
    s.send({ type: 'ui_ready' });
    await settle(4500);
    assert.equal(looks().length, n, 'no look with the ledger switched off');
    assert.equal(fs.statSync(journalFile()).size, size, 'and no write');
    await s.stop();
  }
  console.log('ledger restart sidecar tests: passed');
} finally {
  fs.rmSync(home, { recursive: true, force: true, maxRetries: 5 });
}

// ---- the wiring, in the sidecar's own source ----
{
  const src = fs.readFileSync(SIDEKICK, 'utf8');
  assert.match(src, /tools\.push\(\.\.\.projects\.tools\);/, 'the two project tools are among the chat\'s tools');
  assert.match(src, /\$\{windowsLine\(\)\}\$\{projectsLine\(\)\}/, 'the tracked projects are in the live state of every request');
  assert.match(src, /checkRoot: \(p\) => checkLedgerRoot\(p, HOME, \{ readOnly: lockedDirs\(\), lookable: OWN_DIRS\.filter\(\(d\) => d\.path !== DATA_DIR\)\.map\(\(d\) => d\.path\) \}\)/, "a folder is looked at only if the safety rules allow it: the coding tools' locked folders stay locked, except Jarvis's own program");
  assert.match(src, /enabled: \(\) => config\.ledger !== false/, 'one setting switches it off');
  console.log('ledger wiring tests: passed');
}
