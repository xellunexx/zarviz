// Provider conditions (providercondition.mjs): classes kept apart, structured vendor fields first, reset times anchored
// to when the line was written, and currentness. The fixtures are tonight's (3 Dec 2026) measured texts.
// Run: npm test
import assert from 'node:assert/strict';
import { classifyCondition, conditionStatus, describeCondition, isCurrent, legacySubtype, parseResetAt, proseClass } from '../providercondition.mjs';

const S = 1000, MIN = 60_000;
// v9rpb's stderr.log, written 2026-12-03T07:35:39Z (its mtime).
const V9RPB_STDERR = 'Error: Agent error: Reached free model rate limit. Upgrade to Max for higher limits, or switch to a different model. Your limit will reset in 21 seconds (at 07:37 UTC).: {\n  "cognition.ai/errorKind": "unavailable",\n  "cognition.ai/retryable": true\n}\n';
const V9RPB_AT = Date.parse('2026-12-03T07:35:39Z');

// 1. Tonight's burst limit: a burst, retryable on the vendor's word, reset ~21 s after it was written, never quota.
{
  const c = classifyCondition(V9RPB_STDERR, { channel: 'log', observedAt: V9RPB_AT });
  assert.ok(c, 'classified');
  assert.equal(c.class, 'burst_rate_limit');
  assert.equal(c.retryable, true);
  assert.equal(c.retryableSource, 'vendor');
  assert.equal(c.source, 'vendor-json');
  assert.equal(c.vendorKind, 'unavailable');
  assert.equal(c.resetAt, V9RPB_AT + 21 * S, 'reset is measured from observedAt');
  assert.equal(c.resetBasis, 'relative');
  assert.equal(c.resetAtStated, Date.parse('2026-12-03T07:37:00Z'), 'the stated UTC clock time is kept beside it');
  assert.equal(legacySubtype(c), 'rate_limit');
  // The same text read later (the monitor's scan time) still resets 21 s after it was written, not after the scan.
  const later = classifyCondition(V9RPB_STDERR, { channel: 'log', observedAt: V9RPB_AT });
  assert.equal(later.resetAt, c.resetAt);
}

// 2. The same text as a failure reason (an internal agent's "Devin stopped: …"), and the other measured variants.
for (const [text, secs] of [
  ['Devin stopped: Reached free model rate limit. Upgrade to Max for higher limits, or switch to a different model. Your limit will reset in 13 seconds (at 07:37 UTC).', 13],
  ['Devin stopped: Reached free model rate limit. Upgrade to Max for higher limits, or switch to a different model. Your limit will reset in 1 minute (at 07:38 UTC).', 60],
  ['Error: Agent error: Reached free model rate limit. Your limit will reset in 59 seconds (at 07:38 UTC).', 59],
]) {
  const c = classifyCondition(text, { channel: 'reason', observedAt: V9RPB_AT });
  assert.equal(c.class, 'burst_rate_limit', text);
  assert.equal(c.resetAt, V9RPB_AT + secs * S, text);
  assert.equal(c.retryable, true);
}

// 3. Classes kept apart.
const cls = (t, o = {}) => classifyCondition(t, { channel: 'reason', observedAt: V9RPB_AT, ...o })?.class ?? null;
assert.equal(cls('Error: You have exceeded your current quota, please check your plan and billing details (insufficient_quota)'), 'hard_quota');
assert.equal(cls('API failed with 402 Payment Required: credit balance is too low'), 'hard_quota');
assert.equal(cls('Usage limit reached; try again in 15 minutes'), 'hard_quota');
assert.equal(cls('You have hit your daily rate limit'), 'hard_quota', 'a limit over a day is not a burst');
assert.equal(cls('HTTP 429 Too Many Requests: slow down'), 'burst_rate_limit');
assert.equal(cls('Rate limit exceeded for tokens per minute (TPM). Retry-After: 45'), 'burst_rate_limit');
assert.equal(cls('anthropic overloaded_error 529 overloaded'), 'capacity_overload');
assert.equal(cls('401 Unauthorized: invalid api key'), 'auth');
assert.equal(cls('model_not_found: no such model'), 'model_unavailable');
assert.equal(cls('Devin stopped: The model ended its turn without a response. Send a message to continue.'), 'platform_stall');
assert.equal(cls('connect ECONNREFUSED 127.0.0.1:11434'), 'network');
assert.equal(cls('Upgrade to Max for higher limits'), null, 'an upsell line alone is no condition');
assert.equal(cls('Exit code 1: }'), null, 'a bare exit is not a provider condition');
assert.equal(cls('{"error":{"code":"x","retryable":true}}'), 'vendor_unknown', 'only a vendor retryable flag: a provider condition of unknown kind');
// Burst wording with hard-quota upsell: still a burst. Billing wording: hard, whatever else is said.
assert.equal(cls('429 quota exceeded for requests per minute'), 'burst_rate_limit');
assert.equal(cls('429 You exceeded your current quota, please check your plan and billing details'), 'hard_quota');

// 4. Log lines: an agent's narrative is work, not a provider condition; a line with an error's marks is.
assert.equal(classifyCondition('Reporting the proven quota mechanism', { channel: 'log' }), null, "an agent's own plan line (aqpk, 3 Dec) is not evidence");
assert.equal(classifyCondition('Found a rate limit bypass in /api/login (lane02 finding)', { channel: 'log' }), null);
assert.equal(classifyCondition('✓ quota tests: passed\nAll 42 tests green', { channel: 'log' }), null);
assert.equal(classifyCondition('WARN provider returned HTTP 429 Too Many Requests; rate limit exceeded, retry-after: 60', { channel: 'log', observedAt: V9RPB_AT }).resetAt, V9RPB_AT + 60 * S);
assert.equal(classifyCondition('google.api_core.exceptions.ResourceExhausted: 429 RESOURCE_EXHAUSTED quota exceeded', { channel: 'log' }).class, 'burst_rate_limit');

// 5. Reset parsing: relative units, absolute UTC, ISO, local clock, header, unanchored, nothing.
const at0 = Date.parse('2026-12-03T07:35:39Z');
assert.equal(parseResetAt('reset in 21 seconds', { observedAt: at0 }).at, at0 + 21 * S);
assert.equal(parseResetAt('try again in 1.5s', { observedAt: at0 }).at, at0 + 1500);
assert.equal(parseResetAt('try again in 20 minutes', { observedAt: at0 }).at, at0 + 20 * MIN);
assert.equal(parseResetAt('resets in 2 hours', { observedAt: at0 }).at, at0 + 120 * MIN);
assert.equal(parseResetAt('resets in 1 hour and 30 minutes', { observedAt: at0 }).at, at0 + 90 * MIN);
assert.equal(parseResetAt('Retry-After: 45', { observedAt: at0 }).at, at0 + 45 * S);
assert.equal(parseResetAt('limit lifts at 07:37 UTC', { observedAt: at0 }).at, Date.parse('2026-12-03T07:37:00Z'));
assert.equal(parseResetAt('limit lifts at 07:37 UTC', { observedAt: at0 }).basis, 'absolute-utc');
assert.equal(parseResetAt('resets at 00:05 UTC', { observedAt: Date.parse('2026-12-03T23:58:00Z') }).at, Date.parse('2026-12-04T00:05:00Z'), 'nearest occurrence crosses midnight');
assert.equal(parseResetAt('retry after 2026-12-03T08:00:00Z', { observedAt: at0 }).at, Date.parse('2026-12-03T08:00:00Z'));
assert.equal(parseResetAt('x', { observedAt: at0, headers: { 'retry-after': '90' } }).at, at0 + 90 * S);
assert.equal(parseResetAt('x', { observedAt: at0, headers: { get: (k) => (k === 'retry-after' ? '30' : null) } }).basis, 'header');
assert.deepEqual(parseResetAt('reset in 21 seconds', {}), { at: null, stated: null, basis: 'unanchored' }, 'no observedAt: not measured, not invented');
assert.deepEqual(parseResetAt('nothing useful here', { observedAt: at0 }), { at: null, stated: null, basis: null });
{
  const local = new Date(2026, 10, 16, 12, 0).getTime();
  assert.equal(parseResetAt("You've hit your limit · resets 4pm", { observedAt: local }).at, new Date(2026, 10, 16, 16, 0).getTime());
  assert.equal(parseResetAt('resets 1am', { observedAt: local }).at, new Date(2026, 10, 17, 1, 0).getTime());
}
assert.equal(classifyCondition('Usage limit reached', { channel: 'reason', observedAt: at0 }).resetAt, null, 'no reset said: null, never a default');

// 6. Currentness: reset passed, newer work, unmeasured reset.
{
  const c = classifyCondition(V9RPB_STDERR, { channel: 'log', observedAt: V9RPB_AT });
  assert.equal(conditionStatus(c, { now: V9RPB_AT + 5 * S }), 'current');
  assert.equal(conditionStatus(c, { now: V9RPB_AT + 30 * S }), 'reset-passed');
  assert.equal(conditionStatus(c, { now: V9RPB_AT + 5 * S, progressAt: V9RPB_AT + 1 * S }), 'current', 'within the clock tolerance is not newer');
  assert.equal(conditionStatus(c, { now: V9RPB_AT + 5 * S, progressAt: V9RPB_AT + 4 * S }), 'superseded', 'later work clears it (aqpk class)');
  assert.ok(isCurrent('current') && isCurrent('current-reset-unmeasured') && !isCurrent('superseded') && !isCurrent('reset-passed'));
  const u = classifyCondition('429 Too Many Requests', { channel: 'reason', observedAt: V9RPB_AT });
  assert.equal(conditionStatus(u, { now: V9RPB_AT + 3600 * S }), 'current-reset-unmeasured');
  assert.match(describeCondition(c, { now: V9RPB_AT + 5 * S }), /rate-limited.*retryable \(the provider says so\).*resets ~07:36:00 UTC.*07:37 UTC/);
  assert.match(describeCondition(u, { now: V9RPB_AT }), /reset time not measured/);
}
assert.equal(proseClass('Reached free model rate limit'), 'burst_rate_limit');

// 7. Each log line has its own observation (independent review, 3 Dec). The file's time is when its LAST line was
// written, so it is the time of a condition only when nothing came after the condition's own report.
{
  const fileAt = Date.parse('2026-12-03T07:40:00Z');
  const QUOTA = 'Error: You have exceeded your current quota, please check your plan and billing details (insufficient_quota)';
  const c = classifyCondition([QUOTA, 'newer normal work output after the error', 'still working and writing output'], { channel: 'log', observedAt: fileAt });
  assert.equal(c.class, 'hard_quota');
  assert.equal(c.laterWork, 2, 'two lines of work were written after it');
  assert.equal(c.observedAt, null, 'when the error itself was written is not known: the file\'s time belongs to its last line');
  assert.equal(conditionStatus(c, { now: fileAt }), 'superseded', 'newer work in the same file clears it (append order)');
  // The error's own details (the vendor's JSON) are part of it, not newer work: v9rpb stays current.
  const v = classifyCondition(V9RPB_STDERR, { channel: 'log', observedAt: V9RPB_AT });
  assert.deepEqual([v.laterWork, v.observedAt, conditionStatus(v, { now: V9RPB_AT + 5 * S })], [0, V9RPB_AT, 'current']);
  // Stack frames are details too; a retry notice is the vendor waiting, not work, and its time is read.
  const st = classifyCondition(['Error: 503 Service Unavailable', 'at fetchModel (client.js:10:5)', 'at async run (agent.js:4:2)'], { channel: 'log', observedAt: fileAt });
  assert.deepEqual([st.class, st.laterWork, st.observedAt], ['capacity_overload', 0, fileAt]);
  const w = classifyCondition(['Error: 429 Too Many Requests', 'Retrying in 20 seconds...'], { channel: 'log', observedAt: fileAt });
  assert.deepEqual([w.class, w.laterWork, w.observedAt, w.resetAt], ['burst_rate_limit', 0, fileAt, fileAt + 20 * S]);
  assert.equal(conditionStatus(w, { now: fileAt + 5 * S }), 'current');
  // A newer condition after older work is the one read, and nothing came after it.
  const n = classifyCondition([QUOTA, 'working again', 'Error: 429 Too Many Requests'], { channel: 'log', observedAt: fileAt });
  assert.deepEqual([n.class, n.laterWork, n.observedAt], ['burst_rate_limit', 0, fileAt]);
  // A failure reason is one report, written as a whole: no line in it is "later work".
  const r = classifyCondition(['Usage limit reached', 'please try later'], { channel: 'reason', observedAt: fileAt });
  assert.deepEqual([r.laterWork, r.observedAt], [0, fileAt]);
}

// 8. A line's own time stamp is when it was written, never the provider's reset time (independent review, 3 Dec: the
// first ISO time in the block was taken as the reset, so a real quota read "reset-passed").
{
  const t0 = Date.parse('2026-12-03T07:00:00Z'), t20 = Date.parse('2026-12-03T07:20:00Z');
  const QUOTA = 'Error: You have exceeded your current quota, please check your plan and billing details (insufficient_quota)';
  const c = classifyCondition([`2026-12-03T07:00:00Z ${QUOTA}`, '2026-12-03T07:20:00Z newer normal work output after the error'], { channel: 'log', observedAt: t20 });
  assert.deepEqual([c.class, c.resetAt, c.resetBasis, c.observedAt, c.laterWorkAt], ['hard_quota', null, null, t0, t20], 'no reset said; its own stamp is when it was observed');
  assert.equal(conditionStatus(c, { now: t20 + MIN }), 'superseded');
  // Reset-like words elsewhere in the line ("try again after") made the old parser take the line's own stamp.
  const alone = classifyCondition(['2026-12-03T07:00:00Z Error: You have exceeded your current quota (insufficient_quota). Please try again after checking your plan.'], { channel: 'log', observedAt: t0 });
  assert.deepEqual([alone.class, alone.resetAt], ['hard_quota', null]);
  assert.equal(conditionStatus(alone, { now: t20 + 60 * MIN }), 'current-reset-unmeasured', 'a quota alone is never reset-passed by its own stamp');
  // A reset time that is stated, after a stamp: read, and a relative one is measured from the line's own stamp.
  const abs = classifyCondition(['2026-12-03T07:00:00Z Error: 429 Too Many Requests, retry after 2026-12-03T07:05:00Z'], { channel: 'log', observedAt: t20 });
  assert.deepEqual([abs.resetAt, abs.resetBasis, abs.observedAt], [Date.parse('2026-12-03T07:05:00Z'), 'absolute-iso', t0]);
  const rel = classifyCondition(['[2026-12-03 09:00:00] ERROR rate limit exceeded, try again in 30 seconds'], { channel: 'log', observedAt: t20 });
  const local9 = new Date(2026, 11, 3, 9, 0, 0).getTime();
  assert.deepEqual([rel.class, rel.observedAt, rel.resetAt], ['burst_rate_limit', local9, local9 + 30 * S], 'a stamp without a zone is local time');
  // parseResetAt alone: a time only counts when reset or retry wording is attached to it.
  assert.equal(parseResetAt('2026-12-03T07:00:00Z Error: quota exceeded, it resets after the billing cycle', { observedAt: t0 }).at, null);
  assert.equal(parseResetAt('Error at 2026-12-03T07:00:00Z: rate limited; retry after a while', { observedAt: t0 }).at, null);
  assert.equal(parseResetAt('quota exceeded. Resets at 2026-12-04T00:00:00Z', { observedAt: t0 }).at, Date.parse('2026-12-04T00:00:00Z'));
  assert.equal(parseResetAt('{"error":"rate_limited","reset_at":"2026-12-03T08:00:00Z"}', { observedAt: t0 }).at, Date.parse('2026-12-03T08:00:00Z'), "a vendor's reset field");
}

// 9. An error's report is one event (re-review, 3 Dec): its header fields ("Retry-After: 45"), its JSON punctuation (a
// brace on its own line) and the provider's own prose about the condition belong to it and are never "newer work".
// Only a line that is none of those, after the whole report, supersedes it.
{
  const fileAt = Date.parse('2026-12-03T07:40:00Z');
  const cases = {
    header: ['Error: 429 Too Many Requests', 'Retry-After: 45'],
    brace: ['Error: 429 Too Many Requests', '{', '"errorKind": "rate_limit",', '"retryable": true', '}'],
    prose: ['Error: You have exceeded your current quota.', 'Please check your plan and billing details.'],
    link: ['Error: 429 Too Many Requests', 'For more information, see https://docs.example.com/errors/rate-limits'],
  };
  for (const [name, lines] of Object.entries(cases)) {
    const c = classifyCondition(lines, { channel: 'log', observedAt: fileAt });
    assert.equal(c.laterWork, 0, `${name}: the report's own lines are not newer work`);
    assert.equal(c.observedAt, fileAt, `${name}: the report is the last thing written`);
    assert.ok(isCurrent(conditionStatus(c, { now: fileAt + 1000 })), `${name}: still current`);
    const after = classifyCondition([...lines, 'newer normal work output'], { channel: 'log', observedAt: fileAt });
    assert.deepEqual([after.laterWork, conditionStatus(after, { now: fileAt + 1000 })], [1, 'superseded'], `${name}: real output after the whole report supersedes it`);
  }
  const h = classifyCondition(cases.header, { channel: 'log', observedAt: fileAt });
  assert.deepEqual([h.class, h.resetAt, h.resetBasis], ['burst_rate_limit', fileAt + 45 * S, 'relative'], 'the header field is read as part of the error');
  const b = classifyCondition(cases.brace, { channel: 'log', observedAt: fileAt });
  assert.deepEqual([b.retryable, b.retryableSource], [true, 'vendor'], 'the JSON that follows on its own lines is the error\'s');
  assert.equal(classifyCondition(cases.prose, { channel: 'log', observedAt: fileAt }).class, 'hard_quota');
}

// 10. A clock time is a reset only when reset or retry intent governs it in its clause (re-review, 3 Dec: "The failure
// happened at 13:42 UTC; contact support" became a reset, and a real quota read reset-passed).
{
  const t0 = Date.parse('2026-12-03T07:00:00Z');
  for (const text of [
    'Provider error at 07:37 UTC: quota exceeded; contact support',
    'The failure happened at 07:37 UTC and the quota is exhausted',
    'The error occurred at 07:37 UTC, please retry later',
    'The limit reset failed at 07:37 UTC',
    'Quota exceeded. Logged at 07:37 UTC by the gateway.',
  ]) assert.deepEqual(parseResetAt(text, { observedAt: t0 }), { at: null, stated: null, basis: null }, `not a reset: ${text}`);
  assert.equal(parseResetAt('retry after 13:42 UTC', { observedAt: t0 }).at, Date.parse('2026-12-03T13:42:00Z'));
  assert.equal(parseResetAt('Rate limited until 07:50 UTC.', { observedAt: t0 }).at, Date.parse('2026-12-03T07:50:00Z'));
  assert.equal(parseResetAt('Your quota is exhausted; it resets at 08:00 UTC', { observedAt: t0 }).at, Date.parse('2026-12-03T08:00:00Z'));
  assert.equal(parseResetAt('Error: rate limited; retry after 2026-12-03T07:05:00Z', { observedAt: t0 }).at, Date.parse('2026-12-03T07:05:00Z'));
  assert.equal(parseResetAt('Error: rate limit. retry after 30 minutes', { observedAt: t0 }).at, t0 + 30 * MIN);
  assert.equal(parseResetAt('Error: usage limit reached; resets at 3pm', { observedAt: t0 }).basis, 'absolute-local');
  // End to end, the re-review's probe: a real quota whose text says when it happened stays a quota with no reset.
  const c = classifyCondition([`2026-12-03T07:00:00Z Error: You have exceeded your current quota (insufficient_quota). The failure happened at 06:00 UTC; contact support.`], { channel: 'log', observedAt: t0 });
  assert.deepEqual([c.class, c.resetAt, c.resetBasis, conditionStatus(c, { now: t0 + 5 * MIN })], ['hard_quota', null, null, 'current-reset-unmeasured']);
}

// ---------- Round 3 (3 Dec, round3-verdict.md; DESIGN-ROUND3.md §7) ----------
// A provider's error is one EVENT (a header and its body, by structure), a prompt or a heartbeat is neither error nor
// work, only output written after the event's end is recovery, and a time is a reset only in a clause that says
// something becomes available. Each case runs both ways: what broke, and the control that must not move.
// JARVIS_TEST_COLLECT=1 runs every case and prints which fail instead of stopping at the first one: that is how this
// same file is shown red on the commit before the fix.
const collect = process.env.JARVIS_TEST_COLLECT === '1';
const outcome = {};
function check(name, fn) {
  try { fn(); outcome[name] = 'pass'; } catch (e) { outcome[name] = `FAIL ${String(e?.message ?? e).split('\n')[0].slice(0, 200)}`; if (!collect) throw e; }
}
{
  const T0 = Date.parse('2026-12-03T07:00:00Z'), T4 = T0 + 4 * MIN;
  const iso = (ms) => new Date(ms).toISOString().replace(/\.000Z$/, 'Z');
  const QUOTA = 'Error: You have exceeded your current quota, please check your plan and billing details (insufficient_quota)';
  const QUOTA_HEAD = 'Error: You have exceeded your current quota.';
  const E429 = 'Error: 429 Too Many Requests';
  const BLOCK = [E429, '{', '"errorKind": "rate_limit",', '"retryable": true', '}'];
  const WORK = 'wrote output file and continued tests';
  const log = (lines, at = T4) => classifyCondition(lines, { channel: 'log', observedAt: at });
  // Read one second after the file was last written: nothing has reset yet.
  const st = (c, now = T4 + S) => conditionStatus(c, { now });

  // --- Break 5: real work after the error's end supersedes it, whatever words it uses. ---
  for (const [name, line] of [['status', `Status: ${WORK}`], ['docs', 'Updated documentation in docs/provider-errors.md and continued'], ['please', 'Please review the generated report while I continue']]) {
    check(`b5 a stamped "${name}" line after a complete block supersedes`, () => { const c = log([...BLOCK, `${iso(T4)} ${line}`]); assert.deepEqual([c.class, c.laterWork, st(c)], ['burst_rate_limit', 1, 'superseded']); });
    check(`b5 an unstamped "${name}" line after a closed payload supersedes`, () => { const c = log([...BLOCK, line]); assert.deepEqual([c.class, c.laterWork, st(c)], ['burst_rate_limit', 1, 'superseded']); });
  }
  check('b5 a partial JSON block, then stamped work: the stamp ends the payload', () => { const c = log([E429, '{', '"errorKind": "rate_limit",', `${iso(T4)} ${WORK}`]); assert.deepEqual([c.laterWork, st(c), c.end], [1, 'superseded', 'truncated-payload']); });
  check('b5 a partial JSON block, then unstamped work: open depth never holds prose', () => { const c = log([E429, '{', '"errorKind": "rate_limit",', WORK]); assert.deepEqual([c.laterWork, st(c), c.end], [1, 'superseded', 'truncated-payload']); });
  check('b5 "Status: <prose>" is not a field of the error', () => { const c = log([E429, `Status: ${WORK}`]); assert.deepEqual([c.laterWork, st(c)], [1, 'superseded']); });
  check('b5 control: the error\'s own fields stay its own', () => {
    for (const field of ['Retry-After: 45', 'status: 429', 'request_id: abc']) { const c = log([E429, field]); assert.deepEqual([c.class, c.laterWork, isCurrent(st(c))], ['burst_rate_limit', 0, true], field); }
  });
  check('b5 control: the provider\'s advice right after the error is the error\'s', () => { const c = log([QUOTA_HEAD, 'Please check your plan and billing details.']); assert.deepEqual([c.class, c.laterWork, st(c)], ['hard_quota', 0, 'current-reset-unmeasured']); });
  check('b5 the bound of advice wording: it lasts to the first line that is not advice, never past it', () => {
    const one = log([QUOTA_HEAD, 'Please review the generated report while I continue']);
    assert.deepEqual([one.laterWork, st(one)], [0, 'current-reset-unmeasured'], 'contiguous advice-worded prose is taken as the provider\'s (DESIGN §10, residual 1)');
    const two = log([QUOTA_HEAD, 'Please review the generated report while I continue', WORK]);
    assert.deepEqual([two.laterWork, st(two)], [1, 'superseded']);
  });
  check("b5 control: the provider's advice after a blank line is still the error's (a paragraph break); work after one is not", () => {
    const c = log([QUOTA_HEAD, '', 'Please check your plan and billing details.', '', 'Visit https://example.com/billing for help.']);
    assert.deepEqual([c.class, c.laterWork, c.observedAt, st(c)], ['hard_quota', 0, T4, 'current-reset-unmeasured']);
    const w = log([QUOTA_HEAD, '', WORK]);
    assert.deepEqual([w.laterWork, st(w)], [1, 'superseded']);
  });
  check('b5 control (round 1): two unstamped work lines after the error supersede it', () => { const c = log([QUOTA, 'newer normal work output after the error', 'still working and writing output']); assert.deepEqual([c.laterWork, c.observedAt, st(c)], [2, null, 'superseded']); });
  check('b5 control: a JSON block with blank lines inside is one event', () => { const c = log([E429, '{', '', '"errorKind": "rate_limit",', '', '"retryable": true', '', '}']); assert.deepEqual([c.class, c.laterWork, c.retryableSource, c.end, st(c)], ['burst_rate_limit', 0, 'vendor', 'payload-closed', 'current-reset-unmeasured']); });

  // --- Break 3: noise is neither error nor work. ---
  for (const [name, noise] of [['a Windows prompt', 'PS C:\\lab\\jbuz>'], ['a POSIX prompt', 'user@host:~/work$'], ['a REPL prompt', '>>>'], ['heartbeat wording', 'heartbeat: lane still alive'], ['a spinner frame', '⠋ thinking'], ['a progress bar', '[=====>      ] 45%'], ['terminal control only', '\x1b[2K\x1b[1G'], ['a rule', '────────────']]) {
    check(`b3 ${name} after a quota is not recovery`, () => { const c = log([QUOTA, noise]); assert.deepEqual([c.class, c.laterWork, st(c)], ['hard_quota', 0, 'current-reset-unmeasured']); });
  }
  check('b3 three stamped periodic liveness lines (the measured apex shape) are not recovery', () => {
    const beat = (n) => `[${iso(T0 + n * 30 * S)}] HEARTBEAT OK: http=200 pid=51788 uptime=${n * 30}s port=8765`;
    const c = log([`[${iso(T0)}] ${QUOTA}`, beat(1), beat(2), beat(3)]);
    assert.deepEqual([c.class, c.laterWork, c.observedAt, c.observedBasis, st(c)], ['hard_quota', 0, T0, 'line-stamp', 'current-reset-unmeasured']);
  });
  check('b3 control: noise does not block real work after it', () => { const c = log([QUOTA, 'heartbeat: lane still alive', WORK]); assert.deepEqual([c.laterWork, st(c)], [1, 'superseded']); });
  check('b3 control: a line that names a file is work, whatever liveness or wait word it carries', () => { const c = log([QUOTA, 'Waiting for tests in src/app.test.js']); assert.deepEqual([c.laterWork, st(c)], [1, 'superseded']); });
  check('b3 control: a command typed after a prompt is not a bare prompt', () => { const c = log([QUOTA, 'PS C:\\lab\\jbuz> npm test']); assert.deepEqual([c.laterWork, st(c)], [1, 'superseded']); });
  check('b3 a CLI repeating the same error while it retries: a series of events, the newest wins', () => {
    const c = log(Array.from({ length: 5 }, () => 'Error: 429 Too Many Requests, retrying in 20s'));
    assert.deepEqual([c.class, c.laterWork, c.observedAt, c.resetAt, st(c)], ['burst_rate_limit', 0, T4, T4 + 20 * S, 'current']);
  });

  // --- Break 1 (direct): the extent of a report is its structure, with no line cap. ---
  check('b1 a reset field after 45 detail fields is read', () => { const c = log([E429, ...Array.from({ length: 45 }, (_, i) => `detail-${i}: x`), 'Retry-After: 45']); assert.deepEqual([c.laterWork, c.resetAt, c.resetBasis], [0, T4 + 45 * S, 'relative']); });
  check('b1 a reset field inside a 47-line JSON body is read', () => { const c = log([E429, '{', ...Array.from({ length: 45 }, (_, i) => `"detail${i}": "x",`), '"retry-after": 45', '}']); assert.deepEqual([c.laterWork, c.resetAt, c.resetBasis, c.end], [0, T4 + 45 * S, 'relative', 'payload-closed']); });
  check('b1 control: work after that long body still supersedes', () => { const c = log([E429, '{', ...Array.from({ length: 45 }, (_, i) => `"detail${i}": "x",`), '"retry-after": 45', '}', WORK]); assert.deepEqual([c.laterWork, st(c)], [1, 'superseded']); });
  check('b1 control: the real v9rpb bytes (an indented JSON body) read as before', () => {
    const c = classifyCondition(V9RPB_STDERR, { channel: 'log', observedAt: V9RPB_AT });
    assert.deepEqual([c.class, c.retryable, c.retryableSource, c.vendorKind, c.resetAt, c.resetBasis, c.resetAtStated, c.laterWork, c.observedAt], ['burst_rate_limit', true, 'vendor', 'unavailable', V9RPB_AT + 21 * S, 'relative', Date.parse('2026-12-03T07:37:00Z'), 0, V9RPB_AT]);
  });
  check('b1 exception structure: Node frames and the inspected object are the error\'s', () => {
    const c = log(['RateLimitError: 429 Too Many Requests', '    at fetchModel (client.js:10:5)', '    at async run (agent.js:4:2) {', '  status: 429,', "  headers: { 'retry-after': '45' },", "  error: { type: 'rate_limit_error', message: 'slow down' }", '}']);
    assert.deepEqual([c.class, c.laterWork, c.resetAt, c.end], ['burst_rate_limit', 0, T4 + 45 * S, 'payload-closed']);
  });
  check('b1 exception structure: a Python traceback ends in its summary line', () => {
    const c = log(['Traceback (most recent call last):', '  File "agent.py", line 12, in <module>', '    run()', 'openai.RateLimitError: Error code: 429 - rate limit exceeded, try again in 20 seconds', WORK]);
    assert.deepEqual([c.class, c.laterWork, c.line.slice(0, 21), st(c)], ['burst_rate_limit', 1, 'openai.RateLimitError', 'superseded']);
  });

  // --- Break 4: a time is a reset only in a clause that says something becomes available. ---
  const NONE = { at: null, stated: null, basis: null };
  const HEAD = 'Error: You have exceeded your current quota (insufficient_quota).';
  for (const text of [
    `${HEAD} The retry attempt at 06:30 UTC failed; contact support.`,
    `${HEAD} We retried until 06:30 UTC and then gave up.`,
    `${HEAD} Reset check at 06:30 UTC found quota still exhausted.`,
    // The same narration with a time still ahead: the wording alone rejects it.
    'Error: retry attempt at 15:00 UTC failed; quota still exhausted',
    'Error: we retried until 15:00 UTC and then gave up',
    'Error: reset check at 15:00 UTC found quota still exhausted',
    'Error: quota exceeded at 15:00 UTC, retry then',
    'Requests were throttled until 15:00 UTC',
    'The retry in 30 seconds failed',
    // A stated reset that had already passed when it was said is narration, not a reset.
    'It resets at 06:30 UTC.',
    // Round-2 controls.
    'The failure happened at 07:37 UTC and the quota is exhausted',
    'Error at 07:37 UTC',
    'Error at 2026-12-03T07:00:00Z: rate limited; retry after a while',
    'Error: quota failed at 5pm; contact support',
  ]) check(`b4 not a reset: ${text}`, () => assert.deepEqual(parseResetAt(text, { observedAt: T0 }), NONE));
  check('b4 end to end: a quota that narrates a past attempt stays a quota with no reset', () => {
    for (const tail of ['The retry attempt at 06:30 UTC failed; contact support.', 'We retried until 06:30 UTC and then gave up.', 'Reset check at 06:30 UTC found quota still exhausted.']) {
      const c = log([`${HEAD} ${tail}`], T0);
      assert.deepEqual([c.class, c.resetAt, c.resetBasis, conditionStatus(c, { now: T0 + 5 * MIN })], ['hard_quota', null, null, 'current-reset-unmeasured'], tail);
    }
  });
  check('b4 controls: availability clauses still parse', () => {
    const at = (text) => parseResetAt(text, { observedAt: T0 });
    assert.deepEqual(at('It resets at 15:00 UTC.'), { at: Date.parse('2026-12-03T15:00:00Z'), stated: Date.parse('2026-12-03T15:00:00Z'), basis: 'absolute-utc' });
    assert.equal(at('Error: rate limited until 07:50 UTC').at, Date.parse('2026-12-03T07:50:00Z'));
    assert.equal(at('You are limited until 07:50 UTC.').at, Date.parse('2026-12-03T07:50:00Z'));
    assert.equal(at('Error: rate limited; retry after 13:42 UTC').at, Date.parse('2026-12-03T13:42:00Z'));
    assert.equal(at('Error: 429 Too Many Requests. Retry after 15:00 UTC.').at, Date.parse('2026-12-03T15:00:00Z'));
    assert.equal(at('Error: quota exceeded at 06:59 UTC. It resets at 15:00 UTC').at, Date.parse('2026-12-03T15:00:00Z'), 'the second clause is the reset');
    assert.equal(at('Error: quota exceeded; resets at 15:00 UTC').at, Date.parse('2026-12-03T15:00:00Z'));
    assert.deepEqual(parseResetAt('Your limit will reset in 21 seconds (at 07:37 UTC).', { observedAt: V9RPB_AT }), { at: V9RPB_AT + 21 * S, stated: Date.parse('2026-12-03T07:37:00Z'), basis: 'relative' });
    // Vendor-shaped texts (known formats, not captured traffic).
    assert.deepEqual(at('Rate limit reached for gpt-4o in organization org-test on requests per min (RPM): Limit 500, Used 500, Current 500. Please try again in 120ms.'), { at: T0 + 120, stated: null, basis: 'relative' });
    assert.deepEqual(at('{"type":"error","error":{"type":"rate_limit_error","message":"Number of request tokens has exceeded your per-minute rate limit. Please try again in 30 seconds."}}'), { at: T0 + 30 * S, stated: null, basis: 'relative' });
    assert.deepEqual(at('Error: You exceeded your current quota, please check your plan and billing details. For more information on this error, read the docs: https://platform.openai.com/docs/guides/error-codes/api-errors.'), NONE);
  });
  check('b4 new positives: an imperative with a local clock, compact durations, structured reset fields', () => {
    const at = (text) => parseResetAt(text, { observedAt: T0 });
    const five = new Date(T0); five.setHours(17, 0, 0, 0); if (five.getTime() <= T0) five.setDate(five.getDate() + 1);
    assert.deepEqual(at('Error: quota exceeded; try again at 5pm'), { at: five.getTime(), stated: five.getTime(), basis: 'absolute-local' });
    assert.equal(at('Error: Quota exceeded for metric: generativelanguage.googleapis.com/generate_requests_per_model_per_day, limit: 250, model: gemini-test. Please retry in 21h32m.').at, T0 + (21 * 60 + 32) * MIN);
    assert.equal(at('try again in 1m30s').at, T0 + 90 * S);
    assert.deepEqual(at('{ "retry-after": 45 }'), { at: T0 + 45 * S, stated: null, basis: 'relative' });
    assert.equal(at('"retry_after_ms": 1500').at, T0 + 1500);
    assert.equal(at('x-ratelimit-reset-requests: 6m0s').at, T0 + 6 * MIN);
    assert.deepEqual(at('X-RateLimit-Reset: 1796281500'), { at: 1796281500000, stated: 1796281500000, basis: 'absolute-epoch' }, 'epoch seconds, told from a duration by magnitude');
    assert.equal(at('{"error":"rate_limited","reset_at":"2026-12-03T08:00:00Z"}').at, Date.parse('2026-12-03T08:00:00Z'));
  });
  check('b4 rollback: with the clause gates off, a time reads as it did before', () => {
    assert.equal(parseResetAt('Error: retry attempt at 15:00 UTC failed; quota still exhausted', { observedAt: T0, clauses: false }).at, Date.parse('2026-12-03T15:00:00Z'));
    assert.deepEqual(parseResetAt('Please retry in 21h32m.', { observedAt: T0, clauses: false }), NONE);
  });
  check('rollback: with event reconstruction off, a log reads line by line as it did before', () => {
    const c = classifyCondition([...BLOCK, `${iso(T4)} Status: ${WORK}`], { channel: 'log', observedAt: T4, events: false });
    assert.deepEqual([c.laterWork, c.end], [0, undefined]);
  });
}
if (collect) {
  console.log(JSON.stringify(outcome, null, 1));
  if (Object.values(outcome).some((v) => v !== 'pass')) process.exit(1);
}

console.log('providercondition tests: passed');
