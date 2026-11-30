#!/usr/bin/env bash
# Build the Muse Hub APK on a Mac (or Linux). One command:
#
#   ./build.sh            build dist/muse-hub-debug.apk
#   ./build.sh --install  build, then install and launch on the tablet over adb
#   ./build.sh --install --sync
#                         also commit what changed here, take in what was pushed
#                         to the repository, and push (for hubs that follow your
#                         repository with live updates; docs/LIVE.md)
#
# Without --sync (or HUB_GIT_SYNC=1) the build never touches git. A tablet that
# follows a repository then keeps this install until the repository moves past it.
#
# Needs network access to Google's Android repository, Maven Central,
# chaquo.com and alphacephei.com. On a Mac with Homebrew it installs what is
# missing (JDK 17, Python 3.11, the Android command-line tools); otherwise it
# tells you what to install.
set -euo pipefail
cd "$(dirname "$0")"

say()  { printf '\n==> %s\n' "$*"; }
die()  { printf '\nERROR: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

INSTALL=0
SYNC="${HUB_GIT_SYNC:-0}"
for arg in "$@"; do
  case "$arg" in
    --install) INSTALL=1 ;;
    --sync) SYNC=1 ;;
    *) die "Unknown option $arg. Use --install and/or --sync." ;;
  esac
done

brew_install() {   # brew_install <what it is> <brew args...>
  local what="$1"; shift
  have brew || die "$what is missing. Install it, or install Homebrew (https://brew.sh) and rerun."
  say "Installing $what with Homebrew"
  brew install "$@"
}

# -- Java 17+ -------------------------------------------------------------------
java_major() {
  "$1" -version 2>&1 | awk -F'"' '/version/ {split($2, v, "."); print (v[1] == 1 ? v[2] : v[1]); exit}'
}
find_java() {
  local candidate
  for candidate in "${JAVA_HOME:-}/bin/java" \
                   "/Applications/Android Studio.app/Contents/jbr/Contents/Home/bin/java" \
                   "$(brew --prefix openjdk@17 2>/dev/null || true)/bin/java" \
                   "$(command -v java || true)"; do
    if [ -x "$candidate" ] && [ "$(java_major "$candidate" 2>/dev/null || echo 0)" -ge 17 ] 2>/dev/null; then
      echo "$candidate"; return 0
    fi
  done
  return 1
}
JAVA_BIN="$(find_java || true)"
if [ -z "$JAVA_BIN" ]; then
  brew_install "JDK 17" openjdk@17
  JAVA_BIN="$(find_java)" || die "JDK 17 was installed but could not be found."
fi
export JAVA_HOME="$(cd "$(dirname "$JAVA_BIN")/.." && pwd)"
say "Java: $JAVA_HOME"

# -- Python 3.11 (Chaquopy compiles the app's Python with it) -----------------------
find_python() {
  local candidate
  for candidate in "${HUB_BUILD_PYTHON:-}" python3.11 \
                   "$(brew --prefix python@3.11 2>/dev/null || true)/bin/python3.11"; do
    if [ -n "$candidate" ] && have "$candidate" \
       && [ "$("$candidate" -c 'import sys; print("%d.%d" % sys.version_info[:2])' 2>/dev/null)" = "3.11" ]; then
      command -v "$candidate"; return 0
    fi
  done
  if have uv; then uv python find 3.11 2>/dev/null && return 0; fi
  return 1
}
HUB_BUILD_PYTHON="$(find_python || true)"
if [ -z "$HUB_BUILD_PYTHON" ]; then
  brew_install "Python 3.11" python@3.11
  HUB_BUILD_PYTHON="$(find_python)" || die "Python 3.11 was installed but could not be found."
fi
export HUB_BUILD_PYTHON
say "Build Python: $HUB_BUILD_PYTHON"

# -- Android SDK --------------------------------------------------------------------
find_sdk() {
  local candidate
  for candidate in "${ANDROID_HOME:-}" "${ANDROID_SDK_ROOT:-}" "$HOME/Library/Android/sdk" \
                   "$HOME/Android/Sdk" "$(brew --prefix 2>/dev/null || true)/share/android-commandlinetools"; do
    if [ -n "$candidate" ] && [ -d "$candidate" ]; then echo "$candidate"; return 0; fi
  done
  return 1
}
find_sdkmanager() {
  local candidate
  for candidate in "$ANDROID_HOME/cmdline-tools/latest/bin/sdkmanager" \
                   "$ANDROID_HOME/cmdline-tools/bin/sdkmanager" "$(command -v sdkmanager || true)"; do
    if [ -x "$candidate" ]; then echo "$candidate"; return 0; fi
  done
  return 1
}
ANDROID_HOME="$(find_sdk || true)"
if [ -z "$ANDROID_HOME" ]; then
  brew_install "the Android command-line tools" --cask android-commandlinetools
  ANDROID_HOME="$(find_sdk)" || die "The Android SDK was installed but could not be found. Set ANDROID_HOME."
fi
export ANDROID_HOME
say "Android SDK: $ANDROID_HOME"
if [ ! -d "$ANDROID_HOME/platforms/android-35" ] || [ ! -d "$ANDROID_HOME/build-tools/35.0.0" ] \
   || [ ! -d "$ANDROID_HOME/platform-tools" ]; then
  SDKMANAGER="$(find_sdkmanager || true)"
  if [ -z "$SDKMANAGER" ]; then
    brew_install "the Android command-line tools" --cask android-commandlinetools
    SDKMANAGER="$(find_sdkmanager)" || die "sdkmanager not found. Install Android Studio or the command-line tools."
  fi
  say "Installing Android platform 35, build-tools 35.0.0 and platform-tools"
  yes | "$SDKMANAGER" --sdk_root="$ANDROID_HOME" --licenses >/dev/null || true
  "$SDKMANAGER" --sdk_root="$ANDROID_HOME" "platform-tools" "platforms;android-35" "build-tools;35.0.0"
fi
printf 'sdk.dir=%s\n' "$ANDROID_HOME" > local.properties

# -- Wake word model (about 40 MB, Apache 2.0, from the Vosk project) ----------------
MODEL_DIR="app/src/main/assets/wake-model"
MODEL_NAME="vosk-model-small-en-us-0.15"
if [ ! -f "$MODEL_DIR/am/final.mdl" ]; then
  say "Downloading the wake word model ($MODEL_NAME)"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  curl -fL --retry 3 -o "$tmp/model.zip" "https://alphacephei.com/vosk/models/$MODEL_NAME.zip"
  unzip -q "$tmp/model.zip" -d "$tmp"
  [ -f "$tmp/$MODEL_NAME/am/final.mdl" ] || die "The downloaded model does not look like a Vosk model."
  rm -rf "$MODEL_DIR"
  mkdir -p "$(dirname "$MODEL_DIR")"
  mv "$tmp/$MODEL_NAME" "$MODEL_DIR"
fi

# -- The repository ---------------------------------------------------------------------
if [ "$SYNC" = 1 ]; then
  have git && git rev-parse --is-inside-work-tree >/dev/null 2>&1 || die "--sync needs this folder to be a git repository."

  if [ -n "$(git status --porcelain)" ]; then
    version="$(sed -n 's/.*versionName = "\(.*\)".*/\1/p' app/build.gradle.kts | head -1)"
    say "Committing the changes on this computer (build $version)"
    git add -A
    git commit -q -m "Build $version from this computer"
  fi
  if git remote get-url origin >/dev/null 2>&1; then
    say "Taking in what was pushed to the repository, then pushing"
    if ! git pull --rebase -q; then
      git rebase --abort >/dev/null 2>&1 || true
      die "The repository has changes that clash with the ones here. Nothing was built. Resolve it with git (git pull --rebase), or rerun without --sync to build what is on this computer."
    fi
    git push -q || say "WARNING: could not push. The tablet will run this build and ignore the repository until a later build is pushed."
  fi
fi
# What this build ships, for the hub to compare the repository against.
"$HUB_BUILD_PYTHON" tools/built-hashes.py

# -- Build ------------------------------------------------------------------------------
say "Building (the first run downloads Gradle and dependencies; allow several minutes)"
chmod +x gradlew
./gradlew --no-daemon testDebugUnitTest assembleDebug
mkdir -p dist
cp app/build/outputs/apk/debug/app-debug.apk dist/muse-hub-debug.apk
say "Built dist/muse-hub-debug.apk ($(du -h dist/muse-hub-debug.apk | cut -f1))"

if [ "$INSTALL" = 1 ]; then
  ADB="$ANDROID_HOME/platform-tools/adb"
  [ -x "$ADB" ] || ADB="$(command -v adb)" || die "adb not found."
  "$ADB" get-state >/dev/null 2>&1 || die "No tablet found. Enable USB debugging, plug it in, accept the prompt, rerun."
  say "Installing on the tablet"
  "$ADB" install -r dist/muse-hub-debug.apk
  "$ADB" shell pm grant home.musehub android.permission.RECORD_AUDIO
  "$ADB" shell pm grant home.musehub android.permission.CAMERA || true
  # Music remote: the right to control the tablet's music app (the hub reads no notifications).
  "$ADB" shell cmd notification allow_listener home.musehub/home.musehub.MediaWatch >/dev/null 2>&1 \
    || say "Could not allow music control over adb. On the tablet: Music > Allow music control."
  # local/ is git-ignored and holds what belongs to one household: local/sdk-tokens.env with
  # AGENT1_SDK_TOKEN, AGENT2_SDK_TOKEN and optionally HUB_REPO_TOKEN (see tools/load-tokens.sh).
  if [ -f local/sdk-tokens.env ]; then
    say "Loading SDK tokens from local/sdk-tokens.env"
    ADB="$ADB" tools/load-tokens.sh local/sdk-tokens.env
  fi
  "$ADB" shell am start -n home.musehub/.MainActivity
  # Keep the hub's own log for the next 20 minutes in ../hub-watch.txt, so a problem seen
  # right after installing can be read without running anything else. Tokens are blanked.
  (
    sleep 5
    pid="$("$ADB" shell pidof home.musehub | tr -d '\r')"
    [ -n "$pid" ] || exit 0
    "$ADB" logcat -c >/dev/null 2>&1 || true
    "$ADB" logcat -v time --pid="$pid" 2>/dev/null \
      | sed -lE 's/mgst_[A-Za-z0-9_-]+/mgst_<hidden>/g; s/(github_pat|gh[pousr])_[A-Za-z0-9_]+/<hidden>/g' > ../hub-watch.txt &
    capture=$!
    sleep 1200
    kill "$capture" 2>/dev/null
    pkill -f "logcat -v time --pid=$pid" 2>/dev/null
  ) >/dev/null 2>&1 &
  disown 2>/dev/null || true
  say "Muse Hub is running. Its log is being kept in ../hub-watch.txt for 20 minutes."
  say "Next: tools/fire-setup.sh makes it the tablet's home screen."
else
  say "Next: ./build.sh --install with the tablet plugged in, or adb install -r dist/muse-hub-debug.apk"
fi
