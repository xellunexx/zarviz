// Entry point bundled by build-kit.mjs into showcase/holo/three-kit.js.
// Runs inside the strictly sandboxed holographic runtime iframe (zero network, zero Tauri access).
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import * as BufferGeometryUtils from 'three/examples/jsm/utils/BufferGeometryUtils.js';

window.THREE = THREE;
window.THREE_KIT = {
  THREE,
  OrbitControls,
  GLTFLoader,
  RoomEnvironment,
  EffectComposer,
  RenderPass,
  UnrealBloomPass,
  OutputPass,
  BufferGeometryUtils,
};
