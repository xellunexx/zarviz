// "Also save to" honesty (turn 2): blocked servers show as blocked with the reason, old sent counts are never live
// health, servers known to be unable to keep a memory are not offered, a silent drop becomes one log line, the tick
// decision refuses blocked names, and an allowed memory server still really receives new facts. Fakes only. M2-M7.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-memsink-t2-'));
process.env.JARVIS_DATA_DIR = TMP;
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));

const memsink = await import('../memsink.mjs');
const { createMemorySinks, writeTools } = memsink;
const { checkMcpCall } = await import('../safety.mjs');

const tool = (name, props = {}, required = [], annotations = undefined) => ({ name, description: '', schema: { type: 'object', properties: props, required }, annotations });
const S = { type: 'string' }, A = { type: 'array', items: S };
const WRITE = [tool('memory_store', { content: S, project: S }, ['content'])];
const facts = (n) => Array.from({ length: n }, (_, i) => ({ id: `f${i + 1}`, text: `Made-up fact number ${i + 1} about Ken`, createdAt: Date.UTC(2026, 10, 28) }));

function fakeMcp(servers) {
  const calls = [];
  return {
    calls,
    has: (n) => n in servers,
    status: () => Object.keys(servers).map((name) => ({ name, state: servers[name].down ? 'error' : 'connected' })),
    tools: async (n) => { if (servers[n].down) throw new Error(`${n} isn't connected.`); return servers[n].tools; },
    tool: async (n, t) => ({ execute: async (args) => { calls.push({ server: n, tool: t, args }); return 'ok'; } }),
  };
}
const RECIPE = '{"calls": [{"tool": "memory_store", "args": {"content": "{{fact}}", "project": "jarvis"}}]}';
function makeSinks({ servers, targets = [], kept = [], file = path.join(TMP, `sinks-${Math.random().toString(36).slice(2)}.json`), logs = [], recipes = {} }) {
  const mcp = fakeMcp(servers);
  const sinks = createMemorySinks({
    mcp, checkCall: checkMcpCall, targets: () => targets, facts: () => kept, userName: () => 'Ken', file,
    log: (k, d) => logs.push([k, d]),
    ask: async ({ text }) => ({ text: recipes[/^Server: (\S+)/.exec(text)?.[1]] ?? '{"calls": []}', model: 'side-model' }),
  });
  return { sinks, mcp, logs };
}

// M2: block state is data on the row, exact reason strings, name match is case-insensitive.
test('M2: status() rows carry allowed + blockReason', () => {
  const servers = { 'agent-memory': { tools: WRITE }, 'Knowledge-Graph-Memory': { tools: WRITE }, 'hindsight-memory': { tools: WRITE }, memserver: { tools: WRITE } };
  const { sinks } = makeSinks({ servers });
  const rows = sinks.status();
  const byName = Object.fromEntries(rows.map((r) => [r.name, r]));
  assert.equal(byName['agent-memory'].allowed, false);
  assert.equal(byName['agent-memory'].blockReason, 'Retired by design (Decision 9)');
  assert.equal(byName['Knowledge-Graph-Memory'].allowed, false, 'mixed-case spelling of a retired server is blocked too');
  assert.equal(byName['Knowledge-Graph-Memory'].blockReason, 'Retired by design (Decision 9)');
  assert.equal(byName['hindsight-memory'].allowed, false);
  assert.equal(byName['hindsight-memory'].blockReason, 'Read-only by design');
  assert.equal(byName['memserver'].allowed, true);
  assert.equal(byName['memserver'].blockReason, null);
});

// M3: a blocked row with 140 old ids out of 193 facts shows savedBefore and never ok health.
test('M3: savedBefore replaces live health on a blocked row', () => {
  const file = path.join(TMP, 'sinks-seeded.json');
  const sent = Array.from({ length: 140 }, (_, i) => `f${i + 1}`);
  fs.writeFileSync(file, JSON.stringify({ version: 1, recipes: { 'agent-memory': { sig: 'x', calls: [{ tool: 'memory_store', args: {} }], at: 1, ok: true } }, sent: { 'agent-memory': sent } }));
  const { sinks } = makeSinks({ servers: { 'agent-memory': { tools: WRITE } }, kept: facts(193), file });
  const row = sinks.status().find((r) => r.name === 'agent-memory');
  assert.equal(row.savedBefore, '140 of 193 saved before it was switched off');
  assert.notEqual(row.ok, true, 'a blocked row never reports ok:true health');
});

// M4: servers whose known answer is "nothing here can keep a memory" are not offered; unknown is not "cannot".
test('M4: known-incapable servers are left out of status()', async () => {
  const servers = {
    browsermock: { tools: [tool('browser_tabs', { action: S }, ['action'])] },
    romock: { tools: [tool('history', { query: S }, ['query'], { readOnlyHint: true })] },
    unknownmock: { tools: WRITE, down: true },
    memmock: { tools: WRITE },
  };
  const { sinks } = makeSinks({ servers, targets: ['browsermock', 'romock', 'unknownmock', 'memmock'], kept: facts(2), recipes: { memmock: RECIPE } });
  await sinks.sync();
  const names = sinks.status().map((r) => r.name);
  assert.ok(!names.includes('browsermock'), 'tools known, no way to write a memory: not offered');
  assert.ok(!names.includes('romock'), 'read-only tools only: not offered');
  assert.ok(names.includes('unknownmock'), 'tools unknown (server down): still offered');
  assert.ok(names.includes('memmock'), 'a write-capable memory server: offered');
});

// M5: when every target is filtered out there is no sync attempt, no error, exactly one log line naming them and why.
test('M5: silent drop becomes exactly one log line', async () => {
  const servers = { 'agent-memory': { tools: WRITE }, 'hindsight-memory': { tools: WRITE } };
  const logs = [];
  const { sinks, mcp } = makeSinks({ servers, targets: ['agent-memory', 'hindsight-memory'], kept: facts(2), logs, recipes: { 'agent-memory': RECIPE, 'hindsight-memory': RECIPE } });
  const out = await sinks.sync();
  assert.deepEqual(out, [], 'nothing syncs');
  assert.equal(mcp.calls.length, 0, 'no tool is ever executed on a blocked server');
  assert.equal(logs.length, 1, `exactly one log line, got ${logs.length}`);
  const line = JSON.stringify(logs[0]);
  assert.ok(line.includes('agent-memory') && line.includes('hindsight-memory'), 'the line names the dropped servers');
  assert.ok(line.includes('Retired by design (Decision 9)') && line.includes('Read-only by design'), 'the line says why');
  assert.ok(sinks.status().every((r) => r.error == null), 'no error is recorded');
});

// M6: the tick decision refuses blocked names with the reason, off always works.
test('M6: memsinkTick refuses blocked, allows capable, off always works', () => {
  assert.equal(typeof memsink.memsinkTick, 'function', 'the decision logic is exported from memsink.mjs');
  const blocked = memsink.memsinkTick({ what: 'on', name: 'agent-memory', ticked: [] });
  assert.equal(blocked.action, 'blocked');
  assert.equal(blocked.reason, 'Retired by design (Decision 9)');
  assert.ok(!(blocked.next ?? []).includes('agent-memory'), 'a blocked name is never added');
  const mixedCase = memsink.memsinkTick({ what: 'on', name: 'Hindsight-Memory', ticked: [] });
  assert.equal(mixedCase.action, 'blocked', 'case does not smuggle a blocked name in');
  assert.equal(mixedCase.reason, 'Read-only by design');
  const added = memsink.memsinkTick({ what: 'on', name: 'memserver', ticked: [] });
  assert.equal(added.action, 'added');
  assert.deepEqual(added.next, ['memserver']);
  const removed = memsink.memsinkTick({ what: 'off', name: 'agent-memory', ticked: ['agent-memory', 'memserver'] });
  assert.equal(removed.action, 'removed');
  assert.deepEqual(removed.next, ['memserver'], 'off always works, even for a blocked name');
});

// M7: a ticked, allowed, connected memory server still receives exactly one new fact; a blocked one gets nothing.
test('M7: allowed server still syncs end to end', async () => {
  const servers = { memmock: { tools: WRITE }, 'agent-memory': { tools: WRITE } };
  const kept = facts(2);
  const { sinks, mcp } = makeSinks({ servers, targets: ['memmock', 'agent-memory'], kept, recipes: { memmock: RECIPE } });
  await sinks.sync();
  assert.equal(mcp.calls.filter((c) => c.server === 'memmock').length, 2, 'both facts land on the allowed server');
  assert.equal(mcp.calls.filter((c) => c.server === 'agent-memory').length, 0, 'nothing lands on the blocked one');
  kept.push({ id: 'f3', text: 'Made-up fact number 3 about Ken', createdAt: Date.UTC(2026, 10, 29) });
  mcp.calls.length = 0;
  await sinks.sync();
  const fresh = mcp.calls.filter((c) => c.server === 'memmock');
  assert.equal(fresh.length, 1, 'exactly one new fact goes through');
  assert.equal(fresh[0].args.content, 'Made-up fact number 3 about Ken');
  assert.equal(mcp.calls.filter((c) => c.server === 'agent-memory').length, 0, 'still nothing on the blocked one');
});
