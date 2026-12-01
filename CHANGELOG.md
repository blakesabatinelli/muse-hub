# Changelog

What changed in each version, newest first. Versions before 0.2 are not recorded here.
No dates are given. The version number is the one in `app/build.gradle.kts`.

## 0.15.1

- Live updates could not reach GitHub on older tablets: the updater trusted only
  the tablet's own certificate store, which lacks the roots GitHub's certificates
  use now. It now uses the same current set of roots as the rest of the hub. This
  is in the loader, so it needs an install.
- When the updater cannot reach the repository, the log says why.

## 0.15.0

- The hub no longer assumes one household. There are two assistant slots. Their
  default names are "Assistant" and "Second assistant", with the wake phrases "hey
  assistant" and "hey second assistant". Names, wake phrases and colors are edited in
  Settings. The slot ids inside the app are `a1` and `a2` and are never shown.
- Installs made before this one move over by themselves on first start: the old slot
  ids in settings, designs and the agent folders are renamed, and an assistant that
  was never renamed keeps its old name, wake phrase and color. The import folders of
  the old slots are still read by Import pairing, but new work uses `import/a1` and
  `import/a2`.
- No location is set by default. The Weather page says so until you set one. A place
  name on its own is looked up with Open-Meteo's geocoder, and looked up again if the
  tablet was offline.
- `local/sdk-tokens.env` uses `AGENT1_SDK_TOKEN` and `AGENT2_SDK_TOKEN`. The earlier
  names still work.
- A new look for the screens: warm paper and hairlines, Inter for text and JetBrains
  Mono for data. Both fonts ship with the app as local files, under the SIL Open Font
  License.
- A handoff is refused, with an explanation, when no other assistant is paired.
  `hub.status` says who the other assistant is.
- The text the assistants read no longer assumes who is in the room.
- `build.sh` no longer touches git unless you pass `--sync`.
- Camera photos are stepped down until they fit in about 40 KiB, because Muse refused
  larger ones. This is in the Kotlin shell, so it needs an install.
- On a designed Home, the timers cell is hidden until a timer runs, and the headline
  prefers one line.
- The documentation was rewritten for people installing the hub themselves:
  `SETUP.md`, `USER-GUIDE.md`, `PRIVACY.md`, `TROUBLESHOOTING.md`, `DEVELOPING.md`.
  This changelog was added.

## 0.14.0

- Live updates. A hub can follow a git repository with a read-only token. It fetches
  new commits about a minute after a push, checks them, and runs only the logic
  (`hubcore/`) and the screens (`ui/`). A bad commit is undone automatically. The
  loader, `hubboot`, is part of the app. Settings has a **Live updates** section with
  **Check now**, **Previous version**, **Factory version** and **Follow the
  repository**. Assistants get `hub.update.now`. See `docs/LIVE.md`.
- `build.sh --sync` commits what changed on the computer, pulls and pushes before
  it builds, so an install is a commit the repository has.
  `tools/built-hashes.py` records what a build ships.
- `tools/load-tokens.sh` can also load the live-update token.
- The log kept after an install blanks GitHub tokens as well as SDK tokens.

## 0.13.3

- A tap on the House page shows where the device is headed at once, while the
  assistant does the work. If no answer comes the device goes back to what it last
  reported and says "No answer".
- Conversation log lines record where the time goes (wake phrase to microphone, and
  from the caller going quiet to the first sound). Times only.

## 0.13.2

- If Muse refuses the hub's own chat for something a person just tapped, the hub
  sends it in the assistant's main chat instead of dropping it.
- Asking an assistant to set up the House page shows "Muse did not take the message"
  when Muse refuses it. The log records the HTTP status of a refused message.

## 0.13.1

- The House page offers **Ask <name> to set it up** when nothing is listed yet, for
  each assistant that may control the house.

## 0.13.0

- The House page, for smart home controls through a Muse Home Link. An assistant lists
  devices and scenes, taps go to the assistant, and it reports back. Unlocking and
  opening locks or garages asks for confirmation.
- The camera. An assistant may take one still photo when a person has allowed it. It
  is off by default, and the screen always shows when it happens.
- Two more per-assistant permission switches, **Control the house** and **Use the
  camera**, making eight.

## 0.12.1

- Pairing log lines record the sizes of what the phone sends over Bluetooth, to help
  diagnose failed pairings. No change in behavior.

## 0.12.0

- The Music page lists what you played recently and your playlists, and shows search
  results as rows you tap to play. It says whether the web player is starting or
  signed out. This works with the built-in web player.

## 0.11.2

- Fixes for the web player. Its button opens the player inside the hub instead of
  sending you to another app. A leftover media session from another app no longer
  hides the web player.
- `./build.sh --install` keeps the hub's log for the first 20 minutes in
  `../hub-watch.txt`, with SDK tokens blanked.

## 0.11.1

- `tools/keyboard.sh` gives a stripped tablet an on-screen keyboard.
- The web player explains that without a sign-in Apple plays only short samples, and
  shows where to sign in. When the hub cannot drive the player, it shows Apple's own
  search results.

## 0.11.0

- Apple Music's web player inside the hub, for tablets that Apple's own Android app no
  longer supports. The hub picks between the web player and a music app on the tablet by
  itself.
- `tools/diagnose.sh` collects a diagnosis into a text file.

## 0.10.0

- Music. The Music page and a player bar, and assistants can play, pause, skip and set
  the volume by voice. The hub acts as a remote for Apple Music through Android's
  media controls ("notification access"; the hub reads no notifications).
- `tools/load-tokens.sh` and `local/sdk-tokens.env` put SDK tokens on the tablet from
  the computer. `./build.sh --install` loads them when the file exists.

## 0.9.2

- **Ask the assistants for calendars** in Settings: Hourly, 3 times a day (the
  default), Once a day, or Only on Refresh. Each request shows up as a notification on
  the owner's phone, so the default is sparing. The hub never asks during the night
  hours. Saving Settings no longer asks.

## 0.9.1

- Designs are chosen from frameworks instead of drawn. An assistant picks one of
  eleven themes, one of seven Home layouts and up to three pages from four templates.
  The first version let assistants place widgets and colors freely, which did not
  work. `tests/ui/gallery.js` renders every combination and fails on clipping or
  overlap.

## 0.9.0

- Assistants can restyle the hub with `hub.design.set` and `hub.design.reset`. Every
  change shows a toast with Undo, and Settings has a **Design** section with **Use the
  stock look** and the last ten designs. Limits apply per assistant per hour, and
  designs that people undo pause an assistant's design rights for a day.

## 0.8.4

- Calendar requests are spaced out: not the moment the hub starts, and not right after
  a conversation. The log counts the times Muse heard speech and set it aside.

## 0.8.3

- The log records what Muse sent during a conversation by event type only, never what
  was said.

## 0.8.2

- During a conversation, the microphone gate follows the room's steady background as
  the call microphone hears it.

## 0.8.1

- The microphone gate for a conversation is worked out from how loud the room was
  before the wake phrase. **Mic threshold** 0 means automatic.

## 0.8.0

- Assistants can do much more on the hub: show a page, build a view from blocks
  (steps with timers, checklists, tables, key figures, progress, countdowns, buttons),
  keep small tiles on Home, change a fixed list of settings by voice (with Undo), ask
  to talk, and leave a card for the other assistant. Cards can carry buttons and
  checklists. `hub.status` tells an assistant what is on screen. Sixteen commands in
  all.
- Per-assistant permission switches in Settings.
- A **Wake word sensitivity** slider, 1 (strict) to 5 (eager).

## 0.7.0

- Removed the direct Google Calendar sign-in and the sign-in relay that 0.3 and 0.4
  added. Calendars come from the assistants (0.6) or from private iCal links.

## 0.6.0

- Calendars from the assistants. Each assistant reads its owner's calendar through
  the Muse app and sends the events to the hub with `hub.calendar.update`. Requests go
  to a separate housekeeping chat for each assistant. Settings has a switch and a
  status line for each assistant's calendar.

## 0.5.0

- Tap a headline to read the article in a full-screen reader.
- 17 default news feeds, up to 20, and **Restore recommended feeds**.

## 0.4.0

- Add a Google Calendar from the tablet by scanning a QR code, through a separate
  sign-in service (the relay). Removed in 0.7.0.

## 0.3.0

- Google Calendar sign-in from a computer (removed in 0.7.0), and a longer default
  news feed list: 12 feeds, up to 16.

## 0.2.0

- Each assistant gets its own chat in Muse for the hub, so conversations at the hub
  do not land in the account's main chat.
- Changes to the speaker, microphone and wake phrase code.
