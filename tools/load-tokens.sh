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

# Live updates: a read-only token for the repository the hubs follow, and which repository
# that is (default: this project's origin, branch main).
#   HUB_REPO_TOKEN=github_pat_...     fine-grained, Contents: Read-only, this repository only
#   HUB_REPO=owner/name               optional
#   HUB_BRANCH=main                   optional
value() { grep -E "^[[:space:]]*$1=" "$FILE" | tail -1 | cut -d= -f2- | tr -d '[:space:]"'"'"'' || true; }
repo_token="$(value HUB_REPO_TOKEN)"
if [ -n "$repo_token" ]; then
  printf '%s' "$repo_token" | grep -Eq '^(github_pat_[A-Za-z0-9_]{20,}|gh[pousr]_[A-Za-z0-9]{20,})$' \
    || die "HUB_REPO_TOKEN does not look like a GitHub token."
  repo="$(value HUB_REPO)"
  if [ -z "$repo" ]; then
    repo="$(git remote get-url origin 2>/dev/null | sed -E 's#^(https://github.com/|git@github.com:)##; s#\.git$##' || true)"
  fi
  printf '%s' "$repo" | grep -Eq '^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$' \
    || die "Set HUB_REPO=owner/name in $FILE (could not work it out from git)."
  branch="$(value HUB_BRANCH)"; branch="${branch:-main}"
  printf '%s' "$branch" | grep -Eq '^[A-Za-z0-9_./-]+$' || die "HUB_BRANCH has characters a branch name cannot have."
  wanted="{\"repo\": \"$repo\", \"branch\": \"$branch\"}"
  have_token="$(in_app "cat files/live/repo_token 2>/dev/null" | tr -d '[:space:]' || true)"
  have_config="$(in_app "cat files/live/config.json 2>/dev/null" || true)"
  if [ "$have_token" = "$repo_token" ] && [ "$have_config" = "$wanted" ]; then
    echo "repository: $repo ($branch), token already on the tablet."
  else
    in_app "mkdir -p files/live && cat > files/live/repo_token && chmod 600 files/live/repo_token" <<<"$repo_token"
    in_app "cat > files/live/config.json" <<<"$wanted"
    echo "repository: $repo ($branch), token saved. The hub picks it up within a minute."
  fi
else
  echo "repository: no HUB_REPO_TOKEN line in $FILE, live updates left as they are."
fi

if [ "$changed" = 1 ]; then
  "$ADB" shell am force-stop "$PKG"
  "$ADB" shell am start -n "$PKG/.MainActivity" >/dev/null
  echo "Muse Hub restarted. If an agent now shows an error, unpair it in Settings and pair it again."
fi
