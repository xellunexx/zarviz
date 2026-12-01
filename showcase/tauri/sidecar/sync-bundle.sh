#!/bin/bash
# Makes a built app's sidecar folder equal to the current bundle (dist/), and proves it.
#
# The app does not run sidecar/dist: it runs the copy Tauri places beside the binary, target/<profile>/sidecar
# (tauri.conf.json bundle.resources). That copy is refreshed only when cargo builds that profile, so a profile that
# was not rebuilt keeps running an old sidecar while dist/ is new (measured: a release copy from 02:26 next to a
# bundle from 05:39, after a debug-only build). build.sh calls this after every build; it can also be run by hand.
#
#   ./sync-bundle.sh <dir>     make <dir> (e.g. ../src-tauri/target/release/sidecar) equal to dist/
#   ./sync-bundle.sh           do that for every ../src-tauri/target/**/sidecar that already exists
#
# It mirrors: files that changed are copied, files that are no longer in the bundle are removed. Then it compares
# every file and fails if anything differs. A running Jarvis keeps the sidecar it loaded until it is restarted.
set -euo pipefail
cd "$(dirname "$0")"
[ -f dist/sidekick.mjs ] || { echo "sync-bundle: no bundle in dist/ (run ./bundle.sh first)" >&2; exit 1; }

targets=()
named=0
if [ $# -gt 0 ]; then
  targets=("$@")
  named=1
else
  while IFS= read -r d; do targets+=("$d"); done < <(find ../src-tauri/target -maxdepth 3 -type d -name sidecar 2>/dev/null | sort)
fi
[ ${#targets[@]} -gt 0 ] || { echo "sync-bundle: no built sidecar folder to update"; exit 0; }

for dest in "${targets[@]}"; do
  # Only a folder that is a sidecar copy (or a new one inside an existing build folder) is ever touched.
  if [ -d "$dest" ]; then
    if [ ! -f "$dest/sidekick.mjs" ]; then
      echo "sync-bundle: $dest is not a sidecar folder (no sidekick.mjs); left alone" >&2
      [ "$named" = 1 ] && exit 1
      continue
    fi
  else
    [ -d "$(dirname "$dest")" ] || { echo "sync-bundle: $(dirname "$dest") does not exist" >&2; exit 1; }
    mkdir -p "$dest"
  fi
  node - "$dest" <<'EOF'
const fs = require('node:fs'), path = require('node:path'), crypto = require('node:crypto');
const src = path.resolve('dist'), dest = path.resolve(process.argv[2]);
const walk = (root, dir = '') => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap((e) => {
  const rel = path.join(dir, e.name);
  return e.isDirectory() ? walk(root, rel) : [rel];
});
const sha = (f) => crypto.createHash('sha256').update(fs.readFileSync(f)).digest('hex');
const want = walk(src);
let copied = 0, removed = 0;
for (const rel of want) {
  const from = path.join(src, rel), to = path.join(dest, rel);
  if (fs.existsSync(to) && fs.statSync(to).size === fs.statSync(from).size && sha(to) === sha(from)) continue;
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.copyFileSync(from, to);
  copied++;
}
const keep = new Set(want);
for (const rel of walk(dest)) if (!keep.has(rel)) { fs.rmSync(path.join(dest, rel), { force: true }); removed++; }
const differ = want.filter((rel) => !fs.existsSync(path.join(dest, rel)) || sha(path.join(dest, rel)) !== sha(path.join(src, rel)));
const extra = walk(dest).filter((rel) => !keep.has(rel));
if (differ.length || extra.length) {
  console.error(`sync-bundle: ${dest} still differs from the bundle: ${[...differ, ...extra].slice(0, 8).join(', ')}`);
  process.exit(1);
}
console.log(`sync-bundle: ${dest} equals the bundle (${want.length} files; ${copied} copied, ${removed} removed)`);
EOF
done
