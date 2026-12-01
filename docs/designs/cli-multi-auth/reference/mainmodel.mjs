// The main model belongs to the user. When the model they picked can't run right now (its sign-in looked missing for a
// moment, a CLI that's down, a plan that ran out), another stands in for this run only: their pick stays saved and
// comes back by itself as soon as it can run again. Regression: on 29 Nov Jarvis moved from OpenAI to Devin on its
// own after the ChatGPT plan ran out, saved Devin as the pick, and never went back; nothing logged why.

/**
 * What runs as the main model. current: the one running ({ provider, model } or null); chosen: the user's pick while a
 * stand-in runs (null when the current one is the pick). canUse(provider, model): it can run now. firstRunnable():
 * the model to stand in, or null. Returns { use, chosen, why } (why: null when nothing changes, 'back' when the pick
 * returns, 'stand-in' while another runs for it, 'auto' when there was no pick to keep), or null when nothing can run.
 */
export function pickMain({ current = null, chosen = null, canUse, firstRunnable }) {
  if (chosen && canUse(chosen.provider, chosen.model)) return { use: chosen, chosen: null, why: 'back' };
  if (current?.provider && canUse(current.provider, current.model)) return { use: current, chosen, why: null };
  const next = firstRunnable();
  if (!next) return null;
  const keep = chosen ?? (current?.provider ? current : null);
  return { use: next, chosen: keep, why: keep ? 'stand-in' : 'auto' };
}

/** What settings.json keeps as the main model: the user's pick while a stand-in runs, else the default while a heavy
 *  job runs on its own model (route.mjs), else the one running. */
export const savedMain = ({ config, chosen = null, routed = null, defaultPick = null }) => {
  const keep = chosen ?? (routed && defaultPick ? defaultPick : null);
  return keep ? { ...config, provider: keep.provider, model: keep.model } : config;
};
