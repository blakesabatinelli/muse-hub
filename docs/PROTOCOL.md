# Hub bridge protocol

Three layers, one JSON message bus.

```
WebView UI (assets/ui)  <-- JSON -->  Kotlin shell (HubService)  <-- JSON + PCM -->  Python core (hubcore)
```

The Python core owns all state. The UI is a pure renderer: it draws whatever
the last `state` message says and sends commands. The Kotlin shell forwards
messages and owns the hardware (mic, speaker, BLE, wake word).

## UI <-> native

- UI to core: `window.HubNative.send(jsonString)`.
- Core to UI: native calls `window.hub.receive(jsonString)`.
- If `window.HubNative` is missing (a desktop browser), the UI runs on mock data.

## Core -> UI messages

### `state` (full snapshot, sent on every change and in answer to `get_state`)

```jsonc
{
  "type": "state",
  "call": null,                       // or the object below while a conversation is open
  // "call": {"agent": "a1", "phase": "connecting|listening|thinking|speaking", "caption": "text Muse is speaking", "since": 1731600000000},
  "agents": [
    {"id": "a1", "name": "Juniper", "wake": ["hey juniper"], "color": "#0E5A6B",
     "status": "unpaired|pairing|connecting|online|offline|error",
     "detail": "human-readable status line",
     "ble_name": "MuseGadgetA1B2C3",   // name to pick in the Muse app while pairing
     "has_token": true,
     "calendar": {"enabled": true,     // settings.agents[].calendar: show this agent's owner's calendar
                  "status": "ok|waiting|no_access|unanswered|offline|off",
                  // ok: events received; waiting: asked, no answer yet; no_access: the agent says it has no
                  // calendar connected; unanswered: asked and got nothing back; offline: agent not connected;
                  // off: disabled in settings
                  "count": 12, "updated": 1731600000000},     // events held, and when they arrived (0 = never)
     "chat": "dedicated"}              // "dedicated": hub conversations go to the hub's own Muse chat;
                                       // "pending": not set up yet; "main": Muse would not make one when the hub last
                                       // connected, so the main chat is used until the next connection asks again

  ],
  "pairing": null,                    // or {"agent": "a1", "ble_name": "MuseGadgetA1B2C3", "ends": 1731600600000, "step": "open|connected|verifying|failed", "detail": ""}
  "feed": [                           // newest first, at most 30
    {"id": "c1", "agent": "a1", "kind": "card|announce|reply|timer|handoff", "title": "Dinner plan", "text": "Tacos at 6:30.", "ts": 1731600000000, "expires": null,
     "buttons": [{"id": "yes", "label": "Yes"}],      // optional, cards only, at most 3. Absent or [] = none
     "answered": null,                                // id of the button that was tapped; buttons are single use
     "checklist": [{"id": "i1", "text": "Eggs", "checked": false}],   // optional, cards only, at most 12
     "from": "a2"}                                // kind "handoff" only: the agent that left it. "agent" is whose lane it sits in
  ],
  "views": [                          // at most one per agent; see "Agent views"
    {"id": "v1", "agent": "a1", "title": "Weeknight tacos", "ts": 1731600000000, "expires": 1731614400000,
     "blocks": [{"id": "b1", "type": "steps", "items": [{"text": "Brown the beef", "timer_minutes": 8}], "current": 0}]}
  ],
  "tiles": [                          // standing Home tiles the agents keep current; at most 2 per agent
    {"agent": "a1", "slot": 1, "title": "Commute", "value": "24 min", "detail": "Roads are clear",
     "updated": 1731600000000, "refresh_minutes": 30}     // refresh_minutes 0 = the agent updates it when it likes
  ],
  "design": null,                     // the house design an agent made, or null for the stock look; see "The house design"
  "design_history": [{"id": "d0", "name": "Rainy evening", "by": "a2", "ts": 1731600000000}],   // earlier designs, newest first, at most 10
  "music": {"access": true,           // the hub may control music apps (notification access granted)
            "installed": true,        // Apple Music is installed on the tablet
            "app": "Apple Music", "package": "com.apple.android.music",   // the app now holding the music, "" when none
            "title": "Dreams", "artist": "Fleetwood Mac", "album": "Rumours",   // "" when nothing is loaded
            "playing": true, "position_ms": 61000, "duration_ms": 257000,
            "at": 1731600000000,      // when position_ms was true; while playing, now is position_ms + (now - at)
            "volume": 40,             // the tablet's media volume, 0 to 100 (the agents' voices use it too)
            "art_id": "a1b2"},        // names the album art last sent in a music_art message; "" = no art
  "prompt": null,                     // or an agent asking to talk; see "An agent starts the conversation"
  // "prompt": {"id": "p1", "agent": "a1", "reason": "Dinner is in 20 minutes. Want me to preheat?", "mode": "ask|open", "ends": 1731600030000},
  "timers": [{"id": "t1", "label": "Pasta", "ends": 1731600480000, "agent": "a2", "rang": 0}],
                                      // soonest first, at most 12. rang: 0 while it runs, then when it began to ring;
                                      // it stays in the list until it is stopped. See "Timers"
  "weather": null,                    // or:
  // {"location": "London", "unit": "F", "temp": 72, "code": 3, "is_day": true, "summary": "Overcast", "high": 80, "low": 61,
  //  "hourly": [{"ts": 1731603600000, "temp": 74, "code": 2}],            // next 8 hours
  //  "daily": [{"ts": 1731650400000, "high": 79, "low": 60, "code": 61}], // next 5 days
  //  "sunrise": 1731589200000, "sunset": 1731627000000,   // today's, or null when unknown
  //  "updated": 1731600000000}
  "calendar": {"events": [{"title": "Football", "start": 1731625200000, "end": 1731632400000, "all_day": false,
                           "calendar": "Home", "location": "", "color": "#7986CB"}],
               // events: everything from today 00:00 local through the next 7 days, sorted by start,
               // INCLUDING events earlier today that have already ended (the week grid shows them;
               // "next up" lists must skip them). color is the calendar's color.
               "calendars": [{"id": "ics:Home", "name": "Home", "color": "#7986CB", "source": "ics|agent", "account": ""}],
               // source "agent": events an agent supplied from its owner's calendar; name is e.g. "Juniper's calendar",
               // color is the agent's color, id is "agent:a1"
               // the calendars currently shown, for a legend
               "updated": 1731600000000, "error": null},
  "news": {"items": [{"title": "Headline", "source": "NPR", "link": "https://...", "ts": 1731600000000, "category": "General"}],
           // items: newest first; ts is 0 when the feed gave no date; category is one of
           // "General", "Tech", "Business", "Entertainment"
           "sources": [{"url": "https://feeds.npr.org/1001/rss.xml", "name": "NPR", "category": "General", "ok": true, "count": 8}],
           // one per configured feed: whether the last fetch worked and how many headlines it gave
           "updated": 1731600000000, "error": null},
  "mic": {"ok": true, "wake_ready": true, "detail": ""},
  "settings": {
    "agents": [{"id": "a1", "name": "Juniper", "wake": ["hey juniper"], "color": "#0E5A6B", "calendar": true,
                "permissions": {"screen": true, "views": true, "settings": true, "handoff": true, "design": true,
                                "music": true, "house": true, "announce": true, "camera": false,
                                "speak_first": "ask"}},        // "off" | "ask" | "open"; see "What an agent may do"
               {"id": "a2", "name": "Sage", "wake": ["hey sage"], "color": "#B4532A", "calendar": true,
                "permissions": {"screen": true, "views": true, "settings": true, "handoff": true, "design": true,
                                "music": true, "house": true, "announce": true, "camera": false, "speak_first": "ask"}}],
    // The default names are "Assistant" and "Second assistant" with the phrases "hey assistant" and
    // "hey second assistant". An agent's name is at most 24 characters; it has up to 4 wake phrases.
    "location": {"name": "London", "lat": 51.5072, "lon": -0.1276},
                                      // no location set: {"name": "", "lat": null, "lon": null} (and "weather" is null).
                                      // A name with null lat and lon is a place the core still has to look up.
    "unit": "F",
    "calendars": [{"name": "Home", "url": "https://.../basic.ics"}],
    "news_feeds": [{"url": "https://feeds.npr.org/1001/rss.xml", "category": "General"}],   // up to 20
    "calendar_sync": "three_daily",   // how often the hub asks the agents for calendars: "hourly" | "three_daily"
                                      // (7:00, 12:00, 17:00) | "daily" (7:00) | "manual" (only on Refresh).
                                      // A segmented control in Settings above "Calendar links".
    "call_idle_s": 20,
    "mic_threshold": 0,               // conversation microphone gate (RMS). 0 = automatic: none in a quiet room,
                                      // just above the background when a television or the like is on
    "wake_sensitivity": 3,            // 1 to 5: how readily the hub wakes to a name. 1 = strict, fewest false wakes;
                                      // 5 = eager, hears quiet or far-away speech. See "Wake sensitivity"
    "voice_gain": 70,                 // percent, 30 to 100: level of the agents' voices before the tablet's volume
    "theme": "auto",                  // "auto" | "light" | "dark"
    "night": {"start": "22:00", "end": "06:00"},
    "timezone": "Europe/London"      // the tablet's own zone is used until one is saved; "UTC" is the last resort
  },
  "version": "0.16.0"
}
```

Weather `code` is the WMO weather interpretation code Open-Meteo returns
(0 clear, 1-3 partly cloudy to overcast, 45/48 fog, 51-57 drizzle, 61-67 rain,
71-77 snow, 80-82 showers, 85/86 snow showers, 95-99 thunderstorm).

All timestamps are epoch milliseconds. The UI formats them in the device's
local time.

### `toast`

```jsonc
{"type": "toast", "text": "Juniper is offline", "level": "info|error",
 "agent": "a1",                                         // optional: the agent that caused it (tint in its color)
 "action": {"label": "Undo", "cmd": {"cmd": "undo_settings", "token": "u1"}}}   // optional: one button; tapping
                                                         // it sends `cmd` to the core as is. Toasts with an action
                                                         // stay up for 10 seconds.
```

### `music_art`

Sent by the native shell, not the core, when the track's art changes and
after every `get_state`. `data` is a `data:image/jpeg;base64,` URL (at most
360 px a side) or `""` for no art. Use it only as an image source after
checking that prefix. Show it when `id` equals `state.music.art_id`.

```json
{"type": "music_art", "id": "a1b2", "data": "data:image/jpeg;base64,..."}
```

### `navigate`

An agent asked the screen to change (`hub.screen.show`, or a new view).

```jsonc
{"type": "navigate", "page": "home|calendar|cards|news|weather|music|house|view|custom",
 "id": "p1",          // page "custom": which page of state.design.pages
 "agent": "a1",      // page "view": whose view to show
 "by": "a1"}         // the agent that asked
```

The UI obeys at once, and shows a short note in the agent's color ("Juniper opened
News"), unless someone is using the screen: the Settings sheet or a pairing
panel is open, or the screen was touched in the last 10 seconds. Then it does
not move; it shows a toast instead ("Juniper wants to show News") with a "Show"
button that performs the navigation locally. A `navigate` counts as activity,
like a touch, for the return to Home after 90 seconds without one. During
a conversation the page still changes underneath; the conversation overlay
shrinks to a bar for a `view` page (see "Agent views").

## UI -> core commands

Every command is `{"cmd": "...", ...}`.

| cmd | fields | meaning |
|---|---|---|
| `get_state` | | resend the snapshot |
| `start_call` | `agent` | tap-to-talk, same as hearing the wake phrase |
| `end_call` | | hang up |
| `barge_in` | | stop the agent talking, keep the call |
| `pair_start` | `agent` | open Bluetooth pairing for that agent |
| `pair_cancel` | | close pairing |
| `unpair` | `agent` | forget that agent's pairing |
| `import_pairing` | `agent` | adopt pairing files pushed over adb into `import/a1` or `import/a2` (the folder names of the earlier slot ids are still read); for a tablet whose Bluetooth cannot advertise |
| `set_token` | `agent`, `token` | save that agent's SDK token (`mgst_...`) |
| `save_settings` | `settings`, `base` | save settings (both in the shape of `state.settings`). `base` is what the sheet showed when it opened: only what differs between the two is changed, so a setting an agent changed meanwhile stays. Without `base` everything is replaced |
| `dismiss` | `id` | remove a feed item |
| `cancel_timer` | `id` | cancel or stop that timer |
| `stop_timers` | | stop every timer that is ringing (the Stop button); the ones still running carry on |
| `drawn` | | sent once per page load, after a whole state is on screen. hubboot trusts new code only after this; see "Live updates" |
| `refresh` | | refetch weather, calendar and news now |
| `open_article` | `link` | open a headline's article in the hub's reader. `link` must be the `link` of an item in `state.news.items`; anything else is ignored |
| `reset_news_feeds` | | replace the news feed list with the recommended set |
| `ui_state` | `page`, `agent`, `id` | the page now on screen: `home`, `calendar`, `cards`, `news`, `weather`, `music`, `house`, `view` (with `agent`, whose view), `custom` (with `id`, a page of the house design) or `settings`. Sent on every page change and once at start |
| `interact` | `target`, `id`, `kind`, ... | someone used an agent's card or view; see "Interactive cards and views" |
| `close_view` | `id` | close an agent's view for good |
| `clear_tile` | `agent`, `slot` | remove a Home tile |
| `prompt_answer` | `id`, `accept` | answer `state.prompt`: `true` = talk (or, in `open` mode, start now), `false` = not now |
| `article_closed` | | sent by the native shell, not the UI: the reader was closed (by a person, its timeout or `closeArticle`) |
| `undo_settings` | `token` | undo a settings change an agent made (sent by the toast's Undo button) |
| `music` | `action`, `query`, `percent` | the screen's player. `action`: `toggle`, `play`, `pause`, `next`, `previous`; `search` with `query` (play what best matches); `volume` with `percent` 0 to 100; `open` (bring the music app to the front, to sign in or browse); `access` (open the system screen where notification access is granted) |
| `design_undo` | `token` | undo the design change that toast announced (sent by the toast's Undo button) |
| `design_stock` | | go back to the stock look and layout |
| `design_restore` | `id` | make an entry of `state.design_history` the house design again |
| `house` | `agent`, `id`, `action`, `level` | a tap on the House page; see "Taps" |
| `house_seen` | | the House page was opened; see "Taps" |
| `house_setup` | `agent` | ask that agent to fill in the House page; see "The House page" |
| `live` | `action` | live updates: `check`, `enable`, `disable`, `previous`, `factory`; see "Live updates" |

## Kotlin <-> Python (`hubcore.api`)

Python calls these on the native object passed to `api.start`:

| method | meaning |
|---|---|
| `emit(json: String)` | forward to the UI |
| `micMode(mode: String)` | where the microphone's sound goes. `"wake"`: to the wake-word engine. `"call"`: to `push_mic`, from now on. `"question"`: to `push_mic`, beginning where the wake phrase ended. `"off"`: the recorder is closed. See "The microphone" |
| `wakePhrases(json: String)` | JSON list of phrases the wake engine listens for |
| `speakerWrite(pcm: ByteArray): Int` | queue 24 kHz mono PCM16LE, return bytes still pending |
| `speakerFlush(): Int` | drop queued audio, return bytes dropped |
| `speakerGain(percent: Int)` | scale the agents' voices, 30 to 100 |
| `wakeSensitivity(level: Int)` | 1 to 5, `settings.wake_sensitivity` |
| `music(action: String, arg: String)` | `play`, `pause`, `toggle`, `next`, `previous`, `stop`, `search` (arg: the words), `open`, `access` |
| `musicVolume(percent: Int)` | the tablet's media volume |
| `musicRefresh()` | report the music state and send the album art again |
| `ambientLevel(): Int` | how loud the room was just before the wake phrase (RMS, 0 to 32767; 0 = not known). Sets the conversation's microphone gate when `settings.mic_threshold` is 0 |
| `nameMs(): Int` | how much of the start of the last `"question"`, in ms, may still be the wake phrase itself |
| `chime(name: String)` | `"wake"`, `"end"`, `"timer"`, `"error"`, `"ask"` (an agent wants to talk) |
| `say(text: String)` | speak with the tablet's own TTS (announcements, the name of a timer) |
| `canSay(): Boolean` | whether the tablet has a voice for `say` at all |
| `bleOpen(name: String)` | advertise the setup service under that name |
| `bleSend(packet: ByteArray)` | notify one packet on the TX characteristic |
| `bleMtu(): Int` | negotiated ATT MTU |
| `bleDisconnect(delayMs: Int)` | drop the connected phone |
| `bleClose()` | stop advertising and close the GATT server |
| `openArticle(url: String, title: String)` | show the article in a full-screen reader over the dashboard |
| `closeArticle()` | close the reader if it is open |

Kotlin calls these on `hubcore.api`:

| function | meaning |
|---|---|
| `start(files_dir, import_dir, timezone, native)` | boot the core |
| `command(json)` | a UI command |
| `on_wake(phrase)` | the wake engine heard a phrase |
| `push_mic(pcm)` | one 40 ms frame, 960 samples of 24 kHz PCM16LE, while `micMode` is `"call"` or `"question"`. After `"question"` the first ones come in a burst: they were said a moment ago |
| `mic_status(ok, wake_ready, detail)` | microphone and wake engine health |
| `ble_write(packet)` | a write to the RX characteristic |
| `ble_event(name, detail)` | `"connected"`, `"disconnected"`, `"failed"` |
| `music_state(json)` | what the music app is doing; the fields of `state.music` |
| `stop()` | shut down |

`hubboot` calls two more: `busy()`, true while a restart would be noticed (a
conversation, a pairing, a timer that rings or ends within five minutes), and
`health()`; see "A bad commit".

## The microphone

One recorder, at 24 kHz, stays open for as long as the hub listens at all.
Opening one takes long enough to lose the first words after the name. The
shell turns its sound into 16 kHz for the wake-word engine and keeps the last
8 seconds in memory, nowhere else.

When the engine hears a phrase it also says when the phrase ended, from the
times of the words it recognised. The core answers `on_wake` with
`micMode("question")`, and the frames that reach `push_mic` begin there: every
word since the name, first to last. The cut errs on the early side, because a
bit of the name in front of a question does no harm and a missing first word
does; `nameMs()` says how much of the start that can be. A tap on an agent uses
`"call"`: from now on.

The core then waits 120 ms and listens for a pause. Whoever goes straight on
talking gets no chime, since it would land on top of their words. Whoever stops
after the name gets the `"wake"` chime, and the name is thrown away: Muse would
answer the bare name, right over the question that follows.

## A conversation with an agent

Each connected agent has two connections to its Muse. One carries its commands
and messages. The other, the voice line, is opened before anyone speaks, because
opening it takes most of a second. It registers no device. When Muse closes it,
the hub opens the next, with longer pauses if lines keep ending early. Before a
conversation relies on it the hub asks it for a sign of life; one that does not
answer within two seconds is replaced, and the conversation goes on over the new
one.

What is said while Muse is still opening the conversation is kept (up to 45
seconds) and then sent up to three times as fast as it was spoken, until it has
caught up. So the screen says "Listening" from the first moment.

A conversation belongs in the hub's own Muse chat. If Muse answers and will not
open that chat, this one conversation goes to the main chat, with a toast, and
the next one asks for the hub's chat again. A connection that fails is tried
again on a new line, never moved to the other chat.

## Timers

`hub.timer.set` and the timer button of a recipe step add to `state.timers`,
at most 12. A timer that ends rings: the `"timer"` chime every 3 seconds and its
name out loud every 30, until somebody stops it with the Stop button
(`stop_timers`), the small x (`cancel_timer`) or by asking an agent
(`hub.timer.cancel`, which without a label stops what is ringing and leaves the
rest). After 15 minutes nobody is there: it goes quiet and leaves a card. During
a conversation it chimes once, as it ends, and rings on afterwards.

The UI shows a bar along the foot of the screen for as long as something rings:
the timer's name, how long ago it ended, and Stop. It is over every page, the
night view, a conversation and Settings.

Timers are written to `timers.json` as they change and come back after a
restart or a power cut. One that ended while the hub was off rings as soon as it
is back, and says how late it is; more than an hour late, it is a card instead.
Cards and open views come back the same way (`cards.json`).

## Themes

With `settings.theme` set to `auto` the UI picks by time of day: light from
sunrise to sunset (`state.weather.sunrise` / `sunset`, or 07:00 to 18:00 when
unknown), dark ambient otherwise, and the dim clock-only night view inside
`settings.night`. `light` and `dark` pin the theme; the night view still
applies.

## Reading an article

Rows on the News page and the headline on Home are buttons. Tapping one sends
`open_article` with the item's `link`. The article opens in a separate
full-screen reader owned by the native shell (a second web view with a Close
bar), not inside the dashboard page, which still never navigates. The UI
needs no state for it: the reader covers the dashboard until it is closed,
times out, or a conversation starts. Items whose `link` is empty are not
tappable.

## Calendars from the agents

The main way a calendar reaches the hub: each agent reads its owner's
calendar through whatever calendar the owner connected in the Muse app, and
sends the week's events to the hub. Nothing is set up on the hub; the owner
only needs a calendar connected to their Muse.

Every time the hub asks, the agent has to close a chat turn, and Muse shows
that reply on the owner's phone as a notification even when it is empty.
There is no silent turn. So the hub asks sparingly: on the schedule in
`settings.calendar_sync` (three fixed times a day by default), never during
the night hours, on Refresh, and when an agent's calendar is first switched
on. Saving Settings does not ask. In `hourly` mode it also asks two minutes
after a conversation. The quiet path is the agent's own: the device guide
tells each agent to call `hub.calendar.update` unprompted whenever it is
already in a conversation at the hub or has just changed the calendar, which
costs no notification.

Settings shows, per agent, a switch "Show <name>'s calendar" bound to
`settings.agents[].calendar` (a draft field saved with `save_settings`) and a
live status line from `agents[].calendar`:
- ok: "<count> events, updated <age>"
- waiting: "Asking <name> for the calendar"
- no_access: "<name> has no calendar connected. Connect one in the Muse app, then tap Refresh data."
- unanswered: "<name> did not answer. The hub will ask again."
- offline: "<name> is not connected"
- off: nothing

Private iCal links remain available under their own heading, "Calendar
links", for calendars that are not connected to an assistant.

## What an agent may do

Agents act on the hub only through the commands in `hubcore/commands.py`.
Nine groups of them, and the way an agent may start a conversation, are
switched per agent in Settings, under the agent's card, bound to
`settings.agents[].permissions` (draft fields, saved with `save_settings`).
Everything is on by default except `camera`:

| key | switch label | covers |
|---|---|---|
| `screen` | Change what is on screen | `hub.screen.show` |
| `views` | Show its own views and Home tiles | `hub.view.show`, `hub.view.close`, `hub.tile.set`, `hub.tile.clear`, buttons and checklists on cards |
| `settings` | Change hub settings | `hub.settings.set` |
| `handoff` | Leave cards for the other assistant | `hub.handoff` |
| `design` | Redesign the hub's look and layout | `hub.design.set`, `hub.design.reset` |
| `music` | Play and control music | `hub.music.play`, `hub.music.control`, `hub.music.volume` |
| `house` | Control the house | `hub.house.set`, `hub.house.update`, `hub.house.clear`, and taps on the House page (see "The house") |
| `announce` | Speak up with announcements | `hub.announce` (see "Announcements") |
| `camera` | Use the camera | `hub.camera.look`. Off by default (see "The camera") |
| `speak_first` | Start a conversation | `hub.conversation.request`. Three choices: `off` "Never", `ask` "Ask on screen first" (default), `open` "Open the microphone after a short warning" |

A refused command returns an error the agent can read. Nothing an agent can
call touches pairing, tokens, wake phrases, permissions, calendar links or
the other agent's setup.

## Announcements

`hub.announce` says a sentence or two out loud, after a chime, and leaves it on
screen as a card for two hours. In the quiet hours (`settings.night`), during a
conversation and on a tablet without a voice it is only the card. An agent may
speak up three times in ten minutes. The result tells it what happened:
`{announced: bool, on_screen: true, note}`, with `note` saying why when it was
not spoken.

## Agent views

`state.views` holds at most one view per agent: a full page the agent
composed from a fixed set of blocks, drawn by the hub in its own design. An
agent never supplies markup, styles or images. The page `view` shows one
agent's view; Home shows a row per open view to reopen it. A view has a Close
control (`close_view`); it also ends when the agent closes it or at `expires`.

Every block has `id` (unique in the view) and `type`:

| type | fields | drawn as |
|---|---|---|
| `heading` | `text` | a section heading |
| `text` | `text` (up to 600 characters, may contain line breaks) | a paragraph |
| `steps` | `items: [{text, timer_minutes}]` (`timer_minutes` null or a number), `current` (index) | one step at a time, large, with Back and Next, "Step 2 of 6", and a "Start 8 min timer" button when the step has `timer_minutes` |
| `checklist` | `items: [{id, text, checked}]` | tappable rows with a check mark |
| `table` | `columns: [text]`, `rows: [[text]]` | a quiet table, hairline rules |
| `figures` | `items: [{label, value, detail}]` | up to 6 key figures, large numerals |
| `progress` | `label`, `value` (0 to 1), `detail` | a thin bar |
| `buttons` | `items: [{id, label}]` | up to 4 buttons; tapping one tells the agent |
| `countdown` | `label`, `ends` (epoch ms) | a live countdown, "Done" after it passes |

Unknown block types are skipped by the UI. Blocks arrive already validated
and capped (12 blocks, 30 steps, 40 checklist rows, 6 columns by 20 rows).

While a conversation is open and the page is `view`, the conversation shows
as a compact bar (agent, phase, caption, end button) so the view stays
readable: hands-busy cooking is the point.

## Interactive cards and views

`interact` tells the core someone used an agent's card or view:

| target | kind | other fields | effect |
|---|---|---|---|
| `card` | `button` | `id` (feed item), `button` | sets the item's `answered`; the agent is told |
| `card` | `check` | `id`, `item`, `checked` | updates the checklist; the agent is told |
| `view` | `button` | `id` (view), `block`, `button` | the agent is told |
| `view` | `check` | `id`, `block`, `item`, `checked` | updates the checklist; the agent is told |
| `view` | `step` | `id`, `block`, `current` | moves the step; handled on the hub, the agent is not told |
| `view` | `step_timer` | `id`, `block`, `item` (step index) | starts a timer of that step's `timer_minutes`; handled on the hub |

The core applies the change and sends a new `state`; the UI may draw the
change at once but must accept the state as the truth. Each message to an
agent costs it a turn, so the core gathers taps for a few seconds and sends
one note to the agent's hub chat, holds them during a conversation, and for a
checklist row sends only where it ended up.

## Home tiles

`state.tiles` are small standing tiles on Home that an agent keeps current
("Commute 24 min", "Trash goes out tonight"). Up to two per agent. With
`refresh_minutes` set, the hub asks the agent for a fresh value on that
schedule (never during a conversation or the night hours). A tile can be
removed on screen (`clear_tile`). Tiles survive a restart.

## An agent starts the conversation

`hub.conversation.request` puts `state.prompt` on screen with the `"ask"`
chime:

- `mode: "ask"`: "Juniper has a question" with the reason and two buttons, Talk
  and Not now. Nothing listens until someone taps Talk (or says the wake
  phrase). It goes away at `ends` (30 seconds).
- `mode: "open"`: "Juniper is about to speak" with the reason, a countdown to
  `ends` (5 seconds) and a Cancel button. Unless cancelled, the core opens the
  conversation itself at `ends`. `prompt_answer` with `accept: true` starts it
  early.

The prompt must be unmistakable from across the room, in the agent's color:
the microphone is about to be offered or opened. The core refuses the command
during the night hours, during a conversation or pairing, when another prompt
is up, and more than once per ten minutes per agent.

## Settings an agent can change

`hub.settings.set` accepts only: theme, temperature unit, night hours, voice
level, wake sensitivity, conversation timeout, location, adding or removing a
news feed, and whether its own owner's calendar is shown. Every change is
applied at once and announced with a toast in the agent's color carrying an
Undo button (`undo_settings`), which restores the settings as they were
before that change.

## Handoff between the agents

`hub.handoff` leaves a card of kind `handoff` in the other agent's lane (its
`agent` is the receiver, `from` the sender; draw "From Juniper" in the sender's
color) and tells the receiving agent in its hub chat. That is the whole
mechanism: no call transfer.

## Wake sensitivity

`settings.wake_sensitivity`, 1 to 5, a slider in Settings under "Microphone"
labelled "Wake word sensitivity" with the ends marked "Strict" and "Eager"
and a line of help: "Lower it if the hub wakes when nobody called it. Raise it
if you have to repeat yourself." The native wake engine maps the level to how
many times in a row it must hear the phrase. From 3 up the phrase counts
wherever it comes in what the hub hears: with a television on, nothing it hears
ever pauses, so nobody ever opens a sentence with the name. On 1 and 2 at most
no word or one may come before it, and the speech has to be loud enough.

## The house design

The agents style the hub. `state.design` is the one design in force, made by
either agent with `hub.design.set`; `null` means the stock look and layout.

Agents do not send the look or the widget grid described below. They choose a
theme, a Home layout with its slots, and page templates from the frameworks in
`hubcore/frameworks.py`, and the core compiles the choice into this shape.
The UI therefore only ever meets a known set of looks and cell sizes, plus
`theme` and `layout` name strings on the design object that it can ignore.
The core validates everything and hands the UI values it can apply without
judging them. An agent never supplies markup, styles, images or script.

```jsonc
"design": {
  "id": "d1", "by": "a2", "name": "Rainy evening", "note": "It is pouring, so everything went blue.", "ts": 1731600000000,
  "look": {                          // or null: stock look, only the layout is designed
    "base": "dark",                  // "light" | "dark": which stock palette fills in what vars does not set.
                                     // null: the design sets no colors, the hub's own theme logic applies
    "vars": {"--page": "#16202B", "--surface": "#232C36", "--surface-raised": "...", "--well": "...", "--field": "...",
             "--ink": "#E9EEF3", "--ink-2": "...", "--ink-3": "...", "--hairline": "...", "--hairline-2": "...",
             "--accent": "#5CC8FF", "--accent-rgb": "92, 200, 255", "--on-accent": "#000000",
             "--press": "rgba(233, 238, 243, .07)", "--toast-bg": "...", "--toast-ink": "...", "--idle": "...",
             "--font": "Georgia, \"Noto Serif\", \"Droid Serif\", serif", "--w-clock": "300"},
             // Only these names ever appear. The color ones are present only when the design sets colors.
             // Contrast is already guaranteed by the core: ink on page at least 7:1, accent at least 3:1.
    "font": "sans|serif|mono|condensed", "clock_weight": "thin|light|regular|bold",
    "scale": 1.0,                    // 0.9 to 1.15: multiplies the type and layout unit
    "density": "airy|regular|compact",   // spacing tokens times 1.25, 1, 0.8
    "corners": "sharp|soft|round",   // radii 2/4, 8/16 (stock), 14/28
    "motion": "none|calm|lively",    // durations 0, stock, 1.5 times stock
    "backdrop": {"kind": "none|gradient|glow", "colors": ["#0C1219"]}
        // gradient: page color running into colors[0] top to bottom. glow: a soft radial glow of colors[0]
        // from the top left over the page color. Always behind everything; never an image.
  },
  "home": [                          // or null: stock Home. Widgets on a 12 column by 8 row grid, 1-based
    {"id": "w1", "widget": "clock", "col": 1, "row": 1, "w": 7, "h": 3, "options": {"seconds": false}}
  ],
  "pages": [{"id": "p1", "title": "Game day", "layout": [/* widgets, same shape as home */]}]   // up to 3
}
```

### Applying the look

- The look applies to the dashboard only: the rail and the pages. The
  conversation overlay, the ask-to-talk prompt, pairing, the Settings sheet,
  toasts and the night view keep the hub's stock styling, so a design can
  never make the controls that undo it unreadable. Scope the custom
  properties to the element that wraps the rail and pages, not `:root`.
- Set each entry of `look.vars` as a custom property after checking the name
  is one of those listed above and the value is a `#RRGGBB` color, an
  `rgba(r, g, b, a)` color, a list of three integers, a number, or one of the
  four font stacks. Anything else is ignored.
- `base` picks the theme under the vars and overrides `settings.theme` and the
  automatic day/night choice. The dim night view still takes over inside
  `settings.night`, in the hub's own colors.
- When `design` or `design.look` is null, remove everything the look set.

### Widgets

A designed Home or page is a grid of 12 columns by 8 rows filling the page;
each widget occupies `col`..`col+w-1`, `row`..`row+h-1`. In portrait the
widgets stack full width in reading order (by row, then column) and the page
scrolls. Each widget draws the same live data as the stock page it comes
from, fitted to its cell: type sizes follow the cell, content that does not
fit is cut cleanly with "n more", nothing overflows or overlaps.

| widget | options | shows |
|---|---|---|
| `clock` | `seconds` | the time, as large as the cell allows |
| `date` | | weekday and date |
| `weather` | `detail`: `now`, `hours`, `days` | current conditions; plus the next hours or days |
| `today` | | today's remaining events ("next up") |
| `week` | | the week grid |
| `cards` | `agent`: `""`, `a1`, `a2` | agent cards, interactive as on the Cards page |
| `timers` | | running timers with cancel |
| `tiles` | | the agents' Home tiles |
| `headline` | | the lead story, tappable |
| `news` | `category`: `""` or a news category | headlines, tappable |
| `note` | `title`, `text` | the designing agent's own words |
| `block` | `block` | one view block: heading, text, table, figures, progress or countdown |

Unknown widgets are skipped. A running timer must never be invisible: when a
timer is running and the page on screen is a designed one with no `timers`
widget, show the soonest timer as a small chip in a corner of the page.

Pages of the design sit in the pager after Weather and get a rail entry with
their title. Their page name is `custom` with the page's `id` in `ui_state`
and `navigate`. When the design changes and the page on screen no longer
exists, go Home.

A state push must not rebuild a designed page whose design `id` and data are
unchanged.

### Who is in charge

Every design change arrives with a toast in the agent's color, "Sage
redesigned the hub: Rainy evening." plus the agent's note, with an Undo
button (`design_undo`). Home shows a quiet attribution line, "Rainy evening,
by Sage". Settings has a "Design" section at the top:

- the current design's name, who made it and its note, or "Stock look";
- "Use the stock look" (`design_stock`), disabled when already stock;
- "Earlier designs": each entry of `design_history` with its name, maker and
  age, and a "Use" button (`design_restore`).

These act at once; they are not part of the settings draft. The permission
switch "Redesign the hub's look and layout" sits with the other switches.
When people at the hub take an agent's design down three times in a day, the core
pauses that agent's design rights until the next day.

## Music

The hub has two music sources and reports either one in the same
`state.music` shape.

- **The web player** is Apple Music's web page (music.apple.com), kept in a
  web view of its own by the native shell (`WebMusic.kt`). It plays with the
  household's own Apple sign-in. It is the source in use unless a music app
  on the tablet is playing something right now. It reports `package` `"web"`
  with `access` and `installed` both true, and `open` shows the page full
  screen with a "Back to the hub" bar, for signing in and browsing.
- **A music app on the tablet**, Apple Music first (any app with a media
  session works as a remote). The hub shows what is on and starts, pauses and
  skips it through Android's media session. That needs "notification access"
  granted to the hub once (the system's name for the right to control other
  apps' media; the hub reads no notifications). `tools/fire-setup.sh` and
  `./build.sh --install` grant it over adb; the Music page has a button for
  it.

The UI needs to know nothing about which source is in use.

The UI has a Music page, in the rail under Weather, and a slim player bar
docked at the bottom of every page while a track is loaded.

Music page, by `state.music`:

- `access` false: explain in one line that the hub needs permission to control
  music apps, with a button "Allow music control" (`music` action `access`).
- `access` true, `installed` false, no `package`: "Apple Music is not on this
  tablet yet", one line on installing it (see docs/SETUP.md, "Music").
- `access` true and nothing loaded (`title` empty): a search field "Play
  something" (`music` action `search`) and a button "Open Apple Music"
  (action `open`), for signing in or browsing.
- a track loaded: album art (from `music_art`, a quiet placeholder without
  it), title, artist, album, a progress line with elapsed and total time that
  advances on its own while `playing`, previous / play-pause / next, a volume
  slider (action `volume`, sent when the thumb is released), the search field,
  and "Open Apple Music".

The player bar: art thumbnail, title and artist on one line each, play-pause
and next. Tapping the text goes to the Music page. It shows on every page
except Music, shrinking the page above it rather than covering it, and is
hidden in the night view and when nothing is loaded.

### Lists on the Music page (the web player)

When `state.music.browse` is true the source can list things, and the Music
page is a browser as well as a remote. `state.music.status` then says how far
along the player is: `"starting"` (the page is still loading, most of a
minute after the hub restarts), `"signed_out"` (nobody has signed in to
Apple Music here yet) or `"ready"`. Both are `false` and `""` for the
media-session source, and the page is then exactly as described above.

UI commands, all `{cmd: "music", ...}`:

- `action: "find", query`: list what matches. Nothing plays.
- `action: "library"`: list what the account played recently and its playlists.
- `action: "play_item", item`: play a row; `item` is the row's `item` string.

The answer to `find` and `library` is a message from the native shell, not
state (like `music_art`):

```
{type: "music_list", for: "find" | "library", query: "...",
 status: "loading" | "ok" | "none" | "failed" | "starting" | "signed_out",
 sections: [{title: "Songs", items: [
     {item: "songs:1440650711", kind: "song" | "album" | "playlist" | "station" | "artist",
      title: "...", sub: "...", art_id: "t1a2b3c" | ""}]}]}
```

`loading` comes at once and a second message with the outcome follows; a
newer ask replaces an older one, so the UI shows only the latest message.
`starting` and `signed_out` are final for that ask: the UI asks again by
itself when `state.music.status` turns `"ready"`. Sections are at most 6 with
at most 25 rows each; an empty section is never sent. Row pictures arrive
separately as `{type: "music_thumb", id, data}` with `data` a JPEG or PNG
data URL (120 px), in any order and possibly never; the UI keeps them by
`id` and shows a placeholder until then.

With `browse` true the Music page shows, beside what is playing: the search
field (submitting sends `find`, not `search`), and under it the latest list:
the library when the field is empty, the search results otherwise, each row
a button that sends `play_item`. The states it must explain in one line each:
starting, signed out (with a "Sign in to Apple Music" button, action `open`),
loading, nothing found, failed (with "Try again"). `open` remains as
"Browse Apple Music" for everything the lists do not cover. The native shell
closes Apple's page by itself once a sign-in completes.

A `find` lists the best matches first, then artists, songs, albums and
playlists. An artist row does not play: its `play_item` is answered with a
new `music_list` (`for: "find"`, the same `query`) holding that artist's top
songs and albums.

`search` still exists and plays the best match without listing anything; the
agents' `hub.music.play` uses it.

Music pauses by itself when a conversation starts and resumes when it ends;
the core does that. The page name for `ui_state` and `navigate` is `music`.

## The house (smart home through Muse Home Link)

The hub does not talk to smart home devices or to the Home Link. A Muse agent
does, through its own Home Link; the hub is where people at home see the house
and taps it. An agent tells the hub what there is, the hub shows it, a tap is
passed to the agent, the agent acts and reports the new state. Voice needs
nothing from the hub: "Hey Juniper, turn off the porch light" already works if
Juniper has a Home Link.

Per-agent permission `house` (default on).

### What an agent sends

`hub.house.set` replaces everything that agent has listed:

```
{devices: [{id, name, room?, kind, state, value?, level?, can?}],   // at most 40
 scenes:  [{id, name}]}                                              // at most 8
```

- `id`: the agent's own handle, 1 to 64 characters of `[A-Za-z0-9._:-]`, unique per agent.
- `name`: at most 40 characters. `room`: at most 30, default "".
- `kind`: `light switch plug fan lock thermostat blind speaker tv vacuum sensor camera other`.
- `state`: `on off locked unlocked open closed idle running unknown unavailable`.
- `value`: optional short text shown beside the state, at most 20 characters ("68°", "Playing").
- `level`: optional integer 0 to 100 (brightness, position, volume).
- `can`: what a tap may ask for, a subset of
  `toggle on off level up down open close lock unlock start stop`. Default by
  kind: light, switch, plug, fan, speaker, tv: `["toggle"]`; lock:
  `["lock", "unlock"]`; blind: `["open", "close"]`; thermostat: `["up", "down"]`;
  vacuum: `["start", "stop"]`; sensor, camera, other: `[]`.

`hub.house.update {id, state?, value?, level?}` changes one device and clears
its pending mark. `hub.house.clear` removes everything that agent listed.
Anything malformed is refused with a message for the agent; nothing is
half-applied.

### State

```
state.house = {
  devices: [{agent, id, name, room, kind, state, value, level|null, can: [...],
             updated_ms, pending: null | {action, level|null, since_ms}, failed: bool}],
  scenes:  [{agent, id, name, pending: null | {since_ms}, failed: bool}],
  agents:  ["a1", ...]        // agents that have listed anything, in settings order
}
```

Devices are ordered by room, then name; the same device listed by both agents
(same room and name, compared without case) is shown once, from the agent that
updated it last. `failed` is true for 20 seconds after a tap went 45 seconds
without `hub.house.update` from the agent; the UI shows "No answer" on that
device and the state as it was.

### Taps

UI commands:

- `{cmd: "house", agent, id, action}`, plus `level` (0 to 100) when `action` is
  `"level"`. `action` must be in the device's `can`. The core marks the device
  `pending` and tells the agent at once (not batched with other notes) in the
  hub chat: which device, which action, and to call `hub.house.update` when it
  is done. A second tap on a pending device is ignored.
- `{cmd: "house", agent, scene}` runs a scene the same way. A scene's pending
  mark clears on any `hub.house.update` or `hub.house.set` from that agent, or
  after 45 seconds (then `failed`).
- `{cmd: "house_seen"}`: the House page was opened. If anything listed is older
  than 10 minutes the core asks the owning agent, at most once per 10 minutes
  per agent and never at night or during a conversation, to send
  `hub.house.set` again if things changed.

The UI asks for confirmation on screen before sending `unlock`, and `open` on a
device whose kind is `lock` or whose name contains "garage" (compared without
case). Every tap costs the agent a turn, like any other hub note.

Taps are not sent while a conversation is running or while that agent is not
connected: the command is refused with a toast ("Juniper is not connected") and
nothing is marked pending.

### The House page

`state.house.setup` lists the agents that have the `house` permission and have
listed nothing. `{cmd: "house_setup", agent}` asks that agent in the hub chat
to find what its Home Link reaches and call `hub.house.set` (at most once a
minute per agent; refused with a toast when it is not connected or a
conversation is running).

In the rail and pager after Music, shown while `state.house.devices`,
`state.house.scenes` or `state.house.setup` has anything. With nothing listed
the page explains itself in one line and offers one button per agent in
`setup`, "Ask Juniper to set it up"; with something listed the same buttons sit
under the devices for the agents that have not listed anything. Page name for `ui_state` and `navigate`:
`house`. Scenes are a row of large buttons on top; devices are grouped by
room (devices without a room under "Other"), each a tile with its name, state
in words ("On", "Locked", "Unavailable"), `value`, and controls from `can`:
`toggle` is the whole tile; `level` a slider sent on release; the rest are
buttons. A pending device shows a quiet working mark and takes no taps, and is drawn
as the state its action leads to (a tapped light that was off shows On, a
level shows the level asked for), since the agent takes seconds; when the
core clears `pending` it shows whatever the core then says.
`unavailable` devices are dimmed and take no taps.

## The camera

An agent with the per-agent permission `camera` (default OFF; a person turns it
on in Settings) may take one still photo with the tablet's camera whenever it
decides to. There is no video and nothing is stored on the tablet.

`hub.camera.look {camera?: "front" | "back", why?}`: the hub takes a photo
(default front, JPEG, at most 1280 px on the long side) and posts it to that
agent in the hub chat as an image, with one line saying which camera and when.
The photo is shrunk until it is about 40 KiB (1280 px / quality 80 first,
then smaller and lower quality down to 320 px / quality 50), because the link
to Muse carries a request body inline only up to 64 KiB and a bigger photo
goes through the chunked upload, which Muse has refused. A refusal is logged
with the HTTP status and the photo's size, so the next failure says what
Muse objected to.
`why` (at most 80 characters) is shown on screen. Refused when the permission
is off, when the tablet has no camera or the app is not allowed to use it, and
when the agent asks more often than once every 8 seconds or 30 times an hour.
The reply is `{sent: true}` once Muse has accepted the picture.

The tablet has no camera light, so the screen is the light:

```
state.camera = null | {agent, why, since_ms}
```

set from the moment the shot is asked for until 4 seconds after it was taken.
While it is set, the UI shows, above everything including the night view and a
conversation, a pill "Juniper is looking through the camera" with the `why` line
under it when there is one, in the agent's color. It cannot be dismissed. Each
look also adds a line to the feed (kind `camera`, from that agent, text "Juniper
looked through the camera" plus the why), which stays for 24 hours so
everyone in the room can see when it happened.

Native: `cameraShot(facing) -> bytes` (blocking, called off the event loop;
empty when it failed) and `cameraProblem() -> str` saying why the last shot
failed (`"none"`, `"no_camera"`, `"no_permission"`, `"busy"`, `"failed"`).

## Live updates

The hub follows a git repository. A commit pushed to the followed branch
reaches every hub within about a minute, with no computer and no install. Two
parts of the project are live:

- `app/src/main/assets/ui/` (the screens), and
- `app/src/main/python/hubcore/` (the hub's logic).

Everything else (Kotlin, the vendored `musegadget`, and `hubboot` below) is
the kernel: it changes only with `./build.sh --install`. Live Python runs in
the hub's own process and can do anything the hub can; who may push to the
repository is the only gate. What the hub adds is that a bad commit cannot
leave a tablet dead.

### hubboot (kernel, Python, `app/src/main/python/hubboot/`)

The app starts `hubboot`, not `hubcore`. Never imports `hubcore` at module
import time, and must keep working whatever `hubcore` does.

Called by Kotlin:

- `start(files_dir, import_dir, timezone, native) -> str`: pick the code to
  run, put it first on `sys.path`, import `hubcore.api` and call its `start`
  with the same arguments; if that raises or returns a problem while a live
  bundle is in use, mark the bundle bad, purge `hubcore*` from `sys.modules`,
  and start the factory code instead. Returns `""` or the problem text of the
  factory code. Then starts the updater thread.
- `ui_root() -> str`: absolute directory of the live `ui`, or `""` for the
  screens inside the app.
- `ui_ready()`: the page loaded. Part of the health check.
- `stop()`.

Called by `hubcore` (which must work when `hubboot` is absent, as in tests):

- `status() -> dict` (the `state.live` shape below).
- `request(action)` with `check`, `previous`, `factory`, `enable`, `disable`.
- `KERNEL` (int, 2 now). 2 came with 0.16: the current Muse SDK, a microphone
  that stays open (`micMode("question")`, `nameMs`), `canSay`, and `api.health`.

Calls `native.liveReloadUi(root)` (screens changed, logic did not: the page
reloads from `root`, `""` meaning the built-in screens) and
`native.liveRestart()` (logic changed: the app restarts itself). Before a
restart it asks `hubcore.api.busy()` if that exists and waits, up to 30
minutes, while it returns true.

### On the tablet

```
files/live/repo_token        fine-grained token, read-only on the repository (0600)
files/live/config.json       {"repo": "owner/name", "branch": "main"}
files/live/state.json        {current, previous, trying, boots, bad: [...], enabled, etag,
                              checked_ms, apk, info: {sha: {message, author, at_ms}}, last_bad}
files/live/bundles/<sha>/    hubcore/  ui/  meta.json {hubcore_hash, ui_hash}
```

Only the current and previous bundles are kept. A missing token or config
means live updates are simply off (`problem: "no_token"`).

### Checking and fetching

Every 60 seconds (first check 20 seconds after start), unless disabled:
`GET https://api.github.com/repos/{repo}/commits/{branch}` with the token and
`If-None-Match`. A new head that is not in `bad` is fetched as
`/repos/{repo}/zipball/{sha}` and only the two live directories are taken
from it. A bundle is refused (`bad_bundle`, the sha goes to `bad`) when:

- a path is absolute, contains `..`, is a link, or has an extension outside
  `.py` for `hubcore` and `.html .css .js .json .svg .png .jpg .jpeg .webp
  .woff2 .txt` for `ui`;
- it has more than 400 files, more than 8 MiB in all, or a file over 3 MiB;
- `ui/index.html`, `hubcore/__init__.py` or `hubcore/api.py` is missing;
- any `.py` does not compile;
- `hubcore/__init__.py` says `NEEDS_KERNEL = n` with `n` above `KERNEL`
  (`why` then says the hub needs a new install).

Each tree gets a hash (sha256 over sorted relative paths and bytes). If both
equal the running code's hashes the commit is recorded and nothing happens.
If only `ui` differs: `liveReloadUi`. Otherwise: restart.

The factory code's hashes are written at build time to `hubboot/_built.py`
(`HUBCORE_HASH`, `UI_HASH`, `APK`); when the installed `APK` stamp differs
from `state.apk`, the hub drops to factory code and forgets `bad`: an install
always wins over what was live before it.

### A bad commit

- Does not start: `start` falls back as above, in the same launch.
- Kills the app: `boots` counts launches of a `trying` bundle; the third
  launch marks it bad and runs the previous bundle (or factory).
- Starts but does not work: 60 seconds after a restart, or 30 after a screen
  reload, it is still not well. It is marked bad and the hub goes back.
- Well: `ui_ready()` arrived, and `hubcore.api.health()` has nothing to
  complain about. After 30 seconds of that, `trying` becomes `current`.

`health()` returns `{beat, drawn, failing}`:

- `beat`: seconds since the hub's once-a-second loop last came round. That loop
  runs the timers, so a hub whose loop has died looks fine and does nothing.
  Over 10 seconds means it is not running.
- `drawn`: seconds since the screen sent `drawn`, `null` when it never has. It
  has to be more recent than the start (or the reload), or the screen is blank:
  a page can load and draw nothing.
- `failing`: names of the steps of that loop that are throwing errors now.

A bundle without `health()` (from before kernel 2) is judged by `ui_ready()`
alone. The same report is read for the rest of the hub's life: when the loop has
not come round for two minutes, hubboot restarts the app.

`last_bad` keeps `{sha, message, author, why}`; `why` is one or two lines (the
exception type, message and `file:line` inside the bundle, or what was not well),
never file contents. `hubcore` tells both agents in the hub chat when a commit
was undone, with `why`, and toasts it on screen. A commit refused only because
it needs a newer kernel is not a mistake: the agents are not told, and the toast
asks for a new install.

### State, commands and the agents

```
state.live = null | {
  enabled: bool, repo, branch,
  state: "factory" | "live" | "trying",
  sha, message, author, at_ms,          // of the code running now; "" and 0 for factory
  previous: bool,                       // there is an earlier bundle to go back to
  checked_ms, problem: "" | "no_token" | "offline" | "refused" | "bad_bundle",
  last_bad: null | {sha, message, author, why}
}
```

`null` when `hubboot` is absent. UI command `{cmd: "live", action}` with the
`request` actions. `previous` runs the earlier bundle and marks the current
sha bad so it is not fetched again; `factory` does the same with the built-in
code; a newer commit is followed as usual afterwards. Settings has a "Live
updates" section: what is running (short sha, first line of the message,
author, when), the last check and any problem in words, the last undone
commit and why, and the buttons Check now, Previous version, Factory version
and a Follow the repository switch.

When a new bundle turns healthy the hub toasts "Hub updated: <message> (by
<author>)" and adds a feed line (kind `update`, 24 hours).

Agent command `hub.update.now`: check the repository now. Replies
`{checking: true, running: "<short sha or factory>"}`. `hub.status` carries
`code: {running, state, last_bad}`.
