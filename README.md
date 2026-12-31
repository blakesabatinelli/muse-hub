# Muse Hub

Muse Hub is an Android app that turns a tablet into a shared voice display for your
[Muse](https://gadgets.muse.ai) assistants. It listens for each assistant's wake phrase, opens a
live voice conversation with it, and shows the time, weather, calendar, news, timers and whatever
the assistants put on the screen.

The hub is built on Meta's open source
[Muse Gadget SDK](https://github.com/facebookincubator/muse-gadget-sdk). Each assistant is a
separate Muse gadget pairing, so the two assistant slots can belong to two different Muse accounts.

## What it does

- **Voice conversations** with one or two Muse assistants. Each has its own name, wake phrase and
  color. Say the name and the question in one breath; no word after the name is lost. Wake phrase
  spotting runs on the tablet. Tapping an assistant on the screen starts a conversation without
  the phrase.
- **Home screen** with a clock, the weather, today's events, cards, timers and a headline.
- **Calendar** with a week view and an agenda view. Events come from the assistants (they read
  their owners' calendars through the Muse app) and from private iCal links.
- **News** from RSS and Atom feeds in four categories. Tap a headline to read the article in a
  full-screen reader.
- **Weather** for a place you set, from Open-Meteo, in Fahrenheit or Celsius.
- **Timers** that the assistants start for you. They ring until somebody stops them, and they
  survive a restart or a power cut.
- **Cards and views from the assistants.** A card can carry tap-to-answer buttons or a checklist.
  A view is a full page the hub draws from blocks: steps with timers, a checklist, a table, key
  figures, a progress bar, a countdown, buttons. Assistants can also keep up to two small tiles on
  Home.
- **Music through Apple Music.** The hub signs in to Apple's web player inside the app, or acts as
  a remote for Apple's Android app where that can be installed. You get a Music page and a player
  bar, and the assistants can play, pause, skip and set the volume by voice.
- **Smart home controls.** A House page shows what an assistant's Muse Home Link reaches and lets
  you tap it. Taps go through the assistant.
- **Optional camera.** Off by default for each assistant. When you turn it on, the assistant may
  take one still photo whenever it decides to, and the screen always says so.
- **Designs chosen by the assistants.** An assistant can pick a theme, a Home layout and a few
  extra pages from a fixed set. Everyone at the hub sees who changed it and can undo it.
- **Live updates** (optional). The hub can follow a git repository and run new screens and logic
  that are pushed to it.
- **Controls.** Per assistant, you choose what it may do on the hub: change the screen, show
  views, change settings, leave cards for the other assistant, redesign, play music, control the
  house, speak up with announcements, use the camera, and start a conversation.

## What you need

- A tablet: a Fire HD 8 (2020) or a similar Android 9 or later tablet with a microphone. The app
  declares Android 8.0 as its minimum. A screen of about 1280 by 800 pixels is what it is made for,
  and it works in landscape and portrait.
- A Mac or a Linux computer for the first install, with a USB cable and an internet connection.
  The build script installs missing tools with Homebrew on a Mac. On Linux you install them
  yourself (see [docs/SETUP.md](docs/SETUP.md)).
- A Muse account for each assistant, and one SDK token for each, created by the person the
  account belongs to. The Muse app on that person's phone is used once, to pair.
- Wi-Fi for the tablet.
- Optional: an Apple Music subscription (music), a Muse Home Link on the same network (House
  page), a GitHub account (live updates).

## Quick start

1. Prepare the tablet: turn on developer options and USB debugging, and plug it in.
2. Build and install with `./build.sh --install` (several minutes the first time).
3. Run `tools/fire-setup.sh` to keep the screen on, make the hub the home screen and
   grant the music remote.
4. Create an SDK token at [gadgets.muse.ai](https://gadgets.muse.ai/settings/sdk-tokens)
   for each assistant, each from that person's own account. Paste them under Settings, or list
   them in `local/sdk-tokens.env` and run `tools/load-tokens.sh`.
5. In Settings, name each assistant and choose its wake phrase. Press Save.
6. Pair each assistant: Settings, **Pair with Muse app**, then follow the steps in the Muse app
   on that person's phone.
7. Say the wake phrase. Then set a location and, if you like, calendars, music and the rest.

The full walkthrough, with what to do when a step fails, is in [docs/SETUP.md](docs/SETUP.md).

## Documentation

| File | What it covers |
|---|---|
| [docs/SETUP.md](docs/SETUP.md) | First-time setup for a household, step by step |
| [docs/USER-GUIDE.md](docs/USER-GUIDE.md) | Everyday use, each page, and every control in Settings |
| [docs/PRIVACY.md](docs/PRIVACY.md) | What stays on the tablet, what leaves it, and how to erase it |
| [docs/TROUBLESHOOTING.md](docs/TROUBLESHOOTING.md) | Problems and fixes, and how to collect a diagnosis |
| [docs/DEVELOPING.md](docs/DEVELOPING.md) | Architecture, tests, and how to add commands and designs |
| [docs/PROTOCOL.md](docs/PROTOCOL.md) | The technical contract between the screen, the shell and the core |
| [docs/LIVE.md](docs/LIVE.md) | How live updates work and what a commit must meet |
| [docs/redesign/](docs/redesign/README.md) | The next version of the screen: drawings, styles, and the order to build them in |
| [CHANGELOG.md](CHANGELOG.md) | What changed in each version |
| [NOTICE](NOTICE) | Third-party code, models and fonts, and their licenses |

## Privacy in short

- While the hub is idle, microphone audio goes only to the wake phrase recognizer on the tablet.
  Nothing is sent anywhere, and only the last 8 seconds are held, in working memory.
- During a conversation, microphone audio streams to that assistant's Muse VM until the
  conversation ends. Muse is the service you already use for that assistant.
- Weather comes from Open-Meteo, headlines from the feeds you list, calendars from the iCal links
  you add, music from Apple, and updates from GitHub when you turn live updates on. The hub needs
  no API keys of its own.
- The tablet is shared. Whoever is speaking may not be the assistant's owner. Read
  [docs/PRIVACY.md](docs/PRIVACY.md) before you put it in a room with other people, especially
  before you turn the camera on.

## Status and known limits

This is pre-release software. It is tested by automated suites (Python, browser-based screen
tests and Kotlin unit tests) and on one Fire HD 8. Other tablets, other Muse setups and other
rooms may behave differently. How well each assistant uses the hub's commands also depends on the
assistant.

Limits that you should know about:

- **No voice barge-in.** Calls are half duplex. To interrupt an assistant that is speaking, tap
  the screen.
- **Wake phrases are limited by the on-tablet speech model.** Ordinary English words work.
  Invented names may not. The list of look-alike words that keeps ordinary talk from waking the
  hub was tuned around other names, so a new phrase can wake by mistake more or less often. The
  Wake word sensitivity slider in Settings is the main control. A television talking in the same
  room still hides the name some of the time.
- **Calendars** understand single events and DAILY, WEEKLY, MONTHLY and YEARLY repeats with
  INTERVAL, COUNT, UNTIL, BYDAY, BYMONTHDAY, EXDATE and edited instances. Rules such as BYSETPOS
  and hourly repeats are skipped.
- **Calendar requests reach phones.** Each time the hub asks an assistant for its owner's
  calendar, Muse shows the assistant's reply as a notification on the owner's phone. The hub
  asks three times a day by default. See [docs/SETUP.md](docs/SETUP.md) for the options.
- **News** feeds are plain RSS or Atom. Some publishers refuse automated readers. Settings shows
  whether each feed loads. The list holds up to 20 feeds.
- **Articles** open as the publisher's real page, so paywalls, cookie banners and ads come with
  them.
- **Apple Music** works through Apple's web player page, which Apple does not offer as an
  interface. If Apple changes the page, the hub's controls can stop working. Full songs also need
  protected playback (Widevine) in the tablet's web view. Without it you get 30-second previews.
- **Spoken announcements** and the names of timers need a text-to-speech engine on the tablet.
  Without one an announcement is a card with a chime, and a timer rings without its name.
- **Night view** darkens the screen but does not lower the backlight.
- **Smart home taps are slow.** They go to the assistant, which acts and reports back. Expect
  seconds, not an instant response.
- **Facebook and Instagram feeds are not supported.** Meta offers no API for personal feeds. Ask an
  assistant to post a card instead.
- **English only.** The screens, the wake word model and the clock (12-hour, US date style) are
  English.
- **Some wording is still kitchen-flavored.** The hub began as a kitchen counter display. A few
  texts that the assistants see, and the device name the Muse app may show (for example
  "Kitchen Hub (your assistant's name)"), still say so.

## License and notices

The project's own code has no license yet. `app/src/main/python/musegadget/`
is Meta's SDK package, copied unmodified, under the Apache License 2.0. See [NOTICE](NOTICE) for the
wake word model, the fonts and the Gradle wrapper.
