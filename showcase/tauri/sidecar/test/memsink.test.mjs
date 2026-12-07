// Memory write-through (memsink.mjs): every kept fact also goes to the connections ticked on the Memory page, by a
// recipe the side model works out once per server from its own tools. Fakes only: a fake mcp object for the logic,
// and gg's real MCP client against the loopback fake server for the plumbing. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-memsink-test-'));
process.env.JARVIS_DATA_DIR = TMP;
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));

const { createMemorySinks, fillArgs, parseRecipe, recipeInput, recipePrompt, writeTools } = await import('../memsink.mjs');
const { checkMcpCall } = await import('../safety.mjs');

const tool = (name, props = {}, required = [], annotations = undefined, description = '') => ({ name, description, schema: { type: 'object', properties: props, required }, annotations });
const S = { type: 'string' }, A = { type: 'array', items: S };

// ---------- which tools a recipe may use ----------
{
  const tools = [tool('recall', { query: S }, ['query'], { readOnlyHint: true }), tool('retain', { content: S }, ['content']), tool('delete_bank'), tool('clear_memories'),
    tool('archive', {}, [], { destructiveHint: true }), tool('create_entities', { entities: { type: 'array' } }, ['entities']), tool('send_digest')];
  assert.deepEqual(writeTools(tools, checkMcpCall).map((t) => t.name), ['retain', 'create_entities'], 'never read-only, never one that can delete, wipe, send or is marked destructive');
}

// ---------- the recipe the side model writes ----------
{
  const tools = [tool('retain', { content: S, tags: A }, ['content']), tool('create_bank', { bank_id: S }, ['bank_id'])];
  const ok = parseRecipe('```json\n{"calls": [{"tool": "create_bank", "args": {"bank_id": "jarvis"}, "ensure": true}, {"tool": "retain", "args": {"content": "{{fact}}", "tags": ["jarvis", "{{date}}"]}, "ensure": true}]}\n```', tools);
  assert.deepEqual(ok, { calls: [{ tool: 'create_bank', args: { bank_id: 'jarvis' }, ensure: true }, { tool: 'retain', args: { content: '{{fact}}', tags: ['jarvis', '{{date}}'] } }] }, 'fenced JSON is read; only a setup call keeps ensure');
  assert.deepEqual(parseRecipe('{"calls": []}', tools), { calls: [] }, 'a server that cannot keep a memory');
  assert.throws(() => parseRecipe('{"calls": [{"tool": "delete_bank", "args": {}}]}', tools), /may not use \(delete_bank\)/, 'a tool outside the allowed ones');
  assert.throws(() => parseRecipe('{"calls": [{"tool": "retain", "args": {"content": "{{title}}: {{fact}}"}}]}', tools), /\{\{title\}\}/, 'a placeholder that does not exist');
  assert.throws(() => parseRecipe('{"calls": [{"tool": "retain", "args": {"content": "hello"}}]}', tools), /doesn't save \{\{fact\}\}/, 'the last call must carry the fact');
  assert.throws(() => parseRecipe('{"calls": [{"tool": "retain", "args": ["{{fact}}"]}]}', tools), /no args object/);
  assert.throws(() => parseRecipe('{"calls": [1,2,3,4]}', tools), /more than 3 calls/);
  assert.throws(() => parseRecipe('sure, here you go', tools), /no JSON/);
  assert.match(recipePrompt('Ken'), /entity is Ken \(\{\{user\}\}\), a person/, 'the prompt names whose facts they are');
  assert.match(recipeInput({ server: 'kg', tools, failed: 'entity not found' }), /The last recipe failed with: entity not found/, 'a relearn is told what went wrong');
  assert.deepEqual(fillArgs({ a: '{{fact}}', b: ['{{user}} on {{date}}', 3, true, null], c: { d: '{{id}}', e: '{{nope}}' } }, { fact: 'Ken likes tea', user: 'Ken', date: '2026-11-29', id: 'jarvis-f1' }),
    { a: 'Ken likes tea', b: ['Ken on 2026-11-29', 3, true, null], c: { d: 'jarvis-f1', e: '{{nope}}' } }, 'strings filled, other values kept');
}

// ---------- syncing: a fake mcp ----------
function fakeMcp(servers) {
  const calls = [];
  return {
    calls,
    has: (n) => n in servers,
    status: () => Object.keys(servers).map((name) => ({ name, state: servers[name].down ? 'error' : 'connected' })),
    tools: async (n) => { if (servers[n].down) throw new Error(`${n} isn't connected.`); return servers[n].tools; },
    tool: async (n, t) => ({ execute: async (args) => { calls.push({ server: n, tool: t, args }); const fn = servers[n].run?.[t]; if (fn) return fn(args); return 'ok'; } }),
  };
}
const facts = [{ id: 'f1', text: 'Ken edits videos in Final Cut Pro', createdAt: Date.UTC(2026, 10, 28) }, { id: 'f2', text: 'Ken has a dog called Rex', createdAt: Date.UTC(2026, 10, 29) }];
{
  let kgEntity = false;
  const servers = {
    hindsight: { tools: [tool('recall', { query: S }, ['query'], { readOnlyHint: true }), tool('retain', { content: S }, ['content'])] },
    kg: {
      tools: [tool('create_entities', { entities: { type: 'array' } }, ['entities']), tool('add_observations', { observations: { type: 'array' } }, ['observations'])],
      run: { create_entities: () => { if (kgEntity) throw new Error('entity Ken already exists'); kgEntity = true; return 'made'; } },
    },
    notes: { tools: [tool('search_notes', { q: S }, ['q'], { readOnlyHint: true }), tool('delete_note', { id: S })] }, // nothing to write with
    linear: { tools: [tool('create_issue', { title: S }, ['title'])] }, // not ticked
  };
  const recipes = {
    hindsight: '{"calls": [{"tool": "retain", "args": {"content": "{{fact}}"}}]}',
    kg: '{"calls": [{"tool": "create_entities", "args": {"entities": [{"name": "{{user}}", "entityType": "person", "observations": []}]}, "ensure": true}, {"tool": "add_observations", "args": {"observations": [{"entityName": "{{user}}", "contents": ["{{fact}}"]}]}}]}',
  };
  const asked = [], logs = [];
  const mcp = fakeMcp(servers);
  let kept = facts.slice(), targets = ['hindsight', 'kg', 'notes', 'gone'];
  const file = path.join(TMP, 'sinks-a.json');
  const make = () => createMemorySinks({
    mcp, checkCall: checkMcpCall, targets: () => targets, facts: () => kept, userName: () => 'Ken', file, log: (k, d) => logs.push([k, d]),
    ask: async ({ system, text }) => { const server = /^Server: (\S+)/.exec(text)[1]; asked.push({ server, system, text }); return { text: recipes[server], model: 'side-model' }; },
  });
  let sinks = make();
  const out = await sinks.sync();
  assert.deepEqual(out, [{ server: 'hindsight', sent: 2, left: 0, via: 'retain' }, { server: 'kg', sent: 2, left: 0, via: 'add_observations' }, { server: 'notes', none: true }], 'every ticked server gets every fact; one with no way to write is noted');
  assert.deepEqual(asked.map((a) => a.server), ['hindsight', 'kg'], 'the side model is asked once per server that can write, never for one that cannot');
  assert.doesNotMatch(asked[0].text, /recall/, 'read-only tools are not offered to the recipe');
  assert.deepEqual(mcp.calls.filter((c) => c.server === 'hindsight').map((c) => c.args.content), facts.map((f) => f.text), 'the fact goes in where the recipe put {{fact}}');
  const kg = mcp.calls.filter((c) => c.server === 'kg');
  assert.deepEqual(kg.map((c) => c.tool), ['create_entities', 'add_observations', 'create_entities', 'add_observations'], 'setup then save, for each fact');
  assert.deepEqual(kg[3].args, { observations: [{ entityName: 'Ken', contents: ['Ken has a dog called Rex'] }] }, 'a setup call that fails (it exists) is ignored');
  assert.ok(!mcp.calls.some((c) => c.server === 'linear'), 'a connection that is not ticked gets nothing');
  assert.deepEqual(logs.filter(([k]) => k === 'memory_sink_recipe').map(([, d]) => d.calls), [['retain'], ['create_entities', 'add_observations']], 'each recipe is logged by its tools');

  // Nothing new: nothing sent, nothing asked. A new fact: only that one. A new run of the app reads the saved recipe.
  mcp.calls.length = 0;
  assert.deepEqual((await sinks.sync()).filter((r) => r.sent), [], 'already sent');
  kept = [...kept, { id: 'f3', text: 'Ken lives in Lisbon', createdAt: Date.UTC(2026, 10, 29) }];
  sinks = make();
  await sinks.sync();
  assert.deepEqual(mcp.calls.filter((c) => c.tool !== 'create_entities').map((c) => `${c.server}:${JSON.stringify(c.args).includes('Lisbon')}`), ['hindsight:true', 'kg:true'], 'only the new fact, on both');
  assert.equal(asked.length, 2, 'the kept recipes are reused after a restart');
  const row = sinks.status().find((r) => r.name === 'hindsight');
  assert.deepEqual(row, { name: 'hindsight', on: true, connected: true, learning: false, none: false, via: 'retain', sent: 3, total: 3, error: null, allowed: true, blockReason: null, savedBefore: null });
  assert.equal(sinks.status().find((r) => r.name === 'linear').on, false);

  // A forgotten fact drops out of what was sent; the server's copy stays (one way).
  kept = kept.filter((f) => f.id !== 'f1');
  kept = [...kept, { id: 'f4', text: 'Ken drinks green tea', createdAt: Date.UTC(2026, 10, 29) }];
  await sinks.sync();
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).sent.hindsight, ['f2', 'f3', 'f4'], 'only facts still kept are listed as sent');
  assert.ok(!mcp.calls.some((c) => /delete|remove|forget/.test(c.tool)), 'nothing is ever deleted on a server');

  // The server's tools change: the recipe is worked out again.
  servers.hindsight.tools = [...servers.hindsight.tools, tool('sync_retain', { content: S }, ['content'])];
  kept = [...kept, { id: 'f5', text: 'Ken runs on Sundays' }];
  await sinks.sync();
  assert.deepEqual(asked.map((a) => a.server), ['hindsight', 'kg', 'hindsight'], 'changed tools, new recipe');

  // A server that went down: an error on its row, the others carry on.
  servers.kg.down = true;
  kept = [...kept, { id: 'f6', text: 'Ken studies Bulgarian history' }];
  const down = await sinks.sync();
  assert.deepEqual(down.find((r) => r.server === 'kg'), { server: 'kg', error: "kg isn't connected." });
  assert.equal(down.find((r) => r.server === 'hindsight').sent, 1);
  assert.match(sinks.status().find((r) => r.name === 'kg').error, /isn't connected/);
}

// A recipe that never worked is dropped and worked out again, told the error; after three tries it gives up.
{
  let attempts = 0;
  const servers = { mem: { tools: [tool('memory_store', { title: S, narrative: S, facts: A, project: S }, ['title', 'narrative', 'facts', 'project'])], run: { memory_store: (a) => { if (!a.project) throw new Error('project is required'); return 'stored'; } } } };
  const mcp = fakeMcp(servers), inputs = [];
  const sinks = createMemorySinks({
    mcp, checkCall: checkMcpCall, targets: () => ['mem'], facts: () => facts, userName: () => 'Ken', file: path.join(TMP, 'sinks-b.json'),
    ask: async ({ text }) => { inputs.push(text); attempts++; return { text: attempts === 1 ? '{"calls": [{"tool": "memory_store", "args": {"title": "{{fact}}", "narrative": "{{fact}}", "facts": ["{{fact}}"]}}]}' : '{"calls": [{"tool": "memory_store", "args": {"title": "Fact about {{user}}", "narrative": "{{fact}}", "facts": ["{{fact}}"], "project": "jarvis"}}]}', model: 'm' }; },
  });
  const first = await sinks.sync();
  assert.match(first[0].error, /project is required/, 'the first recipe fails');
  const second = await sinks.sync();
  assert.deepEqual(second, [{ server: 'mem', sent: 2, left: 0, via: 'memory_store' }], 'worked out again and sent');
  assert.match(inputs[1], /The last recipe failed with: project is required/, 'told what went wrong');
  assert.deepEqual(mcp.calls.at(-1).args, { title: 'Fact about Ken', narrative: 'Ken has a dog called Rex', facts: ['Ken has a dog called Rex'], project: 'jarvis' });

  const bad = createMemorySinks({ mcp: fakeMcp({ x: { tools: [tool('retain', { content: S }, ['content'])], run: { retain: () => { throw new Error('nope'); } } } }), checkCall: checkMcpCall,
    targets: () => ['x'], facts: () => facts, file: path.join(TMP, 'sinks-c.json'), ask: async () => ({ text: '{"calls": [{"tool": "retain", "args": {"content": "{{fact}}"}}]}', model: 'm' }) });
  for (let i = 0; i < 3; i++) assert.match((await bad.sync())[0].error, /nope/);
  assert.match((await bad.sync())[0].error, /gave up working out how to save here \(nope\)/, 'no endless side calls for a server that keeps failing');
}

// ---------- the plumbing: gg's real MCP client against a loopback server ----------
{
  const { startFakeMcp } = await import('./fakemcpserver.mjs');
  const { createMcp } = await import('../mcp.mjs');
  const srv = await startFakeMcp({ tools: [
    { name: 'search_memories', description: 'Search', inputSchema: { type: 'object', properties: { q: S }, required: ['q'] }, annotations: { readOnlyHint: true } },
    { name: 'save_memory', description: 'Save a memory', inputSchema: { type: 'object', properties: { content: S, source: S }, required: ['content'] } },
  ] });
  const kept = new Map();
  const secrets = { get: async (k) => kept.get(k) ?? null, set: async (k, v) => { kept.set(k, v); }, delete: async (k) => { kept.delete(k); } };
  const mcp = createMcp({ file: path.join(TMP, 'mcp.json'), secrets, paths: {} });
  await mcp.add({ name: 'mem', url: srv.url });
  const sinks = createMemorySinks({ mcp, checkCall: checkMcpCall, targets: () => ['mem'], facts: () => facts, userName: () => 'Ken', file: path.join(TMP, 'sinks-d.json'),
    ask: async ({ text }) => { assert.match(text, /save_memory/); assert.doesNotMatch(text, /search_memories/); return { text: '{"calls": [{"tool": "save_memory", "args": {"content": "{{fact}}", "source": "jarvis {{id}}"}}]}', model: 'm' }; } });
  assert.deepEqual(await sinks.sync(), [{ server: 'mem', sent: 2, left: 0, via: 'save_memory' }]);
  const sent = srv.calls.filter((c) => c.method === 'tools/call').map((c) => [c.params.name, c.params.arguments]);
  assert.deepEqual(sent, [['save_memory', { content: facts[0].text, source: 'jarvis jarvis-f1' }], ['save_memory', { content: facts[1].text, source: 'jarvis jarvis-f2' }]], 'the real client sends the filled-in calls');
  await mcp.dispose(); await srv.close();
}

console.log('memsink tests passed');
