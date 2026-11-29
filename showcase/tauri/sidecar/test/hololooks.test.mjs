// The look library (holo/looks.mjs): jarvis-live's shader library made general. The user's score is the verdict on a
// look: 9 or 10 keeps it for its subject, 1 to 3 rejects it everywhere, a later score replaces an earlier one. A look
// is everything that draws it, its render profile included. "Another black hole" brings back the kept one; only the
// user's own words asking for a new version get a fresh build. Run: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ASKS_FRESH, REJECTED, RATED_WELL, createLooks, legacyKey, lookKey } from '../holo/looks.mjs';

const T = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-looks-'));
process.on('exit', () => fs.rmSync(T, { recursive: true, force: true }));
let n = 0;
const file = () => path.join(T, `looks-${++n}.json`);
const hole = (fragment = 'void main(){ gl_FragColor = vec4(1.0, 0.5, 0.1, 1.0); }', more = {}) => ({ kind: 'scene', title: 'Black hole', subtitle: 'light bent round a black hole', parts: [{ id: 'h', type: 'shader', shape: 'sphere', fragment }], ...more });
const look = (plan, profile = 'real-v1', style = 'real') => ({ kind: 'plan', plan, profile, style });

test('the user\'s score is the verdict on a look', () => {
  let t = 1;
  const f = file();
  const lib = createLooks({ file: f, now: () => ++t });
  assert.equal(RATED_WELL, 9); assert.equal(REJECTED, 3);
  const mine = look(hole());
  lib.shown(mine, { id: 'h1', subject: 'black hole', title: 'Black hole' });
  assert.deepEqual(lib.rated({ id: 'h1', score: 10 }).added, ['black hole']);
  assert.deepEqual(lib.verdictFor(mine), { ok: true, why: 'the user rated this look 10/10' });
  // Rated 1: rejected, and not shown again whoever sends it, under any name.
  const bad = look(hole('void main(){ gl_FragColor = vec4(0.0, 0.0, 0.0, 1.0); }'));
  lib.shown(bad, { id: 'h2', subject: 'TON 618', title: 'TON 618 — raymarched in real GLSL' });
  assert.deepEqual(lib.rated({ id: 'h2', score: 1 }), { added: [], dropped: [], rejected: ['TON 618 — raymarched in real GLSL'] });
  assert.equal(lib.verdictFor(look({ ...bad.plan, title: 'a new title' })).ok, false, 'the same look under another name');
  assert.match(lib.verdictFor(bad).why, /rated this look 1\/10 before/);
  // A look nobody rated: no verdict either way.
  assert.equal(lib.verdictFor(look(hole('void main(){ gl_FragColor = vec4(0.4); }'))), null);
  assert.equal(lib.verdictFor(look({ kind: 'scene', title: 'x', parts: [{ id: 'b', type: 'box' }] })), null);
  // 4 to 8 takes a kept look out without rejecting it; a later 9 brings back a rejected one.
  lib.shown(mine, { id: 'h3', subject: 'black hole', title: 'Black hole' });
  assert.deepEqual(lib.rated({ id: 'h3', score: 6 }), { added: [], dropped: ['black hole'], rejected: [] });
  assert.equal(lib.verdictFor(mine), null);
  lib.shown(bad, { id: 'h4', subject: 'TON 618', title: 'TON 618' });
  assert.deepEqual(lib.rated({ id: 'h4', score: 9 }).added, ['TON 618']);
  assert.equal(lib.verdictFor(bad).ok, true);
  // Survives a restart.
  assert.equal(createLooks({ file: f }).size(), 1);
});

test('a score finds its showing by id, once; any kind of look waits for one', () => {
  const lib = createLooks({ file: file() });
  const a = look(hole()), b = look(hole('void main(){ gl_FragColor = vec4(0.3); }'));
  lib.shown(a, { id: 'holo-a', subject: 'black hole', title: 'Black hole' });
  lib.shown(b, { id: 'holo-b', subject: 'black hole', title: 'Black hole' });
  assert.deepEqual(lib.rated({ id: 'holo-a', score: 10 }).added, ['black hole'], 'the older showing can still be scored');
  assert.deepEqual(lib.rated({ id: 'holo-a', score: 10 }).added, [], 'used once');
  assert.deepEqual(lib.rated({ id: 'holo-zzz', score: 10 }).added, [], 'another hologram\'s score');
  // A model file or a plain scene is a look too, not only shaders.
  const horse = { kind: 'glb', glb: { sha256: 'a'.repeat(64) }, profile: 'real-v1', style: 'real' };
  lib.shown(horse, { id: 'm1', subject: 'horse', title: 'Horse' });
  assert.deepEqual(lib.rated({ id: 'm1', score: 10 }).added, ['horse']);
  assert.equal(lib.find('a horse', { userWords: 'show me a horse' }).entry.look.glb.sha256, 'a'.repeat(64));
  // jarvis-live's matching: two words in common when two or more were asked, so a galloping horse is not the horse.
  assert.equal(lib.find('a galloping horse', { userWords: 'show me a galloping horse' }), null);
});

test('"another blackhole" finds the black hole the user rated; one word in common is not enough', () => {
  let t = 1;
  const lib = createLooks({ file: file(), now: () => ++t });
  lib.shown(look(hole()), { id: '1', subject: 'black hole', title: 'Black hole' });
  lib.rated({ id: '1', score: 10 });
  lib.shown(look(hole('void main(){ gl_FragColor = vec4(0.2); }', { title: 'Aurora', subtitle: 'curtains of light over the pole' })), { id: '2', subject: 'aurora borealis', title: 'Aurora' });
  lib.rated({ id: '2', score: 9 });
  for (const asked of ['another blackhole', 'now render me another blackhole.', 'a black hole', 'Can you boys finally generate me a black hole on the neural map please I need TON 618 the biggest one ever detected'])
    assert.equal(lib.find(asked, { userWords: asked })?.entry.name, 'black hole', asked);
  assert.equal(lib.find('a black hole', { userWords: 'a black hole' }).why, 'your kept look, rated 10/10');
  assert.equal(lib.find('a hole in the ground', { userWords: 'a hole in the ground' }), null);
  assert.equal(lib.find('aurora', { userWords: 'aurora' }).entry.name, 'aurora borealis');
  assert.equal(lib.find('', { userWords: '' }), null);
  // A variant with other uniforms is a look of its own.
  lib.shown(look({ ...hole(), parts: [{ ...hole().parts[0], uniforms: { uSpin: 0.9 } }] }), { id: '3', subject: 'black hole', title: 'Black hole' });
  lib.rated({ id: '3', score: 9 });
  assert.equal(lib.size(), 3);
  assert.deepEqual(lib.list('black hole').map((e) => e.rating), [10, 9]);
});

test('the render profile is part of the look; fresh builds only on the user\'s own words', () => {
  const f = file();
  const L = createLooks({ file: f });
  const bh = look({ kind: 'scene', title: 'Black hole', parts: [{ id: 'g', type: 'shader', fragment: 'void main(){}' }] }, 'jarvis-live-stage');
  L.shown(bh, { id: 'h1', subject: 'a black hole', title: 'Black hole' }); L.rated({ id: 'h1', score: 10 });
  assert.equal(L.find('another black hole', { userWords: 'show me another black hole' }).entry.rating, 10);
  for (const w of ['build me a new one from scratch', 'make it spin faster', 'redo it', 'a different version please', 'change the colours']) {
    assert.ok(ASKS_FRESH.test(w), w);
    assert.equal(L.find('black hole', { userWords: w }), null, w);
  }
  for (const w of ['show me another black hole', 'a black hole', 'what does a black hole look like']) assert.ok(!ASKS_FRESH.test(w), w);
  assert.notEqual(lookKey(bh), lookKey({ ...bh, profile: 'real-v1' }));
  assert.notEqual(lookKey(bh), lookKey({ ...bh, style: 'hologram' }));
  assert.equal(lookKey(bh), lookKey(look({ ...bh.plan, title: 'Renamed', subtitle: 'words only' }, 'jarvis-live-stage')), 'names don\'t draw');
  L.shown(bh, { id: 'h2', subject: 'black hole', title: 'Black hole' }); L.rated({ id: 'h2', score: 2 });
  assert.equal(L.verdictFor(bh).ok, false, 'a later score replaces');
  assert.equal(createLooks({ file: f }).rejectedCount(), 1, 'persisted');
  L.killed('k1', 'ten slow frames'); assert.ok(L.isKilled('k1')); assert.ok(createLooks({ file: f }).isKilled('k1'));
  assert.ok(!fs.readdirSync(T).some((x) => x.endsWith('.tmp')), 'written whole, through a temp file');
});

test('imported looks: added with their ratings; jarvis-live\'s rejected keys still reject', () => {
  const L = createLooks({ file: file() });
  const plan = hole('void main(){ gl_FragColor = vec4(0.9); }');
  L.add({ name: 'Cygnus X-1', look: look(plan, 'jarvis-live-stage'), rating: 10, at: 5 });
  assert.equal(L.find('cygnus x 1', { userWords: 'show me cygnus x-1' }).entry.rating, 10);
  // jarvis-live kept only the key of what it rejected (its lookOf of the shader parts, no profile).
  const old = hole('void main(){ gl_FragColor = vec4(0.1); }');
  L.addRejected({ key: legacyKey(old), title: 'The Sun', rating: 1, at: 6, legacy: true });
  assert.equal(L.verdictFor(look(old)).ok, false, 'rejected under any profile, as the user said "never again"');
  assert.equal(L.verdictFor(look(old, 'jarvis-live-stage')).ok, false);
  assert.equal(legacyKey({ kind: 'scene', title: 'x', parts: [{ id: 'b', type: 'box' }] }), null, 'only shader looks have a jarvis-live key');
});
