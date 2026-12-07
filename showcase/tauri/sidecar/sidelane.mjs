// Voice is the conversation lane. While a job runs, something said out loud is never an interruption: pressing the
// talk keys used to abort the running turn (23 turns a day in the logs), and what was said then replaced it.
// When the running job's engine can take a message mid-run (Claude Code, the API), sidekick steers what was said or
// typed straight into it, as Claude Code's own prompt box does, and never comes here. This lane is for an engine that
// can't (Devin's CLI), or a message that arrives as the job ends:
//   - a question (how far along is it, what is it doing, something answerable without tools) is answered alongside by
//     a side call that has no tools, so it cannot act and cannot touch the job;
//   - an instruction for the job is given to it if it can take it now;
//   - talk that isn't meant for Jarvis (to someone else, thinking aloud) is let go, never queued;
//   - anything else is asked about first: queue it, interrupt now, or let it go. Nothing waits in the queue unless the
//     operator pressed Queue it: no answer, or no side model, and it is let go, with a line saying so.
// What Jarvis says back is chosen here from what really happened (taken in, queued, let go), in its own voice: the
// side model's words are used only to answer a question. Only a trusted Interrupt now press may cut a job.
// Tested in test/sidelane.test.mjs.

const KINDS = ['answer', 'note', 'interrupt', 'chatter'];
const one = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

export function sidePrompt(userName = 'the user') {
  return `You are Jarvis, a desktop assistant, in the middle of a job for ${userName}. ${userName} just said something out loud while the job is still running. The job keeps running whatever you answer: you cannot use tools, change anything, look anything up, or stop or restart the job from here. You only decide what kind of remark this is and what to say back.
Reply with one line of JSON and nothing else: {"kind":"answer"|"note"|"interrupt"|"chatter","say":"...","note":"..."}
- answer: a question or a remark you can answer now from what you are told about the job, or from what you already know (how far along it is, what it is doing, a quick fact). say: the answer, one or two short spoken sentences, in the first person.
- note: an instruction or a detail meant for the running job ("make the logo blue", "use the second file"). note: that instruction, complete, in ${userName}'s own terms.
- interrupt: a different request, or anything that needs tools or needs the job to stop, pause or be replaced ("stop", "cancel that", "do this instead", "open my mail"). say: one short question naming what would be interrupted.
- chatter: words not meant for you: talking to someone else, thinking aloud, a half sentence, background noise.
Never say something was done. You and the job are the same assistant: never speak of passing anything on.`;
}

/** What the side model is told about the running job. job: { request, doing, recent: [..], agents, ms } or null. */
export function jobText(job) {
  if (!job) return 'Nothing is known about the job.';
  const mins = Math.max(0, Math.floor((job.ms ?? 0) / 60_000)); // whole minutes gone by
  return [
    `The job: ${one(job.request, 600) || '(a request with no words)'}`,
    `Running for: ${mins < 1 ? 'under a minute' : `${mins} min`}`,
    `Doing right now: ${one(job.doing, 160) || 'thinking'}`,
    job.recent?.length ? `Done so far (newest first):\n${job.recent.slice(0, 10).map((r) => `- ${one(r, 120)}`).join('\n')}` : 'Done so far: nothing finished yet.',
    job.agents ? `Background agents:\n${one(job.agents, 900)}` : '',
  ].filter(Boolean).join('\n');
}
export const sideInput = ({ said, job }) => `${jobText(job)}\n\nThey just said: "${one(said, 800)}"`;

/** The side model's reply → { kind, say, note }, or null when it isn't one of the four kinds. */
export function parseSide(raw) {
  const s = String(raw ?? '');
  const a = s.indexOf('{'), b = s.lastIndexOf('}');
  if (a < 0 || b <= a) return null;
  let o;
  try { o = JSON.parse(s.slice(a, b + 1)); } catch { return null; }
  if (!o || !KINDS.includes(o.kind)) return null;
  const say = one(o.say, 400), note = one(o.note, 1200);
  if (o.kind === 'answer' && !say) return null;
  return { kind: o.kind, say, note: o.kind === 'note' ? note : '' };
}

// What Jarvis says back, chosen from what really happened to it.
export const SAID = {
  // A steer: the running engine takes it at its next step (a tool finishing, a turn starting), never mid-sentence.
  steerNext: "Got it. I'll add that at my next step. Say stop if you want me to stop now.",
  steerMore: "Added that too, for my next step.",
  taken: "Working that in now.",
  queued: "Queued: I'll start it as soon as this is done. Stop clears the queue.",
  letGo: "I've left that, since nobody chose. Say it again when I'm done if you still want it.",
  askNote: "I can't add that to what I'm doing right now. Queue it for after, or interrupt now?",
  askUnclear: "I couldn't tell what to do with that while I'm busy. Queue it for after, or interrupt now?",
  askInterrupt: "That would interrupt what I'm doing. Queue it for after, or interrupt now?",
};
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();

/**
 * ask({ system, text }) → { text }: one tool-less model turn. job() → what is running (jobText's input).
 * tell({ heard, text }): show and say the aside. note(text, heard, byVoice) → true only when the running job really
 * took it now. busy() → whether the job is still running. owner() → the job running now (any value that is the same
 * object for the whole job), so a remark is only ever given to, or asked about against, the job it was heard during.
 * choose({ heard, question, signal }) → 'queue' | 'interrupt' | 'drop' ('drop' unless a real press chose otherwise).
 * enqueue(text, { interrupt, byVoice, ...extra }).
 */
export function createSideLane({ userName = 'the user', ask, job, tell, note, choose, enqueue, busy = () => true, owner = () => null, log = () => {} }) {
  const queue = (text, extra, interrupt) => enqueue(text, { ...extra, interrupt, byVoice: extra.byVoice !== false });
  // Dedupe concurrent identical takes and allow at most ONE unanswered interrupt prompt at a time (replace, never stack).
  const inFlight = new Set();
  let pendingInterrupt = null; // { key, ctl, superseded, settled }
  // Stop (clearPending) moves this on: a remark still being read by the side model when Stop came is let go, never run.
  let epoch = 0;
  return {
    /** Something was said while a job runs. extra: what rode along (a picture, marks). → what became of it. */
    async heard(said, extra = {}) {
      const text = String(said ?? '').trim();
      if (!text) return 'nothing';
      const key = norm(text);
      const t0 = Date.now();
      let why = '';
      const done = (kind) => { log('side', { kind, ...(why ? { why } : {}), chars: text.length, ms: Date.now() - t0 }); return kind; };
      if (key && (inFlight.has(key) || (pendingInterrupt && pendingInterrupt.key === key))) return done('deduped');
      if (key) inFlight.add(key);
      const gen = epoch, mine = owner();
      let r = null;
      try {
        try { r = parseSide((await ask({ system: sidePrompt(userName), text: sideInput({ said: text, job: job() }) }))?.text); }
        catch (e) { log('side_failed', { error: String(e?.message ?? e).slice(0, 200) }); }
      } finally {
        if (key) inFlight.delete(key);
      }
      why = r ? r.kind : 'unclear';
      if (gen !== epoch) { why = 'stopped'; return done('cancelled'); } // Stop came while it was being read
      if (r?.kind === 'answer') { tell({ heard: text, text: r.say }); return done('answer'); }
      // Chatter is let go only when it was spoken (hands-free listening hears the room); typed text is always meant.
      if (r?.kind === 'chatter' && extra.byVoice !== false) return done('ignored');
      // The job it was said during has ended (another may run now): it is not given to, or asked about against, that
      // one. Like the job ending below, it is simply the next request.
      if (owner() !== mine) { queue(text, extra, false); return done('after_job'); }
      // A note goes into the job only as words: one with a picture or marks is asked about, so nothing is dropped.
      const withParts = !!(extra.image || extra.note);
      // Passed on, not yet taken: the sidekick says so where it steers (steerAck), once, truthfully.
      if (r?.kind === 'note' && !withParts && note(r.note || text, text, extra.byVoice) === true) return done('noted');
      // The job ended while the side model read it: nothing to interrupt any more, it is simply the next request.
      if (!busy()) { queue(text, extra, false); return done('after_job'); }
      // Everything else is the operator's to decide: an instruction the job can't take now, a request that would
      // interrupt, or one the side model couldn't read (or there is none). Never queued, never interrupting, unasked.
      const question = !r || r.kind === 'chatter' ? SAID.askUnclear : r.kind === 'note' ? SAID.askNote : (r.say || SAID.askInterrupt);
      // At most one prompt open at a time (dedupe identical, replace any unanswered earlier one).
      if (pendingInterrupt) {
        if (key && pendingInterrupt.key === key) return done('deduped');
        pendingInterrupt.superseded = true;
        pendingInterrupt.ctl.abort();
      }
      const me = { key, ctl: new AbortController(), superseded: false, settled: false };
      pendingInterrupt = me;
      let pick = 'drop', answered = false;
      try {
        pick = await choose({ heard: text, question, signal: me.ctl.signal });
        answered = pick === 'queue' || pick === 'interrupt' || pick === 'drop';
      } catch (e) {
        if (!me.superseded) log('side_failed', { error: String(e?.message ?? e).slice(0, 200) });
      } finally {
        if (pendingInterrupt === me) pendingInterrupt = null;
      }
      if (me.settled) { queue(text, extra, false); return done('after_job'); } // the job ended while they were asked
      if (me.superseded) return done('replaced');
      if (pick === 'interrupt') { queue(text, extra, true); return done('interrupted'); }
      if (pick === 'queue') { queue(text, extra, false); tell({ heard: text, text: SAID.queued }); return done('queued'); }
      if (!answered) tell({ heard: text, text: SAID.letGo }); // nobody chose: let go, and they hear so
      return done(answered ? 'dropped' : 'let_go');
    },
    /** The job ended: an unanswered question has nothing left to interrupt, so what was said runs next. */
    settle() {
      if (!pendingInterrupt) return;
      pendingInterrupt.settled = true;
      pendingInterrupt.ctl.abort();
      pendingInterrupt = null;
    },
    /** Stop (or focus): an unanswered prompt, and any remark still being read, is let go. */
    clearPending() {
      epoch++;
      if (!pendingInterrupt) return;
      pendingInterrupt.superseded = true;
      pendingInterrupt.ctl.abort();
      pendingInterrupt = null;
    },
  };
}

// ---------- spoken key words (Item 6: "listen now" and "focus") ----------
const escRe = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// Phrases that belong to the timed "focus block" feature (start_focus) rather than the foreground-interrupt keyword.
const FOCUS_BLOCK_HEAD = /^(?:for\b|block\b|blocks\b|session\b|sessions\b|timer\b|mode\b|until\b|without\s+distractions?\b|\d+\s*(?:m|min|mins|minute|minutes|h|hr|hrs|hour|hours)\b)/i;
const FOCUS_BLOCK_FOR = /\bfor\s+(?:\d+|a|an|half|one|two|three|four)\s*(?:m|min|mins|minute|minutes|h|hr|hrs|hour|hours|while)\b/i;
const LISTEN_DONE_RE = /(?:^|[\s,;:\-—]+|(?<=[.!?])\s+)(?:i['’]?m|i\s+am)\s+done[\s.!?]*$/i;

/**
 * Check if a spoken take starts with "listen now" or "focus" (after an optional "Hey Jarvis" / wake word,
 * case-insensitive). Returns { kind: 'listen_now', rest } | { kind: 'focus', point } | null.
 * Focus-block requests ("focus for 45 minutes", "focus block", etc.) return null so they reach start_focus.
 */
export function matchVoiceKeyword(raw, { wakeWord = 'Jarvis' } = {}) {
  const text = String(raw ?? '').trim();
  if (!text) return null;
  const names = [...new Set(['jarvis', String(wakeWord || 'jarvis').trim().toLowerCase()].filter(Boolean))];
  const wakeRe = new RegExp(`^hey\\s+(?:${names.map(escRe).join('|')})(?:\\s*[,:.!\\-—]+\\s*|\\s+|$)`, 'i');
  const stripped = text.replace(wakeRe, '').trim();
  if (!stripped) return null;

  const listenM = stripped.match(/^listen\s+now(?:\s*[,:.!\-—]+\s*|\s+|$)([\s\S]*)$/i);
  if (listenM) return { kind: 'listen_now', rest: listenM[1].trim() };

  const focusM = stripped.match(/^focus(?:\s*[,:.!\-—]+\s*|\s+|$)([\s\S]*)$/i);
  if (focusM) {
    const rest = focusM[1].trim();
    if (rest && (FOCUS_BLOCK_HEAD.test(rest) || FOCUS_BLOCK_FOR.test(rest))) return null;
    const point = !rest ? '' : /^on\s+/i.test(rest) ? `Focus ${rest}` : rest;
    return { kind: 'focus', point };
  }
  return null;
}

/**
 * What Jarvis says about steers, truthfully: the running engine takes one at its next step, not when it is said, and a
 * model call can run for minutes before that step comes. The first one waiting is said once (out loud when replies are);
 * more while it waits are only shown, so a remark never gets a spoken answer in a loop. When the engine really takes one
 * (its steering_message), the oldest one waiting is shown as taken, without a voice.
 * show(heard, text, { silent, key }) puts it beside the job; one key per remark, so "taken" updates the remark's own
 * entry instead of adding a second one.
 */
// Keys unique across sidecar restarts (the overlay keeps its pins) and across instances: one process-wide counter.
import { randomUUID } from 'node:crypto';
const STEER_RUN = `${Date.now().toString(36)}${randomUUID().slice(0, 4)}`;
let steerKeys = 0;
export function steerAck(show) {
  const waiting = [];
  return {
    pushed(heard) {
      const more = waiting.length > 0, w = { heard: String(heard ?? ''), key: `steer-${STEER_RUN}-${++steerKeys}` };
      show(w.heard, more ? SAID.steerMore : SAID.steerNext, { silent: more, key: w.key });
      waiting.push(w);
    },
    taken() {
      if (!waiting.length) return false;
      const w = waiting.shift();
      show(w.heard, SAID.taken, { silent: true, key: w.key });
      return true;
    },
    reset() { waiting.length = 0; },
    get waiting() { return waiting.length; },
  };
}

// Whole messages that mean the Stop button. Only the whole message counts: "stop using the green logo" is an instruction.
const STOP_PHRASES = new Set(['stop', 'stop it', 'stop that', 'stop now', 'stop everything', 'stop working', 'cancel', 'cancel it',
  'cancel that', 'abort', 'halt', 'enough', 'that s enough', 'стоп', 'спри', 'спри се', 'спирай', 'спри веднага', 'спри сега',
  'спри го', 'спри това', 'спрете', 'откажи', 'прекрати', 'стига', 'достатъчно']);
const STOP_LEAD = ['hey', 'ok', 'okay', 'please', 'хей', 'моля'], STOP_TAIL = ['please', 'моля'];
/** Whether a whole utterance or typed message is only a stop command, with an optional wake name and "please" around it. */
export function matchStopCommand(raw, { wakeWord = 'Jarvis' } = {}) {
  let s = norm(raw);
  if (!s) return false;
  const names = [...new Set(['jarvis', 'джарвис', 'джарвисе', norm(wakeWord)].filter(Boolean))];
  const lead = [...STOP_LEAD, ...names], tail = [...STOP_TAIL, ...names];
  for (let again = true; again;) {
    again = false;
    for (const p of lead) if (s.startsWith(`${p} `)) { s = s.slice(p.length + 1); again = true; }
    for (const p of tail) if (s.endsWith(` ${p}`)) { s = s.slice(0, -p.length - 1); again = true; }
  }
  s = s.split(' ').filter((w, i, a) => w !== a[i - 1]).join(' '); // "stop stop stop"
  return STOP_PHRASES.has(s);
}

/** Check if an utterance ends with "I'm done" / "im done" / "i am done", returning the text before it without the closing phrase. */
export function parseListenDone(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { done: false, before: '' };
  if (!LISTEN_DONE_RE.test(text)) return { done: false, before: text };
  const before = text.replace(LISTEN_DONE_RE, '').trim();
  return { done: true, before };
}
