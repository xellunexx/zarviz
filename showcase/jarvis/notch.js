// The notch capsule: the agent comes out of the top of the screen (a Mac's camera notch, where there is one) instead
// of popping up beside the cursor.
// A black capsule pours out of the notch (it starts exactly the notch's size, so it reads as the notch itself
// growing), spreads sideways with a little spring, and drops open when there's something to read. When the turn is
// over it folds back the same way and disappears into the notch. Inside: a small live JARVIS globe (jarvis.js, the
// same renderer as the sidekick), what it's doing, and the reply as it streams.
// Two styles (R.notch.style): 'drop' (the default) is a capsule that pours out of the notch like water, a liquid
// neck stretching and splitting off with a couple of droplets, floats just under the notch and plays with the cursor
// (the lens watches it, a click folds the reply away or opens it again), then rises back and melts
// into the notch the same way. 'spread' widens sideways out of the notch instead.
// The lens shows whichever look is picked (JARVIS's globe, a person, or Jarvis blob). While it speaks, a true
// waveform of its own voice (voice-out.js samples) runs in the status slot; while it listens, one that follows the mic.
// Screens without a notch get the same capsule hanging from the top edge, with nothing to hide in at rest.
// It can be dragged anywhere by its pill. Its look follows where it is: the notch shape at the top edge (when that is
// the style picked), the floating pill elsewhere, and against the left or right edge of the screen the pill stands
// upright along that edge with its output card beside it. Where it was left is still there after a restart.
// The overlay is click-through, so the host asks Jarvis.notchHit(x, y) whether the cursor is over it.
// API: Jarvis.notch.enabled (set by the host from the setting) .active .listen() .level(v) .heard(text) .think(text)
//      .tool(label) .text(chunk) .done({ speech }) .fail(message) .say(text) .prompt(question, choices, onChoose)
//      .close() .rect()
(() => {
  const R = window.Jarvis;
  if (typeof document === 'undefined' || !R) return;
  const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);

  // ---------- look ----------
  const INK = '#dcfff6', ACCENT = '#78ffe2';
  // The LED levels JARVIS is drawn in (12-sidekick.js), level 0 never drawn here: the capsule is the dark.
  const PAL = [null, 'rgb(14,92,96)', 'rgb(40,196,184)', 'rgb(120,255,226)', 'rgb(230,255,250)'];
  const L = PAL.length - 1;
  // Fillet where the capsule meets the top edge, flowing into the screen like the notch's own corners.
  const FILLET = 9;
  // Compact: the notch plus a wing either side for the globe and the status. Open: wide enough to read.
  const WING = 88, OPEN_W = 440, MAX_BODY = 7 * 20;
  // Drop: the pill's height, and how far below the notch it floats.
  // GAP is past the goo's reach, so the neck always breaks once the pill has settled.
  const DROP_ROW = 40, GAP = 15;
  // Side: dragged against the left or right edge of the screen, the pill stands upright along it. It docks when the
  // pointer dragging it comes within SNAP of an edge and lets go only past RELEASE, so it never flips back and forth
  // at the boundary. EDGE is the gap it keeps from the edge.
  const SNAP = 28, RELEASE = 96, EDGE = 6, SIDE_MIN = 180;
  // Where it was left (dragged anywhere, or docked) is kept under this key, so a restart finds it there.
  const POS_KEY = 'jarvis.capsule.pos';

  const css = `
.nc { --ink: ${INK}; --ink-2: rgba(220,255,246,.62); --ink-3: rgba(220,255,246,.38); --accent: ${ACCENT};
  --w: 180px; --h: 32px; --r: 0px; --f: ${FILLET}px;
  --y: 0px; --gl: .4; --gr: .4; --glow-a: #6fd6ff; --glow-b: #2a6bff;
  position: fixed; top: var(--y); left: 50%; z-index: 9; box-sizing: border-box; width: var(--w); height: var(--h);
  transform-origin: 50% 0;
  /* Centred by its left edge (the host sets it from var(--w)), never a percentage translate: WebKit freezes those at
     the size an animation started at, so it came out off-centre. Squash and hover scale are set by the frame loop for
     the same reason (no animation handed to the GPU). */ background: #000; color: var(--ink); border-radius: 0 0 var(--r) var(--r);
  font: 400 12.5px/20px "Martian Mono", "Jarvis Arabic", ui-monospace, Menlo, monospace;
  pointer-events: none; visibility: hidden; contain: layout style;
  transition: --w .46s cubic-bezier(.22, 1, .36, 1), --h .4s cubic-bezier(.22, 1, .36, 1), --r .4s cubic-bezier(.22, 1, .36, 1),
    top .6s cubic-bezier(.3, 1.35, .5, 1), box-shadow .35s ease, --glow-a .6s ease, --glow-b .6s ease; }
/* The size is animated through these (not width and height), so what's sized from them (the card, the glow's outline)
   follows the shape frame by frame. */
@property --w { syntax: '<length>'; inherits: true; initial-value: 180px; }
@property --h { syntax: '<length>'; inherits: true; initial-value: 32px; }
@property --r { syntax: '<length>'; inherits: true; initial-value: 0px; }
.nc.on { visibility: visible; opacity: var(--jarvis-opacity, 1); }
.nc.hot { pointer-events: auto; cursor: default; }
.nc.custom-pos, .nc.custom-pos .nc-body { transition: --w .28s cubic-bezier(.22, 1, .36, 1), --h .28s cubic-bezier(.22, 1, .36, 1), --r .28s ease, box-shadow .25s ease !important; }
.nc.flip-up.drop.full .nc-body { top: auto; bottom: calc(var(--row) + 8px); }
.nc-bhead { display: flex; align-items: center; gap: 6px; padding: 0 0 8px; margin-bottom: 6px; border-bottom: 1px solid rgba(120, 255, 226, .16); user-select: none; }
.nc-bdrag { flex: 1; min-width: 0; font-size: 10.5px; font-weight: 700; letter-spacing: .06em; text-transform: uppercase; color: var(--ink-2); cursor: grab; display: flex; align-items: center; gap: 6px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.nc-bdrag:active { cursor: grabbing; }
.nc-bbtn, .nc-rbtn { all: unset; box-sizing: border-box; height: 22px; padding: 0 8px; border-radius: 6px; font: 600 10.5px/1 "Martian Mono", ui-monospace, monospace; color: var(--ink-2); background: rgba(120, 255, 226, .08); border: 1px solid rgba(120, 255, 226, .22); cursor: pointer; display: inline-flex; align-items: center; justify-content: center; white-space: nowrap; transition: background .12s ease, color .12s ease, border-color .12s ease; }
.nc-bbtn:hover, .nc-rbtn:hover { background: rgba(120, 255, 226, .18); color: #fff; border-color: rgba(120, 255, 226, .45); }
.nc-bbtn[data-active="true"], .nc-rbtn[data-active="true"] { background: rgba(120, 255, 226, .24); color: var(--accent); border-color: var(--accent); }
.nc-bbtn[data-copied="true"] { background: var(--accent); color: #032722; border-color: var(--accent); }
.nc-bbtn.danger, .nc-rbtn.danger { color: #ffb4a8; border-color: rgba(255, 138, 120, .38); background: rgba(255, 106, 47, .12); }
.nc-bbtn.danger:hover, .nc-rbtn.danger:hover { background: rgba(255, 106, 47, .26); color: #fff; border-color: #ff8a78; }
.nc-bbtn.has-alert, .nc-rbtn.has-alert { color: #ffcf86; border-color: rgba(255, 207, 134, .75); background: rgba(255, 184, 77, .22); }
.nc-bbtn.has-alert[data-severity="error"], .nc-rbtn.has-alert[data-severity="error"] { color: #ffb4a8; border-color: rgba(255, 138, 120, .82); background: rgba(255, 106, 67, .26); }
.nc-bbtn.has-alert[data-severity="info"], .nc-rbtn.has-alert[data-severity="info"] { color: #78ffe2; border-color: rgba(120, 255, 226, .8); background: rgba(94, 242, 168, .22); }
.nc.has-alert { --glow-a: #ffcf86; --glow-b: #ff6a2f; box-shadow: 0 12px 32px rgba(0, 0, 0, .38), 0 0 0 1.5px rgba(255, 207, 134, .72), 0 0 16px rgba(255, 184, 77, .28); }
.nc.has-alert[data-alert-severity="error"] { --glow-a: #ff9c8a; --glow-b: #ff3b2f; box-shadow: 0 12px 32px rgba(0, 0, 0, .38), 0 0 0 1.5px rgba(255, 138, 120, .8), 0 0 16px rgba(255, 106, 67, .28); }
.nc.has-alert[data-alert-severity="info"] { --glow-a: #78ffe2; --glow-b: #28c4b8; box-shadow: 0 12px 32px rgba(0, 0, 0, .38), 0 0 0 1.5px rgba(120, 255, 226, .75), 0 0 16px rgba(94, 242, 168, .24); }
/* hidden means gone: the buttons and the agents strip set their own display, which otherwise beats the hidden
   attribute, so Cancel showed with nothing running and an empty agents bar sat in every output box. */
.nc [hidden] { display: none !important; }
.nc-rbtns { display: inline-flex; align-items: center; gap: 4px; margin-left: 6px; pointer-events: auto; }
.nc-rbtn { height: 20px; padding: 0 6px; font-size: 10px; }
.nc-thoughts { margin: 0 0 8px; padding: 8px 10px; border-radius: 10px; background: rgba(14, 42, 46, .65); border: 1px solid rgba(120, 255, 226, .2); font-size: 11px; line-height: 1.45; color: var(--ink-2); max-height: 110px; overflow-y: auto; white-space: pre-wrap; overflow-wrap: anywhere; }
.nc-thoughts-head { display: flex; align-items: center; justify-content: space-between; font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: .05em; color: var(--accent); margin-bottom: 4px; }
.nc-agents { display: flex; flex-direction: column; gap: 5px; margin: 0 0 8px; padding: 7px 10px; border-radius: 10px; background: rgba(11, 34, 36, .78); border: 1px solid rgba(120, 255, 226, .24); }
.nc-agent-row { display: flex; align-items: center; gap: 8px; font-size: 11px; line-height: 1.35; }
.nc-agent-dot { width: 6px; height: 6px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 6px var(--accent); flex: none; }
.nc-agent-info { flex: 1; min-width: 0; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; color: var(--ink); }
.nc-agent-step { color: var(--ink-2); font-size: 10.5px; }
.nc-activity { margin: 0 0 8px; padding: 7px 10px; border-radius: 10px; background: rgba(8, 28, 31, .72); border: 1px solid rgba(120, 255, 226, .18); }
.nc-aplan { margin: 0 0 7px; padding: 0 0 7px; border-bottom: 1px solid rgba(120, 255, 226, .16); }
.nc-aplan-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; color: var(--accent); font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: .05em; margin-bottom: 4px; }
.nc-aplan-row, .nc-activity-row { display: flex; align-items: baseline; gap: 7px; min-height: 17px; font-size: 11px; line-height: 1.45; color: var(--ink); white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
.nc-aplan-row { color: var(--ink-2); }
.nc-activity-row.old { opacity: .48; }
.nc-activity-row[data-state="waiting"] { color: #ffcf86; }
.nc-activity-row[data-state="failed"] { color: #ffb4a8; }
.nc-a-mark { width: 12px; flex: none; color: var(--accent); text-align: center; }
.nc-a-ms { margin-left: auto; padding-left: 8px; color: var(--ink-3); font-size: 10px; flex: none; }
/* Folding back: no spring, it should look like it's being drawn in. */
.nc.closing { transition: --w .34s cubic-bezier(.55, 0, .75, .2) .12s, --h .3s cubic-bezier(.5, 0, .7, .3), --r .3s ease-in,
  top .42s cubic-bezier(.6, 0, .8, .35) .08s; }
/* Drop: a floating pill, no fillets (the neck joins it to the notch instead), a shadow to lift it off the page. */
.nc.drop::before, .nc.drop::after { display: none; }
.nc.drop { background: #000; border-radius: var(--r); }
.nc.drop.compact, .nc.drop.full { box-shadow: 0 12px 32px rgba(0, 0, 0, .34), 0 2px 6px rgba(0, 0, 0, .3), 0 0 0 1px rgba(120, 190, 255, .07); }
.nc.drop.hot { cursor: pointer; }
.nc.drop.full.hot { cursor: default; }
/* Drop: the name + live process chain on the left, the globe in the middle like a camera lens, the status on the right. */
.nc.drop .nc-row { display: grid; grid-template-columns: 1fr auto 1fr; gap: 12px; padding: 0 18px; }
.nc-left { display: flex; align-items: center; gap: 8px; min-width: 0; flex: 1 1 auto; overflow: hidden; }
.nc.drop .nc-left { justify-self: stretch; }
.nc.drop .nc-mark { justify-self: start; }
.nc.drop .nc-status { justify-self: end; color: #fff; }
.nc-chain { flex: 1 1 auto; min-width: 0; display: flex; align-items: center; justify-content: flex-end; gap: 5px;
  overflow: hidden; white-space: nowrap; font-size: 10.5px; line-height: 1.2; color: var(--ink-2);
  -webkit-mask-image: linear-gradient(to right, transparent 0, #000 18px, #000 100%);
  mask-image: linear-gradient(to right, transparent 0, #000 18px, #000 100%); }
.nc-chain-item { flex: none; display: inline-flex; align-items: center; max-width: 180px; overflow: hidden; text-overflow: ellipsis; color: var(--ink-2); }
.nc-chain-item.old { opacity: .45; }
.nc-chain-item.prev { opacity: .72; }
.nc-chain-item.cur { color: var(--accent); opacity: 1; }
.nc-chain-item[data-state="waiting"] { color: #ffcf86; opacity: 1; }
.nc-chain-item[data-state="failed"] { color: #ffb4a8; opacity: 1; }
.nc-chain-sep { flex: none; color: var(--ink-3); opacity: .55; }
/* The pill never changes shape: the reply and Allow prompts open in their own card. Closed, the card is the pill's
   size, tucked under it; it slides down out of the pill as it widens and grows, and goes back up the same way. The
   text keeps its final width, so it doesn't re-wrap while the card grows. */
.nc.drop .nc-body { --cw: var(--w); top: 0; left: calc(50% - var(--cw) / 2); right: auto; width: var(--cw); padding: 14px 20px 16px;
  height: var(--row); overflow: hidden; box-sizing: border-box; opacity: 0;
  background: #000; border-radius: 22px; pointer-events: none;
  box-shadow: 0 14px 36px rgba(0, 0, 0, .34), 0 2px 6px rgba(0, 0, 0, .3), 0 0 0 1px rgba(120, 190, 255, .07), inset 0 1px 0 rgba(255, 255, 255, .06);
  transition: opacity .12s ease .2s, --cw .32s cubic-bezier(.4, 0, .2, 1), height .3s cubic-bezier(.4, 0, .2, 1), top .32s cubic-bezier(.4, 0, .2, 1); }
.nc.drop.full .nc-body { --cw: var(--bw, 440px); top: calc(var(--row) + 8px); height: var(--bh, auto); opacity: 1; pointer-events: auto;
  transition: opacity .1s ease, --cw .44s cubic-bezier(.22, 1, .36, 1), height .4s cubic-bezier(.22, 1, .36, 1), top .52s cubic-bezier(.3, 1.25, .5, 1); }
@property --cw { syntax: '<length>'; inherits: false; initial-value: 0px; }
.nc.drop .nc-text { width: calc(var(--bw, 440px) - 40px + var(--sb)); }
/* The pill (its black, glow and contents) stays above the card while it slides out from under it. */
.nc.drop .nc-skin, .nc.drop .nc-row { z-index: 1; }
.nc.drop .nc-skin { background: #000; }
.nc.drop .nc-globe { width: 30px; height: 30px; border-radius: 50%; background: radial-gradient(circle, #0b1626 0, #000 72%);
  box-shadow: 0 0 0 2px #070a12, 0 0 0 3.5px rgba(255, 255, 255, .08), inset 0 0 6px #000; }

/* The concave corners either side, so the capsule flows out of the top edge instead of sitting under it. */
.nc::before, .nc::after { content: ""; position: absolute; top: 0; width: var(--f); height: var(--f); pointer-events: none; }
.nc::before { right: 100%; background: radial-gradient(circle at 0 100%, transparent calc(var(--f) - .5px), #000 var(--f)); }
.nc::after { left: 100%; background: radial-gradient(circle at 100% 100%, transparent calc(var(--f) - .5px), #000 var(--f)); }
/* The skin: light blooming in from both ends, and on the drop pill a glassy top highlight. */
.nc-skin { position: absolute; inset: 0; border-radius: inherit; overflow: hidden; pointer-events: none; opacity: 0; transition: opacity .3s ease .14s; }
.nc.compact .nc-skin, .nc.full .nc-skin { opacity: 1; }
.nc.closing .nc-skin { opacity: 0; transition: opacity .12s ease; }
/* Notch style: the light fills the whole outline, the flares where it meets the top edge included (the skin reaches
   over them and is cut to the outline: flares, sides, rounded bottom corners). Above the flares' own black. */
.nc:not(.drop) .nc-skin { left: calc(-1 * var(--f)); right: calc(-1 * var(--f)); border-radius: 0; z-index: 1;
  -webkit-mask: radial-gradient(circle at 0 100%, transparent calc(var(--f) - .5px), #000 var(--f)) 0 0 / var(--f) var(--f) no-repeat,
    radial-gradient(circle at 100% 100%, transparent calc(var(--f) - .5px), #000 var(--f)) 100% 0 / var(--f) var(--f) no-repeat,
    linear-gradient(#000, #000) var(--f) 0 / calc(100% - 2 * var(--f)) calc(100% - var(--r) + 1px) no-repeat,
    linear-gradient(#000, #000) calc(var(--f) + var(--r)) 100% / calc(100% - 2 * var(--f) - 2 * var(--r)) var(--r) no-repeat,
    radial-gradient(circle at 100% 0, #000 calc(var(--r) - .5px), transparent var(--r)) var(--f) 100% / var(--r) var(--r) no-repeat,
    radial-gradient(circle at 0 0, #000 calc(var(--r) - .5px), transparent var(--r)) calc(100% - var(--f)) 100% / var(--r) var(--r) no-repeat;
  mask: radial-gradient(circle at 0 100%, transparent calc(var(--f) - .5px), #000 var(--f)) 0 0 / var(--f) var(--f) no-repeat,
    radial-gradient(circle at 100% 100%, transparent calc(var(--f) - .5px), #000 var(--f)) 100% 0 / var(--f) var(--f) no-repeat,
    linear-gradient(#000, #000) var(--f) 0 / calc(100% - 2 * var(--f)) calc(100% - var(--r) + 1px) no-repeat,
    linear-gradient(#000, #000) calc(var(--f) + var(--r)) 100% / calc(100% - 2 * var(--f) - 2 * var(--r)) var(--r) no-repeat,
    radial-gradient(circle at 100% 0, #000 calc(var(--r) - .5px), transparent var(--r)) var(--f) 100% / var(--r) var(--r) no-repeat,
    radial-gradient(circle at 0 0, #000 calc(var(--r) - .5px), transparent var(--r)) calc(100% - var(--f)) 100% / var(--r) var(--r) no-repeat; }
.nc:not(.drop) .nc-row, .nc:not(.drop) .nc-body { z-index: 2; }
.nc.drop .nc-skin::after { content: ""; position: absolute; inset: 0; border-radius: inherit;
  background: linear-gradient(to bottom, rgba(255, 255, 255, .08), rgba(255, 255, 255, 0) 45%);
  box-shadow: inset 0 1px 0 rgba(255, 255, 255, .07); }
.nc-glow { position: absolute; top: calc(var(--row) * -.55); height: calc(var(--row) * 2.1); width: calc(var(--row) * 3.2); border-radius: 50%;
  background: radial-gradient(closest-side, color-mix(in srgb, var(--glow-a) 70%, #fff), var(--glow-a) 22%,
    color-mix(in srgb, var(--glow-b) 70%, transparent) 50%, transparent 100%);
  filter: blur(9px); --k: var(--gl); opacity: calc(.3 + var(--k) * .7); transform: scale(calc(.85 + var(--k) * .25)); }
.nc-glow.l { left: calc(var(--row) * -1.5); }
.nc-glow.r { right: calc(var(--row) * -1.5); --k: var(--gr); }
.nc:not(.drop) .nc-glow.l { left: calc(var(--f) - var(--row) * 1.5); }
.nc:not(.drop) .nc-glow.r { right: calc(var(--f) - var(--row) * 1.5); }
/* Each state has its colour: listening cyan, thinking indigo, responding blue, waiting for an OK a calm teal,
   trouble amber. The colours ease from one to the next (registered properties, see @property below). */
.nc[data-mode="listen"] { --glow-a: #7ff3ff; --glow-b: #1fa8ff; }
.nc[data-mode="think"], .nc[data-mode="tool"], .nc[data-mode="agents"] { --glow-a: #a9b6ff; --glow-b: #5a4dff; }
.nc[data-mode="ask"] { --glow-a: #8ff5e0; --glow-b: #1fb5a0; }
.nc[data-mode="error"] { --glow-a: #ffcf86; --glow-b: #ff6a2f; }
@property --glow-a { syntax: '<color>'; inherits: true; initial-value: #6fd6ff; }
@property --glow-b { syntax: '<color>'; inherits: true; initial-value: #2a6bff; }
.nc-mark { flex: none; color: #fff; font: 800 15px/1 "Doto", "Martian Mono", "Jarvis Arabic", ui-monospace, monospace;
  letter-spacing: .02em; text-shadow: 0 0 10px rgba(0, 30, 90, .55); white-space: nowrap; }
.nc:not(.drop) .nc-globe { order: -1; }
.nc:not(.drop) .nc-status { margin-left: auto; }
.nc-row { position: absolute; left: 0; right: 0; top: 0; height: var(--row); display: flex; align-items: center; gap: 8px;
  padding: 0 16px 0 12px; box-sizing: border-box; opacity: 0; transition: opacity .18s ease .22s; }
.nc.full .nc-row, .nc.compact .nc-row { opacity: 1; }
.nc.closing .nc-row, .nc.closing .nc-body { opacity: 0; transition: opacity .1s ease; }
/* desktop.html pins every canvas to the page's top-left (the sidekick's stage): not these. */
.nc canvas { position: static; left: auto; top: auto; transform: none; will-change: auto; cursor: inherit; touch-action: auto; }
.nc-globe { flex: none; width: 28px; height: 28px; image-rendering: pixelated; }
.nc-status { flex: none; display: flex; align-items: center; gap: 8px; color: var(--ink); text-shadow: 0 0 10px rgba(0, 30, 90, .55); white-space: nowrap; max-width: 300px;
  overflow: hidden; text-overflow: ellipsis; }
.nc.full .nc-status { max-width: none; }
.nc-label { display: inline-block; overflow: hidden; text-overflow: ellipsis; will-change: transform, opacity;
  font-size: 11px; line-height: 1.3; letter-spacing: .04em; text-transform: uppercase; }
/* The waveform and the lens ease in when they appear. */
@keyframes nc-in { from { opacity: 0; transform: scaleX(.3); } }
.nc[data-mode="listen"] .nc-wave, .nc[data-mode="talk"] .nc-wave { animation: nc-in .32s cubic-bezier(.2, .8, .2, 1); }
/* The waveform: the agent's own voice while it speaks, the mic while it listens. */
.nc-wave { display: none; width: 64px; height: 24px; }
.nc[data-mode="listen"] .nc-wave, .nc[data-mode="talk"] .nc-wave { display: block; }
.nc[data-mode="talk"] .nc-label, .nc.drop[data-mode="listen"] .nc-label { display: none; }
.nc.drop[data-mode="listen"][data-listen-lock="true"] .nc-label { display: inline-block; color: var(--accent); }
/* Liquid: while it pours out of the notch or melts back in, a bridge of liquid glass (the goo layer below) joins the
   capsule to the notch; the capsule stays solid, its contents come in once it has split off. */
.nc.drop.liquid .nc-row, .nc.drop.liquid .nc-skin { opacity: 0; transition: opacity .12s ease; }
.nc.drop.liquid { box-shadow: none !important; }
.nc.drop .nc-skin, .nc.drop .nc-row { transition: opacity .16s ease; }
.nc-goo { position: fixed; top: 0; left: 0; width: 760px; height: 140px; z-index: 8; pointer-events: none; display: none; }
.nc-goo .g-layer { position: absolute; inset: 0; }
.nc-goo .g-fill { filter: url(#nc-fill-f); }
.nc-goo .g-rim, .nc-goo .g-drop { display: none !important; }
.nc-goo i { position: absolute; display: block; background: #000; }
.nc-goo .g-notch { border-radius: 0 0 14px 14px; }
.nc-goo .g-drop { border-radius: 50%; }
.nc-goo .g-tongue { border-radius: 0 0 50% 50% / 0 0 16px 16px; }
.nc[data-mode="error"] .nc-status { color: #ffcf8a; }
.nc-body { position: absolute; left: 0; right: 0; top: var(--row); padding: 2px 20px 16px; box-sizing: border-box; opacity: 0;
  transition: opacity .2s ease .18s; }
/* Words show the frame they arrive: no fade on the way in. */
.nc.full .nc-body { opacity: 1; transition: opacity 0s; }
/* Notch style: the reply is inside the shape, so it's cut to the shape while it grows and shrinks. */
.nc:not(.drop) .nc-body { clip-path: inset(0 0 max(0px, calc(100% - var(--h) + var(--row))) 0); }
.nc:not(.drop) .nc-text { width: calc(var(--bw, 440px) - 40px + var(--sb)); }
/* The scrollbar has its own lane in the card's right margin (--sb wide), so it never sits over the words, whether the
   system draws it over the content (macOS's default) or beside it; the words keep the same width either way. */
.nc-text { --sb: 12px; margin: 0 calc(-1 * var(--sb)) 0 0; padding-right: var(--sb); box-sizing: border-box; scrollbar-gutter: stable;
  max-height: ${MAX_BODY}px; overflow: hidden auto; overscroll-behavior: contain; white-space: pre-wrap; overflow-wrap: anywhere; color: var(--ink);
  scrollbar-width: thin; scrollbar-color: rgba(120,255,226,.35) transparent;
  -webkit-mask-image: linear-gradient(to bottom, transparent 0, #000 14px, #000 calc(100% - 14px), transparent 100%); }
/* Long replies scroll (wheel or trackpad); the edges fade only where there's more to see. */
.nc-text::-webkit-scrollbar { width: 6px; }
.nc-text::-webkit-scrollbar-thumb { background: rgba(120,255,226,.35); border-radius: 3px; }
.nc-text::-webkit-scrollbar-track { background: transparent; }
.nc-text.top { -webkit-mask-image: linear-gradient(to bottom, #000 calc(100% - 14px), transparent 100%); }
.nc-text.end { -webkit-mask-image: linear-gradient(to bottom, transparent 0, #000 14px); }
.nc-text.short, .nc-text.top.end { -webkit-mask-image: none; }
.nc-heard { color: var(--ink-3); }
/* Each line is its own paragraph with its own direction (Arabic and Hebrew run right to left, in the Arabic font). */
.nc-line:dir(rtl) { font-family: "Jarvis Arabic RTL", "Martian Mono", "Jarvis Arabic", ui-monospace, Menlo, monospace; }
.nc-choices { display: flex; gap: 8px; margin-top: 12px; }
.nc-choices button { font: inherit; letter-spacing: inherit; border-radius: 999px; padding: 4px 14px; cursor: pointer;
  border: 1px solid rgba(120,255,226,.45); background: transparent; color: var(--ink); }
.nc-choices button:first-child { background: var(--accent); border-color: var(--accent); color: #000; }
.nc-choices button.sel { outline: 2px solid var(--ink); outline-offset: 2px; }
.nc-choices button:focus-visible { outline: 2px solid var(--ink); outline-offset: 2px; }
.nc-keys { align-self: center; margin-left: auto; color: var(--ink-3); }
/* Side: docked to the left or right edge of the screen, the same floating pill standing upright along it. The row
   runs top to bottom (the writing mode turns the grid and the words with it: the name at the top, the lens under
   it, the status and its buttons at the bottom), the glows sit at its top and bottom ends, and the output card
   opens beside it, toward the middle of the screen, with its words the usual way round. Last in the sheet, so it
   wins over the flat pill's rules of the same weight. */
.nc.side .nc-row { bottom: 0; height: auto; writing-mode: vertical-rl; padding: 18px 0; grid-template-columns: auto auto 1fr; }
.nc.side .nc-left { max-height: 180px; }
.nc.side .nc-chain { -webkit-mask-image: linear-gradient(to bottom, transparent 0, #000 18px, #000 100%); mask-image: linear-gradient(to bottom, transparent 0, #000 18px, #000 100%); }
.nc.side .nc-status { max-width: none; max-height: 300px; min-height: 0; }
.nc.side.full .nc-status { max-height: none; }
.nc.side .nc-rbtns { margin: 6px 0 0; }
.nc.side .nc-rbtn { height: auto; width: 22px; padding: 6px 0; }
.nc.side .nc-wave { width: 24px; height: 64px; }
@keyframes nc-in-side { from { opacity: 0; transform: scaleY(.3); } }
.nc.side[data-mode="listen"] .nc-wave, .nc.side[data-mode="talk"] .nc-wave { animation-name: nc-in-side; }
.nc.side .nc-glow { left: calc(var(--row) * -.55); right: auto; top: auto; bottom: auto; width: calc(var(--row) * 2.1); height: calc(var(--row) * 3.2); }
.nc.side .nc-glow.l { top: calc(var(--row) * -1.5); }
.nc.side .nc-glow.r { bottom: calc(var(--row) * -1.5); }
.nc.side.full .nc-body { top: var(--by, 0px); left: calc(100% + 8px); right: auto; }
.nc.side-r.full .nc-body { left: auto; right: calc(100% + 8px); }
@media (prefers-reduced-motion: reduce) {
  .nc, .nc.closing { transition: opacity .18s ease; }
  .nc-goo { display: none !important; }
  .nc-row, .nc-body { transition: none; }
}
.nc-sr { position: fixed; width: 1px; height: 1px; margin: -1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@media (forced-colors: active) { .nc { border: 2px solid CanvasText; } }
`;
  const style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  const el = document.createElement('div');
  el.className = 'nc drop'; // the capsule is the default; 'spread' is the alternative
  // Screen readers hear the reply once it's whole (and Allow questions, and errors), not every streamed word.
  const sr = document.createElement('p');
  sr.className = 'nc-sr';
  sr.setAttribute('role', 'status');
  const announce = (t) => { sr.textContent = ''; setTimeout(() => { sr.textContent = String(t ?? '').replace(/\*\*|__|`|^#+\s*/gm, ''); }, 60); };
  el.innerHTML = '<div class="nc-skin" aria-hidden="true"><i class="nc-glow l"></i><i class="nc-glow r"></i></div>'
    + '<div class="nc-row" title="Drag to move anywhere · Click to fold or restore"><div class="nc-left"><span class="nc-mark">JARVIS</span><div class="nc-chain" aria-label="Process chain" hidden></div></div><canvas class="nc-globe" aria-hidden="true"></canvas>'
    + '<div class="nc-status"><canvas class="nc-wave" aria-hidden="true"></canvas><span class="nc-label"></span>'
    + '<span class="nc-rbtns">'
    + '<button type="button" class="nc-rbtn nc-rbtn-agents" hidden title="Show running agents">Agents</button>'
    + '<button type="button" class="nc-rbtn nc-rbtn-thoughts" title="Toggle live thought process">Thoughts</button>'
    + '<button type="button" class="nc-rbtn danger nc-rbtn-stop" hidden title="Cancel active generation">Cancel</button>'
    + '<button type="button" class="nc-rbtn nc-rbtn-min" hidden title="Minimize or restore output">Restore</button>'
    + '<button type="button" class="nc-rbtn nc-rbtn-close" title="Close capsule">×</button>'
    + '</span></div></div>'
    + '<div class="nc-body">'
    + '<div class="nc-bhead">'
    + '<span class="nc-bdrag" title="Drag to move output box">⋮⋮ <span class="nc-btitle">Output</span></span>'
    + '<button type="button" class="nc-bbtn nc-btn-agents" hidden title="Show running agents">Agents</button>'
    + '<button type="button" class="nc-bbtn nc-btn-thoughts" title="Show or hide live thought process">Thoughts</button>'
    + '<button type="button" class="nc-bbtn nc-btn-copy" title="Copy generated artifact">Copy</button>'
    + '<button type="button" class="nc-bbtn danger nc-btn-stop" hidden title="Cancel running response">Cancel</button>'
    + '<button type="button" class="nc-bbtn nc-btn-min" title="Minimize output to capsule pill">Minimize</button>'
    + '<button type="button" class="nc-bbtn nc-btn-close" title="Close output">×</button>'
    + '</div>'
    + '<div class="nc-activity" hidden><div class="nc-aplan" hidden><div class="nc-aplan-head"><span class="nc-aplan-title">Plan</span><button type="button" class="nc-bbtn nc-aplan-close" title="Dismiss plan">×</button></div><div class="nc-aplan-rows"></div></div><div class="nc-activity-rows"></div></div>'
    + '<div class="nc-agents" hidden></div>'
    + '<div class="nc-thoughts" hidden><div class="nc-thoughts-head"><span>Thought Process</span><button type="button" class="nc-bbtn nc-btn-copy-thoughts">Copy</button></div><div class="nc-thoughts-body"></div></div>'
    + '<p class="nc-text"></p><div class="nc-choices" hidden></div></div>';
  // The goo: blurred, then its alpha thresholded, so shapes that touch melt into one (metaballs). The notch, a tongue,
  // the pill and two droplets live in it while it pours out or melts back. It's drawn twice from the same shapes:
  // - fill: the capsule's black, faded by a vertical mask so the bridge is black where it leaves the notch, clear in
  //   the middle and black again where it joins the capsule (it belongs to both);
  // - rim: liquid glass edges (a refraction band, a bright rim and a highlight riding the curves), never faded, so the
  //   clear middle still reads as glass.
  const SHAPE = '<feGaussianBlur in="SourceAlpha" stdDeviation="5.5" result="b"/>'
    + '<feColorMatrix in="b" type="matrix" values="0 0 0 0 1  0 0 0 0 1  0 0 0 0 1  0 0 0 26 -11" result="shape"/>';
  const goo = document.createElement('div');
  goo.className = 'nc-goo';
  goo.setAttribute('aria-hidden', 'true');
  const shapes = '<i class="g-notch"></i><i class="g-tongue"></i><i class="g-pill"></i><i class="g-drop"></i><i class="g-drop"></i>';
  goo.innerHTML = '<svg width="0" height="0" style="position:absolute">'
    + '<filter id="nc-fill-f" x="-20%" y="-20%" width="140%" height="140%" color-interpolation-filters="sRGB">'
    + '<feGaussianBlur in="SourceAlpha" stdDeviation="7" result="b"/>'
    + '<feColorMatrix in="b" type="matrix" values="0 0 0 0 0  0 0 0 0 0  0 0 0 0 0  0 0 0 34 -15" result="shape"/>'
    + '<feFlood flood-color="#000"/><feComposite in2="shape" operator="in"/></filter>'
    + '<filter id="nc-rim-f" x="-20%" y="-20%" width="140%" height="140%" color-interpolation-filters="sRGB">' + SHAPE
    + '<feMorphology in="shape" operator="erode" radius="1.3" result="inner"/>'
    + '<feComposite in="shape" in2="inner" operator="out" result="rim0"/>'
    + '<feColorMatrix in="rim0" type="matrix" values="0 0 0 0 .92  0 0 0 0 .97  0 0 0 0 1  0 0 0 .7 0" result="rim"/>'
    + '<feGaussianBlur in="inner" stdDeviation="3" result="ib"/>'
    + '<feComposite in="shape" in2="ib" operator="out" result="band0"/>'
    + '<feColorMatrix in="band0" type="matrix" values="0 0 0 0 .55  0 0 0 0 .75  0 0 0 0 1  0 0 0 .22 0" result="band"/>'
    + '<feGaussianBlur in="shape" stdDeviation="2.2" result="hb"/>'
    + '<feSpecularLighting in="hb" surfaceScale="5" specularConstant="1.4" specularExponent="26" lighting-color="#ffffff" result="spec0">'
    + '<feDistantLight azimuth="240" elevation="52"/></feSpecularLighting>'
    + '<feComposite in="spec0" in2="shape" operator="in" result="spec"/>'
    + '<feMerge><feMergeNode in="band"/><feMergeNode in="rim"/><feMergeNode in="spec"/></feMerge></filter></svg>'
    + `<div class="g-layer g-fill">${shapes}</div><div class="g-layer g-rim">${shapes}</div>`;
  // Each shape is in both layers: set them together.
  const pair = (sel) => { const a = goo.querySelectorAll(`.g-fill ${sel}`), b = goo.querySelectorAll(`.g-rim ${sel}`); return [...a].map((x, i) => [x, b[i]]); };
  const place = (two, css) => { for (const e of two) Object.assign(e.style, css); };
  const [gNotch] = pair('.g-notch'), [gTongue] = pair('.g-tongue'), [gPill] = pair('.g-pill'), gDrops = pair('.g-drop');
  const gFill = goo.querySelector('.g-fill');
  const mount = () => { if (!el.isConnected) document.body.append(goo, el, sr); };
  if (document.body) mount(); else document.addEventListener('DOMContentLoaded', mount);
  // Text is measured to size the capsule: measure again once the fonts are in (else 'Searching the web' gets cut).
  document.fonts?.ready?.then(() => refit?.());
  document.fonts?.addEventListener?.('loadingdone', () => refit?.());
  const $ = (s) => el.querySelector(s);
  const globe = $('.nc-globe'), label = $('.nc-label'), textEl = $('.nc-text'), choicesEl = $('.nc-choices'), wave = $('.nc-wave'), chainEl = $('.nc-chain');
  const bodyEl = $('.nc-body'), btitleEl = $('.nc-btitle'), thoughtsEl = $('.nc-thoughts'), thoughtsBodyEl = $('.nc-thoughts-body'), agentsEl = $('.nc-agents');
  const activityEl = $('.nc-activity'), activityRowsEl = $('.nc-activity-rows'), planEl = $('.nc-aplan'), planRowsEl = $('.nc-aplan-rows'), planTitleEl = $('.nc-aplan-title'), planCloseEl = $('.nc-aplan-close');
  const btnAgents = $('.nc-btn-agents'), rbtnAgents = $('.nc-rbtn-agents');
  const btnThoughts = $('.nc-btn-thoughts'), rbtnThoughts = $('.nc-rbtn-thoughts'), btnCopy = $('.nc-btn-copy'), btnCopyThoughts = $('.nc-btn-copy-thoughts');
  const btnStop = $('.nc-btn-stop'), rbtnStop = $('.nc-rbtn-stop'), btnMin = $('.nc-btn-min'), rbtnMin = $('.nc-rbtn-min'), btnClose = $('.nc-btn-close'), rbtnClose = $('.nc-rbtn-close');

  // ---------- geometry ----------
  // The notch as the shell reported it (main.rs safe_js): left edge, width and height in this screen's CSS px.
  const notch = () => {
    const n = R.safe?.notch;
    if (n && n.w > 0) return { x: n.x, w: n.w, h: n.h, real: true };
    // No notch: a capsule as tall as the menu bar (or a slim one), with nothing to hide in at rest.
    const h = clamp(R.safe?.top || 30, 26, 40);
    return { x: innerWidth / 2 - 90, w: 180, h, real: false };
  };
  const reduced = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  let shape = 'rest';
  const drop = () => el.classList.contains('drop');
  // While it's open, the top of the screen down to its bottom edge (card included) is the capsule's: R.safe.top is
  // raised so drawings, cards and the sidekick are placed below it. Put back when it closes.
  const reserve = (px) => {
    R.notchReserve = px;
    if (R.safeTop0 == null) R.safeTop0 = R.safe?.top ?? 0;
    if (R.safe) R.safe.top = Math.max(R.safeTop0, px);
  };
  // The shape it should have now: open for a prompt, reply, pinned output, thoughts, or active agents (unless folded), else the slim one.
  const hasBody = () => !!(st.prompt || st.text || st.pinnedText || (st.showThoughts && (st.thoughts || st.toolsLog.length || (st.activityOn && st.activity.length))) || st.agents.length);
  const want = () => (!st.retractT && st.liq?.dir !== 'out' && hasBody() && !st.folded ? 'full' : 'compact');
  // Which side edge it is docked to ('left' | 'right'), or null.
  const sideNow = () => st.pos?.side ?? null;
  // The edge a pointer at x docks it to, given the edge it is docked to now (cur): within SNAP of an edge it docks
  // there, and once docked it stays until the pointer is more than RELEASE away. The edges are those of the usable
  // screen (what the shell reserves at a side is not counted).
  const sideFor = (x, cur) => {
    const S = R.safe ?? {}, l = x - (S.left ?? 0), r = innerWidth - (S.right ?? 0) - x;
    if (cur === 'left' && l <= RELEASE) return 'left';
    if (cur === 'right' && r <= RELEASE) return 'right';
    return l <= SNAP ? 'left' : r <= SNAP ? 'right' : null;
  };
  // An element's size along the pill: its width while the pill lies flat, its height while it stands upright.
  const along = (e) => (sideNow() ? e.scrollHeight : e.scrollWidth);
  // The look follows the setting and the place, decided here and nowhere else: the floating pill when that is the
  // style picked, when it has been dragged away from the top edge, or when it is docked to a side; the notch shape
  // only at the top edge. (It used to be patched class by class: picking the notch style re-applied the look the
  // capsule already had, so it never took effect, and a capsule sent back to the top centre kept the floating look.)
  const syncLook = () => {
    const side = sideNow();
    // The pill only grows while a turn runs (st.minW): that length is measured along the pill, and a flat pill and an
    // upright one are not the same length, so turning it starts the measure again. An output card that had been
    // dragged off on its own goes back to the pill too: its offset was from under the pill, and it now opens beside it.
    if (side !== st.sideWas) { st.sideWas = side; st.minW = 0; st.preFoldW = 0; st.bodyOff = null; }
    el.classList.toggle('drop', st.baseStyle === 'drop' || !!side || !!(st.pos && st.pos.y > 14));
    el.classList.toggle('side', !!side);
    el.classList.toggle('side-l', side === 'left');
    el.classList.toggle('side-r', side === 'right');
    el.classList.toggle('custom-pos', !!st.pos);
    // Low on the screen the output opens above a flat pill; beside an upright one there is nothing to flip.
    el.classList.toggle('flip-up', !!(st.pos && !side && st.pos.y > innerHeight * 0.56));
    return side;
  };
  const apply = (s) => {
    const was = st.sideWas ?? null, side = syncLook();
    // Turning is a cut, not a morph: half-way between lying flat and standing upright it is a square box with its
    // contents on top of each other. (Important, for the reason given in show().)
    const cut = side !== was && el.classList.contains('on');
    if (cut) el.style.setProperty('transition', 'none', 'important');
    if (side) applySide(s); else if (drop()) applyDrop(s); else applyNotch(s);
    if (cut) { void el.offsetWidth; el.style.setProperty('transition', ''); }
  };
  // The notch shape: joined to the top edge, widening out of the notch.
  const applyNotch = (s) => {
    const n = notch(), row = Math.max(n.h, 34);
    const cx = st.pos ? clamp(st.pos.cx, 110, innerWidth - 110) : (n.x + n.w / 2);
    const topY = st.pos ? clamp(st.pos.y, 0, Math.max(0, innerHeight - row - 8)) : 0;
    el.style.setProperty('--y', `${Math.round(topY)}px`);
    el.style.left = `calc(${Math.round(cx)}px - var(--w) / 2)`;
    el.style.setProperty('--row', `${row}px`);
    const mark = $('.nc-mark');
    const need = Math.max(12 + 28 + 8 + mark.scrollWidth + 18, (st.statusW ?? $('.nc-status').scrollWidth) + 34);
    const wing = clamp(Math.ceil(need), WING, 280);
    el.style.setProperty('--wing', `${wing}px`);
    let w = n.w, h = n.real ? n.h : 0, r = n.real ? n.h * 0.36 : 0;
    if (s === 'compact') { w = n.w + wing * 2; h = row; r = row / 2; }
    else if (s === 'full') {
      w = Math.min(Math.max(OPEN_W, n.w + WING * 2), innerWidth - 24);
      el.style.setProperty('--bw', `${Math.round(w)}px`);
      h = row + bodyEl.scrollHeight; r = 26;
    }
    el.style.setProperty('--w', `${Math.round(w)}px`);
    el.style.setProperty('--h', `${Math.round(h)}px`);
    el.style.setProperty('--r', `${Math.round(r)}px`);
    el.style.setProperty('--f', `${(s === 'rest' && !n.real) || topY > 2 ? 0 : FILLET}px`);
    el.classList.toggle('compact', s === 'compact');
    el.classList.toggle('full', s === 'full');
    shape = s;
    st.len = w;
    reserve(s === 'rest' || topY > 40 ? 0 : Math.round(topY + h + 10));
  };
  // Side: the floating pill standing upright against the left or right edge, its card beside it.
  const applySide = (s) => {
    const side = sideNow(), row = DROP_ROW, S = R.safe ?? {};
    el.style.setProperty('--row', `${row}px`);
    el.style.setProperty('--f', '0px');
    // It stays on the usable screen: below the menu bar (as the shell reported it, before the capsule's own claim on
    // the top) and above whatever the shell reserves at the bottom (the taskbar).
    const top = (R.safeTop0 ?? S.top ?? 0) + 8, bottom = innerHeight - (S.bottom ?? 0) - 8;
    // As long as its contents, one after the other: the name, the lens, the status (two gaps, a margin at each end),
    // and never longer than the room it has. The flat pill keeps its lens dead centre, which makes it twice its
    // longer half; turned upright as it is, that came to 566 px while thinking, most of a 768 px screen, so here the
    // lens sits right under the name instead.
    const len = Math.min(Math.max(SIDE_MIN, along($('.nc-mark')) + 30 + (st.statusW ?? along($('.nc-status'))) + 2 * 12 + 2 * 18, st.minW || 0), bottom - top);
    if (s !== 'rest') st.minW = Math.max(st.minW || 0, len);
    st.len = len;
    const edge = side === 'left' ? (S.left ?? 0) + EDGE : innerWidth - (S.right ?? 0) - EDGE - row;
    // At rest it waits just off its edge, as the flat pill waits above the top one.
    const x = s === 'rest' ? (side === 'left' ? -row - 12 : innerWidth + 12) : edge;
    const y = clamp(st.pos.y, top, Math.max(top, bottom - len));
    el.style.left = `${Math.round(x)}px`;
    el.style.setProperty('--w', `${row}px`);
    el.style.setProperty('--h', `${Math.round(len)}px`);
    el.style.setProperty('--r', `${row / 2}px`);
    el.style.setProperty('--y', `${Math.round(y)}px`);
    if (s === 'full') {
      // The card: between the pill and the far edge, moved up as far as it needs to stay on the screen, plus
      // wherever it has been dragged to on its own.
      const bw = Math.round(Math.min(OPEN_W, innerWidth - (S.left ?? 0) - (S.right ?? 0) - EDGE - row - 16));
      el.style.setProperty('--bw', `${bw}px`);
      const bh = parseFloat(getComputedStyle(bodyEl).getPropertyValue('--bh')) || bodyEl.scrollHeight;
      bodyEl.style.setProperty('--by', `${Math.round(Math.max(top - y, Math.min(0, bottom - bh - y)))}px`);
      const dx = st.bodyOff?.dx || 0, dy = st.bodyOff?.dy || 0;
      bodyEl.style.transform = dx || dy ? `translate(${Math.round(dx)}px, ${Math.round(dy)}px)` : '';
    }
    el.classList.toggle('compact', s === 'compact');
    el.classList.toggle('full', s === 'full');
    shape = s;
    reserve(0);
  };
  // Drop: at rest a pill hidden inside the notch (or above the top edge); out, a pill floating GAP below it (or at custom dragged position).
  const applyDrop = (s) => {
    const n = notch(), row = DROP_ROW;
    const cx = st.pos ? clamp(st.pos.cx, 110, innerWidth - 110) : (n.x + n.w / 2);
    el.style.left = `calc(${Math.round(cx)}px - var(--w) / 2)`;
    el.style.setProperty('--row', `${row}px`);
    el.style.setProperty('--f', '0px');
    const markW = $('.nc-mark').scrollWidth;
    const chainW = chainEl && !chainEl.hidden && st.chain.length > 1 ? Math.min(chainEl.scrollWidth || 0, 260) : 0;
    const leftW = markW + (chainW ? 8 + chainW : 0);
    const statusW = st.statusW ?? $('.nc-status').scrollWidth;
    let w = n.real ? n.w * 0.62 : 120, h = n.real ? Math.min(n.h, row) : row, r = h / 2, y = n.real ? 0 : -row - 12;
    if (s === 'compact') {
      const side = Math.max(leftW, statusW);
      w = Math.max(220, 2 * (side + 18 + 12) + 30, st.minW || 0); h = row; r = row / 2;
      y = st.pos ? clamp(st.pos.y, 4, Math.max(4, innerHeight - row - 8)) : (n.h + GAP);
    } else if (s === 'full') {
      const side = Math.max(leftW, statusW);
      w = Math.max(220, 2 * (side + 18 + 12) + 30, st.minW || 0); h = row; r = row / 2;
      y = st.pos ? clamp(st.pos.y, 4, Math.max(4, innerHeight - row - 8)) : (n.h + GAP);
      const bw = Math.round(Math.min(OPEN_W, innerWidth - 24));
      el.style.setProperty('--bw', `${bw}px`);
      // Keep body card inside screen horizontally when capsule is dragged near left/right edge, plus any detached body drag offset.
      const half = bw / 2, minCx = half + 8, maxCx = innerWidth - half - 8;
      const clampedShift = clamp(cx, minCx, maxCx) - cx + (st.bodyOff?.dx || 0);
      const dy = st.bodyOff?.dy || 0;
      bodyEl.style.transform = clampedShift || dy ? `translate(${Math.round(clampedShift)}px, ${Math.round(dy)}px)` : '';
    }
    if (s !== 'rest') st.minW = Math.max(st.minW || 0, w);
    el.style.setProperty('--w', `${Math.round(Math.min(w, innerWidth - 24))}px`);
    el.style.setProperty('--h', `${Math.round(h)}px`);
    el.style.setProperty('--r', `${Math.round(r)}px`);
    el.style.setProperty('--y', `${Math.round(y)}px`);
    el.classList.toggle('compact', s === 'compact');
    el.classList.toggle('full', s === 'full');
    shape = s;
    st.len = Math.min(w, innerWidth - 24);
    const card = s === 'full' ? 8 + (parseFloat(getComputedStyle(bodyEl).getPropertyValue('--bh')) || bodyEl.scrollHeight) : 0;
    reserve(s === 'rest' || (st.pos && st.pos.y > 40) ? 0 : Math.round(y + h + card + 12));
  };

  // ---------- where it was left ----------
  const store = (() => { try { return typeof localStorage !== 'undefined' && localStorage ? localStorage : null; } catch { return null; } })();
  // A saved place is used only if it reads as one: a top, and either the edge it is docked to or a centre. Anything
  // else (nothing saved, a store that can't be read) means the usual place, under the top edge.
  const readPos = () => {
    try {
      const p = JSON.parse(store?.getItem(POS_KEY) ?? 'null');
      if (!p || typeof p !== 'object' || Array.isArray(p) || !Number.isFinite(p.y)) return null;
      if (p.side === 'left' || p.side === 'right') return { cx: Number.isFinite(p.cx) ? p.cx : 0, y: p.y, side: p.side };
      return p.side == null && Number.isFinite(p.cx) ? { cx: p.cx, y: p.y } : null;
    } catch { return null; }
  };
  // Kept when a drag ends, forgotten when it is sent back to the top centre. A store that is missing or full costs
  // the memory and nothing else: the capsule stays where it was put for this run.
  const keepPos = () => {
    try {
      const p = st.pos;
      if (!p) { store?.removeItem(POS_KEY); return; }
      store?.setItem(POS_KEY, JSON.stringify({ cx: Math.round(p.cx), y: Math.round(p.y), ...(p.side ? { side: p.side } : {}) }));
    } catch { /* not saved: it still works */ }
  };

  // ---------- state ----------
  const st = {
    mode: null, open: false, text: '', pinnedText: '', heard: '', mic: 0, lingerAt: 0, linger: 0, speech: null, prompt: null,
    hover: false, closeT: 0, folded: false, px: null, py: null, g: 0.4, look: 'jarvis', liq: null, follow: true,
    pos: readPos(), bodyOff: null, baseStyle: 'drop', showThoughts: false, thoughts: '', toolsLog: [], agents: [],
    activity: [], activityOn: true, activityOpen: false, activityTickAt: 0, activityDoneAt: 0, plan: null, planDismissedTurn: null,
    chain: [], chainVer: 0, listening: false, listenLock: false,
    monitor: { activeCount: 0, unreadCount: 0, attentionCount: 0, totalCount: 0, highestSeverity: null, compactText: '' },
  };
  const monitorBusy = () => (st.monitor?.activeCount || 0) > 0 || (st.monitor?.unreadCount || 0) > 0;
  let raf = 0, last = 0;
  const jst = { t: 0, dt: 0.016, mode: null, act: null, actA: 0, open: 1, look: [0, 0], sq: 0, wide: 0, dizzy: 0, happy: 0, sleepy: 0, voice: null, heard: 0 };

  // The status slot (the waveform or the words) updates steadily in place — never fading or blurring the pill buttons.
  const statusEl = $('.nc-status');
  const labelShown = (m) => m !== 'talk' && !(drop() && m === 'listen' && !st.listenLock);
  const looks = (m, words) => `${m === 'listen' || m === 'talk' ? 'wave' : ''}|${labelShown(m) ? words : ''}`;
  const settle = (to) => { el.dataset.mode = to.mode; label.textContent = to.words; };
  // fromActivity: the activity strip set this status (not the capsule's own turn, listen or ask), so turning the strip
  // off may take it away (setActivity).
  const setMode = (m, words, fromActivity = false) => {
    st.mode = m;
    st.actMode = !!fromActivity;
    const cur = { mode: el.dataset.mode ?? '', words: label.textContent };
    const to = { mode: m ?? '', words: words ?? cur.words };
    if (looks(to.mode, to.words) === looks(cur.mode, cur.words)) {
      settle(to);
      return;
    }
    settle(to);
    st.statusW = null;
    if (st.open && shape !== 'rest') refit();
  };
  const show = () => {
    mount();
    R.wake?.();
    clearTimeout(st.closeT);
    if (st.retractT) { clearTimeout(st.retractT); st.retractT = 0; requestAnimationFrame(() => { if (st.open) apply(want()); }); }
    if (st.open && !el.classList.contains('closing')) return;
    st.open = true;
    R.trace?.('capsule_open', { mode: st.mode ?? '', agents: st.agents.length });
    el.classList.remove('closing');
    if (!el.classList.contains('on')) {
      // From the notch's own size, with no transition, then let it spring out. Set as important: a capsule that has
      // been placed somewhere carries an important transition of its own, which a plain inline 'none' loses to, so
      // the first time it came out after a restart it morphed from the size no capsule ever has (180 x 32).
      el.style.setProperty('transition', 'none', 'important');
      apply('rest');
      el.classList.add('on');
      void el.offsetWidth;
      el.style.setProperty('transition', '');
    }
    pour('out');
    // Measured now it's open: text set while it was closed (a line said on its own, a prompt) wasn't.
    refit();
    R.agentBox?.sync?.();
    if (!raf) { last = performance.now(); raf = requestAnimationFrame(frame); }
  };
  const close = () => {
    if (!st.open || st.retractT) return;
    // A card out: it slides back up into the pill first, then the pill goes into the notch.
    if (drop() && shape === 'full' && !reduced()) {
      st.prompt = null; st.lingerAt = 0; hot(false);
      st.retractT = setTimeout(() => { st.retractT = 0; close(); }, 320);
      apply('compact');
      return;
    }
    st.open = false; st.prompt = null; st.lingerAt = 0; st.listening = false; st.listenLock = false; el.dataset.listenLock = '';
    R.trace?.('capsule_close', {});
    pour('in');
    hot(false); el.classList.remove('hov');
    el.classList.add('closing');
    apply('rest');
    R.agentBox?.sync?.();
    clearTimeout(st.closeT);
    st.closeT = setTimeout(() => {
      if (st.open) return;
      el.classList.remove('on', 'closing');
      st.liq = null; goo.style.display = 'none'; el.classList.remove('liquid'); st.folded = false; st.minW = 0; st.statusW = null;
      st.text = ''; st.heard = ''; st.follow = true; textEl.textContent = ''; choicesEl.hidden = true; choicesEl.textContent = ''; setMode(null, '');
      clearChain();
    }, reduced() ? 200 : 760);
  };
  // Which ends of the text have more past them (they fade), and whether the newest line is in view.
  const edges = () => {
    const below = textEl.scrollHeight - textEl.scrollTop - textEl.clientHeight;
    textEl.classList.toggle('top', textEl.scrollTop <= 1);
    textEl.classList.toggle('end', below <= 1);
    return below;
  };
  // Only their own scrolling (wheel, trackpad, touch, keys, the scrollbar) decides it: replacing the text as words
  // stream in also moves it, and that mustn't count as scrolling up.
  let userAt = -Infinity;
  for (const ev of ['wheel', 'touchmove', 'pointerdown', 'keydown']) textEl.addEventListener(ev, () => { userAt = performance.now(); }, { passive: true });
  textEl.addEventListener('scroll', () => {
    const below = edges();
    if (performance.now() - userAt > 800) return;
    st.follow = below <= 4;
    st.lingerAt &&= performance.now(); // reading it: it doesn't fold away mid-scroll
  }, { passive: true });
  // Grows (or shrinks) to fit what's in it, once the text has laid out.
  // One re-fit per frame at most, however fast the words stream in.
  let fitQ = 0;
  // Whether an answer is running or being spoken right now: what decides if Cancel shows.
  const isBusy = () => !!(st.listenLock || R.notch._busy?.() || st.mode === 'think' || st.mode === 'tool' || st.mode === 'reply' || st.mode === 'talk' || R.voiceOut?.playing?.());
  let shownBusy = null;
  const syncControls = () => {
    const busyNow = isBusy();
    shownBusy = busyNow;
    if (btnStop) btnStop.hidden = !busyNow;
    if (rbtnStop) rbtnStop.hidden = !busyNow;
    const activeText = st.text || st.pinnedText;
    if (btnCopy) btnCopy.hidden = !activeText;
    if (btnMin) {
      btnMin.textContent = st.folded ? 'Restore' : 'Minimize';
      btnMin.title = st.folded ? 'Restore output box' : 'Minimize output to capsule pill';
    }
    if (rbtnMin) {
      rbtnMin.hidden = !hasBody();
      rbtnMin.textContent = st.folded ? 'Restore' : 'Minimize';
    }
    if (btnThoughts) btnThoughts.dataset.active = String(!!st.showThoughts);
    if (rbtnThoughts) rbtnThoughts.dataset.active = String(!!st.showThoughts);
    if (btitleEl) {
      btitleEl.textContent = st.prompt ? 'Approval Required' : (!st.text && st.pinnedText) ? 'Pinned Output' : busyNow ? 'Live Output' : 'Output';
    }
    const hasThoughts = st.showThoughts && (st.thoughts || st.toolsLog.length > 0);
    if (thoughtsEl) {
      thoughtsEl.hidden = !hasThoughts;
      if (hasThoughts && thoughtsBodyEl) {
        const lines = [];
        if (st.toolsLog.length) lines.push(...st.toolsLog.map((t) => `• ${t}`));
        if (st.thoughts) lines.push(st.thoughts.trim());
        thoughtsBodyEl.textContent = lines.join('\n');
        thoughtsEl.scrollTop = thoughtsEl.scrollHeight;
      }
    }
  };
  // The agents strip: one row per background agent still working or waiting, with what it is doing now and its own
  // Cancel. Rows are kept by id and updated in place. They used to be rebuilt on every re-fit (several times a
  // second while a reply streams), which swapped the Cancel button out from under the cursor mid-press.
  const formatStopFailed = (reason, survivors) => {
    const pids = Array.isArray(survivors) && survivors.length ? survivors.filter((p) => p != null) : [];
    const base = String(reason || 'Could not stop process');
    const needPid = pids.length > 0 && !pids.some((p) => base.includes(String(p)));
    return `Stop failed: ${base}${needPid ? ` (PID ${pids.join(', ')})` : ''}`;
  };
  const agentRows = new Map(); // id → { row, name, step, stop }
  const renderAgents = () => {
    const live = st.agents;
    let changed = false;
    for (const id of [...agentRows.keys()]) if (!live.some((a) => a.id === id)) { agentRows.delete(id); changed = true; }
    for (const a of live) {
      let r = agentRows.get(a.id);
      if (!r) {
        const row = document.createElement('div'); row.className = 'nc-agent-row';
        const dot = document.createElement('span'); dot.className = 'nc-agent-dot';
        const info = document.createElement('span'); info.className = 'nc-agent-info';
        const name = document.createElement('span');
        const step = document.createElement('span'); step.className = 'nc-agent-step';
        info.append(name, step);
        const stop = document.createElement('button'); stop.type = 'button'; stop.className = 'nc-bbtn danger'; stop.textContent = 'Cancel';
        const id = a.id;
        stop.addEventListener('click', (e) => {
          e.stopPropagation();
          stop.disabled = true; stop.textContent = 'Stopping…';
          R.send?.({ type: 'agent_stop', id });
        });
        row.append(dot, info, stop);
        r = { row, name, step, stop };
        agentRows.set(a.id, r); changed = true;
      }
      r.name.textContent = `${a.title || 'Agent'} `;
      if (a.state === 'stop_failed') {
        const msg = formatStopFailed(a.reason, a.survivors);
        r.step.textContent = `· ${msg}`;
        r.row.title = `${a.title || 'Agent'}: ${msg}`;
        r.row.dataset.state = 'stop_failed';
        r.stop.disabled = false;
        r.stop.textContent = 'Cancel';
      } else {
        r.step.textContent = `· ${a.state === 'waiting' ? 'Waiting for your OK' : (a.step || 'Working')}`;
        r.row.title = `${a.title || 'Agent'}: ${a.state === 'waiting' ? (a.ask?.question || 'waiting for your OK') : (a.step || 'working')}`;
        r.row.dataset.state = a.state || 'working';
      }
      r.stop.title = `Cancel ${a.title || 'agent'}`;
    }
    if (changed) agentsEl.replaceChildren(...[...agentRows.values()].map((r) => r.row));
    agentsEl.hidden = !live.length;
  };
  // The activity strip: events arrive in sidecar sequence order and are shown newest at the bottom. The folded pill
  // uses the newest running/waiting row; once idle the last row dims and the normal capsule fold takes it away.
  const activityCurrent = () => [...st.activity].reverse().find((e) => e.state === 'running' || e.state === 'waiting') ?? st.activity.at(-1) ?? null;
  const secs = (ms) => `${Math.max(0, Math.floor(ms / 1000))}s`;
  const activityWords = (now = performance.now()) => {
    if (st.activityOpen && st.activityTickAt && now - st.activityTickAt > 6000) return "Jarvis isn't responding";
    const e = activityCurrent();
    if (!e) return '';
    if (e.state === 'running' || e.state === 'waiting') return `${e.text} (${secs(now - (e.seenAt ?? now))})`;
    return e.text;
  };
  const markFor = (e) => e.state === 'done' ? ['✓', ''] : e.state === 'failed' ? ['×', ''] : ['●', ''];
  // Item 2: live chronological process chain inside the black bar (.nc-chain), independent of the Thoughts toggle.
  let renderedChainVer = -1;
  const clearChain = () => {
    if (!st.chain.length && renderedChainVer === st.chainVer) { if (chainEl) chainEl.hidden = true; return; }
    st.chain = [];
    st.chainVer++;
    renderChain();
  };
  const pushChain = (text, state = 'running', { phase = '' } = {}) => {
    const t = String(text ?? '').replace(/\s+/g, ' ').trim();
    if (!t) return;
    const prev = st.chain[st.chain.length - 1];
    if (prev) {
      if (prev.text.toLowerCase() === t.toLowerCase() && prev.state === state) return;
      if (phase === 'thinking' && prev.phase === 'thinking' && prev.state === 'running' && state === 'running') {
        if (t.length > prev.text.length) { prev.text = t; st.chainVer++; }
        return;
      }
    }
    st.chain.push({ text: t, state, phase });
    if (st.chain.length > 24) st.chain.splice(0, st.chain.length - 24);
    st.chainVer++;
  };
  const renderChain = () => {
    if (!chainEl) return;
    const showChain = st.activityOn && st.chain.length > 0;
    chainEl.hidden = !showChain;
    if (renderedChainVer === st.chainVer) return;
    renderedChainVer = st.chainVer;
    if (!showChain) { chainEl.replaceChildren(); return; }
    const nodes = [];
    const n = st.chain.length;
    for (let i = 0; i < n; i++) {
      if (i > 0) {
        const sep = document.createElement('span');
        sep.className = 'nc-chain-sep';
        sep.textContent = '›';
        nodes.push(sep);
      }
      const item = st.chain[i];
      const sp = document.createElement('span');
      const age = i === n - 1 ? 'cur' : i === n - 2 ? 'prev' : 'old';
      sp.className = `nc-chain-item ${age}`;
      sp.dataset.state = item.state || 'running';
      sp.textContent = item.text;
      nodes.push(sp);
    }
    chainEl.replaceChildren(...nodes);
  };
  const renderActivity = (now = performance.now()) => {
    const rows = (st.activityOn && st.showThoughts) ? st.activity.filter((e) => e.phase !== 'thought' || st.showThoughts).slice(-6) : [];
    if (rows.length || activityRowsEl.children.length) {
      activityRowsEl.replaceChildren(...rows.map((e, i) => {
        const row = document.createElement('div');
        row.className = `nc-activity-row${i < rows.length - 1 ? ' old' : ''}`;
        row.dataset.state = e.state;
        const [mark, pulse] = markFor(e);
        const m = document.createElement('span'); m.className = `nc-a-mark ${pulse}`; m.textContent = mark;
        const text = document.createElement('span'); text.textContent = e.text;
        const ms = document.createElement('span'); ms.className = 'nc-a-ms';
        ms.textContent = e.state === 'running' || e.state === 'waiting' ? secs(now - (e.seenAt ?? now)) : e.ms != null ? secs(e.ms) : '';
        row.append(m, text, ms);
        return row;
      }));
    }
    // Item 3: never render the "your request" / plan checklist card on screen; st.plan feeds only the in-bar chain.
    planEl.hidden = true;
    activityEl.hidden = !rows.length;
  };
  planCloseEl?.addEventListener('click', (e) => {
    e.stopPropagation();
    st.planDismissedTurn = st.plan?.turn ?? null;
    st.plan = null;
    renderActivity(); refit();
  });
  const activityMode = (e) => e.phase === 'tool' || e.phase === 'agent' ? 'tool'
    : e.phase === 'answering' || e.phase === 'speaking' ? 'reply'
    : e.phase === 'done' ? 'done'
    : e.phase === 'refused' || e.phase === 'stalled' || e.phase === 'stopped' ? 'error'
    : 'think';
  const refit = () => { if (st.open && !fitQ) fitQ = requestAnimationFrame(() => { fitQ = 0; if (st.open) {
    syncControls();
    textEl.classList.toggle('short', textEl.scrollHeight <= MAX_BODY);
    if (st.follow) textEl.scrollTop = textEl.scrollHeight;
    edges();
    const bheadH = $('.nc-bhead')?.offsetHeight ? $('.nc-bhead').offsetHeight + 8 : 28;
    const agentsH = agentsEl && !agentsEl.hidden ? agentsEl.offsetHeight + 8 : 0;
    const activityH = activityEl && !activityEl.hidden ? activityEl.offsetHeight + 8 : 0;
    const thoughtsH = thoughtsEl && !thoughtsEl.hidden ? thoughtsEl.offsetHeight + 8 : 0;
    const choicesH = choicesEl.hidden ? 0 : choicesEl.offsetHeight + 12;
    bodyEl.style.setProperty('--bh', `${Math.ceil(bheadH + activityH + agentsH + thoughtsH + textEl.offsetHeight + choicesH + 30)}px`);
    apply(want()); } }); };
  const render = () => {
    const activeText = st.text || st.pinnedText;
    const words = activeText || st.heard;
    textEl.classList.toggle('nc-heard', !activeText && !!st.heard);
    const keep = textEl.scrollTop;
    textEl.replaceChildren(...words.replace(/\*\*|__|`|^#+\s*/gm, '').split('\n').map((ln) => {
      const d = document.createElement('div'); d.className = 'nc-line'; d.dir = 'auto'; d.textContent = ln || '\u200b'; return d;
    }));
    if (!st.follow) textEl.scrollTop = keep;
    syncControls();
    refit();
  };
  // It takes clicks only while it has buttons or something to read (hovering keeps it open).
  const hot = (on) => el.classList.toggle('hot', !!on);

  // ---------- the globe ----------
  const CELLS = 28;
  const gctx = globe.getContext('2d');
  const drawGlobe = (dt) => {
    const dpr = devicePixelRatio || 1, px = Math.max(1, Math.round(dpr));
    if (globe.width !== CELLS * px) { globe.width = globe.height = CELLS * px; }
    gctx.clearRect(0, 0, globe.width, globe.height);
    const buf = new Map();
    const put = (x, y, l) => {
      const gx = Math.round(x), gy = Math.round(y);
      if (gx < 0 || gy < 0 || gx >= CELLS || gy >= CELLS) return;
      const k = gy * CELLS + gx;
      if ((buf.get(k) ?? 0) < l) buf.set(k, l);
    };
    const playing = R.voiceOut?.playing?.();
    jst.dt = dt; jst.t += dt;
    jst.mode = st.mode === 'error' ? null : playing ? 'talk' : st.mode === 'tool' || st.mode === 'agents' ? 'think' : st.mode;
    jst.voice = playing ? R.voiceOut.level() : null;
    jst.heard = st.mic;
    jst.happy = st.mode === 'done' ? 0.6 : 0;
    jst.mouth = playing ? (jst.voice > 0.35 ? 'talk2' : jst.voice > 0.08 ? 'talk1' : null) : st.mode === 'error' ? 'frown' : null;
    jst.brow = st.mode === 'think' || st.mode === 'tool' ? 'raised' : null;
    const k = { put, L, th: () => 0 };
    const person = R.people?.[st.look];
    // The lens shows whoever was picked: a person (head and shoulders), else JARVIS's globe (the blob only without jarvis.js).
    if (person) person.body(k, CELLS / 2 - 0.5, CELLS / 2 + 3, 10, jst);
    else if (R.jarvis) R.jarvis.body(k, CELLS / 2 - 0.5, CELLS / 2 - 0.5, 10.5, jst);
    else blob(put, jst);
    for (const [k, l] of buf) {
      gctx.fillStyle = PAL[clamp(l, 1, L)];
      gctx.fillRect((k % CELLS) * px, Math.floor(k / CELLS) * px, px, px);
    }
  };

  // The original Jarvis in the lens: a glowing goo blob that breathes and talks, two dark eyes that blink and look.
  const blob = (put, s) => {
    const c = CELLS / 2 - 0.5, v = s.voice ?? (s.mode === 'listen' ? s.heard * 0.6 : 0);
    const rx = 9 + v * 1.4, ry = 8.2 - v * 0.6 + 0.3 * Math.sin(s.t * 2.2), cy = c + 1.5;
    const ex = Math.round(s.look[0] * 1.6), ey = Math.round(s.look[1] * 1.2), blink = (s.t % 4.2) < 0.12;
    for (let y = -11; y <= 11; y++) for (let x = -11; x <= 11; x++) {
      const d = (x * x) / (rx * rx) + (y * y) / (ry * ry);
      if (d > 1) continue;
      // Eyes: holes in the light (2 tall, 1 when blinking); the mouth opens with the voice.
      const eye = (x === -3 + ex || x === 3 + ex) && (blink ? y === -1 + ey : y >= -2 + ey && y <= -1 + ey);
      const mouth = v > 0.1 && x >= -1 && x <= 1 && y >= 2 && y <= 2 + Math.round(v * 2.5);
      if (eye || mouth) continue;
      put(c + x, cy + y, d < 0.35 ? 4 : d < 0.7 ? 3 : 2);
    }
  };

  // ---------- the waveform ----------
  const wctx = wave.getContext('2d');
  const PTS = 36;
  const wv = new Float32Array(PTS), wv2 = new Float32Array(PTS);
  let wpeak = 0.2;
  const drawWave = (t) => {
    const dpr = devicePixelRatio || 1, W = 64, H = 24, up = !!sideNow();
    // Upright with the pill: the same drawing turned a quarter, its length running down the canvas.
    const cw = (up ? H : W) * dpr, ch = (up ? W : H) * dpr;
    if (wave.width !== cw || wave.height !== ch) { wave.width = cw; wave.height = ch; }
    if (up) wctx.setTransform(0, dpr, -dpr, 0, H * dpr, 0); else wctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    wctx.clearRect(0, 0, W, H);
    const smp = R.voiceOut?.samples?.();
    if (smp) {
      // The real thing: the voice's last few milliseconds, each slice's strongest swing (sign kept), auto-gained
      // so quiet and loud speech both fill the slot, eased frame to frame so it flows instead of flickering.
      const seg = Math.floor(smp.length / PTS);
      let pk = 0;
      for (let i = 0; i < PTS; i++) {
        let m = 0;
        for (let j = i * seg; j < (i + 1) * seg; j++) if (Math.abs(smp[j]) > Math.abs(m)) m = smp[j];
        wv2[i] = m; pk = Math.max(pk, Math.abs(m));
      }
      wpeak += (Math.max(0.1, pk) - wpeak) * (pk > wpeak ? 0.2 : 0.04);
      // Neighbours blended in, then eased toward: it flows like a wave instead of flickering sample to sample.
      for (let i = 0; i < PTS; i++) {
        const v = (wv2[Math.max(0, i - 1)] + 2 * wv2[i] + wv2[Math.min(PTS - 1, i + 1)]) / 4 / wpeak;
        wv[i] += (v - wv[i]) * 0.3;
      }
    } else {
      // Listening: no samples from the mic here, so a wave whose height is the mic's level.
      const a = st.mode === 'listen' ? 0.15 + st.mic * 0.85 : 0;
      for (let i = 0; i < PTS; i++) {
        const x = i / PTS, target = a * (0.6 * Math.sin(x * 13 + t * 7.3) + 0.4 * Math.sin(x * 29 - t * 11.1));
        wv[i] += (target - wv[i]) * 0.3;
      }
    }
    // Pinned to the middle line at both ends (a Hann taper), so it reads as one wave and not a cut-off clip.
    const pt = (i, k) => [(i / (PTS - 1)) * W, H / 2 - wv[i] * k * (H / 2 - 2) * Math.sin(Math.PI * i / (PTS - 1)) ** 2];
    const path = (k) => {
      wctx.beginPath();
      let [x0, y0] = pt(0, k);
      wctx.moveTo(x0, y0);
      for (let i = 1; i < PTS; i++) { const [x1, y1] = pt(i, k); wctx.quadraticCurveTo(x0, y0, (x0 + x1) / 2, (y0 + y1) / 2); x0 = x1; y0 = y1; }
      wctx.lineTo(x0, y0);
    };
    wctx.lineCap = 'round'; wctx.lineJoin = 'round';
    // An echo underneath, flipped and dim, then the glow, then a bright core.
    path(-0.55); wctx.strokeStyle = 'rgba(70, 140, 255, .35)'; wctx.lineWidth = 1.2; wctx.shadowBlur = 0; wctx.stroke();
    path(1); wctx.strokeStyle = 'rgba(80, 170, 255, .55)'; wctx.lineWidth = 3.2; wctx.shadowColor = '#3d8bff'; wctx.shadowBlur = 8; wctx.stroke();
    path(1); wctx.strokeStyle = '#e9fbff'; wctx.lineWidth = 1.3; wctx.shadowBlur = 0; wctx.stroke();
  };

  const frame = (now) => {
    const dt = Math.min(0.05, (now - last) / 1000); last = now;
    if (!el.classList.contains('on')) { raf = 0; return; }
    // The controls follow what is true now, whatever order a turn's last events arrived in: Cancel used to stay up
    // after an answer ended, because the buttons were last drawn a moment before the turn was marked done.
    if (isBusy() !== shownBusy) syncControls();
    drawGlobe(dt);
    if (drop()) dropStep();
    else if (st.liq || goo.style.display === 'block') { st.liq = null; goo.style.display = 'none'; el.classList.remove('liquid'); }
    // The glows, one each end: steady colour per state (voice/mic react to live audio level, never looping).
    {
      const speak = R.voiceOut?.playing?.(), m = st.mode;
      let l, r;
      if (m === 'listen') { const v = 0.22 + st.mic * 0.78; l = r = v; }
      else if (speak) { const v = 0.25 + (R.voiceOut.level?.() ?? 0.4) * 0.75; l = r = v; }
      else if (m === 'think' || m === 'tool') { l = r = 0.6; }
      else if (m === 'reply') { l = r = 0.55; }
      else if (m === 'ask') { l = r = 0.55; }
      else if (m === 'error') { l = r = 0.55; }
      else { l = r = 0.45; }
      const k = Math.min(1, dt * (m === 'listen' || speak ? 8 : 5));
      st.gl = (st.gl ?? 0.3) + (l - (st.gl ?? 0.3)) * k;
      st.gr = (st.gr ?? 0.3) + (r - (st.gr ?? 0.3)) * k;
      el.style.setProperty('--gl', st.gl.toFixed(3));
      el.style.setProperty('--gr', st.gr.toFixed(3));
    }
    // The waveform: the voice while it talks, the mic while it listens.
    const playing = R.voiceOut?.playing?.();
    // Gaps between voice chunks don't flip it back and forth: 'talk' holds for 400 ms of silence.
    if (playing) { st.talkAt = now; if (!st.listening && st.mode !== 'listen' && st.mode !== 'talk' && st.mode !== 'error' && st.mode !== 'ask') setMode('talk', ''); }
    else if (st.mode === 'talk' && now - (st.talkAt ?? 0) > 400) setMode('done', '');
    if (st.mode === 'listen' || st.mode === 'talk') drawWave(now / 1000);
    renderActivity(now);
    const curActivity = activityCurrent();
    if (st.activityOn && curActivity && !playing && !st.listening && st.mode !== 'listen' && st.mode !== 'ask') {
      if (st.activityOpen && st.activityTickAt && now - st.activityTickAt > 6000) setMode('error', "Jarvis isn't responding", true);
      else if (curActivity.state === 'running' || curActivity.state === 'waiting') setMode(activityMode(curActivity), activityWords(now), true);
    }
    // Listening (a hold, the listen lock, a Live call) is the capsule's own: no timer closes it under an open mic.
    const hearing = st.listening || st.listenLock;
    if (!hearing && st.activityDoneAt && !st.activityOpen && now - st.activityDoneAt > 5000 && !st.text && !st.pinnedText && !st.prompt && !st.agents.length && !monitorBusy()) { st.activityDoneAt = 0; close(); }
    // Persistence rule: when output text is displayed, never auto-dismiss on a timer; wait for deliberate Minimize or Close.
    if (st.open && st.lingerAt && !st.prompt && !st.text && !st.pinnedText && !st.agents.some((a) => a.state === 'working' || a.state === 'waiting') && !monitorBusy()) {
      const speaking = st.speech ? !R.voiceOut?.finished?.(st.speech) : playing;
      if (speaking || st.hover || hearing) st.lingerAt = now;
      else if (now - st.lingerAt > st.linger) close();
    }
    raf = requestAnimationFrame(frame);
  };

  // ---------- liquid ----------
  // pour('out'): the capsule leaves the notch like water: the notch bulges, a neck stretches down with the pill, thins
  // and splits, two droplets fall after it and merge in, the pill wobbles as it settles. pour('in') runs it backwards:
  // the notch reaches down, the pill squashes, stretches up into it and melts away.
  const OUT_MS = 820, IN_MS = 620;
  const pour = (dir) => {
    if (!drop() || reduced() || st.pos) { st.liq = null; goo.style.display = 'none'; el.classList.remove('liquid'); return; }
    st.liq = { dir, t0: performance.now(), dropped: false };
    el.classList.add('liquid');
    goo.style.display = 'block';
    // Squash and stretch on the capsule itself, stepped by the frame loop (jellyStep).
    st.jelly = { kf: dir === 'out' ? JELLY_OUT : JELLY_IN, t0: st.liq.t0, ms: dir === 'out' ? OUT_MS : IN_MS };
  };
  // [time, x, y]. Out: it stretches as it pulls away, pinches off, and the release bounces it wide, then settles.
  // In: it squashes, stretches up toward the notch as the neck takes it, and is drawn in.
  const JELLY_OUT = [[0, 0.5, 0.6], [0.4, 0.9, 1.14], [0.62, 1.06, 0.9], [0.82, 0.985, 1.02], [1, 1, 1]];
  const JELLY_IN = [[0, 1, 1], [0.2, 1.05, 0.9], [0.58, 0.86, 1.14], [1, 0.5, 0.6]];
  // cubic-bezier(.33, .1, .3, 1), the jelly's easing.
  const ease = (t) => {
    let u = t;
    for (let i = 0; i < 6; i++) { const x = 3 * 0.33 * u * (1 - u) ** 2 + 3 * 0.3 * u * u * (1 - u) + u ** 3 - t, d = 3 * 0.33 * (1 - u) ** 2 + 6 * (0.3 - 0.33) * u * (1 - u) + 3 * (1 - 0.3) * u * u; if (Math.abs(d) < 1e-6) break; u = clamp(u - x / d, 0, 1); }
    return 3 * 0.1 * u * (1 - u) ** 2 + 3 * u * u * (1 - u) + u ** 3;
  };
  // The capsule's scale this frame: the jelly while it pours, times a slight swell while the cursor is on it.
  const jellyStep = (now) => {
    let sx = 1, sy = 1;
    const j = st.jelly;
    if (j) {
      const t = ease(clamp((now - j.t0) / j.ms, 0, 1));
      let k = 1;
      while (k < j.kf.length - 1 && j.kf[k][0] < t) k++;
      const [ta, xa, ya] = j.kf[k - 1], [tb, xb, yb] = j.kf[k], f = tb > ta ? clamp((t - ta) / (tb - ta), 0, 1) : 1;
      sx = xa + (xb - xa) * f; sy = ya + (yb - ya) * f;
      if (now - j.t0 >= j.ms) st.jelly = null;
    }
    st.hs = (st.hs ?? 1) + ((el.classList.contains('hov') ? 1.035 : 1) - (st.hs ?? 1)) * 0.25;
    if (Math.abs(st.hs - 1) < 0.001) st.hs = 1;
    el.style.scale = sx === 1 && sy === 1 && st.hs === 1 ? '' : `${(sx * st.hs).toFixed(4)} ${(sy * st.hs).toFixed(4)}`;
  };
  const liquidStep = (now) => {
    const q = st.liq;
    if (!q) return;
    const n = notch(), u = clamp((now - q.t0) / (q.dir === 'out' ? OUT_MS : IN_MS), 0, 1);
    const r = el.getBoundingClientRect(), cx = n.x + n.w / 2;
    // The goo layer is a 760×140 box centred on the notch; everything in it is placed relative to that.
    const ox = cx - 380;
    goo.style.left = `${ox}px`;
    // The notch blob stays the notch (black on black), or a lip above the top edge on screens without one.
    const top = n.real ? 0 : -24, base = n.real ? n.h : 0, nw = n.real ? n.w : 120;
    // Inset: the blur's threshold grows a shape by a few px, and nothing may show around the real notch.
    place(gNotch, { left: `${cx - nw / 2 + 4 - ox}px`, top: `${top}px`, width: `${nw - 8}px`, height: `${base - top - 4}px` });
    // The tongue: a stream from the middle of the notch. Out: it holds on to the top of the pill as it falls, then
    // thins and pulls back up, and the stream splits. In: it reaches down, takes hold, and the pill rises up it.
    const reach = r.top + r.height * 0.4;
    let len, wid;
    if (q.dir === 'out') {
      // Holds the pill as it falls (a wide neck), then thins to a thread and snaps back up into the notch.
      if (u < 0.4) { len = reach; wid = 0.5 - 0.12 * (u / 0.4); }
      else { const k = clamp((u - 0.4) / 0.22, 0, 1), e = k * k * (3 - 2 * k); len = reach + (base - 14 - reach) * e; wid = 0.38 - 0.32 * e; }
    } else {
      // Reaches down, takes hold, widens as the pill rises into it.
      const k = clamp(u / 0.35, 0, 1), e = 1 - (1 - k) * (1 - k);
      len = base - 14 + (reach - base + 14) * e; wid = 0.08 + 0.42 * k;
    }
    place(gTongue, { left: `${cx - (nw * wid) / 2 - ox}px`, top: `${top}px`, width: `${nw * wid}px`, height: `${Math.max(0, len - top)}px` });
    // The pill blob follows the capsule exactly (its live box, jelly included).
    place(gPill, { left: `${r.left - ox}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px`, borderRadius: `${r.height / 2}px` });
    // Droplets: split off as the neck breaks, fall into the pill and merge.
    gDrops.forEach((d, i) => {
      const p = q.dir === 'out' ? clamp((u - 0.6 - i * 0.07) / 0.22, 0, 1) : 0;
      if (p <= 0 || p >= 1) { place(d, { display: 'none' }); return; }
      const size = (i ? 6 : 9) * (1 - p * 0.4), x = cx + (i ? 7 : -5) - size / 2, y0 = base + 2, y1 = r.top + r.height * 0.3;
      place(d, { display: 'block', left: `${x - ox}px`, top: `${y0 + (y1 - y0) * p * p}px`, width: `${size}px`, height: `${size}px` });
    });
    // The contents come in the moment the neck snaps, not after the wobble: words should never wait on the motion.
    // Once the neck has snapped (u 0.62) the goo has nothing left to show; its copy of the pill trails the real one by a
    // frame while it springs, so it's hidden at once (else a sliver of it peeks out above the capsule).
    if (q.dir === 'out' && u >= 0.55) el.classList.remove('liquid');
    if (q.dir === 'out' && u >= 0.64) { st.liq = null; goo.style.display = 'none'; refit(); return; }
    if (u >= 1) {
      if (q.dir === 'out') { st.liq = null; el.classList.remove('liquid'); goo.style.display = 'none'; refit(); }
      else { st.liq = null; goo.style.display = 'none'; }
    }
  };

  // Drop: the lens looks at the cursor. The pill itself stays put under the notch.
  const dropStep = () => {
    const now = performance.now();
    jellyStep(now);
    const r = el.getBoundingClientRect();
    liquidStep(now);
    let look = [0, 0];
    if (st.open && !st.liq && st.px != null) {
      const cx = r.left + r.width / 2, cy = r.top + r.height / 2, dx = st.px - cx, dy = st.py - cy, dist = Math.hypot(dx, dy);
      if (dist < 520) look = [clamp(dx / 260, -1, 1), clamp(dy / 200, -1, 1)];
    }
    jst.look = look;
  };

  // ---------- standalone thought box (used when notch mode is 'off' / Classic cursor mode) ----------
  const jtCss = document.createElement('style');
  jtCss.textContent = `
    .jt-box {
      position: fixed; left: 20px; bottom: 24px; width: 340px; max-width: calc(100vw - 40px);
      background: rgba(10, 10, 14, 0.94); color: rgba(255, 255, 255, 0.9);
      border: 1px solid rgba(255, 255, 255, 0.14); border-radius: 14px;
      box-shadow: 0 16px 38px rgba(0, 0, 0, 0.48), 0 2px 8px rgba(0, 0, 0, 0.28);
      font: 430 12px/1.45 -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, sans-serif;
      z-index: 2147483645; pointer-events: auto; user-select: none; -webkit-user-select: none;
      opacity: var(--jarvis-opacity, 1); overflow: hidden;
    }
    .jt-box[hidden] { display: none !important; }
    .jt-head {
      display: flex; align-items: center; justify-content: space-between; gap: 6px;
      padding: 7px 10px; border-bottom: 1px solid rgba(255, 255, 255, 0.08);
      cursor: grab; background: rgba(255, 255, 255, 0.03);
    }
    .jt-head:active { cursor: grabbing; }
    .jt-title { font: 600 10.5px/1 -apple-system, BlinkMacSystemFont, system-ui, sans-serif; letter-spacing: 0.05em; text-transform: uppercase; color: rgba(94, 234, 212, 0.92); }
    .jt-acts { display: flex; align-items: center; gap: 4px; }
    .jt-body {
      padding: 8px 11px 10px; max-height: 190px; overflow-y: auto;
      font: 430 11.5px/1.42 "SF Mono", ui-monospace, Menlo, Consolas, monospace;
      color: rgba(255, 255, 255, 0.78); white-space: pre-wrap; word-break: break-word;
      user-select: text; -webkit-user-select: text; scrollbar-width: thin;
    }
    .jt-box.min .jt-body { display: none; }
    .jt-box.has-alert { border-color: rgba(255, 207, 134, 0.72); box-shadow: 0 16px 38px rgba(0, 0, 0, 0.48), 0 0 18px rgba(255, 184, 77, 0.34); }
  `;
  document.head.appendChild(jtCss);
  const jtBox = document.createElement('div');
  jtBox.className = 'jt-box';
  jtBox.hidden = true;
  jtBox.innerHTML = `
    <div class="jt-head">
      <span class="jt-title">⋮⋮ Thought process</span>
      <div class="jt-acts">
        <button type="button" class="nc-bbtn jt-agents" hidden title="Show running agents">Agents</button>
        <button type="button" class="nc-bbtn jt-copy" title="Copy thought process">Copy</button>
        <button type="button" class="nc-bbtn jt-min" title="Minimize">−</button>
        <button type="button" class="nc-bbtn jt-close" title="Hide thought process">×</button>
      </div>
    </div>
    <div class="jt-body">Waiting for reasoning or tool activity…</div>
  `;
  document.body.appendChild(jtBox);
  const jtBody = jtBox.querySelector('.jt-body');
  const jtMinBtn = jtBox.querySelector('.jt-min');
  const jtAgentsBtn = jtBox.querySelector('.jt-agents');
  const syncThoughtViews = () => {
    const lines = [];
    if (st.toolsLog.length) lines.push(...st.toolsLog.map((t) => `• ${t}`));
    if (st.thoughts.trim()) lines.push(st.thoughts.trim());
    const content = lines.join('\n') || (R.notch._busy?.() ? 'Thinking…' : 'No thoughts recorded for this turn yet.');
    thoughtsBodyEl.textContent = content;
    thoughtsBodyEl.scrollTop = thoughtsBodyEl.scrollHeight;
    jtBody.textContent = content;
    jtBody.scrollTop = jtBody.scrollHeight;
    jtBox.hidden = !(st.showThoughts && !R.notch.enabled);
    syncControls();
    if (st.open) refit();
  };
  jtBox.querySelector('.jt-copy').addEventListener('click', (e) => {
    e.stopPropagation();
    R.copyText?.(jtBody.textContent || '', e.currentTarget); // a log, copied as it is
  });
  jtMinBtn.addEventListener('click', (e) => {
    e.stopPropagation();
    const min = jtBox.classList.toggle('min');
    jtMinBtn.textContent = min ? '+' : '−';
  });
  jtBox.querySelector('.jt-close').addEventListener('click', (e) => {
    e.stopPropagation();
    st.showThoughts = false;
    syncThoughtViews();
    renderActivity();
    R.notch.onThoughtsOff?.();
    R.send?.({ type: 'set_thoughts', on: false });
  });
  let jtDrag = null;
  jtBox.querySelector('.jt-head').addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    const r = jtBox.getBoundingClientRect();
    jtDrag = { id: e.pointerId, ox: e.clientX - r.left, oy: e.clientY - r.top };
    e.currentTarget.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  });
  jtBox.querySelector('.jt-head').addEventListener('pointermove', (e) => {
    if (!jtDrag || e.pointerId !== jtDrag.id) return;
    const r = jtBox.getBoundingClientRect();
    const x = clamp(e.clientX - jtDrag.ox, 6, innerWidth - r.width - 6);
    const y = clamp(e.clientY - jtDrag.oy, 6, innerHeight - r.height - 6);
    jtBox.style.left = `${Math.round(x)}px`;
    jtBox.style.top = `${Math.round(y)}px`;
    jtBox.style.bottom = 'auto';
  });
  const endJtDrag = (e) => { if (jtDrag && e.pointerId === jtDrag.id) jtDrag = null; };
  jtBox.querySelector('.jt-head').addEventListener('pointerup', endJtDrag);
  jtBox.querySelector('.jt-head').addEventListener('pointercancel', endJtDrag);

  // ---------- pointer & drag ----------
  const within = (r, x, y) => r && r.width > 0 && r.height > 0 && x >= r.left && x <= r.right && y >= r.top && y <= r.bottom;
  const inside = (x, y) => {
    if (!jtBox.hidden && within(jtBox.getBoundingClientRect(), x, y)) return true;
    if (!st.open) return false;
    if (within(el.getBoundingClientRect(), x, y)) return true;
    if (shape === 'full' && within(bodyEl.getBoundingClientRect(), x, y)) return true;
    return false;
  };
  // Whenever the capsule or thought box is visible, pointer events on it are interactive (drag, minimize, close, copy, cancel).
  const takes = () => st.open || !jtBox.hidden;
  R.notchHit = (x, y, sample = true) => {
    if (!sample) return inside(x, y) && takes();
    st.px = x; st.py = y;
    const on = inside(x, y);
    st.hover = on;
    el.classList.toggle('hov', on && drop() && shape === 'compact' && !st.dragging);
    const take = on && takes();
    hot(take);
    return take;
  };
  // Linux takes clicks by region (host.js): the capsule's box, while it has something to click.
  R.notchTakes = () => (st.open || !jtBox.hidden) && takes();
  R.notchRect = () => {
    if (!st.open) return !jtBox.hidden ? (() => { const r = jtBox.getBoundingClientRect(); return [r.left, r.top, r.width, r.height]; })() : null;
    const a = el.getBoundingClientRect(), b = shape === 'full' ? bodyEl.getBoundingClientRect() : a;
    const l = Math.min(a.left, b.left), t = Math.min(a.top, b.top);
    return [l, t, Math.max(a.right, b.right) - l, Math.max(a.bottom, b.bottom) - t];
  };

  const toggleFold = (by = 'button') => {
    if (!hasBody() && !(st.text || st.pinnedText)) return;
    st.folded = !st.folded;
    R.trace?.('capsule_fold', { folded: st.folded, by });
    if (st.folded) st.preFoldW = st.minW; else st.minW = st.preFoldW ?? 0;
    apply(want());
    const activeText = st.text || st.pinnedText || '';
    setMode(st.mode, st.folded && activeText ? `${activeText.replace(/\s+/g, ' ').slice(0, 28).trim()}…` : '');
  };

  const dismissOutput = () => {
    st.text = ''; st.pinnedText = ''; st.heard = ''; st.thoughts = ''; st.toolsLog = [];
    st.folded = false; st.lingerAt = 0; st.speech = null; st.bodyOff = null;
    textEl.textContent = '';
    clearChain();
    syncThoughtViews();
    if (R.notch._busy?.() || st.agents.length > 0 || monitorBusy() || st.mode === 'listen') {
      apply(want());
    } else {
      close();
    }
  };

  // Cancel on the capsule stops the answer that is running (the sidecar's one Stop path), and only that. Background
  // agents are separate jobs: each has its own Cancel on its row, so one press never takes them all down.
  const cancelActiveWork = () => { R.send?.({ type: 'cancel_turn' }); };

  const toggleThoughts = () => {
    st.showThoughts = !st.showThoughts;
    if (st.showThoughts && st.folded) st.folded = false;
    syncThoughtViews();
    renderActivity();
    if (!st.showThoughts) R.notch.onThoughtsOff?.();
    if (st.open) apply(want());
    R.send?.({ type: 'set_thoughts', on: st.showThoughts });
  };

  const syncMonitorUi = () => {
    const m = st.monitor || {};
    const active = Number(m.activeCount) || 0;
    const unread = Number(m.unreadCount) || 0;
    const expanded = !!R.agentBox?.isExpanded;
    // The agents' corner folded away with something in it (agent-home.js): this button is then the way back, so it
    // shows even with nothing active, and says so in words (not by colour alone).
    const folded = !!R.agentHome?.foldedWithContent;
    const showBtn = active > 0 || unread > 0 || expanded || folded;
    const counts = active > 0 && unread > 0
      ? `Agents ${active} · !${unread}`
      : active > 0
        ? `Agents ${active}`
        : unread > 0
          ? `Alert !${unread}`
          : 'Agents';
    const text = folded ? `${counts} · folded` : counts;
    const sev = m.highestSeverity || (unread > 0 ? 'warn' : '');
    for (const b of [btnAgents, rbtnAgents, jtAgentsBtn]) {
      if (!b) continue;
      b.hidden = !showBtn;
      b.textContent = text;
      b.classList.toggle('has-alert', unread > 0);
      b.dataset.active = String(expanded);
      b.dataset.folded = String(folded);
      b.dataset.severity = sev;
      b.title = folded ? 'Bring the agents card back' : (m.compactText || 'Show running agents');
    }
    el.classList.toggle('has-alert', unread > 0);
    el.dataset.alertSeverity = unread > 0 ? (sev || 'warn') : '';
    jtBox.classList.toggle('has-alert', unread > 0);
  };

  const anchorRect = () => {
    if (st.open) {
      const r = el.getBoundingClientRect();
      return {
        left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height,
        docked: sideNow(),
        full: shape === 'full',
        bodyRect: shape === 'full' ? bodyEl.getBoundingClientRect() : null,
      };
    }
    if (!jtBox.hidden) {
      const r = jtBox.getBoundingClientRect();
      return { left: r.left, top: r.top, right: r.right, bottom: r.bottom, width: r.width, height: r.height, kind: 'thoughts' };
    }
    return null;
  };

  // One rule for every Agents button (agent-home.js, agentHomeButtonAction): a folded agents' corner with something
  // in it comes back first; in every other case the press opens or closes the running-agents box, as it always did.
  const toggleAgentBox = () => {
    const home = R.agentHome;
    if (home && R.agentHomeButtonAction?.({ folded: home.folded, hasContent: home.hasContent }) === 'restore') home.unfold();
    else R.agentBox?.toggle?.();
    syncMonitorUi();
  };

  btnAgents?.addEventListener('click', (e) => { e.stopPropagation(); toggleAgentBox(); });
  rbtnAgents?.addEventListener('click', (e) => { e.stopPropagation(); toggleAgentBox(); });
  jtAgentsBtn?.addEventListener('click', (e) => { e.stopPropagation(); toggleAgentBox(); });

  btnThoughts.addEventListener('click', (e) => { e.stopPropagation(); toggleThoughts(); });
  rbtnThoughts.addEventListener('click', (e) => { e.stopPropagation(); toggleThoughts(); });
  btnCopy.addEventListener('click', (e) => {
    e.stopPropagation();
    R.copyArtifact?.(st.text || st.pinnedText || '', btnCopy);
  });
  btnCopyThoughts.addEventListener('click', (e) => {
    e.stopPropagation();
    R.copyText?.(thoughtsBodyEl.textContent || '', btnCopyThoughts); // a log, copied as it is
  });
  btnStop.addEventListener('click', (e) => { e.stopPropagation(); cancelActiveWork(); });
  rbtnStop.addEventListener('click', (e) => { e.stopPropagation(); cancelActiveWork(); });
  btnMin.addEventListener('click', (e) => { e.stopPropagation(); toggleFold(); });
  rbtnMin.addEventListener('click', (e) => { e.stopPropagation(); toggleFold(); });
  btnClose.addEventListener('click', (e) => { e.stopPropagation(); dismissOutput(); });
  rbtnClose.addEventListener('click', (e) => { e.stopPropagation(); dismissOutput(); });

  // Back to the usual place, under the top edge in the middle; the saved place is forgotten with it.
  const resetPosition = () => {
    st.pos = null; st.bodyOff = null;
    keepPos();
    if (st.open) apply(want()); else syncLook();
  };
  // Double-click mark to snap back to default top-center position.
  $('.nc-mark').addEventListener('dblclick', (e) => {
    e.stopPropagation();
    resetPosition();
  });

  // Dragging the pill (.nc-row) moves the entire shell anywhere on screen; shape adapts to placement: flat anywhere,
  // the notch shape at the top edge, upright against the left or right edge.
  // A short click (< 5px movement) folds or restores the output body instead of trapping it in a loop.
  let pillDrag = null;
  const rowEl = $('.nc-row');
  rowEl.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    const r = el.getBoundingClientRect(), up = !!sideNow();
    pillDrag = {
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      // Where on the pill it was taken hold of: how far along it (as a share of its length, since a flat pill and
      // an upright one are not equally long), and how far across. That point stays under the pointer whether the
      // pill is lying flat or standing upright, so it doesn't jump away when it turns.
      along: clamp(up ? (e.clientY - r.top) / (r.height || 1) : (e.clientX - r.left) / (r.width || 1), 0, 1),
      across: up ? DROP_ROW / 2 : clamp(e.clientY - r.top, 0, DROP_ROW),
      moved: false,
    };
    st.dragging = true;
    rowEl.setPointerCapture?.(e.pointerId);
    e.preventDefault();
  });
  rowEl.addEventListener('pointermove', (e) => {
    if (!pillDrag || e.pointerId !== pillDrag.id) return;
    const dx = e.clientX - pillDrag.startX, dy = e.clientY - pillDrag.startY;
    if (!pillDrag.moved && Math.hypot(dx, dy) < 5) return;
    pillDrag.moved = true;
    const was = sideNow(), side = sideFor(e.clientX, was);
    const place = () => {
      const r = el.getBoundingClientRect(), len = st.len || Math.max(r.width, r.height), held = pillDrag.along * len;
      const cx = clamp(e.clientX - held + len / 2, len / 2 + 8, innerWidth - len / 2 - 8);
      // Docked: it slides along its edge (applySide keeps it on the screen). Free: it follows the pointer.
      st.pos = side
        ? { cx, y: e.clientY - held, side }
        : { cx, y: clamp(e.clientY - pillDrag.across, 0, innerHeight - 48) };
      apply(want());
    };
    place();
    if (side !== was) place(); // it turned, and its length changed with it: placed again by the length it has now
  });
  const endPillDrag = (e) => {
    if (!pillDrag || e.pointerId !== pillDrag.id) return;
    const wasMoved = pillDrag.moved;
    pillDrag = null;
    st.dragging = false;
    if (wasMoved) {
      keepPos();
      R.trace?.('capsule_move', { side: sideNow() ?? '' });
    } else if (!st.prompt && (st.text || st.pinnedText)) {
      toggleFold('pill');
    }
  };
  rowEl.addEventListener('pointerup', endPillDrag);
  rowEl.addEventListener('pointercancel', endPillDrag);

  // Dragging the output header (.nc-bdrag) moves the detached output body independently (or the whole shell when docked).
  let bodyDrag = null;
  const bdragEl = $('.nc-bdrag');
  bdragEl.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    const r = el.getBoundingClientRect();
    bodyDrag = {
      id: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      dx0: st.bodyOff?.dx ?? 0,
      dy0: st.bodyOff?.dy ?? 0,
      cx0: r.left + r.width / 2,
      y0: r.top,
    };
    st.dragging = true;
    bdragEl.setPointerCapture?.(e.pointerId);
    e.preventDefault();
    e.stopPropagation();
  });
  bdragEl.addEventListener('pointermove', (e) => {
    if (!bodyDrag || e.pointerId !== bodyDrag.id) return;
    const dx = e.clientX - bodyDrag.startX, dy = e.clientY - bodyDrag.startY;
    if (drop()) {
      st.bodyOff = { dx: bodyDrag.dx0 + dx, dy: bodyDrag.dy0 + dy };
    } else {
      const r = el.getBoundingClientRect();
      st.pos = {
        cx: clamp(bodyDrag.cx0 + dx, r.width / 2 + 8, innerWidth - r.width / 2 - 8),
        y: clamp(bodyDrag.y0 + dy, 0, innerHeight - 48),
      };
    }
    apply(want());
  });
  const endBodyDrag = (e) => {
    if (!bodyDrag || e.pointerId !== bodyDrag.id) return;
    bodyDrag = null;
    st.dragging = false;
    if (st.pos) keepPos(); // the notch shape is moved by its output header: that place is kept too
  };
  bdragEl.addEventListener('pointerup', endBodyDrag);
  bdragEl.addEventListener('pointercancel', endBodyDrag);

  addEventListener('resize', () => { if (st.open) apply(shape); });

  // ---------- API ----------
  // A new turn starts clean for incoming tokens, EXCEPT copyable output from the previous turn stays pinned in st.pinnedText
  // until new reply text replaces it or the operator clicks Close (×) — Requirement 11.
  const fresh = ({ keepPinned = true } = {}) => {
    if (keepPinned && st.text && !st.prompt) setPinned(st.text);
    else if (!keepPinned) setPinned('');
    st.text = ''; st.heard = ''; st.prompt = null; st.lingerAt = 0; st.speech = null; st.minW = 0; st.statusW = null; st.follow = true;
    st.thoughts = ''; st.toolsLog = [];
    clearChain();
    if (!st.pinnedText) st.folded = false;
    choicesEl.hidden = true; choicesEl.textContent = '';
    render();
    syncThoughtViews();
    if (st.open) refit();
  };
  // The output kept in the box from an earlier turn only ever changes through here: what it was showing is handed to
  // the pinned outputs (pins.js) instead of vanishing. The one other place it is cleared is the operator's own close
  // (dismissOutput), which is a dismissal and keeps nothing.
  const setPinned = (next) => {
    if (st.pinnedText && st.pinnedText !== next) R.pins?.add(st.pinnedText, { from: 'capsule' });
    st.pinnedText = next;
  };
  const closing = () => !st.open || el.classList.contains('closing') || !!st.retractT;
  const linger = () => {
    const activeText = st.text || st.pinnedText || '';
    const words = (activeText.match(/\S+/g) ?? []).length;
    st.linger = clamp(words * 320, 3000, 14000);
    if (st.activity.length) st.linger = Math.max(st.linger, 5000);
    st.lingerAt = performance.now();
  };
  let notchEnabled = false;
  R.notch = {
    get enabled() { return notchEnabled; },
    set enabled(v) { notchEnabled = !!v; syncThoughtViews(); R.agentBox?.sync?.(); },
    get style() { return st.baseStyle; },
    // The name on the capsule: the look's own (JARVIS, Sarah, …).
    set name(v) { $('.nc-mark').textContent = String(v || 'JARVIS'); if (st.open) apply(shape); },
    // The look in the lens: 'jarvis' (also for any look that's gone) or a person ('sarah', 'adrian', 'rita', 'ultren', 'glayos').
    set look(v) { st.look = String(v || 'jarvis'); jst.swing = null; },
    set style(v) {
      const next = v === 'drop' ? 'drop' : 'spread';
      if (next === st.baseStyle) return;
      st.baseStyle = next;
      if (st.open) apply(want()); else syncLook();
    },
    get active() { return st.open; },
    listen() {
      // A job is running (or an approval card is open): talking is a side lane, so the pill stays Listening for the
      // whole hold without touching the running job's box or letting job updates overwrite 'listen'.
      st.listening = true;
      if (R.notch._busy?.() || st.prompt) { st.heard = ''; setMode('listen', 'Listening'); show(); return; }
      fresh({ keepPinned: true }); setMode('listen', 'Listening'); render(); show();
    },
    listenEnd({ mode, words } = {}) {
      if (st.listenLock) return;
      if (!st.listening && st.mode !== 'listen') return;
      st.listening = false;
      if (mode != null) { setMode(mode, words ?? ''); return; }
      if (st.prompt) { setMode('ask', 'Needs your OK'); return; }
      const cur = activityCurrent();
      if (st.activityOn && cur && (cur.state === 'running' || cur.state === 'waiting')) { setMode(activityMode(cur), activityWords(), true); return; }
      if (R.notch._busy?.()) { setMode(st.text ? 'reply' : 'think', st.text ? '' : 'Thinking'); return; }
      if (st.mode === 'listen') setMode('done', '');
    },
    setListenLock(on, preview = '') {
      st.listenLock = !!on;
      el.dataset.listenLock = st.listenLock ? 'true' : '';
      if (st.listenLock) {
        st.listening = true;
        st.lingerAt = 0;
        if (preview) st.heard = String(preview);
        setMode('listen', 'Listening');
        syncControls();
        show();
        return;
      }
      st.listening = false;
      syncControls();
      if (st.prompt) { setMode('ask', 'Needs your OK'); return; }
      if (R.notch._busy?.()) {
        const cur = activityCurrent();
        if (st.activityOn && cur && (cur.state === 'running' || cur.state === 'waiting')) setMode(activityMode(cur), activityWords(), true);
        else setMode(st.text ? 'reply' : 'think', st.text ? '' : 'Thinking');
      } else if (!st.text && !st.pinnedText && !st.agents.length && !monitorBusy()) {
        close();
      } else {
        setMode('done', '');
      }
    },
    get listenLocked() { return st.listenLock; },
    level(v) { st.mic = clamp(+v || 0, 0, 1); },
    heard(text) { st.heard = String(text ?? ''); if (!st.text) render(); },
    // Where replies show: 'capsule' (default) or 'cursor' (the sidekick's bubble; the capsule shows the state only).
    replies: 'capsule',
    // Replies at the cursor: the capsule shows it's answering, the words are elsewhere.
    replying() { st.tokAt = performance.now(); st.lingerAt = 0; if (!st.listening && st.mode !== 'talk') setMode('reply', 'Answering'); show(); },
    // The answer is being drawn on screen: the capsule folds its text away (one place for the answer) and says so.
    // A click on the pill still opens the text.
    yieldTo(words) { st.folded = true; st.lingerAt = 0; if (!st.listening) setMode('tool', words || 'Showing you'); show(); refit(); },
    // A new request: keeps previous output pinned until new reply tokens stream in, then thinks.
    begin() { st.listening = false; fresh({ keepPinned: true }); this.think(); },
    think(text) {
      if (closing()) fresh({ keepPinned: true });
      st.lingerAt = 0;
      if (st.showThoughts && typeof text === 'string' && text.trim()) {
        st.thoughts += text;
        syncThoughtViews();
      }
      pushChain('Thinking', 'running', { phase: 'thinking' });
      renderChain();
      if (!st.listening && (st.mode !== 'tool' || text == null)) setMode('think', 'Thinking');
      show();
    },
    tool(words) {
      if (closing()) fresh({ keepPinned: true });
      st.lingerAt = 0;
      if (typeof words === 'string' && words.trim()) {
        const w = words.trim();
        if (st.toolsLog[st.toolsLog.length - 1] !== w) {
          st.toolsLog.push(w);
          syncThoughtViews();
        }
        pushChain(w, 'running', { phase: 'tool' });
        renderChain();
      }
      if (!st.listening) setMode('tool', words || 'Working');
      show();
    },
    text(chunk) {
      if (closing()) fresh({ keepPinned: false });
      st.lingerAt = 0;
      if (!st.text) {
        setPinned(''); // a new reply takes the box: the one before it goes to the pinned outputs
        chunk = String(chunk).replace(/^\s+/, '');
      }
      st.text += chunk; st.heard = ''; st.tokAt = performance.now();
      if (!st.listening && !st.folded && st.mode !== 'talk') setMode('reply', '');
      render(); show();
    },
    done({ speech } = {}) {
      // A turn cut short by talking again ends while the mic is already on: the capsule stays listening.
      if ((st.listening || st.mode === 'listen') && st.open) return;
      st.speech = speech ?? null;
      syncThoughtViews();
      if (!st.text && !st.pinnedText && !st.prompt && !st.showThoughts && st.agents.length === 0 && !monitorBusy() && !st.activity.length) { close(); return; }
      if (!st.prompt && !st.folded && st.mode !== 'talk' && st.mode !== 'error') setMode('done', '');
      if (st.text && !st.prompt && st.mode !== 'error') announce(st.text);
      linger();
    },
    fail(message) {
      if ((st.listening || st.mode === 'listen') && st.open) return;
      if (closing()) fresh({ keepPinned: false });
      setPinned('');
      st.text = String(message ?? 'Something went wrong.'); st.speech = null;
      setMode('error', 'Couldn’t finish'); render(); show(); linger(); announce(st.text);
    },
    // A line on its own (a reminder, a greeting): if copyable output is already pinned/visible, keep it and show status.
    say(text) {
      if (R.notch._busy?.() && (st.text || st.pinnedText)) return;
      if (st.text) setPinned(st.text);
      st.text = ''; this.text(text); this.done();
    },
    // The reply moved to the research card: the capsule stops showing it.
    reset() { st.text = ''; setPinned(''); st.heard = ''; render(); },
    setThoughts(on) {
      st.showThoughts = !!on;
      syncThoughtViews();
      renderActivity();
      if (!st.showThoughts) R.notch.onThoughtsOff?.();
      if (st.open) apply(want());
    },
    recordThought(text) {
      if (st.showThoughts && typeof text === 'string' && text.trim()) {
        st.thoughts += text;
        syncThoughtViews();
      }
    },
    recordTool(words) {
      if (typeof words === 'string' && words.trim()) {
        const w = words.trim();
        if (st.toolsLog[st.toolsLog.length - 1] !== w) {
          st.toolsLog.push(w);
          syncThoughtViews();
        }
      }
    },
    clearThoughts() {
      st.thoughts = ''; st.toolsLog = [];
      syncThoughtViews();
    },
    get thoughtsShown() { return st.showThoughts; },
    setActivity(on) {
      st.activityOn = on !== false;
      renderActivity();
      renderChain();
      // Off clears only a status the activity strip put there. The capsule's own (its turn's Thinking, a reply,
      // Couldn't finish, listening, an Allow prompt) stays: the mode names overlap, so it goes by who set it.
      if (!st.activityOn && st.actMode) setMode(null, '');
      if (st.open) apply(want());
    },
    activity(e) {
      if (!e || !Number.isFinite(e.seq)) return;
      if (e.phase === 'thought' && !st.showThoughts) return;
      const ev = { ...e, seenAt: performance.now() };
      if (ev.phase === 'heard') { st.activity = []; st.chain = []; st.chainVer++; }
      st.activity.push(ev);
      st.activity.sort((a, b) => a.seq - b.seq);
      if (st.activity.length > 30) st.activity.splice(0, st.activity.length - 30);
      pushChain(ev.text, ev.state, { phase: ev.phase });
      if (ev.phase === 'heard') { st.activityOpen = true; st.activityDoneAt = 0; st.plan = null; st.planDismissedTurn = null; }
      if (ev.phase === 'done' || ev.phase === 'refused' || ev.phase === 'stopped') { st.activityOpen = false; st.activityDoneAt = performance.now(); st.plan = null; st.planDismissedTurn = null; }
      st.activityTickAt = performance.now();
      renderActivity();
      renderChain();
      if (!st.activityOn || !notchEnabled) return;
      if (!st.listening) setMode(activityMode(ev), activityWords(), true);
      show();
      refit();
    },
    activityTick() {
      st.activityTickAt = performance.now();
    },
    setPlan(e) {
      if (!e || !Array.isArray(e.steps)) return;
      if (e.turn != null && e.turn === st.planDismissedTurn) return; // the × dismissed this turn's plan, not every later one
      const prevSteps = st.plan && st.plan.turn === (e.turn ?? null) ? st.plan.steps : [];
      const nextSteps = e.steps.map((s) => ({ text: String(s.text ?? ''), state: String(s.state ?? '') }));
      for (let i = 0; i < nextSteps.length; i++) {
        const s = nextSteps[i], p = prevSteps[i];
        if (!s.text) continue;
        if (s.state === 'now' && p?.state !== 'now') pushChain(s.text, 'running', { phase: 'plan' });
        else if ((s.state === 'ok' || s.state === 'bad') && p?.state !== s.state) pushChain(s.text, s.state === 'ok' ? 'done' : 'failed', { phase: 'plan' });
      }
      st.plan = { turn: e.turn ?? null, head: e.head || 'Plan', steps: nextSteps };
      planEl.hidden = true;
      renderChain();
      if (st.open) refit();
    },
    // Background agents still working or waiting for a yes (host.js keeps the list): shown in the capsule with what
    // each is doing and its own Cancel. In capsule mode they bring the capsule out by themselves and hold it open;
    // when the last one ends, a capsule with nothing else in it folds away.
    setAgents(list) {
      const had = st.agents.length;
      st.agents = Array.isArray(list) ? list.filter((a) => a && a.id && (a.state === 'working' || a.state === 'waiting' || a.state === 'stop_failed')) : [];
      renderAgents();
      syncControls();
      const n = st.agents.length, idle = !R.notch._busy?.() && !st.prompt && (st.mode == null || st.mode === 'done' || st.mode === 'agents');
      if (n) {
        if (idle) setMode('agents', n === 1 ? '1 agent working' : `${n} agents working`);
        if (st.open) refit(); else if (notchEnabled) show();
      } else if (had && st.open) {
        if (st.mode === 'agents') setMode('done', '');
        if (!st.text && !st.pinnedText && !st.prompt && !R.notch._busy?.()) linger();
        refit();
      }
    },
    onStopFailed(m) {
      const id = String(m?.id ?? '');
      if (!id) return;
      const idx = st.agents.findIndex((a) => String(a.id) === id);
      if (idx < 0) return;
      st.agents[idx] = {
        ...st.agents[idx],
        state: 'stop_failed',
        reason: m.error || st.agents[idx].reason || 'Could not stop process',
        survivors: Array.isArray(m.survivors) ? m.survivors.slice() : (st.agents[idx].survivors ?? []),
      };
      renderAgents();
      if (st.open) refit();
    },
    // Unified agent monitor & notifications state (internal Jarvis + external AgentOps runs):
    // attaches a steady attention/agents affordance directly to the active-screen thought/status bar.
    setAgentMonitor(snap) {
      const had = monitorBusy();
      const sum = snap?.summary && typeof snap.summary === 'object' ? snap.summary : {};
      st.monitor = {
        activeCount: Number(sum.activeCount) || 0,
        unreadCount: Number(sum.unreadCount) || 0,
        attentionCount: Number(sum.attentionCount) || 0,
        totalCount: Number(sum.totalCount) || 0,
        highestSeverity: sum.highestSeverity ?? null,
        compactText: String(sum.compactText ?? ''),
      };
      syncMonitorUi();
      const nowBusy = monitorBusy();
      const idle = !R.notch._busy?.() && !st.prompt && (st.mode == null || st.mode === 'done' || st.mode === 'agents');
      if (nowBusy) {
        if (idle) {
          if (st.monitor.unreadCount > 0) {
            const u = st.monitor.unreadCount;
            setMode('agents', u === 1 ? '1 agent alert' : `${u} agent alerts`);
          } else if (st.agents.length === 0) {
            const a = st.monitor.activeCount;
            setMode('agents', a === 1 ? '1 agent active' : `${a} agents active`);
          }
        }
        if (st.open) refit(); else if (notchEnabled) show();
      } else if (had && st.open) {
        if (st.mode === 'agents' && st.agents.length === 0) setMode('done', '');
        if (!st.text && !st.pinnedText && !st.prompt && !R.notch._busy?.() && st.agents.length === 0) linger();
        refit();
      }
      R.agentBox?.sync?.();
    },
    anchorRect,
    syncMonitorButtons: syncMonitorUi,
    resetPosition,
    // The side edge it is docked to ('left' | 'right'), or null; and the rule that decides it while it is dragged.
    get docked() { return sideNow(); },
    sideFor,
    dismissOutput,
    // Allow / Don't allow. onChoose(i): the first answers yes. The host's hidden field still takes Y, N, Tab, Enter.
    prompt(question, choices, onChoose) {
      if (closing()) fresh({ keepPinned: true });
      const me = { onChoose };
      st.prompt = me; st.lingerAt = 0; st.folded = false;
      st.reply = st.text || st.pinnedText; // the reply so far comes back once it's answered
      st.text = String(question ?? '');
      if (!st.listening) setMode('ask', 'Needs your OK');
      announce(st.text);
      choicesEl.textContent = '';
      choices.forEach((c, i) => {
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = c;
        b.addEventListener('click', (e) => { e.stopPropagation(); onChoose(i, e.isTrusted === true); });
        choicesEl.appendChild(b);
      });
      const keys = document.createElement('span');
      keys.className = 'nc-keys'; keys.textContent = choices.length >= 3 ? 'Y once · S session · N deny' : 'Y or N';
      choicesEl.appendChild(keys);
      choicesEl.hidden = false;
      render(); show();
      return {
        select: (i) => [...choicesEl.querySelectorAll('button')].forEach((b, j) => b.classList.toggle('sel', j === i)),
        close: (outcome) => {
          if (st.prompt !== me) return; // already answered, or the capsule went away
          st.prompt = null; choicesEl.hidden = true;
          st.text = st.reply ?? ''; st.reply = null; render();
          if (st.listening) return;
          if (outcome) { setMode('done', String(outcome)); if (!R.notch._busy?.()) linger(); }
          else if (R.notch._busy?.()) R.notch.think();
          else if (!st.text && !st.pinnedText) close();
          else { setMode('done', ''); linger(); }
        },
        set() {}, focus() {},
      };
    },
    close,
    rect: () => R.notchRect(),
    // The host says whether a turn is still going, so an answered prompt goes back to thinking instead of closing.
    _busy: null,
  };
  // The one policy every box follows (surface.js).
  R.surface?.add({
    id: 'capsule', title: 'Capsule and its output box', el, move: true, opacity: 'css',
    close: dismissOutput, copy: () => st.text || st.pinnedText || '', cancel: cancelActiveWork,
  });
  R.surface?.add({
    id: 'thoughts', title: 'Thought process', el: jtBox, move: true, opacity: 'css',
    close: () => { if (st.showThoughts) toggleThoughts(); }, copy: () => jtBody.textContent || '',
  });
})();
