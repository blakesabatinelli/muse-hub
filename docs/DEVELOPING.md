# Developing Muse Hub

This page is for people who change the code. If you only want to install and use the
hub, see [SETUP.md](SETUP.md).

## Architecture

```
 WebView UI  <--JSON-->  Kotlin shell  <--JSON + PCM-->  Python core  <--Noise/WSS-->  Muse VM, one per assistant
 assets/ui               HubService                      hubcore + musegadget
```

Three layers, one JSON message bus.

- **The screen** (`app/src/main/assets/ui`: `index.html`, `style.css`, `app.js`, and
  `mock.js` for a browser). A pure renderer. It draws the last `state` message it
  got and sends commands. It owns no data. With no native bridge (a desktop browser)
  it runs on mock data, so you can open `index.html` in a browser to work on it.
- **The Kotlin shell** (`app/src/main/java/home/musehub`). Owns the hardware and the
  Android pieces: `HubService` (foreground service, boots the core), `MainActivity`
  (the WebView host and the article reader), `NativeBridge` (the object Python calls),
  `MicEngine` (one recorder for the wake phrase and for conversations) and `Speaker`
  (audio), `WakeWord` and `Dsp` (on-device wake phrase spotting with Vosk), `BlePeripheral` (the Bluetooth GATT server used for pairing),
  `Music` and `WebMusic` (the media-session remote and Apple's web player in a web
  view), and `HubCamera`.
- **The Python core** (`app/src/main/python/hubcore`, run in the app with Chaquopy).
  Owns all state and all logic: the Muse sessions, voice calls, feeds, calendars,
  settings, designs, house and camera. It runs Meta's `musegadget` package, vendored
  unmodified in `app/src/main/python/musegadget`, and is started by `hubboot`, a
  small loader that makes live updates possible (see [LIVE.md](LIVE.md)).

[PROTOCOL.md](PROTOCOL.md) is the contract between the three: the shape of `state`,
every UI command, every call between Kotlin and Python, and each feature's rules.
When you change a message, change it there in the same commit.

## Repository layout

```
build.sh                     one-command build (and install) on a Mac or Linux
docs/                        this documentation
  redesign/                  the next screen: drawings, styles, and the order to build them in
tools/                       scripts you run on the computer, over adb
  fire-setup.sh              kiosk-style tablet setup
  load-tokens.sh             put SDK tokens (and the live-update token) on the tablet
  hub-config.sh              change calendars and tokens from the computer
  diagnose.sh                collect a diagnosis
  keyboard.sh                give a stripped tablet an on-screen keyboard
  built-hashes.py            writes the hashes of what a build ships (run by build.sh)
tests/                       Python tests, UI tests, helpers
  conftest.py                puts the app's Python on the path; FakeNative
  dump_states.py             writes real core snapshots for the UI tests
  test_*.py                  the Python suites
  ui/ui.test.js              the screen tests (Playwright)
  ui/contract.test.js        real snapshots against the real screen
  ui/gallery.js              renders every theme and layout and audits it
app/src/main/assets/ui/      the screen
app/src/main/assets/ui/fonts local woff2 fonts and their licenses
app/src/main/java/home/musehub  the Kotlin shell
app/src/main/python/hubcore  the core
app/src/main/python/hubboot  the live-update loader
app/src/main/python/musegadget  Meta's SDK package, vendored, do not edit
app/src/test/java/home/musehub  Kotlin unit tests
```

Inside `hubcore`: `core.py` (the `Hub`: all state, snapshots), `control.py` (what
agents may do beyond cards and timers: views, tiles, designs, house, camera, the
conversation prompt, undo), `commands.py` (the commands agents can call, and the
guide that tells them how), `calls.py` (voice conversations: the line that is open
before anyone speaks, and the words kept until Muse is ready), `link.py` (an
assistant's standing Muse connection), `timers.py` (timers that ring until stopped),
`keep.py` (what is written down to outlive a restart), `pairing_flow.py` (Bluetooth
pairing), `settings.py` (defaults, validation, storage), `migrate.py` (older installs),
`feeds.py` (weather, news, calendars), `agent_calendar.py`, `design.py` and
`frameworks.py` (designs), `views.py` (view blocks), `env.py` (what the SDK needs
inside an Android app), `api.py` (the functions Kotlin calls).

Slot ids inside the core are `a1` and `a2`. They are never shown. The screen shows
the assistant's name, and "Assistant" or "Second assistant" for a slot with no
name. `migrate.py` renames the slot ids of installs made before this (settings,
designs and the agent folders) the first time the new app starts.

## Running the tests

Run all of these before you push. They are the only review a live update gets.

### Python (the core)

Use Python 3.11. In a virtual environment:

```
python3.11 -m venv .venv
.venv/bin/pip install cryptography "websockets>=15" tzdata pytest
.venv/bin/python -m pytest tests -q
```

Some tests use the Muse SDK's own test fakes. Clone Meta's SDK next to this project
(`../vendor/muse-gadget-sdk`) or point `MUSE_SDK_TESTS` at its `linux/tests` folder.
Without it, those tests are skipped. `NOTICE` gives the SDK commit that is vendored.

```
git clone https://github.com/facebookincubator/muse-gadget-sdk ../vendor/muse-gadget-sdk
```

### The screen

The screen tests use Playwright with Chromium (`npm install playwright`, then
`npx playwright install chromium`).

```
node tests/ui/ui.test.js
```

It takes a few minutes and prints one PASS or FAIL line per check, and exits 1 on any
failure. Time is frozen at 14:15 in every page so the mock week is the same on any
day. It also holds the static checks of the screen's kit (see "The UI kit"). Screenshots
go to `tests/ui/shots`.

### The contract between the core and the screen

```
.venv/bin/python tests/dump_states.py /tmp/hub-states.json
node tests/ui/contract.test.js /tmp/hub-states.json
node tests/ui/gallery.js /tmp/hub-states.json [outdir]
```

`dump_states.py` writes real snapshots from the real core (first run, fresh, pairing,
a call, a busy day, and so on). `contract.test.js` renders each in the real screen and
checks it shows no script errors and uses the real names. `gallery.js` renders every
theme and Home layout the agents can choose, at both tablet sizes, audits every
widget for overlap and clipping, and saves a screenshot of each. Run `dump_states.py`
with the same Python environment as pytest.

### Kotlin

```
./gradlew testDebugUnitTest
```

It needs the Android SDK (`local.properties` with `sdk.dir`, which `build.sh` writes)
and a JDK 17. The unit tests cover the audio processing (resampling, the last seconds of
sound) and the wake phrase matcher. `build.sh` runs them before it builds, and so does
`./build.sh --install`. `MicEngine` and `WakeWord` themselves need a tablet, or a
stand-in for Android's `AudioRecord` and the real Vosk library on a computer.

### The whole build

`./build.sh` runs the Kotlin tests and builds `dist/muse-hub-debug.apk`. Add
`--sync` to commit, pull and push first, for hubs that follow your repository
(see LIVE.md).

## Live updates and the kernel

Two folders are live: `assets/ui` and `hubcore`. Everything else is the kernel and only
changes with an install: the Kotlin, the vendored `musegadget`, and `hubboot`. If a
change in `hubcore` or `ui` needs something the installed app does not have (a new
native method, a new permission), raise `NEEDS_KERNEL` in `hubcore/__init__.py` above
`hubboot.KERNEL`, so hubs wait for an install instead of running code that would fail.
Keep `hubcore` importable without `hubboot` (the tests have no `hubboot`) and keep
`hubboot` working whatever `hubcore` does. The rules a commit must meet are in
[LIVE.md](LIVE.md).

`hubboot` keeps new code only when `hubcore.api.health()` says the hub is well: its
once-a-second loop is turning, no step of it is failing, and the screen has said that it
drew itself (`drawn`, sent by `ui/app.js` after the first whole state). Keep those two
signals honest when you change the loop or the start of the page.

## Adding a command for the assistants

Assistants act on the hub through the commands in `hubcore/commands.py`, and only
those.

1. Add an entry to `SPECS`: the name (`hub.something.verb`), a `description` the
   assistant reads, `required` and `optional` parameters with types and descriptions,
   and a `timeout_ms`.
2. Handle it in `HubExecutor.run`: validate every parameter and raise `ValueError`
   with a message the assistant can read. Call the hub through its `actions`.
3. Implement it in the core (`core.py` or `control.py`), thread-safe, since it is
   called from a worker thread. If it needs a permission, add the key to the
   permission defaults in `settings.py`, the switch label in `SWITCHES` in `control.py`,
   a switch in `PERMS` in `ui/app.js`, and call `_permit(agent_id, key)` first.
4. Mention it in `GUIDE`, in backticks. `GUIDE` is the guide Muse shows each assistant
   about this device, and **it must fit in 4096 bytes** (a test checks it, and also
   that the registration message is not too large and that the guide has no dashes).
   Every command except `hub.calendar.update` must appear in it.
5. Document it in [PROTOCOL.md](PROTOCOL.md): the command, its limits and what the
   screen does.
6. Write tests: `tests/test_commands.py` for validation, and the suite for the feature
   (`test_control.py`, `test_house_camera.py` and so on). A new refusal needs a test.

Commands must never touch pairing, tokens, wake phrases, permissions, calendar links
or the other assistant's setup. A test checks that no command name contains "pair",
"token", "wake_phrase" or "permission".

## Adding a design theme or layout

Agents choose from the frameworks in `hubcore/frameworks.py`, and the core compiles the
choice into the look and grid that `hubcore/design.py` validates. The screen knows
nothing about frameworks.

- A **theme** (`THEMES`) is a complete look: page, ink and accent colors, a font, a
  clock weight, density, corners and an optional backdrop. Every theme must pass the
  legibility checks untouched (ink on page at least 7:1, accent at least 3:1). Tests
  hold that line.
- A **Home layout** (`HOME_LAYOUTS`) is fixed geometry on the 12 by 8 grid, with a
  slot or two the assistant fills. Widgets are declared with `_w(...)`, and a name
  starting with `@` is a slot.
- A **page template** (`PAGE_TEMPLATES`): a grid with `?name` widgets that are filled
  from the page's own content and fall back when it is missing.

When you add one, also: update the lists in the `hub.design.set` description in
`commands.py` (it names every theme, layout and slot by hand, and must stay in step
with `frameworks.py`), keep `GUIDE` under 4096 bytes, check `tests/test_control.py`
(it walks every theme, layout and template) and run `gallery.js`, which renders each
one at both tablet sizes and fails on overlap or clipping.

New widget types are a larger change: they need a widget in `design.py` and a
renderer in `ui/app.js`, and are part of the PROTOCOL.

## The UI kit

The screen has a small design system. Tests check most of it.

- **Tokens.** `style.css` opens with a token block: one unit `--u` that follows the
  viewport, a modular type scale (`--t-1` to `--t7`, never below 15 px for small
  text), a 4 and 8 pixel space scale (`--s1` to `--s8`), two radii, one easing curve and
  motion durations. Everything below the token block draws from the tokens. Type is
  sized from the scale. Transitions use the motion tokens.
- **Fonts.** Inter for text and JetBrains Mono for data (times, numerals and small
  labels), as local woff2 files in `assets/ui/fonts`, each under 300 KB, declared with
  `font-display: swap`, with their SIL Open Font License text beside them. The WebView
  has no network, so nothing loads from a server. `NOTICE` credits them.
- **Mono and eyebrows.** The monospace is for data. Uppercase is only for the small
  monospace "eyebrow" labels: one selector group sets it, with letter spacing of
  .06 to .1 em. Never uppercase body text or headings.
- **Color.** One deep teal accent for primary actions and selection. Status colors.
  The assistant and calendar colors from state appear only as small marks (a bar, a
  dot, a ring) and only through the validated helpers (`setAgentVars`,
  `setEventVars`). A color from state is checked against `#RRGGBB` first.
- **Contrast and size.** Text is at least 4.5:1 on its background in the light, dark
  and night themes. Touch targets are at least 44 px in the rail and on Home and at
  least 56 px on the Music and House pages and in confirmation sheets.
- **Old WebView.** The reference tablet's WebView is old. The tests refuse `?.` and
  `??` in the script and `:has`, `backdrop-filter`, `filter`, `color-mix`, container
  queries and `dvh` in the CSS. No external URLs, no `innerHTML` except one static
  icon helper, no style strings built in script.
- **Text.** No em dashes or en dashes in the UI files. The screens are English only.
- **No chrome for its own sake.** No shadows, no blur, no gradients as fields. The page
  is paper and hairlines.

## Contributing

- **Read [PROTOCOL.md](PROTOCOL.md) first.** A new screen feature usually needs both
  halves (core and screen) in one commit.
- **Keep changes small** and say what changed for the people at the hub in the first
  line of the commit message. On a hub with live updates it is shown on the tablet
  ("Hub updated: ...").
- **Run every suite above** before you push, and say which you ran.
- **Never commit tokens,** pairing files, or anything from `local/`. Never print or
  send what is in the hub's files folder.
- **Keep the SDK untouched.** `musegadget` is Meta's code, copied unmodified, and its
  Apache 2.0 license stays with it. Update it by copying a new commit and changing
  `NOTICE`.
- **Be honest in the docs.** Say what a feature cannot do. Do not claim something is
  tested unless a test covers it.
- **Style for docs and UI text:** plain English, short sentences, no em dashes.
