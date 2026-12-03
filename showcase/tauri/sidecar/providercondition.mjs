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

// ---------- reset times ----------
const UNITS = 'milliseconds?|millis|ms|seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h';
const UNIT_MS = (u) => (/^h/i.test(u) ? HOUR : /^(?:ms|milli)/i.test(u) ? 1 : /^m/i.test(u) ? MIN : 1000);
const DURATION_SEQ = `(?:\\d+(?:\\.\\d+)?\\s*(?:${UNITS})\\b[\\s,]*(?:and\\s+)?)+`;
const REL_RE = new RegExp(`\\b(?:resets?|retry(?:ing)?|try\\s+again|available\\s+again|wait)\\s+(?:in|after|for)\\s+(${DURATION_SEQ})`, 'i');
// "Retry-After: 45" (seconds, as the HTTP header says it); never the first digits of a date or a clock time.
const RETRY_AFTER_RE = new RegExp(`\\bretry[- ]after\\s*[:=]?\\s*(\\d+(?:\\.\\d+)?)\\b(?![-:.\\d])(?!\\s*(?:${UNITS})\\b)`, 'i');
const UTC_CLOCK_RE = /\b(?:at|until|by|after|resets?)\s+(\d{1,2}):(\d{2})(?::(\d{2}))?\s*(?:UTC|GMT|Z)\b/i;
const ISO_RE = /\b(\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2}))(?![\w:])/i;
const ISO_LEAD_RE = /\b(?:resets?|retry|until|available|after|try\s+again)\b/i;
const LOCAL_CLOCK_RE = /\bresets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i;

function sumDurations(seq) {
  let ms = 0;
  for (const m of String(seq).matchAll(new RegExp(`(\\d+(?:\\.\\d+)?)\\s*(${UNITS})\\b`, 'gi'))) ms += Number(m[1]) * UNIT_MS(m[2]);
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
 * gave (or null), basis one of 'header' | 'relative' | 'absolute-utc' | 'absolute-iso' | 'absolute-local' |
 * 'unanchored' (a relative time with no observedAt to measure it from) | null.
 */
export function parseResetAt(text, { observedAt = null, headers = null, retryAfter = null } = {}) {
  const t = String(text ?? '');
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
  const utc = base != null ? UTC_CLOCK_RE.exec(t) : null;
  if (utc && Number(utc[1]) < 24 && Number(utc[2]) < 60) { stated = nearestUtc(base, Number(utc[1]), Number(utc[2]), Number(utc[3] ?? 0)); statedBasis = 'absolute-utc'; }
  if (stated == null) {
    const iso = ISO_LEAD_RE.test(t) ? ISO_RE.exec(t) : null;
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
 * channel: 'reason' (what a runner or a provider call said ended it: every line is an error) or 'log' (stdout or
 * stderr: only lines with an error's own marks count). observedAt: when it was written (epoch ms).
 * → { class, retryable, retryableSource, resetAt, resetAtStated, resetBasis, observedAt, source, vendorKind, line,
 *     channel } or null when nothing in it is a provider condition.
 */
export function classifyCondition(input, { channel = 'reason', observedAt = null, headers = null } = {}) {
  const lines = linesOf(input);
  if (!lines.length) return null;
  const isErrorLine = (l) => !TEST_PASS_RE.test(l) && (channel === 'reason' || looksLikeError(l));
  // The error's block: its line and what follows it, up to the next line with a class of its own (a vendor's
  // structured details are printed after the sentence they belong to).
  const blockAt = (i) => {
    let j = i + 1;
    while (j < lines.length && j - i <= 12 && !(isErrorLine(lines[j]) && proseClass(lines[j]))) j++;
    return lines.slice(i, j).join('\n');
  };
  const build = (i, cls) => {
    const block = blockAt(i);
    const kindM = KIND_RE.exec(block) ?? TYPE_RE.exec(block);
    const rf = RETRYABLE_RE.exec(block);
    return finish({ cls, block, line: lines[i], vendorKind: kindM ? kindM[1] : null, retryFlag: rf ? rf[1] === 'true' : null, observedAt, headers, channel, structured: !!(rf || kindM) });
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
    const block = blockAt(i), kindM = KIND_RE.exec(block) ?? TYPE_RE.exec(block);
    const cls = classOfKind(kindM?.[1]);
    if (cls) return build(i, cls);
  }
  // 3. A failure reason that carries only a vendor's retryable flag: a provider condition of a kind not known, said so.
  if (channel === 'reason') {
    for (let i = 0; i < lines.length; i++) {
      if (RETRYABLE_RE.test(blockAt(i))) return build(i, 'vendor_unknown');
    }
  }
  return null;
}

function finish({ cls, block, line, vendorKind, retryFlag, observedAt, headers, channel, structured }) {
  const reset = parseResetAt(block, { observedAt, headers });
  let retryable = null, retryableSource = null;
  if (retryFlag != null) { retryable = retryFlag; retryableSource = 'vendor'; }
  else if (TRANSIENT_CLASSES.has(cls)) { retryable = true; retryableSource = 'inferred'; }
  else if (cls === 'hard_quota') { retryable = reset.at != null ? true : false; retryableSource = 'inferred'; }
  else if (cls === 'auth' || cls === 'model_unavailable') { retryable = false; retryableSource = 'inferred'; }
  return {
    class: cls, retryable, retryableSource,
    resetAt: reset.at, resetAtStated: reset.stated && reset.stated !== reset.at ? reset.stated : null, resetBasis: reset.basis,
    observedAt: Number.isFinite(observedAt) ? observedAt : null, source: structured ? 'vendor-json' : 'prose', vendorKind,
    line: oneLine(line, 180), channel,
  };
}

function oneLine(s, n) { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? `${t.slice(0, n - 1)}…` : t; }

/**
 * Whether a condition still holds now. progressAt: the latest time newer work was observed on the same lane.
 * → 'current' | 'current-reset-unmeasured' | 'reset-passed' | 'superseded' | null (no condition).
 */
export function conditionStatus(cond, { now = Date.now(), progressAt = null } = {}) {
  if (!cond) return null;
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
