// Type to ask: a slim text field beside the cursor, opened by a tap of the typing shortcut, the Ask button, the tray
// or `jarvis --ask`. It rides with the cursor like the listening pill does (voice/wave.swift), so it's always where
// you're looking and never in the way, and it's a real textarea: caret, selection, paste and IME just work.
// The research card's look (agent-panel.js): the stepped pixel frame, dark glass, Martian Mono.
// Click away and it closes; anything typed comes back, selected, the next time it opens (Esc or sending drops it).
// The overlay is click-through, so the host asks Jarvis.askBarHit(x, y) whether the cursor is over it.
// API: Jarvis.askBar.open({ placeholder, value, label, cursor, onKey, onPress, onLeft }) .ptr(x, y) .focus() .close() .value .isOpen
(() => {
  const R = window.Jarvis;
  // Clear of the arrow: right of it and just below its tip, or left of it and above near the screen's edges.
  const AHEAD = 18, BELOW = 8, BEHIND = 8;
  // Where its top-left goes for a cursor [x, y], its size [w, h] and the room it may use { l, t, r, b }.
  R.askBarPlace = (cursor, size, bounds) => {
    const [cx, cy] = cursor, [w, h] = size;
    let x = cx + AHEAD, y = cy + BELOW;
    if (x + w > bounds.r) x = cx - BEHIND - w;
    if (y + h > bounds.b) y = cy - BELOW - h;
    return [Math.round(Math.max(bounds.l, Math.min(x, bounds.r - w))), Math.round(Math.max(bounds.t, Math.min(y, bounds.b - h)))];
  };
  if (typeof document === 'undefined') return;

  const LINE = 18, LINES = 5;
  const css = `
.ab { --ink: #e8fffa; --ink-2: #b4d8d1; --ink-3: #8ab8b0; --accent: #78ffe2; --line-hi: #2f7c74; --line-hot: #4fbfa9; --s: 2px;
  --notch: polygon(
    calc(var(--s) * 2) 0, calc(100% - var(--s) * 2) 0, calc(100% - var(--s) * 2) var(--s), calc(100% - var(--s)) var(--s),
    calc(100% - var(--s)) calc(var(--s) * 2), 100% calc(var(--s) * 2), 100% calc(100% - var(--s) * 2),
    calc(100% - var(--s)) calc(100% - var(--s) * 2), calc(100% - var(--s)) calc(100% - var(--s)),
    calc(100% - var(--s) * 2) calc(100% - var(--s)), calc(100% - var(--s) * 2) 100%, calc(var(--s) * 2) 100%,
    calc(var(--s) * 2) calc(100% - var(--s)), var(--s) calc(100% - var(--s)), var(--s) calc(100% - var(--s) * 2),
    0 calc(100% - var(--s) * 2), 0 calc(var(--s) * 2), var(--s) calc(var(--s) * 2), var(--s) var(--s), calc(var(--s) * 2) var(--s));
  position: fixed; left: 0; top: 0; z-index: 6; width: 320px; max-width: calc(100vw - 16px); box-sizing: border-box; padding: 2px;
  background: var(--line-hot); color: #051214; clip-path: var(--notch); cursor: text; will-change: transform;
  opacity: 0; visibility: hidden; pointer-events: none; transition: opacity .14s cubic-bezier(.2, .8, .2, 1), visibility 0s .14s; }
.ab.on { opacity: var(--jarvis-opacity, 1); visibility: visible; pointer-events: auto; transition: opacity .14s cubic-bezier(.2, .8, .2, 1); }
.ab-in { display: flex; align-items: flex-start; gap: 8px; padding: 8px 10px 8px 12px; background: rgba(5, 18, 20, .97); color: var(--ink); clip-path: var(--notch); }
.ab-mark { flex: none; width: 8px; height: 12px; margin-top: 3px; cursor: grab; display: grid; place-items: center; }
.ab-mark::before { content: ""; width: 6px; height: 6px; background: var(--accent); box-shadow: 0 0 6px var(--accent); }
.ab-mark:active { cursor: grabbing; }
.ab-ctrls { flex: none; display: flex; align-items: center; gap: 4px; margin-top: -1px; }
.ab-btn { all: unset; box-sizing: border-box; width: 20px; height: 20px; display: grid; place-items: center; color: var(--ink-3); font: 700 12px/1 "Martian Mono", monospace; cursor: pointer; }
.ab-btn:hover { color: var(--ink); background: #0d2a2a; }
.ab.min { width: auto; min-width: 150px; }
.ab.min .ab-text { display: none; }
.ab-min-label { display: none; flex: 1; font: 600 11px/18px "Martian Mono", monospace; color: var(--ink-2); white-space: nowrap; cursor: pointer; padding-right: 4px; }
.ab.min .ab-min-label { display: block; }
.ab-in .ab-text { display: block; flex: 1; min-width: 0; height: 18px; box-sizing: border-box; margin: 0; padding: 0; border: 0; border-radius: 0;
  resize: none; overflow-x: hidden; overflow-y: hidden; overflow-wrap: anywhere; overscroll-behavior: contain;
  scrollbar-width: thin; scrollbar-color: var(--line-hi) transparent; appearance: none; -webkit-appearance: none;
  background-color: transparent; color: var(--ink); caret-color: var(--accent);
  font: 500 13.5px/18px "Martian Mono", "Jarvis Arabic", ui-monospace, Menlo, monospace; cursor: text; }
/* Focus shows as the caret. The see-through outline is the ring forced-colours modes draw instead. */
.ab-in .ab-text:focus-visible { outline: 2px solid transparent; outline-offset: 0; }
.ab-in .ab-text::placeholder { color: var(--ink-3); opacity: 1; }
/* 12.5px, as in the capsule: at 13.5px the dots under a final ي fall outside the 18px line and are cut off. */
.ab-in .ab-text:dir(rtl) { font-size: 12.5px; font-family: "Jarvis Arabic RTL", "Martian Mono", "Jarvis Arabic", ui-monospace, Menlo, monospace; }
.ab-in .ab-text::selection { background: #1f5f58; color: #e8fffa; }
@media (prefers-reduced-motion: reduce) { .ab, .ab.on { transition: none; } }
@media (forced-colors: active) { .ab { clip-path: none; padding: 0; border: 2px solid CanvasText; } .ab-in { clip-path: none; } .ab-mark { background: CanvasText; box-shadow: none; } }
`;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  let el = null, ta = null, minBtn = null, closeBtn = null, minLabel = null, on = false, minimized = false, pinned = false, drag = null, draft = '', pick = false, at = [0, 0], size = [320, 38], cursor = null, openedAt = 0, cb = {};
  const bounds = () => { const S = R.safe ?? { top: 0, right: 0, bottom: 0, left: 0 }; return { l: S.left + 8, t: S.top + 8, r: innerWidth - S.right - 8, b: innerHeight - S.bottom - 8 }; };
  const put = (p) => { at = p; el.style.transform = `translate(${p[0]}px, ${p[1]}px)`; };
  const over = (x, y) => x >= at[0] && x <= at[0] + size[0] && y >= at[1] && y <= at[1] + size[1];
  // Once placed, dragged, minimized, or typed into, it stays anchored where it is instead of running away or closing on outside click.
  const held = () => pinned || minimized || !!drag || !cursor || over(cursor[0], cursor[1]) || (ta && ta.value.length > 0);
  const follow = () => { if (!held()) put(R.askBarPlace(cursor, size, bounds())); };
  // One line, growing to five as you type (then it scrolls).
  const fit = () => {
    if (!minimized) {
      ta.style.height = `${LINE}px`;
      const full = ta.scrollHeight;
      ta.style.height = `${Math.max(LINE, Math.min(full, LINE * LINES))}px`;
      ta.style.overflowY = full > LINE * LINES ? 'auto' : 'hidden';
    }
    size = [el.offsetWidth || 320, el.offsetHeight || 38];
    const B = bounds();
    if (held()) put([Math.max(B.l, Math.min(at[0], B.r - size[0])), Math.max(B.t, Math.min(at[1], B.b - size[1]))]);
    else follow();
  };
  const setMinimized = (v) => {
    minimized = !!v;
    if (!el) return;
    el.classList.toggle('min', minimized);
    if (minBtn) {
      minBtn.textContent = minimized ? '+' : '−';
      minBtn.setAttribute('aria-label', minimized ? 'Restore ask bar' : 'Minimize ask bar');
      minBtn.title = minimized ? 'Restore' : 'Minimize';
    }
    if (minLabel) {
      const preview = ta?.value?.trim();
      minLabel.textContent = preview ? `Ask: ${preview.slice(0, 22)}${preview.length > 22 ? '…' : ''}` : 'Ask Jarvis…';
    }
    fit();
    if (minimized) cb.onBlur?.();
    else cb.onPress?.();
  };
  const build = () => {
    el = document.createElement('div'); el.className = 'ab';
    const inner = document.createElement('div'); inner.className = 'ab-in';
    const mark = document.createElement('span'); mark.className = 'ab-mark'; mark.title = 'Drag to move'; mark.setAttribute('aria-hidden', 'true');
    ta = document.createElement('textarea'); ta.className = 'ab-text'; ta.rows = 1; ta.dir = 'auto'; // typing Arabic or Hebrew runs right to left
    ta.autocomplete = 'off'; ta.spellcheck = false; ta.setAttribute('autocapitalize', 'off'); ta.setAttribute('enterkeyhint', 'send');
    minLabel = document.createElement('span'); minLabel.className = 'ab-min-label'; minLabel.textContent = 'Ask Jarvis…';
    minLabel.addEventListener('click', (e) => { e.stopPropagation(); setMinimized(false); });
    const ctrls = document.createElement('div'); ctrls.className = 'ab-ctrls';
    minBtn = document.createElement('button'); minBtn.type = 'button'; minBtn.className = 'ab-btn ab-min'; minBtn.textContent = '−'; minBtn.title = 'Minimize'; minBtn.setAttribute('aria-label', 'Minimize ask bar');
    closeBtn = document.createElement('button'); closeBtn.type = 'button'; closeBtn.className = 'ab-btn ab-close'; closeBtn.textContent = '×'; closeBtn.title = 'Close (Esc)'; closeBtn.setAttribute('aria-label', 'Close ask bar');
    minBtn.addEventListener('click', (e) => { e.stopPropagation(); setMinimized(!minimized); });
    closeBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      // Kept after it has closed: closing clears the draft (close() below), so set first it was lost every time.
      const kept = ta.value;
      cb.onLeft?.();
      draft = kept.trim() ? kept : '';
    });
    ctrls.append(minBtn, closeBtn);
    mark.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.stopPropagation(); e.preventDefault();
      pinned = true;
      drag = { id: e.pointerId, dx: e.clientX - at[0], dy: e.clientY - at[1] };
      mark.setPointerCapture?.(e.pointerId);
    });
    mark.addEventListener('pointermove', (e) => {
      if (!drag) return;
      const B = bounds();
      put([Math.round(Math.max(B.l, Math.min(e.clientX - drag.dx, B.r - size[0]))), Math.round(Math.max(B.t, Math.min(e.clientY - drag.dy, B.b - size[1])))]);
    });
    const endDrag = () => { drag = null; };
    mark.addEventListener('pointerup', endDrag);
    mark.addEventListener('pointercancel', endDrag);
    ta.addEventListener('input', () => { pinned = true; fit(); });
    ta.addEventListener('keydown', (e) => { if (on) cb.onKey?.(e); });
    ta.addEventListener('blur', () => {
      if (!on) return;
      // A stray blur while it opens (the window is still becoming the one that takes keys): ask for them again.
      if (performance.now() - openedAt < 300) { cb.onPress?.(); return; }
      // Never auto-dismiss on outside mouse click: stay pinned and hand keyboard focus back to the desktop until clicked again.
      pinned = true;
      cb.onBlur?.();
    });
    // A click anywhere on it takes the keys back (the overlay has to be made the key window first: the host does it).
    el.addEventListener('pointerdown', (e) => {
      if (e.target.closest?.('.ab-btn, .ab-mark, .ab-min-label')) return;
      if (e.target !== ta) e.preventDefault();
      pinned = true;
      if (minimized) setMinimized(false);
      else cb.onPress?.();
    });
    inner.append(mark, ta, minLabel, ctrls);
    el.append(inner);
    document.body.append(el);
    // The one policy every box follows (surface.js): what's typed in it is what it shows.
    R.surface?.add({ id: 'askbar', title: 'Ask bar', el, move: true, opacity: 'css', close: () => cb.onLeft?.(), copy: () => (ta ? ta.value : '') });
  };

  const api = {
    get isOpen() { return on; },
    get minimized() { return minimized; },
    get value() { return ta ? ta.value : ''; },
    minimize() { setMinimized(true); },
    restore() { setMinimized(false); },
    open({ placeholder = '', value = '', label = '', cursor: c = null, onKey, onPress, onLeft, onBlur } = {}) {
      if (!el) build();
      cb = { onKey, onPress, onLeft, onBlur };
      const back = !value && draft;
      ta.value = back ? draft : String(value); ta.placeholder = placeholder;
      draft = '';
      if (label) ta.setAttribute('aria-label', label);
      const B = bounds();
      cursor = c ?? cursor ?? [(B.l + B.r) / 2 - 160 - AHEAD, B.t + (B.b - B.t) / 3];
      at = [-1e5, -1e5];
      on = true; minimized = false; pinned = false; el.classList.remove('min');
      if (minBtn) minBtn.textContent = '−';
      openedAt = performance.now();
      fit();
      // Anchor initial position once opened so outside clicks never chase or dismiss it.
      pinned = true;
      el.classList.add('on');
      pick = !!back;
      return api;
    },
    // The cursor moved (every sample the host gets).
    ptr(x, y) { cursor = [x, y]; if (on) follow(); },
    focus() { if (!on) return; ta.focus({ preventScroll: true }); if (pick) { pick = false; ta.select(); } },
    close() {
      if (!el || !on) return;
      on = false; draft = ''; pick = false; cb = {};
      el.classList.remove('on');
      ta.blur(); // what was typed stays while it fades out; the next open clears it
    },
  };
  R.askBar = api;
  R.askBarHit = (x, y) => on && over(x, y);
  // Where it is, as [x, y, w, h] (null when closed): part of the window's click shape on Linux (host.js).
  R.askBarRect = () => (on ? [at[0], at[1], size[0], size[1]] : null);
})();
