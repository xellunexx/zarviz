// Adversarial regression tests for Jarvis stuck-queue / muted-reply loop:
// - T1: Self-reviving turn voice (speaker.mjs `alive` + ensureVoice() across spoken barge-in & typed steer)
// - T2: Honest idle-linger state (ClaudeCodeAgent.lingering suppresses spoken SAID.steerNext during workflow wait,
//       speaks follow-up answers + workflow completion, preserves mid-step steer ack, exposes live messages for syncSession)
// - T3: typeToAsk() non-string ask() object normalization ({ text, trusted, outcome })
// - T4: sidekick.mjs source-wiring contract + preservation of steer-ack.test.mjs pins
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createSpeaker } from '../speaker.mjs';
import { SpeechText } from '../speech.mjs';
import { steerAck, SAID } from '../sidelane.mjs';
import { ClaudeCodeAgent } from '../claudecode.mjs';
import { agentEvents } from '../agentstream.mjs';

function makeFakeVoice(spokenLog) {
  return class FakeVoice {
    constructor({ onAudio, onEnd }) {
      this.onAudio = onAudio;
      this.onEnd = onEnd;
      this.state = 'open';
    }
    open() { return this; }
    say(t) {
      if (this.state !== 'open') return;
      spokenLog.push(t);
      this.onAudio?.(Buffer.from([1, 2, 3, 4]), 24000);
    }
    end() {
      if (this.state !== 'open') return;
      this.state = 'done';
      this.onEnd?.();
    }
    abort() { this.state = 'done'; }
  };
}

function makeSpeaker(spokenLog, { local = false } = {}) {
  const events = [];
  const Voice = makeFakeVoice(spokenLog);
  const speaker = createSpeaker({
    emit: (m) => events.push(m),
    log: () => {},
    FishVoiceImpl: Voice,
    LocalVoiceImpl: Voice,
    account: async () => ({ ok: true, credit: 10 }),
    localStatus: async () => ({ ok: true, engine: 'kokoro', voices: ['v1'] }),
    beatPhrases: [],
    bundled: () => null,
  });
  if (local) speaker.setProvider('voicestudio');
  else speaker.setKey('test-key');
  return { speaker, events };
}

function makeReplyEvents(sessionId, id, text) {
  const ev = (event) => ({ type: 'stream_event', parent_tool_use_id: null, event, session_id: sessionId });
  return [
    ev({ type: 'message_start', message: { id, usage: {} } }),
    ev({ type: 'content_block_delta', delta: { type: 'text_delta', text } }),
    { type: 'assistant', parent_tool_use_id: null, message: { id, model: 'claude-opus-5-5', content: [{ type: 'text', text }] } },
    ev({ type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: {} }),
    ev({ type: 'message_stop' }),
  ];
}

// ============================================================================
// T1: speaker.mjs `alive` getter (start & startLocal) + self-reviving voice
//     across spoken barge-in (speaker.stop) and typed steer (aside speaker.start)
// ============================================================================
{
  // 1a. Both cloud (`start`) and local (`startLocal`) handles expose `alive`.
  for (const local of [false, true]) {
    const log = [];
    const { speaker } = makeSpeaker(log, { local });
    const v1 = speaker.start();
    assert.ok(v1, `speaker.start() returns handle (local=${local})`);
    assert.equal(v1.alive, true, `fresh handle is alive (local=${local})`);

    speaker.stop();
    assert.equal(v1.alive, false, `speaker.stop() marks handle not alive (local=${local})`);

    const v2 = speaker.start();
    assert.equal(v2.alive, true, `second handle is alive (local=${local})`);
    const v3 = speaker.start();
    assert.equal(v2.alive, false, `starting new handle marks previous handle not alive (local=${local})`);
    assert.equal(v3.alive, true, `newest handle is alive (local=${local})`);
    v3.end();
    assert.equal(v3.alive, false, `ending handle marks it not alive (local=${local})`);
  }

  // 1b. Multi-turn job with spoken barge-in + typed steer: every reply is spoken.
  const spokenAudio = [];
  const { speaker } = makeSpeaker(spokenAudio);
  const SESSION = 't1-session';
  let releaseTool1, releaseTool2;
  const tool1Done = new Promise((r) => { releaseTool1 = r; });
  const tool2Done = new Promise((r) => { releaseTool2 = r; });

  const query = ({ prompt }) => {
    const inputs = prompt[Symbol.asyncIterator]();
    const gen = (async function* () {
      await inputs.next();
      yield { type: 'system', subtype: 'init', session_id: SESSION };
      yield* makeReplyEvents(SESSION, 'm1', 'Working on it.');
      yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'm1t', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'tc1', name: 'Read', input: {} }] } };
      await tool1Done;
      yield { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc1', content: 'ok' }] } };
      await inputs.next(); // consume steer #1a
      await inputs.next(); // consume steer #1b
      yield* makeReplyEvents(SESSION, 'm2', 'Step 2 answer.');
      yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'm2t', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'tc2', name: 'Read', input: {} }] } };
      await tool2Done;
      yield { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tc2', content: 'ok' }] } };
      await inputs.next(); // consume steer #2
      yield* makeReplyEvents(SESSION, 'm3', 'Final answer.');
      yield { type: 'result', subtype: 'success', is_error: false, result: 'Final answer.', session_id: SESSION };
    })();
    return Object.assign(gen, { interrupt: async () => {}, close: () => {} });
  };

  const agent = new ClaudeCodeAgent({ model: 'claude-opus-5-5', system: 'test', tools: [], executable: 'claude', cwd: process.cwd(), query });
  let voiceBusy = false;
  const controller = new AbortController();
  let voice = speaker.start();
  let turnVoice = voice;
  const ensureVoice = () => {
    if (controller.signal.aborted || voiceBusy) return null;
    if (voice?.alive) return voice;
    voice = speaker.start();
    turnVoice = voice;
    return voice;
  };
  const spoken = new SpeechText((t) => ensureVoice()?.say(t));
  const aside = (_heard, text, { silent = false } = {}) => {
    if (!silent && !voiceBusy) {
      const v = speaker.start();
      v.say(text);
      v.end();
      if (turnVoice && !turnVoice.alive) turnVoice = null;
    }
  };
  const steerSaid = steerAck((heard, text, { silent, key } = {}) => aside(heard, text, { silent: silent || agent?.lingering === true, key }));

  let turnEnds = 0;
  for await (const e of agentEvents(agent.prompt('Do the job.'))) {
    if (e.type === 'steering_message') steerSaid.taken();
    else if (e.type === 'text_delta') spoken.push(e.text);
    else if (e.type === 'turn_end') {
      spoken.flush();
      turnEnds++;
      if (turnEnds === 1) {
        // Spoken barge-in: talk key pressed -> voiceBusy=true, speaker.stop() kills voice
        voiceBusy = true;
        speaker.stop();
        assert.equal(voice.alive, false, 'barge-in aborts turnVoice');
        assert.equal(ensureVoice(), null, 'ensureVoice() does not open audio while mic is open (voiceBusy)');
        // User finishes speaking -> voiceBusy=false, steer pushed -> aside speaks SAID.steerNext once
        voiceBusy = false;
        assert.equal(agent.steer('Add detail 1'), true);
        steerSaid.pushed('Add detail 1');
        assert.equal(turnVoice, null, 'aside clears stale dead turnVoice');
        // Second mid-step steer while first is still waiting must be silent (SAID.steerMore)
        assert.equal(agent.steer('Second remark while waiting'), true);
        steerSaid.pushed('Second remark while waiting');
        releaseTool1();
      } else if (turnEnds === 2) {
        // Typed steer: aside() calls speaker.start() directly (no speaker.stop first)
        assert.equal(agent.steer('Add detail 2'), true);
        steerSaid.pushed('Add detail 2');
        releaseTool2();
      }
    }
  }
  spoken.flush();
  voice?.end();

  assert.ok(spokenAudio.some((s) => s.includes('Working on it.')), `T1: initial reply spoken; got ${JSON.stringify(spokenAudio)}`);
  assert.ok(spokenAudio.some((s) => s.includes('Step 2 answer.')), `T1: reply after spoken barge-in MUST be spoken; got ${JSON.stringify(spokenAudio)}`);
  assert.ok(spokenAudio.some((s) => s.includes('Final answer.')), `T1: reply after typed steer MUST be spoken; got ${JSON.stringify(spokenAudio)}`);
  assert.equal(spokenAudio.filter((s) => s === SAID.steerNext).length, 2, 'T1: genuine mid-step steers still speak SAID.steerNext once per wait');
  assert.equal(spokenAudio.filter((s) => s === SAID.steerMore).length, 0, 'T1: second steer while waiting is never spoken');
}

// ============================================================================
// T2: Idle background-workflow lingering (agent.lingering === true)
//     - suppresses spoken SAID.steerNext
//     - speaks follow-up answers AND workflow completion
//     - flips lingering false during follow-up turn, true again after result, false at end
//     - exposes intermediate messages via getMessages() for incremental syncSession()
// ============================================================================
{
  const spokenAudio = [];
  const { speaker } = makeSpeaker(spokenAudio);
  const SESSION = 't2-session';
  let releaseFollowUp, releaseWorkflow;
  const followUpReady = new Promise((r) => { releaseFollowUp = r; });
  const wfDone = new Promise((r) => { releaseWorkflow = r; });
  let lingeringDuringFollowUp = null;

  const query = ({ prompt }) => {
    const inputs = prompt[Symbol.asyncIterator]();
    const gen = (async function* () {
      await inputs.next(); // initial prompt
      yield { type: 'system', subtype: 'init', session_id: SESSION };
      yield { type: 'assistant', parent_tool_use_id: null, message: { id: 'm1', model: 'claude-opus-5-5', content: [{ type: 'tool_use', id: 'wf1', name: 'Workflow', input: {} }] } };
      yield { type: 'system', subtype: 'task_started', task_id: 'wws9ftgw2', task_type: 'local_workflow', tool_use_id: 'wf1', description: 'Render watcher', session_id: SESSION };
      yield { type: 'user', parent_tool_use_id: null, message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'wf1', content: 'Workflow launched.' }] } };
      yield* makeReplyEvents(SESSION, 'm2', 'Watching the render.');
      yield { type: 'result', subtype: 'success', is_error: false, result: 'Watching the render.', session_id: SESSION };

      const s1 = await inputs.next();
      if (!s1.done) {
        yield { type: 'system', subtype: 'init', session_id: SESSION };
        await followUpReady;
        yield* makeReplyEvents(SESSION, 'm3', 'Still rendering.');
        yield { type: 'result', subtype: 'success', is_error: false, result: 'Still rendering.', session_id: SESSION };
      }

      await wfDone;
      yield { type: 'system', subtype: 'task_notification', task_id: 'wws9ftgw2', status: 'completed', summary: 'QC passed', session_id: SESSION };
      yield { type: 'system', subtype: 'init', session_id: SESSION };
      yield* makeReplyEvents(SESSION, 'm4', 'Video ready.');
      yield { type: 'result', subtype: 'success', is_error: false, result: 'Video ready.', session_id: SESSION };
    })();
    return Object.assign(gen, { interrupt: async () => {}, close: () => {} });
  };

  const agent = new ClaudeCodeAgent({ model: 'claude-opus-5-5', system: 'test', tools: [], executable: 'claude', cwd: process.cwd(), query });
  let voice = speaker.start();
  const ensureVoice = () => (voice?.alive ? voice : (voice = speaker.start()));
  const spoken = new SpeechText((t) => ensureVoice()?.say(t));
  const asideLog = [];
  const aside = (heard, text, { silent = false, key = '' } = {}) => {
    asideLog.push({ heard, text, silent, key });
    if (!silent) {
      const v = speaker.start();
      v.say(text);
      v.end();
    }
  };
  const steerSaid = steerAck((heard, text, { silent, key } = {}) => aside(heard, text, { silent: silent || agent?.lingering === true, key }));

  const waitTick = () => new Promise((r) => setTimeout(r, 20));
  let turnEnds = 0;

  for await (const e of agentEvents(agent.prompt('Watch the render.'))) {
    if (e.type === 'steering_message') {
      steerSaid.taken();
      lingeringDuringFollowUp = agent.lingering;
      releaseFollowUp();
    } else if (e.type === 'text_delta') {
      spoken.push(e.text);
    } else if (e.type === 'turn_end') {
      spoken.flush();
      turnEnds++;
      if (turnEnds === 1) {
        await waitTick();
        assert.equal(agent.running, true, 'T2: agent stays running while background workflow is open');
        assert.equal(agent.lingering, true, 'T2: agent.lingering MUST be true after result with open background workflow');
        assert.ok(agent.getMessages().some((m) => m.role === 'assistant'), 'T2: getMessages() exposes intermediate turns for incremental syncSession()');
        // Spoken follow-up while lingering
        speaker.stop();
        assert.equal(agent.steer('Yo, where is my video?'), true);
        steerSaid.pushed('Yo, where is my video?');
      } else if (turnEnds === 2) {
        await waitTick();
        assert.equal(agent.lingering, true, 'T2: agent.lingering returns to true after follow-up result while workflow is still open');
        releaseWorkflow();
      }
    }
  }
  spoken.flush();
  voice?.end();

  assert.equal(lingeringDuringFollowUp, false, 'T2: agent.lingering flips to false while follow-up turn is actively running');
  assert.equal(agent.lingering, false, 'T2: agent.lingering is false after run ends');
  assert.equal(agent.running, false, 'T2: agent.running is false after run ends');
  assert.equal(spokenAudio.filter((s) => s === SAID.steerNext).length, 0, `T2: ZERO spoken SAID.steerNext during idle linger; got ${JSON.stringify(spokenAudio)}`);
  assert.ok(asideLog.some((a) => a.text === SAID.steerNext && a.silent === true), 'T2: steer ack is still tracked silently for pin update');
  assert.ok(spokenAudio.some((s) => s.includes('Watching the render.')), 'T2: initial reply spoken');
  assert.ok(spokenAudio.some((s) => s.includes('Still rendering.')), 'T2: follow-up reply spoken');
  assert.ok(spokenAudio.some((s) => s.includes('Video ready.')), 'T2: workflow completion reply spoken');
}

// ============================================================================
// T3 & T4: sidekick.mjs source-wiring checks (ensureVoice, typeToAsk non-string
//          normalization, steerSaid lingering silence, incremental syncSession,
//          and verbatim preservation of steer-ack.test.mjs pins)
// ============================================================================
{
  const sidekickSrc = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8').replace(/\r\n/g, '\n');

  // T3: typeToAsk safely normalizes non-string ask() object returns ({ text, trusted, outcome })
  const typeToAskMatch = sidekickSrc.match(/async function typeToAsk\([\s\S]*?\n\}/);
  assert.ok(typeToAskMatch, 'T3: typeToAsk function exists in sidekick.mjs');
  const typeToAskSrc = typeToAskMatch[0];
  assert.match(typeToAskSrc, /typeof \w+ === 'string' \? \w+ : \(typeof \w+\?\.text === 'string' \? \w+\.text : ''\)/, 'T3: typeToAsk normalizes object ask() results before calling .trim()');
  // Execute the exact normalization expression against cancelled/ok/null/string payloads
  const normalizeAsk = (ans) => (typeof ans === 'string' ? ans : (typeof ans?.text === 'string' ? ans.text : ''));
  assert.equal(normalizeAsk({ text: null, trusted: false, outcome: 'cancelled' }).trim(), '');
  assert.equal(normalizeAsk({ text: '  hello  ', trusted: true, outcome: 'ok' }).trim(), 'hello');
  assert.equal(normalizeAsk(null).trim(), '');
  assert.equal(normalizeAsk('direct').trim(), 'direct');

  // T4: Slice 1 & Slice 2 wiring in sidekick.mjs
  assert.match(sidekickSrc, /const ensureVoice = \(\) => \{\n\s+if \(!VOICE_ON\(\) \|\| controller\.signal\.aborted \|\| voiceBusy\) return null;\n\s+if \(voice\?\.alive\) return voice;/, 'T4: ensureVoice guards VOICE_ON, abort, voiceBusy, and voice?.alive');
  assert.match(sidekickSrc, /const spoken = VOICE_ON\(\) \? new SpeechText\(\(t\) => ensureVoice\(\)\?\.say\(t\), speech\.localOpts\?\.\(\)\) : null;/, 'T4: SpeechText routes sentences through ensureVoice()');
  assert.match(sidekickSrc, /if \(turnVoice && !turnVoice\.alive\) turnVoice = null;/, 'T4: aside() clears stale dead turnVoice');
  assert.match(sidekickSrc, /const steerSaid = steerAck\(\(heard, text, \{ silent, key \} = \{\}\) => aside\(heard, text, \{ silent: silent \|\| agent\?\.lingering === true, key \}\)\);/, 'T4: steerSaid suppresses spoken ack when agent?.lingering === true');
  assert.match(sidekickSrc, /if \(agent\?\.lingering \|\| use\.calls > 1\) syncSession\(\);/, 'T4: turn_end flushes incremental syncSession() on lingering / multi-turn jobs');

  // Preserve steer-ack.test.mjs:76 and :82 verbatim (Rule I3)
  assert.match(sidekickSrc, /if \(ok\) \{ jobSteers\.push\(\{ text: String\(text\), byVoice: !!byVoice \}\); steerSaid\.pushed\(text\); \}/, 'T4: steer-ack.test.mjs:76 pin preserved verbatim');
  assert.match(sidekickSrc, /const clean = text\.trim\(\);\n\s+if \(stopSaid\(clean, false\)\) return;/, 'T4: steer-ack.test.mjs:82 pin preserved verbatim');
}

console.log('voice-revive-stuck-queue tests: passed');
