// ElevenLabs 401 reasons (2026-12-07): a 401 on text-to-speech can mean used-up credits, a key without the
// text_to_speech permission or a free-tier block, not only a bad key. The error must carry ElevenLabs' own reason.
import assert from 'node:assert/strict';
import { ElevenLabsVoice, elevenRefusal } from '../elevenlabs.mjs';

const say401 = (body) => new Promise((resolve) => {
  const v = new ElevenLabsVoice({
    key: 'sk_test_123456',
    fetchImpl: async () => ({ ok: false, status: 401, text: async () => body }),
    onError: (e) => resolve(e),
    onAudio: () => {},
    audioTimeout: 2000,
  });
  v.say('Hello there.');
});

const cases = [
  [{ detail: { status: 'quota_exceeded', message: 'This request exceeds your quota of 10000.' } }, /credits are used up: This request exceeds your quota of 10000\./],
  [{ detail: { status: 'missing_permissions', message: 'The API key you used is missing the permission text_to_speech.' } }, /missing a permission: .*text_to_speech/],
  [{ detail: { status: 'detected_unusual_activity', message: 'Unusual activity detected.' } }, /blocked free-tier use/],
  [{ detail: { status: 'invalid_api_key', message: 'Invalid API key' } }, /^ElevenLabs refused the API key \(invalid_api_key: Invalid API key\)$/],
];
for (const [body, re] of cases) {
  const e = await say401(JSON.stringify(body));
  assert.equal(e.status, 401);
  assert.match(e.message, re, `401 ${body.detail.status} -> ${e.message}`);
}
// No body at all: still the plain old message.
const bare = await say401('');
assert.equal(bare.message, 'ElevenLabs refused the API key');
// Object detail without a message never prints [object Object].
assert.doesNotMatch(elevenRefusal('x', ''), /object/);

console.log('elevenlabs 401 reason tests: passed');
