// Jarvis's hologram renderer, loaded by the overlay page (desktop.html) as one ES module. It puts itself on
// window.Jarvis.holo and says so ('jarvis-holo-ready'), so host.js can tell the sidecar which build it is.
import * as THREE from 'three';
import { createRenderer, glb, MAX_LIVE } from './renderer.ts';
import { MAX_PIXELS, stageSize } from './stage.ts';
import { frameVerdict, measureFrame } from '../shared/checks.mjs';

declare const HOLO_BUILD: string;

/** The graphics card WebGL2 runs on here (a laptop may pick its weaker one). */
function gpu(): string | null {
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (!gl) return null;
    const info = gl.getExtension('WEBGL_debug_renderer_info');
    const name = String(info ? gl.getParameter(info.UNMASKED_RENDERER_WEBGL) : gl.getParameter(gl.RENDERER));
    gl.getExtension('WEBGL_lose_context')?.loseContext();
    return name;
  } catch { return null; }
}

const w = window as unknown as { Jarvis?: Record<string, unknown> };
w.Jarvis = w.Jarvis ?? {};
window.Jarvis.holo = {
  ...((w.Jarvis.holo as object) ?? {}),
  BUILD: HOLO_BUILD, gpu, THREE,
  createRenderer, glb, stageSize, MAX_PIXELS, MAX_LIVE, measureFrame, frameVerdict,
};
window.dispatchEvent(new Event('jarvis-holo-ready'));

declare global { interface Window { Jarvis: { holo?: unknown; [k: string]: unknown } } }
export {};
