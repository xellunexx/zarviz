// Ported from jarvis-live src/holograms/science.ts (working tree, 29 Nov 2026), types stripped.
export const elementsFrom = (rows) => rows.map((r, i) => { const [symbol, name, a] = r.split(' '); return { z: i + 1, symbol, name, a: Number(a) }; });
const ORDER = ['1s', '2s', '2p', '3s', '3p', '4s', '3d', '4p', '5s', '4d', '5p', '6s', '4f', '5d', '6p', '7s', '5f', '6d', '7p'];
const L = { s: 0, p: 1, d: 2, f: 3 };
// Ground states that leave the filling order (NIST): what moves to where.
const MOVED = {
    24: [['4s', '3d', 1]], 29: [['4s', '3d', 1]], 41: [['5s', '4d', 1]], 42: [['5s', '4d', 1]], 44: [['5s', '4d', 1]], 45: [['5s', '4d', 1]], 46: [['5s', '4d', 2]], 47: [['5s', '4d', 1]],
    57: [['4f', '5d', 1]], 58: [['4f', '5d', 1]], 64: [['4f', '5d', 1]], 78: [['6s', '5d', 1]], 79: [['6s', '5d', 1]],
    89: [['5f', '6d', 1]], 90: [['5f', '6d', 2]], 91: [['5f', '6d', 1]], 92: [['5f', '6d', 1]], 93: [['5f', '6d', 1]], 96: [['5f', '6d', 1]], 103: [['6d', '7p', 1]],
};
export function configuration(z) {
    const count = new Map();
    let left = z;
    for (const name of ORDER) {
        const cap = 4 * L[name[1]] + 2;
        const n = Math.min(cap, left);
        if (n)
            count.set(name, n);
        left -= n;
    }
    for (const [from, to, k] of MOVED[z] ?? []) {
        count.set(from, (count.get(from) ?? 0) - k);
        count.set(to, (count.get(to) ?? 0) + k);
    }
    return [...count].filter(([, e]) => e > 0).map(([name, electrons]) => ({ n: Number(name[0]), l: L[name[1]], name, electrons })).sort((a, b) => a.n - b.n || a.l - b.l);
}
const SUP = '⁰¹²³⁴⁵⁶⁷⁸⁹';
export const configurationText = (z) => configuration(z).map((s) => s.name + [...String(s.electrons)].map((d) => SUP[Number(d)]).join('')).join(' ');
const { sin, cos, PI } = Math;
const TAU = PI * 2;
export const SURFACES = {
    mobius: { title: 'Möbius strip', note: 'One side, one edge, one half-twist', formula: 'x = (1 + v/2 cos u/2) cos u', u: [0, TAU], v: [-0.45, 0.45], at: (u, v) => { const r = 1 + v * cos(u / 2); return [r * cos(u), v * sin(u / 2), r * sin(u)]; } },
    klein: { title: 'Klein bottle', note: 'No inside and no outside; in three dimensions it must pass through itself', formula: 'figure-8 immersion', u: [0, TAU], v: [0, TAU], at: (u, v) => { const r = 1 + 0.42 * (cos(u / 2) * sin(v) - sin(u / 2) * sin(2 * v)); return [r * cos(u), 0.42 * (sin(u / 2) * sin(v) + cos(u / 2) * sin(2 * v)), r * sin(u)]; } },
    torus: { title: 'Torus', note: 'A circle carried around a circle', formula: '(√(x²+z²) − 1)² + y² = 0.35²', u: [0, TAU], v: [0, TAU], at: (u, v) => [(1 + 0.35 * cos(v)) * cos(u), 0.35 * sin(v), (1 + 0.35 * cos(v)) * sin(u)] },
    sphere: { title: 'Sphere', note: 'Every point one radius away', formula: 'x² + y² + z² = r²', u: [0, TAU], v: [0, PI], at: (u, v) => [cos(u) * sin(v), cos(v), sin(u) * sin(v)] },
    trefoil: { title: 'Trefoil knot', note: 'The simplest knot that cannot be undone', formula: 'x = sin t + 2 sin 2t', u: [0, TAU], v: [0, TAU], at: (u, v) => tube((t) => [(sin(t) + 2 * sin(2 * t)) / 3, -sin(3 * t) / 3, (cos(t) - 2 * cos(2 * t)) / 3], u, v, 0.13) },
    helix: { title: 'Helix', note: 'Turning and rising at constant rates', formula: '(cos t, t, sin t)', u: [0, TAU * 4], v: [0, TAU], at: (u, v) => tube((t) => [0.6 * cos(t), t / (TAU * 2) - 1, 0.6 * sin(t)], u, v, 0.07) },
    saddle: { title: 'Saddle', note: 'Curved up one way and down the other', formula: 'z = x² − y²', u: [-1, 1], v: [-1, 1], at: (u, v) => [u, (u * u - v * v) * 0.7, v] },
    catenoid: { title: 'Catenoid', note: 'A soap film between two rings; it bends into the helicoid and back', formula: 'catenoid ⇄ helicoid', u: [-PI, PI], v: [-1.2, 1.2], at: (u, v, t) => { const k = (1 - cos(t * 0.5)) * PI / 4; return [(cos(k) * sin(u) * Math.sinh(v) + sin(k) * cos(u) * Math.cosh(v)) * 0.6, (u * cos(k) + v * sin(k)) * 0.4, (-cos(k) * cos(u) * Math.sinh(v) + sin(k) * sin(u) * Math.cosh(v)) * 0.6]; } },
    boy: { title: "Boy's surface", note: 'The projective plane in three dimensions', formula: 'Apéry parametrisation', u: [0, PI], v: [0, PI], at: (u, v) => { const s2 = Math.SQRT2; const d = 2 - s2 * sin(3 * u) * sin(2 * v); return [(s2 * cos(v) ** 2 * cos(2 * u) + cos(u) * sin(2 * v)) / d * 0.8, 3 * cos(v) ** 2 / d * 0.5 - 0.75, (s2 * cos(v) ** 2 * sin(2 * u) - sin(u) * sin(2 * v)) / d * 0.8]; } },
    shell: { title: 'Seashell', note: 'Growth by a constant factor per turn', formula: 'r grows as e^(0.12u)', u: [0, TAU * 3.2], v: [0, TAU], at: (u, v) => { const g = Math.exp(0.12 * u) / 11; return [g * (1 + 0.72 * cos(v)) * cos(u), g * (0.9 * sin(v)) - g * 1.5 + 0.8, g * (1 + 0.72 * cos(v)) * sin(u)]; } },
    hyperboloid: { title: 'Hyperboloid', note: 'Curved, yet made of straight lines', formula: 'x² + z² − y² = 1', u: [0, TAU], v: [-1, 1], at: (u, v) => [0.5 * Math.cosh(v) * cos(u), 0.8 * Math.sinh(v), 0.5 * Math.cosh(v) * sin(u)] },
    cone: { title: 'Cone', note: 'Straight lines from one point to a circle', formula: 'x² + z² = (1 − y)²/4', u: [0, TAU], v: [0, 1], at: (u, v) => [0.8 * v * cos(u), 1 - 2 * v, 0.8 * v * sin(u)] },
    cylinder: { title: 'Cylinder', note: 'A circle carried along a line', formula: 'x² + z² = r²', u: [0, TAU], v: [-1, 1], at: (u, v) => [0.6 * cos(u), v, 0.6 * sin(u)] },
};
/** A round tube around a curve. */
function tube(c, u, v, r) {
    const p = c(u);
    const q = c(u + 1e-3);
    const t = norm([q[0] - p[0], q[1] - p[1], q[2] - p[2]]);
    const side = norm(cross(t, Math.abs(t[1]) < 0.9 ? [0, 1, 0] : [1, 0, 0]));
    const up = cross(side, t);
    return [0, 1, 2].map((i) => p[i] + r * (cos(v) * side[i] + sin(v) * up[i]));
}
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const l = Math.hypot(...a) || 1; return [a[0] / l, a[1] / l, a[2] / l]; };
export const SOLIDS = ['tetrahedron', 'cube', 'octahedron', 'dodecahedron', 'icosahedron', 'tesseract'];
/** Angular part |Y|² of the real orbitals, up to its maximum 1. */
export function angular(l, m, x, y, z) {
    if (l === 0)
        return 1;
    if (l === 1)
        return [z, x, y][m] ** 2;
    if (l === 2)
        return [((3 * z * z - 1) / 2) ** 2, (x * z * 2) ** 2, (y * z * 2) ** 2, (x * y * 2) ** 2, (x * x - y * y) ** 2][m];
    return [((5 * z * z - 3) * z / 2) ** 2, (x * (5 * z * z - 1) / 2) ** 2, (y * (5 * z * z - 1) / 2) ** 2, (z * (x * x - y * y) * 2.6) ** 2, (x * y * z * 5.2) ** 2, (x * (x * x - 3 * y * y)) ** 2, (y * (3 * x * x - y * y)) ** 2][m];
}
