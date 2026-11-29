// Jarvis's model cards (draw's `model` mark: boxes, spheres, cylinders, cones and tori, each with a tone and a motion)
// as a hologram scene plan, so the old cards render through the new renderer too.

/** Jarvis's card tones (ink.js TONES). */
export const TONE_HEX = { accent: '#78ffe2', teal: '#78ffe2', amber: '#ffcf5c', coral: '#ff8a7a', lilac: '#b9a4ff', sky: '#7cc8ff', lime: '#b6f36b', red: '#ff6b6b', white: '#e8fffa' };
/** One full cycle of each motion when the card gave no secs (ink3d.js CYCLE). */
const CYCLE = { spin: 4, orbit: 6, slide: 2, pulse: 1.6 };
const RAD = Math.PI / 180;

function motionOf(mo) {
  if (!mo) return undefined;
  const secs = Math.max(0.3, Math.min(60, mo.secs ?? CYCLE[mo.do] ?? 4));
  if (mo.do === 'spin') return { kind: 'spin', axis: mo.axis ?? 'y', speed: (2 * Math.PI) / secs };
  if (mo.do === 'orbit') return { kind: 'orbit', axis: mo.axis ?? 'y', center: mo.around ?? [0, 0, 0], speed: (2 * Math.PI) / secs };
  if (mo.do === 'slide') return { kind: 'slide', to: mo.to, speed: 1 / secs };
  if (mo.do === 'pulse') return { kind: 'pulse', speed: 1 / secs, amount: 0.14 };
  return undefined;
}

/** parts: [{shape, at, size, rot (degrees), tone, label, motion: {do, axis, around, to, secs}}] → a scene plan. */
export function partsToScene(parts, title = 'model') {
  return {
    kind: 'scene', title: String(title || 'model').slice(0, 80), accuracy: 'illustrative',
    parts: (parts ?? []).map((q, i) => {
      const p = { id: `p${i + 1}`, type: q.shape, at: q.at ?? [0, 0, 0], size: q.size ?? [0.5, 0.5, 0.5], color: TONE_HEX[q.tone] ?? TONE_HEX.accent };
      if (q.rot) p.rotate = q.rot.map((d) => d * RAD);
      if (q.label) p.label = q.label;
      const motion = motionOf(q.motion);
      if (motion) p.motion = motion;
      return p;
    }),
  };
}
