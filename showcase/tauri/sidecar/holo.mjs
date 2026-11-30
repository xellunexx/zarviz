// Jarvis HoloStage sidecar controller: schemas, binary asset cache (~/Jarvis/Data/holo-assets/),
// multi-backend visual synthesis (Local GPU / ComfyUI / A1111 -> Gemini Imagen -> OpenAI Image ->
// Tripo3D / Meshy .glb -> Wikimedia reference fallback), and live runtime feedback/snapshot loop.
import { createHash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z } from 'zod';
import { DATA_DIR } from './datadir.mjs';
import { BLOCK, checkHoloAssetUrl, checkHoloCode, checkHoloLocalUrl } from './safety.mjs';

export const HOLO_PRESETS = ['gargantua', 'neuromap', 'turbofan', 'heart'];
export const HOLO_MODES = ['custom', 'neuromap', 'mechanics', 'media', 'glb'];
export const HOLO_STYLES = ['cinematic', 'hologram', 'xray', 'wireframe', 'pbr'];
export const HOLO_SIZES = ['floating', 'normal', 'large', 'full', 'small'];
const TONES = ['accent', 'teal', 'amber', 'coral', 'lilac', 'sky', 'lime', 'red', 'white'];
const MECH_SHAPES = ['group', 'box', 'sphere', 'cylinder', 'cone', 'torus', 'capsule', 'ring', 'icosahedron', 'gear', 'tube', 'lathe'];
const MECH_MOTIONS = ['spin', 'orbit', 'slide', 'piston', 'pulse', 'oscillate'];

const num = z.number();
const triple = z.array(num).length(3);
const pair = z.array(num).length(2);

// Flat schemas (no oneOf/anyOf/allOf, no string format) so every LLM provider + Gemini Live accepts them.
const MechMotion = z.object({
  do: z.enum(MECH_MOTIONS),
  axis: z.enum(['x', 'y', 'z']).optional(),
  around: triple.optional(),
  to: triple.optional(),
  secs: num.optional(),
  deg: num.optional(),
  amp: num.optional(),
  phase: num.optional(),
  dir: num.optional(),
});

// Two levels of explicit child nesting keep JSON schema strictly non-recursive for OpenAI/Gemini Live.
const MechLeaf = z.object({
  name: z.string().max(48).optional(),
  shape: z.enum(MECH_SHAPES),
  at: triple.optional(),
  size: triple.optional(),
  rot: triple.optional(),
  tone: z.enum(TONES).optional(),
  color: z.string().max(24).optional(),
  label: z.string().max(40).optional(),
  layer: z.string().max(24).optional(),
  glass: z.boolean().optional(),
  holo: z.boolean().optional(),
  opacity: num.optional(),
  metalness: num.optional(),
  roughness: num.optional(),
  emissive: num.optional(),
  teeth: z.number().int().optional(),
  hole: num.optional(),
  radius: num.optional(),
  topRadius: num.optional(),
  bottomRadius: num.optional(),
  tube: num.optional(),
  points: z.array(triple).max(40).optional(),
  profile: z.array(pair).max(32).optional(),
  closed: z.boolean().optional(),
  motion: MechMotion.optional(),
});

const MechPart = MechLeaf.extend({
  children: z.array(MechLeaf).max(32).optional(),
});

const NeuroNode = z.object({
  id: z.string().min(1).max(32),
  label: z.string().min(1).max(60),
  detail: z.string().max(120).optional(),
  tone: z.enum(TONES).optional(),
  size: num.optional(),
  hub: z.boolean().optional(),
  at: triple.optional(),
});

const NeuroLink = z.object({
  from: z.string().min(1).max(32),
  to: z.string().min(1).max(32),
  label: z.string().max(40).optional(),
  tone: z.enum(TONES).optional(),
  strength: num.optional(),
  bidirectional: z.boolean().optional(),
});

export const HoloSpawnArgs = z.object({
  title: z.string().min(1).max(80).optional(),
  say: z.string().max(240).optional(),
  preset: z.enum(HOLO_PRESETS).optional(),
  mode: z.enum(HOLO_MODES).optional(),
  style: z.enum(HOLO_STYLES).optional(),
  size: z.enum(HOLO_SIZES).optional(),
  backdrop: z.enum(['transparent', 'void']).optional(),
  pin: z.boolean().optional(),
  verify: z.boolean().optional(),
  bloom: z.boolean().optional(),
  bloomStrength: num.optional(),
  explode: num.optional(),
  slice: z.object({ axis: z.enum(['x', 'y', 'z']).optional(), level: num }).optional(),
  // mode: 'custom' — full creative Three.js + GLSL + Holo.physics JS module (runs in opaque sandbox)
  code: z.string().max(48_000).optional(),
  // mode: 'neuromap' — 3D fluid force-directed neural graph
  nodes: z.array(NeuroNode).max(64).optional(),
  links: z.array(NeuroLink).max(140).optional(),
  // mode: 'mechanics' — hierarchical mechanical / anatomical assembly + fluid particle flows
  parts: z.array(MechPart).max(60).optional(),
  flows: z.array(z.object({
    points: z.array(triple).min(2).max(40),
    tone: z.enum(TONES).optional(),
    count: z.number().int().optional(),
    size: num.optional(),
    speed: num.optional(),
    closed: z.boolean().optional(),
  })).max(16).optional(),
  // mode: 'media' — generate an image (e.g. character/scene) or render a URL as a 2.5D depth hologram
  prompt: z.string().max(800).optional(),
  url: z.string().max(2000).optional(),
  depth: num.optional(),
  key_bg: z.boolean().optional(),
  // mode: 'glb' — load a public .glb URL or synthesize a 3D mesh from prompt/image (when 3D backend is configured)
  glb_url: z.string().max(2000).optional(),
  generate_3d: z.boolean().optional(),
});

export const HoloUpdateArgs = z.object({
  title: z.string().max(80).optional(),
  say: z.string().max(240).optional(),
  style: z.enum(HOLO_STYLES).optional(),
  size: z.enum(HOLO_SIZES).optional(),
  floating: z.boolean().optional(),
  pin: z.boolean().optional(),
  explode: num.optional(),
  slice: z.object({ axis: z.enum(['x', 'y', 'z']).optional(), level: num }).optional(),
  paused: z.boolean().optional(),
  autoRotate: z.boolean().optional(),
  bloomStrength: num.optional(),
  params: z.array(z.object({ name: z.string().min(1).max(40), number: num.optional(), bool: z.boolean().optional() })).max(20).optional(),
  camera: z.object({
    yaw: num.optional(),
    pitch: num.optional(),
    distance: num.optional(),
    pos: triple.optional(),
    target: triple.optional(),
    autoRotate: z.boolean().optional(),
    duration: num.optional(),
  }).optional(),
  add_nodes: z.array(NeuroNode).max(24).optional(),
  add_links: z.array(NeuroLink).max(60).optional(),
  focus_node: z.string().max(32).optional(),
  callouts: z.array(z.object({ text: z.string().min(1).max(60), at: triple, tone: z.enum(TONES).optional() })).max(16).optional(),
  close: z.boolean().optional(),
});

export const HoloInspectArgs = z.object({});

// ============================================================================
// Binary Asset Cache (~/Jarvis/Data/holo-assets/)
// ============================================================================
export const HOLO_ASSET_MAX_BYTES = 48 * 1024 * 1024;
const ALLOWED_EXT = new Set(['glb', 'gltf', 'png', 'jpg', 'jpeg', 'webp', 'mp4', 'webm']);
const MIME_BY_EXT = {
  glb: 'model/gltf-binary', gltf: 'model/gltf+json', png: 'image/png',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', mp4: 'video/mp4', webm: 'video/webm',
};
const EXT_BY_MIME = {
  'model/gltf-binary': 'glb', 'application/octet-stream': 'glb', 'model/gltf+json': 'gltf',
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/jpg': 'jpg', 'image/webp': 'webp',
  'video/mp4': 'mp4', 'video/webm': 'webm',
};

export const holoAssetsDir = (dataDir = DATA_DIR) => path.join(dataDir, 'holo-assets');

function sniffExt(buf, contentType = '', fallback = 'png') {
  if (buf.length >= 4 && buf.subarray(0, 4).toString('ascii') === 'glTF') return 'glb';
  if (buf.length >= 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpg';
  if (buf.length >= 12 && buf.subarray(0, 4).toString('ascii') === 'RIFF' && buf.subarray(8, 12).toString('ascii') === 'WEBP') return 'webp';
  if (buf.length >= 12 && buf.subarray(4, 8).toString('ascii') === 'ftyp') return 'mp4';
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) return 'webm';
  const cleanMime = String(contentType).split(';')[0].trim().toLowerCase();
  return EXT_BY_MIME[cleanMime] ?? fallback;
}

/** Saves a verified binary asset into ~/Jarvis/Data/holo-assets/<id> and prunes old entries. */
export async function saveHoloAsset(buf, ext, { dataDir = DATA_DIR, maxFiles = 60 } = {}) {
  const cleanExt = String(ext ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
  if (!ALLOWED_EXT.has(cleanExt)) throw new Error(`Unsupported holographic asset format: ${cleanExt}`);
  if (!Buffer.isBuffer(buf) || buf.length < 16 || buf.length > HOLO_ASSET_MAX_BYTES) {
    throw new Error('Holographic asset is empty or exceeds the 48 MB limit.');
  }
  const dir = holoAssetsDir(dataDir);
  await fs.mkdir(dir, { recursive: true });
  const hash = createHash('sha256').update(buf).digest('hex').slice(0, 20);
  const assetId = `h_${hash}.${cleanExt}`;
  const full = path.join(dir, assetId);
  await fs.writeFile(full, buf);

  // Best-effort cache pruning (keep newest `maxFiles`)
  try {
    const ents = await fs.readdir(dir);
    if (ents.length > maxFiles) {
      const stats = await Promise.all(ents.map(async (name) => ({ name, mt: (await fs.stat(path.join(dir, name)).catch(() => null))?.mtimeMs ?? 0 })));
      stats.sort((a, b) => b.mt - a.mt);
      for (const old of stats.slice(maxFiles)) await fs.unlink(path.join(dir, old.name)).catch(() => {});
    }
  } catch { /* ignore prune errors */ }

  return { assetId, file: full, mime: MIME_BY_EXT[cleanExt] || 'application/octet-stream', bytes: buf.length };
}

/** Downloads a public remote image, video, or .glb asset strictly through safety.mjs (every redirect checked). */
export async function fetchHoloAsset(url, { fetchImpl = fetch, checkUrlImpl = checkHoloAssetUrl, dataDir = DATA_DIR, expect = 'any', maxBytes = HOLO_ASSET_MAX_BYTES } = {}) {
  let at = String(url), res;
  for (let hop = 0; ; hop++) {
    const v = await checkUrlImpl(at);
    if (v.level === BLOCK) throw new Error(`Blocked for safety: ${v.reason}`);
    res = await fetchImpl(at, { headers: { 'user-agent': 'Jarvis-HoloStage' }, redirect: 'manual', signal: AbortSignal.timeout(25_000) });
    const next = res.status >= 300 && res.status < 400 && res.headers.get('location');
    if (!next) break;
    if (hop >= 4) throw new Error('Too many redirects while downloading holographic asset.');
    at = new URL(next, at).href;
  }
  if (!res.ok) throw new Error(`Asset download failed (${res.status} from ${new URL(at).hostname}).`);
  const len = Number(res.headers.get('content-length') ?? 0);
  if (len > maxBytes) throw new Error('That asset is larger than the 48 MB limit.');
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > maxBytes) throw new Error('That asset is larger than the 48 MB limit.');
  const ext = sniffExt(buf, res.headers.get('content-type') ?? '', expect === 'glb' ? 'glb' : 'png');
  if (expect === 'glb' && ext !== 'glb' && ext !== 'gltf') throw new Error('That URL did not return a valid binary .glb/.gltf 3D model.');
  const saved = await saveHoloAsset(buf, ext, { dataDir });
  // Small images also carry a dataUrl fallback so browser/dev mode without Tauri IPC works seamlessly
  const dataUrl = buf.length <= 2_500_000 && saved.mime.startsWith('image/')
    ? `data:${saved.mime};base64,${buf.toString('base64')}` : null;
  return { ...saved, dataUrl, source: new URL(at).hostname.replace(/^www\./, '') };
}

// ============================================================================
// Multi-Backend Visual Synthesis (Local GPU -> Gemini Imagen -> OpenAI -> Ref)
// ============================================================================
async function tryLocalImage(prompt, localUrl, fetchImpl) {
  const v = checkHoloLocalUrl(localUrl);
  if (v.level === BLOCK) throw new Error(v.reason);
  const base = localUrl.replace(/\/$/, '');
  // Automatic1111 / Forge / compatible local SD/Flux REST API
  const a1111 = await fetchImpl(`${base}/sdapi/v1/txt2img`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      prompt: `${prompt}, isolated centerpiece, dramatic volumetric rim lighting, dark studio background, ultra detailed`,
      negative_prompt: 'blurry, low quality, cropped, watermark, text',
      width: 1024, height: 1024, steps: 24, cfg_scale: 6.5,
    }),
    signal: AbortSignal.timeout(90_000),
  }).catch(() => null);
  if (a1111?.ok) {
    const j = await a1111.json().catch(() => null);
    const b64 = j?.images?.[0];
    if (b64) return { buf: Buffer.from(b64, 'base64'), ext: 'png', backend: 'local-gpu' };
  }
  // Custom lightweight Jarvis local generator bridge (`POST /generate` -> { image_base64, depth_base64?, glb_base64? })
  const custom = await fetchImpl(`${base}/generate`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ prompt }),
    signal: AbortSignal.timeout(120_000),
  }).catch(() => null);
  if (custom?.ok) {
    const j = await custom.json().catch(() => null);
    if (j?.glb_base64) return { buf: Buffer.from(j.glb_base64, 'base64'), ext: 'glb', backend: 'local-gpu-3d' };
    if (j?.image_base64) {
      return {
        buf: Buffer.from(j.image_base64, 'base64'),
        depthBuf: j.depth_base64 ? Buffer.from(j.depth_base64, 'base64') : null,
        ext: 'png',
        backend: 'local-gpu',
      };
    }
  }
  return null;
}

async function tryGeminiImage(prompt, apiKey, fetchImpl) {
  const styled = `${prompt}. Dramatic 3D centerpiece composition, sharp full figure/object centered on a clean pure-black studio void background with subtle cyan and warm rim lighting so it projects cleanly as a floating hologram.`;
  // 1. Gemini native image-generation model (works on standard AI Studio keys)
  for (const model of ['gemini-2.5-flash-image', 'gemini-2.0-flash-preview-image-generation']) {
    const r = await fetchImpl(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
      method: 'POST',
      headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
      body: JSON.stringify({
        contents: [{ parts: [{ text: styled }] }],
        generationConfig: { responseModalities: ['IMAGE', 'TEXT'] },
      }),
      signal: AbortSignal.timeout(45_000),
    }).catch(() => null);
    if (!r) continue;
    const j = await r.json().catch(() => null);
    const parts = j?.candidates?.[0]?.content?.parts ?? [];
    const imgPart = parts.find((p) => p.inlineData?.data);
    if (imgPart) {
      const ext = sniffExt(Buffer.from(imgPart.inlineData.data, 'base64'), imgPart.inlineData.mimeType || 'image/png');
      return { buf: Buffer.from(imgPart.inlineData.data, 'base64'), ext, backend: `gemini:${model}` };
    }
    const reason = j?.candidates?.[0]?.finishReason || j?.promptFeedback?.blockReason;
    if (reason && /SAFETY|IMAGE_SAFETY|PROHIBITED|RECITATION/i.test(String(reason))) {
      return { blocked: `Gemini image safety/IP filter refused this prompt (${reason}).` };
    }
  }
  // 2. Imagen 3 predict endpoint fallback
  const r2 = await fetchImpl('https://generativelanguage.googleapis.com/v1beta/models/imagen-3.0-generate-002:predict', {
    method: 'POST',
    headers: { 'x-goog-api-key': apiKey, 'content-type': 'application/json' },
    body: JSON.stringify({ instances: [{ prompt: styled }], parameters: { sampleCount: 1 } }),
    signal: AbortSignal.timeout(45_000),
  }).catch(() => null);
  if (r2?.ok) {
    const j2 = await r2.json().catch(() => null);
    const b64 = j2?.predictions?.[0]?.bytesBase64Encoded;
    if (b64) return { buf: Buffer.from(b64, 'base64'), ext: 'png', backend: 'gemini:imagen-3' };
  }
  return null;
}

async function tryOpenAIImage(prompt, apiKey, fetchImpl) {
  const styled = `${prompt}. Dramatic 3D centerpiece composition isolated on a clean transparent or pure-black background with volumetric rim lighting for a floating hologram.`;
  for (const [model, extra] of [['gpt-image-1', { background: 'transparent', size: '1024x1024' }], ['dall-e-3', { response_format: 'b64_json', size: '1024x1024' }]]) {
    const r = await fetchImpl('https://api.openai.com/v1/images/generations', {
      method: 'POST',
      headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model, prompt: styled, n: 1, ...extra }),
      signal: AbortSignal.timeout(50_000),
    }).catch(() => null);
    if (!r) continue;
    const j = await r.json().catch(() => null);
    const b64 = j?.data?.[0]?.b64_json;
    if (b64) return { buf: Buffer.from(b64, 'base64'), ext: 'png', backend: `openai:${model}` };
    const code = j?.error?.code || j?.error?.type;
    if (code && /content_policy|safety|moderation/i.test(String(code))) {
      return { blocked: `OpenAI image policy filter refused this prompt (${j?.error?.message || code}).` };
    }
  }
  return null;
}

async function tryTripo3D(prompt, apiKey, fetchImpl) {
  const r = await fetchImpl('https://api.tripo3d.ai/v2/openapi/task', {
    method: 'POST',
    headers: { authorization: `Bearer ${apiKey}`, 'content-type': 'application/json' },
    body: JSON.stringify({ type: 'text_to_model', prompt }),
    signal: AbortSignal.timeout(20_000),
  }).catch(() => null);
  if (!r?.ok) return null;
  const created = await r.json().catch(() => null);
  const taskId = created?.data?.task_id;
  if (!taskId) return null;
  for (let i = 0; i < 36; i++) {
    await new Promise((res) => setTimeout(res, 2500));
    const poll = await fetchImpl(`https://api.tripo3d.ai/v2/openapi/task/${encodeURIComponent(taskId)}`, {
      headers: { authorization: `Bearer ${apiKey}` },
      signal: AbortSignal.timeout(15_000),
    }).catch(() => null);
    if (!poll?.ok) continue;
    const pj = await poll.json().catch(() => null);
    const st = pj?.data?.status;
    if (st === 'success') {
      const glbUrl = pj?.data?.output?.model || pj?.data?.output?.pbr_model;
      if (glbUrl) return { glbUrl, backend: 'tripo3d' };
      return null;
    }
    if (st === 'failed' || st === 'cancelled') return null;
  }
  return null;
}

async function tryWikimediaFallback(prompt, { fetchImpl, dataDir }) {
  // Clean fallback for recognizable subjects (e.g. "Michael Jordan", "Saturn", "Human Brain") when no image-gen key is set
  const clean = String(prompt).replace(/\b(from|in|as|hologram|3d|render|generate|show|me|a|the|space jam|interstellar)\b/gi, ' ').replace(/\s+/g, ' ').trim();
  const query = clean || String(prompt).slice(0, 60);
  const searchUrl = `https://en.wikipedia.org/w/api.php?action=query&list=search&srsearch=${encodeURIComponent(query)}&srlimit=1&format=json`;
  const v = await checkHoloAssetUrl(searchUrl);
  if (v.level === BLOCK) return null;
  const r = await fetchImpl(searchUrl, { headers: { 'user-agent': 'Jarvis-HoloStage' }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
  if (!r?.ok) return null;
  const j = await r.json().catch(() => null);
  const title = j?.query?.search?.[0]?.title;
  if (!title) return null;
  const sumUrl = `https://en.wikipedia.org/api/rest_v1/page/summary/${encodeURIComponent(title.replace(/\s+/g, '_'))}`;
  const r2 = await fetchImpl(sumUrl, { headers: { 'user-agent': 'Jarvis-HoloStage' }, signal: AbortSignal.timeout(10_000) }).catch(() => null);
  if (!r2?.ok) return null;
  const s = await r2.json().catch(() => null);
  const imgUrl = s?.originalimage?.source || s?.thumbnail?.source;
  if (!imgUrl) return null;
  const asset = await fetchHoloAsset(imgUrl, { fetchImpl, dataDir });
  return { ...asset, backend: 'wikimedia-fallback', note: `Using Wikimedia reference for "${title}"` };
}

/** Synthesizes visual media (or true 3D .glb if requested & configured) across available backends. */
export async function synthesizeHoloMedia(prompt, {
  generate3d = false,
  getKeys = async () => ({}),
  fetchImpl = fetch,
  dataDir = DATA_DIR,
} = {}) {
  const keys = await getKeys();
  const blocks = [];

  // 1. Optional true Text-to-3D (.glb) path if requested & Tripo3D key configured
  if (generate3d && keys.tripo) {
    const t3 = await tryTripo3D(prompt, keys.tripo, fetchImpl);
    if (t3?.glbUrl) {
      const asset = await fetchHoloAsset(t3.glbUrl, { fetchImpl, dataDir, expect: 'glb' });
      return { kind: 'glb', ...asset, backend: t3.backend };
    }
  }

  // 2. Local Unrestricted GPU backend (ComfyUI / A1111 / custom local server — best for pop-culture / celebrity IP)
  if (keys.localUrl) {
    const loc = await tryLocalImage(prompt, keys.localUrl, fetchImpl);
    if (loc?.buf) {
      const saved = await saveHoloAsset(loc.buf, loc.ext, { dataDir });
      const depthSaved = loc.depthBuf ? await saveHoloAsset(loc.depthBuf, 'png', { dataDir }) : null;
      const dataUrl = saved.mime.startsWith('image/') && loc.buf.length <= 2_500_000 ? `data:${saved.mime};base64,${loc.buf.toString('base64')}` : null;
      const depthUrl = loc.depthBuf && loc.depthBuf.length <= 2_500_000 ? `data:image/png;base64,${loc.depthBuf.toString('base64')}` : null;
      return { kind: loc.ext === 'glb' ? 'glb' : 'media', ...saved, dataUrl, depthId: depthSaved?.assetId, depthUrl, backend: loc.backend };
    }
  }

  // 3. Gemini Native Image / Imagen 3
  if (keys.gemini) {
    const g = await tryGeminiImage(prompt, keys.gemini, fetchImpl);
    if (g?.buf) {
      const saved = await saveHoloAsset(g.buf, g.ext, { dataDir });
      const dataUrl = g.buf.length <= 2_500_000 ? `data:${saved.mime};base64,${g.buf.toString('base64')}` : null;
      return { kind: 'media', ...saved, dataUrl, backend: g.backend };
    }
    if (g?.blocked) blocks.push(g.blocked);
  }

  // 4. OpenAI gpt-image-1 / dall-e-3
  if (keys.openai) {
    const o = await tryOpenAIImage(prompt, keys.openai, fetchImpl);
    if (o?.buf) {
      const saved = await saveHoloAsset(o.buf, o.ext, { dataDir });
      const dataUrl = o.buf.length <= 2_500_000 ? `data:${saved.mime};base64,${o.buf.toString('base64')}` : null;
      return { kind: 'media', ...saved, dataUrl, backend: o.backend };
    }
    if (o?.blocked) blocks.push(o.blocked);
  }

  // 5. Public reference fallback (keeps the hologram stage useful even without image-gen keys or on celebrity blocks)
  const ref = await tryWikimediaFallback(prompt, { fetchImpl, dataDir }).catch(() => null);
  if (ref) {
    return { kind: 'media', ...ref, filterNotes: blocks };
  }

  const hint = blocks.length
    ? `${blocks.join(' ')} For unrestricted celebrity/IP generation, point JARVIS_HOLO_LOCAL_URL at a local GPU generator (e.g. http://127.0.0.1:7860) or generate a custom stylized 3D scene with mode="custom".`
    : 'No image generator key (Gemini or OpenAI) or local GPU server (JARVIS_HOLO_LOCAL_URL) is configured, and no reference image was found. You can still build a full interactive 3D scene directly with mode="custom" (Three.js + GLSL) or pass a public image/GLB URL.';
  throw new Error(hint);
}

// ============================================================================
// HoloStage Session Coordinator (bridges tools.mjs <-> desktop overlay)
// ============================================================================
export function createHolo({ ui, getKeys = async () => ({}), fetchImpl = fetch, dataDir = DATA_DIR } = {}) {
  let seq = 0;
  let active = null; // { id, title, mode, preset, style, params, parts }
  let pendingNotes = [];
  const readyWaiters = new Map();
  const snapWaiters = new Map();

  function settleReady(id, val) {
    const w = readyWaiters.get(id);
    if (w) { readyWaiters.delete(id); w(val); }
  }

  function waitReady(id, ms = 4500, signal) {
    return new Promise((resolve) => {
      const done = (v) => { clearTimeout(t); signal?.removeEventListener('abort', stop); readyWaiters.delete(id); resolve(v); };
      const stop = () => done({ ok: false, error: 'Stopped.' });
      const t = setTimeout(() => done({ ok: true, timedOut: true }), ms);
      signal?.addEventListener('abort', stop, { once: true });
      readyWaiters.set(id, done);
    });
  }

  function requestSnapshot(ms = 6000, signal) {
    if (!active) return Promise.resolve({ error: 'No hologram is currently open on screen.' });
    const reqId = `snap_${++seq}_${Date.now()}`;
    return new Promise((resolve) => {
      const done = (v) => { clearTimeout(t); signal?.removeEventListener('abort', stop); snapWaiters.delete(reqId); resolve(v); };
      const stop = () => done({ error: 'Stopped.' });
      const t = setTimeout(() => done({ error: 'Hologram snapshot timed out.' }), ms);
      signal?.addEventListener('abort', stop, { once: true });
      snapWaiters.set(reqId, done);
      ui({ kind: 'holo', op: 'snapshot', reqId });
    });
  }

  async function spawn(args, ctx) {
    const id = `holo_${++seq}`;
    let mode = args.mode || (args.preset ? null : args.code ? 'custom' : args.nodes?.length ? 'neuromap' : args.parts?.length ? 'mechanics' : args.glb_url ? 'glb' : args.prompt || args.url ? 'media' : null);
    const preset = args.preset || null;
    if (!preset && !mode) {
      throw new Error('Give a preset (gargantua, neuromap, turbofan, heart), mode="custom" with Three.js/GLSL code, nodes/links for a 3D neuromap, parts for mechanics, prompt/url for media, or glb_url for a 3D mesh.');
    }

    if (mode === 'custom') {
      const v = checkHoloCode(args.code);
      if (v.level === BLOCK) throw new Error(`Blocked for safety: ${v.reason}`);
    }

    const msg = {
      kind: 'holo',
      op: 'spawn',
      id,
      title: args.title || preset || mode || 'HoloStage',
      say: args.say || '',
      preset,
      mode,
      style: args.style || (preset === 'neuromap' || mode === 'neuromap' ? 'hologram' : 'cinematic'),
      size: args.size || (preset === 'gargantua' || mode === 'media' ? 'floating' : 'normal'),
      backdrop: args.backdrop || 'transparent',
      pin: args.pin !== false,
      bloom: args.bloom,
      bloomStrength: args.bloomStrength,
      explode: args.explode,
      slice: args.slice,
    };

    const metaNotes = [];

    if (mode === 'custom') {
      msg.code = args.code;
    } else if (mode === 'neuromap' || preset === 'neuromap') {
      msg.graph = { nodes: args.nodes, links: args.links };
    } else if (mode === 'mechanics') {
      if (!args.parts?.length) throw new Error('mode="mechanics" requires parts (hierarchical 3D parts list).');
      msg.assembly = { parts: args.parts, flows: args.flows };
    } else if (mode === 'glb') {
      if (args.glb_url) {
        const asset = await fetchHoloAsset(args.glb_url, { fetchImpl, dataDir, expect: 'glb' });
        msg.assetId = asset.assetId;
        msg.assetMime = asset.mime;
        metaNotes.push(`Loaded .glb (${Math.round(asset.bytes / 1024)} KB from ${asset.source}).`);
      } else if (args.prompt) {
        const synth = await synthesizeHoloMedia(args.prompt, { generate3d: true, getKeys, fetchImpl, dataDir });
        msg.mode = synth.kind;
        msg.assetId = synth.assetId;
        msg.assetMime = synth.mime;
        if (synth.kind === 'media') {
          msg.media = { src: synth.dataUrl || undefined, depthSrc: synth.depthUrl || undefined, depth: args.depth ?? 0.65, keyBg: args.key_bg !== false };
        }
        metaNotes.push(`Synthesized via ${synth.backend}${synth.note ? ` (${synth.note})` : ''}.`);
        if (synth.filterNotes?.length) metaNotes.push(synth.filterNotes.join(' '));
      } else {
        throw new Error('mode="glb" requires glb_url or prompt.');
      }
    } else if (mode === 'media') {
      if (args.url) {
        const asset = await fetchHoloAsset(args.url, { fetchImpl, dataDir });
        msg.assetId = asset.assetId;
        msg.assetMime = asset.mime;
        msg.media = { src: asset.dataUrl || undefined, depth: args.depth ?? 0.62, keyBg: args.key_bg !== false };
        metaNotes.push(`Loaded holographic media from ${asset.source}.`);
      } else if (args.prompt) {
        const synth = await synthesizeHoloMedia(args.prompt, { generate3d: !!args.generate_3d, getKeys, fetchImpl, dataDir });
        msg.mode = synth.kind;
        msg.assetId = synth.assetId;
        msg.assetMime = synth.mime;
        if (synth.kind === 'media') {
          msg.media = { src: synth.dataUrl || undefined, depthSrc: synth.depthUrl || undefined, depth: args.depth ?? 0.65, keyBg: args.key_bg !== false };
        }
        metaNotes.push(`Generated via ${synth.backend}${synth.note ? ` (${synth.note})` : ''}.`);
        if (synth.filterNotes?.length) metaNotes.push(synth.filterNotes.join(' '));
      } else {
        throw new Error('mode="media" requires prompt or url.');
      }
    }

    active = { id, title: msg.title, mode: msg.mode, preset: msg.preset, style: msg.style, params: [], parts: [] };
    const readyP = waitReady(id, 4500, ctx?.signal);
    ui(msg);

    const status = await readyP;
    if (status?.ok === false && status.error) {
      throw new Error(`Hologram render error (fix and re-spawn): ${status.error}`);
    }

    const paramList = active.params?.length ? ` Live params: ${active.params.map((p) => p.name).join(', ')}.` : '';
    const partList = active.parts?.length ? ` Parts: ${active.parts.slice(0, 12).join(', ')}.` : '';
    const summary = `Hologram "${msg.title}" is live on screen (${msg.preset || msg.mode}, ${msg.style}).${metaNotes.length ? ' ' + metaNotes.join(' ') : ''}${paramList}${partList} Use holo_update to adjust parameters, explode, slice, camera, or add neuromap nodes without regenerating.`;

    if (args.verify) {
      await new Promise((r) => setTimeout(r, 350));
      const snap = await requestSnapshot(6000, ctx?.signal);
      if (snap?.dataUrl && /^data:image\/png;base64,/.test(snap.dataUrl)) {
        return {
          content: [
            { type: 'text', text: `${summary} Attached is a live render snapshot from the WebGL stage — verify framing, lighting and visuals; call holo_update or holo_spawn if anything needs refinement.` },
            { type: 'image', mediaType: 'image/png', data: snap.dataUrl.slice('data:image/png;base64,'.length) },
          ],
        };
      }
    }
    return summary;
  }

  async function update(args) {
    if (args.close) {
      active = null;
      ui({ kind: 'holo', op: 'close' });
      return 'Closed the holographic stage.';
    }
    if (!active) throw new Error('No hologram is currently open on screen. Call holo_spawn first.');
    const paramsObj = {};
    for (const p of args.params ?? []) {
      if (p.number !== undefined) paramsObj[p.name] = p.number;
      else if (p.bool !== undefined) paramsObj[p.name] = p.bool;
    }
    const payload = {
      kind: 'holo',
      op: 'update',
      id: active.id,
      ...(args.title ? { title: args.title } : {}),
      ...(args.say != null ? { say: args.say } : {}),
      ...(args.style ? { style: args.style } : {}),
      ...(args.size ? { size: args.size } : {}),
      ...(typeof args.floating === 'boolean' ? { floating: args.floating } : {}),
      ...(typeof args.pin === 'boolean' ? { pin: args.pin } : {}),
      ...(typeof args.explode === 'number' ? { explode: args.explode } : {}),
      ...(args.slice ? { slice: args.slice } : {}),
      ...(typeof args.paused === 'boolean' ? { paused: args.paused } : {}),
      ...(typeof args.autoRotate === 'boolean' ? { autoRotate: args.autoRotate } : {}),
      ...(typeof args.bloomStrength === 'number' ? { bloomStrength: args.bloomStrength } : {}),
      ...(Object.keys(paramsObj).length ? { params: paramsObj } : {}),
      ...(args.camera ? { camera: args.camera } : {}),
      ...(args.add_nodes?.length ? { add_nodes: args.add_nodes } : {}),
      ...(args.add_links?.length ? { add_links: args.add_links } : {}),
      ...(args.focus_node ? { focus_node: args.focus_node } : {}),
      ...(args.callouts?.length ? { callouts: args.callouts } : {}),
    };
    if (args.style) active.style = args.style;
    if (args.title) active.title = args.title;
    ui(payload);
    return `Updated hologram "${active.title}".`;
  }

  async function inspect(_args, ctx) {
    if (!active) return 'No hologram is currently open on screen.';
    const snap = await requestSnapshot(6000, ctx?.signal);
    if (snap?.error) throw new Error(snap.error);
    const info = `Active hologram "${active.title}" (${active.preset || active.mode}, style: ${snap.state?.style || active.style}, explode: ${snap.state?.explode ?? 0}, paused: ${!!snap.state?.paused}). Params: ${JSON.stringify(snap.state?.params ?? {})}.`;
    if (snap?.dataUrl && /^data:image\/png;base64,/.test(snap.dataUrl)) {
      return {
        content: [
          { type: 'text', text: info },
          { type: 'image', mediaType: 'image/png', data: snap.dataUrl.slice('data:image/png;base64,'.length) },
        ],
      };
    }
    return info;
  }

  const events = {
    onMessage(m) {
      if (m.type === 'holo_ready') {
        if (active && (!m.id || m.id === active.id)) {
          active.params = m.params ?? [];
          active.parts = m.parts ?? [];
        }
        settleReady(m.id, { ok: true });
      } else if (m.type === 'holo_error') {
        settleReady(m.id, { ok: false, error: m.message || 'Unknown hologram error' });
      } else if (m.type === 'holo_snapshot') {
        const w = snapWaiters.get(m.reqId);
        if (w) { snapWaiters.delete(m.reqId); w(m); }
      } else if (m.type === 'holo_closed') {
        if (active && (!m.id || m.id === active.id)) active = null;
      } else if (m.type === 'holo_node_click') {
        pendingNotes.push(`They clicked neuromap node "${m.label}" (id: ${m.id})${m.detail ? ` — ${m.detail}` : ''}.`);
      } else if (m.type === 'holo_part_click') {
        pendingNotes.push(`They clicked 3D part "${m.name}" on the hologram.`);
      } else if (m.type === 'holo_glb_loaded') {
        if (active) active.parts = m.parts ?? [];
      }
    },
    /** Returns user interaction notes from the 3D holographic stage since last read (null if none). */
    note() {
      if (!pendingNotes.length) return null;
      const out = pendingNotes.slice(-4).join(' ');
      pendingNotes = [];
      return out;
    },
    clear() {
      active = null;
      pendingNotes = [];
      ui({ kind: 'holo', op: 'close' });
    },
    get active() { return active; },
  };

  return { spawn, update, inspect, events };
}
