// The chat's flow around a running job (review round 2, 7 Dec 2026): when the "nobody chose" half minute starts, and
// the sidekick wiring that keeps Stop meaning stop. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { oneYesNoAtATime } from '../tools.mjs';

const tick = () => new Promise((r) => setTimeout(r, 0));

// onShown runs only when the question is really put on screen: not while it waits behind another yes/no, never for one
// cancelled while waiting, and it never reaches the screen itself.
{
  const shown = [], given = [];
  let answerFirst;
  const ask = oneYesNoAtATime((opts) => { given.push(opts); shown.push(opts.placeholder); return opts.placeholder === 'first' ? new Promise((r) => { answerFirst = r; }) : Promise.resolve('queue'); });
  const first = ask({ placeholder: 'first', choices: ['Allow'] });
  const marks = [];
  const second = ask({ placeholder: 'second', choices: ['Queue it'], onShown: () => marks.push('second') });
  const stop = new AbortController();
  const third = ask({ placeholder: 'third', choices: ['Queue it'], onShown: () => marks.push('third') }, stop.signal);
  stop.abort();
  await tick();
  assert.deepEqual(marks, [], 'waiting behind the first: not shown, no timer');
  assert.equal(await third, null);
  answerFirst('yes');
  assert.equal(await first, 'yes');
  assert.equal(await second, 'queue');
  assert.deepEqual(marks, ['second'], 'shown when its turn came; the cancelled one never');
  assert.ok(given.every((o) => !('onShown' in o)), 'the hook is not sent to the screen');
  const typed = [];
  await oneYesNoAtATime(async (o) => { typed.push(o); return 'k'; })({ placeholder: 'key', onShown: () => typed.push('shown') });
  assert.deepEqual(typed, ['shown', { placeholder: 'key' }], 'a typed question shows at once');
}

// The sidekick wiring (sidekick.mjs is one big module with the app around it, so its source is checked).
{
  const src = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
  const at = (re, what) => { const m = src.match(re); assert.ok(m, what); return m.index; };
  // A steer on the API route never cuts a running tool: every tool of the chat's gg-agent is non-interruptible.
  at(/agent = new Agent\(\{\n\s+\.\.\.common,\n(?:\s*\/\/.*\n)*\s+tools: common\.tools\.map\(\(t\) => \(\{ \.\.\.t, interruptible: false \}\)\)/, 'API-route tools are non-interruptible');
  // Steers the engine still held are let go when the operator stopped the job, and stoppedBy is read before it is reset.
  const gate = at(/if \(held && !stoppedBy\) lateSteers = jobSteers\.slice\(-held\);/, 'held steers gated on stoppedBy');
  const reset = at(/stoppedBy = null; currentJob = null; turnUltra = false;/, 'reset found');
  assert.ok(gate < reset, 'stoppedBy is read before the finally resets it');
  // A request of theirs counts as waiting from the moment it is queued, and is checked again just before it starts.
  at(/if \(theirs\) waiting\.set\(id,/, 'counted as waiting from enqueue');
  at(/const notReady = await readyAgent\(\);\n\s+if \(startNow && !startNow\(\)\) return;/, 'start gate after the agent is ready');
  // A plan-out retry keeps what they added meanwhile.
  at(/planOutSteers = jobSteers\.slice\(\);\n\s+agent = null;/, 'plan-out keeps the steers');
  at(/for \(const s of planOutSteers\.splice\(0\)\) enqueue\(/, 'and runs them after the retry');
  // The "nobody chose" timer starts when the question is shown.
  at(/onShown: \(\) => \{ timer = setTimeout\(\(\) => ctl\.abort\(\), 30_000\); \}/, 'interrupt timer on shown');
  // Side-lane remarks belong to the job they were heard during; a note goes only into a job of theirs.
  at(/owner: \(\) => currentJob,/, 'side lane owner wired');
  at(/note: \(t, heard, byVoice\) => !!currentJob && steerJob\(/, 'note only into a job of theirs');
  // The spare is warmed with the ultracode setting the next request will use.
  at(/agent\.setUltracode\(ultracodeFor\(''\)\);\n\s+agent\?\.warm\?\.\(\);/, 'warm-up sets ultracode first');
}
console.log('flow steer tests: passed');
