// The main model belongs to the user (mainmodel.mjs): a pick that can't run right now gets a stand-in, stays saved, and
// comes back by itself. Regression: on 29 Nov Jarvis moved from OpenAI to Devin on its own and saved it. Run: npm test
import assert from 'node:assert/strict';
import { pickMain, savedMain } from '../mainmodel.mjs';

const openai = { provider: 'openai', model: 'gpt-6-luna-fast' }, devin = { provider: 'devin', model: 'devin/swe-2-1' }, claude = { provider: 'anthropic', model: 'claude-opus-5-5' };
const can = (...ok) => (p, m) => ok.some((x) => x.provider === p && x.model === m);
const first = (x) => () => x;

// The pick runs: nothing changes.
assert.deepEqual(pickMain({ current: openai, canUse: can(openai, devin), firstRunnable: first(devin) }), { use: openai, chosen: null, why: null });
// The pick can't run right now: Devin stands in, OpenAI is kept as the pick (the old code saved Devin over it).
const standIn = pickMain({ current: openai, canUse: can(devin), firstRunnable: first(devin) });
assert.deepEqual(standIn, { use: devin, chosen: openai, why: 'stand-in' });
// Still can't: the stand-in keeps running, the pick is still kept, nothing new to say.
assert.deepEqual(pickMain({ current: devin, chosen: openai, canUse: can(devin), firstRunnable: first(devin) }), { use: devin, chosen: openai, why: null });
// The stand-in itself stops working too: another stands in, still for OpenAI.
assert.deepEqual(pickMain({ current: devin, chosen: openai, canUse: can(claude), firstRunnable: first(claude) }), { use: claude, chosen: openai, why: 'stand-in' });
// OpenAI can run again: it comes back by itself.
assert.deepEqual(pickMain({ current: devin, chosen: openai, canUse: can(openai, devin), firstRunnable: first(devin) }), { use: openai, chosen: null, why: 'back' });
// Nothing picked yet (a first launch): the first that runs, with no pick to keep.
assert.deepEqual(pickMain({ current: null, canUse: can(devin), firstRunnable: first(devin) }), { use: devin, chosen: null, why: 'auto' });
// Nothing can run at all: null, and the caller keeps the pick.
assert.equal(pickMain({ current: openai, canUse: can(), firstRunnable: first(null) }), null);

// What settings.json keeps: the pick while a stand-in runs; else the default while a heavy job is routed; else the one running.
const config = { provider: 'devin', model: 'devin/swe-2-1', look: 'jarvis' };
assert.deepEqual(savedMain({ config, chosen: openai }), { provider: 'openai', model: 'gpt-6-luna-fast', look: 'jarvis' });
assert.deepEqual(savedMain({ config, routed: { spec: 'x' }, defaultPick: claude }), { provider: 'anthropic', model: 'claude-opus-5-5', look: 'jarvis' });
assert.deepEqual(savedMain({ config, chosen: openai, routed: { spec: 'x' }, defaultPick: claude }).provider, 'openai', 'the pick wins over a routed default');
assert.equal(savedMain({ config }), config);

console.log('main model tests passed');
