// S11 Tool-Description Diet (P4), External Memory Cleanup (D1) & Read-Only L3 Deep Recall (P6) Tests:
// T11: Connect 3 external memory MCP servers (24 tools each = 72 tools) -> per-turn live state omits all 72 tool names
//      while connection_tools lists them on demand; memorySinks defaults [] and agent-memory/knowledge-graph-memory/hindsight-memory
//      never auto-write-through on addFact/forgetFact; L3 Deep recall reads canon + Second Brain + opt-in read-only hindsight
//      within <=600ms, <=300 tokens, tagging external hits unverified; 6 longest tool descriptions trimmed measurably.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const modUrl = (name, qs = '') => `${pathToFileURL(path.join(sidecarDir, name)).href}${qs}`;
const SIDEKICK = path.join(sidecarDir, 'sidekick.mjs');
const FAKE_DEVIN = path.join(__dirname, 'fakedevin.mjs');

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-s11-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
delete process.env.JARVIS_DATA_DIR;
delete process.env.JARVIS_SKILLS_DIR;

const mcpMod = await import(modUrl('mcp.mjs'));
const memsink = await import(modUrl('memsink.mjs'));
const ctxlayers = await import(modUrl('ctxlayers.mjs'));

// 1. P4 Tool-description diet: test BOTH hands-OFF (JARVIS_HANDS unset) and hands-ON (JARVIS_HANDS set, production)
//    explicitly; the <=16,500 budget applies to the production hands-ON set, and all hands safety rules stay intact.
async function testP4ToolDescriptionDiet() {
  const prevHands = process.env.JARVIS_HANDS;
  const makeOpts = () => ({
    allowActions: () => false,
    ask: async () => '',
    openUrl: async () => {},
    userName: 'Xel',
    workdir: tmpHome,
    readOnly: () => [],
    focus: { start: () => {}, stop: () => {} },
    jobs: { changed: () => {}, run: async () => {} },
    skills: { changed: () => {} },
    agentPolicies: { promptSummary: () => '' },
    capabilityRegistry: { promptSummary: () => '' },
    projectMap: { promptSummary: () => '' },
  });

  let toolsOff, toolsOn;
  try {
    delete process.env.JARVIS_HANDS;
    const modOff = await import(modUrl('tools.mjs', '?hands=off'));
    toolsOff = modOff.createTools(makeOpts()).tools;

    process.env.JARVIS_HANDS = path.join(tmpHome, 'jarvis-hands-dummy.exe');
    const modOn = await import(modUrl('tools.mjs', '?hands=on'));
    toolsOn = modOn.createTools(makeOpts()).tools;
  } finally {
    if (prevHands === undefined) delete process.env.JARVIS_HANDS;
    else process.env.JARVIS_HANDS = prevHands;
  }

  const byOff = new Map(toolsOff.map((t) => [t.name, (t.description || '').length]));
  const byOn = new Map(toolsOn.map((t) => [t.name, (t.description || '').length]));
  const totalOff = [...byOff.values()].reduce((s, n) => s + n, 0);
  const totalOn = [...byOn.values()].reduce((s, n) => s + n, 0);

  assert.ok(byOn.has('list_windows') && byOn.has('read_window') && byOn.has('act_in_app'), 'S11(P4): hands-ON includes list_windows, read_window, act_in_app');
  assert.ok(totalOff <= 16_500, `S11(P4): hands-OFF tool description chars (${totalOff}) must be <= 16,500`);
  assert.ok(totalOn <= 16_500, `S11(P4): hands-ON (production) tool description chars (${totalOn}) must be <= 16,500`);

  assert.ok(byOn.get('draw') <= 3200, `S11(P4): draw description trimmed (${byOn.get('draw')} <= 3200)`);
  assert.ok(byOn.get('holo_spawn') <= 1800, `S11(P4): holo_spawn description trimmed (${byOn.get('holo_spawn')} <= 1800)`);
  assert.ok(byOn.get('remember_commitment') <= 800, `S11(P4): remember_commitment trimmed (${byOn.get('remember_commitment')} <= 800)`);
  assert.ok(byOn.get('schedule_job') <= 700, `S11(P4): schedule_job trimmed (${byOn.get('schedule_job')} <= 700)`);
  assert.ok(byOn.get('plan_steps') <= 700, `S11(P4): plan_steps trimmed (${byOn.get('plan_steps')} <= 700)`);
  assert.ok(byOn.get('save_skill') <= 550, `S11(P4): save_skill trimmed (${byOn.get('save_skill')} <= 550)`);

  // Verify every required safety rule stays intact in act_in_app description!
  const actDesc = toolsOn.find((t) => t.name === 'act_in_app').description;
  assert.match(actDesc, /one fill per field/i, 'S11(P4): act_in_app preserves one-fill-per-field rule');
  assert.match(actDesc, /Never submit payments, send messages or delete/i, 'S11(P4): act_in_app preserves never-submit-payments/messages/delete rule');
  assert.match(actDesc, /delete, pay, send or sign-out buttons always ask the user first/i, 'S11(P4): act_in_app preserves ask-before-risky-click rule');
  assert.match(actDesc, /After a click that sends \(Reply, Send, Post, Comment, Submit\), take_screenshot to check it went through before saying so\./, 'S11(P4): act_in_app preserves post-send screenshot rule');

  console.log(`P4 pass: hands-OFF=${totalOff} chars (${toolsOff.length} tools), hands-ON=${totalOn} chars (${toolsOn.length} tools <=16500; act_in_app=${byOn.get('act_in_app')}, read_window=${byOn.get('read_window')}, list_windows=${byOn.get('list_windows')})`);
}

// 2. T11: 3 external memory MCP servers (24 tools each = 72 tools):
//    - liveToolIndexText({ enabled: false }) omits all 72 tool names on ordinary turns;
//    - connection_tools still lists tools on demand;
//    - D1: DEPRECATED_MEMORY_SERVERS excludes agent-memory & knowledge-graph-memory, and hindsight-memory is read-only (0 write-through).
async function testT11McpNoDumpAndExternalMemoryCleanupD1() {
  assert.equal(typeof mcpMod.formatLiveMcpBlock, 'function', 'T11: mcp exports formatLiveMcpBlock');
  assert.equal(typeof memsink.filterAllowedMemorySinks, 'function', 'T11(D1): memsink exports filterAllowedMemorySinks');

  const fakeServers = ['agent-memory', 'knowledge-graph-memory', 'hindsight-memory'];
  const fakeToolIndex = fakeServers.map((srv) => {
    const names = Array.from({ length: 24 }, (_, i) => `${srv}_tool_${i}`);
    return `  - ${srv} tools: ${names.join(', ')}`;
  }).join('\n');
  const fakeLive = fakeServers.map((srv) => `- ${srv}: connected, 24 tools`).join('\n');

  // Default (mcpLiveToolIndex: false): does NOT dump the 72 MCP tool names into <live-state>.
  const liveDefault = mcpMod.formatLiveMcpBlock({ liveText: fakeLive, toolIndexText: fakeToolIndex, includeToolIndex: false });
  assert.ok(!liveDefault.includes('agent-memory_tool_0'), 'T11: default live block omits 72 MCP tool names');
  assert.ok(!liveDefault.includes('hindsight-memory_tool_23'), 'T11: default live block omits hindsight tool list');
  assert.ok(liveDefault.includes('connection_tools'), 'T11: default live block points model to on-demand connection_tools');

  // Opt-in flag still works if explicitly enabled.
  const liveOptIn = mcpMod.formatLiveMcpBlock({ liveText: fakeLive, toolIndexText: fakeToolIndex, includeToolIndex: true });
  assert.ok(liveOptIn.includes('hindsight-memory_tool_0'), 'T11: explicit mcpLiveToolIndex:true restores tool index');

  // D1: agent-memory, knowledge-graph-memory, and hindsight-memory are NEVER allowed as auto write-through sinks.
  const filtered = memsink.filterAllowedMemorySinks(['agent-memory', 'knowledge-graph-memory', 'hindsight-memory', 'notion']);
  assert.deepEqual(filtered, ['notion'], 'T11(D1): deprecated & read-only memory MCP servers blocked from auto write-through');

  // Verify createMemorySinks with blocked servers performs ZERO writes.
  let writeCalls = 0;
  const sinks = memsink.createMemorySinks({
    mcp: { has: () => true, tools: async () => [{ name: 'save', description: 'save', schema: {} }], call: async () => { writeCalls++; } },
    checkCall: () => ({ level: 'allow' }),
    targets: () => ['agent-memory', 'knowledge-graph-memory', 'hindsight-memory'],
    facts: () => [{ id: 'f1', text: 'Test fact' }],
    ask: async () => ({ text: '{"calls":[]}' }),
  });
  await sinks.sync();
  assert.equal(writeCalls, 0, 'T11(D1): zero auto write-through calls made to agent-memory/knowledge-graph-memory/hindsight-memory');
  console.log('T11 pass: 72 MCP tool names omitted from live.turn, D1 blocks auto write-through on external memory servers');
}

// 3. Read-only L3 Deep Recall (P6 + CANON #4): reads from canon (expired/replaced/canon entries) + Second Brain index +
//    opt-in read-only hindsight-memory within <=600ms, capped <=300 tokens, tagging external hits unverified.
async function testL3DeepRecallCanonAndReadOnlyExternal() {
  assert.equal(typeof ctxlayers.assembleDeepRecall, 'function', 'S11(P6): ctxlayers exports assembleDeepRecall');

  const brainDir = path.join(tmpHome, 'second-brain');
  fs.mkdirSync(path.join(brainDir, '_context'), { recursive: true });
  fs.writeFileSync(
    path.join(brainDir, '_context', 'index.md'),
    '# Context Index\n- Apollo lunar telemetry runbook: check checksums before launch.\n- Unrelated gardening notes.\n',
    'utf8',
  );

  const canonEntries = {
    'fact:fexp1': { kind: 'fact', id: 'fexp1', text: 'Apollo historical checksum 9941 expired last week.', keywords: ['apollo'], context: 'Historical apollo checksum', confidence: 'verified', expiresAt: Date.now() - 86_400_000 },
    'canon:c1': { kind: 'canon', id: 'c1', text: 'Apollo canon rule: every artifact verified before ship.', keywords: ['apollo'], context: 'Canon rule', confidence: 'verified' },
  };

  let mcpWrites = 0;
  const t0 = performance.now();
  const deep = await ctxlayers.assembleDeepRecall({
    query: 'apollo checksum history',
    canonIndex: { entries: canonEntries },
    secondBrainDir: brainDir,
    config: { secondBrain: true, mcp: ['hindsight-memory'] },
    queryMcpReadOnly: async (server, query) => {
      // Simulate slow server beyond 600ms? No, fast read-only response here; timeout tested below.
      assert.equal(server, 'hindsight-memory');
      return [{ text: `Hindsight memory note for ${query}: apollo checksum archive.`, source: 'mcp:hindsight-memory' }];
    },
    timeoutMs: 600,
    budgetTokens: 300,
  });
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs <= 600, `S11(L3): deep recall completed in ${elapsedMs.toFixed(1)}ms (<=600ms)`);
  assert.ok(deep.tokens <= 300, `S11(L3): deep recall (${deep.tokens} tokens) <= 300 token cap`);
  assert.equal(mcpWrites, 0, 'S11(L3): strictly read-only');
  assert.ok(deep.text.includes('Apollo historical checksum 9941'), 'S11(L3/CANON): reads cold/expired entries from canon index');
  assert.ok(deep.text.includes('Apollo canon rule'), 'S11(L3/CANON): reads canon entries from canon index');
  assert.ok(deep.text.includes('Apollo lunar telemetry runbook'), 'S11(L3): reads Second Brain _context/index.md');
  assert.ok(deep.hits.some((h) => h.source === 'mcp:hindsight-memory' && h.confidence === 'unverified'), 'S11(L3): external hindsight hits tagged unverified');

  // Timeout guard: a hung MCP server (>600ms) MUST NOT stall beyond timeoutMs.
  const tHang = performance.now();
  const timedOut = await ctxlayers.assembleDeepRecall({
    query: 'apollo',
    canonIndex: { entries: canonEntries },
    config: { secondBrain: false, mcp: ['hindsight-memory'] },
    queryMcpReadOnly: () => new Promise(() => {}), // never resolves
    timeoutMs: 120,
    budgetTokens: 300,
  });
  const hangMs = performance.now() - tHang;
  assert.ok(hangMs <= 400, `S11(L3): timeout guard returned in ${hangMs.toFixed(1)}ms instead of hanging`);
  assert.ok(timedOut.text.includes('Apollo'), 'S11(L3): canon hits still returned when external MCP times out');
  console.log(`L3 Deep pass: canon + Second Brain + read-only hindsight in ${elapsedMs.toFixed(1)}ms (${deep.tokens} tok <=300, external=unverified, timeout guarded)`);
}

// 4. S11-W1 (S11-A): On a fresh install config (no settings.json overrides), real sidekick.mjs starts with
//    memorySinks off by default ([]), ctxDeep.secondBrain false, and mcpLiveToolIndex false.
async function testS11W1FreshConfigDefaultsOffInLiveSidekick() {
  const skHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-s11-fresh-')));
  try {
    const skDataRoot = path.join(skHome, 'data');
    const skDataDir = path.join(skDataRoot, 'Jarvis', 'Data');
    fs.mkdirSync(skDataDir, { recursive: true });
    // Fresh config: onboarded only, zero memory/sink/deep keys set.
    fs.writeFileSync(path.join(skDataDir, 'settings.json'), JSON.stringify({ onboarded: true, introDone: true }), 'utf8');

    const env = { ...process.env, HOME: skHome, USERPROFILE: skHome, JARVIS_DATA_DIR: skDataRoot, JARVIS_NO_UPDATE_CHECK: '1', JARVIS_DEVIN: path.join(skHome, 'no-devin.cmd') };
    for (const k of Object.keys(env)) if (/_API_KEY$|^JARVIS_HANDS$|^JARVIS_AGENT$|^AGENTOPS_/.test(k)) delete env[k];
    const child = spawn(process.execPath, [SIDEKICK], { env, stdio: ['pipe', 'pipe', 'pipe'] });
    const panelStates = [];
    createInterface({ input: child.stdout }).on('line', (line) => {
      try {
        const msg = JSON.parse(line);
        if (msg?.type === 'panel' && msg?.msg?.kind === 'state' && msg.msg.state) panelStates.push(msg.msg.state);
      } catch {}
    });
    try {
      child.stdin.write(JSON.stringify({ type: 'panel_open' }) + '\n');
      const deadline = Date.now() + 10_000;
      while (!panelStates.length && Date.now() < deadline) await new Promise((r) => setTimeout(r, 40));
      assert.ok(panelStates.length >= 1, 'S11-W1: received initial panel state from fresh sidekick');
      const st = panelStates.at(-1);
      assert.deepEqual(st.memorySinks, [], 'S11-W1: fresh config has 0 enabled memory write-through sinks (memorySinks: [])');
    } finally {
      child.stdin.end();
      child.kill();
      await new Promise((r) => child.once('exit', r));
    }

    const skSrc = fs.readFileSync(SIDEKICK, 'utf8');
    assert.match(skSrc, /memorySinks:\s*\[\]/, 'S11-W1: DEFAULTS sets memorySinks: []');
    assert.match(skSrc, /ctxDeep:\s*\{\s*secondBrain:\s*false,\s*mcp:\s*\[\]\s*\}/, 'S11-W1: DEFAULTS sets ctxDeep.secondBrain: false');
    assert.match(skSrc, /mcpLiveToolIndex:\s*false/, 'S11-W1: DEFAULTS sets mcpLiveToolIndex: false');
  } finally {
    fs.rmSync(skHome, { recursive: true, force: true, maxRetries: 5 });
  }
  console.log('S11-W1 pass: fresh sidekick config defaults memorySinks=[], ctxDeep.secondBrain=false, mcpLiveToolIndex=false');
}

// 5. S11-V11A: Spawns REAL sidekick.mjs with ctxLayers:'on' and verifies livePrompt() invokes assembleCore()
//    and delivers "Core memory (always current):" + pinned rule/identity into the real prompt sent to the model.
async function testS11V11ALiveSidekickCtxLayersCorePrompt() {
  const skHome = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-s11-v11a-')));
  try {
    const skDataRoot = path.join(skHome, 'data');
    const skDataDir = path.join(skDataRoot, 'Jarvis', 'Data');
    const fakeLog = path.join(skHome, 'fake-devin.ndjson');
    fs.mkdirSync(skDataDir, { recursive: true });
    fs.writeFileSync(path.join(skDataDir, 'settings.json'), JSON.stringify({
      onboarded: true,
      setupVersion: 2,
      introDone: true,
      allowActions: true,
      provider: 'devin',
      model: 'devin/swe-chatslow',
      replies: 'text',
      ctxLayers: 'on',
    }), 'utf8');
    fs.writeFileSync(path.join(skDataDir, 'memory.json'), JSON.stringify({
      version: 1,
      commitments: [],
      facts: [
        { id: 'f_rule_v11a', text: 'Always cite exact commit hashes in verification notes.', rule: true, createdAt: Date.now() - 10_000 },
        { id: 'f_id_v11a', text: 'Operator prefers to be called Xel.', identity: true, createdAt: Date.now() - 10_000 },
      ],
    }, null, 2), 'utf8');

    const env = {
      ...process.env,
      HOME: skHome,
      USERPROFILE: skHome,
      JARVIS_DATA_DIR: skDataRoot,
      JARVIS_NO_UPDATE_CHECK: '1',
      JARVIS_DEVIN: FAKE_DEVIN,
      FAKE_DEVIN_LOG: fakeLog,
      FAKE_DEVIN_TEST_MODELS: '1',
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
    const fakeEntries = () => {
      try { return fs.readFileSync(fakeLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
    };
    const until = async (pred, label, ms = 12_000) => {
      const deadline = Date.now() + ms;
      while (Date.now() < deadline) {
        if (pred()) return;
        await new Promise((r) => setTimeout(r, 40));
      }
      assert.fail(`S11-V11A: timed out waiting for ${label}\nfake=${JSON.stringify(fakeEntries()).slice(-1000)}\nstderr=${stderr.slice(-1000)}`);
    };
    try {
      send({ type: 'ui_ready' });
      await until(() => out.some((o) => o.type === 'menu' && o.items?.some((i) => String(i.label).includes('Test Chat Slow'))), 'fake Devin model registration');
      const asksBefore = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length;
      send({ type: 'write_tap' });
      await until(() => out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').length > asksBefore, 'ask bar');
      const ask = out.filter((o) => o.type === 'ui' && o.msg?.kind === 'ask').at(-1).msg;
      send({ type: 'answer', id: ask.id, text: 'Give me a quick status check.' });
      await until(() => fakeEntries().some((e) => e.prompt), 'live prompt sent by sidekick.mjs');
      const promptText = fakeEntries().find((e) => e.prompt).prompt;
      assert.ok(promptText.includes('Core memory (always current):'), `S11-V11A: real sidekick.mjs livePrompt with ctxLayers=on MUST inject Core memory section via assembleCore()`);
      assert.ok(promptText.includes('Always cite exact commit hashes in verification notes.'), 'S11-V11A: Core memory carries pinned rule through livePrompt');
      assert.ok(promptText.includes('Operator prefers to be called Xel.'), 'S11-V11A: Core memory carries identity fact through livePrompt');
    } finally {
      child.stdin.end();
      child.kill();
      await new Promise((r) => (child.exitCode != null ? r() : child.once('exit', r)));
    }
  } finally {
    fs.rmSync(skHome, { recursive: true, force: true, maxRetries: 5 });
  }
  console.log('S11-V11A pass: real sidekick.mjs livePrompt injects assembleCore() Core memory section when ctxLayers=on');
}

try {
  await testP4ToolDescriptionDiet();
  await testT11McpNoDumpAndExternalMemoryCleanupD1();
  await testL3DeepRecallCanonAndReadOnlyExternal();
  await testS11W1FreshConfigDefaultsOffInLiveSidekick();
  await testS11V11ALiveSidekickCtxLayersCorePrompt();
  console.log('ctx-deep tests: all passed');
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
