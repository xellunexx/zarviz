// Comprehensive regression tests for first-class CLI agent lanes:
//  1. Birth-time run.json minting + live log streaming + end-of-process status update (executePolicyLaunch & register-lane.ps1)
//  2. Dual-root external run scanning (embedded Data/agentops/runs + legacy ~/agentops/runs) & retro-registered adoption rendering
//  3. PID-reuse protection in agentmonitor.mjs (processStartTicks + notAfter mtime) and lanes.mjs
//  4. Continuation model routing, metered Anthropic API hard block, and card honesty (provider / model / route)
//  5. Real sidekick.mjs startup-race regression: interrupted Devin lane resumed while Devin probe initializes never falls onto anthropic/api
// Run: node test/clilanes.test.mjs
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { createAgentMonitor, inspectExternalRun } from '../agentmonitor.mjs';
import {
  canonicalRouteForPolicy,
  executePolicyLaunch,
  validatePolicyInput,
} from '../agentpolicy.mjs';
import { assertLauncherRoute, pickContinuationSpec } from '../agents.mjs';
import { createLanes } from '../lanes.mjs';
import { createLedger } from '../ledger.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SIDEKICK = path.resolve(HERE, '../sidekick.mjs');
const FAKE_DEVIN = path.resolve(HERE, './fakedevin.mjs');
const REGISTER_LANE = path.resolve(HERE, '../agentops/register-lane.ps1');
const TEST_AGENT_PS1 = path.resolve(HERE, '../agentops/test-agent.ps1');
const LOCAL_BRIEF = path.resolve(HERE, '../agentops/briefs/local-runner-test.md');
const PROCESS_CARD_JS = path.resolve(HERE, '../../../jarvis/process-card.js');

const FILETIME_EPOCH_MS = 11_644_473_600_000n;
const msToFiletime = (ms) => String((BigInt(Math.trunc(ms)) + FILETIME_EPOCH_MS) * 10_000n);

function makeTmp(prefix) {
  return fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

// ---------- 1. Birth-time run.json minting + live-to-finished transition in executePolicyLaunch ----------
{
  const tmp = makeTmp('jarvis-clilanes-birth-');
  const runsDir = path.join(tmp, 'runs');
  const projDir = path.join(tmp, 'proj');
  fs.mkdirSync(projDir, { recursive: true });
  try {
    const phases = [];
    const seenWhileAlive = [];
    const mon = createAgentMonitor({
      runsDir,
      stateFile: path.join(tmp, 'monitor-state.json'),
    });
    const policy = {
      id: 'agy',
      displayName: 'Antigravity CLI',
      executable: process.execPath,
      provider: 'google',
      route: 'agy-cli',
      model: 'gemini-4-neon-xhigh',
      effort: 'xhigh',
      permissionProfile: 'operator-approved-full-control',
    };
    const res = await executePolicyLaunch({
      executable: process.execPath,
      argv: ['-e', 'console.log("lane working..."); setTimeout(() => { console.log("lane complete"); process.exit(0); }, 350);'],
      cwd: projDir,
      policyId: 'agy',
      policy,
      prompt: 'Run a birth-registration check.',
      runsDir,
      onRunChange: (ev) => {
        phases.push(ev.phase);
        const snap = mon.poll({ forceEmit: true });
        if (ev.phase === 'started') {
          const row = snap.agents.find((a) => a.id === ev.runId);
          seenWhileAlive.push(row);
        }
      },
    });
    assert.equal(res.ok, true, 'policy launch succeeded');
    assert.ok(res.runId && res.runDir, 'returned minted runId and runDir');
    assert.ok(Number.isInteger(res.processId) && res.processId > 0, 'recorded real child processId');
    assert.deepEqual(phases, ['started', 'ended'], 'fired started at birth and ended on exit');

    // Verify card appeared while running with truthful provider/model/route.
    assert.equal(seenWhileAlive.length, 1, 'monitor saw live card immediately at birth');
    assert.equal(seenWhileAlive[0].active, true);
    assert.equal(seenWhileAlive[0].state, 'running');
    assert.equal(seenWhileAlive[0].provider, 'google');
    assert.equal(seenWhileAlive[0].route, 'agy-cli');
    assert.equal(seenWhileAlive[0].model, 'gemini-4-neon-xhigh');
    assert.equal(seenWhileAlive[0].effort, 'xhigh');

    // Verify final run.json + monitor transition to finished.
    const meta = JSON.parse(fs.readFileSync(path.join(res.runDir, 'run.json'), 'utf8'));
    assert.equal(meta.status, 'completed');
    assert.equal(meta.exitCode, 0);
    assert.ok(meta.completedAt, 'completedAt set on exit');
    assert.equal(meta.processId, res.processId);
    assert.equal(meta.provider, 'google');
    assert.equal(meta.route, 'agy-cli');
    assert.equal(meta.model, 'gemini-4-neon-xhigh');
    assert.match(fs.readFileSync(meta.stdoutPath, 'utf8'), /lane complete/);

    const finalSnap = mon.poll({ forceEmit: true });
    const doneRow = finalSnap.agents.find((a) => a.id === res.runId);
    assert.equal(doneRow.active, false);
    assert.equal(doneRow.state, 'finished');
    assert.equal(doneRow.exitCode, 0);
    assert.equal(finalSnap.summary.unreadCount, 1, 'finished transition surfaced unacknowledged alert');
    console.log('clilanes (birth-time minting & live->finished transition): passed');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------- 2. PID-reuse protection in agentmonitor.mjs and lanes.mjs ----------
{
  const tmp = makeTmp('jarvis-clilanes-pidreuse-');
  const runsDir = path.join(tmp, 'runs');
  const runDir = path.join(runsDir, 'agy-20261201-203628-reused');
  fs.mkdirSync(runDir, { recursive: true });
  try {
    const now = 1_796_156_000_000;
    const origStartMs = now - 600_000; // started 10 min ago
    const newerStartMs = now - 5_000;  // unrelated process reused PID 13308 5 s ago
    const meta = {
      runId: 'agy-20261201-203628-reused',
      agent: 'agy',
      displayName: 'Docautomate UX fixes',
      status: 'running',
      createdAt: new Date(origStartMs).toISOString(),
      startedAt: new Date(origStartMs).toISOString(),
      projectDir: 'C:\\lab\\docautomate\\app',
      runDir,
      stdoutPath: path.join(runDir, 'stdout.log'),
      stderrPath: path.join(runDir, 'stderr.log'),
      processId: 13308,
      processStartTicks: msToFiletime(origStartMs),
      runnerPid: 13308,
      runnerStartTicks: msToFiletime(origStartMs),
      provider: 'google',
      route: 'agy-cli',
      model: 'gemini-4-neon-xhigh',
      effort: 'xhigh',
    };
    fs.writeFileSync(path.join(runDir, 'run.json'), JSON.stringify(meta, null, 2));
    fs.writeFileSync(meta.stdoutPath, 'working on step 1\n');
    fs.writeFileSync(meta.stderrPath, '');

    const alive = (pid) => Number(pid) === 13308;

    // Matching start time -> verified running.
    const verified = inspectExternalRun(runDir, meta, {
      now,
      isPidAlive: alive,
      processStarts: new Map([[13308, origStartMs + 500]]),
    });
    assert.equal(verified.active, true);
    assert.equal(verified.state, 'running');
    assert.equal(verified.pidIdentity, 'verified');
    assert.equal(verified.pidReused, false);

    // Reused PID (newer OS start time) -> NOT alive, classified as failed/exited-unread with pidReused=true!
    const reused = inspectExternalRun(runDir, meta, {
      now,
      isPidAlive: alive,
      processStarts: new Map([[13308, newerStartMs]]),
    });
    assert.equal(reused.active, false, 'reused PID must never appear running');
    assert.equal(reused.pidAlive, false);
    assert.equal(reused.pidReused, true);
    assert.equal(reused.pidIdentity, 'mismatch');
    assert.equal(reused.state, 'failed');
    assert.equal(reused.effectiveStatus, 'exited-unread');

    // Without processStartTicks: falls back to run.json mtime (notAfter) -> newer OS start still caught!
    const { processStartTicks: _a, runnerStartTicks: _b, ...noTicksMeta } = meta;
    const oldMtime = new Date(now - 300_000);
    fs.utimesSync(path.join(runDir, 'run.json'), oldMtime, oldMtime);
    const reusedNoTicks = inspectExternalRun(runDir, noTicksMeta, {
      now,
      isPidAlive: alive,
      processStarts: new Map([[13308, newerStartMs]]),
    });
    assert.equal(reusedNoTicks.active, false);
    assert.equal(reusedNoTicks.pidReused, true);

    // Monitor with Map processStarts reflects reused PID immediately.
    const mon = createAgentMonitor({
      runsDir,
      isPidAlive: alive,
      processStarts: new Map([[13308, newerStartMs]]),
      now: () => now,
    });
    const snap = mon.poll();
    assert.equal(snap.agents[0].active, false);
    assert.equal(snap.agents[0].pidReused, true);
    assert.equal(snap.agents[0].state, 'failed');
    console.log('clilanes (PID-reuse protection): passed');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------- 3. Dual-root scan + retro-registered adoption rendering (ledger + monitor UI) ----------
{
  const tmp = makeTmp('jarvis-clilanes-adopt-');
  const embeddedRuns = path.join(tmp, 'embedded-runs');
  const legacyRuns = path.join(tmp, 'legacy-runs');
  const ledgerDir = path.join(tmp, 'ledger');
  fs.mkdirSync(embeddedRuns, { recursive: true });
  fs.mkdirSync(legacyRuns, { recursive: true });
  try {
    let clock = 1_796_156_500_000;
    // Exact shape of tonight's retro-registered docux run in legacy ~/agentops/runs, finished 2 minutes before boot.
    const docuxDir = path.join(legacyRuns, 'agy-20261201-203628-docux');
    fs.mkdirSync(docuxDir, { recursive: true });
    const outLog = path.join(docuxDir, 'lane.out.log');
    const errLog = path.join(docuxDir, 'lane.err.log');
    fs.writeFileSync(outLog, 'All docautomate UX checks verified.\n');
    fs.writeFileSync(errLog, '');
    const docuxMeta = {
      runId: 'agy-20261201-203628-docux',
      agent: 'agy',
      displayName: 'Docautomate UX fixes (Gemini CLI lane)',
      status: 'completed',
      createdAt: new Date(clock - 4_020_000).toISOString(),
      startedAt: new Date(clock - 4_020_000).toISOString(),
      completedAt: new Date(clock - 120_000).toISOString(), // 2 min ago (within 10 min recentFinishGraceMs)
      projectDir: 'C:\\lab\\docautomate\\app',
      executable: 'C:\\Users\\example\\AppData\\Local\\agy\\bin\\agy.exe',
      runDir: docuxDir,
      stdoutPath: outLog,
      stderrPath: errLog,
      runnerPid: 13308,
      processId: 13308,
      permissionProfile: 'dangerously-skip-permissions',
      model: 'gemini-4-neon-xhigh',
      effort: 'xhigh',
    };
    fs.writeFileSync(path.join(docuxDir, 'run.json'), JSON.stringify(docuxMeta, null, 2));
    const recentDate = new Date(clock - 60_000);
    fs.utimesSync(path.join(docuxDir, 'run.json'), recentDate, recentDate);

    // Also an older historical run finished 45 minutes ago (outside recentFinishGraceMs) -> silent baseline on boot.
    const oldDir = path.join(legacyRuns, 'agy-20261201-old-baseline');
    fs.mkdirSync(oldDir, { recursive: true });
    fs.writeFileSync(path.join(oldDir, 'run.json'), JSON.stringify({
      ...docuxMeta,
      runId: 'agy-20261201-old-baseline',
      displayName: 'Old completed lane',
      completedAt: new Date(clock - 45 * 60_000).toISOString(),
      runDir: oldDir,
    }, null, 2));
    const oldDate = new Date(clock - 45 * 60_000);
    fs.utimesSync(path.join(oldDir, 'run.json'), oldDate, oldDate);

    // 3a. Monitor dual-root scan: surfaces recently finished retro-registered lane until acknowledged; keeps old baseline silent.
    const mon = createAgentMonitor({
      runsDir: embeddedRuns,
      extraRunsDirs: [legacyRuns],
      stateFile: path.join(tmp, 'monitor-state.json'),
      isPidAlive: () => false,
      now: () => clock,
    });
    const s0 = mon.poll();
    const docuxRow = s0.agents.find((a) => a.id === 'agy-20261201-203628-docux');
    assert.ok(docuxRow, 'retro-registered legacy run found via extraRunsDirs');
    assert.equal(docuxRow.state, 'finished');
    assert.equal(docuxRow.provider, 'google');
    assert.equal(docuxRow.route, 'agy-cli');
    assert.equal(docuxRow.model, 'gemini-4-neon-xhigh');
    assert.equal(docuxRow.effort, 'xhigh');
    assert.equal(s0.summary.unreadCount, 1, 'recently finished retro-registered run surfaces in monitor UI until acknowledged');
    assert.equal(s0.notifications[0].agentId, 'agy-20261201-203628-docux');
    assert.equal(s0.notifications[0].kind, 'finished');
    assert.equal(mon.pendingNews().length, 0, 'boot-adopted finish does not spam spoken chat news');
    assert.match(mon.liveText(), /agy-20261201-203628-docux/, 'liveText includes recently finished external lane');

    // Acknowledging clears the unread count cleanly.
    const acked = mon.acknowledge({ agentId: 'agy-20261201-203628-docux' });
    assert.equal(acked.unreadCount, 0);

    // 3b. Ledger dual-root scan: adopts retro-registered run cleanly as lane.adopted + lane.ended (history).
    const ledger = createLedger({ dir: ledgerDir });
    const lanes = createLanes({
      ledger,
      runsDir: embeddedRuns,
      extraRunsDirs: [legacyRuns],
      sessionsDir: path.join(tmp, 'no-sessions'),
      isPidAlive: () => false,
      now: () => clock,
    });
    const rec = await lanes.reconcile();
    assert.equal(rec.adopted, 2, 'both already-ended runs adopted as history without breaking ledger semantics');
    const st = ledger.state();
    const docuxLane = st.lanes['agentops:agy-20261201-203628-docux'];
    assert.ok(docuxLane, 'docux lane recorded in ledger');
    assert.equal(docuxLane.adopted, true);
    assert.equal(docuxLane.ended.state, 'finished');
    const statusText = await lanes.status('agy-20261201-203628-docux', { refresh: false });
    assert.match(statusText, /Docautomate UX fixes/);
    assert.match(statusText, /adopted from agentops/);
    assert.match(statusText, /finished/);
    console.log('clilanes (dual-root scan & retro-registered adoption rendering): passed');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------- 4. Metered Anthropic API hard block, continuation routing, and card honesty ----------
{
  // Metered Anthropic API forbidden everywhere in launcher helpers & policy validation.
  assert.throws(() => assertLauncherRoute({ provider: 'anthropic', model: 'claude-opus-5-5', route: 'api' }), /forbidden/i);
  assert.throws(() => assertLauncherRoute({ provider: 'anthropic', model: 'claude-opus-5-5' }), /forbidden/i);
  assert.doesNotThrow(() => assertLauncherRoute({ provider: 'anthropic', model: 'fable', route: 'claude-code' }));
  assert.doesNotThrow(() => assertLauncherRoute({ provider: 'anthropic', model: 'fable', route: 'claude-own' }));
  assert.doesNotThrow(() => assertLauncherRoute({ provider: 'devin', model: 'swe-2-1-max', route: 'devin' }));

  assert.throws(() => canonicalRouteForPolicy({ id: 'claude', provider: 'anthropic', route: 'api' }), /forbidden/i);
  const badPol = validatePolicyInput({
    id: 'claude-bad',
    displayName: 'Bad Claude API',
    executable: 'claude',
    provider: 'anthropic',
    route: 'api',
    permissionProfile: 'workspace-edit',
    fixedArgs: ['--print', '{{PROMPT}}'],
    scopeNote: 'Test rejection of metered Anthropic API policy.',
  });
  assert.equal(badPol.ok, false);
  assert.ok(badPol.errors.some((e) => /forbidden/i.test(e)));

  // Continuation spec preserves Devin/Codex CLI identity even if crew lookup returned null.
  const contFromCrew = pickContinuationSpec({ sub: null, inheritedSub: 'builder', rawCrewSpec: 'devin:devin/swe-2-1', priorModel: null });
  assert.deepEqual(contFromCrew, { spec: 'devin:devin/swe-2-1', slot: 'sub_builder', strictCli: true });
  const contFromPrior = pickContinuationSpec({ sub: null, inheritedSub: null, rawCrewSpec: null, priorModel: { provider: 'devin', model: 'swe-2-1-max', route: 'devin' } });
  assert.deepEqual(contFromPrior, { spec: 'devin:devin/swe-2-1-max', slot: 'agents', strictCli: true });

  // Card honesty: process-card.js renders true provider/route/model chips and flags anthropic/api misroutes.
  const sandbox = { window: { Jarvis: {} } };
  vm.runInNewContext(fs.readFileSync(PROCESS_CARD_JS, 'utf8'), sandbox);
  const C = sandbox.window.Jarvis.processCard;

  const agyCard = C.model({
    id: 'agy-1', name: 'Antigravity CLI', lane: 'external · agy (app)', state: 'running', active: true,
    provider: 'google', route: 'agy-cli', model: 'gemini-4-neon-xhigh', effort: 'xhigh', projectDir: 'C:\\lab\\app',
  });
  assert.ok(agyCard.chips.some((c) => c.text === 'route: google via agy-cli' && !c.warn), 'agy card shows truthful route');
  assert.ok(agyCard.chips.some((c) => c.text === 'model: gemini-4-neon-xhigh xhigh'), 'agy card shows model + effort');
  assert.match(C.copyText({ name: 'Antigravity CLI', lane: 'external · agy', state: 'running', provider: 'google', route: 'agy-cli', model: 'gemini-4-neon-xhigh' }, 1000), /Route: google via agy-cli/);

  const misroutedCard = C.model({
    id: 'ah8v', name: 'Continue clipping', lane: 'internal · Builder', state: 'failed', active: false,
    provider: 'anthropic', route: 'api', model: 'claude-opus-5-5',
  });
  const warnChip = misroutedCard.chips.find((c) => c.text === 'route: anthropic via api');
  assert.ok(warnChip && warnChip.warn === true, 'misrouted anthropic/api card screams visually via warn chip');
  console.log('clilanes (metered API block, continuation routing & card honesty): passed');
}

// ---------- 5. Windows register-lane.ps1 manual birth-registration + exit-watcher test ----------
if (process.platform === 'win32') {
  const tmp = makeTmp('jarvis-clilanes-ps1-');
  const runsDir = path.join(tmp, 'runs');
  fs.mkdirSync(runsDir, { recursive: true });
  try {
    const pwsh = execFileSync('where.exe', ['pwsh.exe'], { encoding: 'utf8' }).trim().split(/\r?\n/)[0];
    const argsFile = path.join(tmp, 'args.json');
    const brief = fs.readFileSync(LOCAL_BRIEF, 'utf8');
    fs.writeFileSync(argsFile, JSON.stringify(['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', TEST_AGENT_PS1, brief]));
    const out = execFileSync(pwsh, [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', REGISTER_LANE,
      '-Agent', 'agy',
      '-DisplayName', 'Manual agy smoke',
      '-ProjectDir', tmp,
      '-Executable', pwsh,
      '-ArgsJson', argsFile,
      '-RunsRoot', runsDir,
      '-Detached',
    ], { encoding: 'utf8' });
    const launched = JSON.parse(out);
    assert.equal(launched.launched, true);
    assert.equal(launched.provider, 'google');
    assert.equal(launched.route, 'agy-cli');
    assert.equal(launched.model, 'gemini-4-neon-xhigh');

    let finalMeta = null;
    for (let i = 0; i < 60; i++) {
      await new Promise((r) => setTimeout(r, 150));
      try {
        finalMeta = JSON.parse(fs.readFileSync(path.join(launched.runDir, 'run.json'), 'utf8'));
        if (['completed', 'failed', 'runner-error'].includes(finalMeta.status)) break;
      } catch {}
    }
    assert.equal(finalMeta?.status, 'completed', 'register-lane.ps1 updated status to completed on exit');
    assert.equal(finalMeta?.exitCode, 0);
    assert.ok(finalMeta?.completedAt);
    assert.ok(finalMeta?.processStartTicks, 'recorded Windows processStartTicks for PID-reuse protection');
    assert.match(fs.readFileSync(finalMeta.stdoutPath, 'utf8'), /agentops runner test ok/);
    // Wait briefly for the detached runner pwsh process to finish releasing cwd before rmdir on Windows.
    if (launched.runnerPid) {
      for (let i = 0; i < 40; i++) {
        try { process.kill(launched.runnerPid, 0); } catch { break; }
        await new Promise((r) => setTimeout(r, 100));
      }
    }
    console.log('clilanes (register-lane.ps1 manual birth & exit update): passed');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  }
}

// ---------- 6. Real sidekick.mjs startup-race regression: resumed Devin lane NEVER routes onto anthropic/api ----------
{
  const tmp = makeTmp('jarvis-clilanes-resume-race-');
  const data = path.join(tmp, 'data');
  const jarvisDir = path.join(data, 'Jarvis');
  const dataDir = path.join(jarvisDir, 'Data');
  const agentsDir = path.join(jarvisDir, 'Agents', '2026-12-01 Interrupted Devin lane');
  const logsDir = path.join(dataDir, 'logs');
  const noDevin = path.join(tmp, 'no-devin.cmd');
  fs.mkdirSync(agentsDir, { recursive: true });
  fs.mkdirSync(dataDir, { recursive: true });
  // .env has an Anthropic API key (zero-balance metered wallet), NO Claude Code OAuth!
  fs.writeFileSync(path.join(jarvisDir, '.env'), 'ANTHROPIC_API_KEY=sk-ant-ZERO-BALANCE-FAKE-0123456789\n');
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({
    provider: 'devin',
    model: 'devin/swe-2-1',
    onboarded: true,
    setupVersion: 2,
    allowActions: true,
    subagents: true,
    crew: { builder: 'devin:devin/swe-2-1' },
    efforts: { default: 'max', sub_builder: 'max' },
    lastModels: { devin: 'devin/swe-2-1', anthropic: 'claude-opus-5-5' },
  }, null, 2));
  fs.writeFileSync(path.join(agentsDir, '.agent.json'), JSON.stringify({
    id: 'ah8v',
    type: 'maker',
    title: 'Interrupted Devin lane',
    brief: 'Continue building.',
    folder: '2026-12-01 Interrupted Devin lane',
    dir: agentsDir,
    runs: 1,
    sub: 'builder',
    subLabel: 'Builder',
    state: 'working',
    started: Date.now() - 60_000,
    workMs: 1000,
    model: { provider: 'devin', model: 'swe-2-1-max', route: 'devin' },
  }, null, 2));

  const env = { ...process.env, HOME: tmp, USERPROFILE: tmp, JARVIS_DATA_DIR: data, JARVIS_DEVIN: noDevin };
  for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$/.test(k)) delete env[k];
  const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
  const msgs = [];
  let buf = '';
  child.stdout.on('data', (d) => {
    buf += d;
    for (let i; (i = buf.indexOf('\n')) >= 0;) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      try { msgs.push(JSON.parse(line)); } catch {}
    }
  });
  let err = '';
  child.stderr.on('data', (d) => { err += d; });

  const readLog = () => (fs.existsSync(logsDir) ? fs.readdirSync(logsDir).filter((f) => f.endsWith('.log')).map((f) => fs.readFileSync(path.join(logsDir, f), 'utf8')).join('') : '');
  const logEvents = (kind) => readLog().split('\n').filter((l) => l.includes(`Z ${kind} {`)).map((l) => JSON.parse(l.slice(l.indexOf('{'))));
  const until = async (pred, label) => {
    for (let i = 0; i < 200; i++) { if (pred()) return; await new Promise((r) => setTimeout(r, 50)); }
    assert.fail(`timed out waiting for ${label}\nstderr:\n${err.slice(-1500)}`);
  };

  try {
    // Send ui_ready IMMEDIATELY (simulating the 19:04:17 startup race!).
    child.stdin.write(JSON.stringify({ type: 'ui_ready' }) + '\n');
    // Wait for the resume ask prompt.
    await until(() => msgs.some((m) => m.type === 'ui' && m.msg?.kind === 'ask' && m.msg?.trustedOnly === true), 'resume ask');
    // Startup (auth + Devin probe + ensureModel) MUST have completed before offerResume prompted.
    await until(() => logEvents('start').length >= 1, 'startup log flushed');
    const askMsg = msgs.find((m) => m.type === 'ui' && m.msg?.kind === 'ask' && m.msg?.trustedOnly === true).msg;
    // Click Resume while Devin is missing and only Anthropic API key exists.
    child.stdin.write(JSON.stringify({ type: 'answer', id: askMsg.id, text: 'resume', trusted: true }) + '\n');
    // Wait for Jarvis to answer the failed resume clearly.
    await until(() => msgs.some((m) => m.type === 'ui' && m.msg?.kind === 'say' && /couldn't resume/i.test(m.msg.text || '')), 'resume refusal');
    const starts = logEvents('agent_start');
    assert.equal(starts.length, 0, 'resumed Devin lane MUST NOT launch on metered anthropic/api when Devin is unavailable');
    console.log('clilanes (sidekick startup-race & metered Anthropic API block on resume): passed');
  } finally {
    child.stdin.end();
    child.kill();
    await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
  }
}

console.log('ALL clilanes tests passed');
