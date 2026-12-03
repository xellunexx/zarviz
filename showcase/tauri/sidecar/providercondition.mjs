// Provider conditions: what a provider's error says about whether a lane can go on, kept apart by class.
// Until now every limit, burst throttle, overload and billing stop was one "quota", read from any line that mentioned
// a limit (even an agent's own plan line), and a lane that met a 21-second burst limit was ended for good as
// "quota-limited". Here:
//   - Each condition has a class (CONDITION_CLASSES), whether it can be retried (and who says so: the vendor's own
//     structured field, or inferred from the class), when it resets, and when it was observed.
//   - Structured vendor fields come first (any "...retryable": true|false and an error kind/type next to the error
//     line), prose second. Nothing here knows one provider's wording: the patterns are classes of wording.
//   - A reset time is anchored to observedAt (when the line was written), never to when it happens to be read. A
//     relative time ("reset in 21 seconds") is measured from it; an absolute one with a zone ("at 07:37 UTC") is read in
//     that zone; one without a zone is local. When nothing says when, the reset time is null: not measured, never made up.
//   - A condition stops being current when its reset time has passed or newer work was observed after it
//     (conditionStatus), so an old tail line never outranks newer evidence.
// Used by agentmonitor.mjs (external runs, internal agents' failure reasons), lanes.mjs (how a lane ended) and
// limits.mjs (resetAt). Tested in test/providercondition.test.mjs.
// Round 3 (3 Dec, DESIGN-ROUND3.md): a log is read as provider-error EVENTS rebuilt by structure (logevents.mjs), not
// as a slice of lines with a word test each, and both pipes are judged by one function, runCondition, for a live run
// and an ended one alike. A reset time comes only from a clause that says something becomes available (parseResetAt's
// clause gates). The reading from before stays for rollback: classifyCondition(…, { events: false }) and
// parseResetAt(…, { clauses: false }), the settings' "orchestrationRepair": { eventReconstruction, resetClauses }.

import { channelView, runView, startsInsideReport } from './logevents.mjs';

export const CONDITION_CLASSES = ['burst_rate_limit', 'hard_quota', 'auth', 'capacity_overload', 'model_unavailable', 'network', 'vendor_unknown', 'local_runner_failure', 'platform_stall'];
// Conditions that pass by themselves: a later try can work without anyone changing anything.
export const TRANSIENT_CLASSES = new Set(['burst_rate_limit', 'capacity_overload', 'network', 'platform_stall']);
// File modification times and vendor log stamps are read at whole-second precision on some systems: work observed
// within this long of a condition is not counted as newer than it. A tolerance for clock granularity, not a timeout.
export const SUPERSEDE_SLACK_MS = 2000;

const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
const ANSI_RE = /\x1b\[[0-9;?]*[ -/]*[@-~]|\x1b\][^\x07]*(?:\x07|\x1b\\)|\x1b[@-Z\\-_]/g;
const TEST_PASS_RE = /^\s*(?:✓|✔|PASS\b|ok\s+\d+|.*\btests?\s*:\s*passed\b)/i;

// ---------- wording classes (per line) ----------
const BILLING_RE = /\binsufficient[_ ]quota\b|\bcredit\s+balance\b|\bout\s+of\s+credits?\b|\bbilling\b|\bpayment\s+required\b|\b402\b/i;
const AUTH_RE = /\b401\b|\bunauthori[sz]ed\b|\bforbidden\b|\binvalid[_ ](?:x-)?api[_ -]?key\b|\bauthentication\s+(?:required|failed|error)\b|\bnot\s+(?:logged|signed)\s+in\b|\bsigned\s+out\b|\b(?:token|session)\s+(?:has\s+)?expired\b|\bre-?authenticate\b/i;
const RATE_RE = /\brate[-_ ]?limit(?:s|ed|ing)?\b|\btoo\s+many\s+requests\b|\bthrottl\w*|\bslow\s+down\b|\b(?:requests?|tokens?)\s+per\s+(?:second|minute)\b|\b(?:RPM|TPM)\b|\b429\b/i;
// A limit over a long window or a plan is not a burst, even when it is said with "rate limit" or a 429.
const LONG_WINDOW_RE = /\b(?:daily|weekly|monthly|per\s+(?:day|week|month)|usage\s+limit|plan\s+limit)\b/i;
const QUOTA_RE = /\bquota\b|\busage\s+limit\b|\bplan\s+limit\b|\b(?:daily|weekly|monthly|hourly)\s+(?:usage\s+)?limit\b|\bresource[_ ]exhausted\b|\bhit\s+your\s+(?:usage\s+)?limit\b|\blimit\s+(?:has\s+been\s+|was\s+)?(?:reached|exceeded)\b|\bout\s+of\s+quota\b/i;
const CAPACITY_RE = /\boverloaded(?:_error)?\b|\bat\s+capacity\b|\bover\s+capacity\b|\bservice\s+unavailable\b|\btemporarily\s+unavailable\b|\b529\b|\b503\b/i;
const MODEL_RE = /\bmodel[_ ]not[_ ]found\b|\bunknown\s+model\b|\bno\s+such\s+model\b|\bunsupported\s+model\b|\bmodel\b.{0,40}\b(?:does\s+not\s+exist|is\s+not\s+available)\b/i;
const STALL_RE = /\bended\s+(?:its|the)\s+turn\s+without\s+(?:a\s+)?(?:response|output)\b|\bempty\s+(?:response|completion)\s+from\s+(?:the\s+)?model\b/i;
const NETWORK_RE = /\b(?:ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN)\b|\bsocket\s+hang\s+up\b|\bfetch\s+failed\b|\bnetwork\s+error\b|\bbad\s+gateway\b|\bgateway\s+time-?out\b|\b50[24]\b/i;
// A log line counts as an error report only with an error's own marks. A lane's narrative ("found a rate limit
// bypass") is work, not a provider condition. Failure reasons (what a runner says ended a run) need no marks.
const ERROR_PREFIX_RE = /^\W{0,3}(?:error|err|fatal|exception|warn(?:ing)?|traceback|panic|failed|failure)\b/i;
const ERROR_MARK_RE = /\b[A-Z]\w*(?:Error|Exception)\b|\bexceptions?\.\w|\b(?:\w+_error|insufficient_quota|RESOURCE_EXHAUSTED)\b/;
const HTTP_ERROR_RE = /\bhttp(?:\/\d(?:\.\d)?)?\s*[45]\d\d\b|\bstatus(?:\s*code)?\s*[:=]?\s*[45]\d\d\b|\b[45]\d\d\s+[A-Z][a-z]+\b/i;
/** Does a log line carry an error's own marks (a prefix like "Error:", an exception name, an HTTP 4xx/5xx status)? */
export const looksLikeError = (line) => ERROR_PREFIX_RE.test(line) || ERROR_MARK_RE.test(line) || HTTP_ERROR_RE.test(line);

// ---------- structured vendor fields (any vendor: a key ending in "retryable", an error kind or type) ----------
const RETRYABLE_RE = /["']?[\w./:-]*retryable["']?\s*[:=]\s*(true|false)\b/i;
const KIND_RE = /["']?(?:[\w./:-]*\/)?(?:errorKind|error_kind|errorType|error_type|errorCode|error_code)["']?\s*[:=]\s*["']?([\w.-]{1,60})/i;
const TYPE_RE = /["']type["']\s*:\s*["'](\w+_error|insufficient_quota)["']/i;
function classOfKind(kind) {
  const k = String(kind ?? '').toLowerCase();
  if (!k) return null;
  if (/insufficient.?quota|billing|credit|payment/.test(k)) return 'hard_quota';
  if (/rate.?limit|too.?many|throttl/.test(k)) return 'burst_rate_limit';
  if (/overload|capacity/.test(k)) return 'capacity_overload';
  if (/auth|permission|unauthori|forbidden/.test(k)) return 'auth';
  if (/not.?found|no.?such.?model|unknown.?model/.test(k)) return 'model_unavailable';
  return null;
}

function stripAnsi(s) { return String(s ?? '').replace(ANSI_RE, ''); }
function errorText(err) {
  if (err == null) return '';
  if (typeof err !== 'object') return String(err);
  const parts = [];
  for (let e = err, n = 0; e != null && n < 4; e = e.cause, n++) {
    if (typeof e !== 'object') { parts.push(String(e)); break; }
    parts.push(`${e.message ?? ''} ${['status', 'statusCode', 'code', 'type'].map((k) => (e[k] != null && typeof e[k] !== 'object' ? `${k}=${e[k]}` : '')).join(' ')}`.trim());
  }
  return parts.join(' <- ');
}
function linesOf(input) {
  if (input == null) return [];
  if (Array.isArray(input)) return input.flatMap((x) => linesOf(x));
  const text = typeof input === 'object' ? errorText(input) : String(input);
  return stripAnsi(text).replace(/\r\n/g, '\n').split('\n').map((l) => (l.includes('\r') ? l.slice(l.lastIndexOf('\r') + 1) : l).trim()).filter(Boolean);
}

/** The class a line's wording says, or null. */
export function proseClass(line) {
  const s = String(line ?? '');
  if (BILLING_RE.test(s)) return 'hard_quota';
  if (AUTH_RE.test(s)) return 'auth';
  if (RATE_RE.test(s)) return LONG_WINDOW_RE.test(s) ? 'hard_quota' : 'burst_rate_limit';
  if (QUOTA_RE.test(s)) return 'hard_quota';
  if (CAPACITY_RE.test(s)) return 'capacity_overload';
  if (MODEL_RE.test(s)) return 'model_unavailable';
  if (STALL_RE.test(s)) return 'platform_stall';
  if (NETWORK_RE.test(s)) return 'network';
  return null;
}

// ---------- a log line's own time stamp ----------
// "2026-12-03T07:00:00Z …", "[2026-12-03 09:14:41.123] …", with a zone or without one (then local time): when that
// line was written. It is observation metadata, never a reset time (independent review, 3 Dec: the first ISO time in
// an error's block, often the line's own stamp, was read as the provider's reset, so a real quota read reset-passed).
const LINE_STAMP_RE = /^\[?(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:[.,]\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)\]?(?=\s|$)\s*/i;
/** A log line's own stamp, taken off its text. → { at: epoch ms or null, text }. */
export function lineStamp(line) {
  const s = String(line ?? '');
  const m = LINE_STAMP_RE.exec(s);
  if (!m) return { at: null, text: s };
  const at = Date.parse(m[1].replace(' ', 'T').replace(',', '.').replace(/([+-]\d{2})(\d{2})$/, '$1:$2'));
  return Number.isFinite(at) ? { at, text: s.slice(m[0].length) } : { at: null, text: s };
}

// ---------- what belongs to an error's report, and what is newer work ----------
// An error's report is one event, however many lines it is printed on (re-review, 3 Dec: a "Retry-After: 45" line, a
// brace on its own line and the provider's own "Please check your plan and billing details." were each counted as the
// lane working again, so a real quota or burst limit vanished). After the error line, these belong to it:
//   - details: stack frames, "Caused by", JSON fields, brackets on their own (and everything inside brackets opened);
//   - header and error fields: a hyphenated header ("Retry-After: 45", "X-RateLimit-Reset: …") or an error field
//     ("status: 429", "request_id: …");
//   - the provider's own words about the condition: any line whose wording is a condition class, retry notices, and
//     advice (please, upgrade, contact support, documentation, a link, your plan / account / billing / quota);
//   - further lines with an error's own marks.
// Only a line that is none of these is newer work, and only after the whole report does it supersede the condition.
const DETAIL_RE = /^(?:at\s+(?:async\s+)?[\w$.<>[\]]+\s*\(|at\s+\S+:\d+:\d+|["'][^"'\n]{1,80}["']\s*:|\.{3}\s*\d+\s+more\b|caused\s+by\b)/i;
const PUNCT_RE = /^[{}[\]()]+[,;]?$/;
const FIELD_RE = /^(?:[A-Za-z][A-Za-z0-9]*(?:-[A-Za-z0-9]+)+|status|code|type|reason|message|details?|request[_ ]?id|trace[_ ]?id|error[_ ]?(?:code|type|kind|message)?)\s*[:=]\s*\S/i;
// The vendor waiting it out: "Retrying in 20 seconds", "backing off", "will retry".
const WAIT_RE = /\b(?:retrying|retry(?:ing)?\s+(?:in|after)|waiting\s+(?:for|until)|backing\s+off|will\s+retry|try(?:ing)?\s+again\s+(?:in|after|later))\b/i;
const ADVICE_RE = /\bplease\b|\bupgrade\b|\bcontact\s+(?:support|us|your)\b|\bsupport\s+(?:team|ticket)\b|\bdocumentation\b|\bdocs\b|\blearn\s+more\b|\bfor\s+more\s+(?:information|details)\b|https?:\/\/|\byour\s+(?:plan|account|usage|limit|quota|billing|subscription|credits?|api\s+key|organi[sz]ation)\b|\bbilling\b|\bsubscription\b/i;
const nesting = (s) => (String(s).match(/[{[]/g) ?? []).length - (String(s).match(/[}\]]/g) ?? []).length;
/** Does a log line belong to a provider error's report (its details, fields, advice, retry notices, more errors)? */
const ofErrorReport = (t) => looksLikeError(t) || DETAIL_RE.test(t) || PUNCT_RE.test(t) || FIELD_RE.test(t) || WAIT_RE.test(t) || ADVICE_RE.test(t) || !!proseClass(t);
/** Is a log line newer work: something an error's report never says? */
export const isWorkLine = (line) => { const t = lineStamp(line).text.trim(); return !!t && !ofErrorReport(t); };
/**
 * What logevents.mjs needs to know about wording, and nothing more: a line's own stamp, whether a line carries an
 * error's own marks (a header), and whether a line of prose is the provider's own speech about the condition (a
 * condition class, a retry or wait notice, advice to the user). That last one is the only place where wording decides
 * how far an error's report reaches, and only for prose contiguous with the header (DESIGN-ROUND3.md §3.3 U5, §12 A).
 */
export const LOG_VOCABULARY = {
  stamp: (line) => lineStamp(line),
  isHeader: (t) => !TEST_PASS_RE.test(t) && looksLikeError(t),
  providerProse: (t) => !!proseClass(t) || WAIT_RE.test(t) || ADVICE_RE.test(t),
};

// ---------- reset times ----------
const UNITS = 'milliseconds?|millis|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h';
const UNIT_MS = (u) => (/^h/i.test(u) ? HOUR : /^(?:ms|milli)/i.test(u) ? 1 : /^m/i.test(u) ? MIN : 1000);
const DURATION_SEQ = `(?:\\d+(?:\\.\\d+)?\\s*(?:${UNITS})\\b[\\s,]*(?:and\\s+)?)+`;
// The same, with compact compound forms ("21h32m", "1m30s"): a unit may be followed at once by the next number.
const DURATION_SEQ2 = `(?:\\d+(?:\\.\\d+)?\\s*(?:${UNITS})(?:\\b|(?=\\d))[\\s,]*(?:and\\s+)?)+`;
const REL2_RE = new RegExp(`\\b(?:resets?|retry(?:ing)?|try\\s+again|available\\s+again|wait)\\s+(?:in|after|for)\\s+(${DURATION_SEQ2})`, 'i');
const REL_RE = new RegExp(`\\b(?:resets?|retry(?:ing)?|try\\s+again|available\\s+again|wait)\\s+(?:in|after|for)\\s+(${DURATION_SEQ})`, 'i');
// "Retry-After: 45" (seconds, as the HTTP header says it); never the first digits of a date or a clock time.
const RETRY_AFTER_RE = new RegExp(`\\bretry[- ]after\\s*[:=]?\\s*(\\d+(?:\\.\\d+)?)\\b(?![-:.\\d])(?!\\s*(?:${UNITS})\\b)`, 'i');
// A clock time with a zone is the reset only when reset or retry intent governs it in its own clause, with nothing
// saying it is when something happened in between (re-review, 3 Dec: "The failure happened at 13:42 UTC; contact
// support" was read as the reset, and a real quota read reset-passed). "resets at 07:37 UTC", "reset in 21 seconds (at
// 07:37 UTC)", "retry after 13:42 UTC", "limited until 07:50 UTC": a reset. "error at 07:37 UTC", "happened at …",
// "occurred at 07:37 UTC, please retry later" (the intent comes after the time): not.
const UTC_CLOCK_G = /\b(at|until|by|after|from)\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(?:UTC|GMT|Z)\b/gi;
const INTENT_G = /\b(?:resets?|reset(?:ting)?|retry|retrying|try\s+again|available\s+again|available|resum(?:e|es|ing)|lifts?|lifted|refresh(?:es)?|renews?|until)\b/gi;
const EVENT_G = /\b(?:happen(?:s|ed)?|occur(?:s|red)?|fail(?:s|ed)?|logged|started|began|detected|received|reported|recorded|was|were)\b/gi;
const lastIndex = (re, s) => { let at = -1; for (const m of s.matchAll(re)) at = m.index; return at; };
function statedUtcClock(t, base) {
  for (const m of t.matchAll(UTC_CLOCK_G)) {
    const h = Number(m[2]), min = Number(m[3]), s = Number(m[4] ?? 0);
    if (h > 23 || min > 59 || s > 59) continue;
    // The clause the time stands in, up to the time: from the last sentence or clause end before it.
    const from = Math.max(...['.', ';', '!', '?', '\n'].map((c) => t.lastIndexOf(c, m.index - 1))) + 1;
    const lead = `${t.slice(from, m.index)}${m[1]}`;
    const intent = m[1].toLowerCase() === 'until' ? lead.length : lastIndex(INTENT_G, lead);
    if (intent < 0 || lastIndex(EVENT_G, lead) > intent) continue;
    return nearestUtc(base, h, min, s);
  }
  return null;
}
// An ISO time counts as the reset only when it is attached to reset or retry wording ("resets at <t>", "retry after
// <t>", "available again at <t>", "until <t>") or is the value of a reset or retry field ("reset_at": "<t>"). Reset
// wording somewhere else in the text says nothing about a time standing elsewhere in it.
const ISO_TIME = '\\d{4}-\\d{2}-\\d{2}[T ]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?(?:Z|[+-]\\d{2}:?\\d{2})';
const ISO_RESET_RE = new RegExp(`(?:\\b(?:resets?|retry(?:ing)?(?:\\s+after)?|try\\s+again(?:\\s+after)?|available(?:\\s+again)?|until)\\s+(?:at\\s+|on\\s+|after\\s+)?|["']?\\b[\\w-]*(?:reset|retry)[\\w-]*["']?\\s*[:=]\\s*["']?)(${ISO_TIME})(?![\\w:])`, 'i');
const LOCAL_CLOCK_RE = /\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i;

function sumDurations(seq, compact = false) {
  let ms = 0;
  for (const m of String(seq).matchAll(new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${UNITS})${compact ? '(?:\\b|(?=\\d))' : '\\b'}`, 'gi'))) ms += Number(m[1]) * UNIT_MS(m[2]);
  return ms;
}
// The occurrence of a UTC clock time nearest to `base` (a reset is said for the next few hours, never days away).
function nearestUtc(base, h, m, s) {
  const d = new Date(base);
  const at = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), h, m, s);
  if (at < base - DAY / 2) return at + DAY;
  if (at > base + DAY / 2) return at - DAY;
  return at;
}
function headerRetryAfter(headers) {
  if (!headers) return null;
  const v = typeof headers.get === 'function' ? headers.get('retry-after') : headers['retry-after'] ?? headers['Retry-After'];
  return v == null || v === '' ? null : String(v);
}

/**
 * When the provider says the condition resets, anchored to observedAt (epoch ms of when the line was written).
 * → { at, stated, basis } where at is epoch ms or null (not measured), stated is an absolute time the vendor also
 * gave (or null), basis one of 'header' | 'relative' | 'absolute-utc' | 'absolute-iso' | 'absolute-epoch' (a reset
 * field's epoch time) | 'absolute-local' | 'unanchored' (a relative time with no observedAt to measure it from) | null.
 * clauses: false reads as before round 3 (default: the settings' resetClauses switch, on).
 */
export function parseResetAt(text, { observedAt = null, headers = null, retryAfter = null, clauses = null } = {}) {
  return (clauses ?? resetClauses()) ? parseResetAtClauses(text, { observedAt, headers, retryAfter }) : parseResetAtLegacy(text, { observedAt, headers, retryAfter });
}

// ---------- reset times, round 3: only a clause that says something becomes available ----------
// The round-3 review (3 Dec): "The retry attempt at 06:30 UTC failed", "We retried until 06:30 UTC and then gave up"
// and "Reset check at 06:30 UTC found quota still exhausted" each became a reset that had already passed, so a real
// quota read reset-passed and its lane "running". The gate before looked only to the left of the time and took
// "until" as reset intent whatever its subject. Here, in this order (DESIGN-ROUND3.md §6):
//   1. a Retry-After header the caller passes;
//   2. a structured field whose key names a reset or retry (seconds, a duration, epoch seconds or ms, an ISO time);
//   3. a relative duration attached to availability wording, in a clause that does not narrate it;
//   4. an absolute time whose clause passes three gates: (a) the predicate governing it is an availability one, with
//      no narration on either side of the time and no action or event noun before its preposition; (b) "until" only
//      for the condition's own present state, or an imperative to wait; (c) it is not already past when it is said.
// Word classes, not a parser: a phrasing they do not know yields no reset, which keeps a quota current.
const CLOCK_SKEW_MS = 60_000; // stated clock times are cut to the minute (DESIGN-ROUND3.md §12 D)
let resetClausesOn = () => true;
/** The settings' "orchestrationRepair": { "resetClauses": false } switch, for rollback (sidekick.mjs sets the getter). */
export function setResetClauses(get) { resetClausesOn = typeof get === 'function' ? get : () => get !== false; }
const resetClauses = () => { try { return resetClausesOn() !== false; } catch { return true; } };

const CLAUSE_SPLIT_RE = /\.(?=\s|$|["')\]:])|[;!?\n]|,\s+and\b|\band\s+then\b|\bbut\b/i;
const AVAIL_G = /\b(?:resets?|reset(?:ting)?|retry|retrying|try\s+again|available\s+again|available|resum(?:e|es|ing)|lifts?|lifted|refresh(?:es)?|renews?|wait)\b/gi;
// States and schedules that end in -ed: not narration of something that happened.
const NOT_NARRATION = 'limited|unlimited|throttled|blocked|paused|suspended|locked|disabled|restricted|exhausted|capped|scheduled|expected|estimated|allowed|required|needed|supported|lifted|renewed|refreshed|restored|replenished|hundred';
const NARR_SRC = `\\b(?:happen(?:s|ed)?|occur(?:s|red)?|fail(?:s|ed)?|found|began|saw|seen|got|did|ran|sent|hit|kept|was|were|been|had|gave\\s+up|given\\s+up|(?!(?:${NOT_NARRATION})\\b)[a-z]{2,}(?<!e)ed)\\b`;
const NARR_RE = new RegExp(NARR_SRC, 'i');
const NARR_G = new RegExp(NARR_SRC, 'gi');
const EVENT_NOUN_END_RE = /\b(?:attempts?|checks?|requests?|errors?|failures?|runs?|calls?|incidents?|events?|responses?|probes?)\s*$/i;
const UNTIL_STATE_END_RE = /\b(?:rate[- ]?limited|limited|throttled|unavailable|blocked|paused|suspended|locked|disabled|restricted|exhausted|capped|on\s+hold|in\s+effect|not\s+available|closed|down|wait|waiting|retry|try\s+again|available|resume)\s*$/i;
const ISO_ATTACHED_G = new RegExp(`\\b(resets?|retry(?:ing)?(?:\\s+after)?|try\\s+again(?:\\s+after)?|available(?:\\s+again)?|until)\\s+(?:at\\s+|on\\s+|after\\s+)?(${ISO_TIME})(?![\\w:])`, 'gi');
const LOCAL_CLOCK_G = new RegExp(`\\b(resets?|try\\s+again|retry|available(?:\\s+again)?|resum(?:e|es))\\s+(?:at\\s+|after\\s+)?(\\d{1,2})(?::(\\d{2}))?(?![\\d:.-])\\s*(am|pm)?(?!\\s*(?:UTC|GMT|Z\\b|${UNITS})\\b)`, 'gi');
const RESET_KEY = '(?:x-ratelimit-reset(?:-[\\w-]+)?|retry[-_]?after(?:[-_]?(?:ms|millis|seconds?|secs?))?|retryAfter(?:Ms|Seconds|Secs)?|resets?[-_](?:at|in|after|time)|resets?At|resetTime)';
const FIELD_RESET_G = new RegExp(`(?:^|[\\s{,(\\["'])["']?(${RESET_KEY})["']?\\s*[:=]\\s*["']?([^"'}\\n\\]]+)`, 'gi');
const HTTP_DATE_RE = /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun),\s+\d{1,2}\s+[A-Za-z]{3}\s+\d{4}\s+\d{2}:\d{2}:\d{2}\s+GMT/i;

const clausesOf = (t) => t.split(CLAUSE_SPLIT_RE).map((c) => (c ?? '').trim()).filter(Boolean);
// The predicate nearest to the time on its left governs it: an availability one, or narration.
function governedByAvailability(lead) {
  const avail = lastIndex(AVAIL_G, lead), narr = lastIndex(NARR_G, lead);
  return avail >= 0 && avail > narr;
}
// "until": only the condition's own present state ("rate limited until"), or an imperative to wait or retry.
const untilState = (lead) => !/\b(?:was|were|been|had)\b/i.test(lead) && UNTIL_STATE_END_RE.test(lead.trimEnd());
// A structured reset or retry field: → { relMs } | { at, basis } | null.
function resetField(t) {
  const bare = RETRY_AFTER_RE.exec(t);
  if (bare) return { relMs: Number(bare[1]) * 1000 };
  for (const m of t.matchAll(FIELD_RESET_G)) {
    const key = m[1].toLowerCase(), v = m[2].trim().replace(/,$/, '').trim();
    if (/^\d+(?:\.\d+)?$/.test(v)) {
      const n = Number(v);
      if (n >= 1e11) return { at: n, basis: 'absolute-epoch' };
      if (n >= 1e9) return { at: n * 1000, basis: 'absolute-epoch' };
      return { relMs: /(?:ms|millis)$/.test(key) ? n : n * 1000 };
    }
    if (new RegExp(`^${DURATION_SEQ2}$`, 'i').test(v)) return { relMs: sumDurations(v, true) };
    if (new RegExp(`^${ISO_TIME}$`, 'i').test(v) || HTTP_DATE_RE.test(v)) { const d = Date.parse(v.replace(' ', 'T')); if (Number.isFinite(d)) return { at: d, basis: 'absolute-iso' }; }
  }
  // Any key that names a reset or a retry, with an ISO time as its value (as before).
  const iso = new RegExp(`["']?\\b[\\w-]*(?:reset|retry)[\\w-]*["']?\\s*[:=]\\s*["']?(${ISO_TIME})(?![\\w:])`, 'i').exec(t);
  const d = iso ? Date.parse(iso[1].replace(' ', 'T')) : NaN;
  return Number.isFinite(d) ? { at: d, basis: 'absolute-iso' } : null;
}
function clauseRelative(c) {
  const m = REL2_RE.exec(c);
  if (!m || NARR_RE.test(c.slice(m.index + m[0].length))) return null;
  return sumDurations(m[1], true);
}
function clauseUtc(c, base) {
  for (const m of c.matchAll(UTC_CLOCK_G)) {
    const h = Number(m[2]), min = Number(m[3]), s = Number(m[4] ?? 0);
    if (h > 23 || min > 59 || s > 59) continue;
    const lead = c.slice(0, m.index), tail = c.slice(m.index + m[0].length);
    if (NARR_RE.test(tail) || EVENT_NOUN_END_RE.test(lead)) continue;
    if (m[1].toLowerCase() === 'until' ? !untilState(lead) : !governedByAvailability(lead)) continue;
    const at = nearestUtc(base, h, min, s);
    if (at < base - CLOCK_SKEW_MS) continue;
    return at;
  }
  return null;
}
function clauseIso(c, base) {
  for (const m of c.matchAll(ISO_ATTACHED_G)) {
    if (NARR_RE.test(c.slice(m.index + m[0].length))) continue;
    if (/^until$/i.test(m[1]) && !untilState(c.slice(0, m.index))) continue;
    const d = Date.parse(m[2].replace(' ', 'T'));
    if (!Number.isFinite(d) || (base != null && d < base - CLOCK_SKEW_MS)) continue;
    return d;
  }
  return null;
}
function clauseLocal(c, base) {
  for (const m of c.matchAll(LOCAL_CLOCK_G)) {
    if (NARR_RE.test(c.slice(m.index + m[0].length))) continue;
    let hr = Number(m[2]);
    const min = Number(m[3] ?? 0), ap = m[4]?.toLowerCase();
    // "resets 16" reads as a clock as before; after retry wording a bare number is a count, so it needs am/pm or minutes.
    if (!(hr <= 24 && min < 60 && (ap || m[3] || (hr > 12 && /^reset/i.test(m[1]))))) continue;
    if (ap === 'pm' && hr < 12) hr += 12;
    if (ap === 'am' && hr === 12) hr = 0;
    const d = new Date(base); d.setHours(hr % 24, min, 0, 0);
    if (d.getTime() <= base) d.setDate(d.getDate() + 1);
    return d.getTime();
  }
  return null;
}
function parseResetAtClauses(text, { observedAt = null, headers = null, retryAfter = null } = {}) {
  const t = String(text ?? '').split('\n').map((l) => lineStamp(l.trim()).text).join('\n');
  const base = Number.isFinite(observedAt) ? observedAt : null;
  const ra = headerRetryAfter(headers) ?? (retryAfter != null ? String(retryAfter) : null);
  if (ra != null) {
    const n = Number(ra);
    if (Number.isFinite(n)) return base == null ? { at: null, stated: null, basis: 'unanchored' } : { at: base + n * 1000, stated: null, basis: 'header' };
    const d = Date.parse(ra);
    if (Number.isFinite(d)) return { at: d, stated: null, basis: 'header' };
  }
  const field = resetField(t);
  if (field?.at != null) return { at: field.at, stated: field.at, basis: field.basis };
  const cs = clausesOf(t);
  let stated = null, statedBasis = null;
  if (base != null) for (const c of cs) { const at = clauseUtc(c, base); if (at != null) { stated = at; statedBasis = 'absolute-utc'; break; } }
  if (stated == null) for (const c of cs) { const at = clauseIso(c, base); if (at != null) { stated = at; statedBasis = 'absolute-iso'; break; } }
  let relMs = field?.relMs ?? null;
  if (relMs == null) for (const c of cs) { const r = clauseRelative(c); if (r != null) { relMs = r; break; } }
  if (relMs != null && Number.isFinite(relMs)) {
    if (base == null) return { at: stated, stated, basis: stated != null ? statedBasis : 'unanchored' };
    return { at: base + relMs, stated, basis: 'relative' };
  }
  if (stated != null) return { at: stated, stated, basis: statedBasis };
  if (base != null) for (const c of cs) { const at = clauseLocal(c, base); if (at != null) return { at, stated: at, basis: 'absolute-local' }; }
  return { at: null, stated: null, basis: null };
}

/** parseResetAt as it was before round 3 (the clock gate that looks only to the left of the time), kept for rollback. */
function parseResetAtLegacy(text, { observedAt = null, headers = null, retryAfter = null } = {}) {
  // Each line's own stamp is when it was written: taken off before any reset time is looked for.
  const t = String(text ?? '').split('\n').map((l) => lineStamp(l.trim()).text).join('\n');
  const base = Number.isFinite(observedAt) ? observedAt : null;
  const ra = headerRetryAfter(headers) ?? (retryAfter != null ? String(retryAfter) : null);
  if (ra != null) {
    const n = Number(ra);
    if (Number.isFinite(n)) return base == null ? { at: null, stated: null, basis: 'unanchored' } : { at: base + n * 1000, stated: null, basis: 'header' };
    const d = Date.parse(ra);
    if (Number.isFinite(d)) return { at: d, stated: null, basis: 'header' };
  }
  // An absolute time the vendor states, in a zone that is named.
  let stated = null, statedBasis = null;
  const utc = base != null ? statedUtcClock(t, base) : null;
  if (utc != null) { stated = utc; statedBasis = 'absolute-utc'; }
  if (stated == null) {
    const iso = ISO_RESET_RE.exec(t);
    const d = iso ? Date.parse(iso[1].replace(' ', 'T')) : NaN;
    if (Number.isFinite(d)) { stated = d; statedBasis = 'absolute-iso'; }
  }
  // A relative time is finer than a clock time ("in 21 seconds (at 07:37 UTC)": measured on 3 Dec, the relative one
  // was the time the limit really lifted), so it wins when both are given; the stated one is kept beside it.
  const rel = REL_RE.exec(t) ?? null;
  let relMs = rel ? sumDurations(rel[1]) : null;
  if (relMs == null) { const r2 = RETRY_AFTER_RE.exec(t); if (r2) relMs = Number(r2[1]) * 1000; }
  if (relMs != null && Number.isFinite(relMs)) {
    if (base == null) return { at: stated, stated, basis: stated != null ? statedBasis : 'unanchored' };
    return { at: base + relMs, stated, basis: 'relative' };
  }
  if (stated != null) return { at: stated, stated, basis: statedBasis };
  // A clock time with no zone ("resets 4pm"): the next such time on this computer's clock.
  const m = LOCAL_CLOCK_RE.exec(t);
  if (m && base != null) {
    let hr = Number(m[1]);
    const min = Number(m[2] ?? 0), ap = m[3]?.toLowerCase();
    if (hr <= 24 && min < 60 && (ap || m[2] || hr > 12)) {
      if (ap === 'pm' && hr < 12) hr += 12;
      if (ap === 'am' && hr === 12) hr = 0;
      const d = new Date(base); d.setHours(hr % 24, min, 0, 0);
      if (d.getTime() <= base) d.setDate(d.getDate() + 1);
      return { at: d.getTime(), stated: d.getTime(), basis: 'absolute-local' };
    }
  }
  return { at: null, stated: null, basis: null };
}

/**
 * Classifies a provider condition from an error, a failure reason or log lines.
 * channel: 'reason' (what a runner or a provider call said ended it: one report, every line of it the error) or
 * 'log' (stdout or stderr, in the order written: only lines with an error's own marks count).
 * observedAt: for 'reason', when it was written; for 'log', when the file was LAST written (its mtime). Each log line
 * has its own observation (independent review, 3 Dec: the file's time was taken as the time of every old line, so an
 * error followed by newer work read as current): its own stamp when it has one; else the file's time only when the
 * condition's report is the last thing in the file; else not known (null). Newer work written after the report, in
 * the same file, is counted (laterWork, and laterWorkAt from its stamps): by append order it is newer, whatever any
 * clock says, so conditionStatus calls the condition superseded.
 * → { class, retryable, retryableSource, resetAt, resetAtStated, resetBasis, observedAt, observedBasis, laterWork,
 *     laterWorkAt, source, vendorKind, line, channel } or null when nothing in it is a provider condition.
 */
export function classifyCondition(input, { channel = 'reason', observedAt = null, headers = null, events = true } = {}) {
  // A log is read as events rebuilt by structure (round 3); events: false reads it line by line, as before.
  if (channel !== 'reason' && events) return logCondition(input, { channel, observedAt, headers });
  const raw = linesOf(input);
  if (!raw.length) return null;
  const log = channel !== 'reason';
  const stamped = raw.map((l) => (log ? lineStamp(l) : { at: null, text: l }));
  const lines = stamped.map((s) => s.text);
  const isErrorLine = (l) => !TEST_PASS_RE.test(l) && (!log || looksLikeError(l));
  // Where the error's report ends. A reason: its line and what follows, up to the next line with a class of its own.
  // A log: its line, its details (inside the brackets it opened, stack frames, "key": value lines) and any retry
  // notices or other error lines right after it, up to the first line of newer work.
  const blockEnd = (i) => {
    let j = i + 1;
    if (!log) { while (j < lines.length && j - i <= 12 && !(isErrorLine(lines[j]) && proseClass(lines[j]))) j++; return j; }
    let depth = Math.max(0, nesting(lines[i]));
    while (j < lines.length && j - i <= 40) {
      const l = lines[j];
      if (depth <= 0 && isErrorLine(l) && proseClass(l)) break; // a condition of its own
      if (depth <= 0 && isWorkLine(l)) break;
      depth = Math.max(0, depth + nesting(l));
      j++;
    }
    return j;
  };
  const build = (i, cls) => {
    const end = blockEnd(i);
    const block = lines.slice(i, end).join('\n');
    const kindM = KIND_RE.exec(block) ?? TYPE_RE.exec(block);
    const rf = RETRYABLE_RE.exec(block);
    const after = log ? stamped.slice(end) : [];
    const work = after.filter((s) => isWorkLine(s.text));
    const own = stamped[i].at;
    const at = own ?? (!log ? observedAt : after.length === 0 ? observedAt : null);
    const basis = own != null ? 'line-stamp' : !Number.isFinite(at) ? null : log ? 'last-write' : 'given';
    const laterWorkAt = work.reduce((m, s) => (Number.isFinite(s.at) && (m == null || s.at > m) ? s.at : m), null);
    return finish({ cls, block, line: lines[i], vendorKind: kindM ? kindM[1] : null, retryFlag: rf ? rf[1] === 'true' : null, observedAt: at, observedBasis: basis, laterWork: work.length, laterWorkAt, headers, channel, structured: !!(rf || kindM) });
  };
  // 1. The newest error line whose own wording says a class.
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!isErrorLine(lines[i])) continue;
    const cls = proseClass(lines[i]);
    if (cls) return build(i, cls);
  }
  // 2. The newest error line whose structured details name a kind we know.
  for (let i = lines.length - 1; i >= 0; i--) {
    if (!isErrorLine(lines[i])) continue;
    const block = lines.slice(i, blockEnd(i)).join('\n'), kindM = KIND_RE.exec(block) ?? TYPE_RE.exec(block);
    const cls = classOfKind(kindM?.[1]);
    if (cls) return build(i, cls);
  }
  // 3. A failure reason that carries only a vendor's retryable flag: a provider condition of a kind not known, said so.
  if (channel === 'reason') {
    for (let i = 0; i < lines.length; i++) {
      if (RETRYABLE_RE.test(lines.slice(i, blockEnd(i)).join('\n'))) return build(i, 'vendor_unknown');
    }
  }
  return null;
}

// ---------- round 3: a log as events, and one judgement for both pipes ----------
const logText = (input) => (input == null ? '' : Array.isArray(input) ? input.map(logText).join('\n') : typeof input === 'object' ? errorText(input) : String(input));
/** Does a tail that does not start at byte 0 begin inside a report (so its header lies before the window)? */
export const windowStartsInsideReport = (raw) => startsInsideReport(raw, { vocab: LOG_VOCABULARY });

// The newest event of one pipe that is a provider condition, as a condition. An event's class is its structured kind
// first, else that of its first line with an error's own marks whose wording says one (its header, its body, a Python
// summary line, lines joined from the other pipe). When it was written: its header's own stamp; else the file's time,
// only if nothing at all, not even noise, was written after it; else not measured.
function pipeCondition(ch, { mtimeMs = null, headers = null, channel = 'log' } = {}) {
  for (let i = ch.events.length - 1; i >= 0; i--) {
    const ev = ch.events[i];
    const parts = [ev.header, ...ev.body, ...ev.joined];
    const block = parts.map((l) => l.text).join('\n');
    const kindM = KIND_RE.exec(block) ?? TYPE_RE.exec(block);
    let cls = classOfKind(kindM?.[1]), said = null;
    if (!cls) for (const l of parts) { if (LOG_VOCABULARY.isHeader(l.text) && proseClass(l.text)) { cls = proseClass(l.text); said = l; break; } }
    if (!cls) continue;
    const rf = RETRYABLE_RE.exec(block);
    const work = ch.work.filter((w) => w.first > ev.last);
    const anythingAfter = ch.lines.some((l) => l.index > ev.last && l.shape !== 'blank');
    const at = ev.stamp ?? (anythingAfter || !Number.isFinite(mtimeMs) ? null : mtimeMs);
    const basis = ev.stamp != null ? 'line-stamp' : Number.isFinite(at) ? 'last-write' : null;
    const laterWorkAt = work.reduce((m, w) => (Number.isFinite(w.stamp) && (m == null || w.stamp > m) ? w.stamp : m), null);
    const cond = finish({ cls, block, line: (said ?? ev.summary ?? ev.header).text, vendorKind: kindM ? kindM[1] : null, retryFlag: rf ? rf[1] === 'true' : null, observedAt: at, observedBasis: basis, laterWork: work.length, laterWorkAt, headers, channel, structured: !!(rf || kindM) });
    // How the event ended, and the pipe a continuation was joined from (null: none).
    return { ...cond, end: ev.end, joined: ev.joinedFrom };
  }
  return null;
}
function logCondition(input, { channel = 'log', observedAt = null, headers = null } = {}) {
  const raw = logText(input);
  if (!raw.trim()) return null;
  return pipeCondition(channelView(raw, { channel, vocab: LOG_VOCABULARY, slackMs: SUPERSEDE_SLACK_MS }), { mtimeMs: observedAt, headers, channel });
}
// When a pipe's work is known to have been written: a work record's own stamp; and the file's time for its LAST record,
// only when that record is work (stdout is block-buffered when redirected: a file's time says nothing about a record
// that is not the last one, and nothing about order when the last one is noise or an orphan).
function pipeProgressAt(ch, mtimeMs) {
  let at = null;
  for (const w of ch.work) if (Number.isFinite(w.stamp) && (at == null || w.stamp > at)) at = w.stamp;
  const last = ch.items.at(-1);
  if (last?.kind === 'work' && last.stamp == null && Number.isFinite(mtimeMs) && (at == null || mtimeMs > at)) at = mtimeMs;
  return at;
}
/**
 * The provider condition of a run, from both pipes' retained tails: the one reading a live run and an ended run share.
 * stdout / stderr: { raw, mtimeMs, partialStart } (the tail's text with its structure intact, when the file was last
 * written, whether the tail starts after byte 0). channels: other work readings ([{ channel, at }], a vendor's log).
 * Each pipe's newest event that is a condition is judged: superseded by work written after its end in its own file,
 * by work ordered after it on the other pipe, or by a later reading on another channel; else by its reset time.
 * → { condition (with status, or null), status, judged: [{ condition, status, pipe }] (current first, then newest), view }.
 */
export function runCondition({ stdout = null, stderr = null, channels = [], now = Date.now(), headers = null } = {}) {
  const view = runView({ stdout: stdout ?? {}, stderr: stderr ?? {} }, { vocab: LOG_VOCABULARY, slackMs: SUPERSEDE_SLACK_MS });
  const src = { stdout: stdout ?? {}, stderr: stderr ?? {} };
  const elsewhere = (Array.isArray(channels) ? channels : []).filter((c) => c && c.channel !== 'stdout' && c.channel !== 'stderr' && Number.isFinite(c.at)).map((c) => c.at);
  const judged = [];
  for (const [pipe, other] of [['stderr', 'stdout'], ['stdout', 'stderr']]) {
    const condition = pipeCondition(view.channels[pipe], { mtimeMs: src[pipe].mtimeMs || null, headers });
    if (!condition) continue;
    const at = [pipeProgressAt(view.channels[other], src[other].mtimeMs || null), ...elsewhere].filter(Number.isFinite).reduce((m, x) => Math.max(m, x), -Infinity);
    judged.push({ condition, status: conditionStatus(condition, { now, progressAt: Number.isFinite(at) ? at : null }), pipe });
  }
  judged.sort((a, b) => (isCurrent(b.status) - isCurrent(a.status)) || ((b.condition.observedAt ?? 0) - (a.condition.observedAt ?? 0)));
  const top = judged[0] ?? null;
  return { condition: top ? { ...top.condition, status: top.status } : null, status: top?.status ?? null, judged, view };
}

function finish({ cls, block, line, vendorKind, retryFlag, observedAt, observedBasis = null, laterWork = 0, laterWorkAt = null, headers, channel, structured }) {
  const reset = parseResetAt(block, { observedAt, headers });
  let retryable = null, retryableSource = null;
  if (retryFlag != null) { retryable = retryFlag; retryableSource = 'vendor'; }
  else if (TRANSIENT_CLASSES.has(cls)) { retryable = true; retryableSource = 'inferred'; }
  else if (cls === 'hard_quota') { retryable = reset.at != null ? true : false; retryableSource = 'inferred'; }
  else if (cls === 'auth' || cls === 'model_unavailable') { retryable = false; retryableSource = 'inferred'; }
  return {
    class: cls, retryable, retryableSource,
    resetAt: reset.at, resetAtStated: reset.stated && reset.stated !== reset.at ? reset.stated : null, resetBasis: reset.basis,
    observedAt: Number.isFinite(observedAt) ? observedAt : null, observedBasis, laterWork, laterWorkAt,
    source: structured ? 'vendor-json' : 'prose', vendorKind, line: oneLine(line, 180), channel,
  };
}

function oneLine(s, n) { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; }

/**
 * Whether a condition still holds now. progressAt: the latest time newer work was observed on the same lane.
 * → 'current' | 'current-reset-unmeasured' | 'reset-passed' | 'superseded' | null (no condition).
 */
export function conditionStatus(cond, { now = Date.now(), progressAt = null } = {}) {
  if (!cond) return null;
  // Newer work was written after it in the same file: newer by append order, whatever any clock says.
  if (cond.laterWork > 0) return 'superseded';
  if (Number.isFinite(progressAt) && Number.isFinite(cond.observedAt) && progressAt > cond.observedAt + SUPERSEDE_SLACK_MS) return 'superseded';
  if (Number.isFinite(cond.resetAt) && now >= cond.resetAt) return 'reset-passed';
  return Number.isFinite(cond.resetAt) ? 'current' : 'current-reset-unmeasured';
}
export const isCurrent = (status) => status === 'current' || status === 'current-reset-unmeasured';

const CLASS_WORDS = {
  burst_rate_limit: 'rate-limited (a short burst limit)', hard_quota: 'out of quota', auth: 'not signed in or its key is refused',
  capacity_overload: 'the provider is overloaded', model_unavailable: 'the model is not available', network: 'the provider could not be reached',
  vendor_unknown: 'stopped by the provider (kind not known)', local_runner_failure: 'its local runner failed', platform_stall: 'the model ended its turn without a response',
};
const clockUtc = (ms) => new Date(ms).toISOString().slice(11, 19);
/** The condition in plain words, true to what is known: who says it can be retried, and when it resets, or that this was not measured. */
export function describeCondition(cond, { now = Date.now(), status = null } = {}) {
  if (!cond) return '';
  const st = status ?? conditionStatus(cond, { now });
  const retry = cond.retryable == null ? 'retry not known' : cond.retryable ? `retryable${cond.retryableSource === 'vendor' ? ' (the provider says so)' : ''}` : 'not retryable';
  let reset = '';
  if (st === 'superseded') reset = '; newer work was seen after it';
  else if (Number.isFinite(cond.resetAt)) reset = `; ${st === 'reset-passed' ? 'reset at' : 'resets'} ~${clockUtc(cond.resetAt)} UTC${Number.isFinite(cond.resetAtStated) ? ` (the provider also stated ${clockUtc(cond.resetAtStated).slice(0, 5)} UTC)` : ''}`;
  else reset = '; reset time not measured';
  return `${CLASS_WORDS[cond.class] ?? cond.class}, ${retry}${reset}`;
}

/** The old monitor subtype for a class (agentmonitor's dedupe keys and the legacy classifyQuotaEvidence shape). */
export function legacySubtype(cond) {
  if (!cond) return null;
  if (cond.class === 'burst_rate_limit') return 'rate_limit';
  if (cond.class === 'capacity_overload') return 'capacity';
  if (cond.class === 'hard_quota') return BILLING_RE.test(cond.line) ? 'credit' : 'limit';
  return cond.class;
}
