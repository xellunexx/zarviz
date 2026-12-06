#!/bin/bash
# Bundles the sidekick brain into dist/ so the app ships one JS file instead of node_modules.
# Optional voice deps stay external (never loaded).
set -euo pipefail
cd "$(dirname "$0")"
# esbuild: $ESBUILD, then PATH, then the one `npm ci` installs here (a devDependency).
ES="${ESBUILD:-}"
if [ -z "$ES" ]; then
  ES="$(command -v esbuild || true)"
  [ -n "$ES" ] || { [ -x node_modules/.bin/esbuild ] && ES=node_modules/.bin/esbuild; } || true
fi
[ -x "$ES" ] || { echo "esbuild not found; set ESBUILD=/path/to/esbuild" >&2; exit 1; }
rm -rf dist && mkdir -p dist/node_modules
# web_fetch (GG Coder's) loads its page and PDF readers by dynamic import, which a bundler can't follow: they stay
# external and are copied below. linkedom is also bundled, because web_search imports it directly.
WEB_EXT=(--external:@mozilla/readability --external:turndown --external:turndown-plugin-gfm --external:unpdf)
"$ES" sidekick.mjs --bundle --platform=node --format=esm --target=node22 --outfile=dist/sidekick.mjs \
  --external:@huggingface/transformers --external:ogg-opus-decoder "${WEB_EXT[@]}" \
  --banner:js="import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" \
  --log-level=warning
# Each background agent runs in its own process (agents.mjs forks it from the same folder).
"$ES" agentrun.mjs --bundle --platform=node --format=esm --target=node22 --outfile=dist/agentrun.mjs \
  --external:@huggingface/transformers --external:ogg-opus-decoder "${WEB_EXT[@]}" \
  --banner:js="import { createRequire as __cr } from 'node:module'; const require = __cr(import.meta.url);" \
  --log-level=warning
# The sign-in pages GG Coder's libraries show in the browser say Jarvis (rebrand.mjs); fails if their words moved.
node rebrand.mjs dist/sidekick.mjs dist/agentrun.mjs
# The readers and their dependencies, laid out as npm installed them (a nested copy travels with its parent).
# One that's missing only costs web_fetch its Markdown: it falls back to plain text.
node - linkedom @mozilla/readability turndown turndown-plugin-gfm unpdf <<'EOF'
const fs = require('node:fs'), path = require('node:path');
const done = new Set();
function copy(name, from) {
  for (let dir = from; ; dir = path.dirname(dir)) {
    const src = path.join(dir, 'node_modules', name);
    if (fs.existsSync(path.join(src, 'package.json'))) {
      if (dir !== process.cwd() || done.has(name)) return; // nested ones travel with their parent
      done.add(name);
      fs.cpSync(src, path.join('dist/node_modules', name), { recursive: true, dereference: true });
      const pkg = JSON.parse(fs.readFileSync(path.join(src, 'package.json'), 'utf8'));
      for (const dep of Object.keys({ ...pkg.dependencies, ...pkg.optionalDependencies })) copy(dep, src);
      return;
    }
    if (dir === process.cwd()) return console.error(`bundle: ${name} isn't installed; web_fetch will read pages as plain text`);
  }
}
for (const name of process.argv.slice(2)) copy(name, process.cwd());
EOF
# The recorded beats (beats/make.mjs): the audio and its index, not the script.
mkdir -p dist/beats && cp beats/index.json beats/*.pcm dist/beats/
# The embedded AgentOps controller & manual lane helper (agentops.mjs finds it as ./agentops beside the bundle).
# Code only: policies.json and runs/ are runtime state under ~/Jarvis/Data/agentops and are never shipped.
mkdir -p dist/agentops/briefs
for f in agentops/*.ps1 agentops/*.json agentops/*.txt agentops/*.md; do
  [ -f "$f" ] || continue
  [ "$(basename "$f")" = "policies.json" ] && continue
  cp "$f" dist/agentops/
done
cp agentops/briefs/*.md dist/agentops/briefs/
# SK5: built-in read-only skills ship inside the bundle, at the same relative path agentops/skills.mjs resolves in dev.
mkdir -p dist/skills-builtin
if [ -d skills-builtin ]; then cp -R skills-builtin/. dist/skills-builtin/; fi
[ -f dist/skills-builtin/using-superpowers/SKILL.md ] \
  || { echo "bundle: built-in skills are missing from dist/skills-builtin" >&2; exit 1; }
[ -f dist/agentops/agentctl.ps1 ] && [ -f dist/agentops/agent-runner.ps1 ] && [ -f dist/agentops/agentops-lib.ps1 ] && [ -f dist/agentops/register-lane.ps1 ] \
  || { echo "bundle: embedded AgentOps scripts are missing from dist/agentops" >&2; exit 1; }
node ../../holo/build-kit.mjs
echo '{"type":"module"}' > dist/package.json
