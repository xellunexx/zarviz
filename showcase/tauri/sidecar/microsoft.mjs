// Spoken replies through Microsoft's Azure AI Speech (text to speech, REST), with the user's own Speech resource: its
// key and region (portal.azure.com → the Speech resource → Keys and Endpoint). Each sentence is its own request,
// started the moment it's said, a few at a time; the audio comes back as headerless 16-bit mono PCM at 24 kHz
// (raw-24khz-16bit-mono-pcm, a streaming format) and is handed on strictly in the order the sentences were said.
// Same shape as GeminiVoice and FishVoice, so the speaker can use any of them.
// Facts from learn.microsoft.com (Nov 2026): POST https://<region>.tts.speech.microsoft.com/cognitiveservices/v1 with
// Ocp-Apim-Subscription-Key, Content-Type application/ssml+xml, X-Microsoft-OutputFormat and a User-Agent (required,
// under 255 characters); GET …/cognitiveservices/voices/list lists the voices (with each one's StyleList). The free
// tier (F0) has 0.5 million characters a month for neural voices.
import { CUE, VOICE_CUES } from './speech.mjs';

export const MS_FORMAT = 'raw-24khz-16bit-mono-pcm';
export const MS_RATE = 24000;
// Microsoft lists it as recognizing Bulgarian (and many more) by itself, so it reads a Bulgarian reply too.
export const MS_DEFAULT_VOICE = 'en-US-AvaMultilingualNeural';
// Each look's voice until one is picked: the same gender as its Gemini voice (gemini.mjs GEMINI_LOOK_VOICES), all
// multilingual so a Bulgarian reply is read too. Genders and availability checked on a Switzerland West resource's
// voice list (Nov 2026): Andrew, Brian and Florian male, Ava and Emma female. JARVIS's is Florian (de-DE, multilingual):
// of six male voices reading Bulgarian it was the one the user picked by ear, and it's good in English too; the
// native bg-BG voices (Borislav, Kalina) and Andrew sounded foreign or worse in Bulgarian.
export const MS_LOOK_VOICES = {
  jarvis: 'de-DE-FlorianMultilingualNeural', ultren: 'en-US-BrianMultilingualNeural', adrian: 'en-US-AndrewMultilingualNeural',
  glayos: 'en-US-EmmaMultilingualNeural', sarah: 'en-US-AvaMultilingualNeural', rita: 'en-US-EmmaMultilingualNeural',
};
// Offered until the resource's own list is read (names from Microsoft's voice docs).
export const MS_VOICES = ['en-US-AvaMultilingualNeural', 'en-US-AndrewMultilingualNeural', 'en-US-EmmaMultilingualNeural', 'en-US-BrianMultilingualNeural', 'bg-BG-KalinaNeural', 'bg-BG-BorislavNeural'];
export const MS_MODELS = ['neural']; // Microsoft has no models to pick between; the speaker wants one
const USER_AGENT = 'Jarvis';
const MAX_IN_FLIGHT = 3;
export const msHost = (region) => `https://${region}.tts.speech.microsoft.com`;

/** The saved credential (a JSON string, kept whole in the secret store): { key, region }, or null when it isn't one. */
export function parseCred(cred) {
  try {
    const c = JSON.parse(cred);
    return typeof c?.key === 'string' && typeof c?.region === 'string' && /^[a-z0-9]{2,40}$/.test(c.region) && c.key ? c : null;
  } catch { return null; }
}
/** The credential to save for a key and region typed in: the JSON string, or null when either doesn't look right. */
export function makeCred(key, region) {
  const k = String(key ?? '').trim(), r = String(region ?? '').trim().toLowerCase().replace(/\s+/g, '');
  if (!/^[A-Za-z0-9]{20,128}$/.test(k) || !/^[a-z0-9]{2,40}$/.test(r)) return null;
  return JSON.stringify({ key: k, region: r });
}

// The resource's voices, read by microsoftAccount: name → { name, label, locale, styles }.
const catalog = new Map();
const listeners = new Set();
/** fn() once the resource's voice list has been read (each time): the Settings page sent before it was in is stale. */
export const whenVoices = (fn) => { listeners.add(fn); };
const label = (v) => `${v.label} · ${v.locale}${v.styles.length ? ` · ${v.styles.length} styles` : ''}`;
/**
 * The voices to offer: the resource's own (multilingual ones, Bulgarian and English first), else MS_VOICES. Those in
 * `include` (the one in use, each look's own) are always offered, first, even before the list is read or when it
 * doesn't rank them in: a picker that doesn't list the voice in use shows another and could save it.
 */
export function microsoftVoices(include = []) {
  const rank = (v) => (/Multilingual/.test(v.name) ? 0 : v.locale.startsWith('bg-') ? 1 : v.locale.startsWith('en-') ? 2 : 3);
  const listed = catalog.size
    ? [...catalog.values()].filter((v) => rank(v) < 3).sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name)).map((v) => ({ id: v.name, name: label(v) }))
    : MS_VOICES.map((id) => ({ id, name: id }));
  const first = [...new Set(include.filter(Boolean))].filter((id) => !listed.some((v) => v.id === id))
    .map((id) => ({ id, name: catalog.has(id) ? label(catalog.get(id)) : id }));
  return [...first, ...listed];
}
export const voiceStyles = (name) => catalog.get(name)?.styles ?? [];

/** Is the key (and its region) good? Never throws. Same answer shape as geminiAccount; reads the voice list too. */
export async function microsoftAccount(cred, { fetchImpl = fetch, timeout = 8000 } = {}) {
  const c = parseCred(cred);
  if (!c) return { ok: false, reason: 'key' };
  try {
    const r = await fetchImpl(`${msHost(c.region)}/cognitiveservices/voices/list`, { headers: { 'Ocp-Apim-Subscription-Key': c.key, 'User-Agent': USER_AGENT }, signal: AbortSignal.timeout(timeout) });
    if (r.status === 401 || r.status === 403) return { ok: false, reason: 'key' };
    if (!r.ok) return { ok: false, reason: 'network' };
    const list = await r.json().catch(() => []);
    if (Array.isArray(list) && list.length) {
      catalog.clear();
      for (const v of list) if (v?.ShortName) catalog.set(v.ShortName, { name: v.ShortName, label: v.LocalName || v.DisplayName || v.ShortName, locale: v.Locale ?? '', styles: Array.isArray(v.StyleList) ? v.StyleList : [] });
      for (const fn of listeners) { try { fn(); } catch {} }
    }
    return { ok: true, credit: null };
  } catch {
    return { ok: false, reason: 'network' };
  }
}

// Jarvis's voice cues as Microsoft speaking styles: each cue's nearest styles in order; the first one the voice lists
// is used (styles exist only for some voices). Anything else (sounds like [laughing], pauses) is dropped.
const STYLE_OF = {
  cheerful: ['happy', 'delighted', 'ecstatic', 'upbeat', 'enthusiastic', 'playful', 'amused', 'cheeky', 'triumphant', 'impressed', 'proud', 'satisfied', 'mischievous', 'teasing'],
  excited: ['excited', 'enthusiastic', 'ecstatic', 'triumphant'],
  sad: ['sad', 'unhappy', 'disappointed', 'regretful', 'wistful', 'lonely', 'nostalgic', 'resigned', 'depressed', 'moved'],
  angry: ['angry', 'furious'],
  disgruntled: ['frustrated', 'upset', 'disgusted', 'contemptuous', 'disdainful', 'sarcastic'],
  calm: ['calm', 'relaxed', 'soothing', 'reassuring', 'thoughtful'],
  gentle: ['gentle', 'tender', 'caring', 'kind', 'soothing'],
  affectionate: ['warm', 'tender', 'caring'],
  friendly: ['friendly', 'warm', 'helpful', 'kind'],
  empathetic: ['empathetic', 'sympathetic', 'compassionate', 'concerned', 'apologetic', 'sincere'],
  hopeful: ['hopeful', 'optimistic', 'encouraging', 'grateful', 'relieved'],
  serious: ['serious', 'solemn', 'determined', 'urgent', 'dry', 'deadpan'],
  terrified: ['terrified', 'scared'],
  fearful: ['scared', 'anxious', 'nervous', 'worried', 'uncertain'],
  embarrassed: ['embarrassed', 'sheepish', 'ashamed', 'guilty'],
  envious: ['envious', 'jealous'],
  whispering: ['whispering', 'whisper', 'quietly', 'softly'],
  shouting: ['shouting', 'yelling'],
  narration: ['narrator'],
};
export function styleFor(cue, styles) {
  const c = String(cue ?? '').toLowerCase().trim();
  if (!c || !styles?.length) return null;
  if (styles.includes(c)) return c;
  for (const [style, cues] of Object.entries(STYLE_OF)) if (styles.includes(style) && cues.includes(c)) return style;
  return null;
}
// A sentence's text without its cues, and the first cue (the sentence's feel). A free description at the start
// ("[quietly proud]") counts by its first word.
const LEAD = /^\s*\[([a-z]+(?:[ ,-]+[a-z]+){0,3})\]\s*/;
const NOT_FEEL = new Set([...VOICE_CUES.sounds, ...VOICE_CUES.effects]);
export function plain(text) {
  let s = String(text ?? ''), cue = null;
  const take = (c) => { const w = c.toLowerCase(); if (!cue && !NOT_FEEL.has(w)) cue = w.split(/[ ,-]+/)[0]; return ''; };
  const lead = s.match(LEAD);
  if (lead) s = take(lead[1]) + s.slice(lead[0].length);
  s = s.replace(CUE, (m) => take(m.slice(1, -1))).replace(/\s{2,}/g, ' ').trim();
  return { text: s, cue };
}
const esc = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&apos;');
/** The SSML for one sentence: the voice, its locale, and a speaking style when the voice has the one asked for. */
export function ssml(text, { voice = MS_DEFAULT_VOICE, style = null } = {}) {
  const lang = /^[a-z]{2,3}-[A-Z]{2}/.exec(voice)?.[0] ?? 'en-US';
  const body = style ? `<mstts:express-as style="${esc(style)}">${esc(text)}</mstts:express-as>` : esc(text);
  return `<speak version="1.0" xmlns="http://www.w3.org/2001/10/synthesis" xmlns:mstts="https://www.w3.org/2001/mstts" xml:lang="${lang}"><voice name="${esc(voice)}">${body}</voice></speak>`;
}

/**
 * One reply's voice. say() as many times as needed, then end(). abort() stops at once, silently.
 * onAudio(Uint8Array) gets PCM (whole 16-bit samples); onEnd() once after the last audio; onError(err) instead of onEnd
 * when it fails (heard = whether any audio had arrived; status = the HTTP status, if there was one).
 * key: the credential (parseCred). model is unused (Microsoft has none to pick).
 */
export class MicrosoftVoice {
  constructor({ key, voice = MS_DEFAULT_VOICE, fetchImpl = fetch, onAudio, onEnd, onError, audioTimeout = 8000, maxInFlight = MAX_IN_FLIGHT }) {
    Object.assign(this, { cred: parseCred(key), voice: voice || MS_DEFAULT_VOICE, fetchImpl, onAudio, onEnd, onError, audioTimeout, maxInFlight });
    this.jobs = []; // one per sentence, in the order said: { text, style, chunks, state: waiting → running → done }
    this.head = 0;
    this.state = 'open'; // open → ending → done
    this.heard = false;
    this.stopper = new AbortController();
  }

  open() { return this; } // nothing to connect ahead of time

  say(text) {
    if (this.state !== 'open') return;
    const p = plain(text);
    if (!/[\p{L}\p{N}]/u.test(p.text)) return; // nothing to say ("…", a lone cue): asking would get no audio
    this.jobs.push({ text: p.text, style: styleFor(p.cue, voiceStyles(this.voice)), chunks: [], state: 'waiting', odd: null, timer: null });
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
    const arm = () => { clearTimeout(job.timer); job.timer = setTimeout(() => this.fail(new Error('Microsoft stopped sending audio')), this.audioTimeout); };
    arm();
    try {
      if (!this.cred) throw Object.assign(new Error('Microsoft: no key and region saved'), { status: 401 });
      const r = await this.fetchImpl(`${msHost(this.cred.region)}/cognitiveservices/v1`, {
        method: 'POST',
        headers: { 'Ocp-Apim-Subscription-Key': this.cred.key, 'Content-Type': 'application/ssml+xml', 'X-Microsoft-OutputFormat': MS_FORMAT, 'User-Agent': USER_AGENT },
        body: ssml(job.text, { voice: this.voice, style: job.style }), signal: this.stopper.signal,
      });
      if (!r.ok) {
        const why = r.status === 429 ? 'Microsoft is rate limiting (the free monthly allowance may be used up)'
          : r.status === 401 || r.status === 403 ? 'Microsoft refused the key (check the key and its region)'
          : r.status === 400 ? `Microsoft didn't accept the request (the voice ${this.voice} may not exist in this region)` : `Microsoft: error ${r.status}`;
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
      if (job.odd != null) job.odd = null; // a lone last byte isn't a sample
      if (!got) throw new Error('Microsoft sent no audio');
    } catch (e) {
      return this.fail(e);
    }
    if (this.state === 'done') return;
    clearTimeout(job.timer);
    job.state = 'done';
    this.pump();
    this.drain();
  }

  // Hand on what's ready, in the order said; a sentence still streaming holds back the ones after it.
  drain() {
    while (this.state !== 'done' && this.head < this.jobs.length) {
      const j = this.jobs[this.head];
      for (const pcm of j.chunks.splice(0)) { this.heard = true; this.onAudio?.(pcm); }
      if (j.state !== 'done') return;
      this.head++;
    }
    if (this.state === 'ending') { this.close(); this.onEnd?.(); }
  }

  // PCM samples are 2 bytes; a chunk can end mid-sample, so carry the odd byte into the sentence's next one.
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
