// Spoken replies through ElevenLabs streaming text-to-speech (POST /v1/text-to-speech/{voice}/stream?output_format=pcm_24000).
// Each sentence streams raw 16-bit signed little-endian mono PCM at 24 kHz as soon as it is ready (up to 3 in flight,
// handed on strictly in sentence order). Same shape as MicrosoftVoice and GeminiVoice so speaker.mjs can swap freely.
import { CUE } from './speech.mjs';

export const EL_API = 'https://api.elevenlabs.io/v1';
export const EL_RATE = 24000;
// Most expressive first (matches Fish/Gemini order so speaker.mjs fallback chain degrades gracefully).
export const EL_MODELS = ['eleven_v3', 'eleven_multilingual_v2', 'eleven_flash_v2_5'];
// Default: ultra-fast (~100 ms TTFB), 0.5x credit cost, native Bulgarian + English + 30 more languages.
export const EL_MODEL = 'eleven_flash_v2_5';
export const EL_CHOICES = [
  { id: 'eleven_flash_v2_5', name: 'Flash v2.5', why: 'Fast (~100 ms), half credits, 32 languages incl. Bulgarian.' },
  { id: 'eleven_multilingual_v2', name: 'Multilingual v2', why: 'Steady, natural Bulgarian & English narration.' },
  { id: 'eleven_v3', name: 'Eleven v3', why: 'Most expressive, 70+ languages incl. Bulgarian, acts out voice cues.' },
];
// Built-in ElevenLabs British male ("George") fallback until the user picks one of their own voices.
export const EL_DEFAULT_VOICE = 'JBFqnCBsd6RMkjVDRZzb';
const MAX_IN_FLIGHT = 3;
const VOICE_ID_RE = /^[A-Za-z0-9_-]{8,64}$/;

export const validVoiceId = (id) => typeof id === 'string' && VOICE_ID_RE.test(id.trim());

/** ElevenLabs answers 401 for more than a bad key (2026-12-07): name its real reason from detail.status. */
export function elevenRefusal(code = '', detail = '') {
  const tail = detail ? `: ${detail}` : '';
  if (code === 'quota_exceeded') return `ElevenLabs credits are used up${tail}`;
  if (code === 'missing_permissions') return `ElevenLabs API key is missing a permission${tail}`;
  if (code === 'detected_unusual_activity') return `ElevenLabs blocked free-tier use for unusual activity${tail}`;
  const why = [code, detail].filter(Boolean).join(': ');
  return `ElevenLabs refused the API key${why ? ` (${why})` : ''}`;
}

// Catalog read by elevenlabsAccount: voice_id -> { id, name, category }.
const catalog = new Map();
const listeners = new Set();
export const whenElevenVoices = (fn) => { listeners.add(fn); };
const labelOf = (v) => (v.category && v.category !== 'premade' ? `${v.name} · ${v.category}` : v.name);

/** Voices for the Settings picker: cloned/generated voices first, then premade; always keeps `include` ids. */
export function elevenlabsVoices(include = []) {
  const rank = (v) => (v.category === 'cloned' ? 0 : v.category === 'generated' ? 1 : v.category === 'professional' ? 2 : 3);
  const listed = catalog.size
    ? [...catalog.values()].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)).map((v) => ({ id: v.id, name: labelOf(v) }))
    : [];
  const first = [...new Set(include.filter(validVoiceId))].filter((id) => !listed.some((v) => v.id === id))
    .map((id) => ({ id, name: catalog.has(id) ? labelOf(catalog.get(id)) : id }));
  return [...first, ...listed];
}

// Fish-style cues ("[warm] Hello"): Eleven v3 supports expressive bracket tags; v2/Flash read or ignore them, so strip.
const LEAD = /^\s*\[([a-z]+(?:[ ,-]+[a-z]+){0,3})\]\s*/i;
export function plain(text, { keepTags = false } = {}) {
  let s = String(text ?? '');
  if (!keepTags) {
    s = s.replace(LEAD, '').replace(CUE, '').replace(/\[[^\]]{1,40}\]/g, ' ');
  }
  return s.replace(/\s{2,}/g, ' ').trim();
}

/** Validates the API key and loads the user's voice list (and remaining credits if permitted). Never throws. */
export async function elevenlabsAccount(key, { fetchImpl = fetch, timeout = 8000 } = {}) {
  const k = String(key ?? '').trim();
  if (!k) return { ok: false, reason: 'key' };
  try {
    const r = await fetchImpl(`${EL_API}/voices`, { headers: { 'xi-api-key': k }, signal: AbortSignal.timeout(timeout) });
    if (r.status === 401 || r.status === 403) return { ok: false, reason: 'key' };
    if (!r.ok) return { ok: false, reason: 'network' };
    const j = await r.json().catch(() => ({}));
    if (Array.isArray(j?.voices) && j.voices.length) {
      catalog.clear();
      for (const v of j.voices) {
        if (v?.voice_id) catalog.set(v.voice_id, { id: v.voice_id, name: String(v.name || v.voice_id), category: String(v.category || '') });
      }
      for (const fn of listeners) { try { fn(); } catch {} }
    }
    let credit = null;
    try {
      const sr = await fetchImpl(`${EL_API}/user/subscription`, { headers: { 'xi-api-key': k }, signal: AbortSignal.timeout(timeout) });
      if (sr.ok) {
        const sj = await sr.json().catch(() => ({}));
        if (Number.isFinite(sj.character_limit) && Number.isFinite(sj.character_count)) {
          credit = Math.max(0, sj.character_limit - sj.character_count);
        }
      }
    } catch { /* optional user_read scope */ }
    return { ok: true, credit };
  } catch {
    return { ok: false, reason: 'network' };
  }
}

export class ElevenLabsVoice {
  constructor({ key, voice = EL_DEFAULT_VOICE, model = EL_MODEL, fetchImpl = fetch, onAudio, onEnd, onError, audioTimeout = 10000, maxInFlight = MAX_IN_FLIGHT }) {
    Object.assign(this, { key: String(key ?? '').trim(), voice: validVoiceId(voice) ? voice.trim() : EL_DEFAULT_VOICE, model: model || EL_MODEL, fetchImpl, onAudio, onEnd, onError, audioTimeout, maxInFlight });
    this.jobs = [];
    this.head = 0;
    this.state = 'open';
    this.heard = false;
    this.prevText = '';
    this.stopper = new AbortController();
  }

  open() { return this; }

  say(text) {
    if (this.state !== 'open') return;
    const t = plain(text, { keepTags: this.model === 'eleven_v3' });
    if (!/[\p{L}\p{N}]/u.test(t)) return;
    const prev = this.prevText;
    this.prevText = (prev ? `${prev} ${t}` : t).slice(-240);
    this.jobs.push({ text: t, prev, chunks: [], state: 'waiting', odd: null, timer: null });
    this.pump();
  }

  end() {
    if (this.state !== 'open') return;
    this.state = 'ending';
    this.drain();
  }

  abort() { this.close(); }

  pump() {
    let running = this.jobs.filter((j) => j.state === 'running').length;
    for (const j of this.jobs) {
      if (running >= this.maxInFlight) break;
      if (j.state === 'waiting') { running++; this.run(j); }
    }
  }

  async run(job) {
    job.state = 'running';
    const arm = () => { clearTimeout(job.timer); job.timer = setTimeout(() => this.fail(new Error('ElevenLabs stopped sending audio')), this.audioTimeout); };
    arm();
    try {
      if (!this.key) throw Object.assign(new Error('ElevenLabs: no API key saved'), { status: 401 });
      const body = {
        text: job.text,
        model_id: this.model,
        voice_settings: { stability: 0.52, similarity_boost: 0.82, style: 0.12, use_speaker_boost: true },
        ...(job.prev && this.model !== 'eleven_v3' ? { previous_text: job.prev } : {}),
      };
      const url = `${EL_API}/text-to-speech/${encodeURIComponent(this.voice)}/stream?output_format=pcm_${EL_RATE}`;
      const r = await this.fetchImpl(url, {
        method: 'POST',
        headers: { 'xi-api-key': this.key, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
        signal: this.stopper.signal,
      });
      if (!r.ok) {
        const raw = await r.text().catch(() => '');
        let detail = '', code = '';
        try { const ej = JSON.parse(raw); code = String(ej?.detail?.status || ''); detail = String(ej?.detail?.message || (typeof ej?.detail === 'string' ? ej.detail : '') || ''); } catch { detail = raw.slice(0, 140); }
        detail = detail.slice(0, 200);
        const why = r.status === 401 ? elevenRefusal(code, detail)
          : r.status === 402 || r.status === 429 ? `ElevenLabs quota or rate limit reached${detail ? `: ${detail}` : ''}`
          : r.status === 404 ? `ElevenLabs voice ${this.voice} was not found`
          : `ElevenLabs: ${detail || `error ${r.status}`}`;
        throw Object.assign(new Error(why), { status: r.status });
      }
      let got = false;
      for await (const part of r.body) {
        if (this.state === 'done') return;
        const pcm = this.whole(job, Buffer.from(part));
        if (!pcm.length) continue;
        got = true; arm();
        job.chunks.push(pcm);
        this.drain();
      }
      if (job.odd != null) job.odd = null;
      if (!got) throw new Error('ElevenLabs sent no audio');
    } catch (e) {
      return this.fail(e);
    }
    if (this.state === 'done') return;
    clearTimeout(job.timer);
    job.state = 'done';
    this.pump();
    this.drain();
  }

  drain() {
    while (this.state !== 'done' && this.head < this.jobs.length) {
      const j = this.jobs[this.head];
      for (const pcm of j.chunks.splice(0)) { this.heard = true; this.onAudio?.(pcm); }
      if (j.state !== 'done') return;
      this.head++;
    }
    if (this.state === 'ending') { this.close(); this.onEnd?.(); }
  }

  whole(job, b) {
    if (job.odd != null) { b = Buffer.concat([Buffer.from([job.odd]), b]); job.odd = null; }
    if (b.length % 2) { job.odd = b[b.length - 1]; b = b.subarray(0, b.length - 1); }
    return b;
  }

  close() {
    if (this.state === 'done') return;
    this.state = 'done';
    for (const j of this.jobs) clearTimeout(j.timer);
    this.stopper.abort();
  }

  fail(err) {
    if (this.state === 'done') return;
    this.close();
    err.heard = this.heard;
    this.onError?.(err);
  }
}
