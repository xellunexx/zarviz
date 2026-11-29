// What a hologram frame measures (blank, blown out, too dark, too slow: never taste), the automatic exposure, the
// render profiles a look is rated under, and Jarvis's old model cards as scenes for the new renderer. Run: npm test
import assert from 'node:assert/strict';
import { frameVerdict, measureFrame, nextExposure } from '../../../holo/shared/checks.mjs';
import { DEFAULT_PROFILE, PROFILES } from '../../../holo/shared/profiles.mjs';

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

// Models stand on a studio backdrop (the user's own S63 viewer: #22272d): only that backdrop is blank there.
const STUDIO = [34, 39, 45];
assert.deepEqual(frameVerdict(measureFrame(px(10, 10, () => [...STUDIO, 255]), { background: STUDIO }), 16).problems, ['blank']);
assert.ok(measureFrame(px(10, 10, () => [...STUDIO, 255])).coverage > 0.9, 'on the space backdrop the studio grey would count as drawn');
assert.equal(measureFrame(px(10, 10, (i) => (i < 30 ? [200, 200, 205, 255] : [...STUDIO, 255])), { background: STUDIO }).coverage, 0.3);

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

console.log('holochecks ok');
