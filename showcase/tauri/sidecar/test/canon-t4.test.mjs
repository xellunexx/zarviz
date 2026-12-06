import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

process.env.JARVIS_DEVIN_START_TIMEOUT_MS = '120';
const { modelWatch } = await import('../agentstream.mjs');
const { DevinChatAgent, DevinLink } = await import('../devin.mjs');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function dispatchReplay(agent, events) {
  let stalled = false;
  const watch = modelWatch({ amberMs: 20, speakMs: 35, abortMs: 60, onStall: () => { stalled = true; } });
  const dispatchHold = agent?.emitsPromptDispatched === true;
  let open = dispatchHold;
  if (dispatchHold) watch.event({ type: 'tool_call_start', toolCallId: '__dispatch' });
  const release = new Set(['prompt_dispatched', 'text_delta', 'thinking_delta', 'toolcall_delta', 'tool_call_start', 'tool_call_end', 'turn_end']);
  for (const e of events) {
    if (open && release.has(e.type)) { watch.event({ type: 'tool_call_end', toolCallId: '__dispatch' }); open = false; }
    watch.event(e);
    await sleep(5);
  }
  await sleep(110);
  watch.stop();
  return stalled;
}

const nonDevin = { provider: 'fake-gg-agent' };
assert.equal(nonDevin.emitsPromptDispatched, undefined, 'T4-Y3 setup: ordinary gg-agent providers declare no prompt_dispatched capability');
assert.equal(await dispatchReplay(nonDevin, []), true, 'T4-Y3: a silent non-Devin provider must abort at JARVIS_MODEL_ABORT_MS');
assert.equal(await dispatchReplay(nonDevin, [{ type: 'retry' }]), true, 'T4-Y3: a retry bookkeeping event must not hold a silent non-Devin provider open');
const devin = new DevinChatAgent({ model: 'devin/swe-2-1', cwd: os.tmpdir(), tools: [] });
assert.equal(devin.emitsPromptDispatched, true, 'T4-Y3: Devin declares prompt_dispatched as a capability');
assert.equal(await dispatchReplay(devin, [{ type: 'prompt_dispatched' }]), true, 'T4-Y3: the Devin delayed-start path stays watched after dispatch');
console.log('T4-Y3 pass: dispatch hold is capability-based; silent non-Devin providers abort');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-t4-devin-'));
const hang = path.join(tmp, 'hang-devin.mjs');
fs.writeFileSync(hang, 'process.stdin.resume();\n');
const link = new DevinLink({ model: 'devin/swe-2-1', tools: [], cwd: tmp, devin: { bin: process.execPath, args: [hang] } });
const outcome = await Promise.race([
  link.start().then(() => 'resolved', (e) => `rejected: ${e.message}`),
  sleep(500).then(() => 'no result within 500 ms'),
]);
link.close({ now: true });
assert.match(outcome, /^rejected: .*Devin start got no answer/, `T4-Y4: silent Devin start must fail inside the override window, got ${outcome}`);
assert.match(outcome, /0\.12 s/, 'T4-Y4: the error reports the env-overridden timeout');
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
console.log('T4-Y4 pass: Devin startup timeout is env-overridable and measured');
