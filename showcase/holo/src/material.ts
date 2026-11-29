// Ported from jarvis-live src/holograms/material.ts (working tree, 29 Nov 2026); Jarvis's changes are marked "Jarvis:".
import * as THREE from 'three';

// Light drawn in air: a faint body, a bright rim, and a grain that lets it appear and dissolve.
// Colours stay under the map's bloom threshold, so nothing washes out.
const VERT = /* glsl */ `
varying vec3 vN; varying vec3 vP; varying vec3 vL; varying vec3 vC;
void main() {
  vec4 p = vec4(position, 1.0); vec3 n = normal; vC = vec3(1.0);
  #ifdef USE_INSTANCING
    p = instanceMatrix * p; n = mat3(instanceMatrix) * n;
  #endif
  #ifdef USE_INSTANCING_COLOR
    vC = instanceColor;
  #endif
  vL = p.xyz;
  vec4 w = modelMatrix * p; vP = w.xyz; vN = normalize(mat3(modelMatrix) * n);
  gl_Position = projectionMatrix * viewMatrix * w;
}`;
const FRAG = /* glsl */ `
uniform vec3 uColor; uniform float uOpacity, uRim, uReveal, uTime, uHi, uSolid, uHatch, uDim; uniform vec4 uClip;
varying vec3 vN; varying vec3 vP; varying vec3 vL; varying vec3 vC;
float h(vec3 p) { p = fract(p * 0.3183 + 0.1); p *= 17.0; return fract(p.x * p.y * p.z * (p.x + p.y + p.z)); }
float ns(vec3 x) { vec3 i = floor(x), f = fract(x); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(h(i), h(i + vec3(1,0,0)), f.x), mix(h(i + vec3(0,1,0)), h(i + vec3(1,1,0)), f.x), f.y),
             mix(mix(h(i + vec3(0,0,1)), h(i + vec3(1,0,1)), f.x), mix(h(i + vec3(0,1,1)), h(i + vec3(1,1,1)), f.x), f.y), f.z); }
void main() {
  float g = ns(vL * 9.0);
  if (g > uReveal * 1.05) discard;
  // A cut through the model (section view): what is past the plane is not drawn.
  if (length(uClip.xyz) > 0.5 && dot(vP, uClip.xyz) > uClip.w) discard;
  // Guessed things are hatched: the eye sees at once that they are not known.
  if (uHatch > 0.0 && fract((vP.x + vP.y * 0.7 + vP.z * 0.4) * 9.0) < uHatch) discard;
  vec3 v = normalize(cameraPosition - vP);
  float nv = abs(dot(normalize(vN), v));
  float rim = pow(1.0 - nv, 2.0);
  vec3 c = uColor * vC;
  vec3 col = c * (0.22 + 0.5 * nv) + c * rim * 0.75;
  // Solid things are lit: a key light from above, a cool fill, a soft gleam. Creases stay dark.
  if (uSolid > 0.0) {
    vec3 nn = normalize(vN); nn = dot(nn, v) < 0.0 ? -nn : nn;
    vec3 key = normalize(vec3(-0.45, 0.75, 0.65)); float kd = max(0.0, dot(nn, key));
    float fill = max(0.0, dot(nn, normalize(vec3(0.8, -0.2, 0.4))));
    float gleam = pow(max(0.0, dot(nn, normalize(key + v))), 36.0);
    vec3 lit = c * (0.09 + 0.62 * kd + 0.16 * nv * nv) + vec3(0.12, 0.3, 0.5) * c * fill * 0.6 + vec3(0.75, 0.9, 1.0) * gleam * 0.28 + mix(c, vec3(0.45, 0.8, 1.0), 0.6) * rim * 0.4;
    col = mix(col, min(lit, vec3(0.7)), uSolid);
  }
  float edge = (1.0 - smoothstep(0.0, 0.08, uReveal * 1.05 - g)) * step(uReveal, 0.99);
  col += vec3(0.5, 0.8, 0.9) * edge * 0.5;
  col += c * uHi * 0.35;
  float scan = 1.0 - (0.06 - 0.05 * uSolid) * (0.5 - 0.5 * sin(vP.y * 9.0 - uTime * 3.0));
  float a = clamp(uOpacity * (0.55 + 0.45 * nv) + rim * uRim + edge * 0.5 + uHi * 0.2, 0.0, 1.0);
  gl_FragColor = vec4(min(col * scan, vec3(0.86)) * (1.0 - uDim * 0.75), a * (1.0 - uDim * 0.7));
}`;

// Jarvis: one switch for every kind. Style real (the default) draws parts as physical material lit by the stage;
// style hologram (or a look rated under jarvis-live-stage) draws them as jarvis-live's light in air.
let MODE: 'real' | 'hologram' = 'real';
export const setMaterialMode = (m: 'real' | 'hologram') => { MODE = m; };
export const materialMode = () => MODE;
export function holoMaterial(color: THREE.ColorRepresentation, o: { opacity?: number; rim?: number; solid?: number; depthWrite?: boolean; side?: THREE.Side } = {}) {
  return MODE === 'real' ? realMaterial(color, o) : ghostMaterial(color, o);
}
/** A see-through layer (skin over organs, glass) stays see-through; everything else is solid. */
function realMaterial(color: THREE.ColorRepresentation, { opacity = 0.35, solid = 0, side = THREE.DoubleSide as THREE.Side } = {}) {
  const see = opacity < 0.25 && !solid;
  return new THREE.MeshPhysicalMaterial({ color, roughness: 0.42, metalness: 0.05, clearcoat: 0.25, clearcoatRoughness: 0.4, transparent: see, opacity: see ? Math.min(1, opacity * 2.5) : 1, depthWrite: !see, side });
}
export function ghostMaterial(color: THREE.ColorRepresentation, { opacity = 0.35, rim = 0.6, solid = 0, depthWrite = false, side = THREE.DoubleSide as THREE.Side } = {}) {
  return new THREE.ShaderMaterial({
    uniforms: { uColor: { value: new THREE.Color(color) }, uOpacity: { value: opacity }, uRim: { value: rim }, uReveal: { value: 0 }, uTime: { value: 0 }, uHi: { value: 0 }, uSolid: { value: solid }, uHatch: { value: 0 }, uDim: { value: 0 }, uClip: { value: new THREE.Vector4(0, 0, 0, 0) } },
    vertexShader: VERT, fragmentShader: FRAG, transparent: true, depthWrite, side,
  });
}

/** Points that gather into place (uK 0 to 1) from where they were. */
export function gatherPoints(target: Float32Array, color: Float32Array, size: number, dpr: number, from: THREE.Vector3) {
  const n = target.length / 3;
  const start = new Float32Array(n * 3);
  const seed = new Float32Array(n);
  const v = new THREE.Vector3();
  for (let i = 0; i < n; i++) {
    v.randomDirection().multiplyScalar(0.15 + Math.random() * 0.5).add(from);
    start.set([v.x, v.y, v.z], i * 3);
    seed[i] = Math.random();
  }
  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.BufferAttribute(target, 3));
  geo.setAttribute('aStart', new THREE.BufferAttribute(start, 3));
  geo.setAttribute('aSeed', new THREE.BufferAttribute(seed, 1));
  geo.setAttribute('aColor', new THREE.BufferAttribute(color, 3));
  const mat = new THREE.ShaderMaterial({
    uniforms: { uK: { value: 0 }, uFade: { value: 1 }, uTime: { value: 0 }, uSize: { value: size * dpr } },
    vertexShader: /* glsl */ `attribute vec3 aStart, aColor; attribute float aSeed; uniform float uK, uTime, uSize; varying vec3 vC;
      void main() { float k = smoothstep(aSeed * 0.45, aSeed * 0.45 + 0.55, uK); vec3 p = mix(aStart, position, k);
      float s = sin(k * 3.14159); p += vec3(sin(aSeed * 60.0 + uTime * 2.0), cos(aSeed * 80.0 + uTime * 1.7), sin(aSeed * 40.0 - uTime)) * 0.22 * s;
      vC = aColor; vec4 m = modelViewMatrix * vec4(p, 1.0); gl_Position = projectionMatrix * m; gl_PointSize = uSize * 60.0 / -m.z; }`,
    fragmentShader: /* glsl */ `uniform float uFade; varying vec3 vC; void main() { float r = length(gl_PointCoord - 0.5); gl_FragColor = vec4(min(vC, vec3(0.8)), smoothstep(0.5, 0.1, r) * uFade); }`,
    transparent: true, depthWrite: false,
  });
  const points = new THREE.Points(geo, mat);
  points.frustumCulled = false;
  return { points, mat };
}
