// AC8 Dead-Code Wiring Tests (T-DEAD1..5):
// - T-DEAD1: refreshDeepRecall wired in sidekick.mjs prompt() (0ms when off; populates deep section + recall_trace.deepHits when on)
// - T-DEAD2: syncCanonEntriesToIndex wired from writeCanonEntries / Batch 4 canon confirm into Data/canon.json + knowledge-index.json
// - T-DEAD3: detectStaleBriefs wired in lanes.mjs reconcile() -> flags active lane when brief dep changes, ignores quiet/finished lanes
// - T-DEAD4: codemap pointer stale flag renders staleness line in L1 Working (assembleWorking)
// - T-DEAD5: runMigrationStaging wired via stage_migration stdin message -> generates batches/batch-{1..4}.json + backups/pre-unify-* without mutating live memory.json
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const modUrl = (name) => pathToFileURL(path.join(sidecarDir, name)).href;
const SIDEKICK = path.join(sidecarDir, 'sidekick.mjs');
const FAKE_DEVIN = path.join(__dirname, 'fakedevin.mjs');

const ctxlayers = await import(modUrl('ctxlayers.mjs'));
const memunify = await import(modUrl('memunify.mjs'));
const handoff = await import(modUrl('handoff.mjs'));
const lanesMod = await import(modUrl('lanes.mjs'));
const ledgerMod = await import(modUrl('ledger.mjs'));

// T-DEAD1: Real sidekick.mjs turn calls refreshDeepRecall(text) when ctxDeep.secondBrain=true ->
// populates #deep section and recall_trace.deepHits; off-path is 0ms no-op.
async function testTDEAD1RefreshDeepRecallWiredInProduction() {
  const src = fs.readFileSync(SIDEKICK, 'utf8');
  assert.match(src, /await\s+refreshDeepRecall\(/, 'T-DEAD1: sidekick.mjs prompt() calls await refreshDeepRecall(...)');

  const skHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-dead1-')));
  try {
    const skDataRoot = path.join(skHome, 'data');
    const skDataDir = path.join(skDataRoot, 'Jarvis', 'Data');
    const sbDir = path.join(skHome, 'SecondBrain');
    const fakeLog = path.join(skHome, 'fake-devin.ndjson');
    fs.mkdirSync(skDataDir, { recursive: true });
    fs.mkdirSync(path.join(sbDir, '_context'), { recursive: true });
    fs.writeFileSync(
      path.join(sbDir, '_context', 'index.md'),
      '# Second Brain Index\n- Deep recall orbital beacon code ZEPHYR-4092 lives in _context/index.md.\n',
      'utf8',
    );
    fs.writeFileSync(path.join(skDataDir, 'settings.json'), JSON.stringify({
      onboarded: true,
      setupVersion: 2,
      introDone: true,
      allowActions: true,
      provider: 'devin',
      model: 'devin/swe-2-1',
      replies: 'text',
      ctxLayers: 'on',
      secondBrain: { root: sbDir },
      ctxDeep: { secondBrain: true, mcp: [] },
    }), 'utf8');

    const env = {
      ...process.env,
      HOME: skHome,
      USERPROFILE: skHome,
      JARVIS_DATA_DIR: skDataRoot,
      JARVIS_NO_UPDATE_CHECK: '1',
      JARVIS_DEVIN: FAKE_DEVIN,
      FAKE_DEVIN_LOG: fakeLog,
      JARVIS_CLIPBOARD_MOCK: '',
    };
    for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$|^AGENTOPS_/.test(k)) delete env[k];
    const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let buf = '', stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
        try { out.push(JSON.parse(buf.slice(0, i))); } catch {}
      }
    });
    const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
    const until = async (pred, label, ms = 12_000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.fail(`T-DEAD1: timed out waiting for ${label}\nstderr=${stderr.slice(-1000)}`);
    };
    try {
      send({ type: 'ui_ready' });
      await until(() => out.some((o) => o.type === 'menu' && o.items?.some((i) => String(i.label).includes('SWE-2.1'))), 'model registration');
      const asksBefore = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length;
      send({ type: 'write_tap' });
      await until(() => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length > asksBefore, 'ask bar');
      const ask = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').at(-1).msg;
      send({ type: 'answer', id: ask.id, text: 'What is the orbital beacon code ZEPHYR-4092?' });
      await until(() => out.some((o) => o.type === 'ui' && o.msg?.kind === 'agent' && o.msg?.e?.type === 'done'), 'turn done');
      await new Promise((r) => setTimeout(r, 150));

      const fakeEntries = fs.readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const promptText = fakeEntries.find((e) => e.prompt)?.prompt || '';
      assert.ok(promptText.includes('ZEPHYR-4092'), `T-DEAD1: refreshDeepRecall must inject deep recall hit ZEPHYR-4092 into live prompt`);

      const logDir = path.join(skDataDir, 'logs');
      const traceFile = fs.readdirSync(logDir).find((n) => /^recall-trace-\d{4}-\d{2}-\d{2}\.jsonl$/.test(n));
      const records = fs.readFileSync(path.join(logDir, traceFile), 'utf8').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      const rt = records.find((r) => r.kind === 'recall_trace');
      assert.ok(rt?.deepHits?.length >= 1, `T-DEAD1: recall_trace records deepHits (got ${JSON.stringify(rt?.deepHits)})`);
      console.log('T-DEAD1 pass: refreshDeepRecall wired in live prompt() -> injects deep section + recall_trace.deepHits');
    } finally {
      child.stdin.end();
      child.kill();
      await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    }
  } finally {
    fs.rmSync(skHome, { recursive: true, force: true, maxRetries: 5 });
  }
}

// T-DEAD2: syncCanonEntriesToIndex wired from writeCanonEntries/upsertCanonEntry in production.
function testTDEAD2SyncCanonEntriesWired() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-dead2-'));
  try {
    const canonFile = path.join(dir, 'canon.json');
    const indexFile = path.join(dir, 'knowledge-index.json');
    memunify.upsertCanonEntry({ id: 'dead2-policy', text: 'Dead2 canon test policy.', keywords: ['dead2'] }, { canonFile, indexFile });
    const idx = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    assert.ok(idx.entries['canon:dead2-policy'], 'T-DEAD2: upsertCanonEntry synced canon entry via syncCanonEntriesToIndex');
    console.log('T-DEAD2 pass: syncCanonEntriesToIndex wired via writeCanonEntries/upsertCanonEntry');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// T-DEAD3: detectStaleBriefs wired inside lanes.reconcile() -> emits 1 alert for active lane when dep changes, 0 for finished lane.
async function testTDEAD3DetectStaleBriefsWiredInLanesReconcile() {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-dead3-')));
  try {
    const depFile = path.join(dir, 'DESIGN-v4.md');
    fs.writeFileSync(depFile, 'initial v1', 'utf8');
    const hash1 = handoff.hashDepFile(depFile);

    const ledger = ledgerMod.createLedger({ dir: path.join(dir, 'ledger') });
    const alerts = [];
    const fakeAgents = [
      { id: 'ag_work', type: 'maker', title: 'Active work lane', state: 'working', dir, started: Date.now() - 1000, runs: 1 },
      { id: 'ag_done', type: 'maker', title: 'Finished lane', state: 'done', dir, started: Date.now() - 5000, ended: Date.now() - 1000, runs: 1 },
    ];
    const lanes = lanesMod.createLanes({
      ledger,
      agentsManager: { list: () => fakeAgents },
      agentsDir: path.join(dir, 'agents'),
      home: dir,
      enabled: () => true,
      onStaleBriefAlert: (a) => alerts.push(a),
    });
    assert.equal(typeof lanes.trackBriefDeps, 'function', 'T-DEAD3: lanes exposes trackBriefDeps()');
    lanes.laneStarted(fakeAgents[0]);
    lanes.laneStarted(fakeAgents[1]);
    lanes.trackBriefDeps('jarvis-agent:ag_work', { briefDeps: [{ path: depFile, hash: hash1 }] });
    lanes.trackBriefDeps('jarvis-agent:ag_done', { briefDeps: [{ path: depFile, hash: hash1 }] });

    // Mutate tracked dependency while ag_work is working and ag_done is finished
    fs.writeFileSync(depFile, 'mutated v2 decision', 'utf8');
    const r1 = await lanes.reconcile();
    assert.ok(Array.isArray(r1.staleBriefAlerts) && r1.staleBriefAlerts.length === 1, `T-DEAD3: reconcile detects 1 stale brief alert (got ${JSON.stringify(r1.staleBriefAlerts)})`);
    assert.equal(r1.staleBriefAlerts[0].laneId, 'jarvis-agent:ag_work', 'T-DEAD3: flags active working lane only');
    assert.equal(alerts.length, 1, 'T-DEAD3: onStaleBriefAlert fired once');

    // Second reconcile with same unchanged mutation is one-shot (no spam)
    const r2 = await lanes.reconcile();
    assert.equal(r2.staleBriefAlerts.length, 0, 'T-DEAD3: one-shot dedupe prevents duplicate spam');
    console.log('T-DEAD3 pass: detectStaleBriefs wired into lanes.reconcile() with one-shot alert & quiet-lane filter');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// T-DEAD4: Codemap pointer stale flag renders staleness warning in L1 Working (assembleWorking).
function testTDEAD4CodemapStaleRendersInWorkingLayer() {
  const stale = ctxlayers.assembleWorking({
    workingItems: [],
    codemapPointer: { id: 'jarvis', commit: '5c761a9', head: '96ac744', stale: true, label: 'STALE (5c761a9 vs HEAD 96ac744)' },
  });
  assert.ok(stale.text.includes('STALE (5c761a9 vs HEAD 96ac744)'), `T-DEAD4: L1 Working renders codemap staleness line (got ${stale.text})`);
  const fresh = ctxlayers.assembleWorking({
    workingItems: [],
    codemapPointer: { id: 'jarvis', commit: '96ac744', head: '96ac744', stale: false, label: 'FRESH (96ac744)' },
  });
  assert.equal(fresh.text, '', 'T-DEAD4: fresh codemap adds zero noise to L1 Working');
  console.log('T-DEAD4 pass: stale codemap pointer renders warning in L1 Working');
}

// T-DEAD5: stage_migration stdin message runs runMigrationStaging -> writes batches/batch-{1..4}.json + backups/pre-unify-*
// while leaving live memory.json byte-identical.
async function testTDEAD5StageMigrationWiredInSidekick() {
  const skHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-dead5-')));
  try {
    const skDataRoot = path.join(skHome, 'data');
    const skDataDir = path.join(skDataRoot, 'Jarvis', 'Data');
    fs.mkdirSync(skDataDir, { recursive: true });
    const memPath = path.join(skDataDir, 'memory.json');
    const memRaw = JSON.stringify({
      version: 1,
      commitments: [],
      facts: [
        { id: 'f_d5_1', text: 'Always verify tests before shipping.', rule: true, createdAt: Date.now() - 10_000 },
        { id: 'f_d5_2', text: 'Quota resets on 2026-12-01 for staging API.', createdAt: Date.now() - 10_000 },
      ],
    }, null, 2);
    fs.writeFileSync(memPath, memRaw, 'utf8');
    fs.writeFileSync(path.join(skDataDir, 'settings.json'), JSON.stringify({ onboarded: true, introDone: true }), 'utf8');
    const beforeHash = createHash('sha256').update(fs.readFileSync(memPath)).digest('hex');

    const env = {
      ...process.env,
      HOME: skHome,
      USERPROFILE: skHome,
      JARVIS_DATA_DIR: skDataRoot,
      JARVIS_NO_UPDATE_CHECK: '1',
      JARVIS_DEVIN: path.join(skHome, 'no-devin.cmd'),
    };
    for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$|^AGENTOPS_/.test(k)) delete env[k];
    const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const uiMsgs = [];
    const panelStates = [];
    let buf = '', stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
        try {
          const m = JSON.parse(buf.slice(0, i));
          if (m?.type === 'ui' && m.msg) uiMsgs.push(m.msg);
          if (m?.type === 'panel' && m?.msg?.kind === 'state' && m.msg.state) panelStates.push(m.msg.state);
        } catch {}
      }
    });
    const until = async (pred, label, ms = 10_000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        const hit = pred();
        if (hit) return hit;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.fail(`T-DEAD5: timed out waiting for ${label}\nui=${JSON.stringify(uiMsgs.slice(-6))}\nstderr=${stderr.slice(-800)}`);
    };
    try {
      const stagingOut = path.join(skHome, 'staging-out');
      child.stdin.write(JSON.stringify({ type: 'ui_ready' }) + '\n');
      await new Promise((r) => setTimeout(r, 200));
      child.stdin.write(JSON.stringify({ type: 'stage_migration', outDir: stagingOut }) + '\n');
      await until(() => fs.existsSync(path.join(stagingOut, 'manifest.json')), 'staging manifest.json');

      for (const name of ['batch-1-rules-identity.json', 'batch-2-contradictions-expired.json', 'batch-3-duplicates-keywords.json', 'batch-4-skills-canon.json']) {
        assert.ok(fs.existsSync(path.join(stagingOut, 'batches', name)), `T-DEAD5: generated ${name}`);
      }
      const backups = fs.readdirSync(path.join(stagingOut, 'backups')).filter((n) => n.startsWith('pre-unify-'));
      assert.ok(backups.length >= 1, 'T-DEAD5: pre-unify-* backup created');

      const afterHash = createHash('sha256').update(fs.readFileSync(memPath)).digest('hex');
      assert.equal(afterHash, beforeHash, 'T-DEAD5: live memory.json remains byte-identical after stage_migration');
      console.log('T-DEAD5 pass: stage_migration generated 4 batches + pre-unify backup with live memory.json byte-identical');
    } finally {
      child.stdin.end();
      child.kill();
      await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    }
  } finally {
    fs.rmSync(skHome, { recursive: true, force: true, maxRetries: 5 });
  }
}

// T-R1 (V1/V15): behavioural proof that a slow Devin start is not mistaken for a silent model:
// startup exceeds the abort window before session/prompt is sent, yet the turn still reaches the model.
async function testTR1ModelWatchStartsAfterDeepRecallAndRearmsOnDispatch() {
  const skHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-r1-')));
  try {
    const skDataRoot = path.join(skHome, 'data');
    const skDataDir = path.join(skDataRoot, 'Jarvis', 'Data');
    const logsDir = path.join(skDataDir, 'logs');
    const fakeLog = path.join(skHome, 'fake-devin.ndjson');
    const delayedDevin = path.join(skHome, 'delayed-devin.mjs');
    fs.mkdirSync(skDataDir, { recursive: true });
    fs.writeFileSync(delayedDevin, `await new Promise((r) => setTimeout(r, Number(process.env.FAKE_DEVIN_START_DELAY_MS || 0)));\nawait import(process.env.FAKE_DEVIN_REAL_URL);\n`, 'utf8');
    fs.writeFileSync(path.join(skDataDir, 'settings.json'), JSON.stringify({
      onboarded: true, setupVersion: 2, introDone: true, allowActions: true, skipAllow: true,
      provider: 'devin', model: 'devin/swe-chatslow', replies: 'text', ctxLayers: 'off', learnSkills: false, learnFacts: false,
    }), 'utf8');
    const env = {
      ...process.env,
      HOME: skHome,
      USERPROFILE: skHome,
      JARVIS_DATA_DIR: skDataRoot,
      JARVIS_NO_UPDATE_CHECK: '1',
      JARVIS_DEVIN: delayedDevin,
      FAKE_DEVIN_REAL_URL: pathToFileURL(FAKE_DEVIN).href,
      FAKE_DEVIN_START_DELAY_MS: '400',
      FAKE_DEVIN_TEST_MODELS: '1',
      FAKE_DEVIN_LOG: fakeLog,
      JARVIS_CLIPBOARD_MOCK: '',
      JARVIS_MODEL_WAIT_AMBER_MS: '40',
      JARVIS_MODEL_WAIT_SPEAK_MS: '80',
      JARVIS_MODEL_ABORT_MS: '180',
    };
    for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$|^AGENTOPS_/.test(k)) delete env[k];
    const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const out = [];
    let buf = '', stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    child.stdout.on('data', (d) => {
      buf += d;
      for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
        try { out.push(JSON.parse(buf.slice(0, i))); } catch {}
      }
    });
    const send = (m) => child.stdin.write(JSON.stringify(m) + '\n');
    const until = async (pred, label, ms = 12_000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 35));
      }
      assert.fail(`T-R1: timed out waiting for ${label}\nstderr=${stderr.slice(-900)}`);
    };
    try {
      send({ type: 'ui_ready' });
      await until(() => out.some((o) => o.type === 'menu' && o.items?.some((i) => String(i.label).includes('Test Chat Slow'))), 'model registration');
      const asksBefore = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length;
      send({ type: 'write_tap' });
      await until(() => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length > asksBefore, 'ask bar');
      const ask = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').at(-1).msg;
      send({ type: 'answer', id: ask.id, text: 'answer after a slow start' });
      await until(() => {
        try { return fs.readFileSync(fakeLog, 'utf8').includes('"prompt"'); } catch { return false; }
      }, 'prompt dispatch after delayed start');
      await new Promise((r) => setTimeout(r, 220));
      const entries = fs.readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      assert.equal(entries.filter((e) => e.prompt).length, 1, 'T-R1: session/prompt must be sent exactly once');
      const logs = fs.existsSync(logsDir) ? fs.readdirSync(logsDir).filter((n) => n.endsWith('.log')).map((n) => fs.readFileSync(path.join(logsDir, n), 'utf8')).join('') : '';
      assert.ok(!/^\S+ stalled \{/m.test(logs), `T-R1: delayed start must not be misclassified as a silent model\n${logs.slice(-1200)}`);
      console.log('T-R1 pass: 400ms Devin startup with 180ms abort window still reaches one prompt dispatch, zero false stall');
    } finally {
      child.stdin.end();
      child.kill();
      await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    }
  } finally {
    fs.rmSync(skHome, { recursive: true, force: true, maxRetries: 5 });
  }
}

await testTDEAD1RefreshDeepRecallWiredInProduction();
testTDEAD2SyncCanonEntriesWired();
await testTDEAD3DetectStaleBriefsWiredInLanesReconcile();
testTDEAD4CodemapStaleRendersInWorkingLayer();
await testTDEAD5StageMigrationWiredInSidekick();
await testTR1ModelWatchStartsAfterDeepRecallAndRearmsOnDispatch();
console.log('canon-dead AC8 tests (T-DEAD1..5 + T-R1): passed');
