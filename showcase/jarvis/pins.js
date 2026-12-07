// Pinned outputs. A box of output holds one thing at a time, so "something new" used to mean "the old one is gone":
// pressing the talk keys, the next reply, or a new conversation dropped whatever was on screen, copyable or not. Now
// an output that is about to be replaced is handed here instead (notch.js keepPinned, agent.js keepOutput,
// agent-panel.js open) and stays in this stack, through restarts, until it is dismissed on purpose: its own ×, or
// Clear all. Nothing is ever dropped to make room. Each pin can be copied (what was made, not the chat around it),
// opened to read in full, and closed; the stack itself can be moved, folded, and obeys the see-through setting.
// The store is tested in test/pins.test.mjs; the box is one of the surfaces in surface.js.
(() => {
  'use strict';
  const R = window.Jarvis;
  const KEY = 'jarvis.pins';
  const store = (() => { try { return typeof localStorage !== 'undefined' && localStorage ? localStorage : null; } catch { return null; } })();

  // ---------- the store ----------
  let pins = [], saved = true, seq = 0;
  const listeners = [];
  try {
    const raw = store?.getItem(KEY);
    const got = raw ? JSON.parse(raw) : [];
    if (Array.isArray(got)) pins = got.filter((p) => p && typeof p.text === 'string' && p.text.trim()).map((p) => ({ id: String(p.id ?? `p${++seq}`), text: p.text, from: String(p.from ?? ''), at: Number(p.at) || 0 }));
  } catch { pins = []; } // unreadable saved pins: start empty rather than fail
  for (const p of pins) { const n = Number(String(p.id).slice(1)); if (Number.isFinite(n)) seq = Math.max(seq, n); }
  const save = () => {
    // A full or missing store never costs what is on screen: the pins stay, and the box says they aren't saved.
    try { if (!store) { saved = false; return; } store.setItem(KEY, JSON.stringify(pins)); saved = true; } catch { saved = false; }
  };
  const changed = () => { save(); for (const f of listeners) { try { f(); } catch { /* a listener's fault never loses a pin */ } } };
  const api = {
    /** Keeps an output. from: which box showed it. The same output handed over twice in a row is one pin. → the pin, or null. */
    add(text, { from = '', key = '' } = {}) {
      const t = String(text ?? '').replace(/\r\n/g, '\n').trim();
      if (!t) return null;
      // A keyed output (a steer, then the same steer taken) updates its own pin where it is, instead of adding one.
      const same = key ? pins.find((p) => p.key === key) : null;
      if (same) { if (same.text !== t) { same.text = t; same.at = Date.now(); changed(); } return same; }
      if (pins[0]?.text === t) return pins[0];
      const pin = { id: `p${++seq}`, text: t, from: String(from), at: Date.now(), ...(key ? { key: String(key) } : {}) };
      pins.unshift(pin);
      changed();
      return pin;
    },
    /** A spoken aside answered while a job runs (the sidecar's sidelane.mjs): kept like any output. The first line
     *  says what was asked and ends with a colon, so Copy takes the answer, not the question. */
    aside(heard, text, key = '') { const t = String(text ?? '').trim(); return t ? api.add(`Aside, you said "${String(heard ?? '').replace(/\s+/g, ' ').trim().slice(0, 90)}":\n\n${t}`, { from: 'aside', key }) : null; },
    remove(id) { const i = pins.findIndex((p) => p.id === id); if (i < 0) return false; pins.splice(i, 1); changed(); return true; },
    clear() { if (!pins.length) return; pins = []; changed(); },
    /** Newest first. */
    list: () => pins.slice(),
    get saved() { return saved; },
    onChange(f) { listeners.push(f); },
  };
  R.pins = api;
  if (typeof document === 'undefined') return;

  // ---------- the box ----------
  const style = document.createElement('style');
  style.textContent = `
.pn { position: fixed; left: 0; top: 0; z-index: 7; width: 340px; max-width: calc(100vw - 24px); box-sizing: border-box; display: none; flex-direction: column;
  background: rgba(5, 18, 20, .97); color: #e6fffa; border: 1px solid rgba(120, 255, 226, .32); border-radius: 12px; overflow: hidden;
  box-shadow: 0 14px 34px rgba(0, 0, 0, .46), 0 0 10px rgba(120, 255, 226, .12); font: 500 11.5px/1.45 "Martian Mono", "Jarvis Arabic", ui-monospace, Menlo, Consolas, monospace;
  opacity: var(--jarvis-opacity, 1); pointer-events: auto; will-change: transform; }
.pn.on { display: flex; }
.pn-head { display: flex; align-items: center; gap: 6px; padding: 7px 8px 7px 12px; border-bottom: 1px solid rgba(120, 255, 226, .16); cursor: grab; user-select: none; touch-action: none; }
.pn-head:active { cursor: grabbing; }
.pn-title { flex: 1; min-width: 0; font-size: 10.5px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: #78ffe2; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.pn-btn { all: unset; box-sizing: border-box; height: 22px; padding: 0 8px; border-radius: 6px; font: 600 10.5px/1 "Martian Mono", ui-monospace, monospace; color: #b9d8d2;
  background: rgba(120, 255, 226, .08); border: 1px solid rgba(120, 255, 226, .22); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; white-space: nowrap; flex: none; }
.pn-btn:hover { background: rgba(120, 255, 226, .18); color: #fff; border-color: rgba(120, 255, 226, .45); }
.pn-btn:focus-visible { outline: 2px solid #78ffe2; outline-offset: 1px; }
.pn-btn[data-copied="true"] { background: #78ffe2; color: #032722; border-color: #78ffe2; }
.pn-btn.danger { color: #ffb4a8; border-color: rgba(255, 138, 120, .38); background: rgba(255, 106, 47, .12); }
.pn-btn.danger:hover, .pn-btn.danger[aria-pressed="true"] { background: rgba(255, 106, 47, .3); color: #fff; border-color: #ff8a78; }
.pn-list { display: flex; flex-direction: column; max-height: min(46vh, 380px); overflow-y: auto; scrollbar-width: thin; scrollbar-color: rgba(120, 255, 226, .35) transparent; }
.pn.min .pn-list, .pn.min .pn-note { display: none; }
.pn-item { padding: 7px 8px 7px 12px; border-bottom: 1px solid rgba(120, 255, 226, .1); }
.pn-item:last-child { border-bottom: 0; }
.pn-row { display: flex; align-items: center; gap: 6px; }
.pn-first { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: #e6fffa; cursor: pointer; }
.pn-meta { flex: none; font-size: 10px; color: #7fa39c; }
.pn-full { display: none; margin: 7px 0 2px; padding: 8px 10px; max-height: 220px; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; border-radius: 8px;
  background: rgba(14, 42, 46, .65); border: 1px solid rgba(120, 255, 226, .18); color: #cfeee8; font: inherit; user-select: text; -webkit-user-select: text; scrollbar-width: thin; }
.pn-item.open .pn-full { display: block; }
.pn-note { margin: 0; padding: 6px 12px 8px; font-size: 10.5px; color: #ffcf8a; }
.pn-note[hidden] { display: none; }
@media (prefers-reduced-motion: no-preference) { .pn.on { animation: pn-in .18s cubic-bezier(.2, .8, .2, 1); } }
@keyframes pn-in { from { opacity: 0; } }`;
  document.head.appendChild(style);

  const mk = (tag, cls, text) => { const e = document.createElement(tag); if (cls) e.className = cls; if (text != null) e.textContent = text; return e; };
  const btn = (cls, text, title) => { const b = mk('button', `pn-btn ${cls}`, text); b.type = 'button'; if (title) { b.title = title; b.setAttribute('aria-label', title); } return b; };
  const el = mk('section', 'pn'); el.setAttribute('role', 'region'); el.setAttribute('aria-label', 'Pinned outputs');
  const head = mk('header', 'pn-head'), title = mk('span', 'pn-title');
  const minB = btn('pn-min', '−', 'Fold or unfold the pinned outputs'), clearB = btn('pn-clear danger', 'Clear all', 'Dismiss every pinned output');
  const listEl = mk('div', 'pn-list'), note = mk('p', 'pn-note'); note.hidden = true;
  head.append(title, minB, clearB); el.append(head, listEl, note);
  const open = new Set(); // ids opened to read in full
  let at = null, mounted = false, armT = 0;

  const when = (ms) => { try { return new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }); } catch { return ''; } };
  const firstLine = (text) => (R.extractArtifact?.(text) || text).split('\n').find((l) => l.trim())?.trim() ?? '';
  const place = () => {
    const w = el.offsetWidth || 340, h = el.offsetHeight || 120, S = R.safe ?? { top: 0, right: 0, bottom: 0, left: 0 };
    // Its usual spot: the lower left, clear of the capsule (top centre) and the agents' corner (top right).
    const p = at ?? [(S.left ?? 0) + 16, innerHeight - (S.bottom ?? 0) - h - 24];
    const x = Math.min(Math.max(8, p[0]), Math.max(8, innerWidth - w - 8)), y = Math.min(Math.max(8, p[1]), Math.max(8, innerHeight - Math.min(h, 60) - 8));
    el.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px)`;
    el.dataset.x = String(Math.round(x)); el.dataset.y = String(Math.round(y));
  };
  const disarm = () => { clearTimeout(armT); clearB.setAttribute('aria-pressed', 'false'); clearB.textContent = 'Clear all'; };
  function render() {
    const all = api.list();
    if (!all.length) { el.classList.remove('on'); disarm(); return; }
    if (!mounted) { document.body.appendChild(el); mounted = true; }
    title.textContent = `⋮⋮ Pinned · ${all.length}`;
    note.hidden = api.saved; note.textContent = api.saved ? '' : 'These are shown but could not be saved: they will be gone after a restart.';
    listEl.replaceChildren(...all.map((p) => {
      const item = mk('article', `pn-item${open.has(p.id) ? ' open' : ''}`), row = mk('div', 'pn-row');
      const first = mk('span', 'pn-first', firstLine(p.text)); first.title = 'Show or hide the whole of it';
      const meta = mk('span', 'pn-meta', when(p.at));
      const copy = btn('pn-copy', 'Copy', 'Copy what was made'), show = btn('pn-show', open.has(p.id) ? 'Hide' : 'Show', 'Show or hide the whole of it'), x = btn('pn-x', '×', 'Dismiss this pinned output');
      const full = mk('pre', 'pn-full', p.text);
      const toggle = () => { if (open.has(p.id)) open.delete(p.id); else open.add(p.id); render(); };
      copy.addEventListener('click', (e) => { e.stopPropagation(); R.copyArtifact?.(p.text, copy); });
      show.addEventListener('click', (e) => { e.stopPropagation(); toggle(); });
      first.addEventListener('click', toggle);
      x.addEventListener('click', (e) => { e.stopPropagation(); open.delete(p.id); api.remove(p.id); });
      row.append(first, meta, copy, show, x); item.append(row, full);
      return item;
    }));
    el.classList.add('on');
    place();
    R.wake?.();
  }
  minB.addEventListener('click', (e) => { e.stopPropagation(); const min = el.classList.toggle('min'); minB.textContent = min ? '+' : '−'; place(); });
  // Clear all asks first: the first press arms it for a few seconds, the second clears.
  clearB.addEventListener('click', (e) => {
    e.stopPropagation();
    if (clearB.getAttribute('aria-pressed') === 'true') { disarm(); open.clear(); api.clear(); return; }
    clearB.setAttribute('aria-pressed', 'true'); clearB.textContent = 'Really clear?';
    armT = setTimeout(disarm, 4000);
  });
  R.surface?.dragger(head, { size: () => [el.offsetWidth || 340, Math.min(el.offsetHeight || 60, 60)], start: () => [Number(el.dataset.x) || 0, Number(el.dataset.y) || 0], move: (p) => { at = p; place(); } });
  head.addEventListener('dblclick', (e) => { if (e.target.closest?.('button')) return; at = null; place(); });
  addEventListener('resize', () => { if (el.classList.contains('on')) place(); });
  api.onChange(render);
  // An aside arrives opened and unfolded: it is an answer to something just asked, so it is read now.
  const keepAside = api.aside;
  api.aside = (heard, text, key) => { const p = keepAside(heard, text, key); if (p) { open.add(p.id); el.classList.remove('min'); minB.textContent = '−'; render(); } return p; };

  // Clicks on a click-through overlay (core.js ptr), and its box for Linux's click shape (host.js).
  const rect = () => { if (!el.classList.contains('on')) return null; const r = el.getBoundingClientRect(); return r.width ? [r.left, r.top, r.width, r.height] : null; };
  R.pinsHit = (x, y) => { const r = rect(); return !!r && x >= r[0] && x <= r[0] + r[2] && y >= r[1] && y <= r[1] + r[3]; };
  R.pinsRect = rect;
  // The one policy every box follows (surface.js).
  R.surface?.add({ id: 'pins', title: 'Pinned outputs', el, move: true, opacity: 'css', close: () => { open.clear(); api.clear(); }, copy: () => api.list().map((p) => p.text).join('\n\n') });
  render(); // what was pinned before a restart is back on screen
})();
