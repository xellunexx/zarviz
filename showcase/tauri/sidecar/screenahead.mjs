// Reading the front window ahead of the model. 105 of 627 logged turns (29 Nov to 2 Dec 2026) began with the model
// asking for a look at the screen: a whole model round, 15 s in the middle case, spent asking for a read that itself
// takes 0.14 s. For a request that is about the screen, the front window is read as the request arrives and its text
// goes in the live state, so the model can start from it.
//
// It is read when the request arrives, not while they are still speaking: a reading is stamped with the request it
// was made for, and act_in_app refuses ids from an earlier request's reading (tools.mjs). Read on arrival it is fresh
// by construction and its ids work.
//
// Which requests: the setting screenAhead. 'screen' (the default) uses the router's two signals (route.mjs): its
// words for computer use, or a screen job under way (the request before used a screen tool a moment ago). Replayed
// against those logs, the words catch 2 of 77 such requests and the job under way about a third of 105 (it fires on
// 154 turns, 35 of which began with a look). 'always' reads for every request of theirs; 'off' never.
import { environmentSecrets, redactValue } from '@kenkaiiii/gg-ai';
import { isChitchat, jobKinds } from './route.mjs';

export const SCREEN_AHEAD_MODES = ['screen', 'always', 'off'];
export const SCREEN_AHEAD_DEFAULT = 'screen';
/** How long a request waits for the reading before it goes without (a window read takes 0.11 s in the middle case). */
export const SCREEN_AHEAD_WAIT_MS = 400;
/** The most of a reading that is attached (the helper itself gives at most 5,000 + 4,000 characters of page text). */
export const SCREEN_AHEAD_CHARS = 6000;

/**
 * Why this request gets the front window read ahead: 'words' (the router's words for computer use), 'job' (a screen
 * job is under way), 'always' (the setting), or null (it doesn't). Never for a system line, chit-chat or nothing said.
 */
export function frontReadWhy({ mode, text, jobUnderWay = false, canRead = true }) {
  if (!canRead) return null;
  const m = SCREEN_AHEAD_MODES.includes(mode) ? mode : SCREEN_AHEAD_DEFAULT;
  const t = String(text ?? '').trim();
  if (m === 'off' || !t || t.startsWith('(') || isChitchat(t)) return null;
  if (m === 'always') return 'always';
  if (jobKinds(t, { agentCheck: () => false }).includes('computer')) return 'words';
  return jobUnderWay ? 'job' : null;
}

/**
 * The reading as a line of the live state ('' when nothing was read). Long pages are cut, and say so. Credentials on
 * screen are hidden as in a read_window result, which the tool bridge redacts (claudecode.mjs): this reading reaches
 * the model without passing it. secrets: values to hide wherever they appear (default: this process's own).
 */
export function frontReadLine(reading, max = SCREEN_AHEAD_CHARS, { secrets = environmentSecrets(process.env) } = {}) {
  const r = redactValue(String(reading ?? ''), { secrets }).trim();
  if (!r) return '';
  const cut = r.length > max ? `${r.slice(0, max)}\n…(${r.length - max} more characters: read_window gives all of it)` : r;
  return `- The front window, read for this request just now (what read_window gives, and its ids work in act_in_app): start from this, and call read_window only for another window or once something has changed.\n${cut}`;
}
