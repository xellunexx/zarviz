// Unavailable models: when a platform says "you've hit your limit", or its sign-in or key stopped working, or it can't
// be reached, or the model is gone from the account, the app notes it, moves to the next model they set up (the one
// for the job, then the default, then up to two backups, in order, skipping any on an unavailable platform), and goes
// back when it's free again. Pure pieces here; the turn itself is handled in sidekick.mjs (the failed request is
// retried on the next model, with a handoff note).

const MIN = 60_000, HOUR = 60 * MIN;
// How long a platform is left alone when the error doesn't say when it resets.
export const COOLDOWN = { limit: 5 * MIN, credit: 60 * MIN, busy: 2 * MIN, auth: 10 * MIN, missing: 30 * MIN, down: 2 * MIN };

const CREDIT = /insufficient[_ ]quota|credit balance|billing|payment required|\b402\b|out of credits?/i;
const LIMIT = /usage.?limit|rate.?limit|\b429\b|too many requests|limit (?:has been |was )?(?:reached|exceeded|hit)|hit your (?:usage )?limit|you(?:'ve| have) (?:reached|hit)|exceeded (?:your|the) (?:current )?(?:quota|limit)|quota|resource.?exhausted|tokens? per (?:minute|day)|requests? per (?:minute|day)/i;
const BUSY = /overloaded|\b529\b|\b503\b|service unavailable|at capacity|capacity/i;
// Not a limit, but the platform can't be used right now.
const AUTH = /\b40[13]\b|unauthori[sz]ed|forbidden|invalid[_ ](?:x-)?api[_ -]?key|authentication|not signed in|signed out|token (?:has )?expired|expired token|permission denied/i;
const MISSING = /\b404\b|model[_ ]not[_ ]found|does not exist|no such model|unknown model|unsupported model|not (?:available|supported) (?:on|for|with) (?:your|this)|no longer (?:available|supported)/i;
const DOWN = /ECONNREFUSED|ENOTFOUND|ETIMEDOUT|ECONNRESET|EAI_AGAIN|fetch failed|network error|socket hang up|\b50[024]\b|bad gateway|gateway time-?out|internal server error/i;

// Each error in the chain as text, with the fields that carry the news (status, code…).
function textOf(err) {
  if (err == null) return '';
  if (typeof err !== 'object') return String(err);
  const parts = [];
  for (let e = err, n = 0; e != null && n < 4; e = e.cause, n++) {
    if (typeof e !== 'object') { parts.push(String(e)); break; }
    parts.push(`${e.message ?? ''} ${['status', 'statusCode', 'code', 'reason', 'type'].map((k) => (e[k] != null && typeof e[k] !== 'object' ? `${k}=${e[k]}` : '')).join(' ')}`);
  }
  return parts.join(' <- ');
}

const UNIT = (u) => (/^h/i.test(u) ? HOUR : /^m(?!s|illi)/i.test(u) ? MIN : /^(ms|milli)/i.test(u) ? 1 : 1000);

// The errors in the chain, outermost first, as far as textOf reads it (four deep).
function chainOf(err) {
  const out = [];
  for (let e = err, n = 0; e != null && typeof e === 'object' && n < 4; e = e.cause, n++) out.push(e);
  return out;
}
// One error's retry-after: on its headers (a fetch Headers or a plain object), its response's, or its own field.
function retryAfterOf(e) {
  const h = e?.headers ?? e?.response?.headers;
  return (typeof h?.get === 'function' ? h.get('retry-after') : h?.['retry-after']) ?? e?.retryAfter;
}
// A retry-after as epoch ms: seconds to wait, or an HTTP date; null when it's neither.
function fromRetryAfter(ra, now) {
  if (ra == null || ra === '') return null;
  const n = Number(ra);
  if (Number.isFinite(n)) return now + n * 1000;
  const d = Date.parse(String(ra));
  return Number.isFinite(d) ? d : null;
}
// A reset time given as a field (gg-ai's ProviderError.resetsAt, Claude Code's rate_limit_info.resetsAt) as epoch ms.
// Those are unix seconds, but a number this size can't be ms of any real date (1e12 ms is 2001), so ms are taken too.
function epochMs(v) {
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? (n < 1e12 ? n * 1000 : n) : null;
}
// Kept sane: a cool-down of at least 30 s (so the next request doesn't hit the same wall) and at most a day.
const keep = (at, now) => Math.min(now + 24 * HOUR, Math.max(now + 30_000, at));

/**
 * When the platform says it resets (epoch ms), or null: a retry-after header, "try again in 20 minutes", "resets 3pm",
 * a resetsAt field. In that order: the failed request's own retry-after, then the words, then what the errors it wraps
 * carry. gg-ai wraps the Anthropic SDK's error, which holds the response headers, in its own ProviderError, so for an
 * Anthropic 429 the retry-after is on the cause (and a usage stop's reset is on the wrapper, as resetsAt); a
 * retry-after (the platform's "wait this long") comes before a resetsAt (when a whole usage window ends).
 */
export function resetAt(err, text, now = Date.now()) {
  const own = fromRetryAfter(retryAfterOf(err), now);
  if (own != null) return own;
  let m = /try again in (\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?)\b/i.exec(text);
  if (m) return now + Number(m[1]) * UNIT(m[2]);
  m = /retry[- ]after[:=\s]+(\d+)/i.exec(text);
  if (m) return now + Number(m[1]) * 1000;
  m = /resets?\s+in\s+(\d+(?:\.\d+)?)\s*(h|hrs?|hours?|m|mins?|minutes?)\b/i.exec(text);
  if (m) return now + Number(m[1]) * UNIT(m[2]);
  m = /resets?\s+(?:at\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(text);
  if (m) {
    let hr = Number(m[1]); const min = Number(m[2] ?? 0), ap = m[3]?.toLowerCase();
    if (hr <= 24 && min < 60 && (ap || m[2] || hr > 12)) {
      if (ap === 'pm' && hr < 12) hr += 12;
      if (ap === 'am' && hr === 12) hr = 0;
      const d = new Date(now); d.setHours(hr % 24, min, 0, 0);
      if (d.getTime() <= now) d.setDate(d.getDate() + 1);
      return d.getTime();
    }
  }
  const chain = chainOf(err);
  for (const e of chain.slice(1)) { const at = fromRetryAfter(retryAfterOf(e), now); if (at != null) return at; }
  for (const e of chain) { const at = epochMs(e.resetsAt); if (at != null) return at; }
  return null;
}

/**
 * Does this error mean the model can't be used for now? { kind, until } or null for any other error. kind: 'limit' and
 * 'credit' (their quota: `until` is when it resets), 'busy' (overloaded), 'auth' (sign-in or key not working),
 * 'missing' (that model isn't on the account), 'down' (can't be reached). until: epoch ms, kept between 30 s and a day.
 */
export function limitFrom(err, now = Date.now()) {
  const text = textOf(err);
  if (!text) return null;
  const kind = CREDIT.test(text) ? 'credit' : LIMIT.test(text) ? 'limit' : BUSY.test(text) ? 'busy' : AUTH.test(text) ? 'auth' : MISSING.test(text) ? 'missing' : DOWN.test(text) ? 'down' : null;
  if (!kind) return null;
  const at = resetAt(err, text, now) ?? now + COOLDOWN[kind];
  return { kind, until: keep(at, now) };
}

/** Why, in a few words, for telling the user (and the model taking over). */
export const becauseOf = (kind) => ({
  limit: 'it has reached its usage limit', credit: "its account is out of credit", busy: "it's overloaded",
  auth: "its sign-in or key isn't working", missing: "that model isn't available on the account", down: "it can't be reached",
}[kind] ?? 'it is unavailable');
/** Is it the user's quota (their limit, or out of credit) as opposed to a platform fault? */
export const isQuota = (kind) => kind === 'limit' || kind === 'credit';

/**
 * A provider signed in two ways (gg-core's dual auth: OpenAI's ChatGPT plan and an OpenAI API key): when the plan runs
 * out, gg-core serves the key once the plan is marked used up (AuthStorage.markUsageExhausted), and goes back to the
 * plan when the mark lapses. This says whether a failed turn should do that: → { oauthKey, resetsAt } to mark, or null.
 * GG Coder's rule (ggcoder agent-session.js): a hard usage stop ("usage limit reached"), a 402 billing stop, or a 403
 * "ChatGPT plan use isn't available" counts; a plain 429 doesn't, as it may be a short rate limit and must not move
 * anyone onto a billed key. Only while the plan is the credential in use (it carries an accountId; the key doesn't):
 * if the key was already in use, the same error means both are out and the error is shown.
 * dual: gg-core's dualAuthProvider(provider); route: the chat's agent route; hasKey: an API key is saved.
 */
export function planOutSwitch({ dual, route, accountId, hasKey, err }) {
  if (!dual || route !== 'api' || !accountId || !hasKey || !(err instanceof Error)) return null;
  const msg = String(err.message ?? '');
  const out = /usage limit reached/i.test(msg) || err.statusCode === 402
    || (err.statusCode === 403 && /ChatGPT plan use isn't available/i.test(msg));
  return out ? { oauthKey: dual.oauthKey, resetsAt: err.resetsAt } : null;
}

const HARD_STOP = /usage limit reached|hit your (?:[\w-]+\s+)?limit/i;
/**
 * Jarvis's Anthropic credentials, in the order a request tries them: the Claude sign-in (the subscription Claude Code
 * runs on), then the primary organization account, then the backup (anthropicorg.mjs). When a request fails, this says
 * whether the credential that served it should cool down so the next one takes over: → { source, kind, until } to mark
 * (createLimits, keyed by source; until: epoch ms, kept between 30 s and a day), or null to handle the error as usual.
 * - 'signin': only a hard usage stop counts (Claude Code's rate-limit info says rejected, or the error says the usage
 *   limit is reached). A plain 429 doesn't: it may be a short rate limit and must not move anyone onto a billed key
 *   (the same rule as planOutSwitch). It cools until the subscription resets, when that's known.
 * - 'primary' / 'backup': both are billed keys, so out of credit or at the rate limit moves on (anthropicorg.mjs's
 *   ACCOUNT_FAILOVER_KINDS). A key Anthropic refuses, a missing model, an overloaded or unreachable API is the same on
 *   the other account, so those stay with the usual handling.
 * Any other source isn't one of these credentials: null.
 * rateLimit: Claude Code's latest rate_limit_info for the sign-in ({ status, resetsAt: unix seconds }), if any.
 */
export function accountSwitch({ source, err, rateLimit = null, now = Date.now() } = {}) {
  if (source === 'signin') {
    if (rateLimit?.status !== 'rejected' && !HARD_STOP.test(textOf(err))) return null;
    const at = epochMs(rateLimit?.resetsAt) ?? limitFrom(err, now)?.until ?? now + COOLDOWN.limit;
    return { source, kind: 'limit', until: keep(at, now) };
  }
  if (source === 'primary' || source === 'backup') {
    const lim = limitFrom(err, now);
    return lim && isQuota(lim.kind) ? { source, kind: lim.kind, until: lim.until } : null;
  }
  return null;
}

/** The platforms (key: the provider) and single models (key: 'provider:model') that can't be used now, until when. */
export function createLimits({ now = () => Date.now() } = {}) {
  const until = new Map(), kinds = new Map();
  const live = () => { const t = now(); for (const [k, v] of until) if (v <= t) { until.delete(k); kinds.delete(k); } };
  return {
    mark(key, ms, kind = 'limit') { if (ms >= (until.get(key) ?? 0)) { until.set(key, ms); kinds.set(key, kind); } },
    isLimited(key) { live(); return until.has(key); },
    until(key) { live(); return until.get(key) ?? null; },
    kind(key) { live(); return kinds.get(key) ?? null; },
    clear(key) { until.delete(key); kinds.delete(key); },
    list() { live(); return [...until].map(([key, ms]) => ({ key, until: ms, kind: kinds.get(key) })); },
    /** { until, kind } for a pick ({ provider, spec }) that's unavailable (its model first, else its platform), or null. */
    infoFor(p) { live(); const key = until.has(p.spec) ? p.spec : until.has(p.provider) ? p.provider : null; return key ? { key, until: until.get(key), kind: kinds.get(key) } : null; },
  };
}

/** The first of `order` (picks with a provider) whose platform is free; `skipped` are the limited ones before it. */
export function firstFree(order, limits) {
  const seen = new Set(), skipped = [];
  for (const p of order) {
    if (!p || seen.has(p.spec)) continue;
    seen.add(p.spec);
    if (limits.isLimited(p.provider) || limits.isLimited(p.spec)) { skipped.push(p); continue; }
    return { pick: p, skipped };
  }
  return { pick: null, skipped };
}

/** "4:10 pm", or "tomorrow 9:00 am" past midnight: for telling the user when it resets. */
export function untilWords(ms, now = Date.now()) {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms), n = new Date(now);
  const h = d.getHours() % 12 || 12, t = `${h}:${String(d.getMinutes()).padStart(2, '0')} ${d.getHours() < 12 ? 'am' : 'pm'}`;
  const sameDay = d.getFullYear() === n.getFullYear() && d.getMonth() === n.getMonth() && d.getDate() === n.getDate();
  return sameDay ? t : `tomorrow ${t}`;
}
