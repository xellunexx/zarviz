// Side calls: which model folds and learns, the retry, the transcript they read, and what's kept of their reply.
import assert from 'node:assert/strict';
import { foldInput, foldPrompt, memoryInput, memoryPrompt, oneShot, parseBrain, sideThinking, summaryModelFor, transcript } from '../brain.mjs';

// The summary model is gg-core's cheaper pick, unless the current model is cheaper still.
assert.equal(summaryModelFor('anthropic', 'claude-opus-5-5'), 'claude-sonnet-5-5', 'Opus folds on Sonnet');
assert.equal(summaryModelFor('anthropic', 'claude-haiku-5-5'), 'claude-haiku-5-5', 'Haiku is already cheaper than Sonnet');

// Side calls think at the model's lowest level, never above the chat's. Regression: Gemini lists only "high",
// so folds and memory passes ran at high while the chat ran at low.
assert.equal(sideThinking('gemini', 'gemini-3.8-flash', 'low'), 'low', 'capped at the chat level');
assert.equal(sideThinking('anthropic', 'claude-sonnet-5-5', 'high'), 'low', 'the lowest level when the chat thinks harder');
assert.equal(sideThinking('anthropic', 'claude-sonnet-5-5', null), undefined, 'thinking off in the chat: off here too');
assert.equal(sideThinking('huggingface', 'deepseek-ai/DeepSeek-V4.1-Flash', 'low'), undefined, 'a model that cannot think gets none');

// Summary model first; if that fails, once more on the current model.
{
  const tried = [];
  const run = async (o) => { tried.push(o.model); if (o.model === 'claude-sonnet-5-5') throw new Error('not on this plan'); return '{"facts":[]}'; };
  const r = await oneShot({ provider: 'anthropic', model: 'claude-opus-5-5', system: 's', text: 't', run });
  assert.deepEqual(tried, ['claude-sonnet-5-5', 'claude-opus-5-5']);
  assert.equal(r.model, 'claude-opus-5-5');
  await assert.rejects(oneShot({ provider: 'anthropic', model: 'claude-haiku-5-5', system: 's', text: 't', run: async () => { throw new Error('down'); } }), /down/, 'no second try on the same model');
}

// The reply: JSON (fenced or not), facts redacted and checked, replaces only for ids that exist.
{
  const reply = '```json\n{"summary": "Ken asked to tidy the Downloads folder and it was done.", "facts": [' +
    '{"text": "Ken edits videos in Final Cut Pro"}, {"text": "Ken now lives in Lisbon", "replaces": "f111111"}, {"text": "Ken likes tea", "replaces": "f999999"},' +
    '{"text": "Ken\'s API key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789"}, {"text": "Ken\'s password is hunter2"}, {"text": "Card 4111 1111 1111 1111"}, {"text": "x"}, "Ken has a dog called Rex"]}\n```';
  const out = parseBrain(reply, { knownIds: ['f111111'], wantSummary: true });
  assert.match(out.summary, /Downloads/);
  assert.deepEqual(out.facts, [
    { text: 'Ken edits videos in Final Cut Pro' },
    { text: 'Ken now lives in Lisbon', replaces: 'f111111' },
    { text: 'Ken likes tea' }, // an id that doesn't exist replaces nothing
    { text: 'Ken has a dog called Rex' },
  ], 'secrets, card numbers and scraps are dropped');
  assert.deepEqual(parseBrain('Sure! {"facts": []}').facts, [], 'nothing new');
  assert.throws(() => parseBrain('no json here'), /no JSON/);
  assert.throws(() => parseBrain('{"facts": []}', { wantSummary: true }), /no summary/, 'a fold needs its summary');
  assert.ok(!/sk-ant/.test(parseBrain('{"summary": "They pasted sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789 by mistake and were told to rotate it."}', { wantSummary: true }).summary), 'the summary is redacted too');
}

// What the side calls read: words and tool names, results cut short, notes stripped.
{
  const msgs = [
    { role: 'user', content: '[note] hidden\n\nKen said: I make videos' },
    { role: 'assistant', content: [{ type: 'text', text: 'Nice.' }, { type: 'tool_call', id: 'a', name: 'read_file', args: { path: '/x' } }] },
    { role: 'tool', content: [{ type: 'tool_result', toolCallId: 'a', content: 'r'.repeat(1000) }] },
    { role: 'user', content: [{ type: 'text', text: 'what is this' }, { type: 'image', mediaType: 'image/png', data: 'AAAA' }] },
  ];
  const t = transcript(msgs, 'Ken', (x) => x.replace(/^\[note\][\s\S]*?said: /, ''));
  assert.match(t, /^Ken: I make videos\nAssistant: Nice\. \[used read_file \{"path":"\/x"\}\]\n\[tool result\] r{300}…\nKen: what is this \[image\]$/);
  assert.ok(!t.includes('AAAA'), 'no image data');
  const facts = [{ id: 'f1', text: 'Ken makes videos' }];
  assert.match(foldInput({ facts, summary: 'Earlier.', turns: t, name: 'Ken' }), /- f1: Ken makes videos[\s\S]*Earlier summary:\nEarlier\.[\s\S]*Turns to fold/);
  assert.match(memoryInput({ facts: [], turns: t }), /\(none yet\)/);
  for (const p of [foldPrompt('Ken'), memoryPrompt('Ken')]) assert.match(p, /JSON[\s\S]*Never secrets[\s\S]*replaces/, 'both prompts carry the fact rules');
}
console.log('brain tests: passed');

// The skill pass: when it may run, what stops it, and what's kept of its reply.
{
  const { parseSkill, shouldLearn, skillInput, skillPrompt, soundsWrong } = await import('../brain.mjs');
  assert.ok(shouldLearn({ okTools: 5 }), 'five tools that worked');
  assert.ok(!shouldLearn({ okTools: 4 }), 'too short to be a how-to');
  assert.ok(!shouldLearn({ okTools: 9, errors: 1 }), 'a tool failed');
  assert.ok(!shouldLearn({ okTools: 9, aborted: true }), 'stopped');
  assert.ok(!shouldLearn({ okTools: 9, system: true }), 'a reminder or news turn');
  assert.ok(!shouldLearn({ okTools: 9, saved: true }), 'saved by hand already');
  assert.ok(!shouldLearn({ okTools: 9, on: false }), 'switched off');
  for (const t of ['no, that\'s wrong', 'Nope', 'that is not what I asked', 'it didn\'t work', 'undo that', 'you got the wrong file, wrong one']) assert.ok(soundsWrong(t), t);
  for (const t of ['thanks!', 'now do the same for March', 'nothing else', 'not bad at all, cheers']) assert.ok(!soundsWrong(t), t);
  assert.equal(parseSkill('{"skill": null}'), null);
  assert.deepEqual(parseSkill('```json\n{"skill": {"name": "Export Figma frames", "description": "When they want Figma frames as PNGs.", "steps": "1. Select the frames.\\n2. Export at 2x."}}\n```'),
    { name: 'Export Figma frames', description: 'When they want Figma frames as PNGs.', steps: '1. Select the frames.\n2. Export at 2x.' });
  assert.equal(parseSkill('{"skill": {"name": "Pay", "description": "When paying the bill online.", "steps": "1. Enter card 4111 1111 1111 1111 and pay."}}'), null, 'no card numbers');
  assert.equal(parseSkill('{"skill": {"name": "x", "description": "y", "steps": "z"}}'), null, 'scraps');
  assert.throws(() => parseSkill('nothing'), /no JSON/);
  assert.match(skillPrompt('Ken'), /Never passwords[^]*skip asking Ken[^]*When in doubt, null/);
  assert.match(skillInput({ index: '- tidy: When tidying', used: [{ slug: 'tidy', steps: '1. Sort.' }], turns: 'Ken: tidy' }), /- tidy: When tidying[^]*followed in this request[^]*tidy:\n1\. Sort\.[^]*Ken: tidy/);
  console.log('skill pass tests: passed');
}

// What the memory pass reads (#memory): a conversation never has to end. A mark says the last message a pass read;
// the next pass starts after it, even once older turns were folded into a summary.
{
  const { cleanFact, memoryChunks, messageMark, unreadFrom } = await import('../brain.mjs');
  assert.equal(cleanFact('  Ken   edits videos\nin Final Cut Pro '), 'Ken edits videos in Final Cut Pro', 'one line');
  for (const bad of ['x', 'Ken\'s password is hunter2', 'Card 4111 1111 1111 1111', 'Ken\'s key is sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789', 'a'.repeat(241), null]) assert.equal(cleanFact(bad), null, String(bad).slice(0, 30));

  const isSum = (m) => m.role === 'user' && String(m.content).startsWith('[summary]');
  const u = (t) => ({ role: 'user', content: t }), a = (t) => ({ role: 'assistant', content: [{ type: 'text', text: t }] });
  const msgs = [u('hi'), a('hello'), u('my dog is Rex'), a('nice'), u('ok'), a('sure')];
  assert.equal(unreadFrom(msgs, undefined, isSum), 0, 'no mark: everything is unread');
  const mark = { hash: messageMark(msgs[3]), count: 4 };
  assert.equal(unreadFrom(msgs, mark, isSum), 4, 'after the marked message');
  assert.equal(unreadFrom([...msgs, u('ok'), a('sure')], { hash: messageMark(msgs[5]), count: 6 }, isSum), 6, 'a later message that looks the same is not taken for the mark');
  const folded = [u('[summary] Ken said hi and that his dog is Rex.'), u('ok'), a('sure'), u('new'), a('reply')];
  assert.equal(unreadFrom(folded, mark, isSum), 1, 'marked message folded away: start after the summary (the fold read it)');
  assert.equal(unreadFrom(folded, { hash: messageMark(msgs[5]), count: 6 }, isSum), 3, 'marked message moved down by a fold: found where it went');
  assert.equal(unreadFrom([u('x'), a('y')], { hash: 'gone', count: 2 }, isSum), 0, 'no mark and no summary: read it all again');

  const long = Array.from({ length: 30 }, (_, i) => (i % 2 ? a('y'.repeat(900)) : u(`turn ${i} ${'x'.repeat(900)}`)));
  const runs = memoryChunks(long, { max: 5000, name: 'Ken' });
  assert.deepEqual(runs[0], { start: 0, end: 5 }, 'whole messages, under the limit');
  assert.equal(runs.at(-1).end, 30, 'every message is in a run');
  assert.ok(runs.every((r, i) => !i || r.start === runs[i - 1].end), 'runs follow each other with no gap');
  assert.deepEqual(memoryChunks([u('z'.repeat(9000)), u('small')], { max: 5000 }), [{ start: 0, end: 1 }, { start: 1, end: 2 }], 'a message longer than the limit is a run of its own');
  assert.deepEqual(memoryChunks([]), [], 'nothing unread, nothing to send');
  console.log('memory pass reading tests: passed');
}

// Devin side calls run on the chat's own Devin model (#side-devin). Regression: with effort levels the chat's model is
// a family ("devin/swe-2-1") that Devin can't run by itself; side calls passed it as it was, and gg-core's cheaper
// "summary" pick was another bare family, so every fold, memory pass and recipe failed ("can't use the model swe-2-1").
{
  assert.equal(summaryModelFor('devin', 'devin/swe-2-1-max'), 'devin/swe-2-1-max', 'no summary pick on Devin: its cost tiers are its quota, and the chat model is the one known to run');
  const src = (await import('node:fs')).readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  assert.match(src, /const devinChatModel = \(slot = 'default'\) => `\$\{DEVIN_PREFIX\}\$\{devinVariant\(devinModels\(devinState\), config\.model, devinLevelFor\(slot, config\.model\)\)\}`;/, 'one helper says which Devin model the chat runs');
  assert.match(src, /model: config\.provider === DEVIN_PROVIDER \? devinChatModel\(\) : config\.model,/, 'side calls use it');
  assert.match(src, /const model = devinChatModel\(routed\?\.slot \?\? 'default'\);/, 'and so does the chat, so the two never drift apart');
  console.log('devin side call model tests: passed');
}
