// A stand-in model for test/agentlimits.test.mjs (loaded by agentrun.mjs through JARVIS_FAKE_AGENT): an agent that
// keeps working until something stops it, so the turn and time budgets can be run without a real model. What it does
// is set by MODE=<name> in its brief:
//   obey     hands in (finish, listing what it wrote) when told it is out of turns or out of time
//   ignore   never calls finish, whatever it is told
//   refused  hands in with an outcome that is too long, then corrects it when told finish was refused
//   heed     hands in as soon as it is warned that the budget is nearly used
//   pause    works until work/stop appears in its folder, then stops without finish; hands in when the next message
//            tells it to
//   wrap     works until work/stop appears in its folder, then calls finish by itself
//   quit     stops without finish as soon as it is told it is out of time, and calls nothing after that
// Every prompt, steer and tool result is logged to FAKE_LOG. Like gg-agent's Agent it reads this.options when a
// prompt starts (agentrun.mjs lowers maxTurns there for the hand-in turn) and ends a prompt with max_turns once
// that many turns are used.
import fs from 'node:fs';
import path from 'node:path';

const log = (o) => fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(o) + '\n');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STEP_MS = Number(process.env.FAKE_STEP_MS ?? 20);
const LONG = 'This outcome goes on for far too long to be allowed, because it is well over ninety characters in all.';

export default class FakeLimitsAgent {
  constructor(o) { this.options = o; this.running = false; this.mode = null; this.parts = 0; this.steers = []; }
  steer(msg) { const text = String(msg?.content ?? ''); this.steers.push(text); log({ steer: text }); }
  prompt(content) {
    const me = this, o = this.options;
    const text = typeof content === 'string' ? content : content[0].text;
    me.mode ??= /MODE=([\w-]+)/.exec(text)?.[1] ?? 'obey';
    log({ prompt: text, maxTurns: o.maxTurns ?? null, system: o.system });
    const call = async function* (name, args) {
      const id = `t${Math.random().toString(36).slice(2, 8)}`;
      yield { type: 'tool_call_start', toolCallId: id, name, args };
      let isError = false, result;
      try { result = await o.tools.find((t) => t.name === name).execute(args, { signal: o.signal }); } catch (e) { isError = true; result = e.message; }
      log({ name, isError, result });
      yield { type: 'tool_call_end', toolCallId: id, isError, result };
    };
    const dir = /Your folder is (.+?)[.] What you make/.exec(o.system ?? '')?.[1] ?? '';
    const stopNow = () => !!dir && fs.existsSync(path.join(dir, 'work', 'stop'));
    // finish takes at most 20 files: the first 20 parts stand for the lot.
    const files = () => Array.from({ length: Math.min(me.parts, 20) }, (_, i) => ({ path: `files/part-${i + 1}.md`, what: `part ${i + 1}` }));
    const handIn = (outcome = `Handed in ${me.parts} part${me.parts === 1 ? '' : 's'}; the rest is not done.`) => call('finish', { outcome, files: files() });
    async function* run() {
      me.running = true;
      const max = o.maxTurns ?? Infinity;
      let n = 0, done = false;
      // One turn: the model's reply ends (turn_end), then its tool calls run, as in gg-agent's loop.
      const turn = async function* (calls) {
        n++;
        yield { type: 'turn_end', usage: { inputTokens: 100, outputTokens: 10 } };
        for (const c of calls) yield* c;
      };
      const told = (re) => me.steers.some((s) => re.test(s));
      try {
        if (/^[(]Out of turns/.test(text)) {
          if (me.mode === 'ignore') yield* turn([call('write_file', { path: `files/part-${++me.parts}.md`, content: 'more' })]);
          else if (me.mode === 'refused') yield* turn([handIn(LONG)]);
          else yield* turn([handIn()]);
        } else if (/finish was refused/.test(text)) {
          yield* turn([handIn()]);
        } else if (/(^|\n)[(](Out of time|Budget:)/.test(text)) {
          if (me.mode === 'ignore') yield* turn([]); else yield* turn([handIn()]);
        } else if (/You stopped without calling finish/.test(text)) {
          yield* turn([]); // says something, calls nothing
        } else {
          for (let i = 0; i < 5000 && !done; i++) {
            if (n >= max) break;
            if (me.mode === 'quit' && told(/^[(]Out of time/)) { done = true; break; }
            if (me.mode !== 'ignore' && told(/^[(]Out of time/)) { yield* turn([handIn()]); done = true; break; }
            if (me.mode === 'heed' && told(/^[(]Budget:/)) { yield* turn([handIn()]); done = true; break; }
            if (me.mode === 'pause' && stopNow()) { done = true; break; }
            if (me.mode === 'wrap' && stopNow()) { yield* turn([handIn(`Made ${me.parts} parts.`)]); done = true; break; }
            const k = ++me.parts;
            yield* turn([call('plan', { now: `Writing part ${k}` }), call('write_file', { path: `files/part-${k}.md`, content: `part ${k}` })]);
            await sleep(STEP_MS);
          }
        }
        if (n >= max && !done) yield { type: 'max_turns', totalTurns: n, maxTurns: max };
      } finally { me.running = false; }
      return { message: { role: 'assistant', content: [] }, totalTurns: n, totalUsage: {} };
    }
    const g = run();
    return { [Symbol.asyncIterator]: () => g, then: (a, b) => Promise.resolve({}).then(a, b) };
  }
}
