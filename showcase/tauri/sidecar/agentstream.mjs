// gg-agent also rejects a stream's result promise when a request fails. Nothing awaits it while we iterate,
// so Node treats it as unhandled and exits. The error still reaches the caller through the events.
export function agentEvents(stream) {
  const events = stream[Symbol.asyncIterator](); // claim the events first so then() doesn't drain them
  stream.then(undefined, () => {});
  return events;
}

/** The one automatic retry after a silent model call: the request payload is unchanged; only its retry note is new. */
export function retryAfterSilentModel(request, notice, count) {
  return { ...request, info: { text: notice, requestText: request.text, quiet: true, count } };
}

/** Truthful model liveness: waiting thresholds, then one abort. A running tool pauses every timer. */
export function modelWatch({ amberMs, speakMs, abortMs, onWaiting = () => {}, onStall, setTimer = setTimeout, clearTimer = clearTimeout }) {
  const tools = new Set();
  let timers = [], done = false, spoke = false;
  const clear = () => { for (const t of timers) clearTimer(t); timers = []; };
  const after = (ms, fn) => {
    const t = setTimer(fn, ms);
    t?.unref?.();
    timers.push(t);
  };
  const arm = () => {
    clear();
    if (done || tools.size) return;
    after(amberMs, () => { if (!done && !tools.size) onWaiting(amberMs); });
    after(speakMs, () => { if (!done && !tools.size && !spoke) { spoke = true; onWaiting(speakMs); } });
    after(abortMs, () => { if (!done && !tools.size) { done = true; onStall(); } });
  };
  arm();
  return {
    event(e) {
      if (e?.type === 'tool_call_start') tools.add(e.toolCallId);
      else if (e?.type === 'tool_call_end') tools.delete(e.toolCallId);
      arm();
    },
    stop() { done = true; clear(); },
  };
}

// ponytail: a tool call still being written after 20 s gets its size on the activity line; after 90 s Jarvis says once
// that it is taking long (the stall watch can't: each streamed piece of the call counts as the model being alive).
export const LONG_CALL_SHOW_MS = 20_000;
export const LONG_CALL_SPEAK_MS = 90_000;
/** Watches one tool call being written, driven by its streamed pieces (delta(chars)): onShow(kb, ms) once it has
 *  taken showMs, onSpeak(kb, ms) once at speakMs (with the size shown again). reset() when the call starts running
 *  or the model's turn ends. No timers: when the pieces stop coming, the stall watch is the one that notices. */
export function longCallWatch({ showMs = LONG_CALL_SHOW_MS, speakMs = LONG_CALL_SPEAK_MS, now = Date.now, onShow = () => {}, onSpeak = () => {} } = {}) {
  let at = null, chars = 0, shown = false, spoke = false;
  const kb = () => Math.round(chars / 1024);
  return {
    delta(n) {
      const t = now();
      if (at == null) at = t;
      chars += Math.max(0, Number(n) || 0);
      const ms = t - at;
      if (!spoke && ms >= speakMs) { spoke = true; shown = true; onShow(kb(), ms); onSpeak(kb(), ms); return; }
      if (!shown && ms >= showMs) { shown = true; onShow(kb(), ms); }
    },
    reset() { at = null; chars = 0; shown = false; spoke = false; },
  };
}

/** Calls onStall once nothing has arrived for `ms`. A tool running (it may be waiting on the user) pauses it. */
export function stallWatch(ms, onStall) {
  return modelWatch({ amberMs: ms, speakMs: ms, abortMs: ms, onStall });
}
