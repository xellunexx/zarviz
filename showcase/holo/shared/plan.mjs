// Ported from jarvis-live src/holograms/manifest.ts (working tree, 29 Nov 2026). Jarvis's changes: no tours
// (experience), graphs or pictures, and asset files come from Jarvis's own asset folder (asset:<sha256>…).
// What is to be shown, checked before anything is built. Plans come from Jarvis's own request
// reader and from agents: everything is bounded, nothing in a plan can run.
import { parseExpr } from './expr.mjs';
import { SOLIDS, SURFACES } from './science.mjs';
import { shaderSources } from './shaderpart.mjs';
const PRESETS = ['cradle', 'pendulum', 'dominoes', 'collision', 'tower'];
export const LIMITS = { atoms: 400, bonds: 500, parts: 600, path: 400, text: 160, balls: 80, bones: 80, profile: 120, outline: 200, vertices: 6000, faces: 12000, fragment: 16000, vertex: 6000, uniforms: 24 };
const SYMBOL = /^[A-Z][a-z]?$/;
const KNOWN = new Set('H He Li Be B C N O F Ne Na Mg Al Si P S Cl Ar K Ca Sc Ti V Cr Mn Fe Co Ni Cu Zn Ga Ge As Se Br Kr Rb Sr Y Zr Nb Mo Tc Ru Rh Pd Ag Cd In Sn Sb Te I Xe Cs Ba La Ce Pr Nd Pm Sm Eu Gd Tb Dy Ho Er Tm Yb Lu Hf Ta W Re Os Ir Pt Au Hg Tl Pb Bi Po At Rn Fr Ra Ac Th Pa U Np Pu Am Cm Bk Cf Es Fm Md No Lr'.split(' '));
const PARTS = new Set(['sphere', 'ellipsoid', 'box', 'cylinder', 'cone', 'torus', 'tube', 'line', 'arrow', 'flow', 'points', 'text', 'blob', 'lathe', 'extrude', 'mesh', 'shader']);
const SHAPES = ['plane', 'box', 'sphere', 'disk', 'cylinder'];
/** Parts that are a body of their own: lit as solid unless told otherwise. */
const BODIES = new Set(['blob', 'lathe', 'extrude', 'mesh']);
const PATHS = new Set(['tube', 'line', 'arrow', 'flow', 'points']);
const MOTIONS = new Set(['spin', 'pulse', 'orbit', 'swing', 'slide']);
let made = 0;
const fail = (why) => { throw new Error(why); };
const str = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);
const num = (v, lo, hi, what) => (typeof v === 'number' && Number.isFinite(v) && v >= lo && v <= hi ? v : fail(`${what} must be a number from ${lo} to ${hi}.`));
const whole = (v, lo, hi, what) => (Number.isInteger(v) ? num(v, lo, hi, what) : fail(`${what} must be a whole number.`));
// A file in Jarvis's asset folder, by the sha256 of its bytes; a glTF with side files sits in a folder of that name.
const assetUrl = (v) => (typeof v === 'string' && /^asset:[0-9a-f]{64}(?:\/[\w-]{1,80})?\.[a-z0-9]{2,7}$/.test(v) ? v : fail('This file is not known.'));
const point = (v) => (Array.isArray(v) && v.length === 3 ? v.map((x) => num(x, -1000, 1000, 'A coordinate')) : fail('A point needs three numbers.'));
function part(raw) {
    const p = raw;
    const type = PARTS.has(p?.type) ? p.type : fail(`Unknown part: ${String(p?.type).slice(0, 20)}`);
    const out = { id: str(p.id, 40) || `part-${++made}`, type, label: str(p.label, 60), color: /^#[0-9a-f]{3,8}$|^[a-z]{3,20}$/i.test(String(p.color)) ? String(p.color) : undefined };
    if (p.opacity !== undefined)
        out.opacity = num(p.opacity, 0.02, 1, 'opacity');
    if (PATHS.has(type)) {
        const path = Array.isArray(p.path) ? p.path : [];
        if (path.length < (type === 'points' ? 1 : 2) || path.length > LIMITS.path)
            fail(`${type} needs 2 to ${LIMITS.path} points.`);
        out.path = path.map(point);
    }
    else
        out.at = point(p.at ?? [0, 0, 0]);
    if (p.size !== undefined)
        out.size = Array.isArray(p.size) ? point(p.size) : num(p.size, 0.001, 500, 'size');
    if (p.rotate !== undefined)
        out.rotate = point(p.rotate);
    if (p.radius !== undefined)
        out.radius = num(p.radius, 0.001, 200, 'radius');
    if (type === 'text')
        out.text = str(p.text, 80) || fail('text is empty.');
    const row = (v, n, what) => (Array.isArray(v) && v.length === n ? v.map((x) => num(x, -1000, 1000, 'A coordinate')) : fail(what));
    const more = (r) => (r > 0 ? r : fail('A radius must be more than 0.'));
    if (type === 'blob') {
        const balls = Array.isArray(p.balls) ? p.balls : [];
        const bones = Array.isArray(p.bones) ? p.bones : [];
        if (!balls.length && !bones.length || balls.length > LIMITS.balls || bones.length > LIMITS.bones)
            fail(`A blob needs balls [[x, y, z, radius], ...] or bones [[x1, y1, z1, r1, x2, y2, z2, r2], ...], up to ${LIMITS.balls} of each.`);
        out.balls = balls.map((b) => { const r = row(b, 4, 'A ball is [x, y, z, radius].'); more(r[3]); return r; });
        out.bones = bones.map((b) => { const r = row(b, 8, 'A bone is [x1, y1, z1, r1, x2, y2, z2, r2].'); more(r[3]); more(r[7]); return r; });
        if (p.blend !== undefined)
            out.blend = num(p.blend, 0, 5, 'blend');
    }
    if (type === 'lathe') {
        const profile = Array.isArray(p.profile) ? p.profile : [];
        if (profile.length < 2 || profile.length > LIMITS.profile)
            fail(`A lathe needs a profile of 2 to ${LIMITS.profile} points [[radius, height], ...].`);
        out.profile = profile.map((q) => row(q, 2, 'A profile point is [radius, height].'));
    }
    if (type === 'extrude') {
        const outline = Array.isArray(p.outline) ? p.outline : [];
        if (outline.length < 3 || outline.length > LIMITS.outline)
            fail(`An extrude needs an outline of 3 to ${LIMITS.outline} points [[x, y], ...].`);
        out.outline = outline.map((q) => row(q, 2, 'An outline point is [x, y].'));
        out.depth = p.depth === undefined ? 1 : num(p.depth, 0.001, 500, 'depth');
    }
    if (type === 'mesh') {
        const vertices = Array.isArray(p.vertices) ? p.vertices : [];
        const faces = Array.isArray(p.faces) ? p.faces : [];
        if (vertices.length < 3 || vertices.length > LIMITS.vertices || !faces.length || faces.length > LIMITS.faces)
            fail(`A mesh needs 3 to ${LIMITS.vertices} vertices [[x, y, z], ...] and 1 to ${LIMITS.faces} faces [[a, b, c], ...].`);
        out.vertices = vertices.map(point);
        out.faces = faces.map((f) => (Array.isArray(f) && f.length === 3 && f.every((i) => Number.isInteger(i) && i >= 0 && i < vertices.length) ? f : fail('A face names a vertex that is not there.')));
    }
    if (type === 'tube' && p.radii !== undefined) {
        const radii = Array.isArray(p.radii) ? p.radii : [];
        if (radii.length !== out.path.length)
            fail('radii: one for each point of the path.');
        out.radii = radii.map((r) => num(r, 0.001, 200, 'radius'));
    }
    if (type === 'shader') {
        const fragment = typeof p.fragment === 'string' && p.fragment.trim() && p.fragment.length <= LIMITS.fragment ? p.fragment : fail(`A shader needs "fragment": GLSL of up to ${LIMITS.fragment} characters.`);
        const vertex = p.vertex === undefined ? undefined : typeof p.vertex === 'string' && p.vertex.length <= LIMITS.vertex ? p.vertex : fail(`"vertex" is GLSL of up to ${LIMITS.vertex} characters.`);
        const uniforms = p.uniforms === undefined ? undefined : p.uniforms && typeof p.uniforms === 'object' && !Array.isArray(p.uniforms) ? p.uniforms : fail('"uniforms" is an object of names and values.');
        if (uniforms && Object.keys(uniforms).length > LIMITS.uniforms)
            fail(`A shader takes at most ${LIMITS.uniforms} uniforms.`);
        out.shape = p.shape === undefined ? 'plane' : SHAPES.find((s) => s === p.shape) ?? fail(`shape must be one of ${SHAPES.join(', ')}.`);
        // Put together here once, so a shader that cannot be one is refused before it travels anywhere.
        shaderSources({ fragment, vertex, uniforms });
        out.fragment = fragment;
        out.vertex = vertex;
        out.uniforms = uniforms;
        if (p.blending !== undefined)
            out.blending = p.blending === 'add' ? 'add' : 'normal';
        if (p.billboard !== undefined)
            out.billboard = !!p.billboard;
        if (p.side !== undefined)
            out.side = p.side === 'front' || p.side === 'back' ? p.side : 'double';
    }
    if (p.mirror !== undefined)
        out.mirror = p.mirror === 'x' || p.mirror === 'y' || p.mirror === 'z' ? p.mirror : fail('mirror is "x", "y" or "z".');
    if (p.solid !== undefined || BODIES.has(type))
        out.solid = p.solid === undefined ? true : !!p.solid;
    const m = p.motion;
    if (m && MOTIONS.has(m.kind)) {
        out.motion = { kind: m.kind, speed: m.speed === undefined ? 1 : num(m.speed, -20, 20, 'speed'), amount: m.amount === undefined ? 0.15 : num(m.amount, 0, 5, 'amount'), center: m.center === undefined ? undefined : point(m.center), phase: m.phase === undefined ? 0 : num(m.phase, -100, 100, 'phase') };
        // Jarvis's additions (its model cards had them): the axis a spin or orbit turns about (y, as in jarvis-live,
        // unless told), and a slide to "to" and back (a piston). Added only when given, so jarvis-live's plans check
        // to exactly what they were.
        if (m.axis !== undefined)
            out.motion.axis = m.axis === 'x' || m.axis === 'y' || m.axis === 'z' ? m.axis : fail('axis is "x", "y" or "z".');
        if (m.kind === 'slide')
            out.motion.to = m.to === undefined ? fail('A slide needs "to": the point it slides to and back from.') : point(m.to);
    }
    return out;
}
export function checkPlan(raw) {
    const m = raw;
    if (!m || typeof m !== 'object')
        fail('This is not a plan.');
    const base = {
        id: str(m.id, 60) || `holo-${Date.now().toString(36)}-${++made}`,
        title: str(m.title, 80) || 'Hologram',
        subtitle: str(m.subtitle, 160),
        accuracy: (['source-backed', 'simplified', 'illustrative'].includes(m.accuracy) ? m.accuracy : 'illustrative'),
        source: str(m.source, 160),
        narration: str(m.narration, 600),
    };
    switch (m.kind) {
        case 'surface': {
            if (m.expr !== undefined) {
                const expr = str(m.expr, 200) ?? fail('The formula is missing.');
                parseExpr(expr, ['x', 'y', 't']);
                return { ...base, kind: 'surface', expr, range: m.range === undefined ? 3 : num(m.range, 0.1, 100, 'range') };
            }
            if (!Object.hasOwn(SURFACES, String(m.shape)))
                fail(`Unknown shape: ${String(m.shape).slice(0, 30)}`);
            return { ...base, kind: 'surface', shape: String(m.shape) };
        }
        case 'solid': return { ...base, kind: 'solid', solid: SOLIDS.find((s) => s === m.solid) ?? fail('Unknown solid.') };
        case 'atom': {
            const z = whole(m.z, 1, 118, 'z');
            return { ...base, kind: 'atom', z, a: whole(m.a, z, 320, 'a') };
        }
        case 'molecule': {
            const atoms = Array.isArray(m.atoms) ? m.atoms : [];
            const bonds = Array.isArray(m.bonds) ? m.bonds : [];
            if (!atoms.length || atoms.length > LIMITS.atoms || bonds.length > LIMITS.bonds)
                fail(`A molecule needs 1 to ${LIMITS.atoms} atoms.`);
            return {
                ...base, kind: 'molecule', formula: str(m.formula, 60),
                atoms: atoms.map((a) => { if (!Array.isArray(a) || !SYMBOL.test(a[0]) || !KNOWN.has(a[0]))
                    fail('Unknown element.'); return [a[0], ...point(a.slice(1))]; }),
                bonds: bonds.map((b) => (Array.isArray(b) && Number.isInteger(b[0]) && Number.isInteger(b[1]) && b[0] >= 0 && b[1] >= 0 && b[0] < atoms.length && b[1] < atoms.length ? [b[0], b[1], Math.min(3, Math.max(1, Math.round(Number(b[2]) || 1)))] : fail('A bond joins atoms that are not there.'))),
            };
        }
        case 'formula': return { ...base, kind: 'formula', text: str(m.text, LIMITS.text) || fail('The formula is empty.') };
        case 'solar': return { ...base, kind: 'solar' };
        case 'model': {
            const models = (Array.isArray(m.models) ? m.models : []).slice(0, 24).map((f) => ({ name: str(f?.name, 60) ?? '', url: assetUrl(f?.url) }));
            if (!models.length)
                fail('A model needs a file.');
            // What was seen on it and where: names pinned to points of the model, in its own coordinates.
            const marks = (Array.isArray(m.marks) ? m.marks : []).slice(0, 12).map((k) => ({ label: str(k?.label, 40) ?? '', at: point(k?.at) })).filter((k) => k.label);
            return { ...base, kind: 'model', models, style: m.style === 'anatomy' ? 'anatomy' : 'machine', motion: m.motion === 'heart' || m.motion === 'breathe' ? m.motion : undefined, marks: marks.length ? marks : undefined };
        }
        case 'protein': {
            const chains = (Array.isArray(m.chains) ? m.chains : []).slice(0, 64).map((c) => {
                const points = (Array.isArray(c?.points) ? c.points : []).slice(0, 6000).map(point);
                return { id: str(c?.id, 8) ?? '', points, kinds: (str(c?.kinds, 6000) ?? '').padEnd(points.length, 'c'), nucleic: !!c?.nucleic };
            }).filter((c) => c.points.length > 1);
            if (!chains.length)
                fail('A protein needs a chain.');
            return { ...base, kind: 'protein', chains,
                ligands: (Array.isArray(m.ligands) ? m.ligands : []).slice(0, 400).map((l) => [str(l[0], 3) ?? '', ...point(l.slice(1, 4)), str(l[4], 8) ?? '']),
                pairs: (Array.isArray(m.pairs) ? m.pairs : []).slice(0, 400).map((p) => [point(p[0]), point(p[1]), str(p[2], 2) ?? '']) };
        }
        case 'globe': return { ...base, kind: 'globe', url: assetUrl(m.url), focus: str(m.focus, 80), markers: (Array.isArray(m.markers) ? m.markers : []).slice(0, 60).map((p) => ({ label: str(p?.label, 60) ?? '', lat: num(p?.lat, -90, 90, 'lat'), lng: num(p?.lng, -180, 180, 'lng') })) };
        case 'physics': {
            const bodies = (Array.isArray(m.bodies) ? m.bodies : []).slice(0, 120).map((b) => ({
                shape: b?.shape === 'sphere' ? 'sphere' : 'box', at: point(b?.at), size: Array.isArray(b?.size) ? b.size.map((x) => num(x, 0.01, 60, 'size')) : num(b?.size, 0.01, 60, 'size'), fixed: !!b?.fixed,
                velocity: b?.velocity === undefined ? undefined : point(b.velocity), bounce: b?.bounce === undefined ? undefined : num(b.bounce, 0, 1, 'bounce'), color: /^#[0-9a-f]{6}$/i.test(String(b?.color)) ? String(b.color) : undefined
            }));
            const joints = (Array.isArray(m.joints) ? m.joints : []).slice(0, 120).map((j) => [whole(j[0], 0, bodies.length - 1, 'joint'), whole(j[1], 0, bodies.length - 1, 'joint'), point(j[2]), point(j[3])]);
            const preset = PRESETS.find((p) => p === m.preset);
            if (!bodies.length && !preset)
                fail('Physics needs bodies.');
            return { ...base, kind: 'physics', preset, bodies, joints };
        }
        case 'heart': return { ...base, kind: 'heart' };
        case 'scene': {
            const parts = Array.isArray(m.parts) ? m.parts : [];
            if (!parts.length)
                fail('A scene needs at least one part. To clear the map, send {"command":"clear"} instead of an empty scene.');
            // A scene deeper than can be drawn well shows its first parts; it is never refused for its depth.
            return { ...base, kind: 'scene', parts: parts.slice(0, LIMITS.parts).map(part) };
        }
        case 'experience':
        case 'graph':
        case 'picture': return fail(`A ${m.kind} is not in Jarvis's holograms: draw a scene, a model or one of the other kinds.`);
        default: return fail(`Unknown kind: ${String(m.kind).slice(0, 20)}`);
    }
}
