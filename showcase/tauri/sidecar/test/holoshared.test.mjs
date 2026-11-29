// The hologram plan code shared by the sidecar and the overlay (showcase/holo/shared), ported from jarvis-live with
// its own tests: plans are checked before anything is built, and a shader is wrapped exactly as jarvis-live wraps it,
// so a look the user rated comes back byte for byte. Run: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import golden from './fixtures/holo-shaderpart-golden.json' with { type: 'json' };
import { loopBudget, shaderKey, shaderSources, uniformNumbers } from '../../../holo/shared/shaderpart.mjs';
import { checkPlan } from '../../../holo/shared/plan.mjs';
import { parseExpr } from '../../../holo/shared/expr.mjs';
import { SURFACES } from '../../../holo/shared/science.mjs';

test('rated looks: the same wrapping as jarvis-live, byte for byte', () => {
  assert.deepEqual(shaderSources({ fragment: golden.fragment }), golden.out);
  assert.equal(shaderKey(golden.fragment), golden.key);
  assert.equal(loopBudget(golden.fragment), golden.budget);
});

test('Jarvis draws what fits a card: tours, graphs and pictures are not its holograms', () => {
  for (const kind of ['experience', 'graph', 'picture']) assert.throws(() => checkPlan({ kind, title: 'x', views: [], nodes: [{ id: 'a' }], url: 'asset:x' }), /not in Jarvis's holograms/, kind);
  assert.equal(checkPlan({ kind: 'scene', title: 'x', parts: [{ id: 'a', type: 'shader', fragment: 'void main(){ gl_FragColor = vec4(1.0); }' }] }).kind, 'scene');
  assert.throws(() => checkPlan({ kind: 'surface', expr: 'process.exit()' }), /cannot be read/);
});

test('asset files come from Jarvis\'s own asset folder', () => {
  const sha = 'a'.repeat(64);
  assert.equal(checkPlan({ kind: 'model', title: 'Horse', models: [{ name: 'horse', url: `asset:${sha}.glb` }] }).models[0].url, `asset:${sha}.glb`);
  assert.equal(checkPlan({ kind: 'model', title: 'Bench', models: [{ name: 'bench', url: `asset:${sha}/bench_2k.gltf` }] }).models[0].url, `asset:${sha}/bench_2k.gltf`);
  for (const url of ['/api/holo-asset/0123456789abcdef0123.glb', 'https://example.com/x.glb', `asset:${sha}/../../x.glb`, 'C:\\x.glb']) {
    assert.throws(() => checkPlan({ kind: 'model', title: 'x', models: [{ name: 'x', url }] }), /not known/, url);
  }
});

// ---- jarvis-live src/holograms/shaderPart.test.ts
test('shader part: the plan\'s GLSL becomes two programs with what it is given already declared', () => {
  const s = shaderSources({ fragment: 'uniform float uTime;\nvarying vec2 vUv;\nuniform vec3 tint;\nvoid main() { gl_FragColor = vec4(tint * (0.5 + 0.5 * sin(uTime + vUv.x * 6.0)), 1.0); }', uniforms: { tint: '#ff8000', glow: 2, at: [0.5, 0.25] } });
  assert.deepEqual(s.uniforms, { tint: [1, 0.502, 0], glow: 2, at: [0.5, 0.25] });
  assert.match(s.fragmentShader, /^uniform float uTime; uniform float uReveal; uniform vec3 uCamLocal; uniform vec2 uSize;/);
  assert.match(s.fragmentShader, /uniform vec3 tint;\nuniform float glow;\nuniform vec2 at;/);
  assert.equal(s.fragmentShader.match(/uniform float uTime;/g).length, 1, 'what the header declares is not declared twice');
  assert.equal(s.fragmentShader.match(/uniform vec3 tint;/g).length, 1);
  assert.equal(s.fragmentShader.match(/varying vec2 vUv;/g).length, 1);
  assert.match(s.fragmentShader, /#define main userMain[^]*#undef main\nvoid main\(\) \{ userMain\(\); gl_FragColor\.rgb \*= uGain; gl_FragColor\.a \*= uReveal; \}/);
  assert.match(s.fragmentShader, /uniform float uGain;/);
  assert.match(s.vertexShader, /vUv = uv; vPosition = position;[^]*gl_Position = projectionMatrix \* viewMatrix \* w;/);
});

test('shader part: Shadertoy code runs as it is; what cannot be a shader is refused in words', () => {
  const toy = shaderSources({ fragment: '#version 300 es\nvoid mainImage(out vec4 fragColor, in vec2 fragCoord) { vec2 uv = fragCoord / iResolution.xy; fragColor = vec4(uv, 0.5 + 0.5 * sin(iTime), 1.0); }' });
  assert.match(toy.fragmentShader, /#define iTime uTime\n#define iResolution vec3\(uSize, 1\.0\)/);
  assert.match(toy.fragmentShader, /void main\(\) \{ vec4 c = vec4\(0\.0\); mainImage\(c, vUv \* uSize\); gl_FragColor = vec4\(c\.rgb \* uGain, c\.a \* uReveal\); \}/);
  assert.doesNotMatch(toy.fragmentShader, /#version/);
  assert.throws(() => shaderSources({ fragment: 'float f() { return 1.0; }' }), /needs "void main\(\)" that sets gl_FragColor, or Shadertoy's/);
  assert.throws(() => shaderSources({ fragment: 'void main(){}', vertex: 'void main(){}' }), /vertex shader needs "void main\(\)" that sets gl_Position/);
  assert.throws(() => uniformNumbers('uTime', 1), /cannot be a uniform's name/);
  assert.throws(() => uniformNumbers('bad name', 1), /cannot be a uniform's name/);
  assert.throws(() => uniformNumbers('x', 'red'), /must be a number, 2 to 4 numbers, or a colour/);
  assert.throws(() => uniformNumbers('x', [1, 2, 3, 4, 5]), /2 to 4 numbers/);
  const own = shaderSources({ fragment: 'void main(){ gl_FragColor = vec4(1.0); }', vertex: 'varying vec2 vUv;\nvoid main(){ vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }' });
  assert.equal(own.vertexShader.match(/varying vec2 vUv;/g).length, 1);
});

const scene = (part) => checkPlan({ kind: 'scene', title: 't', parts: [{ id: 'p', ...part }] }).parts[0];

test('shader part: a plan may carry one, bounded; nothing in a plan can run in the page', () => {
  const p = scene({ type: 'shader', shape: 'sphere', size: [2, 2, 2], billboard: true, blending: 'add', fragment: 'void main(){ gl_FragColor = vec4(1.0); }', uniforms: { heat: 0.7, c: '#102030' } });
  assert.equal(p.type, 'shader'); assert.equal(p.shape, 'sphere'); assert.equal(p.billboard, true); assert.equal(p.blending, 'add');
  assert.deepEqual(p.uniforms, { heat: 0.7, c: '#102030' });
  assert.equal(scene({ type: 'shader', fragment: 'void main(){ gl_FragColor = vec4(1.0); }' }).shape, 'plane');
  assert.throws(() => scene({ type: 'shader' }), /shader needs "fragment": GLSL/);
  assert.throws(() => scene({ type: 'shader', fragment: 'x'.repeat(20000) }), /shader needs "fragment": GLSL/);
  assert.throws(() => scene({ type: 'shader', fragment: 'float f(){return 1.0;}' }), /needs "void main\(\)"/);
  assert.throws(() => scene({ type: 'shader', shape: 'teapot', fragment: 'void main(){}' }), /shape must be one of plane, box, sphere, disk, cylinder/);
  assert.throws(() => scene({ type: 'shader', fragment: 'void main(){}', uniforms: { uTime: 1 } }), /cannot be a uniform's name/);
  assert.throws(() => scene({ type: 'shader', fragment: 'void main(){}', uniforms: Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`u${i}`, 1])) }), /at most 24 uniforms/);
  assert.throws(() => scene({ type: 'custom', three: 'alert(1)' }), /Unknown part: custom/);
});

test('shader part: only loops that are known to end, and not so many turns that one pixel runs away', () => {
  assert.equal(loopBudget('void main(){ for (int i = 0; i < 96; i++) { } gl_FragColor = vec4(1.0); }'), 96);
  assert.equal(loopBudget('#define STEPS 64\nconst int OCT = 5;\nfloat f(){ float a = 0.0; for (int i = 0; i < OCT; i++) a += 1.0; return a; }\nvoid main(){ for (float s = 0.0; s <= 63.0; s++) { } for (int k = STEPS; k > 0; k--) { } }'), 5 * 64 * 64);
  assert.equal(loopBudget('// while (true) is only a comment here\nvoid main(){ /* do not */ gl_FragColor = vec4(1.0); }'), 1);
  assert.throws(() => loopBudget('void main(){ while (true) { } }'), /may not use "while" or "do"/);
  assert.throws(() => loopBudget('void main(){ for (;;) { } }'), /bound must be a number the shader states/);
  assert.throws(() => loopBudget('uniform int n;\nvoid main(){ for (int i = 0; i < n; i++) { } }'), /This one is not: "for \(int i = 0; i < n; i\+\+\)"/);
  assert.throws(() => loopBudget('void main(){ for (int i = 0; i < 4000; i++) { } }'), /at most 512 turns; this one takes 4000/);
  assert.throws(() => loopBudget('void main(){ for (int a = 0; a < 400; a++) for (int b = 0; b < 400; b++) for (int c = 0; c < 400; c++) { } }'), /could take 64,000,000 turns for a single pixel/);
  assert.throws(() => shaderSources({ fragment: 'void main(){ while (true) { } }' }), /known to end/);
  assert.throws(() => scene({ type: 'shader', fragment: 'void main(){ for (int i = 0; i < 4000; i++) { } gl_FragColor = vec4(1.0); }' }), /at most 512 turns/);
  assert.equal(shaderKey('abc'), shaderKey('abc')); assert.notEqual(shaderKey('abc'), shaderKey('abd'));
});

// ---- jarvis-live src/vie/holograms.test.ts
test('formulas: precedence, powers, hidden products, and nothing that could run', () => {
  const f = (s, v = {}) => parseExpr(s, ['x', 'y', 't'])({ x: 2, y: 3, t: 0, ...v });
  assert.equal(f('2 + 3*4'), 14); assert.equal(f('-x^2'), -4); assert.equal(f('2^3^2'), 512); assert.equal(f('2x + 3(y-1)'), 10);
  assert.ok(Math.abs(f('sin(x)cos(y)') - Math.sin(2) * Math.cos(3)) < 1e-12);
  assert.equal(f('max(x, y)'), 3); assert.ok(Math.abs(f('e^x') - Math.E ** 2) < 1e-9); assert.equal(f('x² + y²'), 13);
  for (const bad of ['constructor', 'x.constructor', 'alert(1)', 'x;y', 'x = 1', '__proto__', 'this', '(x', 'x +', '', 'tostring(1)', '"a"']) assert.throws(() => f(bad), /cannot be read/, bad);
});

test('the Möbius strip really has one side: once around, the edges have changed places', () => {
  const at = SURFACES.mobius.at;
  for (const v of [-0.45, 0.2, 0.45]) { const a = at(0, v, 0), b = at(Math.PI * 2, -v, 0); a.forEach((x, i) => assert.ok(Math.abs(x - b[i]) < 1e-9)); }
  for (const [n, s] of Object.entries(SURFACES)) for (let i = 0; i < 40; i++) assert.ok(s.at(s.u[0] + Math.random() * (s.u[1] - s.u[0]), s.v[0] + Math.random() * (s.v[1] - s.v[0]), 1).every((x) => Number.isFinite(x) && Math.abs(x) < 4), n);
});

test('a plan is checked before anything is built', () => {
  const ok = (m) => checkPlan({ title: 'x', ...m });
  assert.equal(ok({ kind: 'surface', shape: 'mobius' }).kind, 'surface');
  assert.equal(ok({ kind: 'solid', solid: 'tesseract' }).kind, 'solid');
  assert.equal(ok({ kind: 'formula', text: 'E = mc^2' }).kind, 'formula');
  const sc = ok({ kind: 'scene', parts: [{ id: 's', type: 'shader', fragment: 'void main(){ gl_FragColor = vec4(1.0); }' }, { id: 'a', type: 'arrow', path: [[0, 0, 0], [1, 0, 0]], label: 'photon ring' }] });
  assert.equal(sc.parts.length, 2);
  assert.throws(() => checkPlan({ kind: 'scene', title: 'x', parts: [] }), /needs at least one part/);
  for (const bad of [{ kind: 'atom', z: 1.5, a: 3 }, { kind: 'video' }, { kind: 'surface', shape: 'nothing' }, { kind: 'surface', expr: 'alert(1)' }]) assert.throws(() => ok(bad), undefined, JSON.stringify(bad));
});

// The user's ruling after the first renders (29 Nov): real things come from real models, Blender builds and shaders;
// code-drawn kinds stay only for pure math. Every stand-in is refused in words that say where real things come from.
test('stand-ins for real things are refused; math stays', () => {
  for (const kind of ['atom', 'molecule', 'heart', 'solar', 'physics', 'protein', 'globe']) {
    assert.throws(() => checkPlan({ kind, title: 'x', z: 26, a: 56, atoms: [['O', 0, 0, 0]], bonds: [] }), /drawn from code is a stand-in: show a real model \(find_hologram\), build it in Blender, or write a shader/, kind);
  }
  for (const type of ['sphere', 'box', 'cylinder', 'cone', 'torus', 'tube', 'blob', 'lathe', 'extrude', 'mesh', 'flow', 'points']) {
    assert.throws(() => checkPlan({ kind: 'scene', title: 'x', parts: [{ id: 'p', type, path: [[0, 0, 0], [1, 1, 1]], balls: [[0, 0, 0, 1]] }] }), /stand-ins: show a real model/, type);
  }
});
