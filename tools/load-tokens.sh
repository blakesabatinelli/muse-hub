#!/usr/bin/env bash
# Put each agent's Muse SDK token on the tablet over adb, from a file on this
# computer, so nobody types 48 characters on a touch screen.
#
#   tools/load-tokens.sh                 reads local/sdk-tokens.env
#   tools/load-tokens.sh path/to/file
#
# The file holds one line per assistant slot:
#   AGENT1_SDK_TOKEN=mgst_...
#   AGENT2_SDK_TOKEN=mgst_...
# Slot 1 is the first assistant in Settings, slot 2 the second, whatever you
# named them. (BOB_SDK_TOKEN and PEPPER_SDK_TOKEN, the names this file used
# before, still work for slots 1 and 2.)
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

value() { grep -E "^[[:space:]]*$1=" "$FILE" | tail -1 | cut -d= -f2- | tr -d '[:space:]"'"'"'' || true; }
# Which folder under files/agents a slot lives in. An app not yet updated past the old slot
# names still has bob/pepper there; it moves them on its next start, so write where they are.
slot_dir() {
  in_app "if [ -d files/agents/$1 ]; then echo $1; elif [ -d files/agents/$2 ]; then echo $2; else echo $1; fi" | tr -d '[:space:]'
}

changed=0
# slot id, token name, old token name, old slot folder, what to call it here
for spec in "a1 AGENT1_SDK_TOKEN BOB_SDK_TOKEN bob agent-1" "a2 AGENT2_SDK_TOKEN PEPPER_SDK_TOKEN pepper agent-2"; do
  read -r slot key old_key old_slot label <<<"$spec"
  token="$(value "$key")"
  if [ -z "$token" ]; then
    token="$(value "$old_key")"
    if [ -n "$token" ]; then echo "$label: $old_key is an old name; rename it to $key in $FILE."; fi
  fi
  if [ -z "$token" ]; then
    echo "$label: no $key line in $FILE, left alone."
    continue
  fi
  printf '%s' "$token" | grep -Eq '^mgst_[A-Za-z0-9_-]{43}$' \
    || die "$key does not look like an SDK token (mgst_ plus 43 characters)."
  dir="files/agents/$(slot_dir "$slot" "$old_slot")"
  current="$(in_app "cat $dir/sdk_token 2>/dev/null" | tr -d '[:space:]' || true)"
  if [ "$current" = "$token" ]; then
    echo "$label: token already on the tablet."
    continue
  fi
  in_app "mkdir -p $dir && cat > $dir/sdk_token && chmod 600 $dir/sdk_token" <<<"$token"
  echo "$label: token saved."
  changed=1
done

# Live updates: a read-only token for the repository the hubs follow, and which repository
# that is (default: this project's origin, branch main).
#   HUB_REPO_TOKEN=github_pat_...     fine-grained, Contents: Read-only, this repository only
#   HUB_REPO=owner/name               optional
#   HUB_BRANCH=main                   optional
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
  echo "Muse Hub restarted. If an assistant now shows an error, unpair it in Settings and pair it again."
fi
