// Jarvis's library of looks: what the user rated. jarvis-live's shader library (backend/holograms/shaders.js) made
// general, because every agent asked for a black hole wrote one from nothing: the user rated one 10/10 and the next
// fresh attempt 1/10. So the user's score is the verdict on a look, and nothing else is:
//   - 9 or 10 keeps the look for its subject; the same subject brings it back, byte for byte, without a new build.
//   - 1 to 3 rejects it: it is not shown again, whoever sends it.
//   - a later score replaces an earlier one; 4 to 8 takes a kept look out without rejecting it.
// A look is everything that draws it, its render profile and style included (holo/shared/profiles.mjs), so a rated
// look never changes behind the user's back. Names and titles don't draw, so they are not part of it.
import fs from 'node:fs';
import path from 'node:path';
import { shaderKey } from '../../../holo/shared/shaderpart.mjs';

export const RATED_WELL = 9;
export const REJECTED = 3;
const MAX = 40, RECENT = 12, NOPE = 80, KILLED = 60;

// ---- words (jarvis-live sketchfab.js libraryWords, shaders.js FILLER and words)
const STOP = new Set(['a', 'an', 'the', 'of', 'me', 'my', 'us', '3d', 'model', 'models', 'hologram', 'draw', 'show', 'build', 'make', 'render', 'please', 'real', 'realistic', 'some']);
const stem = (w) => (w.length > 3 && w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w);
const libraryWords = (s) => String(s ?? '').toLowerCase().normalize('NFKD').replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w && !STOP.has(w)).map(stem);
/** Words that say how, or ask, not what: they do not make two requests about different things. */
const FILLER = new Set(['in', 'on', 'at', 'to', 'for', 'with', 'and', 'or', 'by', 'from', 'is', 'it', 'its', 'round', 'around', 'into', 'over', 'under', 'that', 'this', 'what', 'one', 'can', 'you', 'please', 'pls', 'i', 'want', 'need', 'see', 'like', 'very', 'big', 'biggest', 'ever', 'just', 'now', 'another', 'new', 'different', 'next', 'more', 'again', 'other', 'generate', 'create', 'give', 'get', 'put', 'boys', 'finally', 'neural', 'map', 'screen', 'hologramic', 'holographic', 'representation', 'version', 'look', 'rendered', 'drawn']);
/** The words of a name, and each pair of neighbours written as one ("black hole" is also "blackhole"). */
const words = (s) => { const w = libraryWords(s).filter((x) => !FILLER.has(x)); return [...new Set([...w, ...w.slice(1).map((x, i) => w[i] + x)])]; };

/** The user's own words asking for a new or changed version: only these get a fresh build over a kept look. */
export const ASKS_FRESH = /\b(new (one|version)|another (version|take)|from scratch|re-?(do|make|build)|build (me )?(a )?new|different (version|one|look)|change|make it|more|less|bigger|smaller|faster|slower)\b/i;

// ---- what a look is
const NOT_DRAWN = new Set(['id', 'title', 'subtitle', 'accuracy', 'source', 'narration']);
const sorted = (v) => (Array.isArray(v) ? v.map(sorted) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])])) : v);
const drawing = (look) => (look?.kind === 'glb' ? ['glb', String(look.glb?.sha256 ?? '')] : ['plan', sorted(Object.fromEntries(Object.entries(look?.plan ?? {}).filter(([k]) => !NOT_DRAWN.has(k))))]);
/** look: {kind: 'plan', plan} or {kind: 'glb', glb: {sha256}}, with profile and style. */
export const lookKey = (look) => shaderKey(JSON.stringify([drawing(look), String(look?.profile ?? ''), String(look?.style ?? '')]));
/** jarvis-live's own key for a shader scene (shaders.js lookOf): what its rejected list remembers; null otherwise. */
export function legacyKey(scene) {
  const parts = scene?.kind === 'scene' && Array.isArray(scene.parts) ? scene.parts.filter((x) => x?.type === 'shader') : [];
  if (!parts.length) return null;
  return shaderKey(JSON.stringify(parts.map((x) => [x.fragment, x.vertex ?? '', Object.entries(x.uniforms ?? {}).sort(([a], [b]) => (a < b ? -1 : 1)), x.shape ?? 'plane', x.size ?? 1, x.side ?? '', x.blending ?? '', !!x.billboard])));
}

export function createLooks({ file, now = () => Date.now() } = {}) {
  const read = () => {
    try {
      const v = JSON.parse(fs.readFileSync(file, 'utf8'));
      const list = (x) => (Array.isArray(x) ? x : []);
      return { entries: list(v.entries), recent: list(v.recent), rejected: list(v.rejected), killed: list(v.killed) };
    } catch { return { entries: [], recent: [], rejected: [], killed: [] }; }
  };
  let state = read();
  // Written whole, through a temp file and a rename, so a crash never leaves half a library.
  const save = () => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(state));
      fs.renameSync(tmp, file);
    } catch { /* kept in memory */ }
  };
  const wordsOf = (name, look) => words(`${name ?? ''} ${look?.plan?.title ?? ''} ${look?.plan?.subtitle ?? ''}`);

  function score(look, n, name, title) {
    const out = { added: [], dropped: [], rejected: [] };
    const key = lookKey(look), had = state.entries.find((e) => e.key === key);
    if (n >= RATED_WELL) {
      const label = name || had?.name || title;
      state.entries = [...state.entries.filter((e) => e.key !== key), { key, name: label, words: words(`${label} ${title ?? ''} ${look?.plan?.subtitle ?? ''}`), look, rating: n, at: now() }].slice(-MAX);
      state.rejected = state.rejected.filter((r) => r.key !== key);
      out.added.push(label);
    } else {
      if (had) { state.entries = state.entries.filter((e) => e.key !== key); out.dropped.push(had.name); }
      if (n <= REJECTED) { state.rejected = [...state.rejected.filter((r) => r.key !== key), { key, title, rating: n, at: now() }].slice(-NOPE); out.rejected.push(title); }
    }
    save();
    return out;
  }

  const match = (asked) => {
    const q = words(asked);
    if (!q.length) return [];
    const need = Math.min(2, q.length);
    return state.entries.map((e) => { const name = words(e.name); return { e, shared: q.filter((w) => e.words.includes(w)).length, named: name.length > 0 && name.every((w) => q.includes(w)) }; })
      .filter((x) => x.shared >= need && (x.shared / q.length >= 0.5 || x.named))
      .sort((a, b) => b.shared - a.shared || b.e.rating - a.e.rating || b.e.at - a.e.at)
      .map((x) => x.e);
  };

  return {
    /** A look just went up: it waits for the user's score, found again by this showing's id. */
    shown(look, { id, subject, title } = {}) {
      state.recent = [...state.recent.filter((w) => w.id !== id), { id: String(id), subject: subject ? String(subject).slice(0, 120) : null, title: String(title ?? 'untitled').slice(0, 80), look, at: now() }].slice(-RECENT);
      save();
      return true;
    },
    /** The user scored a showing: used once. */
    rated({ id, score: n } = {}) {
      const at = state.recent.findIndex((w) => w.id === String(id ?? ''));
      if (at < 0 || !Number.isFinite(Number(n))) return { added: [], dropped: [], rejected: [] };
      const [w] = state.recent.splice(at, 1);
      return score(w.look, Number(n), w.subject, w.title);
    },
    /** The kept look for a subject, unless the user's own words ask for a new or changed version. */
    find(subject, { userWords = '' } = {}) {
      if (ASKS_FRESH.test(String(userWords))) return null;
      const e = match(subject)[0];
      return e ? { entry: e, why: `your kept look, rated ${e.rating}/10` } : null;
    },
    /** The user's verdict on a look, when there is one: rejected, kept, or null. */
    verdictFor(look) {
      const keys = [lookKey(look), legacyKey(look?.plan)].filter(Boolean);
      const no = state.rejected.find((r) => keys.includes(r.key));
      if (no) return { ok: false, why: `the user rated this look ${no.rating}/10 before ("${no.title}"); it is not shown again. Change it, or start from a look the user rated well (find_hologram).` };
      const kept = state.entries.find((e) => e.key === keys[0]);
      return kept ? { ok: true, why: `the user rated this look ${kept.rating}/10` } : null;
    },
    match,
    list(subject = '') {
      const rows = String(subject).trim() ? match(subject) : [...state.entries].reverse();
      return rows.map((e) => ({ id: e.key, name: e.name, rating: e.rating, at: e.at }));
    },
    /** A shader the kill switch took off for slowing the screen: never shown again. */
    killed(key, reason) { state.killed = [...state.killed.filter((k) => k.key !== key), { key: String(key), reason: String(reason ?? '').slice(0, 200), at: now() }].slice(-KILLED); save(); },
    isKilled: (key) => state.killed.some((k) => k.key === key),
    /** A look rated before this library listened (the one-off import from jarvis-live). */
    add({ name, look, rating, at }) {
      const key = lookKey(look);
      state.entries = [...state.entries.filter((e) => e.key !== key), { key, name: String(name), words: wordsOf(name, look), look, rating: Number(rating), at: at ?? now() }].slice(-MAX);
      save();
      return key;
    },
    /** A rejection carried over by its key alone (jarvis-live kept only that). */
    addRejected({ key, title, rating, at, legacy = false }) {
      state.rejected = [...state.rejected.filter((r) => r.key !== key), { key: String(key), title: String(title ?? ''), rating: Number(rating), at: at ?? now(), ...(legacy ? { legacy: true } : {}) }].slice(-NOPE);
      save();
    },
    size: () => state.entries.length,
    rejectedCount: () => state.rejected.length,
  };
}
