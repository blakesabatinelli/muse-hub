# Muse Hub

A voice-first kitchen hub for a Fire HD 8. It sits on the counter, listens for
"Hey Bob" and "Hey Pepper", and opens a realtime voice conversation with that
person's Muse agent. Between conversations it shows the time, weather, the
family calendar, headlines, timers and whatever cards the agents put up.

Each agent is a separate Muse gadget pairing, so Bob and Pepper can live on
two different Muse accounts. The hub is built on Meta's open source
[Muse Gadget SDK](https://github.com/facebookincubator/muse-gadget-sdk).

## Status: read this first

| Part | State |
|---|---|
| Python core (Muse sessions, voice calls, pairing, feeds, state) | Tested in the build sandbox: 56 tests, on Python 3.11 and 3.13, against the SDK's own fake Muse VM and its published pairing vector |
| Screen (WebView UI) | Tested in Chromium: 466 UI checks at five screen sizes plus a contract test that renders real core snapshots |
| Audio resampler, voice level and wake phrase matcher (Kotlin) | Compiled and tested on a JVM |
| Android shell (service, mic, speaker, Bluetooth, WebView host, article reader) | Builds and runs on the owner's Fire HD 8 as of v0.6. The author has never compiled it: the sandbox cannot reach Google's Android repository |
| Calendars from the agents (v0.6) | Tested in the sandbox, and confirmed working on the owner's tablet against live Muse on 2026-11-15 |
| News feeds (v0.5) | 17 default feeds. Nine were fetched and confirmed from the sandbox (PBS NewsHour, CBS News, TechCrunch, Engadget, MarketWatch, Fortune, and NPR's Technology, Business and Pop Culture); NPR and BBC main feeds ran on the tablet in v0.1. The other six would not answer the sandbox. Settings shows each feed's health on the tablet |
| Against real Muse servers | Pairing, conversations and agent-supplied calendars work on the owner's tablet. The author has no Muse account and has tested only against the SDK's fakes |

## Build

On a Mac, with network access:

```sh
./build.sh              # produces dist/muse-hub-debug.apk
./build.sh --install    # also installs and launches over adb
tools/fire-setup.sh     # one-time: home screen, stay awake, mic permission
```

`build.sh` uses Homebrew to install anything missing (JDK 17, Python 3.11,
the Android command-line tools), downloads the 40 MB Vosk wake word model,
then runs Gradle. The first build takes several minutes.

## Set up the two agents

Do this once per agent, each from that person's own phone.

1. Get an SDK token at [gadgets.muse.ai](https://gadgets.muse.ai/settings/sdk-tokens)
   and read the [Gadget SDK Terms](https://gadgets.muse.ai/sdk-terms).
2. On the hub: gear icon, paste the token under the agent, Save.
3. Tap **Pair with Muse app**. The hub shows a name like `MuseGadgetA1B2C3`.
4. In the Muse app: Settings > Devices > turn on Developer mode > Add Device,
   pick that name, and when asked for Wi-Fi choose the network shown.
5. The agent's dot turns green. Say its wake phrase.

Bob and Pepper advertise under different names, one at a time.

To skip typing tokens on the tablet, put them in `local/sdk-tokens.env` on the
computer (`BOB_SDK_TOKEN=mgst_...` and `PEPPER_SDK_TOKEN=mgst_...`, one per
line). `./build.sh --install` then loads them over adb, and
`tools/load-tokens.sh` does it on its own. The file stays on that computer:
`local/` is not part of the project archive, and the tokens are never printed
or built into the app.

If pairing fails with "this tablet's Bluetooth cannot advertise": pair on any
Linux machine with the SDK (`musegadget pair`), then copy that machine's
`identity.json` and `pairing.json` to the tablet and tap **Import pairing**:

```sh
adb push identity.json pairing.json /sdcard/Android/data/home.musehub/files/import/bob/
```

## How it works

```
 WebView UI  <--JSON-->  Kotlin shell  <--JSON + PCM-->  Python core  <--Noise/WSS-->  Muse VM (Bob)
 assets/ui               HubService                      hubcore + musegadget        Muse VM (Pepper)
```

- **Python core** (`app/src/main/python/hubcore`) owns all state. It runs
  Meta's `musegadget` package unmodified (vendored at the commit in `NOTICE`),
  embedded with Chaquopy. One `Service` per agent keeps a registered session
  open; a wake phrase opens a separate voice-only session and a `VoiceCall`.
- **Kotlin shell** (`app/src/main/java/home/musehub`) owns hardware: the
  microphone, the speaker, the Bluetooth GATT server used for pairing, and
  Vosk wake phrase spotting.
- **UI** (`app/src/main/assets/ui`) is a pure renderer of the core's state.

`docs/PROTOCOL.md` is the contract between the three.

### The hub's own chat

Each agent gets a dedicated Muse chat for the hub, created the first time the
agent connects (a side chat whose first message is a one-line note saying what
it is). Every hub conversation names that chat as its thread, so nothing said
at the counter lands in the account's main chat. The chat id is kept on the
tablet and reused across restarts; pairing again starts a new one.

This rests on one assumption the SDK does not spell out: that a voice call's
`thread_id` accepts a side chat's id. If Muse refuses, the hub says so on
screen, falls back to the main chat for that agent, shows "main chat" beside
it in Settings, and does not try again until you pair again.

### Wake phrases

The recogniser runs on the tablet and only knows a fixed word list. Three
rules keep ordinary talk from waking it: the list includes a few hundred
common words and sound-alikes for speech to land on instead of the wake words;
the phrase has to open an utterance (one stray word before it is allowed); and
it has to hold steady for about 300 ms. So say the phrase after a beat of
quiet: "Hey Bob, ..." wakes, "I told him hey bob ..." does not.
`adb logcat -s HubWake` shows each wake. Tapping an agent's dot on the screen
starts a conversation without the phrase.

Settings > Microphone has a "Wake word sensitivity" slider, 1 (strict) to 5
(eager). 3 is the behaviour described above. Lower levels need the phrase to
hold longer, allow no stray word in front, and require the speech to be loud
enough that a television in the next room does not count; higher levels need
less of each. The agents can move it too ("Bob, stop waking up by mistake").

### Calendars: Bob and Pepper supply them

There is nothing to set up on the hub. Each agent reads its owner's calendar
through whatever calendar that person connected in the Muse app, and sends
the week's events to the hub, which shows them in that agent's color. The hub
asks each agent about once an hour, shortly after a conversation ends, and
when you tap Refresh data; an agent can also send an update on its own after
it changes something.

- The requests go to a separate housekeeping chat per agent, not the chat
  people talk in and not the account's main chat.
- Settings has a switch per agent ("Show Bob's calendar") and a status line:
  how many events and how fresh, or that the agent has no calendar connected,
  or that it did not answer.
- The agent is told to send private events as "Busy" with no location. That
  is an instruction to the agent, not something the hub can enforce.
- The last answer is kept on the tablet, so the calendar is on screen straight
  after a restart, and is dropped if it is more than a day and a half old.
- An event both agents report is shown once.

If an agent reports no calendar: connect one to that Muse account in the Muse
app, then tap Refresh data.

**Notifications.** Each time the hub asks an agent for the calendar, the
agent has to answer in that side chat, and Muse notifies the owner's phone
for the answer even when it is empty. Nothing on the hub or in the agent can
make that turn silent. So Settings has "Ask the assistants for calendars":
3 times a day (the default: 7:00, 12:00, 17:00), Hourly, Once a day, or Only
on Refresh. The hub never asks during the night hours, and saving Settings no
longer asks. Agents are told to send the calendar on their own whenever they
are already in a conversation at the hub, which notifies nobody. For no
notifications at all, either mute the "Kitchen hub calendar sync" chat in the
Muse app (the sync keeps working), or use a private iCal link below and
switch that assistant's calendar off.

### Calendars by private link

For a calendar that is not connected to either agent, the hub also reads
private iCal links, refreshed every 10 minutes. Paste one under Settings >
Calendar links, or from the Mac:

```sh
tools/hub-config.sh add-calendar "School" "https://example.org/calendar/basic.ics"
```

Display is read-only. Anyone holding a private link can read that calendar.

### Music

The hub plays Apple Music two ways and picks by itself.

**Apple Music's web player, inside the hub.** This is the one for Fire
tablets on Fire OS 7 (Android 9), which Apple's own app no longer supports
(it needs Android 11). The hub keeps music.apple.com loaded out of sight in a
web view of its own. You sign in there once with your Apple ID, as you would
in a browser; after that the Music page, the player bar, and the agents by
voice ("Hey Bob, play Fleetwood Mac") play, pause, skip and search through the
player the page itself runs. No Apple developer account, no key, nothing to
install. Setting it up: Music page > Open Apple Music > sign in > Back to the
hub.

**Apple's Android app**, where it can be installed (Android 11 and later). The
hub then works as a remote for it through Android's media controls, which
needs "notification access" (`./build.sh --install` grants it). If an app is
holding a track the hub follows the app; otherwise it uses the web player.

Either way music pauses by itself when a conversation with an agent starts and
picks up when it ends, and the volume is the tablet's media volume, which the
agents' voices share.

What to know about the web player:

- It rests on how Apple's page is built today: the hub talks to the player
  object the page creates. Apple does not offer that as an interface. If Apple
  changes the page, the hub's controls stop until `WebMusic.kt` is updated;
  the page itself, used by hand, keeps working.
- Full songs need protected playback (Widevine) in the tablet's web view. The
  hub grants the page that and nothing else. `tools/diagnose.sh` shows whether
  the tablet has it; the hub log says "drm widevine available" or why not.
  Without it Apple's page plays 30-second previews.
- The sign-in lives in the hub's web storage on the tablet. Closing a news
  article used to clear all web storage; it now clears only what that article
  stored, so the music stays signed in.
- Not yet proven on a tablet: this was built without one to test on.

### What leaves the tablet

- While idle, microphone audio goes only to the on-device wake word
  recogniser. Nothing is sent anywhere.
- During a conversation, microphone audio streams to that agent's Muse VM
  until the call ends: you say goodbye, the room is quiet for 20 seconds
  (configurable), or someone taps End.
- Weather comes from Open-Meteo, headlines from the RSS feeds in Settings,
  calendars from the private iCal links in Settings. No API keys anywhere.

### What the agents can do to the hub

Sixteen commands, all in `hubcore/commands.py`, described to each agent by the
device guide the hub registers:

- **Cards, sound, time:** `hub.card.show` (now with optional tap-to-answer
  `buttons` and a `checklist`), `hub.card.clear`, `hub.announce`,
  `hub.timer.set`, `hub.timer.cancel`.
- **Know the screen:** `hub.status` returns the page on screen, the open
  article, numbered headlines, the agent's own cards, view and tiles with what
  has been ticked, timers and settings. That is what makes "tell me more about
  that story" work.
- **Drive the screen:** `hub.screen.show` goes to a page or opens a headline
  in the reader.
- **Build a page:** `hub.view.show` takes the screen with a page made of
  blocks the hub draws itself: steps with timers, checklist, table, key
  figures, progress, countdown, buttons. A recipe to cook from, a packing
  list, a scoreboard. One per agent. `hub.view.close` ends it.
- **Stay on Home:** `hub.tile.set` / `hub.tile.clear`, up to two small
  standing tiles per agent; the hub asks for fresh values on a schedule.
- **Settings by voice:** `hub.settings.set` changes a fixed list (theme,
  units, night hours, voice level, wake sensitivity, conversation timeout,
  location, news feeds, its own calendar switch). Each change shows a toast
  with Undo.
- **Speak first:** `hub.conversation.request` chimes and shows why the agent
  wants to talk. By default nothing listens until someone taps Talk.
- **Handoff:** `hub.handoff` leaves a card in the other agent's lane and
  tells that agent. Cards only, no call transfer.
- **Calendar:** `hub.calendar.update`.

- **Style the hub:** `hub.design.set` / `hub.design.reset`. The agents choose;
  they do not draw. A design is a theme (eleven complete looks, light and
  dark, each made by hand for this screen, with an optional accent color), a
  Home layout (classic, focus, family, planner, newsroom, kitchen, glance:
  fixed geometry with a slot or two the agent fills), and up to three pages
  from templates (scoreboard, briefing, plan, board). One house design at a
  time, shared by both agents. The frameworks live in
  `hubcore/frameworks.py`; adding a theme or a layout is a few lines there.

Taps on an agent's buttons and checklists go back to that agent as one short
message in the hub chat, gathered over a few seconds, because every message
costs the agent a turn. Moving between recipe steps and starting a step's
timer never leave the tablet.

Guardrails:

- Settings has switches per agent: change the screen, show views and tiles,
  change settings, leave handoffs, and start a conversation (Never / Ask on
  screen first / Open the microphone after a short warning).
- Nothing an agent can call touches pairing, tokens, wake phrases, these
  switches, calendar links or the other agent's setup.
- An agent never supplies markup. Views are data, validated and capped.
- Screen changes are limited to six a minute per agent, and the screen does
  not move under someone who touched it in the last ten seconds; they get a
  "Bob wants to show News" toast instead.
- Requests to talk: one per ten minutes per agent, never in the night hours.
- A handoff is delivered to the receiving agent marked as coming from the
  other assistant, not from its owner.
- Designs: the first version let the agents place widgets and pick colors
  freely. They cannot see the screen, and the results were chaos, so now
  every choice is from a framework that is known to work: every theme passes
  the legibility checks untouched, every layout fills the grid exactly, and
  `tests/ui/gallery.js` renders each combination and fails on a clipped row
  or an overlap. A design only reaches the rail and the pages; the
  conversation overlay, the ask-to-talk prompt, pairing, Settings, toasts and
  the night view keep the stock styling. Every change shows a toast with
  Undo; Settings > Design has "Use the stock look" and the last ten designs.
  Four redesigns an hour per agent, and three designs undone by the family in
  a day pauses that agent's design rights until tomorrow.

The SDK's stock shell and file commands are deliberately not offered, and the
hub never mirrors an agent's main chat onto the screen. It is a shared family
display; the device guide tells each agent that whoever is speaking may not
be its owner.

## Known limits and open questions

- **Agent styling is choose-from-frameworks on purpose (v0.9.1).** Free-form
  layouts and colors were tried on the real agents and removed. The hub does
  not prompt the agents to restyle at set moments; they do it when asked or
  when a conversation gives them the idea.
- **Agent control (v0.8) is tested against the SDK's fakes, not yet against
  real Bob and Pepper.** Two things only the tablet can answer: whether an
  agent can call hub commands in the middle of a voice conversation (needed
  for "show me that" while talking; it works from chat), and how well each
  agent follows the guide when composing views. The wake sensitivity levels
  are first guesses to tune by ear.

- **Wake word tuning is by ear.** The rules above trade a few missed wakes
  (the phrase said mid-sentence, or over a loud TV) for far fewer false ones.
  The three knobs are the defaults of `WakeMatcher` in `Dsp.kt`. Names outside
  the speech model's vocabulary will not work as wake phrases.
- **No voice barge-in.** Calls are half duplex (the SDK's default without
  echo cancellation): tap the screen to interrupt.
- **Voice quality.** Playback is paced against a clock with a jitter buffer,
  the microphone no longer puts the tablet in phone-call audio mode, and
  Settings has a voice level (default 70 percent) applied before the tablet's
  volume. `adb logcat -s HubSpeaker` reports when the speaker ran dry.
- **Calendars** understand single events and DAILY / WEEKLY / MONTHLY / YEARLY
  repeats with INTERVAL, COUNT, UNTIL, BYDAY, BYMONTHDAY, EXDATE and edited
  instances. More exotic rules (BYSETPOS, hourly) are skipped.
- **News** comes from 17 feeds by default across General, Tech, Business and
  Entertainment, editable in Settings (up to 20), with a "Restore recommended
  feeds" control. Some publishers refuse automated readers; a feed that will
  not load is marked in Settings.
- **Reading an article.** Tap a headline and the publisher's page opens in a
  full-screen reader with a Close bar. It is the real page, so paywalls,
  cookie banners and ads come with it. The reader is walled off from the
  hub, loads https only, keeps no cookies or site data after it closes, and
  closes itself after ten idle minutes or when a conversation starts.
- **Facebook and Instagram feeds are not in v1.** Meta offers no API for
  personal feeds; the route is asking an agent to post a card.
- Spoken announcements need a text-to-speech engine on the tablet. Without
  one they appear as cards and a chime.
- Night mode darkens the UI but does not lower the backlight.

## Tests

```sh
python3 -m venv .venv && .venv/bin/pip install cryptography websockets tzdata pytest
# The integration tests reuse the SDK's own fakes:
git clone https://github.com/facebookincubator/muse-gadget-sdk ../vendor/muse-gadget-sdk
.venv/bin/python -m pytest tests -q

cd /tmp && node /path/to/muse-hub/tests/ui/ui.test.js          # needs Playwright
./gradlew testDebugUnitTest                                     # Kotlin DSP and wake matcher
```

Without the SDK checkout, the tests that need its fakes skip.

## Layout

```
app/src/main/python/hubcore/     the core (ours)
app/src/main/python/musegadget/  Meta's SDK package, vendored, Apache 2.0
app/src/main/java/home/musehub/  Android shell
app/src/main/assets/ui/          screen
docs/PROTOCOL.md                 bridge contract
tests/                           pytest suite and UI tests
tools/fire-setup.sh              one-time tablet setup over adb
tools/hub-config.sh              add calendars and tokens from the Mac
build.sh                         one-command build
```
