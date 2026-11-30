// Copy on an output box (showcase/jarvis/core.js: Jarvis.extractArtifact, Jarvis.copyText, Jarvis.copyArtifact):
// what is copied is the thing that was made (the code, the drafted text), never the chat around it; it is written by
// the sidecar, and the button says Copied only once the sidecar says it reached the clipboard. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const noop = () => {};
const window = {};
const timers = [];
vm.runInNewContext(fs.readFileSync(new URL('../../../jarvis/core.js', import.meta.url), 'utf8'), {
  window, Math, Map, performance, matchMedia: () => ({ matches: false, addEventListener: noop }), addEventListener: noop, document: { addEventListener: noop },
  setTimeout: (f, ms) => { timers.push({ f, ms }); return timers.length; }, clearTimeout: (id) => { if (timers[id - 1]) timers[id - 1].f = noop; },
});
const R = window.Jarvis;
const art = R.extractArtifact;

// ---- what counts as the artifact ----
assert.equal(art('Here you go:\n\n```js\nconst a = 1;\n```\n\nLet me know if you want changes.'), 'const a = 1;', 'a code block: the code, not the chat around it');
assert.equal(art('Two files.\n\n```sh\nnpm ci\n```\n\nthen\n\n```sh\nnpm test\n```'), 'npm ci\n\nnpm test', 'several blocks: all of them, in order');
assert.equal(art('Here is the draft:\n\n> Dear Sam,\n> Thanks for the note.\n\nWant it shorter?'), 'Dear Sam,\nThanks for the note.', 'a quoted draft: the draft');
assert.equal(art('Here is your prompt:\n\nYou are a careful reviewer. Check every claim.'), 'You are a careful reviewer. Check every claim.', 'a lead-in that ends with a colon is not part of what was made');
assert.equal(art('The capital of France is Paris.\n\nSources: example.org'), 'The capital of France is Paris.', 'the Sources line is not the answer');
// With no marked artifact, the whole reply is the thing: nothing is guessed away.
assert.equal(art('Yes, that works.\n\nThe reason: the cache is keyed by path.'), 'Yes, that works.\n\nThe reason: the cache is keyed by path.', 'plain prose is copied whole');
assert.equal(art('First point.\n\n- one\n- two'), 'First point.\n\n- one\n- two', 'a sentence before a list stays with it');
assert.equal(art(''), '');
assert.equal(art(null), '');

// ---- copying goes through the sidecar and waits for its answer ----
const sent = [];
R.send = (m) => sent.push(m);
const btn = { textContent: 'Copy', dataset: {} };
const results = [];
const text = R.copyArtifact('Sure:\n\n```\nhello\n```', btn, (ok) => results.push(ok));
assert.equal(text, 'hello');
assert.equal(sent.length, 1);
assert.equal(sent[0].type, 'copy_artifact');
assert.equal(sent[0].text, 'hello', 'the artifact is what is sent');
assert.ok(sent[0].id, 'each copy has an id, so its answer finds its button');
assert.equal(btn.textContent, 'Copy', 'not "Copied" yet: nothing has been confirmed');
assert.deepEqual(results, []);
R.copied({ id: sent[0].id, ok: true });
assert.equal(btn.textContent, 'Copied', 'the sidecar said it got there');
assert.equal(btn.dataset.copied, 'true');
assert.deepEqual(results, [true]);
R.copied({ id: sent[0].id, ok: true });
assert.deepEqual(results, [true], 'an answer counts once');

// A copy that failed says so.
const btn2 = { textContent: 'Copy', dataset: {} };
R.copyArtifact('plain text', btn2, (ok) => results.push(ok));
R.copied({ id: sent[1].id, ok: false });
assert.equal(btn2.textContent, 'Copy failed');
assert.equal(btn2.dataset.copied, undefined);
assert.deepEqual(results, [true, false]);

// No answer at all (the sidecar is gone): it fails after a wait, never a silent "Copied".
const btn3 = { textContent: 'Copy', dataset: {} };
R.copyArtifact('more text', btn3, (ok) => results.push(ok));
const wait = timers.filter((t) => t.ms >= 3000 && t.f !== noop).at(-1);
assert.ok(wait, 'a wait is armed for the answer');
wait.f();
assert.equal(btn3.textContent, 'Copy failed');
assert.deepEqual(results, [true, false, false]);

// Nothing to copy: nothing is sent.
const before = sent.length;
assert.equal(R.copyArtifact('   ', null, (ok) => results.push(ok)), '');
assert.equal(sent.length, before);
assert.equal(results.at(-1), false);

// The thought-process box copies its text as it is (it is a log, not a reply to pick an artifact out of).
R.copyText('• searching the web\nFirst idea:\n\nsecond idea', null);
assert.equal(sent.at(-1).text, '• searching the web\nFirst idea:\n\nsecond idea', 'raw text is sent whole');

console.log('copy artifact tests: passed');
