// What a hologram frame measures, read back from the very pixels a card shows (Jarvis's windows are hidden from screen
// capture, so this is the only way anyone sees what was drawn). Measurements only, never taste: drawn or blank, washed
// out, too dark, too slow. The user's score is the only verdict on how a look looks.

/** The stage's space backdrop (opaque, so "drawn" means "not the backdrop's colour"); models stand on a studio grey. */
export const BACKGROUND = [5, 8, 12];
const covered = (d, i, bg) => d[i + 3] > 8 && Math.abs(d[i] - bg[0]) + Math.abs(d[i + 1] - bg[1]) + Math.abs(d[i + 2] - bg[2]) > 24;
const luma = (d, i) => 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];

/** Over the drawn pixels: how much of the frame they cover, their mean luminance (0 to 1), their 1st and 99th
 *  percentile luminance (0 to 255) and the share at 250 or brighter. */
export function measureFrame({ data, width, height }, { background = BACKGROUND } = {}) {
  const all = width * height, hist = new Uint32Array(256);
  let n = 0, sum = 0, hot = 0;
  for (let i = 0; i < all * 4; i += 4) {
    if (!covered(data, i, background)) continue;
    const l = luma(data, i);
    n++; sum += l; hist[Math.min(255, Math.round(l))]++;
    if (l >= 250) hot++;
  }
  const at = (q) => { if (!n) return 0; const want = q * n; let seen = 0; for (let v = 0; v < 256; v++) { seen += hist[v]; if (seen >= want) return v; } return 255; };
  return { coverage: all ? n / all : 0, mean: n ? sum / n / 255 : 0, p01: at(0.01), p99: at(0.99), clipped: n ? hot / n : 0 };
}

/** The measured problems, in these words: blank, blown out, too dark, too slow. */
export function frameVerdict(m, frameMs) {
  const problems = [];
  if (m.coverage < 0.02) problems.push('blank');
  else {
    if (m.clipped > 0.25) problems.push('blown out');
    if (m.p99 < 40) problems.push('too dark');
  }
  if (frameMs > 33) problems.push('too slow');
  return { ok: !problems.length, problems };
}

/** One step of automatic exposure toward a mid-grey key of the drawn pixels. */
export function nextExposure(current, mean, { target = 0.18, speed = 0.08, min = 0.2, max = 4 } = {}) {
  const goal = (current * target) / Math.max(mean, 1e-3);
  return Math.min(max, Math.max(min, current + (goal - current) * speed));
}
