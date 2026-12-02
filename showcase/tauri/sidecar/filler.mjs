// The filler: something heard within 1.5 s of a spoken request. Measured 2 Dec 2026, the first sound of a reply came
// 17.8 s after the request in the middle case, and on the Devin route nothing of the reply reaches Jarvis until it is
// all but finished. The voice already has short ready-made lines ("One sec.", speaker.mjs beat()) for when a slow tool
// starts; this plays one as soon as 1.5 s pass with nothing said, instead of only before a tool.
//
// The model is also told to say a short line before anything slow ("On it, checking Paris."). Once the filler has
// played, that line would be a second one, so the model's first words are held: dropped if a tool starts (they were
// that line), said if they grow past FILLER_HOLD_CHARS, start a new line, or the turn ends (they were the answer).
// The screen already tells a beat from an answer the same way (sidekick.mjs releaseBeat).
//
// Off with the setting filler: false.
export const FILLER_MS = 1500;
export const FILLER_HOLD_CHARS = 40;

/**
 * One reply's filler. voice: the reply's voice (null: replies are text, nothing to do); push(text): the words on to
 * the voice. → { text(t), tool(), flush(), stop() }: text() for every piece of the model's words, tool() when a tool
 * call starts, flush() when a model turn ends without a tool, stop() when the reply ends.
 */
export function createFiller({ voice, push, ms = FILLER_MS, setTimer = setTimeout, clearTimer = clearTimeout, onPlayed = () => {} }) {
  let timer = null, hold = null, started = Date.now();
  const cancel = () => { if (timer !== null) { clearTimer(timer); timer = null; } };
  if (voice && ms > 0) {
    timer = setTimer(() => { timer = null; if (voice.beat()) { hold = ''; onPlayed(Date.now() - started); } }, ms);
    timer?.unref?.();
  }
  const release = (drop) => { if (hold === null) return; const t = hold; hold = null; if (!drop && t) push(t); };
  return {
    text(t) {
      if (!t) return;
      cancel();
      if (hold === null) return push(t);
      hold += t;
      if (hold.length > FILLER_HOLD_CHARS || /\n/.test(hold)) release(false);
    },
    tool() { cancel(); release(true); },
    flush() { release(false); },
    stop() { cancel(); release(false); },
  };
}
