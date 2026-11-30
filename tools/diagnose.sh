#!/usr/bin/env bash
# Collect what is needed to see why the hub or its music is not working, into
# one text file next to the project. Run with the tablet plugged in:
#
#   tools/diagnose.sh                      tablet, hub and agent state, recent log
#   tools/diagnose.sh path/to/applemusic.apk    also tries to install that APK and records the answer
#
# Nothing secret is written: tokens are compared, never printed, and anything
# token-shaped in the log is blanked.
set -uo pipefail
cd "$(dirname "$0")/.."
ADB="${ADB:-adb}"
PKG=home.musehub
OUT="${HUB_DIAG_OUT:-../hub-diagnose.txt}"
APK="${1:-}"
"$ADB" get-state >/dev/null 2>&1 || { echo "No tablet found over adb." >&2; exit 1; }

# tools/diagnose.sh --watch : record only the hub's own log, live, until Ctrl-C.
# Use it while reproducing something (pairing, a conversation). Other apps'
# noise, which can fill the tablet's log in seconds, is left out.
if [ "$APK" = "--watch" ]; then
  WATCH="${HUB_WATCH_OUT:-../hub-watch.txt}"
  pid="$("$ADB" shell pidof "$PKG" | tr -d '\r')"
  [ -n "$pid" ] || { echo "Muse Hub is not running on the tablet. Open it first." >&2; exit 1; }
  echo "Recording the hub's log to $WATCH. Reproduce the problem now; press Ctrl-C when done."
  "$ADB" logcat -c || true
  "$ADB" logcat -v time --pid="$pid" | sed -lE 's/mgst_[A-Za-z0-9_-]+/mgst_<hidden>/g' > "$WATCH"
  exit 0
fi
in_app() { "$ADB" shell "run-as $PKG sh -c '$1'" 2>&1; }
prop() { "$ADB" shell getprop "$1" 2>/dev/null | tr -d '\r'; }
redact() { sed -E 's/mgst_[A-Za-z0-9_-]+/mgst_<hidden>/g; s/(Bearer|token"?[:=]) *"?[A-Za-z0-9._-]{16,}/\1 <hidden>/g'; }

{
  echo "Muse Hub diagnosis, $(date)"
  echo
  echo "== Tablet =="
  echo "model:        $(prop ro.product.model) ($(prop ro.product.device))"
  echo "fire os:      $(prop ro.build.version.name)"
  echo "android:      $(prop ro.build.version.release), api $(prop ro.build.version.sdk)"
  echo "cpu abis:     $(prop ro.product.cpu.abilist)"
  echo "free storage: $("$ADB" shell df -h /data 2>/dev/null | tail -1 | tr -s ' ' | cut -d' ' -f4)"
  echo
  echo "== Hub =="
  "$ADB" shell dumpsys package "$PKG" 2>/dev/null | grep -E "versionName|firstInstallTime|lastUpdateTime" | sed 's/^ */  /'
  echo "  music control allowed: $("$ADB" shell cmd notification list_listeners 2>/dev/null | grep -c "$PKG" | sed 's/^0$/no/; s/^[1-9].*/yes/')"
  echo
  echo "== Web view (the hub's screen, and the Apple Music web player) =="
  for wv in com.amazon.webview.chromium com.google.android.webview com.android.webview com.android.chrome; do
    v="$("$ADB" shell dumpsys package "$wv" 2>/dev/null | grep -m1 versionName | tr -d ' \r')"
    [ -n "$v" ] && echo "  $wv $v"
  done
  echo "  protected playback (Widevine): $("$ADB" shell 'ls /vendor/lib/mediadrm /system/lib/mediadrm /vendor/lib64/mediadrm 2>/dev/null' | tr -d '\r' | grep -ci widevine | sed 's/^0$/not found/; s/^[1-9].*/present/')"
  echo
  echo "== Music apps on the tablet =="
  "$ADB" shell pm list packages 2>/dev/null | tr -d '\r' | grep -iE "apple|music|spotify|pandora|tunein" | sed 's/^/  /'
  echo "  (end of list)"
  echo
  echo "== Agents =="
  for spec in "a1 AGENT1_SDK_TOKEN BOB_SDK_TOKEN bob" "a2 AGENT2_SDK_TOKEN PEPPER_SDK_TOKEN pepper"; do
    read -r slot new_key old_key old_slot <<<"$spec"
    # An app not yet updated past the old slot names still keeps bob/pepper here.
    if [ -z "$(in_app "ls -d files/agents/$slot 2>/dev/null")" ] && [ -n "$(in_app "ls -d files/agents/$old_slot 2>/dev/null")" ]; then
      dir="files/agents/$old_slot"
    else
      dir="files/agents/$slot"
    fi
    token="$(in_app "cat $dir/sdk_token 2>/dev/null" | tr -d '[:space:]')"
    pairing="$(in_app "cat $dir/pairing.json 2>/dev/null")"
    echo "assistant ${slot#a}:"
    if printf '%s' "$token" | grep -Eq '^mgst_[A-Za-z0-9_-]{43}$'; then
      # The first 12 characters are what gadgets.muse.ai itself lists for each token, so you can match them up.
      echo "  sdk token on tablet: yes, well formed, shown at gadgets.muse.ai as $(printf '%s' "$token" | cut -c1-12)..."
    elif [ -n "$token" ]; then echo "  sdk token on tablet: present but malformed"
    else echo "  sdk token on tablet: none"; fi
    if [ -f local/sdk-tokens.env ]; then
      mine="$(grep -E "^($new_key|$old_key)=" local/sdk-tokens.env | sort | head -1 | cut -d= -f2- | tr -d '[:space:]"'"'"'')"
      [ -n "$mine" ] && { [ "$mine" = "$token" ] && echo "  same as local/sdk-tokens.env: yes" || echo "  same as local/sdk-tokens.env: NO"; }
    fi
    if printf '%s' "$pairing" | grep -q '"access_token"'; then
      echo "  paired: yes"
      hint="$(printf '%s' "$pairing" | sed -nE 's/.*"sdk_token_hint" *: *"([^"]*)".*/\1/p')"
      if [ -z "$hint" ]; then echo "  token it paired with: not recorded"
      elif [ "$hint" = "$(printf '%s' "$token" | cut -c1-12)" ]; then echo "  token it paired with: the one on the tablet now"
      else echo "  token it paired with: A DIFFERENT ONE from the token on the tablet now"; fi
      saved="$(printf '%s' "$pairing" | sed -nE 's/.*"access_token_saved_at" *: *([0-9]+).*/\1/p')"
      [ -n "$saved" ] && echo "  device token last renewed: $(( ($(date +%s) - saved) / 3600 )) hours ago"
    else
      echo "  paired: NO (no pairing on the tablet)"
    fi
  done
  echo
  if [ -n "$APK" ]; then
    echo "== Installing $APK =="
    if [ -f "$APK" ]; then
      echo "  file: $(du -h "$APK" | cut -f1)"
      "$ADB" install -r "$APK" 2>&1 | tail -5 | sed 's/^/  /'
    else
      echo "  no such file"
    fi
    echo
  fi
  echo "== Install attempts the tablet remembers =="
  "$ADB" logcat -d -v time 2>/dev/null | grep -iE "INSTALL_FAILED|PackageInstaller|Failed to parse|apple\.android\.music" | tail -25 | redact | cut -c1-260
  echo
  echo "== Hub log, most recent (the hub's own process only) =="
  pid="$("$ADB" shell pidof "$PKG" | tr -d '\r')"
  if [ -n "$pid" ]; then
    echo "-- music --"
    "$ADB" logcat -d -v time --pid="$pid" 2>/dev/null | grep "HubMusic" | tail -60 | redact | cut -c1-300
    echo "-- everything --"
    "$ADB" logcat -d -v time --pid="$pid" 2>/dev/null | grep -vE "AUDIOALG|chatty|Choreographer" | tail -300 | redact | cut -c1-300
  else
    echo "  Muse Hub is not running."
  fi
  echo
  echo "== Other apps crashing in a loop (noise, and wasted battery) =="
  "$ADB" logcat -d -v time 2>/dev/null | grep "FATAL EXCEPTION" -A1 | grep -oE "Process: [a-zA-Z0-9._]+" | sort | uniq -c | sort -rn | head -5 | sed 's/^/  /'
} > "$OUT" 2>&1
echo "Wrote $OUT ($(wc -l < "$OUT") lines)."
