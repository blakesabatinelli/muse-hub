#!/usr/bin/env bash
# Change hub settings from the Mac over adb, so long links and tokens never
# have to be typed on the tablet. Works with the debug build (it uses run-as).
#
#   tools/hub-config.sh add-calendar "School" "https://calendar.google.com/calendar/ical/.../basic.ics"
#   tools/hub-config.sh remove-calendar "School"
#   tools/hub-config.sh list
#   tools/hub-config.sh set-token 1 mgst_...          (then Pair, or Unpair and Pair again, on the hub)
#     1 is the first assistant in Settings, 2 the second, whatever you named them.
#
# Google Calendar: Settings > (pick the calendar) > Integrate calendar >
# "Secret address in iCal format". Anyone with that link can read the
# calendar, so treat it like a password.
set -euo pipefail
ADB="${ADB:-adb}"
PKG=home.musehub
die() { echo "ERROR: $*" >&2; exit 1; }

"$ADB" get-state >/dev/null 2>&1 || die "No tablet found over adb."
command -v python3 >/dev/null || die "python3 is needed on this machine."
in_app() { "$ADB" shell "run-as $PKG sh -c '$1'"; }
restart() {
  "$ADB" shell am force-stop "$PKG"
  "$ADB" shell am start -n "$PKG/.MainActivity" >/dev/null
  echo "Muse Hub restarted."
}

action="${1:-}"
case "$action" in
  set-token)
    agent="${2:-}"; token="${3:-}"
    # The slot folders were called bob and pepper before; an app not yet updated still has them.
    case "$agent" in
      1|a1|agent1|bob) slot=a1; old=bob ;;
      2|a2|agent2|pepper) slot=a2; old=pepper ;;
      *) die "Say which assistant: 1 (the first in Settings) or 2 (the second)." ;;
    esac
    dir="files/agents/$(in_app "if [ -d files/agents/$slot ]; then echo $slot; elif [ -d files/agents/$old ]; then echo $old; else echo $slot; fi" | tr -d '[:space:]')"
    printf '%s' "$token" | grep -Eq '^mgst_[A-Za-z0-9_-]{43}$' || die "That does not look like an SDK token (mgst_ plus 43 characters)."
    in_app "mkdir -p $dir && cat > $dir/sdk_token && chmod 600 $dir/sdk_token" <<<"$token"
    echo "Token saved for assistant ${slot#a}. On the hub: Settings > Pair with Muse app (Unpair first if it was already paired)."
    ;;
  add-calendar|remove-calendar|list)
    current="$(in_app 'cat files/settings.json 2>/dev/null || echo {}')"
    updated="$(HUB_ACTION="$action" HUB_NAME="${2:-}" HUB_URL="${3:-}" HUB_SETTINGS="$current" python3 - <<'PY'
import json, os, sys
action, name, url = os.environ["HUB_ACTION"], os.environ["HUB_NAME"].strip(), os.environ["HUB_URL"].strip()
try:
    settings = json.loads(os.environ["HUB_SETTINGS"])
    assert isinstance(settings, dict)
except Exception:
    sys.exit("The hub's settings file could not be read.")
calendars = [c for c in settings.get("calendars", []) if isinstance(c, dict)]
if action == "list":
    for c in calendars:
        print(f"{c.get('name', '?')}: {str(c.get('url', ''))[:48]}...", file=sys.stderr)
    if not calendars:
        print("No calendars configured.", file=sys.stderr)
    sys.exit(0)
if not name:
    sys.exit("Give the calendar a name.")
if action == "add-calendar":
    if url.lower().startswith("webcal://"):
        url = "https://" + url[len("webcal://"):]
    if not url.lower().startswith("https://"):
        sys.exit("The link must start with https:// (or webcal://).")
    calendars = [c for c in calendars if c.get("name") != name] + [{"name": name, "url": url}]
    if len(calendars) > 8:
        sys.exit("The hub shows at most 8 calendars.")
else:
    kept = [c for c in calendars if c.get("name") != name]
    if len(kept) == len(calendars):
        sys.exit(f"No calendar named {name!r}.")
    calendars = kept
settings["calendars"] = calendars
print(json.dumps(settings, indent=2))
PY
)"
    [ "$action" = list ] && exit 0
    [ -n "$updated" ] || die "Nothing to write."
    in_app "mkdir -p files && cat > files/settings.json && chmod 600 files/settings.json" <<<"$updated"
    echo "Calendars updated."
    restart
    ;;
  *)
    sed -n '2,13p' "$0" | sed 's/^# \{0,1\}//'
    exit 1
    ;;
esac
