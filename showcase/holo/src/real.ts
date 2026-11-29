// Ported from jarvis-live src/holograms/real.ts (working tree, 29 Nov 2026); Jarvis's changes are marked "Jarvis:".
// Holograms of real things: scanned organs, spacecraft, pictures, proteins, the Earth, and bodies
// that fall. They load first, so building them is asynchronous.
import * as THREE from 'three';
import type { Built, Component } from './build.ts';
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Manifest = any;
import { ghostMaterial, holoMaterial, materialMode } from './material.ts';

const V = (x: number, y: number, z: number) => new THREE.Vector3(x, y, z);
const line = (color: THREE.ColorRepresentation, opacity = 0.5) => new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthWrite: false });
// Jarvis: asset ids (asset:<sha256>…) become loadable URLs through the resolver build() was given (the sidecar sends
// the file paths beside the plan; the overlay turns them into asset-protocol URLs).
let RESOLVE: (asset: string) => string | null = () => null;
export const setResolver = (f: (asset: string) => string | null) => { RESOLVE = f; };
const asset = (url: string) => { const u = RESOLVE(url); return u ? u : (Promise.reject(new Error('This file is not known.')) as never); };
const base = () => String((globalThis as { __holoBase?: string }).__holoBase ?? './');
export const MAX_TRIANGLES = 2_000_000, MAX_TEXTURE = 4096;

// ── Scans and models ────────────────────────────────────────────────────────
const TISSUE: [RegExp, string][] = [
  [/vein|venous|vena/i, '#4f7dff'], [/arter|aort/i, '#ff4a4a'], [/right.*(?:ventric|atri)/i, '#5b86ff'], [/left.*(?:ventric|atri)/i, '#ff5a52'], [/septum|papillary|muscle/i, '#d9635a'], [/valve/i, '#ffe2a0'],
  [/bone|verteb|pelvi|sternum|rib|ilium|sacr|femur|tibia|patella|manubrium|skull/i, '#e9dfc7'], [/cartil|disk|menisc|ligament|tendon/i, '#bfe3df'], [/lung|bronch|lobe.*lung|pulmon/i, '#f3a0a6'], [/liver/i, '#b5563f'], [/kidney|renal|cortex.*kidney/i, '#c85a4a'],
  [/brain|gyrus|cerebr|nerve|spinal|cortex|nucleus|thalam|hippocamp/i, '#e8b7a8'], [/skin|epiderm/i, '#e7b48f'], [/eye|lens|cornea|retina|iris/i, '#8fd3ff'], [/lymph|spleen|thymus|tonsil/i, '#b48be0'], [/intestin|colon|duoden|ileum|jejun|stomach|rect/i, '#f0987a'], [/pancrea/i, '#f2c37c'], [/bladder|ureter|urethra/i, '#f3d36b'], [/uter|ovar|placent|prostat|mammary/i, '#f08fb0'], [/adipose|fat/i, '#f5d98a'],
];
const HUES = ['#67e8f9', '#818cf8', '#f0abfc', '#fda4af', '#fcd34d', '#86efac', '#7dd3fc', '#fdba74'];
const hash = (s: string) => [...s].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
const nice = (s: string) => s.replace(/^VH_[FM]_/i, '').replace(/[_.]+/g, ' ').replace(/\b(?:L|R)\b/g, (x) => (x === 'L' ? 'left' : 'right')).replace(/\s+\d*$/, '').replace(/(?:Shape|polySurface|mesh|geo)\d*/gi, '').trim().toLowerCase();

/** Names a 3D tool gives a piece when its maker gave none. */
const FILLER = /^(?:object|default|node|root|scene|group|material|untitled|sketchfab model|model|part|cube|sphere|plane)?\s*\d*$/i;

export async function model(m: Extract<Manifest, { kind: 'model' }>): Promise<Built> {
  // Jarvis: a machine or object is shown as it was made; scanned organs keep jarvis-live's tissue colours and beat.
  if (m.style !== 'anatomy' && materialMode() === 'real') return authored(m);
  const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js');
  const { mergeGeometries, mergeVertices } = await import('three/examples/jsm/utils/BufferGeometryUtils.js');
  const { DRACOLoader } = await import('three/examples/jsm/loaders/DRACOLoader.js');
  const { MeshoptDecoder } = await import('three/examples/jsm/libs/meshopt_decoder.module.js');
  const draco = new DRACOLoader().setDecoderPath(`${base()}decoders/`);
  const loader = new GLTFLoader().setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder);
  const group = new THREE.Group();
  const components: Component[] = [];
  const parts: { mesh: THREE.Mesh; name: string; center: THREE.Vector3; home: THREE.Vector3 }[] = [];
  const many = m.models.length > 3;
  for (const f of m.models) {
    const gltf = await loader.loadAsync(await asset(f.url));
    gltf.scene.updateMatrixWorld(true);
    const found: THREE.Mesh[] = [];
    gltf.scene.traverse((o) => { if ((o as THREE.Mesh).isMesh) found.push(o as THREE.Mesh); });
    // In a whole body an organ is one part: its name is the file's.
    const pieces: { geo: THREE.BufferGeometry; name: string; own: THREE.Color | undefined }[] = [];
    for (const src of found) {
      let geo = src.geometry.clone();
      for (const a of Object.keys(geo.attributes)) if (!['position', 'normal'].includes(a)) geo.deleteAttribute(a);
      geo.applyMatrix4(src.matrixWorld);
      if (!geo.attributes.normal) { geo = mergeVertices(geo); geo.computeVertexNormals(); }
      const old = Array.isArray(src.material) ? src.material[0] : src.material;
      // An exporter's filler name ("Object_2", "default", "node") says nothing: the piece is then called what the model is.
      const said = nice(src.name || src.parent?.name || f.name);
      pieces.push({ geo, name: said && !FILLER.test(said) ? said : f.name, own: (old as THREE.MeshStandardMaterial).color });
    }
    const whole = many && pieces.length > 1 ? mergeGeometries(pieces.map((x) => (x.geo.index ? x.geo.toNonIndexed() : x.geo))) : null;
    for (const { geo, name: partName, own } of whole ? [{ geo: whole, name: f.name.toLowerCase(), own: undefined }] : pieces) {
      const name = partName;
      const full = `${name} ${f.name}`;
      const tissue = TISSUE.find(([re]) => re.test(name))?.[1] ?? TISSUE.find(([re]) => re.test(full))?.[1];
      const color = m.style === 'anatomy' ? tissue ?? HUES[hash(name) % HUES.length] : own && own.getHSL({ h: 0, s: 0, l: 0 }).l < 0.97 && own.getHSL({ h: 0, s: 0, l: 0 }).l > 0.04 ? own : new THREE.Color('#8fcfe8');
      const outer = /\bskin\b/.test(full) && many;
      const inside = m.motion === 'heart' && /ventricle|atrium/.test(name);
      const mesh = new THREE.Mesh(geo, ghostMaterial(color, { opacity: outer ? 0.03 : inside ? 0.24 : m.style === 'anatomy' ? 0.5 : 0.42, rim: outer ? 0.22 : 0.45 }));
      geo.computeBoundingBox();
      const center = geo.boundingBox!.getCenter(V(0, 0, 0));
      // Its own middle is its origin, so it can beat and come apart.
      geo.translate(-center.x, -center.y, -center.z);
      mesh.position.copy(center);
      group.add(mesh);
      parts.push({ mesh, name, center, home: center.clone() });
    }
  }
  draco.dispose();
  if (!parts.length) throw new Error('This model is empty.');
  // Many parts of one tissue are told apart by a touch of their own colour.
  if (m.style === 'anatomy' && parts.length > 14) for (const p of parts) (p.mesh.material as THREE.ShaderMaterial).uniforms.uColor.value.lerp(new THREE.Color(HUES[hash(p.name) % HUES.length]), 0.38);
  const box = new THREE.Box3().setFromObject(group);
  const mid = box.getCenter(V(0, 0, 0));
  const size = box.getSize(V(0, 0, 0)).length();
  const seen = new Set<string>();
  parts.forEach((p, i) => {
    const first = !seen.has(p.name);
    seen.add(p.name);
    components.push({ id: `${p.name}-${i}`, label: p.name, object: p.mesh, anchor: V(0, 0, 0), always: first && (parts.length <= 8 || (m.motion === 'heart' && /ventricle|atrium/.test(p.name))) });
  });
  // What the analysis saw on it: each name stands at its own point of the model, whatever the pieces are called.
  for (const [i, k] of (m.marks ?? []).entries()) {
    const pin = new THREE.Object3D();
    pin.position.set(k.at[0], k.at[1], k.at[2]);
    group.add(pin);
    components.push({ id: `mark-${i}`, label: k.label, object: pin, anchor: V(0, 0, 0), always: true });
  }
  // A model that has been analysed is labelled by what was seen, not by its file's piece names.
  if (m.marks?.length) for (const c of components) if (!c.id.startsWith('mark-')) c.always = false;
  const find = (re: RegExp) => parts.find((p) => re.test(p.name));
  const blood = m.motion === 'heart' ? streams(group, find, size) : null;
  let phase = '';
  return { group, components, facts: m.subtitle ?? `${new Set(parts.map((p) => p.name)).size} named parts`, update: (t, dt, apart) => {
    for (const p of parts) p.mesh.position.copy(p.home).add(p.home.clone().sub(mid).multiplyScalar(apart * 0.9));
    if (m.motion === 'breathe') {
      const b = (1 - Math.cos(t * 1.4)) / 2; // about 13 breaths a minute
      for (const p of parts) if (/lung|lobe|segment|pulmon|bronch/.test(p.name) || parts.length < 12) p.mesh.scale.set(1 + b * 0.05, 1 + b * 0.06, 1 + b * 0.07);
      phase = b > 0.5 ? 'air in: the lungs are wide' : 'air out';
    }
    if (m.motion === 'heart') {
      const c = beat(t);
      for (const p of parts) if (/ventricle|septum|papillary/.test(p.name)) p.mesh.scale.setScalar(1 - 0.075 * c.ventricles); else if (/atri/.test(p.name)) p.mesh.scale.setScalar(1 - 0.07 * c.atria);
      for (const p of parts) if (/valve/.test(p.name)) { const open = /mitral|tricuspid/.test(p.name) ? !c.inVentricles : c.ejects; const u = (p.mesh.material as THREE.ShaderMaterial).uniforms; u.uOpacity.value += ((open ? 0.15 : 0.95) - u.uOpacity.value) * Math.min(1, dt * 10); }
      phase = c.phase;
      blood?.(dt, c, apart);
    }
  }, status: m.motion ? () => phase : undefined };
}

// One cycle at rest: 72 beats a minute, shown slowed.
const ATRIA = 0.125;
const VENTRICLES = 0.5;
const SHOWN = 0.36;
const ease = (x: number) => x * x * (3 - 2 * x);
function beat(t: number) {
  const c = ((t * SHOWN) / (60 / 72)) % 1;
  const inAtria = c < ATRIA;
  const inVentricles = c >= ATRIA && c < VENTRICLES;
  return {
    inVentricles, ejects: inVentricles && c > ATRIA + 0.04, atria: inAtria ? Math.sin((c / ATRIA) * Math.PI) : 0,
    ventricles: inVentricles ? ease(Math.min(1, ((c - ATRIA) / (VENTRICLES - ATRIA)) * 1.25)) : c >= VENTRICLES ? 1 - ease(Math.min(1, (c - VENTRICLES) / 0.38)) : 0,
    phase: inAtria ? 'atrial systole: the atria squeeze the last blood down' : inVentricles ? 'ventricular systole: to the lungs and to the body' : 'diastole: the heart rests and fills',
  };
}
function streams(group: THREE.Group, find: (re: RegExp) => { center: THREE.Vector3 } | undefined, size: number) {
  const at = (re: RegExp) => find(re)?.center;
  const ra = at(/right.*atri/); const rv = at(/right ventricle/); const la = at(/left.*atri/); const lv = at(/left ventricle/);
  const tri = at(/tricuspid/); const pul = at(/pulmonary valve/); const mit = at(/mitral/); const aor = at(/aortic valve/);
  if (!ra || !rv || !la || !lv || !tri || !pul || !mit || !aor) return null;
  const up = size * 0.28;
  const make = (color: string, inlet: THREE.Vector3[], a: THREE.Vector3, v1: THREE.Vector3, v: THREE.Vector3, v2: THREE.Vector3, out: THREE.Vector3[]) => inlet.map((from, k) => {
    const path = new THREE.CatmullRomCurve3([from, a, v1, v, v2, out[k % out.length]], false, 'centripetal');
    const near = (p: THREE.Vector3) => { let b = 0; let d = Infinity; for (let i = 0; i <= 200; i++) { const x = path.getPointAt(i / 200).distanceTo(p); if (x < d) { d = x; b = i / 200; } } return b; };
    const n = 80;
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
    const pts = new THREE.Points(geo, new THREE.PointsMaterial({ color, size: 0.3, transparent: true, opacity: 0.95, depthWrite: false }));
    pts.userData.opacity = 0.95;
    pts.frustumCulled = false;
    group.add(pts);
    return { path, pts, n, i1: near(v1), i2: near(v2), mid: near(v), s: Float32Array.from({ length: n }, () => Math.random()), lane: Array.from({ length: n }, () => V(0, 0, 0).randomDirection().multiplyScalar(Math.random() * size * 0.02)) };
  });
  const all = [
    ...make('#5b8cff', [ra.clone().add(V(0, up, 0)), ra.clone().add(V(0, -up * 0.9, 0))], ra, tri, rv, pul, [pul.clone().add(V(up * 0.5, up * 0.8, 0)), pul.clone().add(V(-up * 0.5, up * 0.8, 0))]),
    ...make('#ff5252', [la.clone().add(V(up * 0.8, up * 0.2, 0)), la.clone().add(V(-up * 0.8, up * 0.2, 0))], la, mit, lv, aor, [aor.clone().add(V(0, up * 1.1, 0))]),
  ];
  const p0 = V(0, 0, 0);
  return (dt: number, c: ReturnType<typeof beat>, apart: number) => {
    const inOpen = !c.inVentricles;
    for (const s of all) {
      s.pts.visible = apart < 0.3;
      const arr = s.pts.geometry.attributes.position as THREE.BufferAttribute;
      for (let i = 0; i < s.n; i++) {
        let x = s.s[i];
        const before = x;
        x += (x < s.i1 ? (inOpen ? 0.3 : 0.1) : x < s.i2 ? (x < s.mid ? 0.4 : inOpen ? 0.1 : c.ejects ? 1.1 : 0.02) : c.ejects ? 0.9 : 0.12) * dt * 0.75;
        if (!inOpen && before < s.i1 && x > s.i1 - 0.015) x = s.i1 - 0.015 - (i % 7) * 0.004;
        if (!c.ejects && before < s.i2 && x > s.i2 - 0.015) x = Math.min(x, s.i2 - 0.015 - (i % 9) * 0.008);
        if (x >= 1) x -= 1;
        s.s[i] = Math.max(0, x);
        s.path.getPointAt(s.s[i], p0);
        arr.setXYZ(i, p0.x + s.lane[i].x, p0.y + s.lane[i].y, p0.z + s.lane[i].z);
      }
      arr.needsUpdate = true;
    }
  };
}

// ── Formulas, set by KaTeX ──────────────────────────────────────────────────
/** The formula as points with a little depth. MathML, so the browser sets it with its own maths font. */
export async function latexPoints(tex: string): Promise<Float32Array> {
  const { default: katex } = await import('katex');
  const html = katex.renderToString(tex, { output: 'mathml', displayMode: true, throwOnError: true, trust: false, strict: 'ignore', maxExpand: 200 });
  const mathml = html.match(/<math[\s\S]*<\/math>/)![0].replace(/<annotation[\s\S]*?<\/annotation>/, '');
  const probe = document.createElement('div');
  probe.style.cssText = 'position:fixed;left:-9999px;top:0;font:90px "Cambria Math",Cambria,serif;white-space:nowrap';
  probe.innerHTML = mathml; // made by KaTeX, which escapes what it is given
  document.body.append(probe);
  const w = Math.min(2600, Math.ceil(probe.offsetWidth) + 60);
  const h = Math.min(900, Math.ceil(probe.offsetHeight) + 60);
  probe.remove();
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><foreignObject width="100%" height="100%"><div xmlns="http://www.w3.org/1999/xhtml" style="font:90px 'Cambria Math',Cambria,serif;color:#fff;padding:30px;white-space:nowrap">${mathml.replace('<math', '<math display="block"').replace(/display="block"\s+(.*?)display="block"/, 'display="block" $1')}</div></foreignObject></svg>`;
  const img = new Image();
  await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new Error('This formula cannot be drawn.')); img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`; });
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const g = c.getContext('2d', { willReadFrequently: true })!;
  g.drawImage(img, 0, 0);
  const px = g.getImageData(0, 0, w, h).data;
  const step = Math.max(1, Math.round(Math.sqrt((w * h) / 160_000)));
  const out: number[] = [];
  for (let y = 0; y < h; y += step) for (let x = 0; x < w; x += step) if (px[(y * w + x) * 4 + 3] > 110) out.push((x - w / 2) / 90, (h / 2 - y) / 90, (Math.random() - 0.5) * 0.14);
  if (out.length < 30) throw new Error('This formula cannot be drawn.');
  return new Float32Array(out);
}

// ── Jarvis: a model as it was made ───────────────────────────────────────────
/** A texture larger than MAX_TEXTURE on a side is drawn down before it reaches the graphics card. */
function shrink(tex: THREE.Texture) {
  const img = tex.image as { width?: number; height?: number } | undefined;
  if (!img?.width || !img.height) return;
  const s = MAX_TEXTURE / Math.max(img.width, img.height);
  if (s >= 1) return;
  const c = document.createElement('canvas');
  c.width = Math.round(img.width * s); c.height = Math.round(img.height * s);
  c.getContext('2d')!.drawImage(img as CanvasImageSource, 0, 0, c.width, c.height);
  tex.image = c;
  tex.needsUpdate = true;
}

/** A machine or an object (a found model, a Blender build): its materials, textures and animations kept, lit by the
 *  stage. jarvis-live drew every model as light in air (position and normal only); here it looks like what it is. */
async function authored(m: Extract<Manifest, { kind: 'model' }>): Promise<Built> {
  const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js');
  const { DRACOLoader } = await import('three/examples/jsm/loaders/DRACOLoader.js');
  const { MeshoptDecoder } = await import('three/examples/jsm/libs/meshopt_decoder.module.js');
  const draco = new DRACOLoader().setDecoderPath(`${base()}decoders/`);
  const loader = new GLTFLoader().setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder);
  const group = new THREE.Group();
  const mixers: THREE.AnimationMixer[] = [];
  const pieces: { o: THREE.Object3D; home: THREE.Vector3 }[] = [];
  let triangles = 0;
  try {
    for (const f of m.models) {
      const gltf = await loader.loadAsync(await asset(f.url));
      gltf.scene.traverse((o) => {
        const mesh = o as THREE.Mesh;
        if (!mesh.isMesh) return;
        const g = mesh.geometry;
        triangles += (g.index ? g.index.count : g.attributes.position.count) / 3;
        for (const mat of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) for (const v of Object.values(mat)) if ((v as THREE.Texture)?.isTexture) shrink(v as THREE.Texture);
      });
      if (triangles > MAX_TRIANGLES) throw new Error(`This model has ${(triangles / 1e6).toFixed(1)} million triangles; the most a card draws is ${MAX_TRIANGLES / 1e6} million.`);
      group.add(gltf.scene);
      if (gltf.animations.length) { const mixer = new THREE.AnimationMixer(gltf.scene); for (const clip of gltf.animations) mixer.clipAction(clip).play(); mixers.push(mixer); }
      for (const child of gltf.scene.children) pieces.push({ o: child, home: child.position.clone() });
    }
  } finally { draco.dispose(); }
  if (!pieces.length) throw new Error('This model is empty.');
  const mid = new THREE.Box3().setFromObject(group).getCenter(V(0, 0, 0));
  // Its named pieces become labels (a few at most); marks seen on it name points of it instead.
  const components: Component[] = [];
  const named = new Map<string, THREE.Object3D>();
  group.traverse((o) => { const n = nice(o.name || ''); if ((o as THREE.Mesh).isMesh && n && !FILLER.test(n) && !named.has(n) && named.size < 8) named.set(n, o); });
  for (const [n, o] of named) components.push({ id: n, label: n, object: o, anchor: V(0, 0, 0), always: !m.marks?.length && named.size <= 6 });
  for (const [i, k] of (m.marks ?? []).entries()) {
    const pin = new THREE.Object3D();
    pin.position.set(k.at[0], k.at[1], k.at[2]);
    group.add(pin);
    components.push({ id: `mark-${i}`, label: k.label, object: pin, anchor: V(0, 0, 0), always: true });
  }
  let last = 0;
  return {
    group, components, facts: m.subtitle ?? '', still: !mixers.length, backdrop: 'studio',
    update: (t, _dt, apart) => {
      const d = Math.max(0, t - last); last = t;
      for (const mx of mixers) mx.update(d);
      if (pieces.length > 1 && apart > 0.001) for (const p of pieces) p.o.position.copy(p.home).add(p.home.clone().sub(mid).multiplyScalar(apart * 0.9));
    },
    dispose: () => { for (const mx of mixers) mx.stopAllAction(); },
  };
}
