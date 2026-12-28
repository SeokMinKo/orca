#!/bin/bash
set -euo pipefail
cd "$(dirname "$0")/.."
export CARGO_TARGET_DIR="${CARGO_TARGET_DIR:-$PWD/target}"
export MACOSX_DEPLOYMENT_TARGET=13.4
identity=${APPLE_SIGNING_IDENTITY:-}
profile=${APPLE_NOTARY_PROFILE:-}
account=${APPLE_ID:-}
team=${APPLE_TEAM_ID:-}
password=${APPLE_APP_SPECIFIC_PASSWORD:-}
requirements='Set APPLE_SIGNING_IDENTITY and APPLE_NOTARY_PROFILE or APPLE_ID + APPLE_TEAM_ID + APPLE_APP_SPECIFIC_PASSWORD.'
if [[ -z "$identity$profile$account$team$password" && "${ORCA_REQUIRE_SIGNED:-0}" == 0 ]]; then
  echo "UNSIGNED (ad-hoc). $requirements" >&2
  signing=(--force --sign -)
else
  if [[ -z "$identity" || "$identity" == - || ( -z "$profile" && ( -z "$account" || -z "$team" || -z "$password" ) ) ]]; then
    echo "Signing required. $requirements" >&2
    exit 2
  fi
  signing=(--force --sign "$identity" --options runtime --timestamp)
  if [[ -n "$profile" ]]; then
    notary=(--keychain-profile "$profile")
  else
    notary=(--apple-id "$account" --team-id "$team" --password "$password")
  fi
fi
# Only sign after installing every nested executable.
unset APPLE_SIGNING_IDENTITY APPLE_NOTARY_PROFILE APPLE_ID APPLE_TEAM_ID APPLE_APP_SPECIFIC_PASSWORD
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
  codesign "${signing[@]}" "$bin/$name"
done
codesign "${signing[@]}" "$app"
codesign --verify --deep --strict "$app"
if [[ -n "$identity" ]]; then
  staging=$(mktemp -d "${TMPDIR:-/tmp}/orca-notary.XXXXXXXX")
  trap 'rm -rf "$staging"' EXIT
  ditto -c -k --keepParent "$app" "$staging/app.zip"
  xcrun notarytool submit "$staging/app.zip" "${notary[@]}" --wait --output-format json > "$staging/receipt.json"
  [[ "$(plutil -extract status raw "$staging/receipt.json")" == Accepted ]] || { echo "Notarization rejected" >&2; exit 1; }
  xcrun stapler staple "$app"
  xcrun stapler validate "$app"
  spctl --assess --type execute --verbose "$app"
  echo 'SIGNED and notarized'
fi
du -sm "$app"
