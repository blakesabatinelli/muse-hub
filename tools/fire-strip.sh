#!/usr/bin/env bash
# Strip a Fire HD 8 down to an appliance: Muse Hub + Silk, nothing else.
#
#   tools/fire-strip.sh            disable the bloat list below
#   tools/fire-strip.sh --undo     re-enable everything it disabled
#   tools/fire-strip.sh --check    show what is enabled/disabled, change nothing
#   tools/fire-strip.sh --tune     animations, Doze, AOT compile, dexopt
#
# Every package is disabled for user 0 only, so nothing is deleted and the
# undo path always exists. The KEEP list below is the reason this is safe to
# run on a tablet that has to keep working: the WebView (the hub's screen),
# the keyboard, a TTS engine (the hub speaks timers), Bluetooth (the hub is a
# BLE peripheral), audio and the launcher are never touched.
set -uo pipefail
ADB="${ADB:-adb}"
PKG=home.musehub

# Never disabled. Kept for a reason, not by accident.
KEEP=(
  com.amazon.webview.chromium      # the hub's screen is a WebView
  com.amazon.cloud9                # Silk
  com.amazon.cloud9.contentservice
  com.amazon.cloud9.systembrowserprovider
  "$PKG"
  helium314.keyboard               # the only keyboard in use
  jp.co.omronsoft.iwnnime.mlaz     # fallback IME if the above ever breaks
  com.ivona.tts.oem                # hub speaks through TTS
  com.ivona.orchestrator
  com.svox.pico                    # second TTS engine
  com.android.bluetooth            # hub advertises as a BLE peripheral
  com.android.bluetoothmidiservice
  com.dolby.daxservice             # speaker tuning
  com.amazon.platform              # Amazon identity/SSO, Silk touches it
  com.amazon.identity.auth.device.authorization
  com.amazon.device.settings
  com.amazon.frameworksettings
  com.amazon.pm
  amazon.fireos
  amazon.jackson19
  com.amazon.settings              # Settings UI: Wi-Fi, accounts
  com.android.settings
  com.android.launcher3            # fallback home
  com.amazon.firelauncher          # protected; tried separately
)

# Telemetry, ads, sync daemons, unused Amazon apps, the TV launcher that ships
# on a tablet, Google Play Services (the hub does not use it), and AOSP apps a
# kitchen hub never opens.
DISABLE=(
  com.amazon.adep
  com.amazon.application.compatibility.enforcer
  com.amazon.application.compatibility.enforcer.sdk.library
  com.amazon.client.metrics
  com.amazon.csapp
  com.amazon.device.crashmanager
  com.amazon.device.logmanager
  com.amazon.device.messaging
  com.amazon.device.messaging.sdk.internal.library
  com.amazon.device.messaging.sdk.library
  com.amazon.device.metrics
  com.amazon.device.software.ota
  com.amazon.device.software.ota.override
  com.amazon.device.sync
  com.amazon.device.sync.sdk.internal
  com.amazon.diode
  com.amazon.kindle.kso
  com.amazon.kindle.otter.oobe
  com.amazon.kindle.otter.oobe.forced.ota
  com.amazon.kindle.rdmdeviceadmin
  com.amazon.kor.demo
  com.amazon.legalsettings
  com.amazon.minerva.client.api
  com.amazon.parentalcontrols
  com.amazon.securitysyncclient
  com.amazon.settings.systemupdates
  com.amazon.sync.service
  com.amazon.tcomm
  com.amazon.tcomm.client
  com.amazon.tcomm.jackson
  com.amazon.tv.launcher
  com.amazon.whisperlink.core.android
  com.audible.application.kindle
  com.fireos.arcus.proxy
  com.fireos.usagestats.proxy
  com.goodreads.kindle
  com.kingsoft.office.amz
  com.android.calculator2
  com.android.calendar
  com.android.camera2
  com.android.contacts
  com.android.deskclock
  com.android.htmlviewer
  com.android.musicfx
  com.android.settings.intelligence # settings search indexer, runs in background
  com.google.android.gms
  com.google.android.gsf
  com.google.android.gsf.login
  com.mgoogle.android.gms
  com.android.vending
)

"$ADB" get-state >/dev/null 2>&1 || { echo "No tablet found over adb." >&2; exit 1; }

enabled() { "$ADB" shell pm list packages -e | tr -d '\r' | grep -qx "package:$1"; }

# Fire OS 7 refuses to disable a long list of packages at the framework level.
# They cannot be removed without root, so the next best thing is to take their
# background execution, wakelocks and foreground services away with appops,
# then force-stop them. Reversible with --undo.
THROTTLE_OPS=(RUN_IN_BACKGROUND RUN_ANY_IN_BACKGROUND WAKE_LOCK START_FOREGROUND)

case "${1:-}" in
  --check)
    echo "ENABLED:"
    "$ADB" shell pm list packages -e | sed 's/^package://' | sort
    echo
    echo "DISABLED:"
    "$ADB" shell pm list packages -d | sed 's/^package://' | sort
    exit 0
    ;;
  --undo)
    fail=0
    for p in "${DISABLE[@]}"; do
      out=$("$ADB" shell pm enable "$p" 2>&1 | tr -d '\r')
      case "$out" in
        *"new state: enabled"*) printf '  ok       %s\n' "$p" ;;
        *) printf '  FAILED   %s  (%s)\n' "$p" "$(echo "$out" | head -1)"; fail=$((fail+1)) ;;
      esac
      for op in "${THROTTLE_OPS[@]}"; do
        "$ADB" shell cmd appops set "$p" "$op" default >/dev/null 2>&1
      done
    done
    echo "Re-enabled $(( ${#DISABLE[@]} - fail )) of ${#DISABLE[@]}."
    exit 0
    ;;
  --tune)
    echo "Tuning"
    # Half-speed animations: the single biggest perceived-speed win on a
    # 2 GB tablet, and nothing depends on the exact duration.
    for k in window_animation_scale transition_animation_scale animator_duration_scale; do
      "$ADB" shell settings put global "$k" 0.5
    done
    echo "  animations 0.5x"
    # The hub lives on a counter, plugged in: never sleep the screen.
    "$ADB" shell settings put global stay_on_while_plugged_in 7
    echo "  stay awake while plugged in"
    # Do not let the OS freeze the hub's service while it waits for a wake word.
    "$ADB" shell dumpsys deviceidle whitelist "+$PKG" >/dev/null
    echo "  $PKG exempt from Doze"
    # Background Wi-Fi/BLE scanning is pure cost on a device with no location use.
    "$ADB" shell settings put global wifi_scan_always_enabled 0
    "$ADB" shell settings put global ble_scan_always_enabled 0
    echo "  always-on Wi-Fi/BLE scanning off"
    # The hub was never compiled (status=run-from-apk): AOT it so it stops
    # JIT-compiling Python-calling Kotlin on every cold start. Silk too.
    for p in "$PKG" com.amazon.cloud9; do
      printf '  compiling %s (slow, one time)... ' "$p"
      if "$ADB" shell cmd package compile -m speed -f "$p" >/dev/null 2>&1; then echo ok; else echo "skipped"; fi
    done
    # Let the pending background dexopt finish in one go instead of trickling
    # through the UI for hours.
    printf '  background dexopt: '
    if "$ADB" shell cmd package bg-dexopt-job >/dev/null 2>&1; then echo done; else echo "not run"; fi
    exit 0
    ;;
  --strip|"") ;;
  *) echo "usage: $0 [--strip|--undo|--check|--tune]" >&2; exit 2 ;;
esac

echo "Disabling ${#DISABLE[@]} packages (user 0 only, reversible with --undo)"
ok=0; failed=(); protected=()
for p in "${DISABLE[@]}"; do
  if ! enabled "$p"; then
    printf '  already  %s\n' "$p"; ok=$((ok+1)); continue
  fi
  out=$("$ADB" shell pm disable-user --user 0 "$p" 2>&1 | tr -d '\r')
  case "$out" in
    *"new state: disabled"*) printf '  ok       %s\n' "$p"; ok=$((ok+1)) ;;
    *"Cannot disable a protected package"*)
      printf '  protected %s (throttled instead)\n' "$p"; protected+=("$p") ;;
    *) printf '  FAILED   %s  (%s)\n' "$p" "$(echo "$out" | head -1)"; failed+=("$p") ;;
  esac
done

if [ ${#protected[@]} -gt 0 ]; then
  echo
  echo "Throttling ${#protected[@]} protected packages (background/wakelock/foreground denied)"
  for p in "${protected[@]}"; do
    for op in "${THROTTLE_OPS[@]}"; do
      "$ADB" shell cmd appops set "$p" "$op" ignore >/dev/null 2>&1
    done
    "$ADB" shell am force-stop "$p" >/dev/null 2>&1
  done
  echo "  done"
fi

# The stock launcher is protected on Fire OS 7; try, and do not care if it
# refuses, because Muse Hub is set as home instead.
if enabled com.amazon.firelauncher; then
  out=$("$ADB" shell pm disable-user --user 0 com.amazon.firelauncher 2>&1 | tr -d '\r')
  case "$out" in
    *"new state: disabled"*) echo "  ok       com.amazon.firelauncher (stock home off)" ;;
    *) echo "  kept     com.amazon.firelauncher (protected by Fire OS; Muse Hub is home)" ;;
  esac
fi

echo
echo "$ok/${#DISABLE[@]} disabled, ${#failed[@]} refused."
[ ${#failed[@]} -gt 0 ] && printf 'refused: %s\n' "${failed[*]}"

echo
echo "Health check:"
"$ADB" shell getprop sys.boot_completed | tr -d '\r' | sed 's/^/  boot_completed=/'
for p in "$PKG" com.amazon.cloud9 com.amazon.webview.chromium helium314.keyboard com.android.bluetooth com.ivona.tts.oem; do
  if enabled "$p"; then echo "  enabled  $p"; else echo "  MISSING  $p"; fi
done
