// Usage limits (limits.mjs): spotting a limit, when it resets, and which model is free. Run: npm test
import assert from 'node:assert/strict';
import { COOLDOWN, becauseOf, createLimits, firstFree, isQuota, limitFrom, resetAt, untilWords } from '../limits.mjs';

const now = new Date(2026, 10, 16, 14, 30, 0).getTime(); // 2:30 pm, local
const HOUR = 3600_000, MIN = 60_000;
const err = (message, extra = {}) => Object.assign(new Error(message), extra);

// What is a limit
assert.equal(limitFrom(err('429 Too Many Requests'), now).kind, 'limit');
assert.equal(limitFrom(err('Rate limit exceeded'), now).kind, 'limit');
assert.equal(limitFrom(err("You've hit your usage limit"), now).kind, 'limit');
assert.equal(limitFrom(err('Request failed', { status: 429 }), now).kind, 'limit');
assert.equal(limitFrom(err('boom', { cause: err('quota exceeded for this project') }), now).kind, 'limit', 'found in the chain');
assert.equal(limitFrom(err('Your credit balance is too low'), now).kind, 'credit');
assert.equal(limitFrom(err('insufficient_quota'), now).kind, 'credit', 'credit wins over quota');
assert.equal(limitFrom(err('Overloaded'), now).kind, 'busy');
assert.equal(limitFrom(err('Request failed', { status: 529 }), now).kind, 'busy');
// Unavailable for other reasons: sign-in or key, the model gone from the account, can't be reached
assert.equal(limitFrom(err('Request failed', { status: 401 }), now).kind, 'auth');
assert.equal(limitFrom(err('Invalid API key provided'), now).kind, 'auth');
assert.equal(limitFrom(err('The token has expired, sign in again'), now).kind, 'auth');
assert.equal(limitFrom(err('model_not_found: no such model'), now).kind, 'missing');
assert.equal(limitFrom(err('Request failed', { status: 404 }), now).kind, 'missing');
assert.equal(limitFrom(err('connect ECONNREFUSED 127.0.0.1:11434'), now).kind, 'down');
assert.equal(limitFrom(err('fetch failed', { cause: err('getaddrinfo ENOTFOUND api.example.com') }), now).kind, 'down');
assert.equal(limitFrom(err('Bad Gateway'), now).kind, 'down');
assert.equal(limitFrom(err('boom', { status: 500 }), now).kind, 'down');
assert.equal(limitFrom(err('429 quota exceeded'), now).kind, 'limit', 'a limit is a limit even with a status in it');
assert.equal(limitFrom(err('boom', { status: 403 }), now).until, now + COOLDOWN.auth);
assert.equal(limitFrom(err('model_not_found'), now).until, now + COOLDOWN.missing);
assert.ok(isQuota('limit') && isQuota('credit') && !isQuota('auth') && !isQuota('down'));
assert.match(becauseOf('auth'), /sign-in or key/);
assert.match(becauseOf('missing'), /isn't available on the account/);

// Not about the model at all
for (const bad of ['ENOENT: no such file or directory', 'Unexpected token < in JSON at position 0', 'The operation was aborted', 'Invalid tool arguments', '', null, undefined]) {
  assert.equal(limitFrom(bad instanceof Error || bad == null ? bad : err(bad), now), null, String(bad));
}

// When it resets: the platform's own words first, else a cool-down by kind
assert.equal(limitFrom(err('429'), now).until, now + COOLDOWN.limit);
assert.equal(limitFrom(err('insufficient_quota'), now).until, now + COOLDOWN.credit);
assert.equal(limitFrom(err('overloaded'), now).until, now + COOLDOWN.busy);
assert.equal(resetAt(err('x', { headers: { 'retry-after': '90' } }), 'x', now), now + 90_000);
assert.equal(resetAt(err('x', { headers: { get: (k) => (k === 'retry-after' ? '30' : null) } }), 'x', now), now + 30_000);
assert.equal(resetAt(err('Rate limit. Please try again in 20 minutes.'), 'Rate limit. Please try again in 20 minutes.', now), now + 20 * MIN);
assert.equal(resetAt(null, 'try again in 1.5s', now), now + 1500);
assert.equal(resetAt(null, 'limit reached, resets in 2 hours', now), now + 2 * HOUR);
assert.equal(resetAt(null, "You've hit your limit · resets 4pm", now), new Date(2026, 10, 16, 16, 0).getTime());
assert.equal(resetAt(null, 'resets at 5:15 pm', now), new Date(2026, 10, 16, 17, 15).getTime());
assert.equal(resetAt(null, 'resets 1am', now), new Date(2026, 10, 17, 1, 0).getTime(), 'a time already past is tomorrow');
assert.equal(resetAt(null, 'resets 12am', now), new Date(2026, 10, 17, 0, 0).getTime());
assert.equal(resetAt(null, 'nothing useful here', now), null);
// Kept sane: at least 30 s, at most a day
assert.equal(limitFrom(err('429 try again in 1s'), now).until, now + 30_000);
assert.equal(limitFrom(err('429 resets in 90 hours'), now).until, now + 24 * HOUR);

// The tracker forgets a limit once it has reset
{
  let t = now;
  const lim = createLimits({ now: () => t });
  assert.equal(lim.isLimited('anthropic'), false);
  lim.mark('anthropic', now + 10 * MIN);
  assert.equal(lim.isLimited('anthropic'), true);
  assert.equal(lim.until('anthropic'), now + 10 * MIN);
  lim.mark('anthropic', now + 5 * MIN); // a shorter one never shortens it
  assert.equal(lim.until('anthropic'), now + 10 * MIN);
  assert.deepEqual(lim.list(), [{ key: 'anthropic', until: now + 10 * MIN, kind: 'limit' }]);
  t = now + 11 * MIN;
  assert.equal(lim.isLimited('anthropic'), false, 'reset');
  assert.deepEqual(lim.list(), []);
  lim.mark('openai', t + MIN); lim.clear('openai');
  assert.equal(lim.isLimited('openai'), false);
}

// The chain: default, then the backups, in order; the first free one is used
{
  const lim = createLimits({ now: () => now });
  const luna = { provider: 'openai', model: 'gpt-6-luna', spec: 'openai:gpt-6-luna' };
  const haiku = { provider: 'anthropic', model: 'claude-haiku-5-5', spec: 'anthropic:claude-haiku-5-5' };
  const gem = { provider: 'gemini', model: 'gemini-3.8-flash', spec: 'gemini:gemini-3.8-flash' };
  const order = [luna, haiku, gem];
  assert.equal(firstFree(order, lim).pick, luna);
  lim.mark('openai', now + HOUR);
  let r = firstFree(order, lim);
  assert.equal(r.pick, haiku); assert.deepEqual(r.skipped, [luna]);
  lim.mark('anthropic', now + HOUR);
  r = firstFree(order, lim);
  assert.equal(r.pick, gem); assert.deepEqual(r.skipped, [luna, haiku]);
  lim.mark('gemini', now + HOUR);
  assert.equal(firstFree(order, lim).pick, null, 'all at their limit');
  // Duplicates and gaps are ignored; two models on one platform share its limit
  assert.equal(firstFree([null, luna, luna, undefined], createLimits({ now: () => now })).pick, luna);
  const luna2 = { provider: 'openai', model: 'gpt-6.1-sol', spec: 'openai:gpt-6.1-sol' };
  const l2 = createLimits({ now: () => now }); l2.mark('openai', now + HOUR);
  assert.equal(firstFree([luna, luna2, haiku], l2).pick, haiku);
}

// One model gone from the account is skipped on its own; its platform's other models stay usable
{
  const lim = createLimits({ now: () => now });
  const a = { provider: 'anthropic', model: 'claude-opus-5-5', spec: 'anthropic:claude-opus-5-5' };
  const b = { provider: 'anthropic', model: 'claude-haiku-5-5', spec: 'anthropic:claude-haiku-5-5' };
  lim.mark('anthropic:claude-opus-5-5', now + HOUR, 'missing');
  assert.equal(firstFree([a, b], lim).pick, b);
  assert.deepEqual(lim.infoFor(a), { key: 'anthropic:claude-opus-5-5', until: now + HOUR, kind: 'missing' });
  assert.equal(lim.infoFor(b), null);
  assert.equal(lim.kind('anthropic:claude-opus-5-5'), 'missing');
}
// The order they asked for: the model for the job, then the default, then the backups; each skipped when its platform
// is unavailable, so a backup on the same dead platform as the first two is passed over too
{
  const lim = createLimits({ now: () => now });
  const job = { provider: 'anthropic', model: 'claude-opus-5-5', spec: 'anthropic:claude-opus-5-5' };
  const dflt = { provider: 'anthropic', model: 'claude-haiku-5-5', spec: 'anthropic:claude-haiku-5-5' };
  const b1 = { provider: 'anthropic', model: 'claude-sonnet-5-5', spec: 'anthropic:claude-sonnet-5-5' };
  const b2 = { provider: 'gemini', model: 'gemini-3.8-flash', spec: 'gemini:gemini-3.8-flash' };
  assert.equal(firstFree([job, dflt, b1, b2], lim).pick, job);
  lim.mark('anthropic', now + HOUR, 'auth'); // the whole platform is out: job, default and first backup all on it
  const r = firstFree([job, dflt, b1, b2], lim);
  assert.equal(r.pick, b2);
  assert.deepEqual(r.skipped.map((x) => x.model), ['claude-opus-5-5', 'claude-haiku-5-5', 'claude-sonnet-5-5']);
  // Only the job's own platform down: the default takes it
  const lim2 = createLimits({ now: () => now }); lim2.mark('openai', now + HOUR, 'down');
  const jobO = { provider: 'openai', model: 'gpt-6.1-sol', spec: 'openai:gpt-6.1-sol' };
  assert.equal(firstFree([jobO, dflt, b1, b2], lim2).pick, dflt);
}

// Telling them when
assert.equal(untilWords(new Date(2026, 10, 16, 16, 10).getTime(), now), '4:10 pm');
assert.equal(untilWords(new Date(2026, 10, 16, 9, 5).getTime() + 24 * HOUR, now), 'tomorrow 9:05 am');
assert.equal(untilWords(new Date(2026, 10, 16, 0, 0).getTime(), now), '12:00 am');
assert.equal(untilWords(NaN, now), '');

// The ChatGPT plan ran out while an OpenAI API key is saved too: switch this turn to the key (GG Coder's rule,
// agent-session.js). Only a hard usage stop, a 402 or a 403 "plan use isn't available" counts; a plain 429 may be a
// short rate limit and must not move anyone onto a billed key. Only while the plan is the credential in use (it
// carries an accountId): if the key was already in use, the same error means both are out.
{
  const { planOutSwitch } = await import('../limits.mjs');
  const dual = { provider: 'openai', oauthKey: 'openai-chatgpt' };
  const plan = { dual, route: 'api', accountId: 'acct-1', hasKey: true };
  const usage = err('ChatGPT usage limit reached', { statusCode: 429, resetsAt: 1_800_000_000 });
  assert.deepEqual(planOutSwitch({ ...plan, err: usage }), { oauthKey: 'openai-chatgpt', resetsAt: 1_800_000_000 }, 'the plan is out: mark it until its reset');
  assert.deepEqual(planOutSwitch({ ...plan, err: err('Payment required', { statusCode: 402 }) }), { oauthKey: 'openai-chatgpt', resetsAt: undefined }, 'a 402 billing stop');
  assert.ok(planOutSwitch({ ...plan, err: err("ChatGPT plan use isn't available for this workspace", { statusCode: 403 }) }), 'a plan the account can\'t use');
  assert.equal(planOutSwitch({ ...plan, err: err('429 Too Many Requests', { statusCode: 429 }) }), null, 'a plain rate limit: no switch to a billed key');
  assert.equal(planOutSwitch({ ...plan, err: err('Forbidden', { statusCode: 403 }) }), null, 'another 403');
  assert.equal(planOutSwitch({ ...plan, accountId: undefined, err: usage }), null, 'the key was already in use: both are out, the error shows');
  assert.equal(planOutSwitch({ ...plan, hasKey: false, err: usage }), null, 'no key saved: nothing to switch to');
  assert.equal(planOutSwitch({ ...plan, dual: undefined, err: usage }), null, 'a provider with one way to sign in');
  assert.equal(planOutSwitch({ ...plan, route: 'claude-code', err: usage }), null, 'not the API route');
  assert.equal(planOutSwitch({ ...plan, err: undefined }), null);
}

// gg-ai wraps the Anthropic SDK's error, which holds the response headers, in its own ProviderError (with resetsAt, unix
// seconds, when a usage stop says when it ends): the reset is read through the chain, so an Anthropic 429 waits as long
// as Anthropic says instead of a guessed 5 minutes.
{
  const wrapped = (headers, extra = {}) => err('rate_limit_error: This request would exceed the rate limit for your organization', { statusCode: 429, ...extra, cause: err('429 rate limited', { status: 429, headers }) });
  assert.equal(resetAt(wrapped({ 'retry-after': '45' }), 'x', now), now + 45_000, 'a plain-object header on the cause');
  assert.equal(resetAt(wrapped({ get: (k) => (k === 'retry-after' ? '20' : null) }), 'x', now), now + 20_000, 'a header with get() on the cause');
  assert.equal(resetAt(wrapped(new Headers({ 'retry-after': '75' })), 'x', now), now + 75_000, 'a fetch Headers on the cause (the SDK\'s own)');
  assert.equal(resetAt(err('a', { cause: err('b', { cause: err('c', { response: { headers: { 'retry-after': '60' } } }) }) }), 'x', now), now + 60_000, 'deeper, on a response');
  assert.equal(resetAt(err('a', { cause: err('b', { cause: err('c', { cause: err('d', { cause: err('e', { retryAfter: 60 }) }) }) }) }), 'x', now), null, 'no further than textOf reads (four deep)');
  // resetsAt: unix seconds below 1e12, epoch ms otherwise; on the error or one it wraps
  const at = now + 2 * HOUR;
  assert.equal(resetAt(err('x', { resetsAt: at / 1000 }), 'x', now), at, 'unix seconds');
  assert.equal(resetAt(err('x', { resetsAt: at }), 'x', now), at, 'epoch ms');
  assert.equal(resetAt(err('x', { cause: err('y', { resetsAt: at / 1000 }) }), 'x', now), at, 'on a cause');
  for (const none of [0, -5, null, '', 'soon', NaN]) assert.equal(resetAt(err('x', { resetsAt: none }), 'x', now), null, `no reset in ${String(none)}`);
  // What already had a reset keeps it: the error's own header first, then the words, then the chain
  assert.equal(resetAt(err('x', { headers: { 'retry-after': '90' }, cause: err('y', { headers: { 'retry-after': '10' } }) }), 'x', now), now + 90_000, "the error's own header first");
  assert.equal(resetAt(err('x', { retryAfter: 90, resetsAt: at / 1000 }), 'x', now), now + 90_000, 'its own retry-after before its resetsAt');
  assert.equal(resetAt(wrapped({ 'retry-after': '45' }), 'try again in 20 minutes', now), now + 20 * MIN, 'the words before the chain');
  assert.equal(resetAt(wrapped({ 'retry-after': '45' }, { resetsAt: at / 1000 }), 'x', now), now + 45_000, 'a retry-after before a resetsAt');
  assert.equal(resetAt(wrapped({ 'retry-after': 'soon' }, { resetsAt: at / 1000 }), 'x', now), at, 'an unreadable retry-after is passed over');
  // limitFrom cools for that long, within its 30 s to a day
  assert.deepEqual(limitFrom(wrapped(new Headers({ 'retry-after': '600' })), now), { kind: 'limit', until: now + 10 * MIN });
  assert.deepEqual(limitFrom(err('Claude usage limit reached', { statusCode: 429, resetsAt: at / 1000 }), now), { kind: 'limit', until: at });
  assert.equal(limitFrom(err('Claude usage limit reached', { resetsAt: (now + 7 * 24 * HOUR) / 1000 }), now).until, now + 24 * HOUR, 'a week off: a day at most');
}

// Which Anthropic credential cools when a request fails, so the next takes over: the Claude sign-in, then the primary
// organization account, then the backup. The sign-in moves on only at a hard usage stop (never a plain 429: that must
// not move anyone onto a billed key); the two keys, both billed, move on when out of credit or at the rate limit.
{
  const { accountSwitch } = await import('../limits.mjs');
  const resetsAt = (now + 2 * HOUR) / 1000;
  // The sign-in
  assert.deepEqual(accountSwitch({ source: 'signin', err: err('Request failed'), rateLimit: { status: 'rejected', resetsAt }, now }),
    { source: 'signin', kind: 'limit', until: resetsAt * 1000 }, 'the subscription is used up: cool it until it resets');
  assert.deepEqual(accountSwitch({ source: 'signin', err: err('Claude AI usage limit reached'), now }),
    { source: 'signin', kind: 'limit', until: now + COOLDOWN.limit }, 'a hard usage stop in the words');
  assert.deepEqual(accountSwitch({ source: 'signin', err: err("You've hit your limit · resets 4pm"), now }),
    { source: 'signin', kind: 'limit', until: new Date(2026, 10, 16, 16, 0).getTime() }, 'its words say when');
  assert.deepEqual(accountSwitch({ source: 'signin', err: err('Claude usage limit reached', { statusCode: 429, resetsAt }), now }),
    { source: 'signin', kind: 'limit', until: resetsAt * 1000 }, "gg-ai's ProviderError carries the reset");
  assert.deepEqual(accountSwitch({ source: 'signin', err: null, rateLimit: { status: 'rejected' }, now }),
    { source: 'signin', kind: 'limit', until: now + COOLDOWN.limit }, 'rejected, no reset given: the usual cool-down');
  assert.equal(accountSwitch({ source: 'signin', err: err('Claude AI usage limit reached'), rateLimit: { status: 'rejected', resetsAt: (now - HOUR) / 1000 }, now }).until,
    now + 30_000, 'a reset already past: 30 s, not none');
  assert.equal(accountSwitch({ source: 'signin', err: err('429 Too Many Requests', { statusCode: 429 }), now }), null, 'a plain 429 never moves the user onto a billed key');
  assert.equal(accountSwitch({ source: 'signin', err: err('Rate limit exceeded', { statusCode: 429 }), rateLimit: { status: 'allowed_warning', resetsAt }, now }), null, 'nor does a warning');
  assert.equal(accountSwitch({ source: 'signin', err: err('Your credit balance is too low'), now }), null, 'only a usage stop counts for the sign-in');
  // The organization accounts
  assert.deepEqual(accountSwitch({ source: 'primary', err: err('Your credit balance is too low to access the Anthropic API'), now }),
    { source: 'primary', kind: 'credit', until: now + 60 * MIN }, 'out of credit');
  assert.deepEqual(accountSwitch({ source: 'backup', err: wrappedRetry(30), now }),
    { source: 'backup', kind: 'limit', until: now + 30_000 }, 'a 429: as long as its retry-after');
  assert.deepEqual(accountSwitch({ source: 'primary', err: wrappedRetry(120), now }),
    { source: 'primary', kind: 'limit', until: now + 120_000 }, 'the header, not the 30 s floor');
  assert.deepEqual(accountSwitch({ source: 'primary', err: err('429 Too Many Requests', { status: 429 }), now }),
    { source: 'primary', kind: 'limit', until: now + COOLDOWN.limit }, 'a 429 that says nothing more');
  assert.equal(accountSwitch({ source: 'primary', err: err('Request failed', { status: 401 }), now }), null, 'a key Anthropic refuses');
  assert.equal(accountSwitch({ source: 'primary', err: err('Overloaded', { status: 529 }), now }), null, 'overloaded');
  assert.equal(accountSwitch({ source: 'backup', err: err('fetch failed', { cause: err('getaddrinfo ENOTFOUND api.anthropic.com') }), now }), null, "can't be reached");
  assert.equal(accountSwitch({ source: 'backup', err: err('model_not_found'), now }), null, 'a missing model');
  assert.equal(accountSwitch({ source: 'primary', err: null, now }), null, 'no error');
  // Anything else
  assert.equal(accountSwitch({ source: 'openai', err: err('429 Too Many Requests'), now }), null, 'not one of these credentials');
  assert.equal(accountSwitch({ err: err('Claude AI usage limit reached'), rateLimit: { status: 'rejected', resetsAt }, now }), null, 'no source');
  assert.equal(accountSwitch(), null);
  // The answer marks the tracker by source, so pickAccount (anthropicorg.mjs) skips that one until it resets
  {
    let t = now;
    const lim = createLimits({ now: () => t });
    const out = accountSwitch({ source: 'primary', err: err('Your credit balance is too low'), now });
    lim.mark(out.source, out.until, out.kind);
    assert.equal(lim.isLimited('primary'), true); assert.equal(lim.kind('primary'), 'credit'); assert.equal(lim.isLimited('backup'), false);
    t = out.until;
    assert.equal(lim.isLimited('primary'), false, 'back once it resets');
  }
  // A key in the error's words never reaches the answer
  for (const [source, msg] of [['primary', 'Your credit balance is too low (key sk-ant-FAKE-0001)'], ['signin', 'Claude AI usage limit reached for sk-ant-FAKE-0002']]) {
    const out = accountSwitch({ source, err: err(msg), now });
    assert.ok(out && !JSON.stringify(out).includes('FAKE'), source);
  }
  function wrappedRetry(seconds) {
    return err('rate_limit_error: This request would exceed the rate limit for your organization', { statusCode: 429, cause: err('429', { status: 429, headers: new Headers({ 'retry-after': String(seconds) }) }) });
  }
}

// sidekick.mjs runs at import, so its glue is read as text: on a failed turn the plan is marked used up and the turn is
// retried once, quietly (the same model answers, so no "X hit its limit" handoff note), before backup models are tried.
{
  const fs = await import('node:fs');
  const side = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  assert.match(side, /const out = retryCount === 0 && !controller\.signal\.aborted && !stalled \? planOutSwitch\(\{/, 'checked on a first failure only');
  assert.match(side, /await auth\.markUsageExhausted\(out\.oauthKey, out\.resetsAt\)/, 'the plan is marked used up');
  assert.match(side, /info: \{ text, quiet: true,/, 'and the turn is retried quietly');
  assert.match(side, /if \(retryInfo\) return retryInfo\.quiet \? null : because\(/, 'a quiet retry gets no handoff note');
}

console.log('limits tests: passed');
