// Signed thinking (Claude Opus 5.5 and the other models with preserved thinking): each thinking block is bound to
// everything sent before it, and a request that sends one with a changed prefix is refused ("The block is bound to a
// different conversation"). Only the running request's blocks are sent again (gg-ai leaves out older ones), so nothing
// before them may change while it runs. Regression: on 29 Nov the chat gave up mid-task on screen-heavy turns, 4 times.
// fitContext kept only the newest three screenshots, so each new one turned an older image into a text note under a
// block already signed; gg-agent's one repair (strip all thinking, retry) hid the first break, the next one ended the
// turn. Runs against a throwaway HOME. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-thinkingbind-test-'));
process.env.HOME = TMP; process.env.USERPROFILE = TMP; delete process.env.JARVIS_DATA_DIR;
process.on('exit', () => fs.rmSync(TMP, { recursive: true, force: true }));
const S = await import('../store.mjs');
const { trimRun } = await import('../agentrun.mjs');

const shotResult = (id) => ({ role: 'tool', content: [{ type: 'tool_result', toolCallId: id, content: [{ type: 'image', mediaType: 'image/jpeg', data: id }] }] });
const shot = (id) => [{ role: 'assistant', content: [{ type: 'tool_call', id, name: 'take_screenshot', args: {} }] }, shotResult(id)];
/** A request's tool loop: n model calls, each answered with a signed thinking block and a screenshot. */
function loop(history, n, fit) {
  let msgs = [...history];
  const sent = [];
  for (let k = 0; k < n; k++) {
    sent.push(fit(msgs));
    const id = `t${k}`;
    msgs = [...msgs, { role: 'assistant', content: [{ type: 'thinking', text: '', signature: `sig${k}` }, { type: 'tool_call', id, name: 'take_screenshot', args: {} }] }, shotResult(id)];
  }
  return sent;
}
/** Every block sent again with a prefix other than the one it was made with (the API's check, for the running request). */
function breaks(sent) {
  const made = new Map(), bad = [];
  sent.forEach((out, k) => {
    const start = out.reduce((last, m, i) => (m.role === 'user' ? i : last), -1);
    out.forEach((m, j) => {
      if (j <= start || m.role !== 'assistant' || !Array.isArray(m.content)) return;
      for (const p of m.content) if (p.type === 'thinking' && made.has(p.signature) && made.get(p.signature) !== JSON.stringify(out.slice(0, j))) bad.push(`call ${k}: ${p.signature} (messages.${j})`);
    });
    made.set(`sig${k}`, JSON.stringify(out));
  });
  return bad;
}
const thinkingIn = (out) => out.flatMap((m) => (m.role === 'assistant' && Array.isArray(m.content) ? m.content.filter((p) => p.type === 'thinking') : [])).length;

// The chat on a screen-heavy request: screenshots from an earlier request, then eight more in this one.
{
  const history = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'q1' }, ...shot('p1'), ...shot('p2'), { role: 'assistant', content: 'a1' }, { role: 'user', content: 'what went wrong? give me the prompt' }];
  const sent = loop(history, 8, (m) => S.fitContext(m, { budgetTokens: 1e6 }));
  assert.deepEqual(breaks(sent), [], 'nothing before a signed block changes while the request runs');
  assert.equal(thinkingIn(sent.at(-1)), 7, 'and every block is still sent: none had to be left out');
  const datas = (JSON.stringify(sent.at(-1)).match(/"data":"(\w+)"/g) ?? []).map((d) => d.slice(8, -1));
  assert.deepEqual(datas, ['p1', 'p2', 't0', 't1', 't2', 't3', 't4', 't5', 't6'], "this request's screenshots all stay; the earlier ones were capped when it started");
  // The next request starts: older screenshots collapse then, once, and stay that way for all of its calls.
  const next = [...history, ...sent.at(-1).slice(history.length), { role: 'assistant', content: 'done' }, { role: 'user', content: 'and now?' }];
  const sent2 = loop(next, 4, (m) => S.fitContext(m, { budgetTokens: 1e6 }));
  assert.deepEqual(breaks(sent2), [], 'the next request is append-only too');
  const kept = (JSON.stringify(sent2[0]).match(/"data":"(\w+)"/g) ?? []).map((d) => d.slice(8, -1));
  assert.deepEqual(kept, ['t4', 't5', 't6'], 'at its start, the newest three earlier screenshots keep their images');
}

// Over budget in the middle of a request: older exchanges are cut, which changes what came before this request's
// blocks, so it goes on without them rather than be refused.
{
  const big = 'x'.repeat(20_000);
  const history = [{ role: 'system', content: 'sys' }, { role: 'user', content: 'q1' }, { role: 'assistant', content: big }, { role: 'user', content: 'q2' }, { role: 'assistant', content: big }, { role: 'user', content: 'q3' }];
  const sent = loop(history, 9, (m) => S.fitContext(m, { budgetTokens: 60_000 / 3.6 }));
  assert.ok(sent.some((out) => !out.some((m) => m.content === 'q1')), 'the test reaches a cut');
  assert.deepEqual(breaks(sent), []);
  assert.equal(thinkingIn(sent[0]), 0);
  assert.ok(thinkingIn(sent[3]) > 0, 'while it fits, thinking is sent as usual');
}

// A background agent's run (one long request): once it outgrows its budget, old results shrink each call, so the
// run goes on without its earlier thinking rather than be refused.
{
  const sent = loop([{ role: 'user', content: 'brief' }], 20, (m) => trimRun(m, 50_000));
  assert.ok(sent.some((out) => JSON.stringify(out).includes('trimmed to save space') || !JSON.stringify(out).includes('"data":"t0"')), 'the test reaches a trim');
  assert.deepEqual(breaks(sent), [], 'no block is sent with a changed prefix');
  assert.ok(thinkingIn(sent[4]) > 0, 'while it fits, thinking is sent as usual');
}

// Leaving thinking out keeps the rest of the message, and other messages are passed through as they are.
{
  const m = { role: 'assistant', content: [{ type: 'thinking', text: 'hm', signature: 's' }, { type: 'raw', data: { type: 'redacted_thinking', data: 'x' } }, { type: 'text', text: 'ok' }] };
  assert.deepEqual(S.withoutThinking(m).content, [{ type: 'text', text: 'ok' }]);
  const plain = { role: 'assistant', content: 'ok' };
  assert.equal(S.withoutThinking(plain), plain);
}

await S.flushWrites();
console.log('thinking binding ok');
process.exit(0);
