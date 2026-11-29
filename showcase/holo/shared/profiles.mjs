// How a look is rendered. A look's key holds its profile id, so a look the user rated renders the same way forever:
// these values never change once something was rated under them. A retune is a new id (real-v2), never an edit.
const freeze = (o) => { for (const v of Object.values(o)) if (v && typeof v === 'object') freeze(v); return Object.freeze(o); };

export const PROFILES = freeze({
  // Jarvis's own: materials as authored, image-based light, soft shadows, a gentle glow, exposure that follows the
  // measured light.
  // A model stands on the studio grey and fill light of the user's own S63 viewer; math and shaders stay in space.
  'real-v1': { tone: 'aces', exposure: 'auto', bloom: { strength: 0.12, radius: 0.25, threshold: 2.2 }, environment: 'room', shadows: true, material: 'authored', light: { key: 1.4, env: 0.65, fill: 0.72 }, backdrop: { studio: [34, 39, 45], space: [5, 8, 12] } },
  // What the user rated in jarvis-live: its map's fixed exposure and glow (createNeuralMap.ts:249-266), the ghost
  // material for parts that aren't shaders, and a single volume shader laid out "apart" as three views
  // (build.ts:412-414).
  'jarvis-live-stage': { tone: 'aces', exposure: 1.05, bloom: { strength: 0.9, radius: 0.55, threshold: 0.62 }, environment: null, shadows: false, material: 'ghost', apartTilts: [0.6, 0, 1.35], apartGains: [0.55, 1, 0.42] },
});
export const DEFAULT_PROFILE = 'real-v1';
