// The overlay's own controls, answered here: Cancel on an output box, Copy, and the two settings every output surface
// obeys (how see-through Jarvis is, and whether the thought-process box shows). The overlay only ever asks; what
// happens is decided in one place, so a button on one surface can't quietly do less than the same button on another.
// Tested in test/uiwire.test.mjs; wired in sidekick.mjs.

// Never so faint that Jarvis can't be found again to turn it back up.
export const OPACITY_MIN = 0.25;
/** A stored or sent opacity → a number from OPACITY_MIN to 1. A percentage (25 to 100) is taken as one; anything
 *  else, zero included, is "not set": solid. */
export function cleanOpacity(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n <= 0) return 1;
  const f = n > 1 ? n / 100 : n;
  if (f > 1) return 1;
  return Math.round(Math.max(OPACITY_MIN, f) * 100) / 100;
}
/** What the overlay is told about itself: sent when it loads, and again whenever either setting changes. */
export const uiPrefs = (config) => ({ kind: 'ui_prefs', opacity: cleanOpacity(config?.opacity), showThoughts: config?.showThoughts === true, showActivity: config?.showActivity !== false });

/** UI-1: Visual pop-up kinds rendered outside the Jarvis panel window; suppressed when config.desktopPopups === false. */
export const DESKTOP_POPUP_KINDS = new Set([
  'agent', 'agents', 'agent_monitor', 'agent_stop_failed',
  'say', 'aside', 'greet', 'intro',
  'activity', 'activity_tick', 'list', 'summon', 'holo', 'live',
]);
export function shouldSuppressDesktopPopup(msg, config) {
  return config?.desktopPopups === false && !!msg && DESKTOP_POPUP_KINDS.has(msg.kind);
}

// A trace's details: a few short plain values, so a page can't push text or structures into the log through it.
function traceData(d) {
  const out = {};
  if (!d || typeof d !== 'object') return out;
  for (const [k, v] of Object.entries(d).slice(0, 8)) {
    const key = String(k).replace(/[^a-z_]/gi, '').slice(0, 20);
    if (!key || key === 'ev') continue;
    if (typeof v === 'number' && Number.isFinite(v)) out[key] = Math.round(v * 10) / 10;
    else if (typeof v === 'boolean') out[key] = v;
    else if (typeof v === 'string') out[key] = v.replace(/[^\w .:-]/g, '').slice(0, 24);
  }
  return out;
}

// A copy is text the operator asked for; a megabyte is far more than any reply, and keeps a runaway page from
// pushing something huge through the clipboard helper.
const COPY_MAX = 1 << 20;

/**
 * config: the live settings object. save(): write it. ui(msg): to the overlay. refresh(): the panel shows new state.
 * copy(text) → true when it reached the clipboard. stop(via): the one Stop path (the menu's). log(event, data).
 */
export function createUiWire({ config, save, ui, refresh = () => {}, copy, stop, log = () => {} }) {
  const tell = () => ui(uiPrefs(config));
  return {
    /** The overlay (re)loaded: it has none of the settings yet. */
    hello: tell,
    /** One message from the overlay or the panel. → true when it was one of ours. */
    async handle(m) {
      switch (m?.type) {
        case 'cancel_turn':
          stop('button');
          return true;
        case 'copy_artifact': {
          const text = String(m.text ?? '').slice(0, COPY_MAX);
          let ok = false;
          if (text) { try { ok = (await copy(text)) === true; } catch { ok = false; } }
          // The button says Copied only on this answer: a copy that failed must never look like one that worked.
          ui({ kind: 'copied', id: m.id ?? null, ok });
          log('ui_copy', { ok, chars: text.length });
          return true;
        }
        case 'set_thoughts':
          config.showThoughts = m.on === true;
          save(); tell(); refresh();
          return true;
        case 'set_opacity':
          config.opacity = cleanOpacity(m.value);
          save(); tell(); refresh();
          return true;
        case 'set_activity':
          config.showActivity = m.on !== false;
          save(); tell(); refresh();
          return true;
        case 'set_desktop_popups':
          config.desktopPopups = m.on !== false;
          save();
          ui({ kind: 'desktop_popups', on: config.desktopPopups });
          refresh();
          return true;
        case 'ui_trace': {
          // What the overlay did by itself and why (a box folded, opened, moved or was dropped): the record for an
          // "it did that on its own" report. Causes and numbers only, never what a box says.
          const ev = String(m.ev ?? '').replace(/[^a-z_]/gi, '').slice(0, 40);
          if (ev) log('ui_trace', { ev, ...traceData(m.data) });
          return true;
        }
        default:
          return false;
      }
    },
  };
}
