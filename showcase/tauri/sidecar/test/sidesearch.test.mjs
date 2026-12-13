// web_search's Anthropic side search on Jarvis's accounts (sidesearch.mjs): the same request and the same result as GG
// Coder's runSideWebSearch, the anthropic-workspace-id header on an organization key's request (and only there), the
// backup taking over while the primary is out of credit or at its limit (and only then), and no key in what comes back.
// No network: gg-ai's transport and anthropicorg.mjs's both hand requests to a replaced global fetch.
// Run: npm test (or node test/sidesearch.test.mjs)
import assert from 'node:assert/strict';
import { ProviderError } from '@kenkaiiii/gg-ai';
import { runSideWebSearch, SIDE_SEARCH_MODEL } from '@kenkaiiii/ggcoder/web';
import { WORKSPACE_HEADER } from '../anthropicorg.mjs';
import { COOLDOWN } from '../limits.mjs';
import { runAccountSideSearch } from '../sidesearch.mjs';

const WS = 'wrkspc_01Ccy6Yt9qut1QicLD73fNKk', WS2 = 'wrkspc_01L5mFQUY3aD3JqSM59aEGCS';
const KEY = 'sk-ant-api03-FAKE-primary-key-0000', KEY2 = 'sk-ant-api03-FAKE-backup-key-1111';
// The Anthropic SDK takes its address from ANTHROPIC_BASE_URL when none is given; the header goes only to the Anthropic
// API (or the account's own address), so a base URL left in this shell would change what these requests look like.
delete process.env.ANTHROPIC_BASE_URL;

const REQ = { query: 'jarvis desktop assistant', includeDomains: [], excludeDomains: ['spam.example'], timeRange: 'week', maxResults: 5 };

// ---------- the same request and result as GG Coder's side search ----------
// A scripted Anthropic answer as the API streams it: the search call, its results (one with no title, one with an age,
// one that isn't a result), then the summary in two pieces.
const RESULTS = [
  { type: 'web_search_result', title: 'Jarvis, a desktop assistant', url: 'https://a.example/jarvis', page_age: '2 days ago', encrypted_content: 'e1' },
  { type: 'web_search_result', url: 'https://b.example/notes', encrypted_content: 'e2' },
  { type: 'something_else', url: 'https://c.example/' },
];
const EVENTS = [
  { type: 'message_start', message: { id: 'msg_1', type: 'message', role: 'assistant', model: SIDE_SEARCH_MODEL, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 321, output_tokens: 1 } } },
  { type: 'content_block_start', index: 0, content_block: { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: {} } },
  { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"query":"jarvis desktop assistant"}' } },
  { type: 'content_block_stop', index: 0 },
  { type: 'content_block_start', index: 1, content_block: { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: RESULTS } },
  { type: 'content_block_stop', index: 1 },
  { type: 'content_block_start', index: 2, content_block: { type: 'text', text: '' } },
  { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: 'Jarvis runs on the desktop (Jarvis, a desktop assistant).' } },
  { type: 'content_block_delta', index: 2, delta: { type: 'text_delta', text: ' It keeps notes (https://b.example/notes).' } },
  { type: 'content_block_stop', index: 2 },
  { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 42 } },
  { type: 'message_stop' },
];
const sse = (events) => events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join('');

const calls = [];
const realFetch = globalThis.fetch;
// Replaced only now, after every module has loaded (both transports compare against the fetch they found at load).
globalThis.fetch = async (input, init) => {
  const url = input instanceof Request ? input.url : String(input);
  let body = null;
  try { body = JSON.parse(String(init?.body ?? 'null')); } catch {}
  calls.push({ url, headers: new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)), body });
  return new Response(sse(EVENTS), { status: 200, headers: { 'content-type': 'text/event-stream' } });
};
try {
  const theirs = await runSideWebSearch(REQ, { apiKey: KEY });
  const ours = await runAccountSideSearch(REQ, { accounts: [{ slot: 'primary', key: KEY, workspaceId: null }] });
  assert.equal(calls.length, 2, 'one request each, nothing retried');
  assert.deepEqual(ours, theirs, 'a key scoped to its workspace: exactly GG Coder\'s result (text, usage, model)');
  assert.equal(ours.model, SIDE_SEARCH_MODEL);
  // The text itself, so a change in GG Coder's wording shows up here as well as in the comparison.
  assert.match(ours.text, /^Web search results for: "jarvis desktop assistant"\n\n1\. \[Jarvis, a desktop assistant\]\(https:\/\/a\.example\/jarvis\) · 2 days ago\n2\. \[https:\/\/b\.example\/notes\]\(https:\/\/b\.example\/notes\)\n\nSummary of the results:\n/);
  assert.match(ours.text, /\(2 results via Anthropic web search; open a page with web_fetch for details\)$/);
  // The same request on the wire: same address, same body (server tool, prompt, model, token cap), same key.
  assert.equal(calls[1].url, calls[0].url);
  assert.deepEqual(calls[1].body, calls[0].body);
  assert.equal(calls[1].headers.get('x-api-key'), calls[0].headers.get('x-api-key'));
  assert.equal(calls[0].body.model, SIDE_SEARCH_MODEL);
  assert.equal(calls[0].body.max_tokens, 1024);
  assert.deepEqual(calls[0].body.tools, [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1, blocked_domains: ['spam.example'] }]);
  assert.match(calls[0].body.messages[0].content[0]?.text ?? calls[0].body.messages[0].content, /Prefer results from the past week\./);
  // Neither sends a workspace: a key scoped to one workspace needs none.
  assert.equal(calls[0].headers.has(WORKSPACE_HEADER), false, 'GG Coder\'s own request has no workspace header');
  assert.equal(calls[1].headers.has(WORKSPACE_HEADER), false, 'nor does a bare account\'s');

  // An organization key: the same request and result, now naming its workspace.
  const org = await runAccountSideSearch(REQ, { accounts: [{ slot: 'primary', key: KEY, workspaceId: WS }] });
  assert.deepEqual(org, theirs, 'an organization account reads the same answer');
  assert.equal(calls.length, 3);
  assert.equal(calls[2].headers.get(WORKSPACE_HEADER), WS, 'the organization key\'s request names its workspace');
  assert.deepEqual(calls[2].body, calls[0].body, 'and is otherwise the same request');
  assert.equal(new URL(calls[2].url).origin, 'https://api.anthropic.com');

  // An account at its own address (a proxy): the request goes there, with the workspace.
  const proxied = await runAccountSideSearch(REQ, { accounts: [{ slot: 'primary', key: KEY, workspaceId: WS, baseUrl: 'https://proxy.example' }] });
  assert.deepEqual(proxied.text, theirs.text);
  assert.equal(new URL(calls[3].url).origin, 'https://proxy.example');
  assert.equal(calls[3].headers.get(WORKSPACE_HEADER), WS, 'the account\'s own address gets the header too');
  assert.ok(!JSON.stringify([ours, org, proxied]).includes('FAKE'), 'no key in a result');
} finally { globalThis.fetch = realFetch; }

// ---------- which account answers ----------
const T0 = Date.UTC(2026, 11, 13, 12, 0, 0);
const now = () => T0;
// gg-ai's errors as an Anthropic request throws them (ProviderError carries the status).
const rateLimited = () => new ProviderError('anthropic', 'rate_limit_error: Number of request tokens has exceeded your per-minute rate limit', { statusCode: 429 });
const noCredit = (extra = '') => new ProviderError('anthropic', `invalid_request_error: Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.${extra}`, { statusCode: 400 });
const refused = (extra = '') => new ProviderError('anthropic', `authentication_error: invalid x-api-key${extra}`, { statusCode: 401 });
const answer = (text) => ({
  message: { role: 'assistant', content: [
    { type: 'server_tool_use_ignored' },
    { type: 'server_tool_result', toolUseId: 'srvtoolu_1', resultType: 'web_search_tool_result', data: { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: RESULTS } },
    { type: 'text', text },
  ] },
  usage: { inputTokens: 10, outputTokens: 5 },
});
// A stand-in for gg-ai's stream(): each key's scripted outcome, and every call it saw.
function scripted(byKey) {
  const seen = [];
  const streamImpl = (opts) => {
    seen.push(opts);
    const out = byKey[opts.apiKey];
    return { response: out instanceof Error ? Promise.reject(out) : Promise.resolve(out) };
  };
  return { streamImpl, seen };
}
const cooler = () => { const cooled = []; return { cooled, onCool: (...a) => cooled.push(a) }; };
const PRIMARY = { slot: 'primary', key: KEY, workspaceId: null }, BACKUP = { slot: 'backup', key: KEY2, workspaceId: WS2 };

{
  // The primary at its rate limit: it rests (for the usual five minutes, as the error names no reset) and the backup answers.
  const { streamImpl, seen } = scripted({ [KEY]: rateLimited(), [KEY2]: answer('Facts from the backup.') });
  const { cooled, onCool } = cooler();
  const r = await runAccountSideSearch(REQ, { accounts: [PRIMARY, BACKUP], onCool, streamImpl, now });
  assert.match(r.text, /Facts from the backup\./);
  assert.match(r.text, /1\. \[Jarvis, a desktop assistant\]/);
  assert.equal(r.model, SIDE_SEARCH_MODEL);
  assert.deepEqual(r.usage, { inputTokens: 10, outputTokens: 5 });
  assert.deepEqual(cooled, [['primary', T0 + COOLDOWN.limit, 'limit']], 'onCool once, for the primary');
  assert.deepEqual(seen.map((o) => o.apiKey), [KEY, KEY2], 'the primary first, then the backup');
  // Each request is on its own account: the bare primary through gg-ai's own transport, the organization backup
  // through a fetch that adds its workspace.
  assert.equal(seen[0].fetch, undefined);
  assert.equal(typeof seen[1].fetch, 'function');
  assert.equal(seen[1].fetch.workspaceId, WS2);
  for (const o of seen) {
    assert.equal(o.provider, 'anthropic');
    assert.equal(o.model, SIDE_SEARCH_MODEL);
    assert.equal(o.maxTokens, 1024);
    assert.equal(o.baseUrl, undefined, 'no address unless the account has one');
  }
  assert.ok(!JSON.stringify({ r, cooled }).includes('FAKE'), 'no key in the result or the cool-down');
}
{
  // A refused key isn't fixed by the other account: thrown as it is, the backup never asked, nothing rests.
  const err = refused();
  const { streamImpl, seen } = scripted({ [KEY]: err, [KEY2]: answer('never') });
  const { cooled, onCool } = cooler();
  await assert.rejects(runAccountSideSearch(REQ, { accounts: [PRIMARY, BACKUP], onCool, streamImpl, now }), (e) => e === err);
  assert.equal(seen.length, 1, 'the backup is never called');
  assert.deepEqual(cooled, []);
}
{
  // Both out of credit: both rest (an hour each) and the backup's error, the last, is thrown.
  const last = noCredit();
  const { streamImpl, seen } = scripted({ [KEY]: noCredit(), [KEY2]: last });
  const { cooled, onCool } = cooler();
  await assert.rejects(runAccountSideSearch(REQ, { accounts: [PRIMARY, BACKUP], onCool, streamImpl, now }), (e) => e === last);
  assert.equal(seen.length, 2);
  assert.deepEqual(cooled, [['primary', T0 + COOLDOWN.credit, 'credit'], ['backup', T0 + COOLDOWN.credit, 'credit']], 'onCool twice');
}
{
  // The accounts come in the caller's order: with the backup first, the backup answers and the primary isn't asked.
  const { streamImpl, seen } = scripted({ [KEY]: answer('primary'), [KEY2]: answer('Backup first.') });
  const r = await runAccountSideSearch(REQ, { accounts: [BACKUP, PRIMARY], streamImpl, now });
  assert.match(r.text, /Backup first\./);
  assert.deepEqual(seen.map((o) => o.apiKey), [KEY2]);
}
{
  // A cancelled search: the primary still rests (it really is at its limit), but the backup isn't spent on it.
  const ac = new AbortController(); ac.abort();
  const err = rateLimited();
  const { streamImpl, seen } = scripted({ [KEY]: err, [KEY2]: answer('never') });
  const { cooled, onCool } = cooler();
  await assert.rejects(runAccountSideSearch({ ...REQ, signal: ac.signal }, { accounts: [PRIMARY, BACKUP], onCool, streamImpl, now }), (e) => e === err);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].signal, ac.signal, 'the search\'s signal goes to the request');
  assert.deepEqual(cooled, [['primary', T0 + COOLDOWN.limit, 'limit']]);
}
{
  // An onCool that fails doesn't become the search's error: the backup still answers.
  const { streamImpl } = scripted({ [KEY]: rateLimited(), [KEY2]: answer('Still answered.') });
  const r = await runAccountSideSearch(REQ, { accounts: [PRIMARY, BACKUP], onCool: () => { throw new Error('store down'); }, streamImpl, now });
  assert.match(r.text, /Still answered\./);
}
{
  // An account's own address goes to the request.
  const { streamImpl, seen } = scripted({ [KEY]: answer('ok') });
  await runAccountSideSearch(REQ, { accounts: [{ ...PRIMARY, baseUrl: 'https://proxy.example' }], streamImpl, now });
  assert.equal(seen[0].baseUrl, 'https://proxy.example');
}
// No account: an error, and nothing is asked.
for (const accounts of [[], undefined, null, [{ slot: 'primary', key: '' }], [null]]) {
  const { streamImpl, seen } = scripted({});
  await assert.rejects(runAccountSideSearch(REQ, { accounts, streamImpl }), /^Error: No Anthropic account\.$/);
  assert.equal(seen.length, 0);
}

// ---------- no key in what is thrown ----------
{
  // Something at the account's address echoes the key back in its error: thrown without it.
  const err = refused(` (${KEY})`);
  const { streamImpl } = scripted({ [KEY]: err });
  const e = await runAccountSideSearch(REQ, { accounts: [PRIMARY, BACKUP], streamImpl, now }).then(() => null, (x) => x);
  assert.equal(e, err, 'the same error');
  assert.ok(!e.message.includes('FAKE') && !String(e.stack).includes('FAKE'), 'no key in its message or stack');
  assert.match(e.message, /invalid x-api-key \(\[key\]\)/);
  assert.equal(e.statusCode, 401, 'the rest of the error is left alone');
}
{
  // The last error after every account failed, holding the other account's key too.
  const { streamImpl } = scripted({ [KEY]: noCredit(), [KEY2]: noCredit(` ${KEY} ${KEY2}`) });
  const e = await runAccountSideSearch(REQ, { accounts: [PRIMARY, BACKUP], streamImpl, now }).then(() => null, (x) => x);
  assert.ok(e && !JSON.stringify({ m: e.message, s: e.stack }).includes('FAKE'));
}
{
  // A thrown string is cleaned the same way.
  const streamImpl = () => { throw `bad key ${KEY}`; };
  const e = await runAccountSideSearch(REQ, { accounts: [PRIMARY], streamImpl, now }).then(() => null, (x) => x);
  assert.equal(e, 'bad key [key]');
}

console.log('sidesearch tests passed');
