// Ambient window awareness: a live registry of the open windows, kept current in the background, so that "do this
// in X" names a window Jarvis already knows about. The window doesn't have to be opened, focused or in front:
// find() turns the words into one window's id, and the screen tools work on that id where the window is (the hands
// helper reads and presses a covered window without raising it).
// Before this there was no registry: only the front window was described to the model, and a window's id could not
// even be read (read_window wrapped "window:12" as an app name, handsSpec below).
// What the registry knows is what the helper can tell it: visible top-level windows (their app, title, place and
// order). Minimized windows and browser tabs are not listed by today's helper; that is said, not guessed.
// Tested in test/windows.test.mjs.

const one = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

/** A tool's target → what the hands helper takes: 'front', 'window:<id>', or 'app:<name>'. */
export function handsSpec(target) {
  const t = String(target ?? '').trim();
  if (!t || t.toLowerCase() === 'front') return 'front';
  const w = /^window:\s*(\d+)$/i.exec(t);
  if (w) return `window:${w[1]}`;
  return /^app:/i.test(t) ? `app:${t.slice(4).trim()}` : `app:${t}`;
}

// A look older than this says nothing reliable about what is open now.
const STALE_MS = 2 * 60_000;

/**
 * list() → { windows: [{ id, app, title, bounds }], frontApp }: the helper's list, front to back. now(): ms.
 */
export function createWindowRegistry({ list, now = () => Date.now() }) {
  let wins = new Map(), order = [], lookedAt = 0, failed = null;
  const fresh = () => lookedAt > 0 && now() - lookedAt <= STALE_MS;
  const view = (w) => ({ ...w, bounds: w.bounds ? [...w.bounds] : null, read: w.read ? { ...w.read } : null });
  const all = () => order.map((id) => view(wins.get(id)));

  /** Looks again. A failed look keeps what was known (age() says how old it is). */
  async function refresh() {
    let got;
    try { got = await list(); } catch (e) { failed = String(e?.message ?? e).slice(0, 200); return false; }
    const t = now(), next = new Map(), ids = [];
    (got?.windows ?? []).forEach((w, z) => {
      if (w?.id == null) return;
      const old = wins.get(w.id), app = one(w.app, 60), title = one(w.title, 160);
      const moved = !old || old.app !== app || old.title !== title;
      next.set(w.id, {
        id: w.id, app, title, bounds: Array.isArray(w.bounds) ? w.bounds.slice(0, 4) : null, z, front: z === 0,
        since: old?.since ?? t, changed: moved ? t : old.changed,
        // What was read from it describes the page it showed then: a new title means it shows something else now.
        read: moved ? null : old.read ?? null,
      });
      ids.push(w.id);
    });
    wins = next; order = ids; lookedAt = t; failed = null;
    return true;
  }

  /** "In X": the words → one window. → { window, candidates, why }. window is null when none or several match. */
  function find(query) {
    const q = String(query ?? '').trim();
    if (!q) return { window: null, candidates: [], why: 'No window was named.' };
    if (!fresh()) return { window: null, candidates: [], why: "I don't know what is open right now (the last look at the windows failed or is too old)." };
    const list = all();
    const byId = /^window:\s*(\d+)$/i.exec(q);
    if (byId) { const w = list.find((x) => String(x.id) === byId[1]); return w ? { window: w, candidates: [w], why: '' } : { window: null, candidates: [], why: `No open window has the id ${byId[1]} any more.` }; }
    const lq = q.toLowerCase();
    const pick = (hits, what) => (hits.length === 1 ? { window: hits[0], candidates: hits, why: '' }
      : { window: null, candidates: hits, why: `${hits.length} windows match "${q}" (${what}): ${hits.map((w) => `window:${w.id} ${w.title || w.app}`).join('; ')}. Say which one.` });
    const app = list.filter((w) => w.app.toLowerCase() === lq);
    if (app.length) return pick(app, 'that app');
    const title = list.filter((w) => w.title.toLowerCase().includes(lq) || w.app.toLowerCase().includes(lq));
    if (title.length) return pick(title, 'by name');
    // Several words ("the docs report"): each one that says something has to be in the window's app or title.
    const words = lq.split(/[^\p{L}\p{N}]+/u).filter((x) => x.length > 2 && !['the', 'and', 'window', 'tab', 'app', 'that', 'this', 'with', 'for'].includes(x));
    const loose = words.length ? list.filter((w) => { const hay = `${w.app} ${w.title}`.toLowerCase(); return words.every((x) => hay.includes(x)); }) : [];
    if (loose.length) return pick(loose, 'by those words');
    return { window: null, candidates: [], why: `No open window matches "${q}". Minimized windows and browser tabs that aren't the one showing aren't listed.` };
  }

  /** The windows, for the model's live state: one line each, front to back. '' when nothing reliable is known. */
  function text({ max = 14 } = {}) {
    if (!fresh() || !order.length) return '';
    const list = all(), age = now() - lookedAt;
    const lines = list.slice(0, max).map((w) => `- window:${w.id}  ${w.app}${w.title ? ` — ${w.title}` : ''}${w.front ? '  (in front)' : ''}${w.read ? `  [read ${Math.max(1, Math.round((now() - w.read.at) / 60_000))} min ago: ${one(w.read.summary, 80)}]` : ''}`);
    if (list.length > max) lines.push(`- and ${list.length - max} more (list_windows shows them all)`);
    return `Open windows (front to back${age > 15_000 ? `, as of ${Math.round(age / 1000)} s ago` : ''}; read or work in any of them by its id, e.g. read_window "window:${list[0].id}", without bringing it forward):\n${lines.join('\n')}`;
  }

  return {
    refresh, find, text, all,
    get: (id) => (wins.has(id) ? view(wins.get(id)) : null),
    /** How old what is known is, in ms (Infinity before the first look). */
    age: () => (lookedAt ? now() - lookedAt : Infinity),
    get lastError() { return failed; },
    /** A window was just read: what it showed is kept with it until it shows something else. */
    noteRead(id, { controls = 0, summary = '' } = {}) { const w = wins.get(id); if (w) w.read = { at: now(), controls, summary: one(summary, 200) }; },
  };
}
