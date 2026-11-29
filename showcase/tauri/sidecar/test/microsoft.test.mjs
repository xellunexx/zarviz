// Spoken replies through Microsoft's Azure AI Speech (microsoft.mjs), against a fake fetch: the request (endpoint,
// headers, SSML), styles only where the voice has them, audio handed on in the order said, half samples carried,
// errors in words, stopping, the key-and-region credential, and the voice list. Run: npm test
import assert from 'node:assert/strict';
import { MS_DEFAULT_VOICE, MS_FORMAT, MS_RATE, MS_VOICES, MicrosoftVoice, makeCred, microsoftAccount, microsoftVoices, parseCred, plain, ssml, styleFor, voiceStyles } from '../microsoft.mjs';

const tick = (ms = 5) => new Promise((r) => setTimeout(r, ms));
// A streamed response body the test feeds by hand.
class Body {
  constructor() { this.parts = []; this.over = false; this.wake = null; }
  push(bytes) { this.parts.push(Buffer.from(bytes)); this.wake?.(); }
  close() { this.over = true; this.wake?.(); }
  async *[Symbol.asyncIterator]() {
    for (;;) {
      while (this.parts.length) yield this.parts.shift();
      if (this.over) return;
      await new Promise((r) => { this.wake = r; });
    }
  }
}
const CRED = makeCred('a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4', 'westeurope');
const run = (opts = {}, answer = null) => {
  const got = { audio: [], ended: 0, errors: [] }, calls = [];
  const fetchImpl = async (url, init) => {
    const call = { url, init, body: new Body() };
    calls.push(call);
    return answer?.(call) ?? { ok: true, status: 200, body: call.body };
  };
  const v = new MicrosoftVoice({ key: CRED, fetchImpl, onAudio: (p) => got.audio.push([...p]), onEnd: () => got.ended++, onError: (e) => got.errors.push(e), ...opts });
  return { v, got, calls };
};

// The credential: key and region typed in, kept as one JSON string; anything that doesn't look right is refused.
assert.deepEqual(parseCred(CRED), { key: 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4', region: 'westeurope' });
assert.equal(parseCred(makeCred('a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4', ' West Europe ')).region, 'westeurope', 'the region is trimmed and lowercased');
assert.equal(makeCred('short', 'westeurope'), null);
assert.equal(makeCred('a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4', 'west/europe'), null, 'a region is letters and digits only (it goes in the host name)');
assert.equal(parseCred('not json'), null);
assert.equal(parseCred(JSON.stringify({ key: 'k', region: 'evil.com/x' })), null);

// One request per sentence: the region's endpoint, the key header, SSML, raw 24 kHz PCM, a User-Agent.
{
  const { v, calls } = run();
  v.say('Hello & welcome <friend>.');
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://westeurope.tts.speech.microsoft.com/cognitiveservices/v1');
  const h = calls[0].init.headers;
  assert.equal(h['Ocp-Apim-Subscription-Key'], 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4');
  assert.equal(h['Content-Type'], 'application/ssml+xml');
  assert.equal(h['X-Microsoft-OutputFormat'], 'raw-24khz-16bit-mono-pcm');
  assert.equal(MS_FORMAT, 'raw-24khz-16bit-mono-pcm');
  assert.equal(MS_RATE, 24000);
  assert.ok(h['User-Agent'] && h['User-Agent'].length < 255, 'a User-Agent, as Microsoft requires');
  assert.equal(calls[0].init.body, `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="en-US"><voice name="${MS_DEFAULT_VOICE}">Hello &amp; welcome &lt;friend&gt;.</voice></speak>`);
  v.abort();
}

// Cues: the first feeling becomes a speaking style only when the voice lists one that fits; sounds are dropped.
assert.deepEqual(plain('[happy] Great news! [laughing] Ha.'), { text: 'Great news! Ha.', cue: 'happy' });
assert.deepEqual(plain('[laughing] Ha, nice.'), { text: 'Ha, nice.', cue: null }, 'a sound is not a feeling');
assert.equal(styleFor('happy', ['cheerful', 'sad']), 'cheerful');
assert.equal(styleFor('worried', ['fearful']), 'fearful');
assert.equal(styleFor('sad', ['sad']), 'sad', 'a cue that is a style itself');
assert.equal(styleFor('happy', []), null, 'a voice without styles: plain');
assert.equal(styleFor('mysterious', ['cheerful']), null, 'no style fits: plain');
assert.match(ssml('Hi', { voice: 'bg-BG-KalinaNeural', style: 'cheerful' }), /xml:lang="bg-BG"><voice name="bg-BG-KalinaNeural"><mstts:express-as style="cheerful">Hi<\/mstts:express-as>/);

// The voice list (read by the key check): it fills the styles and the voices offered, multilingual, then Bulgarian and
// English ones; the rest aren't offered. Before it's read, the built-in few.
assert.deepEqual(microsoftVoices().map((v) => v.id), MS_VOICES);
// Regression (2026-11-29): before the list was read, the picker offered only the built-in few, which left out the voice
// in use (JARVIS's Florian): it showed Ava instead, and touching it would have saved the wrong voice. The voices passed
// in (the one in use, each look's own) are always offered, first.
assert.deepEqual(microsoftVoices(['de-DE-FlorianMultilingualNeural', 'en-US-AvaMultilingualNeural']).map((v) => v.id),
  ['de-DE-FlorianMultilingualNeural', ...MS_VOICES], 'the voice in use first, no voice twice');
{
  const { whenVoices } = await import('../microsoft.mjs');
  let heard = 0;
  whenVoices(() => heard++); // the Settings page is sent again once the real list is in
  const list = [
    { ShortName: 'fr-FR-DeniseNeural', LocalName: 'Denise', Locale: 'fr-FR' },
    { ShortName: 'en-US-AriaNeural', LocalName: 'Aria', Locale: 'en-US', StyleList: ['cheerful', 'sad', 'whispering'] },
    { ShortName: 'bg-BG-KalinaNeural', LocalName: 'Калина', Locale: 'bg-BG' },
    { ShortName: 'en-US-AvaMultilingualNeural', LocalName: 'Ava Multilingual', Locale: 'en-US' },
  ];
  let seen = null;
  const a = await microsoftAccount(CRED, { fetchImpl: async (url, init) => { seen = { url, init }; return { ok: true, status: 200, json: async () => list }; } });
  assert.deepEqual(a, { ok: true, credit: null });
  assert.equal(seen.url, 'https://westeurope.tts.speech.microsoft.com/cognitiveservices/voices/list');
  assert.equal(seen.init.headers['Ocp-Apim-Subscription-Key'], 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4');
  assert.deepEqual(microsoftVoices().map((v) => v.id), ['en-US-AvaMultilingualNeural', 'bg-BG-KalinaNeural', 'en-US-AriaNeural']);
  assert.equal(heard, 1, 'told once the list is in');
  // A voice in use that the list doesn't offer (or ranks out) is still there, named by its id.
  assert.deepEqual(microsoftVoices(['fr-FR-DeniseNeural']).map((v) => v.id), ['fr-FR-DeniseNeural', 'en-US-AvaMultilingualNeural', 'bg-BG-KalinaNeural', 'en-US-AriaNeural']);
  assert.equal(microsoftVoices(['fr-FR-DeniseNeural'])[0].name, 'Denise · fr-FR', 'with its name when the list has it');
  assert.match(microsoftVoices()[2].name, /Aria · en-US · 3 styles/);
  assert.deepEqual(voiceStyles('en-US-AriaNeural'), ['cheerful', 'sad', 'whispering']);
  // So a cue on a voice with styles goes in as one.
  const { v, calls } = run({ voice: 'en-US-AriaNeural' });
  v.say('[happy] We did it!');
  await tick();
  assert.match(calls[0].init.body, /<mstts:express-as style="cheerful">We did it!<\/mstts:express-as>/);
  v.abort();
}
assert.deepEqual(await microsoftAccount(CRED, { fetchImpl: async () => ({ ok: false, status: 401 }) }), { ok: false, reason: 'key' });
assert.deepEqual(await microsoftAccount(CRED, { fetchImpl: async () => { throw new Error('getaddrinfo ENOTFOUND'); } }), { ok: false, reason: 'network' }, 'a wrong region is a host that isn\'t there');
assert.deepEqual(await microsoftAccount('garbage', { fetchImpl: async () => { throw new Error('not called'); } }), { ok: false, reason: 'key' });

// Audio is handed on in the order said: the second sentence's audio waits until the first one is done.
{
  const { v, got, calls } = run();
  v.say('One.'); v.say('Two.'); v.end();
  await tick();
  assert.equal(calls.length, 2, 'both start at once');
  calls[1].body.push([9, 9]); calls[1].body.close();
  await tick();
  assert.deepEqual(got.audio, [], 'held back behind the first');
  calls[0].body.push([1, 2, 3]); // a chunk ending mid-sample
  await tick();
  assert.deepEqual(got.audio, [[1, 2]], 'whole samples only');
  calls[0].body.push([4]); calls[0].body.close();
  await tick();
  assert.deepEqual(got.audio, [[1, 2], [3, 4], [9, 9]], 'the odd byte joins the next chunk; then the second sentence');
  assert.equal(got.ended, 1);
  assert.equal(got.errors.length, 0);
}

// Nothing to say (a lone cue or dots): no request.
{
  const { v, calls } = run();
  v.say('[laughing]'); v.say('…');
  await tick();
  assert.equal(calls.length, 0);
  v.abort();
}

// Errors, in words that say what to do, with the status and whether anything was heard.
for (const [status, words] of [[401, /refused the key \(check the key and its region\)/], [429, /rate limiting \(the free monthly allowance may be used up\)/], [400, /voice .* may not exist in this region/]]) {
  const { v, got } = run({}, () => ({ ok: false, status, body: null }));
  v.say('Hi.'); v.end();
  await tick();
  assert.equal(got.errors.length, 1, `status ${status}`);
  assert.match(got.errors[0].message, words);
  assert.equal(got.errors[0].status, status);
  assert.equal(got.errors[0].heard, false);
  assert.equal(got.ended, 0);
}
// A request that never sends audio times out.
{
  const { v, got } = run({ audioTimeout: 30 });
  v.say('Hi.'); v.end();
  await tick(80);
  assert.match(got.errors[0]?.message ?? '', /stopped sending audio/);
}
// Stopped: nothing more is handed on and nothing is reported.
{
  const { v, got, calls } = run();
  v.say('Hi.'); v.end();
  await tick();
  v.abort();
  calls[0].body.push([1, 2]); calls[0].body.close();
  await tick();
  assert.deepEqual(got, { audio: [], ended: 0, errors: [] });
  assert.ok(calls[0].init.signal.aborted, 'the request is cancelled');
}
// No credential at all: a clear error, no request.
{
  const { v, got, calls } = run({ key: 'nothing' });
  v.say('Hi.'); v.end();
  await tick();
  assert.equal(calls.length, 0);
  assert.equal(got.errors[0].status, 401);
}
// Each look has its own Microsoft voice, of the same gender as its Gemini voice (JARVIS was a woman's voice before),
// all multilingual so they read Bulgarian too. Genders checked on a real Switzerland West resource's voice list.
{
  const { MS_LOOK_VOICES } = await import('../microsoft.mjs');
  const { GEMINI_LOOK_VOICES } = await import('../gemini.mjs');
  assert.deepEqual(Object.keys(MS_LOOK_VOICES).sort(), Object.keys(GEMINI_LOOK_VOICES).sort(), 'every look has one');
  // JARVIS: Florian, picked by ear (2026-11-29) as the best of six male voices reading Bulgarian, and good in English;
  // the native bg-BG voices and Andrew sounded foreign or worse in Bulgarian.
  assert.equal(MS_LOOK_VOICES.jarvis, 'de-DE-FlorianMultilingualNeural', 'JARVIS: Florian');
  const male = new Set(['de-DE-FlorianMultilingualNeural', 'en-US-AndrewMultilingualNeural', 'en-US-BrianMultilingualNeural']);
  for (const look of ['jarvis', 'ultren', 'adrian']) assert.ok(male.has(MS_LOOK_VOICES[look]), `${look}: male`);
  for (const look of ['glayos', 'sarah', 'rita']) assert.ok(!male.has(MS_LOOK_VOICES[look]), `${look}: female`);
  assert.ok(Object.values(MS_LOOK_VOICES).every((v) => /Multilingual/.test(v)));
  const fs = await import('node:fs');
  const side = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  assert.match(side, /const msVoice = \(\) => config\.microsoftVoices\?\.\[config\.look\] \?\? MS_LOOK_VOICES\[config\.look\] \?\? MS_DEFAULT_VOICE;/, 'their pick, else the look\'s, else Ava');
  assert.match(side, /else if \(tts\(\)\.id === 'microsoft'\) speech\.setVoice\(msVoice\(\)\);/, 'changing look changes the Microsoft voice too');
}

// The speaker can use it: a provider like Fish and Gemini, 24 kHz, its default voice, no models to pick.
{
  const { PROVIDERS } = await import('../speaker.mjs');
  const p = PROVIDERS.microsoft;
  assert.equal(p.Voice, MicrosoftVoice);
  assert.equal(p.account, microsoftAccount);
  assert.equal(p.rate, 24000);
  assert.equal(p.defaultVoice, MS_DEFAULT_VOICE);
  assert.deepEqual(p.models, ['neural']);
}
// sidekick.mjs and panel.js run in the app, so their glue is read as text: Settings → Voice offers Microsoft, with a
// key and a region field; the two become one credential in the secret store; the voice is picked per look.
{
  const fs = await import('node:fs');
  const side = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');
  const panel = fs.readFileSync(new URL('../../../panel/panel.js', import.meta.url), 'utf8');
  assert.match(side, /microsoft: \{ id: 'microsoft', name: 'Microsoft', secret: 'microsoft-speech'/);
  assert.match(side, /m\.type === 'panel_microsoftkey'[\s\S]{0,200}makeCred\(m\.key\.slice\(0, 200\), String\(m\.region \?\? ''\)/);
  assert.match(side, /t\.id === 'microsoft' \? !parseCred\(key\)/, 'its saved key is checked as a credential, not a plain key');
  assert.match(side, /else if \(id === 'microsoft'\) speech\.setVoice\(msVoice\(\)\);/);
  assert.match(side, /microsoftKey: hasVoiceKey\('microsoft'\), microsoftVoice: msVoice\(\), microsoftVoices: microsoftVoices\(\[msVoice\(\), \.\.\.Object\.values\(MS_LOOK_VOICES\)\]\)/);
  assert.match(side, /whenVoices\(\(\) => \{ if \(panelOpen\) panel\(\); if \(onboarding\) obState\(\); \}\);/, 'the page is sent again when the list is in');
  assert.match(panel, /microsoft: 'Microsoft'/);
  assert.match(panel, /tts === 'microsoft' \? \{ placeholder: 'Region, e\.g\. westeurope'/);
  assert.match(panel, /act\(`microsoftvoice:\$\{e\.target\.value\}`\)/);
}
console.log('microsoft voice tests: passed');
