// One hologram on one card: its own scene, camera and post-processing, drawn by the shared renderer (renderer.ts) at
// the card's real pixel size. Profile real-v1 lights it like the user's S63 viewer: image-based light from a room
// environment, a key light with soft shadows, HDR with a gentle bloom, ACES, and exposure that follows the measured
// light. jarvis-live-stage reproduces what the user rated there. It renders only when something moves.
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { PROFILES } from '../shared/profiles.mjs';
import { measureFrame, nextExposure } from '../shared/checks.mjs';

export interface Component { id: string; label: string; object: THREE.Object3D; anchor: THREE.Vector3; always?: boolean; hidden?: () => boolean }
export interface Built {
  group: THREE.Group; components: Component[]; facts: string; backdrop?: 'studio' | 'space';
  update?: (t: number, dt: number, apart: number) => void; status?: () => string;
  face?: boolean; still?: boolean; dispose?: () => void; fit?: number;
}
export interface Spec { built: Built; profile: string; style: 'real' | 'hologram' }
export interface Size { w: number; h: number; dpr: number; k?: number }
export interface Host { renderer: THREE.WebGLRenderer; environment: () => THREE.Texture; touch: (s: Stage) => void; live: (s: Stage) => boolean; forget: (s: Stage) => void }
export interface Stage {
  draw: (t: number) => HTMLCanvasElement; resize: (w: number, h: number, dpr: number, k?: number) => void;
  orbit: (dx: number, dy: number) => void; zoom: (dy: number) => void; reset: () => void; setApart: (on: boolean) => void; pause: (on: boolean) => void;
  anchors: () => { id: string; text: string; x: number; y: number; visible: boolean }[];
  frames: (yaws: number[]) => Promise<ImageData[]>; frameMs: () => number; moving: () => boolean; killed: () => string | null;
  /** The backdrop's colour, for measuring what was drawn against it. */
  background: () => [number, number, number];
  exposure: () => number; dispose: () => void;
}

export const MAX_PIXELS = 2560 * 1600;
/** The buffer for a card w × h at zoom k on a dpr screen, never more than MAX_PIXELS. */
export function stageSize(w: number, h: number, k: number, dpr: number) {
  let pw = Math.max(1, Math.round(w * k * dpr)), ph = Math.max(1, Math.round(h * k * dpr));
  const s = Math.sqrt(MAX_PIXELS / (pw * ph));
  if (s < 1) { pw = Math.floor(pw * s); ph = Math.floor(ph * s); }
  return { pw, ph };
}

const FOV = 35, YAW = 0.6, PITCH = 0.35;
const disposeTree = (o: THREE.Object3D) => o.traverse((x) => {
  const m = x as THREE.Mesh;
  m.geometry?.dispose?.();
  for (const mat of Array.isArray(m.material) ? m.material : m.material ? [m.material] : []) {
    for (const v of Object.values(mat)) if (v && (v as THREE.Texture).isTexture) (v as THREE.Texture).dispose();
    mat.dispose();
  }
});

export function createStage(host: Host, spec: Spec, size: Size): Stage {
  const profile = (PROFILES as Record<string, (typeof PROFILES)['real-v1']>)[spec.profile] ?? PROFILES['real-v1'];
  const { renderer } = host, built = spec.built;
  const scene = new THREE.Scene();
  // A model stands on a studio grey (the user's own viewer); math and shaders stay in space.
  const backdrop = ((profile as { backdrop?: Record<string, [number, number, number]> }).backdrop?.[built.backdrop ?? 'space'] ?? [5, 8, 12]) as [number, number, number];
  scene.background = new THREE.Color(backdrop[0] / 255, backdrop[1] / 255, backdrop[2] / 255).convertSRGBToLinear();
  // Centred on its bounding sphere and fitted to the view.
  const box = new THREE.Box3().setFromObject(built.group);
  const sphere = box.isEmpty() ? new THREE.Sphere(new THREE.Vector3(), 1) : box.getBoundingSphere(new THREE.Sphere());
  const radius = Math.max(built.fit ?? sphere.radius, 1e-3);
  const pivot = new THREE.Group();
  built.group.position.sub(sphere.center);
  pivot.add(built.group);
  scene.add(pivot);
  const camera = new THREE.PerspectiveCamera(FOV, 1, radius / 200, radius * 200);
  // Fitted to its box, not its bounding sphere: a long engine with its exhausts fills the card instead of floating small.
  const half = box.isEmpty() ? new THREE.Vector3(1, 1, 1) : box.getSize(new THREE.Vector3()).multiplyScalar(0.5);
  const tanH = Math.tan(THREE.MathUtils.degToRad(FOV) / 2), wide = Math.max(half.x, half.z);
  const fitBox = (aspect: number) => Math.max(half.y / tanH, wide / (tanH * Math.max(aspect, 0.2))) + wide;
  let fitDist = built.fit ? (radius / Math.sin(THREE.MathUtils.degToRad(FOV) / 2)) * 1.08 : fitBox(size.w / Math.max(size.h, 1)) * 1.04;
  let yaw = YAW, pitch = PITCH, dist = fitDist;

  const extras: THREE.Object3D[] = [];
  const light = (profile as { light?: { key: number; env: number; fill?: number } }).light ?? { key: 2.4, env: 1 };
  if (profile.environment === 'room') { scene.environment = host.environment(); scene.environmentIntensity = light.env; }
  if (profile.shadows) {
    const key = new THREE.DirectionalLight(0xffffff, light.key);
    key.position.set(radius * 1.6, radius * 2.6, radius * 1.4);
    key.castShadow = true;
    const sc = key.shadow.camera as THREE.OrthographicCamera;
    sc.left = sc.bottom = -radius * 1.4; sc.right = sc.top = radius * 1.4; sc.near = radius * 0.05; sc.far = radius * 8;
    key.shadow.mapSize.set(2048, 2048); key.shadow.bias = -0.0004; key.shadow.normalBias = radius * 0.004; key.shadow.radius = 4;
    built.group.traverse((o) => { const m = o as THREE.Mesh; if (m.isMesh) { m.castShadow = true; m.receiveShadow = true; } });
    const ground = new THREE.Mesh(new THREE.CircleGeometry(radius * 3, 64), new THREE.ShadowMaterial({ opacity: 0.4 }));
    ground.rotation.x = -Math.PI / 2;
    ground.position.y = box.isEmpty() ? -radius : box.min.y - sphere.center.y - radius * 0.002;
    ground.receiveShadow = true;
    scene.add(key, key.target, ground);
    extras.push(ground);
  } else scene.add(new THREE.AmbientLight(0xffffff, 0.8));
  if (light.fill && built.backdrop === 'studio') scene.add(new THREE.HemisphereLight(0xffffff, 0x555d66, light.fill));

  // jarvis-live's light-in-air material and shader parts start unseen (uReveal 0) and appear over 0.8 s; their time runs.
  const reveals: { value: number }[] = [], times: { value: number }[] = [];
  built.group.traverse((o) => {
    const m = (o as THREE.Mesh).material;
    for (const mat of Array.isArray(m) ? m : m ? [m] : []) {
      const u = (mat as THREE.ShaderMaterial).uniforms;
      if (u?.uReveal && !reveals.includes(u.uReveal)) reveals.push(u.uReveal);
      if (u?.uTime && !times.includes(u.uTime)) times.push(u.uTime);
    }
  });
  let reveal = reveals.length ? 0 : 1;

  const target = new THREE.WebGLRenderTarget(2, 2, { type: THREE.HalfFloatType, samples: 4 });
  const composer = new EffectComposer(renderer, target);
  composer.setPixelRatio(1);
  const bloom = new UnrealBloomPass(new THREE.Vector2(256, 256), profile.bloom.strength, profile.bloom.radius, profile.bloom.threshold);
  const passes = [new RenderPass(scene, camera), bloom, new OutputPass()];
  for (const p of passes) composer.addPass(p);
  const snap = document.createElement('canvas');
  const snapCtx = snap.getContext('2d', { willReadFrequently: true })!;
  const probe = document.createElement('canvas'); probe.width = probe.height = 64;
  const probeCtx = probe.getContext('2d', { willReadFrequently: true })!;

  let w = 1, h = 1, pw = 1, ph = 1;
  let exposure = typeof profile.exposure === 'number' ? profile.exposure : 1, settling = profile.exposure === 'auto';
  let clock = 0, lastT = 0, paused = false, apart = 0, apartTo = 0, dirty = true, disposed = false;
  let lastInput = -1e9, lastFrame = 0, gapMs = 16, measuredMs: number | null = null, frames = 0;

  function resize(nw: number, nh: number, dpr: number, k = 1) {
    w = nw; h = nh;
    ({ pw, ph } = stageSize(nw, nh, k, dpr));
    if (snap.width !== pw || snap.height !== ph) { snap.width = pw; snap.height = ph; }
    composer.setSize(pw, ph);
    bloom.setSize(pw, ph);
    camera.aspect = pw / ph; camera.updateProjectionMatrix();
    dirty = true; host.touch(stage);
  }
  // Views laid out apart (one volume shader as three) spread sideways: the camera backs off with them.
  const spread = Number(built.group.userData.apartSpread ?? 0);
  const place = () => {
    const d = dist * (1 + apart * spread * 0.62);
    camera.position.set(d * Math.cos(pitch) * Math.sin(yaw), d * Math.sin(pitch), d * Math.cos(pitch) * Math.cos(yaw));
    camera.lookAt(0, 0, 0);
  };
  // Draws this stage into the shared canvas and copies it to its own, in the same task (the drawing buffer is not kept).
  function render() {
    for (const u of reveals) u.value = reveal;
    for (const u of times) u.value = clock;
    place();
    renderer.setSize(pw, ph, false);
    renderer.toneMappingExposure = exposure;
    composer.render();
    snapCtx.drawImage(renderer.domElement, 0, 0);
  }
  const animates = () => !!built.update && !built.still && !paused;
  const moving = () => !disposed && (animates() || reveal < 1 || performance.now() - lastInput < 400 || settling || Math.abs(apartTo - apart) > 0.002);

  function draw(t: number) {
    if (disposed || document.hidden) return snap;
    if (!dirty && !(host.live(stage) && moving())) return snap;
    const dt = Math.min(0.1, Math.max(0, t - lastT)); lastT = t;
    if (!paused) clock += dt;
    reveal = Math.min(1, reveal + dt / 0.8);
    apart += (apartTo - apart) * Math.min(1, dt * 6);
    built.update?.(clock, dt, apart);
    render();
    const now = performance.now();
    if (lastFrame) gapMs = gapMs * 0.9 + (now - lastFrame) * 0.1;
    lastFrame = now; dirty = false;
    // Exposure follows the light of what is drawn, measured every 15 frames on a 64 × 64 copy.
    if (profile.exposure === 'auto' && ++frames % 15 === 0) {
      probeCtx.drawImage(snap, 0, 0, 64, 64);
      const m = measureFrame(probeCtx.getImageData(0, 0, 64, 64), { background: backdrop });
      if (m.coverage >= 0.02) { /* measured against this stage's backdrop */ const next = nextExposure(exposure, m.mean); settling = Math.abs(next - exposure) > 0.002; exposure = next; } else settling = false;
    }
    return snap;
  }

  const stage: Stage = {
    draw, resize, moving, exposure: () => exposure, killed: () => null, background: () => backdrop,
    orbit(dx, dy) {
      yaw -= (2 * Math.PI * dx) / Math.max(h, 1);
      pitch = Math.max(-1.4, Math.min(1.4, pitch + (2 * Math.PI * dy) / Math.max(h, 1)));
      lastInput = performance.now(); dirty = true; host.touch(stage);
    },
    zoom(dy) { dist = Math.max(fitDist * 0.35, Math.min(fitDist * 3, dist * Math.exp(dy * 0.0015))); lastInput = performance.now(); dirty = true; host.touch(stage); },
    reset() { yaw = YAW; pitch = PITCH; dist = fitDist; dirty = true; host.touch(stage); },
    setApart(on) { apartTo = on ? 1 : 0; dirty = true; host.touch(stage); },
    pause(on) { paused = on; dirty = true; },
    anchors() {
      place(); camera.updateMatrixWorld(); scene.updateMatrixWorld();
      return built.components.map((c) => {
        const p = c.anchor.clone().applyMatrix4(c.object.matrixWorld).project(camera);
        return { id: c.id, text: c.label, x: ((p.x + 1) / 2) * w, y: ((1 - p.y) / 2) * h, visible: p.z < 1 && Math.abs(p.x) <= 1.05 && Math.abs(p.y) <= 1.05 && !c.hidden?.() };
      });
    },
    // Hidden renders from set turns (added to the current one), read back for the checks and the maker's look.
    async frames(yaws) {
      const keep = yaw, gl = renderer.getContext(), out: ImageData[] = [];
      reveal = 1; // checked as it will stand, not halfway through appearing
      built.update?.(clock, 0, apart);
      const t0 = performance.now();
      for (let i = 0; i < 3; i++) render();
      gl.finish();
      measuredMs = (performance.now() - t0) / 3;
      for (const y of yaws) { yaw = keep + y; render(); out.push(snapCtx.getImageData(0, 0, pw, ph)); }
      yaw = keep; dirty = true;
      return out;
    },
    frameMs: () => measuredMs ?? gapMs,
    dispose() {
      if (disposed) return;
      disposed = true;
      host.forget(stage);
      built.dispose?.();
      disposeTree(built.group);
      for (const e of extras) disposeTree(e);
      // A light's shadow map is a render target of its own: freed with the light, not with any material.
      scene.traverse((o) => (o as THREE.DirectionalLight).shadow?.dispose?.());
      for (const p of passes) (p as { dispose?: () => void }).dispose?.();
      composer.dispose();
      target.dispose();
    },
  };
  resize(size.w, size.h, size.dpr, size.k ?? 1);
  return stage;
}
