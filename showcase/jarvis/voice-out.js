// Plays spoken replies: 16-bit mono PCM chunks from the brain (Fish Audio), scheduled back to back so a
// reply plays without gaps or clicks. A new reply's id replaces the old one at once; "stop" fades out fast.
// level() is the live loudness, for the body to move with the voice.
(() => {
  const R = window.Jarvis;
  const LEAD = 0.12; // cushion before a reply's first chunk, so the next chunk is never late
  // Linux (WebKitGTK, #80): a chunk that comes just after the audio ran out (a stream in bursts, or an audio clock
  // running ahead over Bluetooth) restarts it behind a cushion that doubles each time, so the rest join up. Longer
  // pauses (a tool running) don't count; it eases back after a reply with none late. Elsewhere it stays LEAD.
  const ADAPT = !!window.JARVIS_LINUX, MAX_LEAD = 1, JITTER = 0.5;
  let lead = LEAD, late = false;
  let ac = null, out = null, meter = null, buf = null, id = null, endAt = 0, live = [], lv = 0;
  // Real-time Stark acoustic DSP presets ('off' | 'hud' | 'helmet'):
  // - hud: Workshop HUD — crisp studio presence + airy articulation + subtle glass-lab micro-resonance.
  // - helmet: Mk VII Helmet — tighter telemetry midrange focus + subtle metallic HUD acoustic halo.
  const FX_MODES = new Set(['off', 'hud', 'helmet']);
  const FX_PRESETS = {
    hud: {
      hpf: 95,
      lowMidFreq: 260, lowMidQ: 1.3, lowMidGain: -1.8,
      midFreq: 1650, midQ: 1.0, midGain: 0.6,
      presFreq: 3300, presQ: 1.1, presGain: 2.6,
      airType: 'highshelf', airFreq: 8500, airGain: 2.0,
      compThresh: -19, compKnee: 12, compRatio: 3.2, compAttack: 0.008, compRelease: 0.09,
      makeup: 1.18,
      resHp: 650, resLp: 4600, d1: 0.009, d2: 0.015, fb1: 0.16, fb2: 0.12, resWet: 0.12,
    },
    helmet: {
      hpf: 160,
      lowMidFreq: 280, lowMidQ: 1.2, lowMidGain: -2.4,
      midFreq: 1900, midQ: 1.1, midGain: 2.2,
      presFreq: 3800, presQ: 1.2, presGain: 3.2,
      airType: 'lowpass', airFreq: 10500, airGain: 0,
      compThresh: -21, compKnee: 10, compRatio: 4.0, compAttack: 0.005, compRelease: 0.075,
      makeup: 1.24,
      resHp: 800, resLp: 4800, d1: 0.010, d2: 0.017, fb1: 0.22, fb2: 0.16, resWet: 0.18,
    },
  };
  let fxMode = 'hud', dsp = null;
  const setParam = (p, v, now, smooth = false) => {
    if (!p) return;
    if (smooth && typeof p.setTargetAtTime === 'function') p.setTargetAtTime(v, now, 0.03);
    else p.value = v;
  };
  const applyFx = (smooth = false) => {
    if (!dsp || !ac) return;
    const now = ac.currentTime, on = fxMode !== 'off';
    setParam(dsp.dryPass.gain, on ? 0 : 1, now, smooth);
    setParam(dsp.fxReturn.gain, on ? 1 : 0, now, smooth);
    const pr = FX_PRESETS[fxMode];
    if (!pr) return;
    setParam(dsp.hpf.frequency, pr.hpf, now, smooth);
    setParam(dsp.lowMid.frequency, pr.lowMidFreq, now, smooth);
    setParam(dsp.lowMid.Q, pr.lowMidQ, now, smooth);
    setParam(dsp.lowMid.gain, pr.lowMidGain, now, smooth);
    setParam(dsp.mid.frequency, pr.midFreq, now, smooth);
    setParam(dsp.mid.Q, pr.midQ, now, smooth);
    setParam(dsp.mid.gain, pr.midGain, now, smooth);
    setParam(dsp.pres.frequency, pr.presFreq, now, smooth);
    setParam(dsp.pres.Q, pr.presQ, now, smooth);
    setParam(dsp.pres.gain, pr.presGain, now, smooth);
    dsp.air.type = pr.airType;
    setParam(dsp.air.frequency, pr.airFreq, now, smooth);
    setParam(dsp.air.gain, pr.airGain, now, smooth);
    setParam(dsp.comp.threshold, pr.compThresh, now, smooth);
    setParam(dsp.comp.knee, pr.compKnee, now, smooth);
    setParam(dsp.comp.ratio, pr.compRatio, now, smooth);
    setParam(dsp.comp.attack, pr.compAttack, now, smooth);
    setParam(dsp.comp.release, pr.compRelease, now, smooth);
    setParam(dsp.makeup.gain, pr.makeup, now, smooth);
    setParam(dsp.resHp.frequency, pr.resHp, now, smooth);
    setParam(dsp.resLp.frequency, pr.resLp, now, smooth);
    setParam(dsp.d1.delayTime, pr.d1, now, smooth);
    setParam(dsp.d2.delayTime, pr.d2, now, smooth);
    setParam(dsp.fb1.gain, pr.fb1, now, smooth);
    setParam(dsp.fb2.gain, pr.fb2, now, smooth);
    setParam(dsp.resWet.gain, pr.resWet, now, smooth);
  };
  const buildDsp = (a, src, dst) => {
    if (typeof a.createBiquadFilter !== 'function' || typeof a.createDynamicsCompressor !== 'function' || typeof a.createDelay !== 'function') {
      src.connect(dst);
      return null;
    }
    const dryPass = a.createGain(), fxReturn = a.createGain();
    const hpf = a.createBiquadFilter(); hpf.type = 'highpass';
    const lowMid = a.createBiquadFilter(); lowMid.type = 'peaking';
    const mid = a.createBiquadFilter(); mid.type = 'peaking';
    const pres = a.createBiquadFilter(); pres.type = 'peaking';
    const air = a.createBiquadFilter(); air.type = 'highshelf';
    const comp = a.createDynamicsCompressor();
    const makeup = a.createGain();
    const resHp = a.createBiquadFilter(); resHp.type = 'highpass';
    const resLp = a.createBiquadFilter(); resLp.type = 'lowpass';
    const d1 = a.createDelay(0.1), d2 = a.createDelay(0.1);
    const fb1 = a.createGain(), fb2 = a.createGain(), resWet = a.createGain();
    src.connect(dryPass); dryPass.connect(dst);
    src.connect(hpf); hpf.connect(lowMid); lowMid.connect(mid); mid.connect(pres); pres.connect(air); air.connect(comp); comp.connect(makeup);
    makeup.connect(fxReturn);
    makeup.connect(resHp); resHp.connect(resLp);
    resLp.connect(d1); d1.connect(fb1); fb1.connect(d1); d1.connect(resWet);
    resLp.connect(d2); d2.connect(fb2); fb2.connect(d2); d2.connect(resWet);
    resWet.connect(fxReturn);
    fxReturn.connect(dst);
    return { dryPass, fxReturn, hpf, lowMid, mid, pres, air, comp, makeup, resHp, resLp, d1, d2, fb1, fb2, resWet };
  };
  // How fast the voice talks (characters a second), learned from each whole reply: its audio length against how much
  // text it said. Drawings pace their marks to it (ink.js).
  let rate = 15, secs = 0;
  // Replies that are over: their end arrived, or they were stopped or replaced (auto-listen waits for this).
  const over = new Set();
  // The feelings in a reply (speech.mjs cueFeel): [where it starts in characters, feeling], from the brain ahead of the
  // audio. Placed in time by how much of the reply has played (pauses for tools don't count) and how fast it talks.
  const feels = new Map();
  let sched = []; // the reply's chunks: [start, duration]
  const isOver = (x) => { over.add(x); if (over.size > 20) over.delete(over.values().next().value); };

  const ctx = () => {
    if (!ac) {
      // Fish sends 44.1 kHz; a context at the same rate avoids resampling every chunk (older WebKit can't set it).
      // Gemini's 24 kHz chunks say their own rate and are resampled as they play.
      try { ac = new AudioContext({ sampleRate: 44100, latencyHint: 'interactive' }); } catch { ac = new AudioContext({ latencyHint: 'interactive' }); }
      out = ac.createGain();
      meter = ac.createAnalyser(); meter.fftSize = 512; buf = new Float32Array(meter.fftSize);
      dsp = buildDsp(ac, out, meter);
      if (dsp) applyFx(false);
      meter.connect(ac.destination);
    }
    if (ac.state !== 'running') ac.resume().catch(() => {});
    return ac;
  };

  const pcm = (b64, rate) => {
    const raw = atob(b64), n = raw.length >> 1, f = new Float32Array(n);
    for (let i = 0; i < n; i++) { let v = raw.charCodeAt(2 * i) | (raw.charCodeAt(2 * i + 1) << 8); if (v > 32767) v -= 65536; f[i] = v / 32768; }
    const b = ac.createBuffer(1, Math.max(1, n), rate);
    b.getChannelData(0).set(f);
    return b;
  };

  const stop = () => {
    if (id) isOver(id);
    id = null; endAt = 0;
    if (!ac || !live.length) return;
    const t = ac.currentTime, old = live; live = [];
    out.gain.cancelScheduledValues(t); out.gain.setValueAtTime(out.gain.value, t); out.gain.linearRampToValueAtTime(0, t + 0.04);
    for (const s of old) { try { s.stop(t + 0.05); } catch { /* not started */ } }
  };

  const play = (m) => {
    const a = ctx();
    if (m.id !== id) { stop(); id = m.id; secs = 0; sched = []; if (!late) lead = Math.max(LEAD, lead * 0.75); late = false; }
    const b = pcm(m.pcm, m.rate || 44100), s = a.createBufferSource();
    s.buffer = b; s.connect(out);
    const now = a.currentTime;
    // A new reply fades in over 30 ms (a replaced reply's tail never plays at full level).
    if (!live.length) { out.gain.cancelScheduledValues(now); out.gain.setValueAtTime(0, now); out.gain.linearRampToValueAtTime(1, now + 0.03); }
    const gap = endAt ? now - endAt : 0; // > 0: what was queued has already played out
    let cushion = LEAD;
    if (ADAPT && gap > 0 && gap < JITTER) { late = true; lead = Math.min(MAX_LEAD, lead * 2); cushion = lead; }
    const at = Math.max(endAt, now + cushion);
    s.start(at); endAt = at + b.duration; secs += b.duration; sched.push([at, b.duration]);
    live.push(s);
    s.onended = () => { live = live.filter((x) => x !== s); };
  };

  R.voiceOut = {
    handle(m) {
      if (m.stop) return stop();
      if ('feel' in m) {
        if (!feels.has(m.id)) { feels.set(m.id, []); if (feels.size > 8) feels.delete(feels.keys().next().value); }
        feels.get(m.id).push([m.at ?? 0, m.feel]);
        return;
      }
      if (m.end) { // the last chunk is already scheduled
        isOver(m.id);
        if (m.id === id && m.chars > 20 && secs > 1) rate = Math.min(30, Math.max(8, rate * 0.6 + (m.chars / secs) * 0.4));
        return;
      }
      if (m.pcm) play(m);
    },
    playing: () => !!ac && ac.state === 'running' && live.length > 0 && ac.currentTime < endAt + 0.05,
    cps: () => rate,
    // The feeling in what's being said right now (null: none, or nothing playing).
    feel() {
      const list = feels.get(id);
      if (!list || !this.playing()) return null;
      const t = ac.currentTime;
      let played = 0;
      for (const [s, d] of sched) { if (t <= s) break; played += Math.min(d, t - s); }
      const at = played * rate;
      let f = null;
      for (const [c, x] of list) { if (c > at) break; f = x; }
      return f;
    },
    lead: () => lead,
    // That reply has nothing left to play: its end arrived (or it was stopped), and nothing is still sounding.
    finished(rid) { return !this.playing() && (!rid || over.has(rid)); },
    // Smoothed RMS, roughly 0 (quiet) to 1 (loud speech).
    level() {
      if (!this.playing()) return (lv = 0);
      meter.getFloatTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) sum += buf[i] * buf[i];
      const v = Math.min(1, Math.sqrt(sum / buf.length) * 4);
      return (lv += (v - lv) * (v > lv ? 0.5 : 0.15));
    },
    // The voice itself as it plays: the analyser's latest window of samples (-1..1), or null when silent. Shared
    // buffer, read it before the next call. For drawing a true waveform of what's being said (notch.js).
    samples() {
      if (!this.playing()) return null;
      meter.getFloatTimeDomainData(buf);
      return buf;
    },
    stop,
    setFx(mode) {
      if (!FX_MODES.has(mode)) return fxMode;
      fxMode = mode;
      applyFx(true);
      return fxMode;
    },
    fx: () => fxMode,
    // Make the audio context ahead of the first reply (host.js calls it when a request starts), so the first
    // chunk doesn't pay for creating it.
    warm() { try { ctx(); } catch { /* no audio */ } },
  };
})();
