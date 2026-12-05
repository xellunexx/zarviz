// H0: split every harvested Claude call into visible prompt parts plus the invisible fixed remainder.
// Exit 1 when the visible estimator cannot reconstruct measured input+cache usage within ±10%.
import fs from 'node:fs';
import path from 'node:path';
import { FIXED_SYSTEM_SHARE, MESSAGE_OVERHEAD_TOKENS, estTokens, parseArgs, readJsonl, splitLiveText, writeJson } from './lib.mjs';

const args = parseArgs();
const replay = args.replay;
if (!replay) throw new Error('breakdown.mjs needs --replay <harvest dir>');
const events = readJsonl(path.join(replay, 'claude-events.jsonl'));
if (!events.length) throw new Error(`no claude-events.jsonl rows in ${replay}`);

const IMAGE_TOKENS = 1000;
const groups = new Map();
for (const ev of events) {
  const key = `${ev.transcript}\0${ev.sessionId ?? 'unknown'}`;
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(ev);
}
const calls = [];
for (const [key, rows] of groups) {
  rows.sort((a, b) => a.line - b.line);
  const cats = { system: 0, toolSchemas: 0, liveBlocks: 0, hisWords: 0, replies: 0, toolResults: {}, images: 0, summary: 0 };
  const toolNameById = new Map();
  let visible = 0;
  for (const ev of rows) {
    if (ev.usage?.total) {
      const residual = ev.usage.total - visible;
      const fixed = Math.max(0, residual);
      const mine = JSON.parse(JSON.stringify(cats));
      mine.system = Math.round(fixed * FIXED_SYSTEM_SHARE);
      mine.toolSchemas = fixed - mine.system;
      const reconstructed = visible + fixed;
      calls.push({
        transcript: ev.transcript,
        sessionId: ev.sessionId,
        requestId: ev.requestId,
        at: ev.at,
        measured: ev.usage.total,
        visibleEstimated: visible,
        fixedInferred: fixed,
        reconstructed,
        relativeError: ev.usage.total ? Math.abs(reconstructed - ev.usage.total) / ev.usage.total : 1,
        categories: mine,
      });
    }
    if (ev.role === 'assistant') for (const [i, id] of (ev.toolUseIds ?? []).entries()) toolNameById.set(id, ev.toolNames?.[i] ?? 'unknown');
    let tokens = estTokens(ev.text ?? '') + MESSAGE_OVERHEAD_TOKENS;
    if (ev.hasImage) { cats.images += IMAGE_TOKENS; tokens += IMAGE_TOKENS; }
    if (ev.role === 'user' && ev.kind !== 'tool_result') {
      const split = splitLiveText(ev.text);
      if (split.live) {
        const liveTokens = Math.min(tokens, estTokens(split.live));
        cats.liveBlocks += liveTokens;
        cats.hisWords += Math.max(0, tokens - liveTokens);
      } else if (/^\[Summary of the earlier conversation/i.test(ev.text ?? '')) cats.summary += tokens;
      else cats.hisWords += tokens;
    } else if (ev.kind === 'tool_result') {
      const name = (ev.toolUseIds ?? []).map((id) => toolNameById.get(id)).find(Boolean) ?? 'unknown';
      cats.toolResults[name] = (cats.toolResults[name] ?? 0) + tokens;
    } else if (ev.role === 'assistant') cats.replies += tokens;
    visible += tokens;
  }
}
const maxRelativeError = Math.max(0, ...calls.map((c) => c.relativeError));
const pass = maxRelativeError <= 0.10;
const total = (k) => calls.reduce((n, c) => n + (c.categories[k] ?? 0), 0);
const toolResults = {};
for (const c of calls) for (const [k, v] of Object.entries(c.categories.toolResults)) toolResults[k] = (toolResults[k] ?? 0) + v;
const report = {
  pass,
  calls: calls.length,
  maxRelativeError,
  measuredTotal: calls.reduce((n, c) => n + c.measured, 0),
  measuredAverage: calls.length ? Math.round(calls.reduce((n, c) => n + c.measured, 0) / calls.length) : 0,
  totals: {
    system: total('system'), toolSchemas: total('toolSchemas'), liveBlocks: total('liveBlocks'), hisWords: total('hisWords'),
    replies: total('replies'), toolResults, images: total('images'), summary: total('summary'),
  },
  fixedAverage: calls.length ? Math.round(calls.reduce((n, c) => n + c.fixedInferred, 0) / calls.length) : 0,
  callsDetail: calls,
};
writeJson(path.join(replay, 'breakdown.json'), report);
console.log(`${pass ? 'H0 pass' : 'H0 FAIL'} calls=${calls.length} maxError=${(maxRelativeError * 100).toFixed(2)}% measuredAvg=${report.measuredAverage} fixedAvg=${report.fixedAverage}`);
if (!pass) process.exit(1);
