// Voice is the conversation lane. While a job runs, something said out loud is never an interruption: pressing the
// talk keys used to abort the running turn (23 turns a day in the logs), and what was said then replaced it. Now a
// spoken request that arrives while a job runs comes here instead:
//   - a question (how far along is it, what is it doing, something answerable without tools) is answered alongside by
//     a side call that has no tools, so it cannot act and cannot touch the job;
//   - an instruction for the job is noted and handed to it;
//   - anything that would interrupt asks the operator first, and "queue it" is the answer when nobody chooses.
// With no side model, or an answer that can't be read, the request simply waits its turn. Typed text is the other
// lane too: typed text goes through the same decisions, and only a trusted Interrupt now press may cut a job.
// Tested in test/sidelane.test.mjs.

const KINDS = ['answer', 'note', 'interrupt'];
const one = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; };

export function sidePrompt(userName = 'the user') {
  return `You are Jarvis, a desktop assistant, in the middle of a job for ${userName}. ${userName} just said something out loud while the job is still running. The job keeps running whatever you answer: you cannot use tools, change anything, look anything up, or stop or restart the job from here. You only decide what kind of remark this is and what to say back.
Reply with one line of JSON and nothing else: {"kind":"answer"|"note"|"interrupt","say":"...","note":"..."}
- answer: a question or a remark you can answer now from what you are told about the job, or from what you already know (how far along it is, what it is doing, a quick fact). say: the answer, one or two short spoken sentences.
- note: an instruction or a detail meant for the running job ("make the logo blue", "use the second file"). note: that instruction, complete, in ${userName}'s own terms. say: a few words confirming it.
- interrupt: a different request, or anything that needs tools or needs the job to stop, pause or be replaced ("stop", "cancel that", "do this instead", "open my mail"). say: one short sentence saying what would be interrupted, as a question.
Never say something was done. If you are not sure, choose interrupt: ${userName} is then asked, and nothing is lost.`;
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

/** The side model's reply → { kind, say, note }, or null when it isn't one of the three kinds. */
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

const QUEUED = "I'm still on the current job. I've queued that for as soon as it's done.";
const norm = (s) => String(s ?? '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();

/**
 * ask({ system, text }) → { text }: one tool-less model turn. job() → what is running (jobText's input).
 * tell({ heard, text }): show and say the aside. note(text) → true when the running job took it now.
 * choose({ heard, question, signal }) → 'queue' | 'interrupt' | 'drop'. enqueue(text, { interrupt, byVoice, ...extra }).
 */
export function createSideLane({ userName = 'the user', ask, job, tell, note, choose, enqueue, log = () => {} }) {
  const queue = (text, extra, interrupt) => enqueue(text, { ...extra, interrupt, byVoice: extra.byVoice !== false });
  // Dedupe concurrent identical takes and allow at most ONE unanswered interrupt prompt at a time (replace, never stack).
  const inFlight = new Set();
  let pendingInterrupt = null; // { key, ctl, superseded }
  return {
    /** Something was said while a job runs. extra: what rode along (a picture, marks). → what became of it. */
    async heard(said, extra = {}) {
      const text = String(said ?? '').trim();
      if (!text) return 'nothing';
      const key = norm(text);
      const t0 = Date.now();
      const done = (kind) => { log('side', { kind, chars: text.length, ms: Date.now() - t0 }); return kind; };
      if (key && (inFlight.has(key) || (pendingInterrupt && pendingInterrupt.key === key))) return done('deduped');
      if (key) inFlight.add(key);
      let r = null;
      try {
        try { r = parseSide((await ask({ system: sidePrompt(userName), text: sideInput({ said: text, job: job() }) }))?.text); }
        catch (e) { log('side_failed', { error: String(e?.message ?? e).slice(0, 200) }); }
      } finally {
        if (key) inFlight.delete(key);
      }
      // No side model, or an answer that can't be read: never an interruption. The request waits its turn.
      if (!r) { queue(text, extra, false); tell({ heard: text, text: QUEUED }); return done('queued'); }
      if (r.kind === 'answer') { tell({ heard: text, text: r.say }); return done('answer'); }
      if (r.kind === 'note') {
        const taken = note(r.note || text) === true;
        if (!taken) queue(text, extra, false);
        tell({ heard: text, text: r.say || (taken ? "Noted. I'll work that in." : "Noted. I'll get to that as soon as this is done.") });
        return done(taken ? 'noted' : 'queued');
      }
      // It would interrupt: at most one interrupt prompt open at a time (dedupe identical, replace any unanswered earlier one).
      if (pendingInterrupt) {
        if (key && pendingInterrupt.key === key) return done('deduped');
        pendingInterrupt.superseded = true;
        pendingInterrupt.ctl.abort();
      }
      const me = { key, ctl: new AbortController(), superseded: false };
      pendingInterrupt = me;
      let pick = 'queue';
      try {
        pick = await choose({ heard: text, question: r.say || "That would interrupt what I'm doing. Queue it for after, or interrupt now?", signal: me.ctl.signal });
      } catch (e) {
        if (!me.superseded) log('side_failed', { error: String(e?.message ?? e).slice(0, 200) });
      } finally {
        if (pendingInterrupt === me) pendingInterrupt = null;
      }
      if (me.superseded) return done('replaced');
      if (pick === 'interrupt') { queue(text, extra, true); return done('interrupted'); }
      if (pick === 'drop') return done('dropped');
      queue(text, extra, false);
      tell({ heard: text, text: "Queued. I'll start it as soon as this is done." });
      return done('queued');
    },
    /** Cancel any unanswered interrupt prompt (e.g. when the job finishes or is stopped). */
    clearPending() {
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

/** Check if an utterance ends with "I'm done" / "im done" / "i am done", returning the text before it without the closing phrase. */
export function parseListenDone(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return { done: false, before: '' };
  if (!LISTEN_DONE_RE.test(text)) return { done: false, before: text };
  const before = text.replace(LISTEN_DONE_RE, '').trim();
  return { done: true, before };
}
