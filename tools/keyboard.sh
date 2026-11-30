#!/usr/bin/env bash
# Give the tablet an on-screen English keyboard. A debloated Fire tablet often
# has none left, and then nothing can be typed: no Apple ID, no Wi-Fi password.
#
#   tools/keyboard.sh
#
# It first tries to bring back a keyboard the tablet already has (Amazon's or
# Android's own, switched off by the debloat). Only if there is none does it
# download Simple Keyboard, a small open-source keyboard, from F-Droid
# (https://f-droid.org/packages/rkr.simplekeyboard.inputmethod/) and install it.
set -uo pipefail
ADB="${ADB:-adb}"
die() { echo "ERROR: $*" >&2; exit 1; }
"$ADB" get-state >/dev/null 2>&1 || die "No tablet found over adb."

imes() { "$ADB" shell ime list -a -s 2>/dev/null | tr -d '\r' | grep '/' || true; }
use() {
  local id="$1"
  "$ADB" shell ime enable "$id" >/dev/null 2>&1
  "$ADB" shell ime set "$id" >/dev/null 2>&1
  "$ADB" shell settings put secure show_ime_with_hard_keyboard 1 >/dev/null 2>&1
  local now; now="$("$ADB" shell settings get secure default_input_method | tr -d '\r')"
  [ "$now" = "$id" ]
}
pick() {   # the first on-screen keyboard that is not a voice or accessibility input
  imes | grep -viE "voice|talkback|braille|accessib|speech" | head -1
}

echo "Keyboards the tablet knows about:"
found="$(imes)"; [ -n "$found" ] && echo "$found" | sed 's/^/  /' || echo "  none"

id="$(pick)"
if [ -z "$id" ]; then
  echo "Looking for a keyboard the debloat switched off"
  for pkg in com.amazon.redstone com.android.inputmethod.latin com.amazon.inputmethod; do
    "$ADB" shell cmd package install-existing "$pkg" >/dev/null 2>&1
    "$ADB" shell pm enable "$pkg" >/dev/null 2>&1
  done
  id="$(pick)"
fi

if [ -z "$id" ]; then
  echo "None on the tablet. Downloading Simple Keyboard from F-Droid"
  command -v curl >/dev/null || die "curl is needed on this computer."
  PKG=rkr.simplekeyboard.inputmethod
  code="$(curl -fsSL "https://f-droid.org/api/v1/packages/$PKG" | sed -nE 's/.*"suggestedVersionCode" *: *([0-9]+).*/\1/p')"
  [ -n "$code" ] || die "Could not reach F-Droid. Check this computer's internet connection."
  apk="$(mktemp -t hubkeyboard).apk"
  curl -fSL --progress-bar "https://f-droid.org/repo/${PKG}_${code}.apk" -o "$apk" || die "The download failed."
  [ "$(head -c 2 "$apk")" = "PK" ] || die "What came back is not an app file."
  "$ADB" install -r "$apk" 2>&1 | tail -2
  rm -f "$apk"
  id="$(imes | grep "$PKG" | head -1)"
  [ -n "$id" ] || die "The keyboard was installed but the tablet does not list it. Include the lines above when you report it."
fi

if use "$id"; then
  echo "Keyboard in use: $id"
  echo "Tap any text box on the tablet and it should come up."
else
  die "Found $id but the tablet would not switch to it. Include the lines above when you report it."
fi
