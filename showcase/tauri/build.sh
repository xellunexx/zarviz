#!/bin/bash
# Syncs the shared web files into dist/, then bundles with the Tauri CLI.
# ./build.sh        release bundle (Jarvis.app on macOS, the installer on Windows, .AppImage/.deb/.rpm on Linux)
# ./build.sh dev    debug binary only, faster
# ./build.sh local  release binary and sidecar in target/release, no installers (for running the release build locally)
# Every mode ends by making target/<profile>/sidecar equal to the sidecar bundle and checking it (sidecar/sync-bundle.sh).
set -euo pipefail
cd "$(dirname "$0")"
node ../holo/build-kit.mjs
rm -rf dist && mkdir -p dist
cp ../desktop.html dist/
cp -R ../jarvis ../holo ../onboarding ../panel dist/
rm -f dist/holo/build-kit.mjs dist/holo/three-entry.mjs
../tauri/sidecar/bundle.sh
# Ship a Node.js runtime with the app, for the target being built (--target <triple>, else this machine).
TARGET=""; prev=""; for a in "$@"; do [ "$prev" = "--target" ] && TARGET="$a"; prev="$a"; done
../tauri/sidecar/fetch-node.sh ${TARGET:+"$TARGET"}
# Windows helpers: voice (Parakeet speech on the PC) and hands (windows, capture, UI Automation, OCR); macOS
# builds its Swift twins in build.rs. Linux has the voice helper only (the same Rust one as Windows).
# Always optimised: a debug voice build is far too slow at reading speech.
TRIPLE="${TARGET:-$(rustc -vV | sed -n 's/^host: //p')}"
case "$TRIPLE" in
  *-windows-*)
    mkdir -p src-tauri/binaries
    # ONNX Runtime in the voice helper needs the Visual C++ runtime, which a fresh Windows can lack (#121): it's
    # installed beside the helpers (app-local, as Microsoft allows), copied from this build machine.
    mkdir -p src-tauri/vcruntime
    sys32="$(cygpath -u "${SYSTEMROOT:-C:\\Windows}")/System32"
    for dll in msvcp140.dll msvcp140_1.dll vcruntime140.dll vcruntime140_1.dll; do cp "$sys32/$dll" src-tauri/vcruntime/; done
    for h in voice hands; do
      cargo build --release --locked --manifest-path "src-tauri/$h-win/Cargo.toml" --target "$TRIPLE"
      cp "src-tauri/$h-win/target/$TRIPLE/release/jarvis-$h.exe" "src-tauri/binaries/jarvis-$h-$TRIPLE.exe"
    done ;;
  *-linux-*)
    mkdir -p src-tauri/binaries
    cargo build --release --locked --manifest-path src-tauri/voice-win/Cargo.toml --target "$TRIPLE"
    cp "src-tauri/voice-win/target/$TRIPLE/release/jarvis-voice" "src-tauri/binaries/jarvis-voice-$TRIPLE" ;;
esac
cd src-tauri
# macOS signing: APPLE_SIGNING_IDENTITY if set, else the first Developer ID Application certificate in
# the keychain, else the "Jarvis Self-Signed" certificate (by its SHA-1, so a duplicate import isn't ambiguous), else
# ad-hoc. A stable identity keeps macOS permissions across rebuilds: the designated requirement names the certificate,
# not the build's cdhash. The self-signed one isn't trusted, so `find-identity -v` hides it; it's looked up without -v.
# Tauri signs the app and every externalBin helper with this identity, the hardened runtime and Jarvis.entitlements.
if [ "$(uname)" = "Darwin" ] && [ -z "${APPLE_SIGNING_IDENTITY:-}" ]; then
  APPLE_SIGNING_IDENTITY="$(security find-identity -v -p codesigning 2>/dev/null | sed -n 's/.*"\(Developer ID Application: [^"]*\)".*/\1/p' | head -1)"
  [ -n "$APPLE_SIGNING_IDENTITY" ] || APPLE_SIGNING_IDENTITY="$(security find-identity -p codesigning 2>/dev/null | sed -n 's/^ *[0-9]*) \([0-9A-F]\{40\}\) "Jarvis Self-Signed".*/\1/p' | head -1 || true)"
  export APPLE_SIGNING_IDENTITY="${APPLE_SIGNING_IDENTITY:--}"
fi
# ./build.sh release --target <triple> builds for one target (used by the release workflow).
MODE="${1:-}"; [ $# -gt 0 ] && shift
PROFILE=release
case "$MODE" in
  dev) cargo build; PROFILE=debug ;;
  # The release program and its sidecar, without the installers: what to run after a change when the app you start is
  # target/release/jarvis.exe. Quit Jarvis first on Windows (a running jarvis.exe cannot be replaced).
  local) cargo tauri build --no-bundle "$@" ;;
  *) cargo tauri build ${TAURI_BUNDLES:+--bundles $TAURI_BUNDLES} "$@" ;;
esac
# The app runs the sidecar copy beside its binary, target/[<triple>/]<profile>/sidecar, not sidecar/dist. That copy is
# made equal to the bundle here and checked file by file, instead of trusting that cargo re-copied it.
../sidecar/sync-bundle.sh "../src-tauri/target/${TARGET:+$TARGET/}$PROFILE/sidecar"
