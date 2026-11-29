// Ported from jarvis-live src/holograms/shaderTrial.ts (working tree, 29 Nov 2026); Jarvis's changes are marked "Jarvis:".
// The sandbox a shader passes before the map's own graphics context ever sees it, and the list of the ones
// that were taken off the map.
//
// A shader cannot read the page, but it can be slow enough to freeze every frame. So it is first compiled
// and run somewhere it can do no harm: a worker thread with a drawing surface of its own, which the page
// does not wait on and can end at any moment. It is run at one pixel, then sixteen by sixteen, then 256 by
// 256, and each step is taken only if the step before says the next one is safe; the last step says what a
// frame on the map would cost. No answer in six seconds: the worker is ended and the shader refused.
//
// The kill switch has three hands: this trial (before it is shown), the watchdog on the stage (while it is
// shown: build.ts), and the memory of what was killed (so a plan that is sent again does not come back).
const TRIAL_MS = 6000;
/** One 256 x 256 frame may cost this much; a hologram on the map covers a few times that many pixels. */
export const FRAME_MS = 12;
const KILLED = 'jarvis:shaders-killed';

/** What three.js puts before a fragment shader on WebGL2, so the trial compiles exactly what the map would. */
const PREFIX = `#version 300 es
#define varying in
layout(location = 0) out highp vec4 pc_fragColor;
#define gl_FragColor pc_fragColor
#define gl_FragDepthEXT gl_FragDepth
#define texture2D texture
#define textureCube texture
precision highp float; precision highp int;
uniform mat4 viewMatrix; uniform vec3 cameraPosition; uniform bool isOrthographic;
`;
const WORKER = `
self.onmessage = (e) => {
  const { fragment, uniforms, frameMs } = e.data;
  try {
    const canvas = new OffscreenCanvas(256, 256);
    const gl = canvas.getContext('webgl2', { antialias: false });
    if (!gl) { postMessage({ ok: true, ms: null }); return; }
    const compile = (type, src) => {
      const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error('The shader did not compile: ' + String(gl.getShaderInfoLog(s) || 'no reason given').replace(/\\u0000/g, '').trim().slice(0, 600));
      return s;
    };
    // A pane that stands for the front of a ball: every pixel gets a point on it, as a volume's shape would give.
    const vs = compile(gl.VERTEX_SHADER, '#version 300 es\\nin vec2 a; out vec2 vUv; out vec3 vPosition; out vec3 vWorld; out vec3 vNormal;\\nvoid main(){ vUv = a * 0.5 + 0.5; vec3 p = vec3(a * 0.5, sqrt(max(0.0, 0.25 - dot(a * 0.5, a * 0.5)))); vPosition = p; vWorld = p * 4.0; vNormal = normalize(p + vec3(0.0, 0.0, 0.0001)); gl_Position = vec4(a, 0.0, 1.0); }');
    const program = (fsrc, what) => {
      const p = gl.createProgram(); gl.attachShader(p, vs); gl.attachShader(p, compile(gl.FRAGMENT_SHADER, fsrc)); gl.linkProgram(p);
      if (!gl.getProgramParameter(p, gl.LINK_STATUS)) throw new Error('The ' + what + ' did not link: ' + String(gl.getProgramInfoLog(p) || '').trim().slice(0, 400));
      return p;
    };
    const prog = program(fragment, 'shader');
    // The same draw with a shader that does nothing. The graphics card is shared with the map, and every draw
    // here waits behind the map's own frames: on a 4K screen that wait was read as "one pixel took 11.8 ms" for
    // a shader whose pixel costs a fraction of a millisecond. What a draw costs here whatever it draws is not
    // the shader's doing, so it is measured too and taken off.
    const empty = program('#version 300 es\\nprecision highp float;\\nlayout(location = 0) out highp vec4 pc_fragColor;\\nvoid main() { pc_fragColor = vec4(0.0); }', 'empty shader');
    gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    gl.useProgram(prog);
    const u = (n) => gl.getUniformLocation(prog, n);
    gl.uniform1f(u('uTime'), 4); gl.uniform1f(u('uReveal'), 1); gl.uniform3f(u('uCamLocal'), 0.4, 0.3, 2.2); gl.uniform2f(u('uSize'), 720, 720); gl.uniform3f(u('cameraPosition'), 1.6, 1.2, 8.8);
    for (const [n, v] of Object.entries(uniforms || {})) { const l = u(n); if (!l) continue; if (typeof v === 'number') gl.uniform1f(l, v); else if (v.length === 2) gl.uniform2fv(l, v); else if (v.length === 3) gl.uniform3fv(l, v); else gl.uniform4fv(l, v); }
    const px = new Uint8Array(4);
    const once = (p, size) => {
      gl.useProgram(p); const at = gl.getAttribLocation(p, 'a'); gl.enableVertexAttribArray(at); gl.vertexAttribPointer(at, 2, gl.FLOAT, false, 0, 0);
      const t0 = performance.now(); gl.viewport(0, 0, size, size); gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4); gl.finish(); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
      return performance.now() - t0;
    };
    // A draw's own cost: the fastest of five, less the fastest of five of the empty shader, taken in turns. The
    // first draws after a program is made are slow for reasons of their own (measured: 2.5 ms against 0.8 ms a
    // moment later) and one wait for the shared card is not the shader's either; the fastest is the shader.
    // Any one draw of the shader over a quarter of a second is a runaway whatever else is going on (waiting for
    // the map never cost more than a few milliseconds): it is refused at once and not drawn again, so a slow
    // shader holds the card for one draw, not eleven.
    const runaway = (size) => { const t = once(prog, size); if (t > 250) throw new Error('It is far too slow to show: ' + (size === 1 ? 'one pixel' : 'a ' + size + ' x ' + size + ' frame') + ' took ' + t.toFixed(0) + ' ms. Fewer loop turns.'); return t; };
    const time = (size) => {
      runaway(size); once(empty, size);
      let mine = Infinity, base = Infinity;
      for (let i = 0; i < 5; i++) { mine = Math.min(mine, runaway(size)); base = Math.min(base, once(empty, size)); }
      return Math.max(0, mine - base);
    };
    runaway(1);
    // Each step is taken only if the one before says it is safe: 256 times the pixels must still fit in two seconds.
    let t = time(1);
    if (t * 256 > 2000) throw new Error('It is far too slow to show: one pixel took ' + t.toFixed(1) + ' ms. Fewer loop turns.');
    t = time(16);
    if (t * 256 > 2000) throw new Error('It is far too slow to show: a 16 x 16 frame took ' + t.toFixed(1) + ' ms. Fewer loop turns.');
    t = time(256);
    if (t > frameMs) throw new Error('It is too slow to show: a 256 x 256 frame took ' + t.toFixed(1) + ' ms and the most allowed is ' + frameMs + '. Fewer steps in its loops, or cheaper work in each step.');
    postMessage({ ok: true, ms: Math.round(t * 10) / 10 });
  } catch (err) { postMessage({ ok: false, error: String(err && err.message || err) }); }
};`;

const passed = new Map<string, number | null>();
const read = (): string[] => { try { return JSON.parse(localStorage.getItem(KILLED) ?? '[]'); } catch { return []; } };
/** Shaders the watchdog took off the map on this computer: they do not come back as they were. */
export const wasKilled = (key: string) => read().includes(key);
export function markKilled(key: string) { try { localStorage.setItem(KILLED, JSON.stringify([...read().filter((k) => k !== key), key].slice(-60))); } catch { /* no storage: the session still remembers */ } passed.delete(key); }
/** Forget what was killed: the user's own undo for the kill switch. */
export function forgiveKilled() { try { localStorage.removeItem(KILLED); } catch { /* nothing to forget */ } }

/** Try a fragment shader in the sandbox. Resolves to what a 256 x 256 frame cost (null: nowhere to measure it);
 *  throws, in words its maker can act on, when it does not compile, is too slow, or does not come back. */
export async function trialShader(key: string, fragment: string, uniforms: Record<string, number | number[]>): Promise<number | null> {
  if (wasKilled(key)) throw new Error('This shader was taken off the map before, for making every frame slow. Change it before sending it again.');
  if (passed.has(key)) return passed.get(key)!;
  if (typeof Worker === 'undefined' || typeof OffscreenCanvas === 'undefined') return null;
  const url = URL.createObjectURL(new Blob([WORKER], { type: 'text/javascript' }));
  const worker = new Worker(url);
  try {
    const result = await new Promise<{ ok: boolean; ms?: number | null; error?: string }>((resolve) => {
      const timer = setTimeout(() => resolve({ ok: false, error: `It did not finish a tiny trial frame in ${TRIAL_MS / 1000} seconds and was stopped. It loops too long.` }), TRIAL_MS);
      worker.onmessage = (e) => { clearTimeout(timer); resolve(e.data); };
      worker.onerror = (e) => { clearTimeout(timer); resolve({ ok: false, error: `The trial could not run: ${e.message}` }); };
      worker.postMessage({ fragment: PREFIX + fragment, uniforms, frameMs: FRAME_MS });
    });
    if (!result.ok) throw new Error(result.error);
    passed.set(key, result.ms ?? null);
    return result.ms ?? null;
  } finally { worker.terminate(); URL.revokeObjectURL(url); }
}
