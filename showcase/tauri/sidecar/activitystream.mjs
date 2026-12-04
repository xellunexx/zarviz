// The ordered activity stream behind the capsule strip. One process-local sequence, privacy-safe plain words only:
// a row may name a file, app, site or program, never a path, typed text, command arguments or a credential.
import { describe } from './activity.mjs';

export const ACTIVITY_TICK_MS = 2_000;
export const ACTIVITY_TICK_DEAD_MS = 6_000;
export const MODEL_WAIT_AMBER_MS = 20_000;
export const MODEL_WAIT_SPEAK_MS = 60_000;
export const MODEL_ABORT_MS = 180_000;

const PHASES = new Set(['heard', 'sign_in', 'thinking', 'answering', 'tool', 'speaking', 'agent', 'background', 'done', 'refused', 'stalled', 'stopped']);
const STATES = new Set(['running', 'done', 'failed', 'waiting']);
const clip = (s, n = 96) => {
  s = String(s ?? '').replace(/[\\/]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
};
const generic = (name) => [`Using ${clip(name, 32)}`, `Used ${clip(name, 32)}`];

/**
 * send(event) goes to the overlay; log(event) writes the day log. Both receive the same object shape:
 * {seq, at, turn, phase, state, text, ms?}. seq is assigned only here, so renderers never have to reorder by time.
 */
export function createActivityStream({ now = () => Date.now(), send = () => {}, log = () => {} } = {}) {
  let seq = 0;
  const tools = new Map();
  const emit = ({ turn = null, phase, state = 'running', text = '', ms }) => {
    if (!PHASES.has(phase) || !STATES.has(state)) throw new Error(`bad activity event ${phase}/${state}`);
    const e = { seq: ++seq, at: now(), turn, phase, state, text: clip(text), ...(ms != null ? { ms: Math.max(0, Math.round(ms)) } : {}) };
    send(e);
    log(e);
    return e;
  };
  const toolWords = (name, args) => describe(name, args) ?? generic(name);
  return {
    emit,
    heard: (turn) => emit({ turn, phase: 'heard', state: 'running', text: 'Heard you' }),
    signIn: (text, failed = false) => emit({ phase: 'sign_in', state: failed ? 'failed' : 'done', text }),
    thinking: (turn, model) => emit({ turn, phase: 'thinking', state: 'running', text: `Thinking, ${clip(model, 32)}` }),
    thought: (turn, text) => emit({ turn, phase: 'thinking', state: 'running', text: clip(text) }),
    answering: (turn) => emit({ turn, phase: 'answering', state: 'running', text: 'Answering' }),
    speaking: (turn) => emit({ turn, phase: 'speaking', state: 'running', text: 'Speaking' }),
    spoken: (turn, startedAt) => emit({ turn, phase: 'speaking', state: 'done', text: 'Speaking', ms: startedAt == null ? undefined : now() - startedAt }),
    toolStart(turn, id, name, args = {}, phase = 'tool') {
      const words = toolWords(name, args);
      tools.set(id, { words, at: now(), name });
      const label = phase === 'agent' ? 'Starting agent' : words[0];
      return emit({ turn, phase, state: 'running', text: label });
    },
    toolEnd(turn, id, isError = false, phase = 'tool') {
      const t = tools.get(id) ?? { words: generic('tool'), at: now(), name: 'tool' };
      tools.delete(id);
      if (phase === 'agent') return emit({ turn, phase, state: isError ? 'failed' : 'done', text: isError ? 'Agent did not start' : 'Agent started', ms: now() - t.at });
      const label = t.words[1];
      return emit({ turn, phase, state: isError ? 'failed' : 'done', text: isError ? `Couldn't finish: ${label.charAt(0).toLowerCase()}${label.slice(1)}` : label, ms: now() - t.at });
    },
    agentDone: (turn, name, failed = false, ms) => emit({ turn, phase: 'agent', state: failed ? 'failed' : 'done', text: failed ? `${clip(name, 32)} failed` : `${clip(name, 32)} finished`, ms }),
    background: (text, state = 'running', ms) => emit({ phase: 'background', state, text, ms }),
    done: (turn, ms, calls = 0) => emit({ turn, phase: 'done', state: 'done', text: `Done in ${Math.max(1, Math.round((ms ?? 0) / 1000))}s · ${calls} model calls`, ms }),
    refused: (turn, text) => emit({ turn, phase: 'refused', state: 'failed', text }),
    stalled: (turn, text, ms) => emit({ turn, phase: 'stalled', state: 'waiting', text, ms }),
    stopped: (turn, ms) => emit({ turn, phase: 'stopped', state: 'failed', text: 'Stopped', ms }),
    close(turn, { speaking = false, ms } = {}) {
      if (speaking) emit({ turn, phase: 'speaking', state: 'failed', text: 'Speaking stopped', ms });
      return emit({ turn, phase: 'stopped', state: 'failed', text: 'Stopped', ms });
    },
  };
}

/** For tests and the privacy test: the exact display words for a tool, including the generic fallback. */
export function streamToolWords(name, args = {}) {
  return describe(name, args) ?? generic(name);
}
