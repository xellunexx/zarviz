// One policy for every box Jarvis shows. A surface is anything that puts output in front of the operator: the capsule's
// output box, the cursor bubble, the answer card, drawn cards, the agents' corner, the hologram, the thought box, the
// pinned outputs, and the ask bar. Each one registers here and says how it meets the four rules:
//   close   → it can be dismissed on purpose (and by nothing else)
//   move    → it can be dragged somewhere else
//   copy    → what it shows can be copied (through the sidecar: core.js copyText)
//   opacity → it obeys the see-through setting ('css': the --jarvis-opacity variable; 'canvas': it multiplies Jarvis.opacity)
// A surface that leaves one out is refused, so the rules are the price of being on screen, not a habit each file has
// to remember. audit() names any box on the page that never registered; check() names a registered one whose
// see-through doesn't match the setting. Tested in test/surface.test.mjs, which also checks that every script the
// overlay loads that adds something to the page registers it.
(() => {
  'use strict';
  const R = window.Jarvis;
  const RULES = ['close', 'move', 'copy', 'opacity'];
  const surfaces = new Map();
  const exempt = new Map(); // a class or id → why it isn't an output box
  const exemptFiles = new Map(); // a script → why what it adds isn't one (read by the coverage test)

  const refuse = (id, rule, why) => new Error(`Surface "${id}" can't register: ${rule} ${why}. Every box Jarvis shows has to be closable, movable, copyable and obey the see-through setting.`);
  const elsOf = (s) => (s.els ?? (s.el ? [s.el] : []));

  /** spec: { id, title, el | els (its DOM roots) or rect: () => [x, y, w, h] | null (drawn on a canvas),
   *  close(), move: true (it drags itself) or a function, copy() → the text it shows ('' when none),
   *  opacity: 'css' | 'canvas', cancel?: () => void (stops live work, when it can have any) } → the surface. */
  function add(spec) {
    const id = String(spec?.id ?? '').trim();
    if (!id) throw new Error('A surface needs an id.');
    if (surfaces.has(id)) throw new Error(`Surface "${id}" is already registered.`);
    if (!spec.el && !spec.els?.length && typeof spec.rect !== 'function') throw refuse(id, 'el or rect', 'is missing (it has to be findable on the page)');
    if (typeof spec.close !== 'function') throw refuse(id, 'close', 'is missing');
    if (spec.move !== true && typeof spec.move !== 'function') throw refuse(id, 'move', 'is missing');
    if (typeof spec.copy !== 'function') throw refuse(id, 'copy', 'is missing');
    if (spec.opacity !== 'css' && spec.opacity !== 'canvas') throw refuse(id, 'opacity', 'must be "css" or "canvas"');
    const s = { id, title: spec.title ?? id, el: spec.el ?? null, els: spec.els ?? null, rect: spec.rect ?? null, close: spec.close, move: spec.move, copy: spec.copy, cancel: spec.cancel ?? null, opacity: spec.opacity };
    for (const e of elsOf(s)) e.classList?.add('jv-surface');
    surfaces.set(id, s);
    return s;
  }

  const shown = (e) => {
    if (!e || e.hidden) return false;
    const cs = getComputedStyle(e);
    if (cs.display === 'none' || cs.visibility === 'hidden' || Number(cs.opacity) === 0) return false; // fully see-through is not on screen
    const r = e.getBoundingClientRect();
    return r.width > 4 && r.height > 4; // a 1px field or an empty layer isn't a box
  };
  const names = (e) => [e.id, ...String(e.className?.baseVal ?? e.className ?? '').split(/\s+/)].filter(Boolean);

  /** Boxes on the page that belong to no registered surface: [{ tag, cls }]. Empty when the policy holds. */
  function audit() {
    const mine = new Set();
    for (const s of surfaces.values()) for (const e of elsOf(s)) mine.add(e);
    const out = [];
    for (const e of document.body.children) {
      if (mine.has(e) || !shown(e) || getComputedStyle(e).position !== 'fixed') continue;
      if (names(e).some((n) => exempt.has(n))) continue;
      out.push({ tag: e.tagName.toLowerCase(), cls: names(e).join(' ') });
    }
    return out;
  }
  /** Registered boxes, on screen now, whose see-through doesn't match the setting: [{ id, opacity, want }]. */
  function check() {
    const want = R.opacity ?? 1, out = [];
    for (const s of surfaces.values()) {
      if (s.opacity !== 'css') continue;
      for (const e of elsOf(s)) {
        if (!shown(e)) continue;
        const got = Number(getComputedStyle(e).opacity);
        if (Math.abs(got - want) > 0.03) out.push({ id: s.id, opacity: got, want });
      }
    }
    return out;
  }

  /** The shared drag: hold the handle and move; the box stays on the screen. A press on a button in the handle is
   *  the button's. size() → [w, h] of what moves; start() → where it is now [x, y]; move([x, y]); end?(). */
  function dragger(handle, { size, start, move, end }) {
    let d = null;
    handle.addEventListener('pointerdown', (e) => {
      if (e.button !== 0 || e.target?.closest?.('button, a, input, textarea, select')) return;
      const [x, y] = start();
      d = { id: e.pointerId, dx: e.clientX - x, dy: e.clientY - y };
      handle.setPointerCapture?.(e.pointerId);
      e.preventDefault();
    });
    handle.addEventListener('pointermove', (e) => {
      if (!d || e.pointerId !== d.id) return;
      const [w, h] = size(), S = R.safe ?? { top: 0, right: 0, bottom: 0, left: 0 };
      const maxX = Math.max(8, innerWidth - (S.right ?? 0) - w - 8), maxY = Math.max(8, innerHeight - (S.bottom ?? 0) - h - 8);
      move([Math.round(Math.min(maxX, Math.max((S.left ?? 0) + 8, e.clientX - d.dx))), Math.round(Math.min(maxY, Math.max(8, e.clientY - d.dy)))]);
    });
    const stop = (e) => { if (!d || (e.pointerId != null && e.pointerId !== d.id)) return; d = null; end?.(); };
    handle.addEventListener('pointerup', stop);
    handle.addEventListener('pointercancel', stop);
  }

  R.surface = {
    RULES, add, audit, check, dragger,
    get: (id) => surfaces.get(id) ?? null,
    list: () => [...surfaces.values()],
    /** Something on the page that isn't an output box, by class or id. The reason is part of the call. */
    exempt(name, reason) { if (!String(reason ?? '').trim()) throw new Error('An exemption needs a reason.'); exempt.set(String(name), String(reason)); },
    /** A script that adds something to the page that isn't an output box. The reason is part of the call. */
    exemptFile(src, reason) { if (!String(reason ?? '').trim()) throw new Error('An exemption needs a reason.'); exemptFiles.set(String(src), String(reason)); },
    exemptions: () => ({ names: [...exempt], files: [...exemptFiles] }),
  };

  // What the overlay adds to the page that is not an output box.
  R.surface.exempt('stage', 'the Sidekick itself (the character), not a box of output');
  R.surface.exempt('nc-goo', 'the capsule\'s liquid animation layer: it shows nothing to read');
  R.surface.exempt('nc-sr', 'the capsule\'s line for screen readers: not visible');
  R.surface.exempt('ah-live', 'the agents\' line for screen readers: not visible');
  R.surface.exempt('ah-fly', 'an agent\'s little launch animation: gone in half a second, nothing to read');
  R.surface.exempt('jv-sidebar', 'the backdrop of the fullscreen sidebar: a dark strip behind the boxes that shows nothing itself');
  R.surface.exemptFile('jarvis/sidebar.js', 'adds only that backdrop strip');
  R.surface.exemptFile('jarvis/host.js', 'adds only its hidden one-pixel text field, which takes typed keys');
  R.surface.exemptFile('jarvis/pen.js', 'the pen layer: the operator\'s own strokes, an input, not output');
})();
