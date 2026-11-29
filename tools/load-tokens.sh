#!/usr/bin/env bash
# Put each agent's Muse SDK token on the tablet over adb, from a file on this
# computer, so nobody types 48 characters on a touch screen.
#
#   tools/load-tokens.sh                 reads local/sdk-tokens.env
#   tools/load-tokens.sh path/to/file
#
# The file holds one line per agent slot:
#   BOB_SDK_TOKEN=mgst_...
#   PEPPER_SDK_TOKEN=mgst_...
# (the slots are bob and pepper whatever the agents are called on screen).
# Keep that file out of anything you share: local/ is not part of the
# project archive. Tokens are never printed. ./build.sh --install runs this
# when the file exists.
set -euo pipefail
cd "$(dirname "$0")/.."
ADB="${ADB:-adb}"
PKG=home.musehub
FILE="${1:-local/sdk-tokens.env}"
die() { echo "ERROR: $*" >&2; exit 1; }

[ -f "$FILE" ] || die "No token file at $FILE."
"$ADB" get-state >/dev/null 2>&1 || die "No tablet found over adb."
in_app() { "$ADB" shell "run-as $PKG sh -c '$1'"; }

changed=0
for slot in bob pepper; do
  key="$(printf '%s' "$slot" | tr '[:lower:]' '[:upper:]')_SDK_TOKEN"
  token="$(grep -E "^[[:space:]]*$key=" "$FILE" | tail -1 | cut -d= -f2- | tr -d '[:space:]"'"'"'' || true)"
  if [ -z "$token" ]; then
    echo "$slot: no $key line in $FILE, left alone."
    continue
  fi
  printf '%s' "$token" | grep -Eq '^mgst_[A-Za-z0-9_-]{43}$' \
    || die "$key does not look like an SDK token (mgst_ plus 43 characters)."
  current="$(in_app "cat files/agents/$slot/sdk_token 2>/dev/null" | tr -d '[:space:]' || true)"
  if [ "$current" = "$token" ]; then
    echo "$slot: token already on the tablet."
    continue
  fi
  in_app "mkdir -p files/agents/$slot && cat > files/agents/$slot/sdk_token && chmod 600 files/agents/$slot/sdk_token" <<<"$token"
  echo "$slot: token saved."
  changed=1
done

if [ "$changed" = 1 ]; then
  "$ADB" shell am force-stop "$PKG"
  "$ADB" shell am start -n "$PKG/.MainActivity" >/dev/null
  echo "Muse Hub restarted. If an agent now shows an error, unpair it in Settings and pair it again."
fi
