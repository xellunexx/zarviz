// The tool bridge (claudecode.mjs createToolBridge): our tools as an MCP server, and what goes back when a call fails.
// A client that is told "this call failed" (MCP's isError) may answer the model with more than our words: the Devin
// CLI attaches the server's whole tool list (measured 2 Dec 2026: up to 135,872 characters after each failed call).
// With failuresAsText the failure is said in the text and the mark is left off, while our own record still says it
// failed. Also: a field sent under another name the model keeps reaching for (toolaliases.mjs) is taken as meant.
// An in-memory MCP client; nothing is spawned. Run: npm test
import assert from 'node:assert/strict';
import { z } from 'zod';
import { createToolBridge } from '../claudecode.mjs';
import { TOOL_ALIASES, applyAliases } from '../toolaliases.mjs';

// Connects the way an MCP client does and returns rpc(method, params) → the reply.
async function client(bridge) {
  const waiting = new Map();
  const transport = { onmessage: undefined, async send(msg) { waiting.get(msg.id)?.(msg); } };
  await bridge.config.instance.connect(transport);
  let n = 0;
  return (method, params) => new Promise((resolve) => { const id = ++n; waiting.set(id, resolve); transport.onmessage({ jsonrpc: '2.0', id, method, params }); });
}
const ran = [];
const tools = [
  { name: 'note', description: 'Save a note', parameters: z.object({ text: z.string() }), execute: async ({ text }) => { ran.push(['note', text]); return `saved: ${text}`; } },
  { name: 'boom', description: 'Always fails', parameters: z.object({}), execute: async () => { throw new Error('the disk is full'); } },
  { name: 'remember_fact', description: 'Remember', parameters: z.object({ text: z.string(), replaces: z.string().optional() }), execute: async (a) => { ran.push(['remember_fact', a]); return 'Saved.'; } },
  { name: 'edit_file', description: 'Edit', parameters: z.object({ path: z.string(), old_text: z.string(), new_text: z.string() }), execute: async (a) => { ran.push(['edit_file', a]); return 'Edited.'; } },
];
const textOf = (reply) => reply.result.content.map((b) => b.text).join('\n');

// 1. As it was, and still is unless asked otherwise: a failed call carries the mark and our words unchanged.
{
  const events = [];
  const rpc = await client(createToolBridge({ tools, onEvent: (e) => events.push(e) }));
  const failed = await rpc('tools/call', { name: 'boom', arguments: {} });
  assert.equal(failed.result.isError, true, 'the mark is set by default');
  assert.equal(textOf(failed), 'the disk is full');
  const ok = await rpc('tools/call', { name: 'note', arguments: { text: 'hi' } });
  assert.equal(ok.result.isError, undefined);
  assert.equal(textOf(ok), 'saved: hi');
}

// 2. failuresAsText: the same failures go back unmarked, saying they failed; a call that worked is untouched.
{
  const events = [];
  const bridge = createToolBridge({ tools, onEvent: (e) => events.push(e), failuresAsText: true });
  const rpc = await client(bridge);
  const ends = () => events.filter((e) => e.type === 'tool_call_end');

  const thrown = await rpc('tools/call', { name: 'boom', arguments: {} });
  assert.equal('isError' in thrown.result, false, 'no mark for the client to react to');
  assert.equal(textOf(thrown), 'Tool error: the disk is full', 'the text says it failed, then our words');
  assert.equal(ends().at(-1).isError, true, 'our own record still says it failed');
  assert.equal(ends().at(-1).result, 'the disk is full', 'and keeps our words as they were (the activity log reads them)');

  const invalid = await rpc('tools/call', { name: 'note', arguments: { text: 7 } });
  assert.equal('isError' in invalid.result, false);
  assert.match(textOf(invalid), /^Tool error: Invalid arguments for tool `note`:/);
  assert.match(textOf(invalid), /Re-issue the call/, 'the advice is still there');
  assert.equal(ends().at(-1).isError, true);

  const unknown = await rpc('tools/call', { name: 'nope', arguments: {} });
  assert.equal('isError' in unknown.result, false);
  assert.match(textOf(unknown), /^Tool error: /);
  assert.equal(ends().at(-1).isError, true);

  const ok = await rpc('tools/call', { name: 'note', arguments: { text: 'hi' } });
  assert.equal(textOf(ok), 'saved: hi', 'a call that worked says nothing about errors');
  assert.equal('isError' in ok.result, false);
  assert.equal(ends().at(-1).isError, false);
}

// 3. Another name for a field: taken as the field it is listed under, when that field itself was left out.
{
  ran.length = 0;
  const rpc = await client(createToolBridge({ tools, onEvent: () => {}, failuresAsText: true }));
  const r = await rpc('tools/call', { name: 'remember_fact', arguments: { fact: 'Tea, no sugar' } });
  assert.equal(textOf(r), 'Saved.', '"fact" is what the model keeps sending for remember_fact\'s "text"');
  assert.deepEqual(ran.at(-1), ['remember_fact', { text: 'Tea, no sugar' }]);

  await rpc('tools/call', { name: 'edit_file', arguments: { path: 'a.txt', old_string: 'x', new_string: 'y' } });
  assert.deepEqual(ran.at(-1), ['edit_file', { path: 'a.txt', old_text: 'x', new_text: 'y' }]);

  // The field itself wins when both are there: nothing is overwritten.
  await rpc('tools/call', { name: 'remember_fact', arguments: { text: 'kept', fact: 'dropped' } });
  assert.deepEqual(ran.at(-1), ['remember_fact', { text: 'kept' }]);

  // A name that is only listed for another tool means nothing here: the call is refused as before.
  const before = ran.length;
  const refused = await rpc('tools/call', { name: 'note', arguments: { fact: 'not a note field' } });
  assert.match(textOf(refused), /^Tool error: Invalid arguments for tool `note`:/);
  assert.equal(ran.length, before, 'and nothing ran');
}

// The list itself: plain data, one way round, and never a guess between two candidates.
assert.deepEqual(applyAliases('remember_fact', { fact: 'a' }), { text: 'a' });
assert.deepEqual(applyAliases('remember_fact', { text: 'a', fact: 'b' }), { text: 'a', fact: 'b' }, 'left alone when the field is there (the schema drops the extra)');
assert.deepEqual(applyAliases('edit_file', { path: 'p', old: 'a', old_string: 'b', new: 'c' }), { path: 'p', old: 'a', old_string: 'b', new_text: 'c' }, 'two candidates for one field: neither is picked');
assert.deepEqual(applyAliases('no_such_tool', { fact: 'a' }), { fact: 'a' });
assert.deepEqual(applyAliases('remember_fact', null), null, 'not an object: passed through');
const given = { fact: 'a' };
applyAliases('remember_fact', given);
assert.deepEqual(given, { fact: 'a' }, 'the arguments as received are not changed (the log shows what was sent)');
for (const [tool, fields] of Object.entries(TOOL_ALIASES)) for (const [field, names] of Object.entries(fields)) {
  assert.ok(Array.isArray(names) && names.length && names.every((n) => typeof n === 'string' && n !== field), `${tool}.${field}: a list of other names`);
}
console.log('tool bridge tests passed');
