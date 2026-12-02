// What Devin is told when one of our tools fails: the real DevinLink (devin.mjs) against the fake ACP Devin
// (test/fakedevin.mjs), which reaches our tools only through the MCP server it is given and writes down what came back.
// The real Devin CLI follows a result marked as an error with the server's whole tool list (2 Dec 2026: up to 135,872
// characters after each failed call), so on this route a failure goes back unmarked, said in the text, and only our
// own record keeps the mark. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-devinfailure-')));
process.env.FAKE_DEVIN_LOG = path.join(tmp, 'devin.log');
const fake = fileURLToPath(new URL('./fakedevin.mjs', import.meta.url));
const { DevinLink } = await import('../devin.mjs');
const devinLog = () => fs.readFileSync(process.env.FAKE_DEVIN_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

// The fake's default script plans, writes a note through our write_file, tries its own shell and finishes.
const tools = [
  { name: 'plan', description: 'Plan', parameters: z.object({ now: z.string() }), execute: async () => 'ok' },
  { name: 'write_file', description: 'Write a file', parameters: z.object({ path: z.string(), content: z.string() }), execute: async ({ path: p }) => { throw new Error(`Blocked for safety: I only write files inside your home folder, not ${p}.`); } },
  { name: 'finish', description: 'Finish', parameters: z.object({ outcome: z.string(), files: z.array(z.any()).optional() }), execute: async () => 'ok' },
];
const events = [];
const link = new DevinLink({ model: 'swe-ok', tools, signal: () => new AbortController().signal, cwd: tmp, devin: { bin: process.execPath, args: [fake] } });
try {
  const r = await link.prompt([{ type: 'text', text: 'Write a short note.' }], (e) => events.push(e));
  assert.equal(r.stopReason, 'end_turn');
  const got = devinLog().find((l) => 'write' in l).write;
  assert.equal('isError' in got, false, 'the failed call goes back to Devin without the error mark');
  assert.deepEqual(got.content, [{ type: 'text', text: 'Tool error: Blocked for safety: I only write files inside your home folder, not files/note.md.' }], 'said in the text instead, our words after it');
  const ours = events.filter((e) => e.type === 'tool_call_end');
  const wrote = events.find((e) => e.type === 'tool_call_start' && e.name === 'write_file');
  assert.ok(wrote, 'the call is on our record');
  assert.equal(ours.find((e) => e.toolCallId === wrote.toolCallId).isError, true, 'and our record says it failed (the activity log, the row on screen, the loop guard)');
  assert.equal(ours.find((e) => e.toolCallId === wrote.toolCallId).result, 'Blocked for safety: I only write files inside your home folder, not files/note.md.');
  console.log('devin failure tests passed');
} finally {
  link.close({ now: true });
  await new Promise((res) => setTimeout(res, 300));
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
}
