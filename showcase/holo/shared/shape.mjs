// Ported from jarvis-live src/holograms/shape.ts (working tree, 29 Nov 2026), types stripped.
const AXIS = { x: 0, y: 1, z: 2 };
/** Distance to the skin: negative inside. */
function field(spec) {
    const k = Math.max(0, spec.blend ?? 0.3);
    const flip = spec.mirror ? AXIS[spec.mirror] : null;
    const balls = [];
    const bones = [];
    // What lies on the mirror plane is its own twin: doubling it would only swell it by the blend.
    for (const b of spec.balls ?? []) {
        balls.push(b[0], b[1], b[2], b[3]);
        if (flip !== null && b[flip] !== 0) {
            const m = [b[0], b[1], b[2]];
            m[flip] = -m[flip];
            balls.push(m[0], m[1], m[2], b[3]);
        }
    }
    for (const b of spec.bones ?? []) {
        bones.push(b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]);
        if (flip !== null && (b[flip] !== 0 || b[4 + flip] !== 0)) {
            const m = [b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7]];
            m[flip] = -m[flip];
            m[4 + flip] = -m[4 + flip];
            bones.push(...m);
        }
    }
    const join = k > 0
        ? (a, b) => { const h = Math.max(k - Math.abs(a - b), 0) / k; return Math.min(a, b) - h * h * k * 0.25; }
        : Math.min;
    const at = (x, y, z) => {
        let d = Infinity;
        for (let i = 0; i < balls.length; i += 4) {
            const e = Math.hypot(x - balls[i], y - balls[i + 1], z - balls[i + 2]) - balls[i + 3];
            d = d === Infinity ? e : join(d, e);
        }
        for (let i = 0; i < bones.length; i += 8) {
            const ax = bones[i], ay = bones[i + 1], az = bones[i + 2], bx = bones[i + 4] - ax, by = bones[i + 5] - ay, bz = bones[i + 6] - az;
            const l2 = bx * bx + by * by + bz * bz;
            const h = l2 > 0 ? Math.min(1, Math.max(0, ((x - ax) * bx + (y - ay) * by + (z - az) * bz) / l2)) : 0;
            const e = Math.hypot(x - ax - bx * h, y - ay - by * h, z - az - bz * h) - (bones[i + 3] + (bones[i + 7] - bones[i + 3]) * h);
            d = d === Infinity ? e : join(d, e);
        }
        return d;
    };
    // The box that holds every part, with room for the blend to swell.
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    const grow = (x, y, z, r) => { const c = [x, y, z]; for (let a = 0; a < 3; a++) {
        min[a] = Math.min(min[a], c[a] - r);
        max[a] = Math.max(max[a], c[a] + r);
    } };
    for (let i = 0; i < balls.length; i += 4)
        grow(balls[i], balls[i + 1], balls[i + 2], balls[i + 3] + k * 0.3);
    for (let i = 0; i < bones.length; i += 8) {
        grow(bones[i], bones[i + 1], bones[i + 2], bones[i + 3] + k * 0.3);
        grow(bones[i + 4], bones[i + 5], bones[i + 6], bones[i + 7] + k * 0.3);
    }
    return { at, min, max, count: balls.length / 4 + bones.length / 8 };
}
/** The skin as triangles. `cells` is how finely the longest side is cut (more: smoother and slower). */
export function blobMesh(spec, cells = 56) {
    const f = field(spec);
    if (!f.count)
        throw new Error('A blob needs balls or bones.');
    const size = Math.max(f.max[0] - f.min[0], f.max[1] - f.min[1], f.max[2] - f.min[2], 1e-6);
    const h = size / Math.max(8, Math.min(96, Math.round(cells)));
    // Two cells of air on every side: the skin never touches the edge of the grid.
    const o = [f.min[0] - 2 * h, f.min[1] - 2 * h, f.min[2] - 2 * h];
    const nx = Math.ceil((f.max[0] - f.min[0]) / h) + 4, ny = Math.ceil((f.max[1] - f.min[1]) / h) + 4, nz = Math.ceil((f.max[2] - f.min[2]) / h) + 4;
    const sx = nx + 1, sy = ny + 1;
    const val = new Float32Array(sx * sy * (nz + 1));
    let inside = 0;
    for (let k = 0; k <= nz; k++)
        for (let j = 0; j <= ny; j++)
            for (let i = 0; i <= nx; i++) {
                const v = f.at(o[0] + i * h, o[1] + j * h, o[2] + k * h);
                val[i + sx * (j + sy * k)] = v;
                if (v < 0)
                    inside++;
            }
    // One vertex in every cell the skin crosses: the mean of where it cuts the cell's edges.
    const cell = new Int32Array(nx * ny * nz).fill(-1);
    const pos = [];
    const C = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]];
    const E = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
    const c = new Float32Array(8);
    for (let k = 0; k < nz; k++)
        for (let j = 0; j < ny; j++)
            for (let i = 0; i < nx; i++) {
                let neg = 0;
                for (let q = 0; q < 8; q++) {
                    c[q] = val[i + C[q][0] + sx * (j + C[q][1] + sy * (k + C[q][2]))];
                    if (c[q] < 0)
                        neg++;
                }
                if (neg === 0 || neg === 8)
                    continue;
                let x = 0, y = 0, z = 0, n = 0;
                for (const [a, b] of E) {
                    if ((c[a] < 0) === (c[b] < 0))
                        continue;
                    const t = c[a] / (c[a] - c[b]);
                    x += C[a][0] + (C[b][0] - C[a][0]) * t;
                    y += C[a][1] + (C[b][1] - C[a][1]) * t;
                    z += C[a][2] + (C[b][2] - C[a][2]) * t;
                    n++;
                }
                cell[i + nx * (j + ny * k)] = pos.length / 3;
                pos.push(o[0] + (i + x / n) * h, o[1] + (j + y / n) * h, o[2] + (k + z / n) * h);
            }
    // One quad across every grid edge the skin cuts, turned so that it faces out of the body.
    const idx = [];
    const quad = (a, b, d, e, out) => { if (out)
        idx.push(a, b, d, a, d, e);
    else
        idx.push(a, d, b, a, e, d); };
    const at = (i, j, k) => cell[i + nx * (j + ny * k)];
    for (let k = 1; k < nz; k++)
        for (let j = 1; j < ny; j++)
            for (let i = 1; i < nx; i++) {
                const v = val[i + sx * (j + sy * k)];
                const vx = val[i + 1 + sx * (j + sy * k)], vy = val[i + sx * (j + 1 + sy * k)], vz = val[i + sx * (j + sy * (k + 1))];
                if ((v < 0) !== (vx < 0))
                    quad(at(i, j - 1, k - 1), at(i, j, k - 1), at(i, j, k), at(i, j - 1, k), v < 0);
                if ((v < 0) !== (vy < 0))
                    quad(at(i - 1, j, k - 1), at(i - 1, j, k), at(i, j, k), at(i, j, k - 1), v < 0);
                if ((v < 0) !== (vz < 0))
                    quad(at(i - 1, j - 1, k), at(i, j - 1, k), at(i, j, k), at(i - 1, j, k), v < 0);
            }
    // Normals from the field itself: smooth however coarse the grid.
    const positions = new Float32Array(pos);
    const normals = new Float32Array(pos.length);
    const e = h * 0.5;
    const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
    for (let i = 0; i < pos.length; i += 3) {
        const x = pos[i], y = pos[i + 1], z = pos[i + 2];
        const gx = f.at(x + e, y, z) - f.at(x - e, y, z), gy = f.at(x, y + e, z) - f.at(x, y - e, z), gz = f.at(x, y, z + e) - f.at(x, y, z - e);
        const l = Math.hypot(gx, gy, gz) || 1;
        normals[i] = gx / l;
        normals[i + 1] = gy / l;
        normals[i + 2] = gz / l;
        min[0] = Math.min(min[0], x);
        min[1] = Math.min(min[1], y);
        min[2] = Math.min(min[2], z);
        max[0] = Math.max(max[0], x);
        max[1] = Math.max(max[1], y);
        max[2] = Math.max(max[2], z);
    }
    return { positions, normals, indices: new Uint32Array(idx), volume: inside * h * h * h, min, max };
}
