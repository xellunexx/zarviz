// What is running right now, on disk. A request used to live only in memory while it ran, so when Jarvis stopped,
// was closed or crashed mid-job, the job was simply gone, and a job that typed text interrupted was dropped the same
// way. Each request is written here the moment it starts, its steps are added as they happen, and it is removed only
// when it ends by itself. So at the next launch whatever was cut off is still here, and the operator is asked whether
// to resume it (sidekick.mjs: a question only they can answer, never skipped). Tested in test/sidelane.test.mjs.
import fs from 'node:fs';
import path from 'node:path';

const one = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };
const MAX_STEPS = 40;

/** file: where the record lives (inside Jarvis's data folder). now(): ms. */
export function createInflight({ file, now = () => Date.now() }) {
  let items = [], seq = 0, current = null;
  try {
    const got = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Array.isArray(got?.items)) items = got.items.filter((i) => i && typeof i.text === 'string' && i.text.trim() && i.id);
  } catch { items = []; } // no record, or an unreadable one: nothing to resume, and the launch goes on
  // Whatever is on record at launch was cut off: still "running" means Jarvis stopped under it.
  for (const i of items) { if (i.state === 'running') { i.state = 'cut'; i.why = 'stopped'; } }
  const save = () => {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const tmp = `${file}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify({ items }, null, 2));
      fs.renameSync(tmp, file);
    } catch { /* a record that can't be written never stops the request itself */ }
  };
  if (items.length) save();
  const find = (id) => items.find((i) => i.id === id);
  return {
    /** A request starts. → its id. */
    begin({ text, byVoice = false, session = null } = {}) {
      const item = { id: `t${now().toString(36)}${(++seq).toString(36)}`, text: String(text ?? ''), byVoice: !!byVoice, session, at: now(), steps: [], state: 'running', why: null };
      if (!item.text.trim()) { current = null; return null; }
      items.push(item); current = item.id;
      save();
      return item.id;
    },
    /** One thing it did or is doing, in a few words. */
    step(label) {
      const i = find(current), s = one(label, 100);
      if (!i || !s || i.steps.at(-1) === s) return;
      i.steps.push(s);
      if (i.steps.length > MAX_STEPS) i.steps.splice(0, i.steps.length - MAX_STEPS);
      save();
    },
    /** It ended by itself (an answer, an error it reported, the operator's own Stop): nothing left to resume. */
    end() { const k = items.findIndex((i) => i.id === current); current = null; if (k >= 0) { items.splice(k, 1); save(); } },
    /** Typed text interrupted it: kept, to be resumed when the operator says. */
    preempt() { const i = find(current); current = null; if (i) { i.state = 'cut'; i.why = 'interrupted'; i.cutAt = now(); save(); } },
    /** What was cut off and has not been decided yet, oldest first. */
    pending: () => items.filter((i) => i.state === 'cut').map((i) => ({ ...i, steps: [...i.steps] })),
    /** Resumed or discarded: off the record. */
    resolve(id) { const k = items.findIndex((i) => i.id === id); if (k < 0) return false; items.splice(k, 1); save(); return true; },
  };
}

/** What the chat is told along with a resumed request: why it stopped and how far it had got. */
export function resumeNote(item) {
  const why = item.why === 'interrupted' ? 'was interrupted by another request' : 'was cut off because Jarvis stopped';
  const done = item.steps?.length ? ` Before that, you had got as far as: ${item.steps.slice(-12).join('; ')}. Check what is really there before redoing any of it.` : ' Nothing had been finished yet.';
  return `(System: this request ${why} before it was finished, and the user chose to resume it.${done})`;
}
/** A resumed request in one piece: what the chat is told, then their own words. */
export const resumeText = (item) => `${resumeNote(item)}\n${item.text}`;

/** The one question asked at launch (and after an interruption). turns: pending(). agents: [{ id, title }].
 *  Optional 4th arg { disputed, missingFiles } folds S05 reconcile flags into the exact same single question.
 *  '' when nothing was cut off or disputed. */
export function resumeQuestion(turns, agents, now = Date.now(), { disputed = [], missingFiles = [] } = {}) {
  const parts = [];
  const age = (t) => {
    const ms = Math.max(0, now - (t.cutAt ?? t.at ?? now));
    return ms < 60_000 ? 'less than a minute ago' : ms < 3_600_000 ? `${Math.floor(ms / 60_000)} min ago` : `${Math.floor(ms / 3_600_000)} h ago`;
  };
  const missingByTurn = new Map();
  for (const m of Array.isArray(missingFiles) ? missingFiles : []) {
    if (!m?.path) continue;
    const key = m.turnId ?? '_';
    if (!missingByTurn.has(key)) missingByTurn.set(key, []);
    missingByTurn.get(key).push(m.path);
  }
  for (const t of turns) {
    const miss = missingByTurn.get(t.id) ?? [];
    const missNote = miss.length ? `, WARNING: ${miss.map((p) => path.basename(p)).join(', ')} is missing on disk` : '';
    parts.push(`"${one(t.text, 90)}" (${t.why === 'interrupted' ? 'interrupted by another request' : 'cut off when Jarvis stopped'}, started ${age(t)}${t.steps?.length ? `, after: ${one(t.steps.at(-1), 50)}` : ''}${missNote})`);
  }
  for (const a of agents) parts.push(`agent "${one(a.title, 60)}" (cut off when Jarvis stopped)`);
  const disputedList = Array.isArray(disputed) ? disputed : [];
  const disputedNote = disputedList.map((d) => `${d.id} "${one(d.text, 70)}" (${d.why})`).join('; ');
  if (!parts.length && !disputedNote) return '';
  const jobLine = parts.length
    ? `${parts.length === 1 ? 'A job was' : `${parts.length} jobs were`} not finished: ${parts.join('; ')}. Resume ${parts.length === 1 ? 'it' : 'them'}?`
    : '';
  const checkLine = disputedNote
    ? `Needs checking before trusting: ${disputedNote}. Reopen, keep done, or inspect?`
    : '';
  return [jobLine, checkLine].filter(Boolean).join(' ');
}
