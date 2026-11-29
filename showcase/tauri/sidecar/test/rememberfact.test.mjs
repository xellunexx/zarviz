// remember_fact: "remember this" is saved in that same turn, on every model (Devin included, through the tool bridge),
// instead of waiting for a background pass that only ran when a conversation ended. Regression: on 29 Nov a whole day
// was one conversation, so nothing asked to be remembered was kept. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-remember-test-'));
process.env.JARVIS_DATA_DIR = TMP;
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const HERE = path.dirname(fileURLToPath(import.meta.url));

const { createTools } = await import('../tools.mjs');
const { flushWrites, listFacts } = await import('../store.mjs');
const { SCREEN_TOOLS } = await import('../agents.mjs');
const { LITE_TOOLS } = await import('../lite.mjs');

const told = [];
const noop = async () => {};
const { tools } = createTools({ allowActions: () => false, ui: () => {}, ask: async () => false, openUrl: noop, onCommitments: noop, onFacts: (f) => told.push(...f), showList: noop, fmtWhen: String, commitmentsText: () => '', userName: 'Ken' });
const remember = tools.find((t) => t.name === 'remember_fact'), forget = tools.find((t) => t.name === 'forget_fact');
assert.ok(remember, 'the chat has remember_fact');
assert.match(remember.description, /when they ask you to remember something/, 'it says when to use it');
assert.match(remember.description, /Not for reminders or to-dos \(remember_commitment\), how to do something \(save_skill\)/, 'and what goes elsewhere');

const a = await remember.execute({ text: '  Ken\'s sister is called   Mila ' });
assert.match(a, /^Saved f[0-9a-z]+: Ken's sister is called Mila$/, 'saved in one line, with its id');
assert.deepEqual(listFacts().map((f) => f.text), ["Ken's sister is called Mila"], 'kept in memory');
assert.deepEqual(told.map((f) => f.text), ["Ken's sister is called Mila"], 'Sidekick is told (the menu, and the memory servers)');

const id = listFacts()[0].id;
const b = await remember.execute({ text: 'Ken\'s sister is called Mila and lives in Varna', replaces: id });
assert.match(b, new RegExp(`in place of ${id}`), 'replaces a fact it changes');
assert.deepEqual(listFacts().map((f) => f.text), ["Ken's sister is called Mila and lives in Varna"]);

await remember.execute({ text: 'Ken\'s sister is called Mila and lives in Varna.' });
assert.equal(listFacts().length, 1, 'a near-duplicate updates the one there instead of piling up');

await assert.rejects(remember.execute({ text: 'Ken\'s password is hunter2' }), /never a password, key, code, card or account number/, 'secrets are never kept');
await assert.rejects(remember.execute({ text: 'ok' }), /3 to 240 characters/);
assert.equal(listFacts().length, 1, 'nothing kept from a refused one');
assert.match(await forget.execute({ id: listFacts()[0].id }), /^Forgot: /);

// It's the chat's own (not a background agent's), and in Lite mode too.
assert.ok(SCREEN_TOOLS.includes('remember_fact') && LITE_TOOLS.has('remember_fact'));

// The prompt tells the model to save it in that turn: it used to say "you don't save them yourself".
const src = fs.readFileSync(path.join(HERE, '..', 'sidekick.mjs'), 'utf8');
assert.doesNotMatch(src, /you don't save them yourself/, 'the old rule is gone');
assert.match(src, /save it with remember_fact in that same turn, one call per fact \(it isn't saved until you do\)/);
// The memory pass no longer waits for a conversation to end (there is no such moment): quiet minutes, many unread, launch.
assert.match(src, /memorySoon\(\); \/\/ what they said this time is read for facts once they go quiet/, 'after every request');
assert.match(src, /resumed\.then\(\(\) => setTimeout\(\(\) => memorySoon\(\), 60_000\)/, 'at launch, for what an earlier run left unread');
assert.match(src, /s\.memoryMark = \{ hash: messageMark\(msgs\[from \+ end - 1\]\), count: from \+ end \}/, 'the mark moves after each part read');

await flushWrites();
console.log('remember_fact tests passed');
