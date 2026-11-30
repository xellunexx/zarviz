// Jarvis HoloStage: floating, frameless/dockable 3D holographic viewport over the transparent desktop.
// Hosts WebGL2/Three.js scenes inside a strictly sandboxed opaque-origin iframe (`sandbox="allow-scripts"`,
// zero `allow-same-origin`, zero Tauri IPC access, zero network access) and exposes Stark-HUD controls
// (Hologram/X-Ray/Wire/Cinematic modes, Explode, Cross-Section Slice, live scene params, Webcam/Cursor Depth Parallax).
// API: Jarvis.holoStage.{ spawn, update, close, snapshot, clear, busy, onEvent }
// Hit-testing: Jarvis.holoHit(x, y), Jarvis.holoRects()
(() => {
  const R = window.Jarvis;
  if (!R || typeof document === 'undefined') return;

  const CSS = `
.hs { --bg: rgba(4, 15, 18, 0.86); --bg-hi: rgba(7, 24, 28, 0.94); --ink: #e8fffa; --dim: #8ab8b0; --acc: #78ffe2;
  --line: rgba(120, 255, 226, 0.32); --line-hi: rgba(120, 255, 226, 0.72);
  position: fixed; z-index: 6; display: flex; flex-direction: column; box-sizing: border-box;
  font: 500 11px/1.35 "Martian Mono", ui-monospace, Menlo, monospace; color: var(--ink);
  border: 1px solid var(--line); background: var(--bg); backdrop-filter: blur(8px);
  box-shadow: 0 0 28px rgba(120, 255, 226, 0.14), 0 18px 46px rgba(0, 0, 0, 0.45);
  border-radius: 4px; overflow: hidden; pointer-events: auto; user-select: none;
  opacity: 0; transform: scale(0.95); transition: opacity .22s ease, transform .24s cubic-bezier(.2,.8,.2,1), background .2s ease, border-color .2s ease; }
.hs.on { opacity: var(--jarvis-opacity, 1); transform: none; }
.hs.drag, .hs.sizing { transition: none; }
/* Floating frameless hologram: melts chrome away so the 3D object floats naked over the desktop */
.hs.floating { background: transparent; border-color: transparent; box-shadow: none; backdrop-filter: none; }
.hs.floating:hover { border-color: rgba(120, 255, 226, 0.22); }
.hs.floating .hs-bar { opacity: 0; background: rgba(4, 15, 18, 0.82); border-bottom-color: rgba(120, 255, 226, 0.24); transition: opacity .18s ease; }
.hs.floating:hover .hs-bar, .hs.floating.ctrl-open .hs-bar, .hs.floating.drag .hs-bar { opacity: 1; }
.hs.floating .hs-dock { opacity: 0; transition: opacity .18s ease; }
.hs.floating:hover .hs-dock, .hs.floating.ctrl-open .hs-dock { opacity: 1; }
.hs.void { background: radial-gradient(circle at 50% 50%, rgba(5, 12, 20, 0.94), rgba(2, 5, 10, 0.98)); }

.hs-bar { position: relative; z-index: 3; display: flex; align-items: center; gap: 6px; padding: 6px 8px 6px 10px;
  border-bottom: 1px solid rgba(120, 255, 226, 0.16); background: var(--bg-hi); cursor: grab; touch-action: none; }
.hs.drag .hs-bar { cursor: grabbing; }
.hs-dot { width: 7px; height: 7px; border-radius: 50%; background: var(--acc); box-shadow: 0 0 8px var(--acc); flex: none; }
.hs-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  font-size: 11px; letter-spacing: 0.06em; text-transform: uppercase; color: var(--ink); }
.hs-modes { display: flex; gap: 2px; background: rgba(0, 0, 0, 0.35); padding: 2px; border-radius: 3px; border: 1px solid rgba(120, 255, 226, 0.16); }
.hs-btn { all: unset; cursor: pointer; padding: 3px 6px; border-radius: 2px; font-size: 10px; letter-spacing: 0.04em;
  color: var(--dim); transition: background .12s, color .12s; white-space: nowrap; }
.hs-btn:hover { color: var(--ink); background: rgba(120, 255, 226, 0.12); }
.hs-btn.on { color: #03221f; background: var(--acc); font-weight: 700; }
.hs-ico { all: unset; cursor: pointer; width: 22px; height: 22px; display: grid; place-items: center; border-radius: 2px;
  color: var(--dim); font-size: 12px; transition: background .12s, color .12s; flex: none; }
.hs-ico:hover { color: var(--ink); background: rgba(120, 255, 226, 0.14); }
.hs-ico.on { color: #03221f; background: var(--acc); }

.hs-view { position: relative; flex: 1; min-height: 120px; width: 100%; overflow: hidden; }
.hs-frame { position: absolute; inset: 0; width: 100%; height: 100%; border: 0; background: transparent; display: block; }
.hs-loader { position: absolute; inset: 0; display: grid; place-items: center; pointer-events: none;
  background: radial-gradient(circle, rgba(120,255,226,0.08), transparent 65%); color: var(--acc);
  font-size: 11px; letter-spacing: 0.12em; text-transform: uppercase; opacity: 0; transition: opacity .2s; }
.hs-loader.on { opacity: 1; }
.hs-caption { position: absolute; left: 12px; right: 12px; bottom: 10px; pointer-events: none; text-align: center;
  color: var(--ink); font-size: 11px; text-shadow: 0 1px 6px rgba(0, 0, 0, 0.9); z-index: 2; }

.hs-dock { position: relative; z-index: 3; display: flex; flex-wrap: wrap; align-items: center; gap: 10px;
  padding: 6px 10px; background: rgba(4, 15, 18, 0.86); border-top: 1px solid rgba(120, 255, 226, 0.16); }
.hs-dock.hide { display: none; }
.hs-ctrl { display: flex; align-items: center; gap: 5px; font-size: 10px; color: var(--dim); }
.hs-ctrl input[type="range"] { width: 76px; accent-color: var(--acc); cursor: pointer; }
.hs-ctrl input[type="checkbox"] { accent-color: var(--acc); cursor: pointer; }
.hs-ctrl select { background: #061b1e; color: var(--ink); border: 1px solid var(--line); border-radius: 2px; font: inherit; font-size: 10px; padding: 1px 3px; }
.hs-grip { position: absolute; right: 0; bottom: 0; width: 16px; height: 16px; cursor: nwse-resize; z-index: 4;
  background: linear-gradient(135deg, transparent 50%, rgba(120, 255, 226, 0.45) 50%, rgba(120, 255, 226, 0.45) 62%, transparent 62%, transparent 74%, rgba(120, 255, 226, 0.72) 74%); }
`;

  const styleEl = document.createElement('style');
  styleEl.textContent = CSS;
  document.head.appendChild(styleEl);

  const RUNTIME_CSS = `
html, body { margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden; background: transparent; user-select: none; }
#gl { position: fixed; inset: 0; width: 100%; height: 100%; display: block; touch-action: none; cursor: grab; }
#gl:active { cursor: grabbing; }
#labels { position: fixed; inset: 0; pointer-events: none; overflow: hidden; }
.hlab { position: absolute; left: 0; top: 0; display: inline-flex; align-items: center; gap: 5px;
  padding: 2px 7px 2px 5px; margin-left: 8px; margin-top: -11px; border-radius: 2px;
  background: rgba(4, 16, 20, 0.82); border: 1px solid var(--c, #78ffe2);
  color: #e8fffa; font: 600 10px/1.25 ui-monospace, Menlo, Consolas, monospace;
  letter-spacing: 0.03em; white-space: nowrap; box-shadow: 0 0 10px rgba(0,0,0,0.65);
  transition: opacity .15s; will-change: transform; }
.hlab.click { pointer-events: auto; cursor: pointer; }
.hlab.click:hover { background: rgba(16, 46, 52, 0.96); box-shadow: 0 0 12px var(--c, #78ffe2); }
.hdot { width: 5px; height: 5px; border-radius: 50%; background: var(--c, #78ffe2); box-shadow: 0 0 6px var(--c, #78ffe2); flex: none; }
.hsub { color: #8ab8b0; font-weight: 400; font-size: 9px; margin-left: 3px; }
#status { position: fixed; left: 10px; bottom: 10px; right: 10px; display: none; padding: 6px 9px;
  background: rgba(40, 8, 12, 0.9); border: 1px solid #ff6b6b; color: #ffd4d4;
  font: 500 10.5px/1.35 ui-monospace, monospace; border-radius: 3px; white-space: pre-wrap; max-height: 120px; overflow: auto; }
`;

  // Load local offline runtime scripts once so the sandboxed iframe runs with `connect-src 'none'`
  let runtimeBundlePromise = null;
  const escapeScript = (src) => String(src).replace(/<\/(script)/gi, '<\\/$1');
  function loadRuntimeSrcdoc() {
    if (runtimeBundlePromise) return runtimeBundlePromise;
    runtimeBundlePromise = Promise.all([
      fetch('holo/three-kit.js').then((r) => { if (!r.ok) throw new Error('three-kit.js missing'); return r.text(); }),
      fetch('holo/presets.js').then((r) => { if (!r.ok) throw new Error('presets.js missing'); return r.text(); }),
      fetch('holo/engine.js').then((r) => { if (!r.ok) throw new Error('engine.js missing'); return r.text(); }),
    ]).then(([kit, presets, engine]) => `<!doctype html>
<html><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval' blob:; img-src data: blob:; media-src data: blob:; style-src 'unsafe-inline'; connect-src 'none';">
<style>${RUNTIME_CSS}</style>
</head><body>
<canvas id="gl"></canvas><div id="labels"></div><div id="status"></div>
<script>${escapeScript(kit)}</script>
<script>${escapeScript(presets)}</script>
<script>${escapeScript(engine)}</script>
</body></html>`).catch((err) => {
      runtimeBundlePromise = null;
      throw err;
    });
    return runtimeBundlePromise;
  }

  // ============================================================================
  // Stage Window & Sandbox Lifecycle
  // ============================================================================
  let el = null;
  let frame = null;
  let booted = false;
  let readyQueue = [];
  let currentId = null;
  let rect = { x: 120, y: 80, w: 680, h: 520 };
  let beforeFull = null;
  let isFull = false;
  let isPinned = true; // Holograms stay pinned by default until closed or replaced
  let isFloating = true;
  let isVoid = false;
  let isPaused = false;
  let autoRotate = true;
  let currentStyle = 'cinematic';
  let drag = null;
  let sizing = null;
  let dockOpen = true;
  const snapWaiters = new Map();

  // Optional webcam off-axis head tracking (opt-in only when user clicks Depth toggle)
  let camTracker = null;
  async function startHeadTracker() {
    if (camTracker) return true;
    if (!navigator.mediaDevices?.getUserMedia) return false;
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ video: { width: 160, height: 120, facingMode: 'user' }, audio: false });
      const video = document.createElement('video');
      video.srcObject = stream; video.muted = true; video.playsInline = true;
      await video.play();
      const cv = document.createElement('canvas'); cv.width = 48; cv.height = 36;
      const ctx = cv.getContext('2d', { willReadFrequently: true });
      const detector = typeof window.FaceDetector === 'function' ? new window.FaceDetector({ fastMode: true, maxDetectedFaces: 1 }) : null;
      let timer = 0;
      const stop = () => {
        clearInterval(timer);
        stream.getTracks().forEach((t) => t.stop());
        camTracker = null;
      };
      timer = setInterval(async () => {
        if (!el || !booted) return;
        try {
          if (detector) {
            const faces = await detector.detect(video);
            if (faces?.length) {
              const b = faces[0].boundingBox;
              const nx = -(((b.x + b.width / 2) / (video.videoWidth || 160)) * 2 - 1);
              const ny = (((b.y + b.height / 2) / (video.videoHeight || 120)) * 2 - 1);
              postToFrame({ type: 'parallax', x: nx * 1.4, y: ny * 1.2, enabled: true });
              return;
            }
          }
          // Lightweight bright-region centroid fallback when FaceDetector isn't present
          ctx.drawImage(video, 0, 0, 48, 36);
          const d = ctx.getImageData(0, 0, 48, 36).data;
          let sx = 0, sy = 0, sw = 0;
          for (let y = 4; y < 32; y++) for (let x = 6; x < 42; x++) {
            const i = (y * 48 + x) * 4;
            const r = d[i], g = d[i + 1], b = d[i + 2];
            // Skin-tone/foreground highlight weight
            const w = r > 70 && g > 45 && r > g && r > b ? (r - b) / 255 : 0;
            if (w > 0.08) { sx += x * w; sy += y * w; sw += w; }
          }
          if (sw > 4) {
            const nx = -((sx / sw / 48) * 2 - 1);
            const ny = ((sy / sw / 36) * 2 - 1);
            postToFrame({ type: 'parallax', x: nx * 1.5, y: ny * 1.3, enabled: true });
          }
        } catch { /* ignore frame error */ }
      }, 90);
      camTracker = { stop };
      return true;
    } catch {
      return false;
    }
  }
  function stopHeadTracker() {
    camTracker?.stop();
    camTracker = null;
  }

  function postToFrame(msg, transfer = []) {
    const payload = { holo: true, ...msg };
    if (!frame?.contentWindow || !booted) {
      readyQueue.push({ payload, transfer });
      return;
    }
    frame.contentWindow.postMessage(payload, '*', transfer);
  }

  function layoutBox(size) {
    const S = R.safe ?? { top: 0, right: 0, bottom: 0, left: 0 };
    const W = window.innerWidth - (S.left || 0) - (S.right || 0);
    const H = window.innerHeight - (S.top || 0) - (S.bottom || 0);
    const ox = S.left || 0, oy = S.top || 0;
    if (size === 'full') {
      isFull = true;
      return { x: ox + Math.round(W * 0.04), y: oy + Math.round(H * 0.04), w: Math.round(W * 0.92), h: Math.round(H * 0.90) };
    }
    isFull = false;
    const dims = size === 'large' ? [920, 660] : size === 'small' ? [460, 380] : [700, 540];
    const w = Math.min(dims[0], Math.round(W * 0.86));
    const h = Math.min(dims[1], Math.round(H * 0.82));
    return { x: ox + Math.round((W - w) / 2), y: oy + Math.round((H - h) / 2), w, h };
  }

  function applyRect() {
    if (!el) return;
    el.style.left = `${Math.round(rect.x)}px`;
    el.style.top = `${Math.round(rect.y)}px`;
    el.style.width = `${Math.round(rect.w)}px`;
    el.style.height = `${Math.round(rect.h)}px`;
  }

  let ui = {};

  function buildChrome() {
    if (el) return el;
    el = document.createElement('section');
    el.className = 'hs';
    el.setAttribute('aria-label', 'Jarvis Holographic Stage');

    const bar = document.createElement('header');
    bar.className = 'hs-bar';
    const dot = document.createElement('span'); dot.className = 'hs-dot';
    const title = document.createElement('span'); title.className = 'hs-title'; title.textContent = 'HOLOSTAGE';

    const modes = document.createElement('div'); modes.className = 'hs-modes';
    const modeBtns = {};
    for (const [id, label] of [['cinematic', 'CIN'], ['hologram', 'HOLO'], ['xray', 'X-RAY'], ['wireframe', 'WIRE']]) {
      const b = document.createElement('button');
      b.className = 'hs-btn'; b.type = 'button'; b.textContent = label; b.title = `${label} shader mode`;
      b.addEventListener('click', (e) => { e.stopPropagation(); setMode(id); });
      modes.appendChild(b);
      modeBtns[id] = b;
    }

    const mkIco = (glyph, tip, fn) => {
      const b = document.createElement('button');
      b.className = 'hs-ico'; b.type = 'button'; b.textContent = glyph; b.title = tip;
      b.addEventListener('click', (e) => { e.stopPropagation(); fn(b); });
      return b;
    };

    const btnFloat = mkIco('◇', 'Toggle frameless floating hologram', () => {
      isFloating = !isFloating;
      el.classList.toggle('floating', isFloating);
      if (isFloating) { isVoid = false; el.classList.remove('void'); }
      btnFloat.classList.toggle('on', isFloating);
    });
    const btnDepth = mkIco('◎', 'Toggle webcam head-tracking depth parallax', async () => {
      if (camTracker) {
        stopHeadTracker();
        btnDepth.classList.remove('on');
      } else {
        const ok = await startHeadTracker();
        btnDepth.classList.toggle('on', ok);
      }
    });
    const btnControls = mkIco('☰', 'Toggle physics & shader controls', () => {
      dockOpen = !dockOpen;
      dock.classList.toggle('hide', !dockOpen);
      el.classList.toggle('ctrl-open', dockOpen);
      btnControls.classList.toggle('on', dockOpen);
    });
    const btnPin = mkIco('⌖', 'Pin hologram across window switches', () => {
      isPinned = !isPinned;
      btnPin.classList.toggle('on', isPinned);
    });
    const btnFull = mkIco('⛶', 'Toggle fullscreen', () => toggleFullscreen());
    const btnClose = mkIco('✕', 'Close hologram (Esc)', () => closeStage('user'));

    bar.append(dot, title, modes, btnFloat, btnDepth, btnControls, btnPin, btnFull, btnClose);

    const view = document.createElement('div'); view.className = 'hs-view';
    frame = document.createElement('iframe');
    frame.className = 'hs-frame';
    frame.setAttribute('sandbox', 'allow-scripts');
    frame.setAttribute('allowtransparency', 'true');
    const loader = document.createElement('div'); loader.className = 'hs-loader'; loader.textContent = 'MATERIALIZING HOLOGRAM…';
    const caption = document.createElement('div'); caption.className = 'hs-caption';
    view.append(frame, loader, caption);

    const dock = document.createElement('footer'); dock.className = 'hs-dock';
    const grip = document.createElement('div'); grip.className = 'hs-grip';

    el.append(bar, view, dock, grip);
    document.body.appendChild(el);
    // The one policy every box follows (surface.js). What a hologram says in words is its title and its caption.
    R.surface?.add({
      id: 'holo', title: 'Hologram', el, move: true, opacity: 'css', close: () => closeStage('user'),
      copy: () => [title.textContent, caption.textContent].map((t) => String(t ?? '').trim()).filter((t) => t && t !== 'HOLOSTAGE').join('\n'),
    });

    // Drag header to reposition
    bar.addEventListener('pointerdown', (e) => {
      if (e.target.closest('button') || isFull) return;
      e.preventDefault(); e.stopPropagation();
      drag = { x: e.clientX, y: e.clientY, rx: rect.x, ry: rect.y };
      el.classList.add('drag');
      bar.setPointerCapture(e.pointerId);
    });
    bar.addEventListener('pointermove', (e) => {
      if (!drag) return;
      rect.x = Math.max(4, Math.min(window.innerWidth - 120, drag.rx + (e.clientX - drag.x)));
      rect.y = Math.max(4, Math.min(window.innerHeight - 80, drag.ry + (e.clientY - drag.y)));
      applyRect();
    });
    const endDrag = () => { if (!drag) return; drag = null; el.classList.remove('drag'); };
    bar.addEventListener('pointerup', endDrag);
    bar.addEventListener('pointercancel', endDrag);

    // Resize grip
    grip.addEventListener('pointerdown', (e) => {
      if (isFull) return;
      e.preventDefault(); e.stopPropagation();
      sizing = { x: e.clientX, y: e.clientY, rw: rect.w, rh: rect.h };
      el.classList.add('sizing');
      grip.setPointerCapture(e.pointerId);
    });
    grip.addEventListener('pointermove', (e) => {
      if (!sizing) return;
      rect.w = Math.max(340, Math.min(window.innerWidth - rect.x - 8, sizing.rw + (e.clientX - sizing.x)));
      rect.h = Math.max(260, Math.min(window.innerHeight - rect.y - 8, sizing.rh + (e.clientY - sizing.y)));
      applyRect();
    });
    const endSize = () => { if (!sizing) return; sizing = null; el.classList.remove('sizing'); };
    grip.addEventListener('pointerup', endSize);
    grip.addEventListener('pointercancel', endSize);

    ui = { bar, title, modeBtns, btnFloat, btnDepth, btnControls, btnPin, btnFull, loader, caption, dock };
    btnPin.classList.toggle('on', isPinned);
    btnFloat.classList.toggle('on', isFloating);
    btnControls.classList.toggle('on', dockOpen);
    return el;
  }

  function setMode(mode) {
    currentStyle = mode;
    for (const [k, b] of Object.entries(ui.modeBtns || {})) b.classList.toggle('on', k === mode);
    postToFrame({ type: 'update', id: currentId, style: mode });
  }

  function toggleFullscreen() {
    if (!el) return;
    if (isFull) {
      isFull = false;
      rect = beforeFull || layoutBox('normal');
      beforeFull = null;
    } else {
      beforeFull = { ...rect };
      rect = layoutBox('full');
    }
    ui.btnFull?.classList.toggle('on', isFull);
    applyRect();
  }

  function rebuildDock({ params = [], canExplode = false } = {}) {
    if (!ui.dock) return;
    ui.dock.innerHTML = '';

    const addToggle = (label, val, onChange) => {
      const wrap = document.createElement('label'); wrap.className = 'hs-ctrl';
      const cb = document.createElement('input'); cb.type = 'checkbox'; cb.checked = !!val;
      cb.addEventListener('change', () => onChange(cb.checked));
      const sp = document.createElement('span'); sp.textContent = label;
      wrap.append(cb, sp);
      ui.dock.appendChild(wrap);
    };
    const addRange = (label, min, max, step, val, onChange) => {
      const wrap = document.createElement('label'); wrap.className = 'hs-ctrl';
      const sp = document.createElement('span'); sp.textContent = label;
      const rg = document.createElement('input'); rg.type = 'range'; rg.min = min; rg.max = max; rg.step = step; rg.value = val;
      rg.addEventListener('input', () => onChange(Number(rg.value)));
      wrap.append(sp, rg);
      ui.dock.appendChild(wrap);
    };

    // Universal Pause / Orbit / Void-Backdrop controls
    addToggle('Orbit', autoRotate, (v) => { autoRotate = v; postToFrame({ type: 'update', id: currentId, autoRotate: v }); });
    addToggle('Pause', isPaused, (v) => { isPaused = v; postToFrame({ type: 'update', id: currentId, paused: v }); });
    addToggle('Dark Stage', isVoid, (v) => {
      isVoid = v;
      if (v) { isFloating = false; el.classList.remove('floating'); ui.btnFloat?.classList.remove('on'); }
      el.classList.toggle('void', v);
    });

    if (canExplode) {
      addRange('Explode', 0, 1, 0.02, 0, (v) => postToFrame({ type: 'update', id: currentId, explode: v }));
    }

    // Universal Cross-Section Slicer
    {
      const wrap = document.createElement('label'); wrap.className = 'hs-ctrl';
      const sp = document.createElement('span'); sp.textContent = 'Slice';
      const sel = document.createElement('select');
      for (const ax of ['y', 'x', 'z']) { const o = document.createElement('option'); o.value = ax; o.textContent = ax.toUpperCase(); sel.appendChild(o); }
      const rg = document.createElement('input'); rg.type = 'range'; rg.min = -1; rg.max = 1; rg.step = 0.02; rg.value = 1;
      const sendSlice = () => postToFrame({ type: 'update', id: currentId, slice: { axis: sel.value, level: Number(rg.value) } });
      sel.addEventListener('change', sendSlice);
      rg.addEventListener('input', sendSlice);
      wrap.append(sp, sel, rg);
      ui.dock.appendChild(wrap);
    }

    // Scene-registered live parameters (Kerr Spin, Lensing, BPM, Throttle, Synapse Flow, Depth Relief, Layers...)
    for (const p of params.slice(0, 8)) {
      if (p.type === 'bool') {
        addToggle(p.label || p.name, p.value, (v) => postToFrame({ type: 'update', id: currentId, params: { [p.name]: v } }));
      } else {
        addRange(p.label || p.name, p.min ?? 0, p.max ?? 1, p.step ?? 0.05, p.value ?? 0.5, (v) => postToFrame({ type: 'update', id: currentId, params: { [p.name]: v } }));
      }
    }
  }

  // Listen to messages from the strictly sandboxed runtime iframe
  window.addEventListener('message', (e) => {
    if (!frame || e.source !== frame.contentWindow) return;
    const m = e.data;
    if (!m || !m.holo) return;
    if (m.type === 'booted') {
      booted = true;
      while (readyQueue.length) {
        const q = readyQueue.shift();
        frame.contentWindow.postMessage(q.payload, '*', q.transfer);
      }
      return;
    }
    if (m.type === 'ready') {
      ui.loader?.classList.remove('on');
      rebuildDock({ params: m.params, canExplode: m.canExplode });
      R.holoStage.onEvent?.({ type: 'holo_ready', id: m.id, params: m.params, parts: m.parts, style: m.style });
      return;
    }
    if (m.type === 'error') {
      ui.loader?.classList.remove('on');
      R.holoStage.onEvent?.({ type: 'holo_error', id: currentId, message: m.message });
      return;
    }
    if (m.type === 'snapshot') {
      const w = snapWaiters.get(m.reqId);
      if (w) { snapWaiters.delete(m.reqId); w(m); }
      R.holoStage.onEvent?.({ type: 'holo_snapshot', reqId: m.reqId, id: currentId, dataUrl: m.dataUrl, error: m.error, state: { style: m.style, explode: m.explode, slice: m.slice, paused: m.paused, params: m.params } });
      return;
    }
    if (m.type === 'node_click' || m.type === 'part_click' || m.type === 'glb_loaded' || m.type === 'media_loaded') {
      R.holoStage.onEvent?.({ type: `holo_${m.type}`, id: currentId, ...m });
    }
  });

  async function ensureSandbox() {
    buildChrome();
    if (frame.srcdoc) return;
    booted = false;
    frame.srcdoc = await loadRuntimeSrcdoc();
  }

  // Load cached binary asset via Rust's validated `read_holo_asset` Tauri command
  async function loadAssetBytes(assetId) {
    const invoke = window.__TAURI__?.core?.invoke;
    if (!invoke) throw new Error('Binary asset bridge requires Jarvis desktop shell.');
    const raw = await invoke('read_holo_asset', { id: assetId });
    if (raw instanceof ArrayBuffer) return raw;
    if (Array.isArray(raw)) return new Uint8Array(raw).buffer;
    if (typeof raw === 'string') {
      const bin = atob(raw);
      const out = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
      return out.buffer;
    }
    throw new Error('Unexpected binary format from read_holo_asset.');
  }

  async function spawn(msg = {}) {
    try {
      await ensureSandbox();
      currentId = msg.id || `h${Date.now()}`;
      isPinned = msg.pin !== false;
      isFloating = msg.size === 'floating' || (msg.size == null && (msg.preset === 'gargantua' || msg.mode === 'media'));
      isVoid = msg.backdrop === 'void';
      isPaused = false;
      autoRotate = msg.autoRotate !== false;
      currentStyle = msg.style || 'cinematic';

      rect = layoutBox(msg.size === 'floating' ? 'large' : msg.size || 'normal');
      applyRect();
      el.classList.toggle('floating', isFloating);
      el.classList.toggle('void', isVoid);
      el.classList.toggle('ctrl-open', dockOpen && !isFloating);
      ui.btnFloat?.classList.toggle('on', isFloating);
      ui.btnPin?.classList.toggle('on', isPinned);
      ui.btnFull?.classList.toggle('on', isFull);
      for (const [k, b] of Object.entries(ui.modeBtns || {})) b.classList.toggle('on', k === currentStyle);
      ui.title.textContent = String(msg.title || msg.preset || msg.mode || 'HOLOSTAGE').toUpperCase();
      ui.caption.textContent = msg.say ? String(msg.say) : '';
      ui.loader.classList.add('on');
      requestAnimationFrame(() => el.classList.add('on'));

      const payload = {
        type: 'spawn',
        id: currentId,
        preset: msg.preset || null,
        mode: msg.mode || null,
        code: msg.code || null,
        graph: msg.graph || null,
        assembly: msg.assembly || null,
        media: msg.media ? { ...msg.media } : null,
        options: msg.options || null,
        style: currentStyle,
        explode: msg.explode,
        slice: msg.slice,
        title: msg.title,
        bloom: msg.bloom,
        bloomStrength: msg.bloomStrength,
      };
      const transfer = [];

      // If sidecar cached a binary .glb or media file in ~/Jarvis/Data/holo-assets/, fetch via Rust bridge
      // and transfer the raw ArrayBuffer into the sandbox so the iframe creates its own same-origin Blob URL.
      if (msg.assetId && (msg.mode === 'glb' || (msg.mode === 'media' && !payload.media?.src))) {
        const buf = await loadAssetBytes(msg.assetId);
        payload.buffer = buf;
        payload.assetMime = msg.assetMime || (msg.mode === 'glb' ? 'model/gltf-binary' : 'image/png');
        transfer.push(buf);
      }

      R.sfx?.play('expand');
      postToFrame(payload, transfer);
    } catch (err) {
      ui.loader?.classList.remove('on');
      R.holoStage.onEvent?.({ type: 'holo_error', id: msg.id || currentId, message: String(err?.message ?? err) });
    }
  }

  function update(msg = {}) {
    if (!el || !currentId) return;
    if (msg.close || msg.clear) { closeStage('tool'); return; }
    if (msg.title) ui.title.textContent = String(msg.title).toUpperCase();
    if (msg.say != null) ui.caption.textContent = String(msg.say);
    if (typeof msg.floating === 'boolean') {
      isFloating = msg.floating;
      el.classList.toggle('floating', isFloating);
      ui.btnFloat?.classList.toggle('on', isFloating);
    }
    if (typeof msg.pin === 'boolean') { isPinned = msg.pin; ui.btnPin?.classList.toggle('on', isPinned); }
    if (msg.size === 'full' && !isFull) toggleFullscreen();
    if (msg.style) {
      currentStyle = msg.style;
      for (const [k, b] of Object.entries(ui.modeBtns || {})) b.classList.toggle('on', k === currentStyle);
    }
    postToFrame({ type: 'update', id: currentId, ...msg });
  }

  function closeStage(reason = 'user') {
    if (!el) return;
    const id = currentId;
    currentId = null;
    stopHeadTracker();
    postToFrame({ type: 'dispose' });
    el.classList.remove('on');
    const node = el;
    el = null; frame = null; booted = false; readyQueue = [];
    setTimeout(() => node.remove(), 220);
    R.sfx?.play('tick');
    if (id) R.holoStage.onEvent?.({ type: 'holo_closed', id, reason });
  }

  function requestSnapshot(reqId = `snap_${Date.now()}`) {
    if (!el || !currentId) {
      R.holoStage.onEvent?.({ type: 'holo_snapshot', reqId, error: 'No hologram is currently open.' });
      return Promise.resolve({ reqId, error: 'No hologram is currently open.' });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => { snapWaiters.delete(reqId); resolve({ reqId, error: 'Snapshot timed out.' }); }, 8000);
      snapWaiters.set(reqId, (res) => { clearTimeout(timer); resolve(res); });
      postToFrame({ type: 'snapshot', reqId });
    });
  }

  // Forward subtle cursor parallax when webcam head-tracking is off
  function onPtr(x, y) {
    if (!el || !booted || camTracker) return;
    const cx = rect.x + rect.w / 2, cy = rect.y + rect.h / 2;
    const nx = Math.max(-1, Math.min(1, (x - cx) / Math.max(200, window.innerWidth * 0.5)));
    const ny = Math.max(-1, Math.min(1, (y - cy) / Math.max(200, window.innerHeight * 0.5)));
    postToFrame({ type: 'parallax', x: nx, y: ny, enabled: true });
  }

  // Click-through hit-testing for host.js + core.js + Linux hit-rects
  R.holoHit = (x, y) => {
    if (!el || !currentId) return false;
    if (drag || sizing) return true;
    return x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h;
  };
  R.holoRects = () => (el && currentId ? [[rect.x, rect.y, rect.w, rect.h]] : []);

  R.holoStage = {
    onEvent: null,
    spawn,
    update,
    close: closeStage,
    snapshot: requestSnapshot,
    ptr: onPtr,
    get busy() { return !!(el && currentId); },
    get pinned() { return isPinned; },
    get activeId() { return currentId; },
  };
})();
