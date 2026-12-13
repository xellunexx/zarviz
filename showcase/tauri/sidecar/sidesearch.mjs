// web_search's Anthropic side search on Jarvis's Anthropic accounts. The side search is one small request with
// Anthropic's server web search, so a search's result pages (11-20k tokens each) never enter the main model's context.
// GG Coder's runSideWebSearch does it on one bare key through gg-ai's default transport, which has two gaps here: an
// organization key (one not scoped to a workspace) must name its workspace in the anthropic-workspace-id header on every
// request or the API answers 400, and an account out of credit or at its rate limit can't hand the search to the
// backup. This is the same request, read the same way, run on each account in turn with that account's own transport
// (anthropicorg.mjs's accountTransport adds the header for an organization key); a credit or limit failure moves the
// search to the next account and tells the caller, so it can rest that account (limits.mjs's accountSwitch). Any other
// failure (a refused key, an unknown workspace, the network) is the same on the other account and is thrown as it is.
// Nothing here logs or returns a key.
import { stream } from '@kenkaiiii/gg-ai';
import { SIDE_SEARCH_MODEL } from '@kenkaiiii/ggcoder/web';
import { accountTransport } from './anthropicorg.mjs';
import { accountSwitch } from './limits.mjs';

// ---------- GG Coder's result reading ----------
// Copied from GG Coder (@kenkaiiii/ggcoder 5.108.0, dist/tools/side-web-search.js: SUMMARY_MAX_CHARS, hitsOf and
// formatSideSearch), which is AGPL-3.0-only like this sidecar. The package doesn't export them, and the results must
// read exactly as GG Coder's own side search words them, so web_search says the same thing on either path.
const SUMMARY_MAX_CHARS = 2_000;
function hitsOf(data) {
  const block = data;
  if (block?.type !== 'web_search_tool_result') return [];
  const content = block.content;
  if (!Array.isArray(content)) {
    const code = content?.error_code;
    throw new Error(`web search failed: ${typeof code === 'string' ? code : 'unknown error'}`);
  }
  const hits = [];
  for (const item of content) {
    const r = item;
    if (r.type !== 'web_search_result' || typeof r.url !== 'string') continue;
    hits.push({
      title: typeof r.title === 'string' ? r.title : r.url,
      url: r.url,
      ...(typeof r.page_age === 'string' ? { pageAge: r.page_age } : {}),
    });
  }
  return hits;
}
function formatSideSearch(query, hits, summary, maxResults) {
  const shown = hits.slice(0, maxResults);
  let out = `Web search results for: "${query}"\n\n`;
  shown.forEach((hit, i) => {
    out += `${i + 1}. [${hit.title}](${hit.url})${hit.pageAge ? ` · ${hit.pageAge}` : ''}\n`;
  });
  const trimmed = summary.trim();
  if (trimmed) {
    const capped = trimmed.length > SUMMARY_MAX_CHARS ? `${trimmed.slice(0, SUMMARY_MAX_CHARS)}…` : trimmed;
    out += `\nSummary of the results:\n${capped}\n`;
  }
  out += `\n(${shown.length} results via Anthropic web search; open a page with web_fetch for details)`;
  return out;
}

// ---------- one search on one account ----------
// GG Coder's runSideWebSearch request, field for field (the same server tool, prompt, model, token cap and signal), and
// its reading of the answer, with the account's key, address and transport.
async function searchOn(account, request, streamImpl) {
  const searchTool = {
    type: 'web_search_20250305',
    name: 'web_search',
    max_uses: 1,
    ...(request.includeDomains?.length > 0 ? { allowed_domains: request.includeDomains } : {}),
    ...(request.excludeDomains?.length > 0 ? { blocked_domains: request.excludeDomains } : {}),
  };
  const recency = request.timeRange ? ` Prefer results from the past ${request.timeRange}.` : '';
  const result = streamImpl({
    provider: 'anthropic',
    model: SIDE_SEARCH_MODEL,
    messages: [
      {
        role: 'user',
        content: `Search the web once for: ${request.query}${recency}\n\n` +
          'Then state, in at most 150 words, the facts from the results that answer the query, ' +
          'naming the result title each fact comes from. No preamble.',
      },
    ],
    serverTools: [searchTool],
    maxTokens: 1_024,
    apiKey: account.key,
    ...(account.baseUrl ? { baseUrl: account.baseUrl } : {}),
    ...accountTransport(account),
    signal: request.signal,
  });
  const response = await result.response;
  const content = response.message.content;
  const parts = typeof content === 'string' ? [{ type: 'text', text: content }] : content;
  const hits = [];
  let summary = '';
  for (const part of parts) {
    if (part.type === 'server_tool_result') hits.push(...hitsOf(part.data));
    else if (part.type === 'text') summary += part.text;
  }
  return {
    text: formatSideSearch(request.query, hits, summary, request.maxResults),
    usage: response.usage,
    model: SIDE_SEARCH_MODEL,
  };
}

// An error that leaves here never carries a key, even when something at the account's address (a proxy) echoes it
// back: the message and stack are what reach the model, the logs and the user.
function hideKeys(err, accounts) {
  const scrub = (s) => accounts.reduce((t, a) => (a.key && t.includes(a.key) ? t.split(a.key).join('[key]') : t), s);
  if (typeof err === 'string') return scrub(err);
  if (!err || typeof err !== 'object') return err;
  for (const field of ['message', 'stack']) {
    if (typeof err[field] !== 'string') continue;
    const clean = scrub(err[field]);
    if (clean !== err[field]) try { err[field] = clean; } catch {}
  }
  return err;
}

/**
 * Anthropic's server web search on Jarvis's accounts, in order: GG Coder's runSideWebSearch run on each account until
 * one answers. Returns what runSideWebSearch returns ({ text, usage, model }).
 * accounts: the usable accounts, in the order to try them, each { slot, key, workspaceId?, baseUrl? }. When one fails
 * out of credit or at its rate limit, onCool(slot, until, kind) is told (until: epoch ms) and the next one is tried;
 * when every one fails that way, the last error is thrown. Any other error is thrown at once, and so is any error once
 * the search was cancelled (the next account isn't spent on a search nobody is waiting for). No account: an error.
 * streamImpl and now stand in for gg-ai's stream() and the clock in tests.
 */
export async function runAccountSideSearch(request, { accounts, onCool = () => {}, streamImpl = stream, now = Date.now } = {}) {
  const usable = (Array.isArray(accounts) ? accounts : []).filter((a) => a?.key);
  if (!usable.length) throw new Error('No Anthropic account.');
  let last = null;
  for (const account of usable) {
    try {
      return await searchOn(account, request, streamImpl);
    } catch (err) {
      const sw = accountSwitch({ source: account.slot, err, now: now() });
      // The account is out of credit or at its limit whether or not the search goes on: the caller rests it either way,
      // and a failure there mustn't turn into the search's error.
      if (sw) try { onCool(account.slot, sw.until, sw.kind); } catch {}
      if (!sw || request?.signal?.aborted) throw hideKeys(err, usable);
      last = err;
    }
  }
  throw hideKeys(last, usable);
}
