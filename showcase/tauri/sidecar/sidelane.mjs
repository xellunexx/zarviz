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

/**
 * ask({ system, text }) → { text }: one tool-less model turn. job() → what is running (jobText's input).
 * tell({ heard, text }): show and say the aside. note(text) → true when the running job took it now.
 * choose({ heard, question }) → 'queue' | 'interrupt' | 'drop'. enqueue(text, { interrupt, byVoice, ...extra }).
 */
export function createSideLane({ userName = 'the user', ask, job, tell, note, choose, enqueue, log = () => {} }) {
  const queue = (text, extra, interrupt) => enqueue(text, { ...extra, interrupt, byVoice: extra.byVoice !== false });
  return {
    /** Something was said while a job runs. extra: what rode along (a picture, marks). → what became of it. */
    async heard(said, extra = {}) {
      const text = String(said ?? '').trim();
      if (!text) return 'nothing';
      const t0 = Date.now();
      let r = null;
      try { r = parseSide((await ask({ system: sidePrompt(userName), text: sideInput({ said: text, job: job() }) }))?.text); }
      catch (e) { log('side_failed', { error: String(e?.message ?? e).slice(0, 200) }); }
      const done = (kind) => { log('side', { kind, chars: text.length, ms: Date.now() - t0 }); return kind; };
      // No side model, or an answer that can't be read: never an interruption. The request waits its turn.
      if (!r) { queue(text, extra, false); tell({ heard: text, text: QUEUED }); return done('queued'); }
      if (r.kind === 'answer') { tell({ heard: text, text: r.say }); return done('answer'); }
      if (r.kind === 'note') {
        const taken = note(r.note || text) === true;
        if (!taken) queue(text, extra, false);
        tell({ heard: text, text: r.say || (taken ? "Noted. I'll work that in." : "Noted. I'll get to that as soon as this is done.") });
        return done(taken ? 'noted' : 'queued');
      }
      // It would interrupt: the operator decides, and waiting is the answer when nobody does.
      let pick = 'queue';
      try { pick = await choose({ heard: text, question: r.say || "That would interrupt what I'm doing. Queue it for after, or interrupt now?" }); }
      catch (e) { log('side_failed', { error: String(e?.message ?? e).slice(0, 200) }); }
      if (pick === 'interrupt') { queue(text, extra, true); return done('interrupted'); }
      if (pick === 'drop') return done('dropped');
      queue(text, extra, false);
      tell({ heard: text, text: "Queued. I'll start it as soon as this is done." });
      return done('queued');
    },
  };
}
