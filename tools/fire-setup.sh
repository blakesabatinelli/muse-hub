#!/usr/bin/env bash
# One-time tablet setup over adb, after the app is installed:
# kiosk-style settings for a Fire HD 8 that lives on the counter, plugged in.
# Read it before running; every line is an ordinary adb command.
set -euo pipefail
ADB="${ADB:-adb}"
PKG=home.musehub

"$ADB" get-state >/dev/null 2>&1 || { echo "No tablet found over adb." >&2; exit 1; }

echo "Granting the microphone"
"$ADB" shell pm grant "$PKG" android.permission.RECORD_AUDIO
"$ADB" shell pm grant "$PKG" android.permission.CAMERA || true

echo "Keeping the screen on while plugged in (AC, USB or wireless)"
"$ADB" shell settings put global stay_on_while_plugged_in 7

echo "Exempting Muse Hub from battery optimisation"
"$ADB" shell dumpsys deviceidle whitelist "+$PKG" >/dev/null

echo "Letting Muse Hub control music apps (notification access; the hub reads no notifications)"
"$ADB" shell cmd notification allow_listener "$PKG/$PKG.MediaWatch" \
  || echo "  Could not grant it. On the tablet: Music page > Allow music control."

echo "Making Muse Hub the home screen"
if ! "$ADB" shell cmd package set-home-activity "$PKG/.MainActivity"; then
  echo "  Could not set it automatically. Press Home on the tablet and choose Muse Hub > Always."
fi

cat <<'NOTE'

Done. Two things to check by hand:

1. Press the Home button. If the Fire launcher still appears, Fire OS is
   overriding the choice. Once you are sure Muse Hub works, you can disable
   the stock launcher:
       adb shell pm disable-user --user 0 com.amazon.firelauncher
   and undo it with:
       adb shell pm enable com.amazon.firelauncher
2. If you stripped the tablet hard, keep these: the system WebView (the hub's
   screen is a WebView) and, if you want spoken announcements and timer
   alerts, a text-to-speech engine. Without one, those show as cards only.
NOTE
