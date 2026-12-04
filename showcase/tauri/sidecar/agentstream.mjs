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

/** Calls onStall once nothing has arrived for `ms`. A tool running (it may be waiting on the user) pauses it. */
export function stallWatch(ms, onStall) {
  return modelWatch({ amberMs: ms, speakMs: ms, abortMs: ms, onStall });
}
