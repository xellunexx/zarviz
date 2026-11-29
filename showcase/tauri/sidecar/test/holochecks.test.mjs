// What a hologram frame measures (blank, blown out, too dark, too slow: never taste), the automatic exposure, the
// render profiles a look is rated under, and Jarvis's old model cards as scenes for the new renderer. Run: npm test
import assert from 'node:assert/strict';
import { frameVerdict, measureFrame, nextExposure } from '../../../holo/shared/checks.mjs';
import { DEFAULT_PROFILE, PROFILES } from '../../../holo/shared/profiles.mjs';
import { partsToScene } from '../../../holo/shared/parts.mjs';
import { checkPlan } from '../../../holo/shared/plan.mjs';

const px = (w, h, f) => { const d = new Uint8ClampedArray(w * h * 4); for (let i = 0; i < w * h; i++) d.set(f(i), i * 4); return { data: d, width: w, height: h }; };
const BG = [5, 8, 12, 255];

// Only the stage's background: nothing was drawn.
assert.deepEqual(frameVerdict(measureFrame(px(10, 10, () => BG)), 16).problems, ['blank']);
// All white: no detail left.
assert.ok(frameVerdict(measureFrame(px(10, 10, () => [255, 255, 255, 255])), 16).problems.includes('blown out'));
// Drawn, but so dark it can't be seen ("did u draw ton618 in black so i cannot see it?").
assert.ok(frameVerdict(measureFrame(px(10, 10, (i) => (i < 50 ? [20, 20, 20, 255] : BG))), 16).problems.includes('too dark'));
// Half the card lit in a mid tone: fine.
assert.deepEqual(frameVerdict(measureFrame(px(10, 10, (i) => (i < 50 ? [180, 120, 60, 255] : BG))), 16), { ok: true, problems: [] });
// Fine to look at, but too slow to turn.
assert.ok(frameVerdict(measureFrame(px(10, 10, () => [180, 120, 60, 255])), 50).problems.includes('too slow'));
const m = measureFrame(px(10, 10, (i) => (i < 25 ? [180, 120, 60, 255] : BG)));
assert.equal(m.coverage, 0.25);
assert.ok(m.mean > 0.45 && m.mean < 0.55, `mean ${m.mean}`); // Rec. 709 luminance of (180, 120, 60) is about 128 of 255
assert.equal(m.clipped, 0);

// Exposure follows the measured light, a step at a time.
assert.ok(nextExposure(1, 0.5) < 1 && nextExposure(1, 0.05) > 1);
assert.ok(Math.abs(nextExposure(1, 0.18) - 1) < 1e-9, 'already right: unchanged');
assert.equal(nextExposure(3.9, 0.0001), 4, 'never past the brightest');
assert.equal(nextExposure(0.21, 100), 0.2, 'never past the darkest');

// A profile is frozen: a look rated under it always renders the same way.
assert.equal(DEFAULT_PROFILE, 'real-v1');
assert.ok(Object.isFrozen(PROFILES) && Object.isFrozen(PROFILES['jarvis-live-stage']) && Object.isFrozen(PROFILES['real-v1'].bloom));
assert.deepEqual(PROFILES['jarvis-live-stage'], { tone: 'aces', exposure: 1.05, bloom: { strength: 0.9, radius: 0.55, threshold: 0.62 }, environment: null, shadows: false, material: 'ghost', apartTilts: [0.6, 0, 1.35], apartGains: [0.55, 1, 0.42] });
assert.equal(PROFILES['real-v1'].exposure, 'auto');
assert.equal(PROFILES['real-v1'].material, 'authored');

// An old model card becomes a scene: degrees to radians, Jarvis's tones to colours, every motion kept.
const s = partsToScene([
  { shape: 'box', at: [0, 0, 0], size: [1, 1, 1], rot: [90, 0, 0], tone: 'amber', motion: { do: 'spin', secs: 4 } },
  { shape: 'cylinder', at: [0, 0.2, 0], size: [0.3, 0.4, 0.3], tone: 'white', label: 'piston', motion: { do: 'slide', to: [0, 0.8, 0], secs: 2 } },
  { shape: 'sphere', at: [1, 0, 0], size: [0.2, 0.2, 0.2], motion: { do: 'orbit', axis: 'z', around: [0, 0, 0] } },
  { shape: 'torus', at: [0, 0, 0], size: [2, 2, 2], motion: { do: 'pulse' } },
], 'gear');
assert.equal(s.kind, 'scene'); assert.equal(s.title, 'gear');
assert.deepEqual(s.parts.map((p) => p.type), ['box', 'cylinder', 'sphere', 'torus']);
assert.ok(Math.abs(s.parts[0].rotate[0] - Math.PI / 2) < 1e-9);
assert.equal(s.parts[0].color, '#ffcf5c');
assert.deepEqual(s.parts[0].motion, { kind: 'spin', axis: 'y', speed: (2 * Math.PI) / 4 });
assert.deepEqual(s.parts[1].motion, { kind: 'slide', to: [0, 0.8, 0], speed: 1 / 2 });
assert.equal(s.parts[1].label, 'piston');
assert.deepEqual(s.parts[2].motion, { kind: 'orbit', axis: 'z', center: [0, 0, 0], speed: (2 * Math.PI) / 6 });
assert.deepEqual(s.parts[3].motion, { kind: 'pulse', speed: 1 / 1.6, amount: 0.14 });
assert.equal(s.parts[2].color, '#78ffe2', 'no tone: the accent');
// The checked plan keeps what the renderer needs.
const c = checkPlan(s);
assert.deepEqual(c.parts[1].motion.to, [0, 0.8, 0]);
assert.equal(c.parts[1].motion.kind, 'slide');
assert.equal(c.parts[2].motion.axis, 'z');
assert.throws(() => checkPlan({ kind: 'scene', title: 'x', parts: [{ id: 'a', type: 'box', motion: { kind: 'slide' } }] }), /slide needs "to"/);
assert.throws(() => checkPlan({ kind: 'scene', title: 'x', parts: [{ id: 'a', type: 'box', motion: { kind: 'spin', axis: 'w' } }] }), /axis is "x", "y" or "z"/);

console.log('holochecks ok');
