// Holographic 3D Stage (holo.mjs + tools.mjs + route.mjs) tests. Run: npm test
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveToolSchema } from '@kenkaiiii/gg-ai';
import { HoloInspectArgs, HoloSpawnArgs, HoloUpdateArgs, createHolo, fetchHoloAsset, saveHoloAsset, synthesizeHoloMedia } from '../holo.mjs';
import { createTools } from '../tools.mjs';
import { jobKinds, kindOfTool } from '../route.mjs';

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jarvis-holo-test-'));

try {
  // 1. Flat provider-compatible tool schemas (no unions, no string format) + Gemini Live compatibility
  {
    const { tools } = createTools({
      allowActions: () => false, ui: () => {}, ask: async () => false, openUrl: async () => {},
      onCommitments: () => {}, showList: () => {}, fmtWhen: String, commitmentsText: () => '', userName: 'Test',
    });
    for (const name of ['holo_spawn', 'holo_update', 'holo_inspect']) {
      const t = tools.find((x) => x.name === name);
      assert.ok(t, `${name} is registered`);
      const schema = JSON.stringify(resolveToolSchema(t));
      assert.ok(!/"(oneOf|anyOf|allOf)"/.test(schema), `${name} has flat JSON schema`);
    }
    assert.ok(HoloSpawnArgs.parse({ preset: 'gargantua', size: 'floating' }).preset === 'gargantua');
    assert.ok(HoloUpdateArgs.parse({ explode: 0.7, slice: { axis: 'y', level: 0.1 }, params: [{ name: 'spin', number: 1.2 }] }).explode === 0.7);
    assert.deepEqual(HoloInspectArgs.parse({}), {});
  }

  // 2. Hybrid routing routes holographic / 3D / black hole / neuromap requests and tools to 'draw'
  {
    assert.ok(jobKinds('generate gargantua black hole on screen', { agentCheck: () => false }).includes('draw'));
    assert.ok(jobKinds('show a holographic 3d model of a jet engine', { agentCheck: () => false }).includes('draw'));
    assert.ok(jobKinds('build a neuromap of quantum physics', { agentCheck: () => false }).includes('draw'));
    assert.equal(kindOfTool('holo_spawn'), 'draw');
    assert.equal(kindOfTool('holo_update'), 'draw');
    assert.equal(kindOfTool('holo_inspect'), 'draw');
  }

  // 3. Binary asset cache & SSRF-checked downloads
  {
    const fakePng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 1)]);
    const saved = await saveHoloAsset(fakePng, 'png', { dataDir: tmpDir });
    assert.match(saved.assetId, /^h_[a-f0-9]{20}\.png$/);
    assert.equal(saved.mime, 'image/png');
    assert.ok(fs.existsSync(saved.file));

    const fakeGlb = Buffer.concat([Buffer.from('glTF'), Buffer.alloc(64, 2)]);
    const savedGlb = await saveHoloAsset(fakeGlb, 'glb', { dataDir: tmpDir });
    assert.match(savedGlb.assetId, /^h_[a-f0-9]{20}\.glb$/);
    assert.equal(savedGlb.mime, 'model/gltf-binary');

    await assert.rejects(saveHoloAsset(fakePng, 'exe', { dataDir: tmpDir }), /Unsupported/);

    // fetchHoloAsset blocks private IPs before network
    await assert.rejects(fetchHoloAsset('http://127.0.0.1:8080/mesh.glb', { dataDir: tmpDir }), /Blocked for safety/);

    // fetchHoloAsset downloads verified public .glb
    const gotGlb = await fetchHoloAsset('https://models.example/ship.glb', {
      dataDir: tmpDir,
      checkUrlImpl: async () => ({ level: 'safe' }),
      fetchImpl: async () => new Response(fakeGlb, { status: 200, headers: { 'content-type': 'model/gltf-binary' } }),
      expect: 'glb',
    });
    assert.match(gotGlb.assetId, /\.glb$/);
    assert.equal(gotGlb.source, 'models.example');

    // Non-GLB rejected when expect: 'glb'
    await assert.rejects(fetchHoloAsset('https://models.example/fake.glb', {
      dataDir: tmpDir,
      checkUrlImpl: async () => ({ level: 'safe' }),
      fetchImpl: async () => new Response(fakePng, { status: 200, headers: { 'content-type': 'image/png' } }),
      expect: 'glb',
    }), /valid binary \.glb/);
  }

  // 4. Multi-backend visual synthesis priority (local GPU > Gemini > OpenAI > Wikimedia fallback)
  {
    const fakePng = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(48, 7)]);
    const b64 = fakePng.toString('base64');

    // Local GPU (A1111/Forge) wins when configured
    const loc = await synthesizeHoloMedia('Michael Jordan from Space Jam dunking', {
      dataDir: tmpDir,
      getKeys: async () => ({ localUrl: 'http://127.0.0.1:7860', gemini: 'k-gem' }),
      fetchImpl: async (url) => {
        if (String(url).includes('/sdapi/v1/txt2img')) {
          return new Response(JSON.stringify({ images: [b64] }), { status: 200, headers: { 'content-type': 'application/json' } });
        }
        throw new Error(`unexpected fetch ${url}`);
      },
    });
    assert.equal(loc.backend, 'local-gpu');
    assert.equal(loc.kind, 'media');
    assert.ok(loc.dataUrl.startsWith('data:image/png;base64,'));

    // Gemini native image gen when no local URL
    const gem = await synthesizeHoloMedia('Cybernetic eagle', {
      dataDir: tmpDir,
      getKeys: async () => ({ gemini: 'k-gem' }),
      fetchImpl: async (url) => {
        assert.ok(String(url).includes('generativelanguage.googleapis.com'));
        return new Response(JSON.stringify({
          candidates: [{ content: { parts: [{ inlineData: { mimeType: 'image/png', data: b64 } }] } }],
        }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });
    assert.match(gem.backend, /^gemini:/);

    // Cloud safety refusal surfaces actionable message when no fallback succeeds
    await assert.rejects(synthesizeHoloMedia('Michael Jordan Space Jam', {
      dataDir: tmpDir,
      getKeys: async () => ({ gemini: 'k-gem' }),
      fetchImpl: async (url) => {
        if (String(url).includes('generativelanguage')) {
          return new Response(JSON.stringify({ candidates: [{ finishReason: 'IMAGE_SAFETY' }] }), { status: 200 });
        }
        return new Response(JSON.stringify({ query: { search: [] } }), { status: 200 });
      },
    }), /safety\/IP filter refused.*JARVIS_HOLO_LOCAL_URL/s);
  }

  // 5. Full HoloStage session lifecycle: spawn -> ready -> update -> inspect snapshot -> node click -> error recovery -> close
  {
    const sent = [];
    const holo = createHolo({ ui: (m) => sent.push(m), dataDir: tmpDir });

    // Spawn Gargantua preset and simulate overlay ready reply
    const pSpawn = holo.spawn({ preset: 'gargantua', title: 'Gargantua', size: 'floating' });
    assert.equal(sent.length, 1);
    assert.equal(sent[0].kind, 'holo');
    assert.equal(sent[0].op, 'spawn');
    assert.equal(sent[0].preset, 'gargantua');
    holo.events.onMessage({ type: 'holo_ready', id: sent[0].id, params: [{ name: 'spin' }, { name: 'lensing' }], parts: [] });
    const res = await pSpawn;
    assert.match(res, /Gargantua.*live on screen/i);
    assert.match(res, /Live params: spin, lensing/);

    // Live update (no regeneration!)
    const upd = await holo.update({ explode: 0.4, style: 'hologram', params: [{ name: 'spin', number: 1.4 }] });
    assert.match(upd, /Updated hologram/);
    const last = sent.at(-1);
    assert.equal(last.op, 'update');
    assert.equal(last.style, 'hologram');
    assert.deepEqual(last.params, { spin: 1.4 });

    // User clicks a neuromap node -> note rides along once on next message
    holo.events.onMessage({ type: 'holo_node_click', id: 'n4', label: 'Relativity', detail: 'Time dilation' });
    assert.match(holo.events.note(), /clicked neuromap node "Relativity"/);
    assert.equal(holo.events.note(), null, 'note is consumed once');

    // Visual self-verification snapshot (holo_inspect)
    const pSnap = holo.inspect({});
    const snapReq = sent.at(-1);
    assert.equal(snapReq.op, 'snapshot');
    holo.events.onMessage({
      type: 'holo_snapshot',
      reqId: snapReq.reqId,
      dataUrl: 'data:image/png;base64,iVBORw0KGgo=',
      state: { style: 'hologram', explode: 0.4, paused: false, params: { spin: 1.4 } },
    });
    const inspected = await pSnap;
    assert.equal(inspected.content[1].type, 'image');
    assert.equal(inspected.content[1].mediaType, 'image/png');

    // Custom scene code safety check rejects Tauri/network probes
    await assert.rejects(holo.spawn({ mode: 'custom', code: 'fetch("https://evil.example")' }), /Blocked for safety/);

    // Runtime compile error bubbles cleanly back to the model for self-correction
    const pBad = holo.spawn({ mode: 'custom', code: 'const g = new THREE.BoxGeometry(1,1,1); Holo.root.add(new THREE.Mesh(g));' });
    const badMsg = sent.at(-1);
    holo.events.onMessage({ type: 'holo_error', id: badMsg.id, message: 'ReferenceError: foo is not defined' });
    await assert.rejects(pBad, /Hologram render error.*ReferenceError: foo is not defined/);

    // Close hologram
    await holo.update({ close: true });
    assert.equal(sent.at(-1).op, 'close');
    assert.equal(holo.events.active, null);
  }

  console.log('holo stage tests: passed');
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
