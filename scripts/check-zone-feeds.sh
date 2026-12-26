#!/usr/bin/env bash
# Runs the tests of ios/ZoneFeeds.swift, which lists the CloudKit keys, on this
# Mac. The file has no CloudKit in it, so they need neither a device nor an
# iCloud account.
#
# macOS only (needs swiftc). Run with: yarn check:feeds
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
OUT="$(mktemp -d)"
trap 'rm -rf "$OUT"' EXIT

if ! command -v xcrun >/dev/null 2>&1; then
  echo "check-zone-feeds: needs Xcode command line tools; skipping." >&2
  exit 0
fi

# Only a file called main.swift may have statements outside of functions.
cp "$HERE/scripts/zone-feeds-test.swift" "$OUT/main.swift"
xcrun swiftc -O -o "$OUT/run" "$OUT/main.swift" "$HERE/ios/ZoneFeeds.swift"
"$OUT/run" "$@"
