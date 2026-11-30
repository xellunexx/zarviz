// Stark acoustic voice DSP (showcase/jarvis/voice-out.js) & panel/sidecar wiring. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const voiceOutSrc = fs.readFileSync(new URL('../../../jarvis/voice-out.js', import.meta.url), 'utf8');
const hostSrc = fs.readFileSync(new URL('../../../jarvis/host.js', import.meta.url), 'utf8');
const panelSrc = fs.readFileSync(new URL('../../../panel/panel.js', import.meta.url), 'utf8');
const sidekickSrc = fs.readFileSync(new URL('../sidekick.mjs', import.meta.url), 'utf8');

const chunk = Buffer.alloc(4410 * 2).toString('base64');

function param(initial = 0) {
  const p = {
    value: initial,
    targets: [],
    cancelScheduledValues() {},
    setValueAtTime(v) { p.value = v; },
    linearRampToValueAtTime(v) { p.value = v; },
    setTargetAtTime(v, t, tc) { p.value = v; p.targets.push({ v, t, tc }); },
  };
  return p;
}

function makeRichRig() {
  const nodes = { gains: [], filters: [], comps: [], delays: [], edges: [] };
  const conn = (src) => (dst) => { nodes.edges.push([src, dst]); return dst; };

  class AudioContext {
    constructor() { this.state = 'running'; this.currentTime = 1.0; this.destination = { kind: 'dest' }; }
    resume() { return Promise.resolve(); }
    createGain() {
      const n = { kind: 'gain', gain: param(1) };
      n.connect = conn(n);
      nodes.gains.push(n);
      return n;
    }
    createBiquadFilter() {
      const n = { kind: 'biquad', type: 'lowpass', frequency: param(350), Q: param(1), gain: param(0) };
      n.connect = conn(n);
      nodes.filters.push(n);
      return n;
    }
    createDynamicsCompressor() {
      const n = { kind: 'comp', threshold: param(-24), knee: param(30), ratio: param(12), attack: param(0.003), release: param(0.25) };
      n.connect = conn(n);
      nodes.comps.push(n);
      return n;
    }
    createDelay(max) {
      const n = { kind: 'delay', max, delayTime: param(0) };
      n.connect = conn(n);
      nodes.delays.push(n);
      return n;
    }
    createAnalyser() {
      const n = { kind: 'analyser', fftSize: 512, getFloatTimeDomainData() {} };
      n.connect = conn(n);
      return n;
    }
    createBuffer(_c, n, rate) { return { duration: n / rate, getChannelData: () => new Float32Array(n) }; }
    createBufferSource() { return { connect() {}, stop() {}, start() {} }; }
  }

  const window = { Jarvis: {} };
  vm.runInNewContext(voiceOutSrc, { window, AudioContext, Float32Array, Math, Set, atob: (s) => Buffer.from(s, 'base64').toString('latin1') });
  return { out: window.Jarvis.voiceOut, nodes };
}

{ // Default mode is 'hud' and full Stark DSP graph is built cleanly on first audio
  const { out, nodes } = makeRichRig();
  assert.equal(out.fx(), 'hud');
  out.handle({ id: 'r1', rate: 44100, pcm: chunk });

  assert.equal(nodes.filters.length, 7, '5 EQ stages + 2 resonance band-limit filters');
  assert.equal(nodes.comps.length, 1, 'vocal dynamics compressor');
  assert.equal(nodes.delays.length, 2, 'dual asymmetric micro-resonance delays');

  // Verify Workshop HUD preset values
  const [hpf, lowMid, mid, pres, air, resHp, resLp] = nodes.filters;
  assert.equal(hpf.frequency.value, 95);
  assert.equal(lowMid.gain.value, -1.8);
  assert.equal(pres.frequency.value, 3300);
  assert.equal(air.type, 'highshelf');
  assert.equal(resHp.frequency.value, 650);
  assert.equal(resLp.frequency.value, 4600);
  assert.equal(nodes.delays[0].delayTime.value, 0.009);
  assert.equal(nodes.delays[1].delayTime.value, 0.015);
  // Dry bypass is 0, FX return is 1
  const [, dryPass, fxReturn] = nodes.gains;
  assert.equal(dryPass.gain.value, 0);
  assert.equal(fxReturn.gain.value, 1);

  // Switch live to Mk VII Helmet — uses smooth setTargetAtTime crossfade & updates frequencies
  assert.equal(out.setFx('helmet'), 'helmet');
  assert.equal(out.fx(), 'helmet');
  assert.equal(hpf.frequency.value, 160);
  assert.equal(mid.frequency.value, 1900);
  assert.equal(air.type, 'lowpass');
  assert.equal(air.frequency.value, 10500);
  assert.equal(nodes.delays[0].delayTime.value, 0.010);
  assert.ok(hpf.frequency.targets.length > 0, 'live switch smooths via setTargetAtTime');

  // Switch to 'off' — bypasses FX branch cleanly
  assert.equal(out.setFx('off'), 'off');
  assert.equal(dryPass.gain.value, 1);
  assert.equal(fxReturn.gain.value, 0);

  // Unknown modes are ignored without disturbing current mode
  assert.equal(out.setFx('robot_garbage'), 'off');
  assert.equal(out.fx(), 'off');
}

{ // Setting mode before AudioContext initializes applies on warm()
  const { out, nodes } = makeRichRig();
  out.setFx('helmet');
  assert.equal(out.fx(), 'helmet');
  out.warm();
  assert.equal(nodes.filters[0].frequency.value, 160);
}

{ // End-to-end wiring checks across host.js, sidekick.mjs, and panel.js
  assert.match(hostSrc, /m\.kind === 'voice_fx'/, 'host.js routes voice_fx messages to voiceOut');
  assert.match(sidekickSrc, /voiceFx:\s*'hud'/, 'sidekick.mjs defaults voiceFx to hud');
  assert.match(sidekickSrc, /voicefx_\(off\|hud\|helmet\)/, 'sidekick.mjs handles panel voicefx menu actions');
  assert.match(sidekickSrc, /kind:\s*'voice_fx'/, 'sidekick.mjs pushes voice_fx to overlay');
  assert.match(panelSrc, /Voice acoustic sheen/, 'panel.js exposes Voice acoustic sheen picker');
  assert.match(panelSrc, /voicefx_\$\{x\}/, 'panel.js dispatches voicefx actions');
}

console.log('voicefx tests: passed');
