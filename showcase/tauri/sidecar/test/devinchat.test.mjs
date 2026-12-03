// Devin as the chat's brain: DevinChatAgent (devin.mjs) against the fake ACP Devin (test/fakedevin.mjs). The first
// turn (agent prompt and the live block go in), the conversation kept across a rebuild of the agent (one Devin, no
// transcript sent again), a new conversation seeded with the transcript, images, Stop then go on (the session stays,
// and the cancelled turn's last words don't leak into the next reply), a failure, and Devin's models in gg-core's
// registry as provider 'devin'. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getContextWindow, getModel, getModelsForProvider, registerRuntimeModels } from '@kenkaiiii/gg-core';
import { z } from 'zod';

const tmp = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-devinchat-')));
process.env.FAKE_DEVIN_LOG = path.join(tmp, 'devin.log');
const fake = fileURLToPath(new URL('./fakedevin.mjs', import.meta.url));
const { DEVIN_PREFIX, DEVIN_TOOL_NOTE, DevinChatAgent, acpBlocks, closeDevinChat, devinModelInfos, devinModelOf } = await import('../devin.mjs');
const { oneShot } = await import('../brain.mjs');
const devin = { bin: process.execPath, args: [fake] };
const log = () => (fs.existsSync(process.env.FAKE_DEVIN_LOG) ? fs.readFileSync(process.env.FAKE_DEVIN_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const reset = () => fs.rmSync(process.env.FAKE_DEVIN_LOG, { force: true });
const tools = [{ name: 'echo', description: 'Echo', parameters: z.object({ text: z.string() }), execute: async ({ text }) => `JARVIS:${text}` }];
// The chat adds a fresh live block to the newest user message on every call (sidekick's withLive); here it's a marker.
const LIVE = '\n[live block]\nLAST LINE';
const withLive = (c) => (typeof c === 'string' ? `${c}${LIVE}` : [...c, { type: 'text', text: LIVE.slice(1) }]);
const transformContext = async (msgs) => msgs.map((m, i) => (i === msgs.length - 1 ? { ...m, content: withLive(m.content) } : m));
const make = (o = {}) => new DevinChatAgent({ model: `${DEVIN_PREFIX}swe-chat`, system: 'You are Jarvis.', tools, cwd: tmp, devin, transformContext, sessionKey: 's1', signal: new AbortController().signal, ...o });
async function turn(agent, content, signal) {
  if (signal) agent.setSignal(signal);
  const events = [];
  for await (const e of agent.prompt(content)) events.push(e);
  return { events, text: events.filter((e) => e.type === 'text_delta').map((e) => e.text).join('') };
}

// First turn: the agent prompt goes in once, with the user's words and the live block; the reply streams and is kept.
let a = make();
let r = await turn(a, 'Hello there');
assert.equal(r.text, 'Echo: LAST LINE');
assert.ok(r.events.some((e) => e.type === 'thinking_delta' && e.text === 'thinking'), 'its thinking is shown as thinking');
const end = r.events.find((e) => e.type === 'turn_end');
assert.deepEqual(end.usage, { inputTokens: 100, outputTokens: 7, cacheRead: 400 }, 'input without the cached part, as gg-agent counts it');
assert.ok(r.events.at(-1).type === 'agent_done');
let L = log(), p1 = L.filter((l) => l.prompt);
assert.equal(L.filter((l) => l.argv).length, 1);
assert.deepEqual(L.find((l) => l.setConfig).setConfig.value, 'swe-chat', 'the model as Devin names it, without "devin/"');
assert.equal(L.find((l) => l.sessionNew).sessionNew.cwd, tmp);
assert.equal(p1[0].blocks[0].text, `${DEVIN_TOOL_NOTE}\n\nYou are Jarvis.`, 'first: that its own tools are off and to use ours, then the agent prompt');
assert.match(DEVIN_TOOL_NOTE, /switched off/);
assert.match(DEVIN_TOOL_NOTE, /"jarvis" MCP server/);
assert.equal(a.ownsContext, true, 'it keeps its own context: the chat\'s compaction meter must not use its token counts');
assert.equal(p1[0].blocks[1].text, 'Hello there\n[live block]\nLAST LINE', 'then the message as sent, live block and all');
assert.deepEqual(a.getMessages().map((m) => m.role), ['system', 'user', 'assistant']);
assert.equal(a.getMessages()[1].content, 'Hello there', 'the saved history has the words without the live block');
assert.deepEqual(a.getMessages()[2].content, [{ type: 'text', text: 'Echo: LAST LINE' }]);

// The agent is rebuilt (a settings change does that) on the same conversation: the same Devin and session go on, and
// only the new message is sent.
a = make({ priorMessages: a.getMessages().filter((m) => m.role !== 'system') });
r = await turn(a, 'And again');
L = log(); p1 = L.filter((l) => l.prompt);
assert.equal(L.filter((l) => l.argv).length, 1, 'still one Devin process');
assert.equal(L.filter((l) => l.sessionNew).length, 1, 'and one session');
assert.equal(p1.length, 2);
assert.equal(p1[1].pid, p1[0].pid);
assert.deepEqual(p1[1].blocks.map((b) => b.text), ['And again\n[live block]\nLAST LINE'], 'no agent prompt or transcript again');

// warm() on a running link does nothing new; a new conversation (another session key) gets a new Devin, seeded with
// the history it never saw.
a = make({ sessionKey: 's2', priorMessages: a.getMessages().filter((m) => m.role !== 'system') });
a.warm();
r = await turn(a, 'Third');
L = log(); p1 = L.filter((l) => l.prompt);
assert.equal(L.filter((l) => l.argv).length, 2, 'a new conversation: a new Devin');
const seeded = p1.at(-1).blocks;
assert.ok(seeded[0].text.startsWith(`${DEVIN_TOOL_NOTE}\n\nYou are Jarvis.\n\n<conversation_so_far>`), 'note, agent prompt, then the transcript');
assert.match(seeded[0].text, /User: Hello there/);
assert.match(seeded[0].text, /Assistant: Echo: LAST LINE/);
assert.ok(!seeded[0].text.includes('[live block]'), 'the transcript is the saved history, without old live blocks');
assert.equal(seeded[1].text, 'Third\n[live block]\nLAST LINE');

// A fold (or a trim) rewrites our history: the session that holds the old turns is not sent the transcript (it would
// hold the conversation twice); it ends, and a fresh session gets the rewritten history once.
{
  const kept = a.getMessages().filter((m) => m.role !== 'system');
  const pidBefore = log().filter((l) => l.argv).at(-1).pid;
  const folded = [{ role: 'user', content: '[Summary of the earlier conversation] They said hello twice.' }, ...kept.slice(-2)];
  a = make({ sessionKey: 's2', priorMessages: folded });
  r = await turn(a, 'After the fold');
  L = log();
  assert.equal(L.filter((l) => l.argv).length, 3, 'a fresh Devin for the rewritten history');
  const sent = L.filter((l) => l.prompt).at(-1).blocks;
  assert.ok(sent[0].text.startsWith(DEVIN_TOOL_NOTE), 'a new session: the note again');
  assert.match(sent[0].text, /Summary of the earlier conversation/, 'seeded with the folded history');
  assert.equal(sent.filter((b) => /<conversation_so_far>/.test(b.text ?? '')).length, 1, 'once');
  await new Promise((res) => setTimeout(res, 500));
  assert.throws(() => process.kill(pidBefore, 0), 'the session holding the old history ended');
  // The next message on it goes on in that fresh session, with no transcript.
  r = await turn(a, 'And on');
  assert.equal(log().filter((l) => l.argv).length, 3);
  assert.deepEqual(log().filter((l) => l.prompt).at(-1).blocks.map((b) => b.text), [`And on${LIVE}`]);
}

// Images go to Devin as ACP image blocks.
assert.deepEqual(acpBlocks([{ type: 'text', text: 'Look' }, { type: 'image', mediaType: 'image/png', data: 'AAAA' }, { type: 'video', data: 'x' }]),
  [{ type: 'text', text: 'Look' }, { type: 'image', mimeType: 'image/png', data: 'AAAA' }, { type: 'text', text: '[video attachment omitted: not supported here]' }]);
r = await turn(a, [{ type: 'text', text: 'What is this?' }, { type: 'image', mediaType: 'image/png', data: Buffer.from('png').toString('base64') }]);
assert.deepEqual(log().filter((l) => l.prompt).at(-1).blocks.find((b) => b.type === 'image'), { type: 'image', mimeType: 'image/png', bytes: 4 });

// Stop: the turn is cancelled on the session, which stays: the next message goes to the same Devin, and the words the
// cancelled turn sent after the cancel don't show up in the next reply.
closeDevinChat(); reset();
a = make({ model: `${DEVIN_PREFIX}swe-chatslow`, sessionKey: 's3' });
const ctl = new AbortController();
a.setSignal(ctl.signal);
const stream = a.prompt('Talk forever');
const seen = [];
for await (const e of stream) { seen.push(e); if (seen.filter((x) => x.type === 'text_delta').length === 3) ctl.abort(); }
assert.ok(!seen.some((e) => e.type === 'error'), 'a stop is not an error');
for (let i = 0; i < 40 && !log().some((l) => l.cancel); i++) await new Promise((res) => setTimeout(res, 50)); // the stream ends at once; the fake logs a moment later
assert.ok(log().some((l) => l.cancel), 'Devin was told to cancel');
assert.equal(a.getMessages().at(-1).role, 'assistant', 'what it said before the stop is kept');
r = await turn(a, 'Next', new AbortController().signal);
assert.equal(r.text, 'Echo: LAST LINE', 'the next reply has none of the cancelled turn\'s words');
assert.equal(log().filter((l) => l.argv).length, 1, 'the same Devin after a stop');

// A failure: shown as an error in words, and the next message starts a new Devin.
closeDevinChat(); reset();
a = make({ model: `${DEVIN_PREFIX}swe-chatfail`, sessionKey: 's4' });
r = await turn(a, 'Boom');
const err = r.events.find((e) => e.type === 'error');
assert.match(err.error.message, /^Devin stopped: .*upstream exploded/);
r = await turn(a, 'Again', new AbortController().signal);
assert.equal(r.text, 'Echo: LAST LINE');
assert.equal(log().filter((l) => l.argv).length, 2, 'a new Devin after the failure');
assert.match(log().filter((l) => l.prompt).at(-1).blocks[0].text, /<conversation_so_far>/, 'seeded with what was said');

// A level the session doesn't take as a model id (swe-lv-max): the family's id it does take (swe-lv-medium), then the
// level as Devin's thought_level setting. Seen on devin 3000.15: model=swe-2-flash-max is "Invalid params", while
// model=swe-2-flash-medium + thought_level=max is accepted.
{
  closeDevinChat(); reset();
  r = await turn(make({ model: `${DEVIN_PREFIX}swe-lv-max`, sessionKey: 'lv' }), 'Max please', new AbortController().signal);
  const sets = log().filter((l) => l.setConfig).map((l) => `${l.setConfig.configId}=${l.setConfig.value}`);
  assert.deepEqual(sets, ['model=swe-lv-medium', 'thought_level=max'], 'the accepted id, then the level');
  assert.ok(!r.events.some((e) => e.type === 'error'), 'and the turn runs');
  // An id the session takes as it is, with a level in its name: the level is still set (it decides the effort).
  closeDevinChat(); reset();
  await turn(make({ model: `${DEVIN_PREFIX}swe-lv-medium`, sessionKey: 'lv2' }), 'Medium please', new AbortController().signal);
  assert.deepEqual(log().filter((l) => l.setConfig).map((l) => `${l.setConfig.configId}=${l.setConfig.value}`), ['model=swe-lv-medium', 'thought_level=medium']);
  // A level that isn't offered at all (low): the nearest one up the session offers.
  closeDevinChat(); reset();
  await turn(make({ model: `${DEVIN_PREFIX}swe-lv-low`, sessionKey: 'lv3' }), 'Low please', new AbortController().signal);
  assert.deepEqual(log().filter((l) => l.setConfig).map((l) => `${l.setConfig.configId}=${l.setConfig.value}`), ['model=swe-lv-medium', 'thought_level=medium']);
}

// Devin's models in gg-core's registry: provider 'devin', ids "devin/<id>", images on, its own context window.
const infos = devinModelInfos([{ id: 'swe-2-1-medium', name: 'SWE-2.1 Medium', contextWindow: 262000, free: true }, { id: 'claude-opus-5-5-high', name: 'Opus' }]);
registerRuntimeModels(infos);
assert.equal(getModel('devin/swe-2-1-medium').provider, 'devin');
assert.deepEqual(getModelsForProvider('devin').map((m) => m.id), ['devin/swe-2-1-medium', 'devin/claude-opus-5-5-high']);
assert.equal(getContextWindow('devin/swe-2-1-medium', { provider: 'devin' }), 262000);
assert.equal(getModel('devin/swe-2-1-medium').supportsImages, true);
assert.equal(infos[1].contextWindow, 200000, 'unknown window: a safe default');
assert.equal(devinModelOf('devin/swe-2-1-medium'), 'swe-2-1-medium');
assert.equal(devinModelOf('swe-2-1-medium'), 'swe-2-1-medium', 'a subagent spec without the prefix works too');

// sidekick.mjs runs at import, so it is read as text: provider 'devin' builds the Devin chat agent, its sign-in comes
// from its own check, and the onboarding card can pick it.
const side = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
// Side calls (the fold's summary, the memory pass, the skill pass) on Devin: one turn of a short-lived Devin session,
// closed after, through brain.mjs's oneShot exactly as sidekick calls it (sideRoute adds the CLI to run).
{
  registerRuntimeModels(devinModelInfos([{ id: 'swe-chat', name: 'Chat' }]));
  reset();
  const out = await oneShot({ provider: 'devin', model: `${DEVIN_PREFIX}swe-chat`, system: 'You summarise.', text: 'The turns\nfinal line', cwd: tmp, devin, chatThinking: 'low' });
  assert.deepEqual(out, { text: 'Echo: final line', model: `${DEVIN_PREFIX}swe-chat` });
  const sl = log();
  assert.equal(sl.filter((l) => l.argv).length, 1);
  assert.deepEqual(sl.find((l) => l.tools).tools, [], 'no tools for a side call');
  assert.ok(sl.find((l) => l.prompt).blocks[0].text.startsWith(`${DEVIN_TOOL_NOTE}\n\nYou summarise.\n\nThe turns`));
  await new Promise((res) => setTimeout(res, 500));
  assert.throws(() => process.kill(sl.find((l) => l.argv).pid, 0), 'its Devin ended with the call');
}
assert.match(side, /if \(seen && !agent\?\.ownsContext\) lastInput = /, 'the compaction meter skips an agent that keeps its own context');
assert.match(side, /config\.provider === DEVIN_PROVIDER \? \{ devin: resolveDevin\(\) \} : \{\}/, 'side calls on Devin get the CLI');
const brainSrc = fs.readFileSync(new URL('../brain.mjs', import.meta.url), 'utf8');
assert.match(brainSrc, /provider === DEVIN_PROVIDER \? new DevinAgent\(/);
assert.match(side, /agentRoute = config\.provider === DEVIN_PROVIDER \? 'devin'/);
assert.match(side, /new DevinChatAgent\(\{ \.\.\.common, model, cwd: WORKDIR, devin: resolveDevin\(\), sessionKey: session\?\.id \?\? null \}\)/);
// It runs the model's variant for the chat slot's Effort level (automatic: the model's own, max when Devin marks it Free;
// Off: the lowest), and so does a subagent, for its slot. Side calls run the chat's own (devinChatModel).
assert.match(side, /devinVariant\(devinModels\(devinState\), config\.model, devinLevelFor\(slot, config\.model\)\)/);
assert.match(side, /const model = devinChatModel\(routed\?\.slot \?\? 'default'\);/);
assert.match(side, /devinModel: \(m, slot\) => devinVariant\(devinModels\(devinState\), m, devinLevelFor\(slot, m\)\)/, 'an agent on Devin (picked or fallen back to) runs at its slot\'s effort (agents.mjs cliRoute)');
assert.match(side, /return setting === 'off' \? null : resolveEffort\(setting, levels, devinAuto\(devinModels\(devinState\), model\)\);/);
assert.match(side, /if \(provider === DEVIN_PROVIDER\) return devinLevels\(devinModels\(devinState\), model\);/, 'its levels come from the list Devin gives');
assert.match(side, /if \(p !== DEVIN_PROVIDER\) jobs\.push\(auth\.hasProviderAuth/, 'gg-core\'s sign-ins don\'t overwrite Devin\'s');
assert.match(side, /signedIn\.set\(DEVIN_PROVIDER, !!devinState\.ok\)/);
assert.match(side, /registerRuntimeModels\(devinModelInfos\(devinModels\(st\)\)\)/);
assert.match(side, /m\.type === 'ob_devin'/);
const onboarding = fs.readFileSync(new URL('../../../onboarding/onboarding.js', import.meta.url), 'utf8');
assert.match(onboarding, /devinCard\(d\)/);
assert.match(onboarding, /send\(\{ type: 'ob_devin' \}\)/);

// 3 Dec: the kept link served a rebuilt agent's tool calls under the signal of the agent that first made the link, so
// once that agent's request was cut off, every later tool call started already cancelled (logged "aborted"; connection
// calls refused in 0-2 ms). A rebuilt agent's tools run under its own, live, request.
{
  closeDevinChat();
  const seen = [];
  const sigTools = [{ name: 'probe', description: 'Probe', parameters: z.object({}), execute: async (_args, ctx) => { seen.push(!!ctx?.signal?.aborted); return 'probed'; } }];
  const asIs = async (msgs) => msgs; // no live block after the request, so its last line is the call
  const first = make({ tools: sigTools, transformContext: asIs, sessionKey: 'sig' });
  const c1 = new AbortController();
  await turn(first, 'Hello', c1.signal);
  c1.abort(); // that request is cut off (a new message came)
  // Settings changed: the agent is rebuilt with the same conversation (sidekick's makeAgent passes the session's
  // messages), so the link is kept. With an empty history a fresh link would be made and the bug would not show.
  const rebuilt = make({ tools: sigTools, transformContext: asIs, sessionKey: 'sig', priorMessages: first.getMessages().filter((m) => m.role !== 'system') });
  const c2 = new AbortController();
  const r2 = await turn(rebuilt, 'call probe {}', c2.signal);
  assert.deepEqual(seen, [false], 'the tool ran under the live request, not the cut-off one');
  assert.ok(!r2.events.some((e) => e.type === 'error'));
}

closeDevinChat();
await new Promise((r) => setTimeout(r, 300));
fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5 });
console.log('devin chat tests: passed');
