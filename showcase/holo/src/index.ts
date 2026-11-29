// Jarvis's hologram renderer, loaded by the overlay page (desktop.html) as one ES module. It puts itself on
// window.Jarvis.holo and says so ('jarvis-holo-ready'), so host.js can tell the sidecar which build it is.
declare const HOLO_BUILD: string;

type Holo = { BUILD: string; gpu: () => string | null; [k: string]: unknown };
const w = window as unknown as { Jarvis?: { holo?: Holo } };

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

window.Jarvis = window.Jarvis ?? ({} as never);
w.Jarvis!.holo = { ...(w.Jarvis!.holo ?? {}), BUILD: HOLO_BUILD, gpu };
window.dispatchEvent(new Event('jarvis-holo-ready'));

declare global { interface Window { Jarvis: unknown } }
export {};
