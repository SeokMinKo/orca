#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/target}"
export MACOSX_DEPLOYMENT_TARGET=13.4
cargo build --locked --release -p orca-lite-cli -p orca-lite-daemon
swift build --package-path native/computer-use-macos -c release --product orca-computer-use-macos
npm run tauri -- build --bundles app
release="$CARGO_TARGET_DIR/release"
app="$release/bundle/macos/OrcaLite.app"
bin="$app/Contents/MacOS"
test -x "$bin/OrcaLite"
for name in orca-lite orca-lite-daemon; do
  install -m 755 "$release/$name" "$bin/$name"
done
helper=orca-computer-use-macos
install -m 755 "native/computer-use-macos/.build/release/$helper" "$bin/$helper"
strip -x "$bin/$helper"
for name in orca-lite-orchestration orca-lite-computer; do
  dest="$app/Contents/Resources/builtin-skills/$name"
  mkdir -p "$dest"
  install -m 644 "resources/builtin-skills/$name/SKILL.md" "$dest/SKILL.md"
done
for name in orca-lite orca-lite-daemon "$helper"; do
  codesign --force --sign - "$bin/$name"
done
codesign --force --sign - "$app"
codesign --verify --deep --strict "$app"
du -sm "$app"
