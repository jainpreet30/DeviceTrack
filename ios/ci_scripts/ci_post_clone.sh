#!/bin/sh
# Xcode Cloud clones the repo, then runs this script from ios/ci_scripts.
# DeviceTrack's .xcodeproj is generated from project.yml and is gitignored,
# so the cloud Mac must recreate the project before xcodebuild runs.
set -eu

ROOT="${CI_PRIMARY_REPOSITORY_PATH:-}"
if [ -z "$ROOT" ]; then
  ROOT="$(CDPATH= cd -- "$(dirname "$0")/../.." && pwd)"
fi

IOS_DIR="$ROOT/ios"
XCODEGEN_VERSION="2.49.1"
WORKDIR="${TMPDIR:-/tmp}/devicetrack-xcodegen"
BIN=""

if command -v xcodegen >/dev/null 2>&1; then
  BIN="$(command -v xcodegen)"
else
  mkdir -p "$WORKDIR"
  ZIP="$WORKDIR/xcodegen.zip"
  curl -L --fail --retry 3 --retry-delay 2 \
    -o "$ZIP" \
    "https://github.com/yonaskolb/XcodeGen/releases/download/${XCODEGEN_VERSION}/xcodegen.zip"
  unzip -qo "$ZIP" -d "$WORKDIR"
  BIN="$WORKDIR/xcodegen/bin/xcodegen"
  chmod +x "$BIN"
fi

cd "$IOS_DIR"
"$BIN" generate --spec project.yml

if [ ! -d "$IOS_DIR/DeviceTrack.xcodeproj" ]; then
  echo "DeviceTrack.xcodeproj was not generated."
  exit 1
fi

if [ ! -f "$IOS_DIR/DeviceTrack.xcodeproj/xcshareddata/xcschemes/DeviceTrack.xcscheme" ]; then
  echo "Shared DeviceTrack scheme is missing."
  exit 1
fi

echo "Generated DeviceTrack.xcodeproj for Xcode Cloud."
