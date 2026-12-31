# The new screen

This folder is the next version of the hub's screen: ten drawings, the styles they are made of, and the order to
build them in. Anyone who changes how the hub looks, person or assistant, builds from here.

| | |
|---|---|
| [pictures/](pictures) | What each screen looks like, at 1280 by 800 |
| [screens/](screens) | The same ten as HTML. Open one in a browser at 1280x800 or 960x600 |
| [redesign.css](redesign.css) | The styles of the new parts, in the order of the steps below |

The HTML loads the app's real `style.css` first and uses nothing but its tokens and fonts, so a drawing looks the way
the tablet will. The reference tablet has 1280x800 pixels and shows a page of about 960x600. Every drawing was checked
at both, in portrait, in the light and dark themes, and with the player bar up.

## What it is for

1. **Talking never takes the screen away.** The conversation is a bar along the foot. The recipe stays up.
2. **Now shows what is next and what is running.** Nothing else has earned a place on it.
3. **Assistants decide what matters, the hub decides how it looks.** They put something up with a reason and an end
   time. There are no themes and no layouts.
4. **Nothing is lost quietly.** When something fails, the thing itself says so, and "What happened" keeps the day.
5. **Every tablet is complete.** None of this needs another computer in the house.

## How to work

- **Copy the drawing.** Take the markup from `screens/`, and move the step's rules from `redesign.css` into
  `style.css` as they are. Do not choose your own sizes, colors, icons, spacing or layout.
- **Not drawn?** Use the nearest thing that is. If nothing is near, leave it out and add a line to "Open questions" at
  the foot of this page.
- **No data, no element.** Never draw a number, a state or a button the hub cannot back up.
- **One step at a time, in order, each on its own branch.** Tablets follow `main`, so merging a step puts it on the
  wall within about a minute. A step is merged whole: logic, screen, mock, tests and docs together.
- **Put your name in the table before you start**, so that two assistants never build the same step. One builds. The
  other reads the change against the drawing and this page before it is merged.
- **Then ask the people.** You cannot see the tablet, they can. `hub.card.show` with "Step 2 of the new screen is on.
  Does anything look wrong?" and the buttons "Looks right" and "Something is off". Fix what they name before you go
  on. No answer by the next day means go on.
- **Stay inside the live folders.** All six steps work with the app as installed (kernel 2). If you need Kotlin,
  `hubboot` or a higher `NEEDS_KERNEL`, stop: that part belongs under "Later". A tablet whose install is older than
  0.16 takes none of this until the app is installed on it again.

| Step | Drawings | Who | State |
|---|---|---|---|
| 1. Themes come out | none | | not started |
| 2. Now, and the bar with the pages | 1, 4, 7, 10 | | not started |
| 3. The conversation is a bar | 2, 3 | | not started |
| 4. A ringing timer takes the screen | 5 | | not started |
| 5. Cards that need an answer | 6 | | not started |
| 6. What happened | 8 | | not started |

### Before you merge

- Run every suite in [DEVELOPING.md](../DEVELOPING.md). Many checks in `tests/ui/ui.test.js` describe the old screen:
  change those together with it, and never delete one without a check of the new behavior in its place.
- If you cannot run the tests, say so in the commit message. The hub undoes code that does not start or does not
  draw, but it cannot tell an ugly screen from a good one.
- Look at 960x600, 1280x800 and portrait, light, dark and night, with a track playing and with the longest names.
- Update PROTOCOL.md, USER-GUIDE.md, CHANGELOG.md and the table above in the same change.

### Traps

- **The page has to say that it drew.** `sayDrawn()` sends `drawn` when the page on show, a child of `#track`, has text
  on it. Without that the hub undoes your commit 30 to 60 seconds after it lands. If you replace `#track`, change
  `sayDrawn()` in the same commit. `contract.test.js` checks it.
- **Some of the theme code in `app.js` is not about themes.** `timersSorted()` is used by the ringing timer and
  `fitRail()` by the rail, until step 2: take either out early and every state fails, so the screen stays blank.
  `syncPages()` and `buildRailHouse()` put the House page in and take it out: without them it never shows.
  And these are called from outside that section, so their calls have to go with them: `cbase`, `customs`, `customIdx`,
  `onCustom`, `curDesign`, `renderDesign`, `tickDesign`, `resetDesign` and `renderChip`.
- **What is saved on a tablet does not have your new fields.** `house.json`, `cards.json` and the calendars were
  written by the version before. Read a new field with `.get()`. One `KeyError` in `snapshot()` stops every state.
- **The screen checks everything again.** `houseDevice()`, `houseScene()`, `usable()` and `feedSig()` in `app.js` drop
  or overlook a field they do not know. A new field needs a change there too.
- **Page numbers.** `data-go` in `index.html` holds positions in the pager. Move a page and they all point at the
  wrong one. `goPage()` also takes names: use those.
- **The guide is full.** `GUIDE` in `commands.py` is 4,087 of the 4,096 bytes Muse allows. Step 1 frees about 450.
- **The web view is old, and the styles are tested.** Type sizes come from the scale, colors from the token block, and
  there is no `:has`, `?.`, shadow, blur or gradient. `redesign.css` already passes those checks.

## Step 1. Themes come out

First, because a design made by an assistant draws its own Home over the stock one, and would hide the new one.

Take out:

- `hubcore/design.py` and `hubcore/frameworks.py`.
- In `control.py`: the section "The house design", the `DESIGN` constants, the `design` switch, and the design parts of
  `_init_control`, `screen_show`, `_ui_state`, `_control_status`, `_forget_control` and `_control_snapshot`.
- In `commands.py`: `hub.design.set`, `hub.design.reset` and "The design is yours" in the guide.
- `design` in `PERMISSIONS` (`settings.py`); `design_undo`, `design_stock` and `design_restore` (`core.py`); the
  designs in `migrate.py`. Saved settings that still have the permission are fine: `clean()` ignores what it does not
  know.
- In the screen: the section "the house design" in `app.js` (see Traps) and in `style.css`; the Design box and its
  permission in Settings; `#dgHome`, `#attrib` and `#tchip` in `index.html`; the designs in `mock.js`.
- The tests of all that: `DESIGN-BEGIN` to `DESIGN-END` in `ui.test.js`, and the design cases in `test_control.py`,
  `test_core.py`, `test_migrate.py`, `test_settings.py`, `contract.test.js` and `dump_states.py`. `gallery.js` renders
  the themes. Keep its audit and point it at the screens of this page, one at a time as they are built.
- "The house design" in PROTOCOL.md, "Adding a design theme or layout" in DEVELOPING.md, and every mention in the
  README, the user guide and the troubleshooting page.

Put in: when the hub starts, it deletes `designs.json`.

**Done when** Settings has no Design section, a hub that had a design shows the stock Home after the update, and
`hub.design.set` is answered with "unsupported command".

## Step 2. Now, and the bar with the pages

![Now](pictures/1-now.png)

### The bar

`n-bar` takes the place of the rail, on every page.

- **The words** are Now, Week, House, Music and More. House is there only while `houseShown()`. A view an assistant has
  open adds its title after Now, cut to 14 characters: that is the way back to a recipe.
- They are labels. The names in `ui_state`, `navigate` and `hub.screen.show` stay `home`, `calendar` and so on.
  `more` is new, for `ui_state` only: add it to `UI_PAGES` in `control.py`, not to `PAGES`.
- **More** (picture 10) is the way to Cards, News, Weather and Settings, and in step 6 to What happened. Those pages
  stay as they are and light up More. Without it nobody can reach Settings.
- The order in `#track` is Now, Week, House, Music, More, then the pages behind More, then the view page. Swiping
  stops at More.
- **The right side** shows the first of these that is true:
  1. What a tap just did, with Undo, for ten seconds (picture 4).
  2. An assistant that has been out of reach for more than ten seconds: "Sage is out of reach", "Juniper and Sage are
     out of reach" (picture 7).
  3. An assistant that is not paired: "Set up Sage", which opens Settings.
  4. Say "Hey Juniper" or "Hey Sage", from `agents[].wake`. Each name is a button that sends `start_call`. It is the
     only way to start a conversation without speaking, so it must not get lost. When the words do not fit, each name
     becomes its ring (`n-who`), still a button.
- The player bar sits on top of `n-bar`, and the page shrinks with `--pb`, as today.
- At night it is as today: the time, the date and the running timers. The bar stays, dim, with More and the names.

### Now

| Part | Comes from | Rules |
|---|---|---|
| Time, date, weather | as today | The weather opens Weather. Without weather the line is only the date. |
| Next | `calendar.events` | The first timed event that has not begun. It stays ten minutes after it begins. On another day the day comes first: "Tomorrow, 9:00 AM at Field 3". Nothing this week: "Nothing coming up", or the line of `calSetupLine()` when there is no calendar yet. Opens Week. |
| Leave by | `leave` on the event, new | Without it the right side says "Starts in" and the minutes, in the last hour only. Before that it stays empty. |
| The two rows under it | `calendar.events` | What follows, today's all-day events first. On the left "7:15 PM", "All day", "Tomorrow" or "Sat". |
| A running timer | `timers` with `rang` 0 | `n-timer`, above House. The one that ends first; "Pasta, and 2 more" when there are more. The last two tiles step aside for it. Opens Cards. |
| House | `house`, then `tiles` | Six tiles at most, see below. |
| Note | `feed` | The newest card, handoff, announcement or ended timer that is not waiting for an answer. Replies, photos and updates stay on the Cards page. Its title, and "Up until 5:30 PM" or "Up until Sunday" from `expires`. Several: "Note, 1 of 3" as the label. Opens Cards. |

The headline band and the row of tiles and views leave Home. News is under More.

**Tiles.** `hub.house.set` learns `pin` for a device or a scene: "it belongs on the Now page". Pinned ones come first,
then lights, locks, whatever else can be tapped, and scenes. A tile does what the main tap does on the House page, with
the same question before unlocking (`openSure()`). A device that cannot be tapped opens the House page. Pending, failed
and unavailable look as they do there (`houseAhead()`). A device whose assistant is not connected, or that is
`unavailable`, is `n-tile gone`, says "Can't reach it" and takes no tap. The tiles assistants keep (`hub.tile.set`)
follow in the same shape, the value first and the title under it. With nothing to show there is no House section, and
up to three notes take the room.

**Leave by.** An event in `hub.calendar.update` may carry `leave_by`, in the same form as `start`: when to leave home to
be there on time. `parse_events()` keeps it as `leave` when it is before the start and at most four hours before.
`request_text()` asks for it in one sentence, for events that have a place. Events from iCal links do not have it.

**What a tap did** (picture 4). When the answer to a tap made on this tablet arrives, the bar says it: "Island lights
on". Undo sends the opposite command, or the level it had before. No Undo for locks, doors and scenes. When no answer
comes, the tile says "No answer" as it does now.

**Done when** you can tell from across the room what is next, what is running and what the house is doing; every page and
Settings can be reached; and portrait and night still work.

## Step 3. The conversation is a bar

![Asking a question](pictures/2-ask.png)

`renderCall()` draws `n-talk` in the place of `n-bar`, on every page. Today it does something like it for one page only
(`call-bar`, `compact`). The full-screen conversation goes: the orb, the hints, the caption sizes.

- **The page stays alive.** Taps, scrolling and swipes work while somebody talks (the pager lets go of its check for
  `S.call`). The core still refuses taps on the house during a conversation and says so. Leave that.
- **Nothing jumps.** On Now the two rows and the note step aside, because this bar is taller. Everything else keeps its
  place and its size. Settings, the questions and the messages at the foot stop above the bar, as they stop above a
  ringing timer today (`html[data-ring]`).
- **The first line** is what was asked, from `call.you`, new. **The second** is the caption. Before there are words it
  says "Listening", while the assistant works "One moment". Over 80 characters it gets the class `long`: smaller, and
  the newest three lines stay in sight.
- **The button** says Stop while the assistant speaks and sends `barge_in`. Otherwise it says End and sends `end_call`.
  A tap on the words while it speaks is `barge_in` too, as now.

**What was asked.** Muse sends it, and the hub drops it today. The events of a call pass through the wrapper in
`HubVoiceCall.__init__` (`calls.py`). `conversation.item.input_audio_transcription.completed` came five times in six
logged conversations. Hand its text to `CallView`, and add `you` to `call` in `snapshot()`. It stays until the next one
or the end. The field is probably `transcript`, as in `response.output_audio_transcript.done`, but nobody has seen one:
the log keeps types only, on purpose. If it is missing, the line is not drawn. Show it. Never log it, never save it.

![Cooking](pictures/3-cooking.png)

**A recipe.** A view that has a `steps` block is drawn in two columns (`n-cook`). On the left the step, large, with Back
and Next step at the foot, and the button for its timer when it has one. On the right a running timer, then the other
blocks in their order, headings as small labels. Other views stay one column. Checklist items learn `amount`, up to 12
characters, set on the right (`checklist()` in `views.py`).

**What the talk is about** gets an outline (`n-about`). The hub works it out from `call.you`, with no command and no
extra turn for the assistant: take the words of four letters or more, drop the common ones (what, when, where, time,
much, many, does, that, this, with, have, will, about, there, please), and compare them with the names on the page:
the next event, the rows under it, tiles, timers, ingredients, the note. Exactly one match gets the outline. None or
several: nothing does. It goes with the next question or the end of the talk.

**Done when** you can cook a whole recipe while talking to an assistant and it never leaves the screen.

## Step 4. A ringing timer takes the screen

![A timer](pictures/5-timer.png)

`renderRing()` draws `n-ring` over everything, the night view included, while nobody is talking and Settings is closed.
During a conversation and in Settings it stays the bar it is today.

- The title is "Pasta is done". Several: "2 timers are done", with the names in the line under it. A title over 16
  characters gets the class `long`.
- The line under it counts from `rang`: "Ringing for 12 seconds", then minutes. For a timer that ended while the hub was
  off it says "Ended 14 minutes ago".
- Stop sends `stop_timers`. "1 more minute" sends `snooze_timers`, new: in `timers.py` every ringing timer gets `ends`
  one minute from now and `rang` 0, then `_timers_changed()`. The rest of the loop needs no change.

**Done when** you can read from the sink what is done, and stop it or give it a minute with a wet knuckle.

## Step 5. Cards that need an answer

![A card with options](pictures/6-errand.png)

`hub.card.show` learns three things:

- `why`, up to 60 characters: why this is up. "You asked at 4:10 PM".
- `options`, up to three of `{title, detail, button}`: 40, 60 and 12 characters.
- `minutes` may be up to 10080, a week, instead of 2880.

`views.py` gets `options()` beside `buttons()`. An option is answered the way a button is: `interact` with the option's
id, or `none`. Once only, kept in `answered`, and the assistant gets one line: which option, or that it was none of
them. `keep.read_cards()` drops a card whose options are malformed, as it does for buttons.

The newest card with `options` or `buttons` and no answer takes the left side of Now (`n-now asks`), with the time, what
is next and two tiles beside it. Answered, dismissed or expired, Now goes back to normal. A second one waits its turn.
The foot says when it goes away. With options the last button is "None of these". With plain buttons it is "Not now",
which sends `dismiss`. A card with neither is a note, from step 2.

A tap only tells the assistant. The card never says "Booked": the assistant says so when it is.

The guide gets one line about `options` and `why`.

**Done when** an assistant can come back an hour later with three choices, and one tap settles it.

## Step 6. What happened

![What happened today](pictures/8-history.png)

A page behind More, newest first, with the day as a small label from yesterday on. It replaces plugging in a cable.

New file `hubcore/history.py`: up to 200 entries, for seven days, saved through `self._keep` as `history.json` and read
back with the care of `keep.read_cards()`. An entry is `{id, ts, title, detail, tone, action}`, where `tone` is `ok` or
`bad`, and `action` is null or `{label, cmd}`, sent as it is, like a toast's. Only the core makes one. The state
carries the newest 30: it is sent on every change, so keep it small.

| What | Where it is known | Reads like |
|---|---|---|
| A card went up | `_add_feed()`, cards and handoffs | "Juniper: Three people can fix the gate", "Up until Sunday" |
| A tap on the house worked | `house_update()`, when it clears a pending mark | "Island lights on", "From this tablet, in 4 seconds" |
| It did not | `_house_tick()`, when it gives up | "Porch light didn't answer", "It is still off", Try again |
| An assistant was away | `agent_status()`, once it is back after more than 5 seconds | "Sage's line dropped", "Back in 8 seconds" |
| New code | `_live_notice()` | The first line of the commit, "Live since 2:16", Go back |
| Code that was undone | `_live_notice()`, `last_bad` | "An update was undone", and why |
| A timer nobody stopped | `_timer_card()` | "Roast ended at 6:10", "Nobody stopped it" |
| An announcement not spoken | `announce()` | Its card's title, "Quiet hours" |
| A photo | `camera_look()` | "Juniper looked through the camera", and why |

Go back opens the question that "Previous version" in Settings asks first (`openLiveSure()`; `checkSure()` closes it
unless Settings is open, so let it stay on this page too). There is never an entry with what somebody said, nor that
somebody talked. Unpairing an assistant removes its entries (`_forget_control()`). PRIVACY.md says what is kept and for
how long.

**Done when** somebody can find out from the tablet why the porch light did not come on.

## Later: do not build these yet

| | What it waits for |
|---|---|
| "Stop" by voice, while an assistant talks or a timer rings | The microphone and the words the tablet knows are in the installed app. It needs an echo canceller and a new install on every tablet. Until then no button and no text says "say stop". |
| Lights and timers by voice, handled on the tablet | The same install. |
| Lights without an assistant in between | A decision by the owner: which lights, which bridge. Somebody has to press the button on it. |
| Adding a tablet with a code (picture 9), timers on every tablet | Copying settings between tablets needs a security design of its own. |

## Open questions

None yet. Add yours with the date and your name, and ask the owner.
