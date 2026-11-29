# Holograms in Jarvis: what he draws at 2027 quality

Status: for the user's approval (29 Nov 2026). Approach A (port jarvis-live's hologram engine), building lanes 1–4 with
a new renderer, and the three decisions in "Decided by the user" were chosen by the user. A fresh builder read it; its
questions are answered here, the ones that were the builder's or mine marked "my call".

## Intent and the why

When the user asks Jarvis to show something ("a black hole", "a V8 running", "a beating heart"), what appears must
look like 2027, not "Windows 93 paint". The user's example: a request for a black hole must come out at least as good
as jarvis-live's three-view black hole sheet (`C:\lab\jarvis-live\sheet-bh.jpg`), which the user calls a floor, not a
goal. The black hole is one symptom; the user's standing order is to cure the illness, not the symptom.

### The illness (measured in the code, 29 Nov)

1. **The medium caps quality.** Every drawing ends as five teal LED levels in 3 px cells. A 3D model card renders grey
   Lambert shapes into 296×210 px, then dithers them into about 99×70 cells (`showcase/jarvis/ink3d.js`,
   `create(parts, w, h)`; the card is built in `showcase/jarvis/ink.js:1072`). No colour, light, material or glow.
2. **The vocabulary caps quality.** A depiction can only be said as boxes, spheres, cylinders, cones and tori with four
   motions (`draw.mjs` model mark). jarvis-live proved the same ceiling one level up: objects typed as lists of parts
   came out flat (a horse 3–6% as deep as wide, rated 1/10), while a program in a real modelling tool (the user's
   Blender script `C:\Users\ochak\Downloads\generate_s63tu4_cutaway.py`: a sectioned block, solved crank kinematics, a
   baked 720° four-stroke cycle) produces real objects.
3. **No memory of what worked.** Every request is made from nothing. In jarvis-live the same request scored 10/10, then
   1/10 from the next fresh attempt (`C:\lab\jarvis-live\backend\holograms\shaders.js`, header comment).
4. **No eyes on the result.** Jarvis's overlay windows are excluded from every capture (`main.rs:240`,
   `WDA_EXCLUDEFROMCAPTURE`), so neither Jarvis, the user's screenshots nor the builder can see what was drawn.
   jarvis-live's AI judge failed for the same reason: it graded flattering pictures, not what was on the user's screen.

jarvis-live's own renderer has a fifth limit this design must not port: found models lose their materials, textures
and animation and are redrawn as a see-through "light drawn in air" ghost (`src/holograms/real.ts:44-60` keeps only
position and normal; `material.ts` caps colours under the bloom threshold). The user's own S63 viewer shows the same
kind of file with PBR materials, image-based lighting (`RoomEnvironment` + PMREM) and ACES tone mapping, and it reads
as real metal.

## Goals

- Anything Jarvis depicts in 3D renders in full colour with physically based materials, image-based lighting,
  shadows, HDR, bloom, ACES tone mapping and automatic exposure, at the card's real pixel size.
- Four building lanes, tried in this order for each request:
  1. **The user's library**: looks the user rated 9 or 10 come back byte for byte for the same subject; looks rated
     1 to 3 are never shown again.
  2. **Real models**: found 3D models (NASA 3D Resources, Poly Haven, Poly Pizza, Sketchfab), shown as authored:
     their materials, textures and animations kept.
  3. **Code to 3D in Blender**: Jarvis writes a Blender Python program; Blender 5.3 (installed at
     `C:\Program Files\Blender Foundation\Blender 5.3`) runs it headless and exports a GLB, with baked animation; the
     card plays it.
  4. **Shaders**: GLSL for what has no surface (black holes, nebulae, fire, fields), through jarvis-live's shader part,
     sandbox trial and kill switch.
  Code-drawn kinds stay only for pure math (surface, solid, formula), beside the lanes. Real things (atoms,
  molecules, organs, the solar system, machines, the Earth) come only from lanes 2 to 4 (the user's ruling, below).
- The user's 1–10 score on every hologram is the only verdict on a look, and the memory of the library.
- Proof is taken from the pixels actually drawn on the user's card, never from a separate preview.
- Existing `model` cards render through the same new renderer, so old drawings improve too.

## Non-goals (v1)

- Replacing Jarvis's dot globe or any look. The sidekick's body is untouched.
- The Neural Map, the agent map, memory galaxy or any jarvis-live screen. Only the stage look that serves a single
  hologram (environment, bloom, colour grade) comes over.
- jarvis-live "experiences" (multi-view tours). Jarvis's own beats and deep cards already play the tour role; a
  hologram is a card inside them. (Builder's call to revisit after v1.)
- Lanes 5–8 from the conversation: local AI text-to-3D, path-traced stills / Blender turntable renders, Gaussian
  splats, image generation for backdrops. Each is a later step, measured on the same test set.
- Any cloud generation API.

## Anti-goals (a failure even if it technically works)

- **An AI judge that gates or grades taste.** The user ordered it removed from jarvis-live ("unwire the JUDGE function
  completely"). It passed looks the user rated 1 and scored the user's 10 at 7.
- **Showing a reference picture instead of a build** ("I DONT want u to give me the picture i want u to build me the
  picture in 3d"). A picture may sit next to a build, never replace it.
- **A second page or window that also speaks** ("it drives me crazy"). Everything draws inside Jarvis's own cards.
- **Ghost shading by default.** The hologram look (rim light, see-through) is an option per hologram, never forced.
- **Hardcoded subjects.** No black-hole (or any subject) special case in code. The library fills only from the user's
  scores; the first entries are the user's own ratings imported from jarvis-live.
- **Claims without proof.** "Done" means the user's scores on the test set say so, plus frames read back from the real
  card. No product code lives in scratch files; all of it is committed (test pages stay local, per AGENTS.md).
- **Silence while building.** A build that takes seconds is narrated (the card shows it is building, Jarvis keeps
  talking).

## Mistakes from jarvis-live this design blocks

Each line: what happened (from jarvis-live's event log `backend\vie_events.db`, `holo-ratings.jsonl`, `CHANGELOG.md`
and its memory notes), then the rule here.

| What went wrong | Rule in this design |
|---|---|
| Objects typed as part lists came out flat, rated 1 | Lane order puts real models and Blender programs before part lists; part lists gain blob/lathe/extrude from jarvis-live's `shape.ts` |
| The judge passed 1/10 looks, scored a 10 at 7, held back the user's own S63 engine six times | No judge. Only mechanical checks (below) and the user's score |
| "Another black hole" brought a fresh failing attempt | Library first; the same subject returns the rated look byte for byte |
| "There is nothing on my screen": a dead page, a stale bundle | The card reads back its own frame; a build stamp makes a stale bundle refuse to run and say so |
| Too dark ("did u draw ton618 in black") / too bright ("no details whatsoever") | Automatic exposure from measured luminance; "blank", "blown out" and "too dark" are measured failures |
| Labels as specks, camera far away | Labels drawn sharp and only on real parts; the camera fits the object |
| A rated black hole was locked facing the camera | Every hologram turns, tilts and zooms by drag and scroll |
| The sandbox timed the wait, not the shader (one pixel "11.8 ms") | The kill switch measures real frame time on the card |
| Idle at 119 fps, rendering while hidden; the NVIDIA setting lived in the registry and was lost | Render on demand (below); the GPU choice is made by the app, not the registry |
| "do not ever submit a hologram to me before u have seen it urself" | The maker looks at frames of its own build (same renderer, before it is shown) and may fix it, at most twice. That is self-review, not a judge: nothing else may hold a look back |

## Constraints

- Tauri 2, Windows first (the user's PC: Windows 11, Intel Iris Xe + NVIDIA RTX 3080 Ti Laptop 16 GB). macOS and
  Linux keep working; the Blender lane is available wherever Blender is found.
- The overlay page is plain scripts without a bundler (`showcase/desktop.html`). The renderer is bundled at build time
  into one file the page loads; nothing generated is committed.
- The overlay CSP is `null` (`tauri.conf.json`), so workers, blob URLs and WebAssembly work.
- The overlay window is transparent and click-through except where something is drawn (`set_hot`, `Jarvis.ptr`).
  Holograms render opaque inside their card's glass panel.
- AGENTS.md: every tool that touches files, commands, URLs or other apps goes through `showcase/tauri/sidecar/safety.mjs`,
  with a test for every rule. Commits follow `<emoji> [type] scope: subject`; CHANGELOG.md for every change.
- The sidecar's draw pipeline promises "No model-written code ever runs: the overlay only draws these structures"
  (`draw.mjs:4`). Lanes 3 and 4 run model-written code; how they are allowed is decided below.
- The user's own data in jarvis-live (`vie_events.db` key `holograms:shaders`, `holo-ratings.jsonl`) is read, never
  written. jarvis-live's code is taken from its **working tree**, not git HEAD (HEAD still contains the judge; the
  removal is uncommitted on branch `claude/project-thread-qillo6`).

## Approaches considered

- **A. Port jarvis-live's hologram engine into Jarvis's cards (chosen).** Keep its plumbing (plan format and checks,
  the shader part and sandbox, model sources, rating, controls), replace its renderer, add the Blender lane. Biggest
  of the three; the only one that cures all four parts of the illness inside Jarvis.
- **B. Connect Jarvis to jarvis-live as a service.** Cheapest, but Jarvis's own drawings stay 99×70 dots, two apps run
  with two voices, and it depends on an uncommitted tree that changes daily. Treats the symptom.
- **C. Rewrite Jarvis's renderer from scratch.** Fits Jarvis's style but relearns everything jarvis-live already paid
  for, and rated looks would not carry over byte for byte.

## The design

### Overview

```
user asks ─► chat model ─► find_hologram (library + real models) ─► draw { hologram mark }
                                                                        │
              sidecar: checks the plan, fetches assets, runs Blender ◄──┘
                                                                        │
              overlay: hologram stage inside a card ─► frames read back ─► mechanical checks
                                                                        │
              user's 1–10 score ─► library (9–10 kept, 1–3 rejected) ─► reaches the model with the next message
```

### Sidecar (`showcase/tauri/sidecar/`)

- **`holo/` (new)**: the ported, judge-free pure parts of jarvis-live:
  - plan checks (`manifest.ts` `checkManifest`, `shaderPart.ts`, `shape.ts`, `expr.ts`, `science.ts`) as plain JS or
    bundled TS, run in the sidecar so the overlay only ever receives checked plans;
  - the library (`backend/holograms/shaders.js` logic generalised from shaders to every look: a look is everything
    that draws it, so a changed look is a new one; 9–10 kept, 1–3 rejected, a later score replaces an earlier one);
  - real-model search and download (`backend/holograms/assets.js`, `polyhaven.js`, `polypizza.js`, `sketchfab.js`,
    no `relief.js` or `molecule.js`: the user's ruling, below) with the hosts allowlist from `assets.js`, size caps, files kept by content hash under
    `~/Jarvis/Data/holo/assets/`, source and licence recorded per file;
  - the Blender runner (below).
- **Tools**:
  - `find_hologram { subject }`: returns library looks for the subject (with their scores) and real-model candidates
    (name, source, licence, size, a thumbnail when the source has one). Asked first, as jarvis-live's agents asked the
    library first.
  - `draw` gains a `hologram` mark: `{ look }` (a library id), `{ asset }` (a found model id), `{ blender: script }`,
    or `{ plan }` (a jarvis-live plan kind: surface, solid, formula, or a scene of shader parts with lines, arrows and
    text). Plus `title`, `labels` (attached to named parts), `style: real | hologram`
    (real by default), and the card sizes the draw tool already has (`card_size`, `deep`).
  - The `model` mark is removed (the user's ruling, below): its hand-built boxes and spheres are what the user rated 0.
- **The lane order is enforced by the sidecar, not left to the model** (my call; jarvis-live checked its library in
  server code for the same reason). Before a fresh build is accepted, the sidecar matches the request's subject against
  the library (jarvis-live's word matching, `shaders.js`). A match shows the kept look. "Another", "new" and
  "different" are filler, as in jarvis-live, so "another black hole" brings back the kept one. A fresh build for a
  subject with a kept look happens only when the user's words ask for a new version or a change ("build a new one",
  "make it spin faster"); it is rated on its own and never replaces the kept look unless the user's score says so.
- **A look includes how it was rendered** (my call, so a rated look never changes behind the user's back). The library
  key holds the render profile beside the plan. Imported looks carry a "jarvis-live stage" profile reproducing what the
  user rated: fixed ACES exposure 1.05, UnrealBloom 0.9 / 0.55 / 0.62 (`createNeuralMap.ts:249-266`), the per-view
  `uGain` for single shader volumes (`build.ts:412-414`) and the ghost material for non-shader parts. New looks are
  rated under the new renderer and keep its profile id. Retuning the renderer's defaults never changes a rated look.
- **Library import: a one-off migration for this PC, not a feature of the shipped app** (my call). It reads, read-only,
  jarvis-live's `vie_events.db` (settings keys `holograms:shaders`, `holograms:saved`, `holograms:library:*`), its kept
  asset files (the GLBs behind rated `model` looks such as the horse and the S63) and `holo-ratings.jsonl`, and writes
  Jarvis's own library under `~/Jarvis/Data/holo/`. Rated shader looks are taken byte for byte with jarvis-live's
  `shaderPart.ts` wrapping. A rating whose plan cannot be found is listed in the import report and not imported (its
  pixels cannot be reproduced).

### The Blender lane

- The sidecar finds Blender (PATH, then the standard install folders) and runs
  `blender --background --factory-startup --python-exit-code 1 --python <wrapper>` in a fresh folder
  `~/Jarvis/Data/holo/builds/<id>/`, with no API keys in its environment, a time limit, and an output size limit.
- The wrapper runs the model's script, then exports one GLB (materials, animations) to the build folder. The model's
  script builds the scene with Blender's API; it never exports or writes files itself.
- Build output, errors and Blender's log come back to the model in plain words, so it can fix and rebuild.
- **How a build is allowed (decided by the user, 29 Nov): the Allow switch plus a guard, no yes per build.**
  - A build runs only while "Allow File Edits & Commands" is on; otherwise the lane is skipped and the model is told
    why in plain words.
  - Each build runs in its own fresh folder, with no API keys or tokens in its environment and a time limit.
  - A guard in `safety.mjs` (with tests, per AGENTS.md) refuses a script before it runs when it imports or reaches
    file, network or process modules (`os`, `sys`, `subprocess`, `socket`, `shutil`, `pathlib`, `urllib`, `http`,
    `ctypes`, `importlib`, …), uses `open`, `exec`, `eval`, `compile`, `__import__` or dunder access, or calls
    Blender's own file, script and add-on operators (saving or opening files, running script files, installing or
    enabling add-ons, changing preferences). The wrapper alone exports the GLB.
  - The guard raises the bar; it is not a sandbox. A determined script could get past it. The user accepted this.

### Shaders (lane 4)

- jarvis-live's shader part as is: GLSL inside a plan, trial-compiled in a worker before it is shown
  (`shaderTrial.ts`), wrapped with `uTime`, `uCamLocal`, `uGain`, `uReveal`, and taken off the card by the kill switch
  when frames stay slow (`build.ts:384-403`), never to come back.
- **Model-written shaders are allowed, sandboxed (decided by the user, 29 Nov).** A new shader runs only after it passes
  the worker trial, always under the kill switch; a killed shader is remembered and never shown again. `draw.mjs:4`'s
  promise is rewritten to say exactly this: the overlay draws checked structures, plus GLSL that passed the sandbox.
  The kill switch is measured live on the card before v1 is called done (jarvis-live never measured it).

### The renderer (overlay)

- **`showcase/holo/` (new source)**: the ported jarvis-live build code (`build.ts` scene parts, `real.ts` model loading,
  `science.ts`, the math kinds) on top of three.js, bundled by esbuild (already a sidecar
  devDependency) into `dist/jarvis/holo.js` by `showcase/tauri/build.sh`, with the Draco and meshopt decoders shipped
  beside it, never fetched. `desktop.html` loads it after `ink3d.js`.
- **One shared WebGL2 renderer for all hologram cards** (one context, so many cards never exhaust the browser's
  context limit), each card a stage with its own scene and camera, drawn into its card's rectangle.
- **Look**: PBR materials as authored; image-based lighting from a generated environment (PMREM, as the user's S63
  viewer does); soft shadows; HDR render target with bloom; ACES tone mapping; automatic exposure from the measured
  luminance of the last frames. `style: hologram` swaps in jarvis-live's holo material for that one hologram.
- **Controls**: drag turns and tilts, scroll zooms, a button row (pause, apart/together for multi-part or single
  volume shaders, reset view) and the rating row. The card's glass frame stays Jarvis teal; what is inside is full
  colour.
- **Render on demand**: full rate only while the card is visible and something moves (animation, drag, reveal);
  otherwise it stops on its last frame. A cap on live stages; the rest show their last frame as a still. Hidden
  overlay: nothing renders.
- **GPU**: the overlay should run on the NVIDIA GPU. Which GPU WebView2 picks today is not measured; the builder
  measures it (`WEBGL_debug_renderer_info`) and chooses the mechanism inside the app (e.g. WebView2 browser
  arguments), not the registry.
- **Build stamp**: the bundle carries the build's id; the sidecar compares it on connect, and a mismatch shows a plain
  error instead of drawing with old code.

### Eyes: frames and mechanical checks

- **Before it is shown**, the stage renders the hologram hidden (same renderer, same settings, same size) and reads back
  a few frames from set angles. Mechanical checks, all measured, none about taste:
  - it rendered (no error, no lost context);
  - not blank (enough non-background pixels);
  - not blown out and not too dark (luminance histogram);
  - frame time within budget;
  - labels sit on parts that exist.
  A failed check gives the maker the measurement and the frames; the maker may fix and rebuild at most twice; then the
  hologram is shown with a plain line saying what is wrong, never silently.
- **The maker must look before a fresh build is shown** (the user's own order: "do not ever submit a hologram to me
  before u have seen it urself"). A hologram from lanes 2–4 is staged hidden; `draw`'s result gives the maker the
  frames and the measurements; the maker then shows it or rebuilds, at most twice, and keeps talking meanwhile. A look
  from the user's library skips this step: the user has already seen and rated it. If the drawing model cannot read
  images, it gets the measurements only. Nothing else holds a look back.
- **The maker is the model the user picked for Drawing** (`route.mjs`, kind `draw`); Jarvis never swaps models on its own
  (commit e5ff76d). The acceptance run records which model made each item.
- **After it is shown**, a frame from the real card is kept with the user's score, so a score is always tied to the
  pixels the user saw. These frames are also how the builder proves a change works, since the overlay cannot be
  captured.

### Rating

- Every hologram card shows a 1–10 row, with the user's own words for the marks from jarvis-live's rating card
  (1 "absolute shit", 8 "acceptable for a five-year-old", 9 "moving in the right direction", 10 "congratulations").
- 9–10 keeps the look in the library for its subject; 1–3 rejects it everywhere; the score and any words reach the
  chat model with the user's next message.

### Proof and acceptance

- **Test set** (varied on purpose, so nothing is tuned to one subject): a black hole; a V8 engine running, cut away; a
  beating human heart; DNA being transcribed; a jet engine; the solar system with real orbits; a hurricane; caffeine;
  the Eiffel Tower; a galloping horse.
- **Done for v1** (my call, the user can change it): every item asked through Jarvis by voice or text, rated by the
  user on the card; none at 3 or below and at least 7 of 10 at 9 or above; each score tied to its read-back frame.
- **The acceptance run is made with the library switched off** (my call), so lanes 2–4 earn every score; otherwise the
  black hole, horse and V8 would pass from imported ratings by construction. A second check shows each imported 9–10
  look comes back pixel-identical under its profile.
- Unit tests for every pure part (plan checks, library rules, asset host rules, Blender runner with a fake Blender,
  mechanical checks on fixed images); safety tests for every new rule.
- A browser harness page that loads `holo.js` with test plans, so the renderer can be screenshotted outside the
  overlay. Per AGENTS.md it is a test page: kept local and listed in `.git/info/exclude`, never committed. Proof frames
  and scores stay under `~/Jarvis/Data/holo/`; the CHANGELOG records the scores and the frame file names.

## Decided by the user (29 Nov)

1. **Blender builds**: the Allow switch plus the guard, no yes per build (see "The Blender lane").
2. **Model-written shaders**: allowed, through the sandbox trial and the kill switch (see "Shaders").
3. **Model library keys**: Sketchfab and Poly Pizza answer only with the user's token (`assets.js:174-208`).
   jarvis-live's `.env` holds one of the two (checked by name only). The builder copies whatever is there, by name, into
   `~/Jarvis/.env`, never printing or logging a value; the user adds the missing one later. Without a token that source
   is skipped and the model is told so.

## Decided by the user (29 Nov, after the first renders)

4. **Real things are never drawn from code.** The user rated every ported procedural render 0 except the Möbius
   strip. Real things come only from real models, Blender builds and shaders; code-drawn kinds stay for pure math
   (surface, solid, formula). The plan check refuses atom, molecule, heart, solar, physics, protein and globe, and
   every hand-built part, with a message naming the three lanes. The draw tool's `model` mark goes with them, and
   real-model search keeps only model sources (no protein, molecule or terrain builders).
5. **First scores** (the rating sheet, 9/10 on each): the user's S63 engine on studio grey, three kept jarvis-live
   shader looks under Jarvis's glow (`real-v1`), and a shader look laid apart in three views. `real-v1` is frozen;
   a retune is a new profile, rated before it replaces it.

## Left to the builder

- File layout inside `showcase/holo/` and `sidecar/holo/`, TS vs JS for the ported pure parts, and the bundling
  details.
- Exact thresholds: time and size limits, live-stage cap, idle frame rate, exposure targets, histogram limits.
- Which math kinds are ported first, as long as all listed in the `hologram` mark work at the end of v1.
- The wording of the draw tool's description for the new mark, following the style of the existing one.
- Whether a long Blender build runs in the chat turn or as a background maker agent.
