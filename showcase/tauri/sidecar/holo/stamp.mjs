// The build stamp: the overlay's hologram bundle and this sidecar are built together (showcase/tauri/build.sh), and a
// bundle from another build must not draw. In jarvis-live a stale bundle answered nothing and the user saw "nothing on
// my screen"; here it says so in words instead.
/* global HOLO_BUILD */
export const OWN_BUILD = typeof HOLO_BUILD === 'string' ? HOLO_BUILD : 'dev';

/** seen: the build the overlay reported (holo_hello), or null when it hasn't. */
export function checkStamp(seen, own = OWN_BUILD) {
  if (own === 'dev') return { ok: true, why: null };
  if (!seen) return { ok: false, why: "The screen hasn't said which build its 3D drawing code is from (it may not have loaded). Rebuild Jarvis (start-jarvis.ps1 -Build)." };
  if (seen === own) return { ok: true, why: null };
  return { ok: false, why: `Jarvis's 3D drawing code is from another build (seen ${seen}, expected ${own}). Rebuild Jarvis (start-jarvis.ps1 -Build).` };
}
