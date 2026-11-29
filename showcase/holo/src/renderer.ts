// One WebGL2 renderer for every hologram card (so many cards never run out of browser contexts), and the stages it
// draws. At most MAX_LIVE stages animate at once, the most recently touched; the others keep their last frame.
import * as THREE from 'three';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js';
import { DRACOLoader } from 'three/addons/loaders/DRACOLoader.js';
import { MeshoptDecoder } from 'three/addons/libs/meshopt_decoder.module.js';
import { createStage, type Built, type Size, type Spec, type Stage } from './stage.ts';

export const MAX_LIVE = 3;

export function createRenderer() {
  const canvas = document.createElement('canvas');
  const renderer = new THREE.WebGLRenderer({ canvas, antialias: false, alpha: false, preserveDrawingBuffer: false, powerPreference: 'high-performance' });
  renderer.setPixelRatio(1);
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  let env: THREE.Texture | null = null;
  const order: Stage[] = [];
  const host = {
    renderer,
    // The room environment the user's S63 viewer lights with, made once and shared.
    environment: () => (env ??= new THREE.PMREMGenerator(renderer).fromScene(new RoomEnvironment(), 0.04).texture),
    touch: (s: Stage) => { const i = order.indexOf(s); if (i >= 0) order.splice(i, 1); order.push(s); },
    live: (s: Stage) => order.indexOf(s) >= order.length - MAX_LIVE,
    forget: (s: Stage) => { const i = order.indexOf(s); if (i >= 0) order.splice(i, 1); },
  };
  return {
    stage: (spec: Spec, size: Size) => createStage(host, spec, size),
    info: () => ({ contexts: 1, geometries: renderer.info.memory.geometries, textures: renderer.info.memory.textures }),
    renderer,
  };
}

/** A model file (glTF or GLB) as it was authored: its materials, textures and animations kept. */
export async function glb(url: string): Promise<Built> {
  const draco = new DRACOLoader().setDecoderPath(new URL('./decoders/', import.meta.url).href);
  const loader = new GLTFLoader().setDRACOLoader(draco).setMeshoptDecoder(MeshoptDecoder);
  try {
    const gltf = await loader.loadAsync(url);
    const group = new THREE.Group();
    group.add(gltf.scene);
    const mixer = gltf.animations.length ? new THREE.AnimationMixer(gltf.scene) : null;
    for (const clip of gltf.animations) mixer!.clipAction(clip).play();
    let last = 0;
    return {
      group, components: [], facts: '',
      update: mixer ? (t) => { mixer.update(Math.max(0, t - last)); last = t; } : undefined,
      still: !mixer,
      dispose: () => mixer?.stopAllAction(),
    };
  } finally { draco.dispose(); }
}
