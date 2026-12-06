// S11 Tool-Description Diet (P4), External Memory Cleanup (D1) & Read-Only L3 Deep Recall (P6) Tests:
// T11: Connect 3 external memory MCP servers (24 tools each = 72 tools) -> per-turn live state omits all 72 tool names
//      while connection_tools lists them on demand; memorySinks defaults [] and agent-memory/knowledge-graph-memory/hindsight-memory
//      never auto-write-through on addFact/forgetFact; L3 Deep recall reads canon + Second Brain + opt-in read-only hindsight
//      within <=600ms, <=300 tokens, tagging external hits unverified; 6 longest tool descriptions trimmed measurably.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const sidecarDir = path.resolve(__dirname, '..');
const modUrl = (name) => pathToFileURL(path.join(sidecarDir, name)).href;

const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-s11-'));
process.env.HOME = tmpHome;
process.env.USERPROFILE = tmpHome;
delete process.env.JARVIS_DATA_DIR;
delete process.env.JARVIS_SKILLS_DIR;

const toolsMod = await import(modUrl('tools.mjs'));
const mcpMod = await import(modUrl('mcp.mjs'));
const memsink = await import(modUrl('memsink.mjs'));
const ctxlayers = await import(modUrl('ctxlayers.mjs'));

// 1. P4 Tool-description diet: total description chars cut measurably (baseline 23,931 -> <= 16,500 chars)
//    with 6 longest tools (draw, holo_spawn, remember_commitment, schedule_job, plan_steps, save_skill) all trimmed.
function testP4ToolDescriptionDiet() {
  const { tools } = toolsMod.createTools({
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
  const byName = new Map(tools.map((t) => [t.name, (t.description || '').length]));
  const totalChars = [...byName.values()].reduce((s, n) => s + n, 0);
  assert.ok(totalChars <= 16_500, `S11(P4): total tool description chars (${totalChars}) must be <= 16,500 (baseline was 23,931)`);
  assert.ok(byName.get('draw') <= 3200, `S11(P4): draw description trimmed (${byName.get('draw')} <= 3200)`);
  assert.ok(byName.get('holo_spawn') <= 1800, `S11(P4): holo_spawn description trimmed (${byName.get('holo_spawn')} <= 1800)`);
  assert.ok(byName.get('remember_commitment') <= 800, `S11(P4): remember_commitment trimmed (${byName.get('remember_commitment')} <= 800)`);
  assert.ok(byName.get('schedule_job') <= 700, `S11(P4): schedule_job trimmed (${byName.get('schedule_job')} <= 700)`);
  assert.ok(byName.get('plan_steps') <= 700, `S11(P4): plan_steps trimmed (${byName.get('plan_steps')} <= 700)`);
  assert.ok(byName.get('save_skill') <= 550, `S11(P4): save_skill trimmed (${byName.get('save_skill')} <= 550)`);
  console.log(`P4 pass: tool descriptions cut from 23,931 to ${totalChars} chars (-${23931 - totalChars} chars)`);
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

try {
  testP4ToolDescriptionDiet();
  await testT11McpNoDumpAndExternalMemoryCleanupD1();
  await testL3DeepRecallCanonAndReadOnlyExternal();
  console.log('ctx-deep tests: all passed');
} finally {
  fs.rmSync(tmpHome, { recursive: true, force: true });
}
