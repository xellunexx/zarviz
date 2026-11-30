// ElevenLabs streaming PCM voice provider (elevenlabs.mjs) + speaker integration. Run: npm test
import assert from 'node:assert/strict';
import { EL_DEFAULT_VOICE, EL_MODEL, EL_MODELS, EL_RATE, ElevenLabsVoice, elevenlabsAccount, elevenlabsVoices, plain, validVoiceId, whenElevenVoices } from '../elevenlabs.mjs';
import { createSpeaker } from '../speaker.mjs';

// 1. plain() strips Fish cues for Flash/Multilingual v2, keeps bracket cues for Eleven v3
assert.equal(plain('[warm] Добър вечер, сър. [softly] Готово.'), 'Добър вечер, сър. Готово.');
assert.equal(plain('[whispers] Secret message.', { keepTags: true }), '[whispers] Secret message.');
assert.equal(validVoiceId('elTestVoiceId000001'), true);
assert.equal(validVoiceId('bad/id?foo'), false);

// 2. Account validation + voice catalog ranking (cloned voices first) + credits
{
  let notified = 0;
  whenElevenVoices(() => { notified++; });
  const fakeFetch = async (url, init) => {
    assert.equal(init.headers['xi-api-key'], 'sk_test_123456');
    if (url.endsWith('/voices')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            voices: [
              { voice_id: 'premade0001', name: 'George', category: 'premade' },
              { voice_id: 'elTestVoiceId000001', name: 'jarvo', category: 'cloned' },
              { voice_id: 'gen00000001', name: 'Butler', category: 'generated' },
            ],
          };
        },
      };
    }
    if (url.endsWith('/user/subscription')) {
      return { ok: true, status: 200, async json() { return { character_count: 500, character_limit: 30000 }; } };
    }
    throw new Error(`unexpected ${url}`);
  };
  const a = await elevenlabsAccount('sk_test_123456', { fetchImpl: fakeFetch });
  assert.deepEqual(a, { ok: true, credit: 29500 });
  assert.equal(notified, 1);
  const list = elevenlabsVoices(['customKeepId99']);
  assert.equal(list[0].id, 'customKeepId99', 'included active id is preserved');
  assert.equal(list[1].id, 'elTestVoiceId000001', 'cloned voices rank before premade');
  assert.equal(list[1].name, 'jarvo · cloned');

  const bad = await elevenlabsAccount('sk_bad', { fetchImpl: async () => ({ ok: false, status: 401 }) });
  assert.deepEqual(bad, { ok: false, reason: 'key' });
}

// 3. Streaming 24kHz PCM in strict sentence order + odd-byte carry-over + previous_text chaining
{
  const reqs = [];
  const fakeFetch = async (url, init) => {
    const body = JSON.parse(init.body);
    reqs.push({ url, body });
    // Delay sentence 1 slightly so sentence 2 finishes first -> verify ordering holds sentence 2 behind sentence 1!
    const isFirst = reqs.length === 1;
    return {
      ok: true,
      status: 200,
      body: (async function* () {
        if (isFirst) await new Promise((r) => setTimeout(r, 25));
        // Odd byte split: 3 bytes + 3 bytes = 6 bytes (3 samples)
        yield Uint8Array.from(isFirst ? [1, 2, 3] : [7, 8, 9]);
        yield Uint8Array.from(isFirst ? [4, 5, 6] : [10, 11, 12]);
      })(),
    };
  };
  const chunks = [];
  await new Promise((resolve, reject) => {
    const v = new ElevenLabsVoice({
      key: 'sk_test_key',
      voice: 'elTestVoiceId000001',
      model: EL_MODEL,
      fetchImpl: fakeFetch,
      onAudio: (pcm) => chunks.push([...pcm]),
      onEnd: resolve,
      onError: reject,
    }).open();
    v.say('[warm] Първо изречение.');
    v.say('Второ изречение.');
    v.end();
  });
  assert.equal(reqs.length, 2);
  assert.ok(reqs[0].url.includes('/text-to-speech/elTestVoiceId000001/stream?output_format=pcm_24000'));
  assert.equal(reqs[0].body.text, 'Първо изречение.');
  assert.equal(reqs[0].body.model_id, 'eleven_flash_v2_5');
  assert.equal(reqs[1].body.previous_text, 'Първо изречение.');
  assert.deepEqual(chunks.flat(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12], 'ordered whole 16-bit PCM samples');
}

// 4. Speaker integration with elevenlabs provider
{
  const emitted = [];
  class FakeEL {
    constructor(o) { this.o = o; }
    open() { return this; }
    say(t) { this.o.onAudio(Uint8Array.from([0, 1, 2, 3])); }
    end() { this.o.onEnd(); }
    abort() {}
  }
  const sp = createSpeaker({
    emit: (m) => emitted.push(m),
    providers: {
      elevenlabs: { id: 'elevenlabs', name: 'ElevenLabs', Voice: FakeEL, account: async () => ({ ok: true, credit: 1000 }), models: EL_MODELS, pick: EL_MODEL, freeModel: null, rate: EL_RATE, defaultVoice: EL_DEFAULT_VOICE, warmDelay: 60_000 },
    },
  });
  sp.setProvider('elevenlabs');
  sp.setVoice('elTestVoiceId000001');
  sp.setKey('sk_fake');
  const r = sp.start();
  r.say('Здравей, сър.');
  r.end();
  const audio = emitted.find((m) => m.kind === 'speech' && m.pcm);
  assert.ok(audio, 'speaker emits speech PCM for ElevenLabs');
  assert.equal(audio.rate, 24000);
}

console.log('elevenlabs tests: passed');
