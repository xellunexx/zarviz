// Ported from jarvis-live src/holograms/build.ts (working tree, 29 Nov 2026); Jarvis's changes are marked "Jarvis:".
// From a checked plan to objects. Everything is geometry; sizes are free, the manager scales.
import * as THREE from 'three';
import { parseExpr } from '../shared/expr.mjs';
import { latexPoints, model, setResolver } from './real.ts';
// Jarvis: plans are checked by showcase/holo/shared/plan.mjs before they get here.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Manifest = any; type ScenePart = any;
import { holoMaterial, setMaterialMode } from './material.ts';
import { PROFILES } from '../shared/profiles.mjs';
import { shaderKey, shaderSources } from '../shared/shaderpart.mjs';
import { markKilled, trialShader } from './shaderTrial.ts';
import { SURFACES } from '../shared/science.mjs';
type P3 = [number, number, number];

export interface Component {
  id: string; label: string; object: THREE.Object3D; anchor: THREE.Vector3; always?: boolean;
  /** The experience item it stands for: selecting it selects it in every view. */
  item?: string;
  /** A view's name over it, set larger. */
  heading?: boolean;
  /** Set notation (KaTeX's own markup) in place of the plain label. */
  html?: string;
  /** Hidden for now (behind a globe, say). */
  hidden?: () => boolean;
}
export interface Built {
  group: THREE.Group;
  components: Component[];
  facts: string;
  /** time of the model (it can be paused and slowed), step, how far apart its parts stand (0 to 1) */
  update?: (t: number, dt: number, apart: number) => void;
  status?: () => string;
  /** Shown from the front: it sways instead of turning. */
  face?: boolean;
  /** Does not turn by itself. */
  still?: boolean;
  dispose?: () => void;
  /** World size it is drawn at, instead of the manager's usual fit. */
  fit?: number;
}
const V = (p: P3) => new THREE.Vector3(...p);

function grid(at: (u: number, v: number, t: number) => P3, u: [number, number], v: [number, number], nu: number, nv: number) {
  const geo = new THREE.BufferGeometry();
  const pos = new Float32Array((nu + 1) * (nv + 1) * 3);
  const index: number[] = [];
  for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) { const a = j * (nu + 1) + i; index.push(a, a + 1, a + nu + 1, a + 1, a + nu + 2, a + nu + 1); }
  geo.setIndex(index);
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  const fill = (t: number) => {
    for (let j = 0, k = 0; j <= nv; j++) for (let i = 0; i <= nu; i++, k += 3) pos.set(at(u[0] + (u[1] - u[0]) * i / nu, v[0] + (v[1] - v[0]) * j / nv, t).map((x) => (Number.isFinite(x) ? Math.max(-1e4, Math.min(1e4, x)) : 0)), k);
    geo.attributes.position.needsUpdate = true;
    geo.computeVertexNormals();
  };
  fill(0);
  /** Every step-th line of the grid: the form reads from any side. */
  const lines: number[] = [];
  const su = Math.max(1, Math.round(nu / 28)); const sv = Math.max(1, Math.round(nv / 10));
  for (let j = 0; j <= nv; j += sv) for (let i = 0; i < nu; i++) lines.push(j * (nu + 1) + i, j * (nu + 1) + i + 1);
  for (let i = 0; i <= nu; i += su) for (let j = 0; j < nv; j++) lines.push(j * (nu + 1) + i, (j + 1) * (nu + 1) + i);
  const lg = new THREE.BufferGeometry();
  lg.setAttribute('position', geo.attributes.position);
  lg.setIndex(lines);
  return { geo, lg, fill };
}
const lineMat = (color: THREE.ColorRepresentation, opacity = 0.5) => new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthWrite: false });

function surface(m: Extract<Manifest, { kind: 'surface' }>): Built {
  const group = new THREE.Group();
  let s = m.shape ? SURFACES[m.shape] : null;
  let moves = m.shape === 'catenoid';
  let zScale = 1;
  if (m.expr) {
    const f = parseExpr(m.expr, ['x', 'y', 't']);
    const r = m.range ?? 3;
    moves = [0.3, 1.7, -0.9].some((x) => f({ x, y: 0.6, t: 0 }) !== f({ x, y: 0.6, t: 0.37 }));
    // Tall or flat, it is drawn about as high as it is wide; the axis says the true values.
    let top = 1e-9;
    for (let i = 0; i <= 40; i++) for (let j = 0; j <= 40; j++) for (const t of moves ? [0, 1, 2] : [0]) { const z = f({ x: -r + i / 20 * r, y: -r + j / 20 * r, t }); if (Number.isFinite(z)) top = Math.max(top, Math.abs(z)); }
    zScale = top > r || top < r * 0.15 ? (r * 0.7) / top : 1;
    s = { title: m.title, note: '', formula: `z = ${m.expr}`, u: [-r, r], v: [-r, r], at: (x, y, t) => [x, f({ x, y, t }) * zScale, y] };
  }
  const { geo, lg, fill } = grid(s!.at, s!.u, s!.v, m.expr ? 80 : 160, m.expr ? 80 : 40);
  const mesh = new THREE.Mesh(geo, holoMaterial('#22d3ee', { opacity: 0.3, rim: 0.5 }));
  group.add(mesh, new THREE.LineSegments(lg, lineMat('#8be9ff', 0.4)));
  const components: Component[] = [];
  if (m.expr) {
    geo.computeBoundingBox();
    const b = geo.boundingBox!;
    const r = m.range ?? 3;
    const h = Math.max(0.5, b.max.y - b.min.y);
    for (const [end, label, c] of [[[r * 1.15, b.min.y, -r], `x ${-r} to ${r}`, '#f87171'], [[-r, b.min.y, r * 1.15], `y ${-r} to ${r}`, '#4ade80'], [[-r, b.min.y + h * 1.1, -r], `z ${Number((b.min.y / zScale).toPrecision(3))} to ${Number((b.max.y / zScale).toPrecision(3))}`, '#93c5fd']] as [P3, string, string][]) {
      const axis = new THREE.Line(new THREE.BufferGeometry().setFromPoints([new THREE.Vector3(-r, b.min.y, -r), V(end)]), lineMat(c, 0.9));
      group.add(axis);
      components.push({ id: label[0], label, object: axis, anchor: V(end), always: true });
    }
  }
  if (m.shape === 'mobius') {
    // A walker on the surface: after one round it is on "the other side".
    const walker = new THREE.Mesh(new THREE.ConeGeometry(0.07, 0.22, 12), holoMaterial('#ff9a3c', { opacity: 0.9, rim: 0.2 }));
    walker.userData.keepReveal = true;
    const edge = new THREE.Line(new THREE.BufferGeometry().setFromPoints(Array.from({ length: 241 }, (_, i) => V(s!.at(i / 240 * Math.PI * 4, 0.45, 0)))), lineMat('#ffb469', 0.95));
    group.add(walker, edge);
    components.push({ id: 'edge', label: 'one single edge', object: edge, anchor: V(s!.at(Math.PI, 0.45, 0)) });
    return { group, components, facts: s!.note, update: (t) => {
      const u = t * 0.7;
      const p = V(s!.at(u, 0, 0)); const a = V(s!.at(u + 0.01, 0, 0)).sub(p).normalize(); const b = V(s!.at(u, 0.05, 0)).sub(p).normalize();
      const n = a.cross(b).normalize();
      walker.position.copy(p).addScaledVector(n, 0.11);
      walker.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), n);
    } };
  }
  return { group, components, facts: s!.note || s!.formula, update: moves ? (t) => fill(t) : undefined };
}

function solid(m: Extract<Manifest, { kind: 'solid' }>): Built {
  const group = new THREE.Group();
  if (m.solid === 'tesseract') {
    const verts = Array.from({ length: 16 }, (_, i) => [i & 1 ? 1 : -1, i & 2 ? 1 : -1, i & 4 ? 1 : -1, i & 8 ? 1 : -1]);
    const edges: [number, number][] = [];
    for (let a = 0; a < 16; a++) for (let b = 0; b < 4; b++) if (!(a & (1 << b))) edges.push([a, a | (1 << b)]);
    const bars = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.022, 0.022, 1, 8), holoMaterial('#67e8f9', { opacity: 0.8 }), edges.length);
    const dots = new THREE.InstancedMesh(new THREE.SphereGeometry(0.06, 16, 12), holoMaterial('#ff9a3c', { opacity: 0.9 }), 16);
    bars.frustumCulled = dots.frustumCulled = false;
    group.add(bars, dots);
    const mtx = new THREE.Matrix4(); const q = new THREE.Quaternion(); const up = new THREE.Vector3(0, 1, 0);
    const update = (t: number) => {
      const a = t * 0.45; const b = t * 0.3;
      const p = verts.map(([x, y, z, w]) => { const x2 = x * Math.cos(a) - w * Math.sin(a); const w2 = x * Math.sin(a) + w * Math.cos(a); const y2 = y * Math.cos(b) - z * Math.sin(b); const z2 = y * Math.sin(b) + z * Math.cos(b); const k = 1.6 / (2.6 - w2); return new THREE.Vector3(x2 * k, y2 * k, z2 * k); });
      p.forEach((v, i) => dots.setMatrixAt(i, mtx.makeTranslation(v.x, v.y, v.z)));
      edges.forEach(([i, j], k) => { const d = p[j].clone().sub(p[i]); bars.setMatrixAt(k, mtx.compose(p[i].clone().add(p[j]).multiplyScalar(0.5), q.setFromUnitVectors(up, d.clone().normalize()), new THREE.Vector3(1, d.length(), 1))); });
      bars.instanceMatrix.needsUpdate = dots.instanceMatrix.needsUpdate = true;
    };
    update(0);
    return { group, components: [], facts: 'A cube of four dimensions: 16 corners, 32 edges, 8 cubes. You see its shadow turning', update };
  }
  const geo = { tetrahedron: () => new THREE.TetrahedronGeometry(1), cube: () => new THREE.BoxGeometry(1.2, 1.2, 1.2), octahedron: () => new THREE.OctahedronGeometry(1), dodecahedron: () => new THREE.DodecahedronGeometry(1), icosahedron: () => new THREE.IcosahedronGeometry(1) }[m.solid]();
  const facts = { tetrahedron: '4 faces, 6 edges, 4 corners', cube: '6 faces, 12 edges, 8 corners', octahedron: '8 faces, 12 edges, 6 corners', dodecahedron: '12 faces, 30 edges, 20 corners', icosahedron: '20 faces, 30 edges, 12 corners' }[m.solid];
  group.add(new THREE.Mesh(geo, holoMaterial('#22d3ee', { opacity: 0.28 })), new THREE.LineSegments(new THREE.EdgesGeometry(geo), lineMat('#bff4ff', 0.95)));
  return { group, components: [], facts };
}

const SUPS: Record<string, string> = { 0: '⁰', 1: '¹', 2: '²', 3: '³', 4: '⁴', 5: '⁵', 6: '⁶', 7: '⁷', 8: '⁸', 9: '⁹', '+': '⁺', '-': '⁻', n: 'ⁿ', i: 'ⁱ' };
const SUBS: Record<string, string> = { 0: '₀', 1: '₁', 2: '₂', 3: '₃', 4: '₄', 5: '₅', 6: '₆', 7: '₇', 8: '₈', 9: '₉', '+': '₊', '-': '₋', n: 'ₙ', i: 'ᵢ' };
const script = (s: string, map: Record<string, string>) => [...s].map((c) => map[c] ?? c).join('');
export const prettyFormula = (s: string) => s.replace(/\^\{?([\d+\-ni]+)\}?/g, (_, x) => script(x, SUPS)).replace(/_\{?([\d+\-ni]+)\}?/g, (_, x) => script(x, SUBS)).replace(/\*/g, '·').replace(/->/g, '→');

/** The sign itself as a textured quad: crisp glyphs that still ride the drift and wave animations. */
function textPoints(text: string, color: string, height = 1) {
  const c = document.createElement('canvas');
  const g = c.getContext('2d', { willReadFrequently: true })!;
  const face = '"Cambria Math", Cambria, "Times New Roman", serif';
  let px = 120;
  g.font = `italic 600 ${px}px ${face}`;
  const need = g.measureText(text).width + 40;
  if (need > 4000) px = Math.max(24, Math.floor(px * 4000 / need)); // shrink to fit — never clip mid-word
  const font = `italic 600 ${px}px ${face}`;
  g.font = font;
  c.width = Math.min(4000, Math.ceil(g.measureText(text).width) + 40);
  c.height = Math.ceil(px * 1.7);
  g.font = font;
  g.fillStyle = '#fff';
  g.textBaseline = 'middle';
  g.fillText(text, 20, c.height / 2);
  const tex = new THREE.CanvasTexture(c);
  tex.anisotropy = 8;
  const geo = new THREE.PlaneGeometry(c.width / px * height, c.height / px * height, 48, 4);
  const mesh = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({ map: tex, color, transparent: true, depthWrite: false, side: THREE.DoubleSide }));
  mesh.userData.billboard = true; // flat glyphs mirror from behind — the layout pass keeps them facing the reader
  return mesh;
}
async function formula(m: Extract<Manifest, { kind: 'formula' }>): Promise<Built> {
  const group = new THREE.Group();
  let pts: THREE.Points | THREE.Mesh;
  const looksLatex = /[\\^_{}]/.test(m.text); // prose must skip the math engine — it eats spaces
  if (looksLatex) {
    try {
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.BufferAttribute(await latexPoints(m.text), 3));
      const p = new THREE.Points(geo, new THREE.PointsMaterial({ color: '#8be9ff', size: 0.16, transparent: true, opacity: 0.5, depthWrite: false }));
      p.userData.billboard = true;
      pts = p;
    } catch { pts = textPoints(prettyFormula(m.text), '#8be9ff'); } // not LaTeX: as written
  } else pts = textPoints(prettyFormula(m.text), '#8be9ff');
  group.add(pts);
  const base = (pts.geometry.attributes.position.array as Float32Array).slice();
  return { group, components: [], facts: m.subtitle ?? '', update: (t, _dt, apart) => {
    const at = pts.geometry.attributes.position as THREE.BufferAttribute;
    const arr = at.array as Float32Array;
    for (let i = 0; i < arr.length; i += 3) { const x = base[i]; arr[i + 1] = base[i + 1] + Math.sin(x * 1.3 + t * 1.4) * 0.05; arr[i + 2] = base[i + 2] * (1 + apart * 12) + Math.sin(x * 0.8 + t) * 0.12; }
    at.needsUpdate = true;
  } };
}

/** A tube whose radius follows `radii` (one for each point of its path): a leg, a neck, a tail, a horn. */
function taperedTube(curve: THREE.CatmullRomCurve3, radii: number[]) {
  const steps = Math.min(300, radii.length * 12), around = 16;
  const frames = curve.computeFrenetFrames(steps, false);
  const pos: number[] = [], nor: number[] = [], idx: number[] = [];
  const at = new THREE.Vector3(), out = new THREE.Vector3();
  for (let i = 0; i <= steps; i++) {
    const u = i / steps;
    curve.getPointAt(u, at);
    // Where this step lies between the path's own points, which is where the radii are given.
    const f = curve.getUtoTmapping(u, 0) * (radii.length - 1);
    const k = Math.min(radii.length - 2, Math.floor(f));
    const r = radii[k] + (radii[k + 1] - radii[k]) * (f - k);
    for (let j = 0; j <= around; j++) {
      const a = (j / around) * Math.PI * 2;
      out.copy(frames.normals[i]).multiplyScalar(Math.cos(a)).addScaledVector(frames.binormals[i], Math.sin(a));
      pos.push(at.x + out.x * r, at.y + out.y * r, at.z + out.z * r);
      nor.push(out.x, out.y, out.z);
    }
  }
  for (let i = 0; i < steps; i++) for (let j = 0; j < around; j++) { const a = i * (around + 1) + j, b = a + around + 1; idx.push(a, b, a + 1, b, b + 1, a + 1); }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  geo.setIndex(idx);
  return geo;
}

function scene(m: Extract<Manifest, { kind: 'scene' }>): Built {
  const group = new THREE.Group();
  const components: Component[] = [];
  const moves: ((t: number, dt: number, apart: number) => void)[] = [];
  /** After every part has moved: a mirrored twin takes its original's place, seen from the other side. */
  const twins: (() => void)[] = [];
  const up = new THREE.Vector3(0, 1, 0);
  const make = (p: ScenePart) => {
    const color = p.color ?? '#67e8f9';
    const size = p.size ?? 1;
    const s3 = Array.isArray(size) ? V(size) : new THREE.Vector3(size, size, size);
    // A solid body is lit and hides what is behind it; light in air stays as it was.
    const mat = () => (p.solid ? holoMaterial(color, { opacity: p.opacity ?? 0.94, solid: 0.9, rim: 0.35, depthWrite: true }) : holoMaterial(color, { opacity: p.opacity ?? 0.4 }));
    const curve = p.path && p.path.length > 1 ? new THREE.CatmullRomCurve3(p.path.map(V)) : null;
    let o: THREE.Object3D;
    let anchor = new THREE.Vector3();
    switch (p.type) {
      case 'shader': {
        // GLSL from the plan, on a shape. It is given the time, where the camera is in the shape's own space (so a
        // volume can be marched from every side) and the hologram's own appearing and leaving.
        const src = shaderSources({ fragment: p.fragment!, vertex: p.vertex, uniforms: p.uniforms });
        const shape = p.shape ?? 'plane';
        const geo = shape === 'box' ? new THREE.BoxGeometry(1, 1, 1) : shape === 'sphere' ? new THREE.SphereGeometry(0.5, 48, 32) : shape === 'disk' ? new THREE.CircleGeometry(0.5, 72) : shape === 'cylinder' ? new THREE.CylinderGeometry(0.5, 0.5, 1, 48) : new THREE.PlaneGeometry(1, 1);
        const uniforms: Record<string, THREE.IUniform> = { uTime: { value: 0 }, uReveal: { value: 0 }, uGain: { value: 1 }, uCamLocal: { value: new THREE.Vector3() }, uSize: { value: new THREE.Vector2(Math.round(720 * s3.x / Math.max(s3.y, 1e-6)), 720) } };
        for (const [name, v] of Object.entries(src.uniforms)) uniforms[name] = { value: typeof v === 'number' ? v : v.length === 2 ? new THREE.Vector2(...v) : v.length === 3 ? new THREE.Vector3(...v) : new THREE.Vector4(...v) };
        const flat = shape === 'plane' || shape === 'disk';
        const shader = new THREE.ShaderMaterial({ uniforms, vertexShader: src.vertexShader, fragmentShader: src.fragmentShader, transparent: true, depthWrite: false,
          side: p.side === 'front' ? THREE.FrontSide : p.side === 'back' ? THREE.BackSide : p.side === 'double' || flat ? THREE.DoubleSide : THREE.FrontSide,
          blending: p.blending === 'add' ? THREE.AdditiveBlending : THREE.NormalBlending });
        const mesh = new THREE.Mesh(geo, shader);
        mesh.scale.copy(s3);
        mesh.frustumCulled = false;
        mesh.userData.volume = true; // what it draws may fill its whole box, whatever the shape under it
        const inverse = new THREE.Matrix4(), turn = new THREE.Quaternion(), eye = new THREE.Vector3();
        // "billboard": a pane keeps facing the viewer (from the side it is a sliver). A volume is turned to the viewer
        // only while it appears, so its best side is what is seen first; once it is there it is a thing in space the
        // user can turn, tilt and walk round. Turned all the time, a black hole could not be moved at all.
        const facing = !!p.billboard;
        mesh.onBeforeRender = (_renderer, _scene, camera) => {
          if (facing && mesh.parent && (flat || (uniforms.uReveal.value as number) < 1)) { mesh.parent.getWorldQuaternion(turn).invert(); mesh.quaternion.copy(turn).multiply(camera.quaternion); mesh.updateMatrixWorld(true); }
          (uniforms.uCamLocal.value as THREE.Vector3).copy(eye.setFromMatrixPosition(camera.matrixWorld)).applyMatrix4(inverse.copy(mesh.matrixWorld).invert());
        };
        // A shader that drags the whole map down is taken off it: thirty slow frames in a row, not one hiccup.
        // The kill switch while it is shown: frames that stay slow, or a few that stall outright, take it off the
        // map, write it down so the same shader does not come back, and tell the server why.
        const key = shaderKey(src.fragmentShader);
        let last = 0, slow = 0, stalls = 0, killed = false;
        moves.push(() => {
          if (killed) return;
          const now = performance.now(), gap = last ? now - last : 0;
          last = now;
          if (document.hidden) { slow = 0; return; } // a hidden page draws no frames: that is not the shader's doing
          slow = gap > 200 ? slow + 1 : 0;
          if (gap > 1500) stalls++;
          if (slow < 10 && stalls < 3) return;
          killed = true;
          mesh.visible = false;
          markKilled(key);
          const reason = stalls >= 3 ? 'it stalled the map for more than 1.5 s three times' : 'ten frames in a row took more than 200 ms';
          console.warn(`[holograms] the shader "${p.id}" was taken off the map: ${reason}`);
          window.dispatchEvent(new CustomEvent('jarvis-hologram', { detail: { type: 'killed', title: m.title, text: `The shader "${p.id}" of "${m.title}" was taken off the map: ${reason}.` } }));
        });
        // "Apart" on a hologram that is one volume shader: it has no parts to move apart, so it is laid out as three
        // views of itself side by side, as the gate's sheet shows it, each turned to the viewer at its own angle:
        // three-quarter from above, nearly edge-on, and from straight above. "Together" brings them back into one.
        if (m.parts.length === 1 && !flat) {
          // Tilt in radians about the viewer's horizontal (the larger, the more from above), and brightness: seen from
          // above, a disk is mostly bright pixels and the map's glow turned it into a blob (measured), so it is dimmed.
          // Jarvis: the tilts and gains come from the render profile (jarvis-live's values unless it says otherwise), and
          // the group says how far its views spread, so the stage's camera keeps all three in view.
          const TILTS = APART.tilts, GAINS = APART.gains;
          group.userData.apartSpread = 1.3 * 2;
          const at = new THREE.Vector3(), size = new THREE.Vector3(), side = new THREE.Vector3(), place = new THREE.Vector3(), mine = new THREE.Quaternion();
          let apartNow = 0;
          const views = TILTS.map((tilt, i) => {
            const own: Record<string, THREE.IUniform> = { ...uniforms, uCamLocal: { value: new THREE.Vector3() }, uGain: { value: GAINS[i] } }; // the clock and the reveal are shared
            const copy = new THREE.Mesh(geo, new THREE.ShaderMaterial({ uniforms: own, vertexShader: src.vertexShader, fragmentShader: src.fragmentShader, transparent: true, depthWrite: false, side: shader.side, blending: shader.blending }));
            copy.scale.copy(s3);
            copy.frustumCulled = false;
            copy.visible = false;
            const lean = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(1, 0, 0), tilt);
            copy.onBeforeRender = (_renderer, _scene, camera) => {
              if (!copy.parent) return;
              copy.parent.getWorldQuaternion(mine).invert();
              copy.quaternion.copy(mine).multiply(camera.quaternion).multiply(lean);
              mesh.getWorldPosition(at); mesh.getWorldScale(size);
              side.set(1, 0, 0).applyQuaternion(camera.quaternion);
              place.copy(at).addScaledVector(side, (i - 1) * size.x * 1.3 * apartNow);
              copy.position.copy(copy.parent.worldToLocal(place));
              copy.updateMatrixWorld(true);
              (own.uCamLocal.value as THREE.Vector3).copy(eye.setFromMatrixPosition(camera.matrixWorld)).applyMatrix4(inverse.copy(copy.matrixWorld).invert());
            };
            group.add(copy);
            return copy;
          });
          moves.push((_t, _dt, apart) => {
            apartNow = apart;
            const laidOut = apart > 0.02;
            mesh.visible = !killed && !laidOut;
            for (const v of views) v.visible = !killed && laidOut;
          });
        }
        o = mesh;
        break;
      }
      case 'line': o = new THREE.Line(new THREE.BufferGeometry().setFromPoints(curve!.getPoints(p.path!.length * 8)), lineMat(color, p.opacity ?? 0.9)); anchor = curve!.getPoint(0.5); break;
      case 'arrow': {
        o = new THREE.Group();
        const end = V(p.path![p.path!.length - 1]);
        const dir = end.clone().sub(V(p.path![p.path!.length - 2])).normalize();
        const r = p.radius ?? 0.05;
        const tip = new THREE.Mesh(new THREE.ConeGeometry(r * 3, r * 8, 20), mat());
        tip.position.copy(end);
        tip.quaternion.setFromUnitVectors(up, dir);
        o.add(new THREE.Mesh(new THREE.TubeGeometry(curve!, 40, r, 10), mat()), tip);
        anchor = end;
        break;
      }
      default: o = textPoints(prettyFormula(p.text!), color, typeof size === 'number' ? size : 1);
    }
    if (p.at) o.position.copy(V(p.at));
    if (p.rotate) o.rotation.set(...p.rotate);
    group.add(o);
    if (p.mirror && p.type !== 'blob') {
      // The same geometry inside a group turned inside out along one axis: whatever the original does, its twin does too.
      const flip = new THREE.Group();
      flip.scale[p.mirror] = -1;
      const twin = o.clone();
      flip.add(twin);
      group.add(flip);
      twins.push(() => { twin.position.copy(o.position); twin.rotation.copy(o.rotation); twin.scale.copy(o.scale); });
    }
    if (p.label) components.push({ id: p.id, label: p.label, object: o, anchor, always: m.parts.length <= 24 });
    const home = o.position.clone(); const homeScale = o.scale.clone(); const homeRot = o.rotation.clone();
    const mo = p.motion;
    moves.push((t, _dt, apart) => {
      o.position.copy(home).multiplyScalar(1 + apart * 0.9);
      if (!mo || p.type === 'flow') return;
      const w = t * (mo.speed ?? 1) + (mo.phase ?? 0);
      const a = mo.amount ?? 0.15;
      const ax = (mo.axis ?? 'y') as 'x' | 'y' | 'z';
      if (mo.kind === 'spin') o.rotation[ax] = homeRot[ax] + w;
      if (mo.kind === 'slide') { const k = (1 - Math.cos(w * Math.PI * 2)) / 2; o.position.copy(home).lerp(V(mo.to), k).multiplyScalar(1 + apart * 0.9); }
      if (mo.kind === 'pulse') o.scale.copy(homeScale).multiplyScalar(1 + a * Math.sin(w * Math.PI * 2));
      if (mo.kind === 'swing') o.rotation.z = homeRot.z + a * Math.sin(w * Math.PI * 2);
      if (mo.kind === 'orbit') { const c = V(mo.center ?? [0, 0, 0]); const d = home.clone().sub(c).applyAxisAngle(ax === 'y' ? up : ax === 'x' ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 0, 1), w); o.position.copy(c.add(d)).multiplyScalar(1 + apart * 0.9); }
    });
  };
  m.parts.forEach(make);
  return { group, components, facts: m.subtitle ?? '', update: (t, dt, apart) => { moves.forEach((f) => f(t, dt, apart)); twins.forEach((f) => f()); } };
}

export interface BuildOptions { style?: 'real' | 'hologram'; profile?: string; resolve?: (asset: string) => string | null }
/** Jarvis: one build at a time, so the material mode (real or ghost) set for it holds for all of its awaits. */
let queue: Promise<unknown> = Promise.resolve();
let APART = { tilts: [0.6, 0, 1.35], gains: [0.55, 1, 0.42] };
export function build(m: Manifest, o: BuildOptions = {}): Promise<Built> {
  const run = queue.then(() => {
    const profile = (PROFILES as Record<string, { material: string }>)[o.profile ?? 'real-v1'] ?? PROFILES['real-v1'];
    setMaterialMode(o.style === 'hologram' || profile.material === 'ghost' ? 'hologram' : 'real');
    const p = profile as { apartTilts?: number[]; apartGains?: number[] };
    APART = { tilts: p.apartTilts ?? [0.6, 0, 1.35], gains: p.apartGains ?? [0.55, 1, 0.42] };
    setResolver(o.resolve ?? (() => null));
    return buildNow(m);
  });
  queue = run.catch(() => undefined);
  return run;
}
async function buildNow(m: Manifest): Promise<Built> {
  switch (m.kind) {
    case 'surface': return surface(m);
    case 'solid': return solid(m);
    case 'formula': return formula(m);
    case 'model': return model(m);
    case 'scene': {
      // No shader reaches this page's own graphics context before it has compiled and kept to its time in the
      // sandbox: a worker with a context of its own, which can be ended at any moment (shaderTrial.ts).
      for (const p of m.parts) if (p.type === 'shader') { const src = shaderSources({ fragment: p.fragment!, vertex: p.vertex, uniforms: p.uniforms }); await trialShader(shaderKey(src.fragmentShader), src.fragmentShader, src.uniforms); }
      return scene(m);
    }
    default: throw new Error(`A ${String(m.kind)} is not in Jarvis's holograms.`);
  }
}
