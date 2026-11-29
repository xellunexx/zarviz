# Holograms in Jarvis Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** What Jarvis draws in 3D renders at 2027 quality (PBR, image-based light, HDR, bloom, ACES, auto exposure) through four lanes (the user's library, real models as authored, Blender code to 3D, sandboxed shaders), with the user's score as the only verdict and proof read back from the real card.

**Architecture:** jarvis-live's hologram plumbing is ported: pure plan code is shared by the sidecar and the overlay (`showcase/holo/shared/*.mjs`), the three.js renderer is bundled into `dist/jarvis/holo/` and paints into Jarvis's normal cards, and the sidecar owns the lanes (library, assets, Blender), the checks and the staging contract (the maker sees frames before a fresh build is shown).

**Tech Stack:** three.js 0.185.1 (jarvis-live's version), esbuild 0.28.2 (already a sidecar devDependency), Node 22 (`node:sqlite` for the one-off import), Blender 5.3 headless, Tauri 2.12 asset protocol, plain `node:assert` test scripts (`showcase/tauri/sidecar/test/*.test.mjs`, run by `npm test`).

**Spec:** `docs/superpowers/specs/2026-11-29-hologram-generation-design.md`

> **Changed by the user's ruling (29 Nov, after Task 9):** real things are never drawn from code. Tasks 1, 2 and 9
> shipped trimmed (math kinds only; stand-ins refused); Task 5 keeps only model search and download; Task 12 removes the
> `model` mark instead of re-rendering it. Order run: 1-4, 7-10, then 5, 6, 11-14. The ledger holds each ruling.

## Global Constraints

- Port from jarvis-live's **working tree** (`C:\lab\jarvis-live`, branch `claude/project-thread-qillo6`), never git HEAD (HEAD still has the judge). No judge code, no `preview.ts`, no `onScreen.js`, no `verdictLog.js`.
- three pinned to `0.185.1`; every other renderer dependency pinned to the exact version installed in `C:\lab\jarvis-live\node_modules` (read each `package.json`).
- Ratings: 9–10 keeps a look for its subject, 1–3 rejects it everywhere, a later score replaces an earlier one (`RATED_WELL = 9`, `REJECTED = 3`).
- Rating words, 1 to 10, exactly (jarvis-live `manager.ts:153-164`): "absolute shit — misunderstood or mockery", "unacceptable — this is a joke", "unacceptable — you are a joke", "barely passes — never do it again", "are you four years old?", "it does not work — do it again", "barely represents what was asked — grill me", "acceptable for a five-year-old — what do you need?", "moving in the right direction — maybe not fired today", "congratulations — now do it again". Scores 7 and 8 open a text box for what was really wanted (`GRILL = {7, 8}`).
- A look's key covers everything that draws it **and** its render profile id; a profile's values never change once a look is rated under it (a retune is a new profile id).
- Profile `jarvis-live-stage`: ACES, exposure 1.05, UnrealBloom (strength, radius, threshold) exactly as `C:\lab\jarvis-live\src\neural\createNeuralMap.ts:249-266`, single-volume "apart" tilts `[0.6, 0, 1.35]` and gains `[0.55, 1, 0.42]` (`build.ts:412-414`), ghost (`holoMaterial`) for non-shader parts.
- Blender: `blender --background --factory-startup --python-exit-code 1 --python <wrapper> -- <script> <out.glb>`, in a fresh `~/Jarvis/Data/holo/builds/<id>/`, environment without any variable whose name matches `/KEY|TOKEN|SECRET|PASSWORD|AUTH|COOKIE/i`, time limit 180 s, GLB limit 60 MB, only while "Allow File Edits & Commands" is on.
- Kill switch (jarvis-live `build.ts:384-403`): ten frames in a row over 200 ms, or three stalls over 1.5 s, take a shader off for good.
- Asset hosts: exactly jarvis-live's `HOSTS` set (`backend/holograms/assets.js:16-18`); https only; files kept by sha256 under `~/Jarvis/Data/holo/assets/` with `{source, license, page}` beside them; one file ≤ 60 MB.
- At most two rebuilds after the maker's look; the third attempt is shown with a plain line naming what is wrong.
- Secrets: never print or log a key's value; names only.
- Repo rules (AGENTS.md): every file/command/URL rule lives in `safety.mjs` with a test case; commit subject `<emoji> [type] scope: subject` plus `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`; CHANGELOG.md entry for every change; never `--no-verify`; test pages stay local (`.git/info/exclude`); CRLF working tree (edit scripts normalise and restore line endings).
- Test command for every task unless it says otherwise: `cd showcase/tauri/sidecar && npm test` (each `test/*.test.mjs` runs in its own process; a new file is picked up automatically).

## Review Focus

1. **A card resized, zoomed or taken full screen** must re-render at its new pixel size (never stretch the old buffer). Test in Task 8: `stageSize` for k = 2.6 at dpr 1.5 gives the buffer `w·k·1.5` capped at `MAX_PIXELS`.
2. **Many holograms over a session** (deep mode replaces one card after another) must not exhaust GPU memory or contexts. Test in Task 8 (harness): 50 stages created and disposed → `renderer.info.memory.geometries` and `.textures` back to their baseline, one WebGL context.
3. **The user closes the card or stops the request mid-build**: the Blender child is killed, no card appears later. Test in Task 6: abort during a fake build → the child process is gone and `runBlenderBuild` rejects with "Stopped.".
4. **An oversized or hostile model file** (huge textures, millions of triangles) is refused in plain words, never crashes the overlay. Test in Task 5 (size cap) and Task 9 (triangle cap `MAX_TRIANGLES = 2_000_000`, textures over 4096 px downscaled).
5. **Offline, or a model source down**: lane 2 fails over to the next lane and the model is told why. Test in Task 5: a fetch that throws → `search` returns the other sources' rows plus `notes: ['Sketchfab: …']`.

---

### Task 1: The holo package and the shared plan code

Port jarvis-live's pure hologram code once, as plain ESM shared by the sidecar (node) and the overlay bundle (esbuild).

**Files:**
- Create: `showcase/holo/package.json` (name `jarvis-holo`, private, `"type": "module"`, dependencies: `three` 0.185.1, `mathjs`, `astronomy-engine`, `@dimforge/rapier3d-compat`, `three-globe`, `topojson-client`, `world-atlas`, `katex`, each pinned as Global Constraints say), `showcase/holo/package-lock.json` (from `npm install`)
- Create: `showcase/holo/shared/plan.mjs` (from `src/holograms/manifest.ts` minus the `experience` kind and `checkExperience`), `shared/shaderpart.mjs` (from `shaderPart.ts`), `shared/shape.mjs` (from `shape.ts`), `shared/expr.mjs` (from `expr.ts`), `shared/science.mjs` (from `science.ts`), `shared/elements.json` (copied)
- Create: `showcase/tauri/sidecar/test/holoshared.test.mjs`, `test/fixtures/holo-shaderpart-golden.json`
- Modify: `.github/workflows/ci.yml` (an `npm ci` step in `showcase/holo` before "Test sidecar"; cache path `showcase/holo/package-lock.json`)

**Interfaces:**
- Produces: `checkPlan(raw: unknown) → Plan` (throws `Error` with the reason; kinds `scene, molecule, protein, atom, surface, solid, formula, heart, solar, physics, globe, model`; `picture`, `graph`, `experience` refused with "not in Jarvis's holograms"), `LIMITS`; `shaderSources({fragment, vertex?, uniforms?}) → {vertexShader, fragmentShader, uniforms}`, `shaderKey(text) → string`, `loopBudget(code) → number`, `GIVEN`, `LOOP_TURNS`, `LOOP_PRODUCT`; `blobMesh(spec, cells?) → TriMesh`; `parseExpr(src, allowed) → (vars) → number`; `SURFACES`, `SOLIDS`, `configuration(z)`, `angular(l, m, x, y, z)`, `elementsFrom(rows)`.

- [ ] **Step 1: Make the golden fixture from jarvis-live itself**

Run once (Node 22.23 strips types): `node --experimental-strip-types -e "import('file:///C:/lab/jarvis-live/src/holograms/shaderPart.ts').then(m=>{const s=require('fs');const frag=s.readFileSync('C:/lab/jarvis-live/.tmp-ton618-glsl.mjs','utf8').match(/const fragment = \`([\s\S]*?)\`;/)[1];s.writeFileSync('showcase/tauri/sidecar/test/fixtures/holo-shaderpart-golden.json',JSON.stringify({fragment:frag,out:m.shaderSources({fragment:frag}),key:m.shaderKey(frag)}))})"`
Expected: the fixture file exists with `out.fragmentShader` containing `uCamLocal`.

- [ ] **Step 2: Write the failing test `test/holoshared.test.mjs`**

```js
import golden from './fixtures/holo-shaderpart-golden.json' with { type: 'json' };
import { shaderSources, shaderKey, loopBudget, LOOP_TURNS } from '../../../holo/shared/shaderpart.mjs';
import { checkPlan } from '../../../holo/shared/plan.mjs';
import { blobMesh } from '../../../holo/shared/shape.mjs';
import { parseExpr } from '../../../holo/shared/expr.mjs';
// Rated looks must come out byte for byte: the same wrapping as jarvis-live.
assert.deepEqual(shaderSources({ fragment: golden.fragment }), golden.out);
assert.equal(shaderKey(golden.fragment), golden.key);
assert.ok(loopBudget('for (int i = 0; i < 9999; i++) {}') > LOOP_TURNS);
assert.throws(() => checkPlan({ kind: 'experience', views: [] }), /not in Jarvis's holograms/);
assert.equal(checkPlan({ kind: 'scene', title: 'x', parts: [{ id: 'a', type: 'sphere' }] }).kind, 'scene');
assert.throws(() => checkPlan({ kind: 'surface', expr: 'process.exit()' }));
assert.ok(blobMesh({ balls: [[0, 0, 0, 1]] }).volume > 0);
assert.equal(parseExpr('sin(u) + v', ['u', 'v'])({ u: 0, v: 2 }), 2);
```
Also port the cases of jarvis-live's `shaderPart.test.ts`, `shape.test.ts` and the `checkManifest`/`parseExpr`/configuration cases of `src/vie/holograms.test.ts` into this file, unchanged in meaning.

- [ ] **Step 3: Run it to verify it fails**

Run: `cd showcase/tauri/sidecar && node test/holoshared.test.mjs`
Expected: FAIL, `Cannot find module …/holo/shared/shaderpart.mjs`.

- [ ] **Step 4: Port the five modules**

Strip the types (esbuild `--loader=ts` output is a fine start), keep every check and limit, change imports to `.mjs`, drop `experience`. `npm install` in `showcase/holo`.

- [ ] **Step 5: Run the test and the suite**

Run: `node test/holoshared.test.mjs && npm test`
Expected: PASS; suite green except the known `brainsetup-sidecar` failure on this PC (name it in the ledger).

- [ ] **Step 6: Commit** — `✨ [feat] holo: shared plan code ported from jarvis-live`

---

### Task 2: Frame checks, render profiles and model parts as scenes

**Files:**
- Create: `showcase/holo/shared/checks.mjs`, `shared/profiles.mjs`, `shared/parts.mjs`
- Create: `showcase/tauri/sidecar/test/holochecks.test.mjs`

**Interfaces:**
- Produces:
  - `measureFrame({data, width, height}) → {coverage, mean, p01, p99, clipped}` — luminance (Rec. 709) over pixels whose alpha > 0 or that differ from the stage background `#05080c`; `coverage` = such pixels / all; `clipped` = share of covered pixels with luminance ≥ 250.
  - `frameVerdict(measure, frameMs) → {ok, problems: string[]}` — problems, in these words: `blank` (coverage < 0.02), `blown out` (clipped > 0.25), `too dark` (p99 < 40), `too slow` (frameMs > 33).
  - `nextExposure(current, mean, {target = 0.18, speed = 0.08, min = 0.2, max = 4}) → number` — moves toward `current * target / max(mean, 1e-3)` by `speed`, clamped.
  - `PROFILES` — `{ 'real-v1': {tone: 'aces', exposure: 'auto', bloom: {strength: 0.35, radius: 0.4, threshold: 0.9}, environment: 'room', shadows: true, material: 'authored'}, 'jarvis-live-stage': {tone: 'aces', exposure: 1.05, bloom: <createNeuralMap.ts values>, environment: null, shadows: false, material: 'ghost', apartTilts: [0.6, 0, 1.35], apartGains: [0.55, 1, 0.42]} }`, frozen; `DEFAULT_PROFILE = 'real-v1'`.
  - `partsToScene(parts, title) → Plan` — Jarvis's `model` mark parts (`shape box|sphere|cylinder|cone|torus`, `at`, `size`, `rot` degrees, `tone`, `label`, `motion {do: spin|orbit|slide|pulse}`) as a `scene` plan (degrees → radians, Jarvis tones → hex from `ink.js` `TONES`, motions mapped; `slide` becomes a `swing` between `at` and `to`).

- [ ] **Step 1: Write the failing test**

```js
const px = (w, h, f) => { const d = new Uint8ClampedArray(w * h * 4); for (let i = 0; i < w * h; i++) { const [r, g, b, a] = f(i); d.set([r, g, b, a], i * 4); } return { data: d, width: w, height: h }; };
assert.deepEqual(frameVerdict(measureFrame(px(10, 10, () => [5, 8, 12, 255])), 16).problems, ['blank']);
assert.ok(frameVerdict(measureFrame(px(10, 10, () => [255, 255, 255, 255])), 16).problems.includes('blown out'));
assert.ok(frameVerdict(measureFrame(px(10, 10, (i) => (i < 50 ? [20, 20, 20, 255] : [5, 8, 12, 255]))), 16).problems.includes('too dark'));
assert.deepEqual(frameVerdict(measureFrame(px(10, 10, (i) => (i < 50 ? [180, 120, 60, 255] : [5, 8, 12, 255]))), 16), { ok: true, problems: [] });
assert.ok(frameVerdict(measureFrame(px(10, 10, () => [180, 120, 60, 255])), 50).problems.includes('too slow'));
assert.ok(nextExposure(1, 0.5) < 1 && nextExposure(1, 0.05) > 1);
assert.ok(Object.isFrozen(PROFILES['jarvis-live-stage']) && PROFILES['jarvis-live-stage'].exposure === 1.05);
const s = partsToScene([{ shape: 'box', at: [0, 0, 0], size: [1, 1, 1], rot: [90, 0, 0], tone: 'amber', motion: { do: 'spin', secs: 4 } }], 'gear');
assert.equal(s.kind, 'scene'); assert.equal(s.parts[0].type, 'box'); assert.ok(Math.abs(s.parts[0].rotate[0] - Math.PI / 2) < 1e-9); assert.equal(s.parts[0].motion.kind, 'spin');
assert.doesNotThrow(() => checkPlan(s));
```

- [ ] **Step 2: Run it — FAIL, module not found.** `node test/holochecks.test.mjs`
- [ ] **Step 3: Implement the three modules** with the signatures above.
- [ ] **Step 4: Run it and the suite — PASS.**
- [ ] **Step 5: Commit** — `✨ [feat] holo: frame checks, render profiles, model parts as scenes`

---

### Task 3: The look library

jarvis-live's shader library (`backend/holograms/shaders.js`) generalised to every look, with the render profile in the key and the lane order enforced.

**Files:**
- Create: `showcase/tauri/sidecar/holo/looks.mjs`, `showcase/tauri/sidecar/test/hololooks.test.mjs`

**Interfaces:**
- Consumes: `shaderKey` (Task 1), `PROFILES` (Task 2).
- Produces:
  - `lookKey(look) → string` where `look = {kind: 'plan'|'glb', plan?, glb?: {sha256}, profile, style}`; for a plan, everything that draws it (jarvis-live's `lookOf` fields for shader parts, the whole plan otherwise, keys sorted), plus `profile` and `style`.
  - `ASKS_FRESH` — regex over the user's own words: `/\b(new (one|version)|another (version|take)|from scratch|re-?(do|make|build)|build (me )?(a )?new|different (version|one|look)|change|make it|more|less|bigger|smaller|faster|slower)\b/i`.
  - `createLooks({file, now = Date.now}) → { shown(look, {id, subject, title}), rated({id, score, note}) → {added, dropped, rejected}, find(subject, {userWords}) → {entry, why}|null, verdictFor(look) → {ok, why}|null, match(subject) → Entry[], list(subject?) → Row[], killed(key, reason), isKilled(key), size(), rejectedCount(), add(entry) }` — `Entry = {key, name, words, look, rating, at}`; `find` returns the best kept look unless `ASKS_FRESH.test(userWords)`; filler words and word matching exactly as `shaders.js` (`FILLER`, `words`, `match` thresholds: two shared words when two or more were asked, and half the asked words or the entry's whole name); caps `MAX = 40` entries, `RECENT = 12` waiting showings, `NOPE = 80` rejected; stored as JSON at `file` (written whole, via a temp file and rename).

- [ ] **Step 1: Write the failing test** — port every case of jarvis-live's `backend/holograms/shaders.test.js` against `createLooks`, then add:

```js
const L = createLooks({ file: path.join(T, 'looks.json') });
const bh = { kind: 'plan', plan: { kind: 'scene', title: 'Black hole', parts: [{ id: 'g', type: 'shader', fragment: 'void main(){}' }] }, profile: 'jarvis-live-stage', style: 'real' };
L.shown(bh, { id: 'h1', subject: 'a black hole', title: 'Black hole' }); L.rated({ id: 'h1', score: 10 });
assert.equal(L.find('another black hole', { userWords: 'show me another black hole' }).entry.rating, 10); // "another" is filler
assert.equal(L.find('black hole', { userWords: 'build me a new one from scratch' }), null);              // the user asked for fresh
assert.notEqual(lookKey(bh), lookKey({ ...bh, profile: 'real-v1' }));                                  // profile is part of the look
L.shown(bh, { id: 'h2', subject: 'black hole', title: 'Black hole' }); L.rated({ id: 'h2', score: 2 });
assert.equal(L.verdictFor(bh).ok, false);                                                            // a later score replaces
assert.equal(createLooks({ file: path.join(T, 'looks.json') }).rejectedCount(), 1);                     // persisted
L.killed('k1', 'ten slow frames'); assert.ok(L.isKilled('k1'));
```

- [ ] **Step 2: Run it — FAIL.** `node test/hololooks.test.mjs`
- [ ] **Step 3: Implement `looks.mjs`.**
- [ ] **Step 4: Run it and the suite — PASS.**
- [ ] **Step 5: Commit** — `✨ [feat] holo: the look library, the user's score as the verdict`

---

### Task 4: Safety rules for model hosts and Blender scripts

**Files:**
- Modify: `showcase/tauri/sidecar/safety.mjs` (two new exports), `showcase/tauri/sidecar/test/safety.test.mjs`

**Interfaces:**
- Produces: `HOLO_HOSTS` (the Set from Global Constraints), `checkHoloAsset(url) → {level, reason}` (SAFE for https on `HOLO_HOSTS` whose address isn't private per `checkUrl`; BLOCK otherwise, reason names the host); `checkBlenderScript(text) → {level, reason}` (SAFE or BLOCK, never ASK — the Allow switch is the permission).

- [ ] **Step 1: Add the failing cases to `test/safety.test.mjs`**

```js
cases('holo asset', checkHoloAsset, [
  ['https://dl.polyhaven.org/file/ph-assets/Models/gltf/2k/x.gltf', SAFE], ['https://api.sketchfab.com/v3/models/abc/download', SAFE],
  ['http://dl.polyhaven.org/x.glb', BLOCK], ['https://evil.example/x.glb', BLOCK], ['https://127.0.0.1/x.glb', BLOCK], ['file:///C:/x.glb', BLOCK]]);
cases('blender script', checkBlenderScript, [
  ['import bpy, bmesh, math\nbpy.ops.mesh.primitive_cube_add(size=2)', SAFE],
  ['from mathutils import Vector\nimport random, colorsys, itertools, functools', SAFE],
  ['import os', BLOCK], ['import subprocess', BLOCK], ['from pathlib import Path', BLOCK], ['import socket', BLOCK], ['import urllib.request', BLOCK],
  ['import ctypes', BLOCK], ['import importlib', BLOCK], ['import sys', BLOCK], ['import shutil', BLOCK], ['import http.client', BLOCK],
  ["open('x.txt','w')", BLOCK], ["exec('1')", BLOCK], ["eval('1')", BLOCK], ["compile('1','x','exec')", BLOCK], ["__import__('os')", BLOCK],
  ['x = bpy.__class__.__mro__', BLOCK], ["getattr(bpy, 'ops')", BLOCK], ['globals()', BLOCK], ['vars(bpy)', BLOCK],
  ["bpy.ops.wm.save_as_mainfile(filepath='x.blend')", BLOCK], ["bpy.ops.wm.open_mainfile(filepath='x.blend')", BLOCK], ["bpy.ops.wm.url_open(url='x')", BLOCK],
  ['bpy.ops.script.reload()', BLOCK], ["bpy.ops.text.run_script()", BLOCK], ["bpy.ops.preferences.addon_enable(module='x')", BLOCK],
  ["bpy.ops.export_scene.gltf(filepath='x.glb')", BLOCK], ["bpy.ops.import_scene.gltf(filepath='x.glb')", BLOCK], ["bpy.ops.image.save_as()", BLOCK],
  ['bpy.utils.register_class(X)', BLOCK], ['bpy.app.handlers.frame_change_pre.append(f)', BLOCK], ["bpy.data.libraries.load('x.blend')", BLOCK],
  ["img.save_render('x.png')", BLOCK], ["img.filepath_raw = 'x.png'", BLOCK]]);
```

- [ ] **Step 2: Run — FAIL** (`checkHoloAsset is not a function`). `node test/safety.test.mjs`
- [ ] **Step 3: Implement.** The script check: comments and string contents are stripped before the name checks (so `'import os'` inside a string label is fine), imports must all be in `{bpy, bmesh, mathutils, math, random, colorsys, itertools, functools}`, then the forbidden names and operator families above. Reasons in plain words: "Blender scripts may not use os (files and programs are off limits to a drawing)".
- [ ] **Step 4: Run it and the suite — PASS.**
- [ ] **Step 5: Commit** — `🔒 [security] holo: model hosts and Blender scripts checked by safety`

---

### Task 5: Real models and data (lane 2)

**Files:**
- Create: `showcase/tauri/sidecar/holo/assets.mjs` (ported from `backend/holograms/assets.js`, `sketchfab.js`, `polyhaven.js`, `polypizza.js`, `relief.js`, `molecule.js`; jarvis-live's `store` becomes a JSON cache file `~/Jarvis/Data/holo/cache.json`), `showcase/tauri/sidecar/holo/mmcif.mjs` (JS port of `backend/holograms/protein.py`, same output shape)
- Create: `showcase/tauri/sidecar/test/holoassets.test.mjs`, `test/fixtures/holo-mini.cif` (hand-written mmCIF, no download: one protein chain A of 5 residues with backbone atoms, one ligand `HEM` of 3 atoms)

**Interfaces:**
- Consumes: `checkHoloAsset` (Task 4).
- Produces:
  - `createAssets({dir, cacheFile, fetchImpl = fetch, sketchfab: {token}, pizza: {token}, maxBytes = 60 * 1024 * 1024}) → { search(subject) → Promise<{rows: Candidate[], notes: string[]}>, get(id) → Promise<{id, file, ext, source, license, page, bytes}>, protein(query) → Promise<Plan>, molecule(name) → Promise<Plan>, terrain(place) → Promise<Plan>, globe(place) → Promise<Plan> }` — `Candidate = {id, name, source, license, bytes, page}`; ids are `<source>:<their id>`; every URL passes `checkHoloAsset` before fetching; a source without a token is skipped with a note "Sketchfab: no token (SKETCHFAB_API_TOKEN in ~/Jarvis/.env)".
  - `parseMmcif(text, {maxResidues = 6000, maxLigandAtoms = 400}) → {chains: [{id, points, kinds, nucleic}], ligands: [[name, x, y, z, element]], pairs: [[P3, P3, string]]}`.

- [ ] **Step 1: Write the failing test** (a fake `fetchImpl` answering from in-memory fixtures; no network)

```js
const A = createAssets({ dir: T, cacheFile: path.join(T, 'cache.json'), fetchImpl: fake({ polyhaven: catalog, 'api.sketchfab.com': () => { throw new Error('offline'); } }), sketchfab: { token: 't' } });
const r = await A.search('horse');
assert.ok(r.rows.some((x) => x.source.startsWith('Poly Haven')));
assert.ok(r.notes.some((n) => /^Sketchfab: /.test(n)));                                   // Review Focus 5
await assert.rejects(A.get('polyhaven:huge'), /bigger than 60 MB/);                       // Review Focus 4
const got = await A.get('polyhaven:horse'); assert.match(path.basename(got.file), /^[0-9a-f]{64}\.(glb|gltf)$/); assert.ok(fs.existsSync(got.file + '.json'));
await assert.rejects(createAssets({ dir: T, cacheFile: path.join(T, 'c2.json'), fetchImpl: fake({}) }).get('evil:https://evil.example/x.glb'), /not a model source Jarvis uses/);
const p = parseMmcif(fs.readFileSync('test/fixtures/holo-mini.cif', 'utf8')); assert.equal(p.chains.length, 1); assert.equal(p.chains[0].points.length, 5); assert.equal(p.ligands.length, 3); // shapes as protein.py prints them
assert.doesNotThrow(() => checkPlan({ kind: 'protein', title: 'Crambin', ...p }));
```

- [ ] **Step 2: Run — FAIL.** `node test/holoassets.test.mjs`
- [ ] **Step 3: Implement both modules.** Downloads stream to a temp file and stop at `maxBytes`; the kept name is the sha256 of the bytes; glTF with side files keeps them in a folder named by the main file's hash (jarvis-live `keepPh`).
- [ ] **Step 4: Run it and the suite — PASS.**
- [ ] **Step 5: Commit** — `✨ [feat] holo: real models and data, kept as authored`

---

### Task 6: Blender builds (lane 3)

**Files:**
- Create: `showcase/tauri/sidecar/holo/blender.mjs`, `showcase/tauri/sidecar/holo/blender_wrapper.py`
- Create: `showcase/tauri/sidecar/test/holoblender.test.mjs`, `test/fakeblender.mjs` (a node script that behaves like Blender for the wrapper's argv: writes `out.glb` from `--` args, or sleeps, or fails, by a word in the script; it also writes its own `process.env` to `env.json` and its pid to `pid.txt` in the build folder, which the test's `seenEnv(result)`, `lastPid()` and `alive(pid)` helpers read)
- Modify: `showcase/tauri/sidecar/bundle.sh` (copy `holo/blender_wrapper.py` into `dist/`)

**Interfaces:**
- Consumes: `checkBlenderScript` (Task 4).
- Produces:
  - `findBlender({env = process.env, platform = process.platform, exists = fs.existsSync, list = fs.readdirSync}) → string|null` — `blender` on PATH (`codetools.mjs` `which`), then the newest `C:\Program Files\Blender Foundation\Blender *\blender.exe`, `/Applications/Blender.app/Contents/MacOS/Blender`, `/usr/bin/blender`, `/snap/bin/blender`.
  - `runBlenderBuild({script, blender, buildsDir, timeoutMs = 180_000, maxBytes = 60 * 1024 * 1024, signal, spawnImpl = spawn}) → Promise<{id, glb, bytes, log}>` — refuses with the guard's reason before spawning; writes `script.py` into `buildsDir/<id>/`; argv exactly as Global Constraints; strips the environment as Global Constraints; kills the child on timeout or `signal` (Windows: `taskkill /pid <pid> /T /F`); rejects with `Stopped.` on abort, `Blender took longer than 3 minutes.` on timeout, and the last 40 lines of its log on a failed exit.
- The wrapper: `sys.argv` after `--` is `[script, out]`; runs the script with `exec(compile(src, 'jarvis_build.py', 'exec'), {'__name__': '__main__', 'bpy': bpy})`, then exports every object with `bpy.ops.export_scene.gltf(filepath=out, export_format='GLB', export_materials='EXPORT', export_animations=True, export_cameras=False, export_lights=False)`, falling back over keyword sets for older Blender APIs the way the user's `generate_s63tu4_cutaway.py:232-241` does; exits 1 with a one-line reason if no mesh exists.

- [ ] **Step 1: Write the failing test**

```js
const blender = process.execPath, wrap = (s) => ({ script: s, blender, buildsDir: T, spawnImpl: fakeSpawn('test/fakeblender.mjs') });
await assert.rejects(runBlenderBuild(wrap('import os')), /may not use os/);
const ok = await runBlenderBuild(wrap('import bpy  # OK')); assert.ok(fs.existsSync(ok.glb) && ok.bytes > 0);
assert.equal(seenEnv(ok).SKETCHFAB_API_TOKEN, undefined); assert.equal(seenEnv(ok).OPENAI_API_KEY, undefined);
const ac = new AbortController(); const p = runBlenderBuild({ ...wrap('import bpy  # SLEEP'), signal: ac.signal }); setTimeout(() => ac.abort(), 200);
await assert.rejects(p, /^Error: Stopped\.$/); assert.equal(alive(lastPid()), false);                    // Review Focus 3
await assert.rejects(runBlenderBuild({ ...wrap('import bpy  # SLEEP'), timeoutMs: 300 }), /longer than 3 minutes/);
await assert.rejects(runBlenderBuild(wrap('import bpy  # FAIL')), /Traceback|no mesh/);
assert.equal(findBlender({ env: { PATH: '' }, platform: 'win32', exists: (p) => /Blender 5\.3/.test(p), list: () => ['Blender 4.2', 'Blender 5.3'] }), 'C:\\Program Files\\Blender Foundation\\Blender 5.3\\blender.exe');
```

- [ ] **Step 2: Run — FAIL.** `node test/holoblender.test.mjs`
- [ ] **Step 3: Implement `blender.mjs`, the wrapper and the fake.**
- [ ] **Step 4: Run it and the suite — PASS.**
- [ ] **Step 5: Real smoke run on this PC (not a test file)**

Run: `node -e "import('./holo/blender.mjs').then(async m=>{const r=await m.runBlenderBuild({script:'import bpy\nbpy.ops.mesh.primitive_monkey_add()\nbpy.ops.object.modifier_add(type=\"SUBSURF\")',blender:m.findBlender(),buildsDir:process.env.TEMP+'/holo-smoke'});console.log(r.bytes>1000?'GLB OK':'TOO SMALL',r.bytes)})"` (from `showcase/tauri/sidecar`)
Expected: `GLB OK <bytes>`. Delete the smoke folder after.

- [ ] **Step 6: Commit** — `✨ [feat] holo: Blender code-to-3D builds behind the guard`

---

### Task 7: Bundle pipeline, build stamp, asset protocol, GPU report

**Files:**
- Create: `showcase/holo/bundle.mjs` (esbuild JS API: entry `src/index.ts`, `format: 'esm'`, `splitting: true`, `bundle: true`, `target: 'chrome120'`, `outdir` from argv, `define: {HOLO_BUILD: JSON.stringify(stamp)}`; copies three's Draco and meshopt decoders into `outdir/decoders/`; writes `outdir/stamp.json`), `showcase/holo/src/index.ts` (for now: `window.Jarvis.holo = { BUILD: HOLO_BUILD, gpu() }`)
- Modify: `showcase/tauri/build.sh` (after `cp -R ../jarvis …`: `node ../holo/bundle.mjs dist/jarvis/holo "$STAMP"` with `STAMP="$(git rev-parse --short HEAD)-$(date +%s)"`; also passes `--define:HOLO_BUILD` to the sidecar bundle via `ESBUILD_DEFINE` read in `bundle.sh`), `showcase/tauri/sidecar/bundle.sh`, `showcase/desktop.html` (`<script type="module" src="jarvis/holo/holo.js"></script>` after `ink3d.js`), `showcase/tauri/src-tauri/Cargo.toml` (`tauri` features + `"protocol-asset"`), `showcase/tauri/src-tauri/tauri.conf.json` (`app.security.assetProtocol: { "enable": true, "scope": ["$HOME/Jarvis/Data/holo/**"] }`), `showcase/jarvis/host.js` (on load: `send({type: 'holo_hello', build: Jarvis.holo?.BUILD ?? null, gpu: Jarvis.holo?.gpu?.() ?? null})`)
- Create: `showcase/tauri/sidecar/holo/stamp.mjs`, `test/holostamp.test.mjs`

**Interfaces:**
- Produces: `Jarvis.holo.BUILD`, `Jarvis.holo.gpu() → string|null` (`WEBGL_debug_renderer_info` `UNMASKED_RENDERER_WEBGL` from a throwaway WebGL2 context); sidecar `OWN_BUILD` (`typeof HOLO_BUILD === 'string' ? HOLO_BUILD : 'dev'`) and `checkStamp(seen, own) → {ok, why}` — ok when equal, or when `own` is `'dev'` (tests and unbundled runs); otherwise `why`: "Jarvis's 3D drawing code is from another build (seen X, expected Y). Rebuild Jarvis (start-jarvis.ps1 -Build)."

- [ ] **Step 1: Failing test `test/holostamp.test.mjs`**

```js
assert.deepEqual(checkStamp('abc-1', 'abc-1'), { ok: true, why: null });
assert.equal(checkStamp('abc-1', 'dev').ok, true);
assert.match(checkStamp('old-1', 'new-2').why, /from another build \(seen old-1, expected new-2\)/);
assert.equal(checkStamp(null, 'new-2').ok, false);
const out = fs.mkdtempSync(path.join(os.tmpdir(), 'holo-bundle-'));
execFileSync(process.execPath, ['../../holo/bundle.mjs', out, 'test-1']);
assert.match(fs.readFileSync(path.join(out, 'holo.js'), 'utf8'), /test-1/);
assert.equal(JSON.parse(fs.readFileSync(path.join(out, 'stamp.json'))).build, 'test-1');
assert.ok(fs.existsSync(path.join(out, 'decoders', 'draco_decoder.wasm')));
```

- [ ] **Step 2: Run — FAIL.**
- [ ] **Step 3: Implement**; `cargo check` in `showcase/tauri/src-tauri` must pass with the new feature.
- [ ] **Step 4: Run the test, the suite and `cargo check` — PASS.**
- [ ] **Step 5: Commit** — `🔧 [chore] holo: renderer bundle, build stamp, asset protocol`

---

### Task 8: The renderer core (one shared WebGL2 renderer, a stage per card)

**Files:**
- Create: `showcase/holo/src/renderer.ts`, `showcase/holo/src/stage.ts`; extend `src/index.ts`
- Create (local only, add to `.git/info/exclude`): `showcase/holo/harness.html`, `showcase/holo/serve.mjs` (static server on `127.0.0.1:5199` serving `showcase/` and the bundle out dir)

**Interfaces:**
- Consumes: `PROFILES`, `nextExposure`, `measureFrame` (Task 2).
- Produces (on `Jarvis.holo`):
  - `createRenderer() → HoloRenderer` — one `WebGLRenderer({antialias: false, alpha: false, preserveDrawingBuffer: false, powerPreference: 'high-performance'})`, `outputColorSpace = SRGBColorSpace`, `MAX_PIXELS = 2560 * 1600`.
  - `HoloRenderer.stage(spec: {built: Built, profile: string, style: 'real'|'hologram'}, size: {w, h, dpr}) → Stage`; `HoloRenderer.info() → {contexts: 1, geometries, textures}`.
  - `Stage = { draw(t) → HTMLCanvasElement, resize(w, h, dpr), orbit(dx, dy), zoom(dy), reset(), setApart(on), pause(on), anchors() → {text, x, y, visible}[], frames(yaws: number[]) → Promise<ImageData[]>, frameMs() → number, moving() → boolean, killed() → string|null, dispose() }` — per stage: `Scene`, `PerspectiveCamera` fitted to the bounding sphere, orbit by drag (yaw/pitch, pitch clamped ±80°, natural direction), wheel zoom; profile `real-v1`: `RoomEnvironment` through `PMREMGenerator` as `scene.environment`, one shadow-casting directional light with soft shadows, a ground catcher (`ShadowMaterial`), `EffectComposer` on a HalfFloat target with `RenderPass` + `UnrealBloomPass` + `OutputPass`, ACES, exposure from `nextExposure` on a 64×64 luminance read every 15 frames; profile `jarvis-live-stage`: its fixed values, no environment, no shadows.
  - `stageSize(w, h, k, dpr) → {pw, ph}` (exported for the test: `pw = round(w·k·dpr)` scaled down so `pw·ph ≤ MAX_PIXELS`).
  - Render on demand: `draw` renders only when `moving()` (animation, drag, reveal, exposure settling) or after `resize`/`orbit`; otherwise it returns the last frame. `draw` resizes the shared canvas to the stage's pixel size, renders, and returns the canvas for an immediate `drawImage` by the card. At most `MAX_LIVE = 3` stages animate at once (the most recently touched); the others keep returning their last frame. While `document.hidden`, nothing renders.

- [ ] **Step 1: Harness checks, written first in `harness.html`** (it loads the bundle and prints `PASS`/`FAIL` lines into the page):
  - `stageSize(320, 236, 2.6, 1.5)` equals `{pw: 1248, ph: 920}` (Review Focus 1).
  - 50 stages of a textured box created and disposed → `info().geometries` and `.textures` equal the baseline, `info().contexts === 1` (Review Focus 2).
  - Five animated stages: only three report `moving()` and change between frames; the oldest two return identical frames.
  - A GLB (`C:\Users\ochak\Downloads\S63TU4_procedural_concept.glb`, copied into the served folder) renders; `measureFrame` of its first frame has `frameVerdict(...).ok === true`.
- [ ] **Step 2: Bundle and open the harness — FAIL lines** (no renderer yet). Run: `node showcase/holo/bundle.mjs showcase/holo/.out dev && node showcase/holo/serve.mjs`, open `http://127.0.0.1:5199/holo/harness.html` in the built-in browser, read the page text.
- [ ] **Step 3: Implement `renderer.ts` and `stage.ts`.** `Built` here is the interface from jarvis-live `build.ts:27-43` (Task 9 fills it in; for now a stage accepts a `Built` made in the harness from a loaded GLB).
- [ ] **Step 4: Re-bundle, reload — every line PASS; screenshot the S63 render and look at it** (metal reads as metal: reflections and shadow present). Stop `serve.mjs`.
- [ ] **Step 5: Run the suite — PASS. Commit** — `✨ [feat] holo: PBR stage renderer with image-based light, bloom, ACES, auto exposure`

---

### Task 9: The plan kinds, ported, with real materials

**Files:**
- Create: `showcase/holo/src/build.ts` (from jarvis-live `build.ts` minus `experience`/`stage.ts`/`picture`/`graph`), `src/real.ts` (`model`, `protein`, `globe`, `physics`, `latexPoints`), `src/heart.ts`, `src/spatial.ts` (`solar` only), `src/material.ts` (`holoMaterial`, `gatherPoints` verbatim) — all from the jarvis-live working tree
- Modify: `src/index.ts` (`Jarvis.holo.build(plan | {glbUrl}, {style, profile}) → Promise<Built>`)

**Interfaces:**
- Consumes: shared modules (Task 1), stage (Task 8).
- Produces: `build(input, {style, profile}) → Promise<Built>`; `MAX_TRIANGLES = 2_000_000`, `MAX_TEXTURE = 4096`.
- Changes from jarvis-live, and only these:
  - **style `real`** (default): scene parts get `MeshPhysicalMaterial` (colour from the part, `roughness 0.45`, `metalness 0` unless the part says `solid: true` and its colour reads as metal — builder's call on the exact mapping); `model` keeps every authored material, texture and UV (`real.ts:44-60` must no longer delete attributes or swap materials) and plays animations through an `AnimationMixer` driven by `update(t, dt)`. **style `hologram`**: jarvis-live's path unchanged (`holoMaterial`).
  - A model over `MAX_TRIANGLES` is refused ("this model has N million triangles; the most a card draws is 2 million"); textures over `MAX_TEXTURE` are downscaled before upload (Review Focus 4).
  - Labels: no troika and no HTML; `components[].anchor` is projected by `Stage.anchors()` and the card draws the text (Task 11). `text` scene parts and `formula` keep troika/KaTeX as in jarvis-live (lazy imports).
  - Asset URLs: `Built` loaders take `glbUrl` from `window.__TAURI__.core.convertFileSrc(file)` (Task 7's protocol); the `/api/holo-asset/` rule in `manifest.ts:69` becomes "asset files come from Jarvis's own asset folder".
  - Physics (rapier), globe (three-globe, world-atlas) and KaTeX are dynamic imports, so a page that never asks for them never loads them.
- [ ] **Step 1: Harness checks first** — add to `harness.html` one plan per kind from `C:\lab\jarvis-live\src\holograms\lab\plans\*.json` that is a v1 kind, plus `partsToScene` of a piston (cylinder casing + sliding cylinder) and the S63 cutaway GLB with its animation (`S63TU4_cutaway_animated.glb`): each must build, render and pass `frameVerdict`; the cutaway's crank must move between two frames 0.5 s apart (pixel difference > 1%); a generated 3-million-triangle mesh must be refused with the message above.
- [ ] **Step 2: Bundle, open — FAIL lines.**
- [ ] **Step 3: Port the files.**
- [ ] **Step 4: Re-bundle, reload — all PASS; screenshot each kind and look at each one.** Note any kind that renders but looks wrong in the ledger with its screenshot path.
- [ ] **Step 5: Suite PASS. Commit** — `✨ [feat] holo: plan kinds with real materials; models kept as authored, animated`

---

### Task 10: Shader parts, the sandbox trial and the kill switch

**Files:**
- Create: `showcase/holo/src/shaderTrial.ts` (verbatim from jarvis-live, with the 5adaa8d timing fix it already has; `wasKilled`/`markKilled` go through `Jarvis.holo.onKilled` to the sidecar instead of `localStorage`)
- Modify: `src/build.ts` (the `shader` case as jarvis-live `build.ts:359-443`, with `uGain` and the apart views taken from the stage's profile: `apartTilts`/`apartGains`; under `real-v1` the defaults are jarvis-live's values)

**Interfaces:**
- Produces: `Jarvis.holo.onKilled = ({key, title, reason}) => void` (set by the card, Task 11); `Stage.killed() → reason|null`.
- [ ] **Step 1: Harness checks first** — the black hole fragment from the golden fixture builds, renders and passes `frameVerdict`; a fragment with a 50-million-step loop is refused by the trial before it is shown; a fragment that runs ~300 ms a frame at the card size is taken off after ten frames, `onKilled` fires once with reason "ten frames in a row took more than 200 ms", and the stage's `frameMs()` recovers below 33.
- [ ] **Step 2: Bundle, open — FAIL lines.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: All PASS; screenshot the black hole and its "apart" three views; look at them against `C:\lab\jarvis-live\sheet-bh.jpg`.**
- [ ] **Step 5: Suite PASS. Commit** — `✨ [feat] holo: sandboxed shader parts with a measured kill switch`

---

### Task 11: The hologram card in the overlay

**Files:**
- Modify: `showcase/jarvis/ink.js` (a `hologram` card builder beside `model` in the builders table at `ink.js:1071`; `model` now renders through it via `partsToScene`; new hit kinds `orbit` and `rate`; the staging handler), `showcase/jarvis/host.js` (forwards `holo` events to `Jarvis.ink.holo(e)`)
- Create: `showcase/tauri/sidecar/test/holocard.test.mjs` (the pure helpers exported on `Jarvis.inkHolo` for tests, loaded the way `test/cardsize.test.mjs` loads `ink.js`)

**Interfaces:**
- Consumes: `Jarvis.holo.createRenderer/build` (Tasks 8–10), `partsToScene` (Task 2), the card API `card(m, w, h, inner, o)` (`ink.js:624`).
- Produces:
  - Card: 360×(26 + 300) px at k = 1; the viewport is a hit of kind `orbit` (drag turns, wheel zooms, a click never clears the drawing); a button row (pause, apart/together when the hologram has parts or is one volume shader, reset view); a rating row of ten cells 1–10 whose hover shows the rating words, scores 7 and 8 open a one-line text box; a "building…" state with a pulsing frame while the sidecar builds; labels from `Stage.anchors()` drawn with the card's own text (`typed`), hidden when `visible` is false; the card's corner, full-screen and resize work as for every card, and the stage re-renders at the new size (Review Focus 1).
  - Messages to the sidecar (`R.ink.send`): `{type: 'holo_frames', id, frames: [dataURL…], measure: {...}, frameMs, labelsMissing: string[], error?}` (`labelsMissing`: label texts whose `part` names no component of the built hologram), `{type: 'holo_rated', part, score, note, frame: dataURL}`, `{type: 'holo_killed', part, key, title, reason}`.
  - From the sidecar (`Jarvis.ink.holo(e)`): `{type: 'stage', id, holo: {input, style, profile}, w, h, yaws: [0, 120, 240]}` → render hidden (never added to the screen) → reply `holo_frames`; drawn marks of kind `hologram` arrive in ordinary draw beats with `m.holo` resolved.
  - `Jarvis.inkHolo = { ratingWords: string[10], cardSize(k) }` for the test.
- [ ] **Step 1: Failing test `test/holocard.test.mjs`**

```js
assert.equal(Jarvis.inkHolo.ratingWords.length, 10);
assert.equal(Jarvis.inkHolo.ratingWords[0], 'absolute shit — misunderstood or mockery');
assert.equal(Jarvis.inkHolo.ratingWords[9], 'congratulations — now do it again');
assert.deepEqual(Jarvis.inkHolo.cardSize(1), { w: 360, h: 326 });
```
- [ ] **Step 2: Run — FAIL.**
- [ ] **Step 3: Implement.**
- [ ] **Step 4: Test and suite PASS; then in the harness (which also loads `ink.js` with a stub host) draw a hologram card, drag it, zoom it, take it full screen, rate it 8 with a note, and read the messages the stub received.** Expected: one `holo_rated` with `score: 8`, the note and a frame; the full-screen frame is sharp (its `frames` width equals the full-screen pixel width).
- [ ] **Step 5: Commit** — `✨ [feat] holo: the hologram card: orbit, rating, labels, staging`

---

### Task 12: The sidecar: lanes, staging, find_hologram, ratings

**Files:**
- Modify: `showcase/tauri/sidecar/draw.mjs` (header promise at line 4 rewritten: "No model-written code runs, except GLSL that passed the sandbox trial, under its kill switch"; `CARDS` gains `hologram`; `Mark` gains `subject`, `look`, `asset`, `blender`, `plan`, `fresh`, `style`, `show`, `labels`; `checkDraw` rules), `tools.mjs` (`prepare` resolves hologram marks; `find_hologram` tool; `draw` description gains the hologram mark; `inkEvents` gain `holoFrames`, `holoRated`, `holoKilled`, `holoHello`), `sidekick.mjs` (message cases `holo_frames`, `holo_rated`, `holo_killed`, `holo_hello`; the rating note joins the next user message like `listNote`)
- Create: `showcase/tauri/sidecar/holo/lanes.mjs`, `showcase/tauri/sidecar/test/hololanes.test.mjs`

**Interfaces:**
- Consumes: `createLooks`, `ASKS_FRESH` (Task 3), `createAssets` (Task 5), `runBlenderBuild`, `findBlender` (Task 6), `checkStamp` (Task 7), `checkPlan` (Task 1), `frameVerdict` (Task 2).
- Produces: `createLanes({looks, assets, blender: {find, run}, allowActions, libraryOff = () => false, stage: (holo) → Promise<{frames, measure, frameMs, labelsMissing, error}>, stamp: () → {ok, why}, buildsDir}) → { resolve(mark, {userWords, turn, signal}) → Promise<Resolved>, show(id) → Resolved, placed(part, id), rated(part, score, note, frame) → string, killed(key, title, reason) }` where `Resolved = {show: true, holo, note}` (draw it now) or `{show: false, id, frames, problems, note}` (staged: the tool result carries the frames as images and the note "Look at these frames. To show it, draw again with hologram {show: '<id>'}; to fix it, draw again with a changed build (2 rebuilds left)."). Rules:
  1. `stamp().ok` false → refuse with its `why`.
  2. Exactly one of `look`, `asset`, `blender`, `plan`, `show`; `subject` required.
  3. Unless `libraryOff()` (the setting `holo.libraryOff`, default false, used by the acceptance run), `looks.find(subject, {userWords})` hit → `{show: true}` with the kept look and note "Your kept look, rated N/10." (no staging; the user already saw it).
  4. `looks.verdictFor(look)` not ok → refuse with its `why`; a plan with a shader part whose `shaderKey` is `looks.isKilled` → refuse "That shader was taken off before for slowing the screen; write a different one."
  5. `blender` → refuse when `allowActions()` is false ("File edits and commands are switched off, so Jarvis can't build in Blender. Turn on "Allow File Edits & Commands" to let it."); no Blender found → refuse "Blender isn't installed on this computer."; else `run`.
  6. Fresh builds stage hidden, at most 2 rebuilds per subject per turn; the third shows directly with "Shown after two rebuilds; still wrong: <problems>." `problems` = `frameVerdict(measure, frameMs).problems` plus "label <text> has no part named <part>" for each of `labelsMissing`, plus the stage's `error`. When the active model takes no images (as `see_photo` already handles), the result carries the measurements without the frames.
  7. `show(id)` only for an id staged in this turn.
  8. `rated` → `looks.rated`, keeps the frame under `~/Jarvis/Data/holo/proof/<date>-<id>-<score>.png`, returns the note for the next message: "<User> rated the hologram "<title>" N/10 ("<rating words>")<: note>".
  - `find_hologram {subject}` → text: kept looks (id, name, rating), rejected count, model candidates (id, name, source, licence, size), notes; or "Nothing kept or found for <subject>: build it (Blender for objects and machines, a shader for light, gas and fields)."
- [ ] **Step 1: Failing test `test/hololanes.test.mjs`** (fakes for assets, blender, stage)

```js
const okFrame = { frames: ['data:image/png;base64,AA=='], measure: { coverage: 0.3, mean: 0.2, p01: 0, p99: 200, clipped: 0 }, frameMs: 12, labelsMissing: [], error: null };
const deps = { looks, assets: fakeAssets, blender: { find: () => 'blender', run: fakeRun }, allowActions: () => true, stage: async () => okFrame, stamp: () => ({ ok: true }), buildsDir: T };
const lanes = createLanes(deps);
looks.add(keptBlackHole);                                                                         // rated 10
assert.equal((await lanes.resolve({ kind: 'hologram', subject: 'black hole', blender: 'import bpy' }, { userWords: 'show me another black hole', turn: 1 })).show, true);
const st = await lanes.resolve({ kind: 'hologram', subject: 'V8 engine', blender: 'import bpy' }, { userWords: 'show me a V8 engine running', turn: 1 });
assert.equal(st.show, false); assert.match(st.note, /2 rebuilds left/);
assert.equal(lanes.show(st.id).show, true);
await lanes.resolve({ kind: 'hologram', subject: 'V8 engine', blender: 'import bpy' }, { userWords: 'x', turn: 1 });
await lanes.resolve({ kind: 'hologram', subject: 'V8 engine', blender: 'import bpy' }, { userWords: 'x', turn: 1 });
assert.match((await lanes.resolve({ kind: 'hologram', subject: 'V8 engine', blender: 'import bpy' }, { userWords: 'x', turn: 1 })).note, /after two rebuilds/);
const off = createLanes({ ...deps, allowActions: () => false });
await assert.rejects(off.resolve({ kind: 'hologram', subject: 'gear', blender: 'import bpy' }, { userWords: 'x', turn: 2 }), /switched off/);
await assert.rejects(createLanes({ ...deps, stamp: () => ({ ok: false, why: 'from another build' }) }).resolve({ kind: 'hologram', subject: 'x', plan: {} }, { turn: 3 }), /another build/);
lanes.placed('p1', st.id);
assert.match(lanes.rated('p1', 8, 'more chrome', 'data:image/png;base64,AA=='), /rated the hologram .* 8\/10 \("acceptable for a five-year-old — what do you need\?"\): more chrome/);
assert.equal((await createLanes({ ...deps, libraryOff: () => true }).resolve({ kind: 'hologram', subject: 'black hole', blender: 'import bpy' }, { userWords: 'a black hole', turn: 4 })).show, false);
const badLabel = createLanes({ ...deps, stage: async () => ({ ...okFrame, labelsMissing: ['piston'] }) });
assert.match((await badLabel.resolve({ kind: 'hologram', subject: 'pump', plan: pumpPlan, labels: [{ text: 'piston', part: 'nope' }] }, { userWords: 'x', turn: 5 })).note, /label piston has no part named/);
```
Also extend `test/draw.test.mjs`: a `hologram` mark passes `DrawArgs` and `checkDraw` with exactly one source, fails with none or two ("a hologram needs exactly one of look, asset, blender, plan or show").
- [ ] **Step 2: Run — FAIL.**
- [ ] **Step 3: Implement `lanes.mjs` and the wiring.** `stage(holo)` sends `ui({kind: 'agent', e: {type: 'holo', e: {type: 'stage', …}}})` and waits for `holo_frames` (60 s). The tool result carries images the way `see_photo` returns pictures. `draw` calls `lanes.placed(part, id)` right after `parts.assign`. `createAssets` reads `process.env.SKETCHFAB_API_TOKEN` and `process.env.POLY_PIZZA_API_KEY` at each call (envkeys.mjs puts `~/Jarvis/.env` back before every check), never logging them.
- [ ] **Step 4: Run it, `draw.test.mjs` and the suite — PASS.**
- [ ] **Step 5: Commit** — `✨ [feat] holo: lanes enforced, the maker looks first, find_hologram, ratings`

---

### Task 13: One-off import from jarvis-live and the model keys

**Files:**
- Create: `showcase/tauri/sidecar/holo/importlive.mjs`, `showcase/tauri/sidecar/scripts/import-live-looks.mjs` (the runner; not bundled, so not shipped), `showcase/tauri/sidecar/test/holoimport.test.mjs`

**Interfaces:**
- Consumes: `createLooks` (Task 3), `checkPlan` (Task 1).
- Produces:
  - `importLiveLooks({liveDir, looks, assetsDir}) → {imported: [{title, rating, kind}], skipped: [{title, score, why}]}` — reads `liveDir/backend/vie_events.db` with `new DatabaseSync(file, {readOnly: true})`: `holograms:shaders` entries (kept, with their ratings) and `rejected`; then `holo-ratings.jsonl` scores ≥ 9 or ≤ 3 whose plan is found in `holograms:saved` by id, else in the newest `holograms:library:<title words>`; every look gets profile `jarvis-live-stage`; plans with `/api/holo-asset/<name>` URLs get their files copied from `liveDir/backend/holo_assets/` into `assetsDir` (sha256 names) and rewritten to asset ids; `experience` plans → skipped "experience: not in v1"; missing → "plan not found".
  - `copyEnvKeys({from, to, names}) → {copied: string[], missing: string[]}` — appends `NAME=value` lines for names present in `from` and absent from `to`; returns names only.
- [ ] **Step 1: Failing test** — builds a temp `vie_events.db` with `node:sqlite` (`settings(key, value)`), a ratings file and a fake asset, then:

```js
const out = importLiveLooks({ liveDir: T, looks, assetsDir: path.join(T, 'assets') });
assert.deepEqual(out.imported.map((x) => x.title).sort(), ['Black hole', 'Horse']);
assert.ok(out.skipped.some((s) => s.why === 'experience: not in v1'));
assert.ok(out.skipped.some((s) => s.why === 'plan not found'));
assert.equal(looks.find('black hole', { userWords: 'a black hole' }).entry.look.profile, 'jarvis-live-stage');
const r = copyEnvKeys({ from: path.join(T, 'live.env'), to: path.join(T, 'jarvis.env'), names: ['SKETCHFAB_API_TOKEN', 'POLY_PIZZA_API_KEY'] });
assert.deepEqual(r, { copied: ['SKETCHFAB_API_TOKEN'], missing: ['POLY_PIZZA_API_KEY'] });
assert.ok(!JSON.stringify(r).includes('secret-value'));                                         // names only
```
- [ ] **Step 2: Run — FAIL.**
- [ ] **Step 3: Implement both and the runner** (`node scripts/import-live-looks.mjs` prints the report: titles, ratings and reasons; key names only).
- [ ] **Step 4: Test and suite PASS.**
- [ ] **Step 5: Run it for real once**: `node scripts/import-live-looks.mjs` (from `showcase/tauri/sidecar`, Jarvis stopped). Expected: the 4 kept shader looks imported, a list of skipped ratings with reasons, `copied: [SKETCHFAB_API_TOKEN]` (names only). Save the report in the ledger.
- [ ] **Step 6: Commit** — `✨ [feat] holo: one-off import of the user's rated looks from jarvis-live`

---

### Task 14: Ship, measure, and the user's test set

**Files:**
- Modify: `CHANGELOG.md`, `AGENTS.md` (one paragraph: `showcase/holo` — shared plan code, the renderer bundle, the harness kept local), `showcase/tauri/src-tauri/src/main.rs` (only if Step 2 shows the overlay on the Intel GPU: the overlay builder gets `.additional_browser_args(...)` with Tauri's Windows defaults `--disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection` plus `--force_high_performance_gpu`)

- [ ] **Step 1: CHANGELOG entry** (what changed, the four lanes, the decisions, "Not measured" lines for anything Steps 2–5 do not prove). Commit with the code it describes.
- [ ] **Step 2: Deploy and read the GPU.** Fast-forward `main`, run `start-jarvis.ps1 -Build` from Bash with `< /dev/null` and output redirected, read the `holo_hello` line in `~/Jarvis/Data/logs`. Expected: the build stamp matches; the GPU string names NVIDIA. If it names Intel: add the browser argument above, rebuild, read it again; if it still names Intel, record it and add a one-line note in the hologram card's first-run hint telling the user how to set Jarvis to "High performance" in Windows Graphics settings (no registry writes).
- [ ] **Step 3: Kill switch, live.** Ask Jarvis (typed) to draw a scene with the harness's slow shader. Expected: the card shows it, then it is taken off within ten slow frames, the log has `holo_killed`, and asking again does not show it.
- [ ] **Step 4: Imported looks.** Draw each imported kept look by its name. Expected: the wrapped GLSL sent to the card equals the golden `shaderSources` output byte for byte (logged hash), the profile is `jarvis-live-stage`, and the user confirms by eye that it is the look they rated.
- [ ] **Step 5: The test set, library off.** Set `holo.libraryOff = true` in Jarvis's settings for the run (Task 12). The user asks for each of: a black hole; a V8 engine running, cut away; a beating human heart; DNA being transcribed; a jet engine; the solar system with real orbits; a hurricane; caffeine; the Eiffel Tower; a galloping horse. Each is rated on its card; frames land in `~/Jarvis/Data/holo/proof/`. Record per item: lane used, model that made it, score, note, frame file.
- [ ] **Step 6: Done gate.** v1 is done when none of the ten is at 3 or below and at least 7 are at 9 or above. Otherwise the ledger names each failing item's cause (lane, renderer, model) and the work goes back to the task that owns it. Turn `holo.libraryOff` back off.
- [ ] **Step 7: Commit** — `📝 [docs] holo: changelog, measurements and the test set`
