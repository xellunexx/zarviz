// The hologram plan code shared by the sidecar and the overlay (showcase/holo/shared), ported from jarvis-live with
// its own tests: plans are checked before anything is built, and a shader is wrapped exactly as jarvis-live wraps it,
// so a look the user rated comes back byte for byte. Run: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import golden from './fixtures/holo-shaderpart-golden.json' with { type: 'json' };
import { loopBudget, shaderKey, shaderSources, uniformNumbers } from '../../../holo/shared/shaderpart.mjs';
import { checkPlan } from '../../../holo/shared/plan.mjs';
import { blobMesh } from '../../../holo/shared/shape.mjs';
import { parseExpr } from '../../../holo/shared/expr.mjs';
import { angular, configuration, configurationText, elementsFrom, SURFACES } from '../../../holo/shared/science.mjs';

test('rated looks: the same wrapping as jarvis-live, byte for byte', () => {
  assert.deepEqual(shaderSources({ fragment: golden.fragment }), golden.out);
  assert.equal(shaderKey(golden.fragment), golden.key);
  assert.equal(loopBudget(golden.fragment), golden.budget);
});

test('Jarvis draws what fits a card: tours, graphs and pictures are not its holograms', () => {
  for (const kind of ['experience', 'graph', 'picture']) assert.throws(() => checkPlan({ kind, title: 'x', views: [], nodes: [{ id: 'a' }], url: 'asset:x' }), /not in Jarvis's holograms/, kind);
  assert.equal(checkPlan({ kind: 'scene', title: 'x', parts: [{ id: 'a', type: 'sphere' }] }).kind, 'scene');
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

// ---- jarvis-live src/holograms/shape.test.ts
const edgeCounts = (m) => {
  const edges = new Map();
  for (let i = 0; i < m.indices.length; i += 3) for (let e = 0; e < 3; e++) {
    const a = m.indices[i + e], b = m.indices[i + (e + 1) % 3];
    const key = a < b ? `${a}-${b}` : `${b}-${a}`;
    edges.set(key, (edges.get(key) ?? 0) + 1);
  }
  return [...edges.values()];
};
const closed = (m) => edgeCounts(m).every((n) => n === 2);
const watertight = (m) => edgeCounts(m).every((n) => n % 2 === 0);
function pieces(m) {
  const parent = Array.from({ length: m.positions.length / 3 }, (_, i) => i);
  const find = (i) => (parent[i] === i ? i : (parent[i] = find(parent[i])));
  for (let i = 0; i < m.indices.length; i += 3) { parent[find(m.indices[i])] = find(m.indices[i + 1]); parent[find(m.indices[i + 1])] = find(m.indices[i + 2]); }
  return new Set(parent.map((_, i) => find(i))).size;
}

test('blob: one ball is a closed sphere of its size, facing outward', () => {
  const m = blobMesh({ balls: [[0, 0, 0, 1]] });
  assert.ok(m.indices.length > 600, 'enough triangles to look round');
  assert.ok(closed(m), 'the skin has no holes');
  for (let i = 0; i < m.positions.length; i += 3) {
    const [x, y, z] = [m.positions[i], m.positions[i + 1], m.positions[i + 2]];
    const r = Math.hypot(x, y, z);
    assert.ok(r > 0.93 && r < 1.07, `a point at ${r.toFixed(3)} from the middle`);
    assert.ok(x * m.normals[i] + y * m.normals[i + 1] + z * m.normals[i + 2] > 0.9 * r, 'the normal points out');
  }
  const first = [0, 1, 2].map((k) => [m.positions[m.indices[k] * 3], m.positions[m.indices[k] * 3 + 1], m.positions[m.indices[k] * 3 + 2]]);
  const u = first[1].map((v, i) => v - first[0][i]), w = first[2].map((v, i) => v - first[0][i]);
  const face = [u[1] * w[2] - u[2] * w[1], u[2] * w[0] - u[0] * w[2], u[0] * w[1] - u[1] * w[0]];
  assert.ok(face[0] * first[0][0] + face[1] * first[0][1] + face[2] * first[0][2] > 0, 'triangles wind outward');
  assert.ok(Math.abs(m.volume - (4 / 3) * Math.PI) < 0.45, `volume ${m.volume.toFixed(2)}`);
  assert.ok(m.min.every((v) => v < -0.9 && v > -1.2) && m.max.every((v) => v > 0.9 && v < 1.2));
});

test('blob: a bone joins what balls leave apart; a blend fattens the join; a mirror makes the twin', () => {
  assert.equal(pieces(blobMesh({ balls: [[-2, 0, 0, 0.6], [2, 0, 0, 0.6]], blend: 0 })), 2);
  const joined = blobMesh({ balls: [[-2, 0, 0, 0.6], [2, 0, 0, 0.6]], bones: [[-2, 0, 0, 0.25, 2, 0, 0, 0.1]], blend: 0.2 });
  assert.equal(pieces(joined), 1); assert.ok(closed(joined));
  const girth = (m, at) => { let r = 0; for (let i = 0; i < m.positions.length; i += 3) if (Math.abs(m.positions[i] - at) < 0.12) r = Math.max(r, Math.hypot(m.positions[i + 1], m.positions[i + 2])); return r; };
  assert.ok(girth(joined, -0.8) > girth(joined, 0.8) + 0.03, 'the bone is thicker where its radius is larger');
  const hard = blobMesh({ balls: [[-0.7, 0, 0, 0.6], [0.7, 0, 0, 0.6]], blend: 0 });
  const soft = blobMesh({ balls: [[-0.7, 0, 0, 0.6], [0.7, 0, 0, 0.6]], blend: 0.6 });
  assert.ok(soft.volume > hard.volume * 1.05, 'the blend adds flesh at the join');
  const twin = blobMesh({ balls: [[1.5, 0.2, 0, 0.5]], mirror: 'x' });
  assert.equal(pieces(twin), 2);
  assert.ok(Math.abs(twin.min[0] + twin.max[0]) < 0.08 && twin.max[0] > 1.9, 'the same thing on both sides of the plane');
  assert.equal(blobMesh({ balls: [[0, 0, 0, 1]], bones: [[0, 0, 0, 0.4, 0, 2, 0, 0.2]], mirror: 'x' }).volume, blobMesh({ balls: [[0, 0, 0, 1]], bones: [[0, 0, 0, 0.4, 0, 2, 0, 0.2]] }).volume);
});

test('blob: nothing to grow from is refused; a crowded body is still quick', () => {
  assert.throws(() => blobMesh({}), /balls or bones/);
  const bones = Array.from({ length: 60 }, (_, i) => [Math.cos(i) * 2, Math.sin(i * 1.3) * 2, Math.sin(i) * 2, 0.3, Math.cos(i + 1) * 2, Math.sin((i + 1) * 1.3) * 2, Math.sin(i + 1) * 2, 0.15]);
  const t0 = performance.now();
  const m = blobMesh({ bones, blend: 0.3 });
  const ms = performance.now() - t0;
  assert.ok(watertight(m), 'a tangle of sixty thin bones still has no hole'); assert.ok(ms < 4000, `took ${ms.toFixed(0)} ms`);
});

test('scene parts: a body, a profile spun, an outline given depth, raw triangles, a tapering tube, a twin', () => {
  const blob = scene({ type: 'blob', balls: [[0, 0, 0, 1]], bones: [[0, 0, 0, 0.5, 1, 1, 0, 0.2]], blend: 0.4, mirror: 'z' });
  assert.deepEqual(blob.balls, [[0, 0, 0, 1]]); assert.equal(blob.blend, 0.4); assert.equal(blob.mirror, 'z'); assert.equal(blob.solid, true);
  assert.deepEqual(scene({ type: 'lathe', profile: [[0, 0], [1, 0], [0.4, 2]] }).profile, [[0, 0], [1, 0], [0.4, 2]]);
  const ex = scene({ type: 'extrude', outline: [[0, 0], [2, 0], [2, 1], [0, 1]], depth: 0.8 });
  assert.equal(ex.depth, 0.8); assert.equal(ex.outline.length, 4);
  assert.equal(scene({ type: 'mesh', vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], faces: [[0, 1, 2]] }).faces.length, 1);
  assert.deepEqual(scene({ type: 'tube', path: [[0, 0, 0], [0, 1, 0], [0, 2, 0]], radii: [0.3, 0.2, 0.05] }).radii, [0.3, 0.2, 0.05]);
  assert.equal(scene({ type: 'sphere', mirror: 'x', at: [1, 0, 0] }).mirror, 'x');
  assert.equal(scene({ type: 'sphere' }).solid, undefined, 'the old shapes look as they did unless asked');
  assert.equal(scene({ type: 'box', solid: true }).solid, true);
});

test('scene parts: what cannot be built is refused in words an agent can act on', () => {
  assert.throws(() => scene({ type: 'blob' }), /blob needs balls .* or bones/);
  assert.throws(() => scene({ type: 'blob', balls: [[0, 0, 0]] }), /ball is \[x, y, z, radius\]/);
  assert.throws(() => scene({ type: 'blob', bones: [[0, 0, 0, 1, 1, 1, 1]] }), /bone is \[x1, y1, z1, r1, x2, y2, z2, r2\]/);
  assert.throws(() => scene({ type: 'lathe', profile: [[1, 0]] }), /lathe needs a profile of 2 to/);
  assert.throws(() => scene({ type: 'extrude', outline: [[0, 0], [1, 1]] }), /extrude needs an outline of 3 to/);
  assert.throws(() => scene({ type: 'mesh', vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0]], faces: [[0, 1, 3]] }), /face names a vertex that is not there/);
  assert.throws(() => scene({ type: 'tube', path: [[0, 0, 0], [0, 1, 0]], radii: [0.3] }), /radii: one for each point of the path/);
  assert.throws(() => scene({ type: 'sphere', mirror: 'w' }), /mirror is "x", "y" or "z"/);
});

// ---- jarvis-live src/vie/holograms.test.ts
const E = elementsFrom(JSON.parse(fs.readFileSync(new URL('../../../holo/shared/elements.json', import.meta.url), 'utf8')));

test('formulas: precedence, powers, hidden products, and nothing that could run', () => {
  const f = (s, v = {}) => parseExpr(s, ['x', 'y', 't'])({ x: 2, y: 3, t: 0, ...v });
  assert.equal(f('2 + 3*4'), 14); assert.equal(f('-x^2'), -4); assert.equal(f('2^3^2'), 512); assert.equal(f('2x + 3(y-1)'), 10);
  assert.ok(Math.abs(f('sin(x)cos(y)') - Math.sin(2) * Math.cos(3)) < 1e-12);
  assert.equal(f('max(x, y)'), 3); assert.ok(Math.abs(f('e^x') - Math.E ** 2) < 1e-9); assert.equal(f('x² + y²'), 13);
  for (const bad of ['constructor', 'x.constructor', 'alert(1)', 'x;y', 'x = 1', '__proto__', 'this', '(x', 'x +', '', 'tostring(1)', '"a"']) assert.throws(() => f(bad), /cannot be read/, bad);
});

test('elements: 118, right places, and iron-56 has 30 neutrons', () => {
  assert.equal(E.length, 118);
  const by = (s) => E.find((e) => e.symbol === s);
  assert.deepEqual([by('H').z, by('O').z, by('Fe').z, by('Au').z, by('U').z, by('Og').z], [1, 8, 26, 79, 92, 118]);
  assert.equal(by('Fe').a - by('Fe').z, 30);
  assert.equal(new Set(E.map((e) => e.symbol)).size, 118);
});

test('electrons: all counted, known exceptions kept', () => {
  for (const e of E) assert.equal(configuration(e.z).reduce((s, x) => s + x.electrons, 0), e.z, e.name);
  assert.equal(configurationText(26), '1s² 2s² 2p⁶ 3s² 3p⁶ 3d⁶ 4s²');
  assert.equal(configurationText(29), '1s² 2s² 2p⁶ 3s² 3p⁶ 3d¹⁰ 4s¹');
  assert.equal(configurationText(24), '1s² 2s² 2p⁶ 3s² 3p⁶ 3d⁵ 4s¹');
  assert.match(configurationText(46), /4d¹⁰$/);
});

test('orbitals never exceed one', () => {
  for (let l = 0; l < 4; l++) for (let m = 0; m <= 2 * l; m++) for (let i = 0; i < 500; i++) {
    const z = Math.random() * 2 - 1, a = Math.random() * 7, r = Math.sqrt(1 - z * z);
    const p = angular(l, m, r * Math.cos(a), r * Math.sin(a), z);
    assert.ok(p >= 0 && p <= 1.02, `${l} ${m} ${p}`);
  }
});

test('the Möbius strip really has one side: once around, the edges have changed places', () => {
  const at = SURFACES.mobius.at;
  for (const v of [-0.45, 0.2, 0.45]) { const a = at(0, v, 0), b = at(Math.PI * 2, -v, 0); a.forEach((x, i) => assert.ok(Math.abs(x - b[i]) < 1e-9)); }
  for (const [n, s] of Object.entries(SURFACES)) for (let i = 0; i < 40; i++) assert.ok(s.at(s.u[0] + Math.random() * (s.u[1] - s.u[0]), s.v[0] + Math.random() * (s.v[1] - s.v[0]), 1).every((x) => Number.isFinite(x) && Math.abs(x) < 4), n);
});

test('a plan is checked before anything is built', () => {
  const ok = (m) => checkPlan({ title: 'x', ...m });
  assert.equal(ok({ kind: 'surface', shape: 'mobius' }).kind, 'surface');
  assert.equal(ok({ kind: 'atom', z: 26, a: 56 }).kind, 'atom');
  const sc = ok({ kind: 'scene', accuracy: 'illustrative', parts: [{ id: 'a', type: 'sphere', at: [0, 0, 0], size: 1, color: '#ff0000' }, { id: 'f', type: 'flow', path: [[0, 0, 0], [1, 0, 0]], color: 'red' }] });
  assert.equal(sc.parts.length, 2);
  const deep = ok({ kind: 'scene', accuracy: 'illustrative', parts: Array.from({ length: 900 }, (_, i) => ({ id: `p${i}`, type: 'sphere', at: [0, 0, 0], size: 1 })) });
  assert.equal(deep.parts.length, 600, 'a deep scene is drawn, not refused');
  assert.throws(() => checkPlan({ kind: 'scene', title: 'x', parts: [] }), /needs at least one part/);
  assert.equal(ok({ kind: 'solar' }).kind, 'solar');
  for (const bad of [{ kind: 'atom', z: 1.5, a: 3 }, { kind: 'video' }, { kind: 'atom', z: 500 }, { kind: 'surface', shape: 'nothing' }, { kind: 'surface', expr: 'alert(1)' }]) assert.throws(() => ok(bad), undefined, JSON.stringify(bad));
});
