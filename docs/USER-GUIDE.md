# Using Muse Hub

This guide is for everyone in the room, not only the person who set the hub up.
For installing it, see [SETUP.md](SETUP.md). For what it stores and sends, see
[PRIVACY.md](PRIVACY.md).

Throughout, "the assistant" means a Muse assistant paired with the hub. Yours have
the names you gave them. Examples below use the name Juniper.

## Talking to an assistant

**Say its wake phrase and go on talking.** For example, "Hey Juniper, what's on the
calendar tonight?", in one breath. The phrase is shown at the bottom left of the
Home page ("Say "Hey Juniper" or "Hey Sage""). A full-screen conversation opens in
that assistant's color. Nothing you say after the name is lost while it opens. If
you stop after the name, the hub chimes: go ahead.

**Or tap its avatar.** The assistants sit at the top of the left rail, each with
a letter, a ring in its color and a status dot. Tap an online one to start a
conversation without saying anything.

During a conversation the screen shows the assistant's name, what it is doing
(Listening, Thinking or Speaking), and the words it is saying.

- There is no need to wait for anything. It listens from the first moment.
- The hub does not hear you while the assistant is speaking. To interrupt, tap the
  screen. It says "Tap anywhere here to interrupt".
- Tap **End** to finish. A conversation also ends by itself after some seconds of
  silence (**Call idle seconds** in Settings, 20 by default).
- Music pauses while you talk and resumes afterwards.

Whoever is in the room can talk to an assistant. The assistant does not know who
is speaking. It may be someone other than its owner. Assistants are asked not to
read out private things unless it is clearly their owner asking, but you should
not rely on that for anything sensitive.

An assistant can also ask to talk to you. See [When an assistant starts the
conversation](#when-an-assistant-starts-the-conversation).

If a banner at the top says "Microphone is not available. Voice is off." or "Wake
word is not ready yet. Tap an assistant to talk.", the wake phrase is not working
yet. Tapping an assistant still works when the microphone does.

## The pages

Pages are listed in the left rail below the assistants. Swipe left or right to move
between them, or tap the rail. After 90 seconds without a touch the hub goes back
to Home (it does not while you are in Settings, in a conversation, or reading a
view).

### Home

The clock and the date, the current weather (tap it for the Weather page), any
running timers, today's events (tap for the Calendar), the newest card with a
count of the others (tap for Cards) and the lead headline (tap to read it, or tap
**All news**). Small tiles and views the assistants have left for you appear here
too. An assistant can also redesign this page (see [Designs](#designs)).

A tile (for example "Commute, 24 min") is something an assistant keeps up to date.
Tap its mark once and again to remove it.

### Calendar

**Week** shows the days as columns with the hours down the side, an all-day row
and a line for now. **Agenda** is a list. In portrait, where fewer days fit, arrows move through the days.
A legend names each calendar and its color. Events come from the assistants (what
their owners connected in the Muse app) and from any private calendar links.

If it is empty it says where calendars come from: "Your calendar appears here once
it is connected to ... in the Muse app." See "Calendars" in
[SETUP.md](SETUP.md).

### Cards

What the assistants have left for you, newest first, with running timers at the
top. Each card shows who left it and how long ago. Tap the X on a card to dismiss
it. Cards go away by themselves after a few hours (four by default, at most 48,
as the assistant chooses). The page keeps the newest 30.

A card can have **buttons** (up to three) and a **checklist** (up to twelve
items).

- Tap a button to answer. You can answer once. The chosen button shows a check
  mark. The assistant is told which you tapped.
- Tap a checklist row to tick or untick it. The assistant is told.

Taps are gathered for a few seconds and sent as one note, and held during a
conversation, so a burst of ticking does not flood the assistant.

Other kinds of line also appear here: an **Announcement** (spoken aloud and kept as a
card), a **Handoff** (a card one assistant left for the other, marked "From
<name>"), a **Camera** line each time a photo was taken (it stays for 24 hours) and
an **Update** line when a live update arrived.

### News

Headlines from the feeds in Settings, newest first, with chips to filter by
category (All, General, Tech, Business, Entertainment). Tap a headline to read the
article in a full-screen reader. Close it with its **Close** bar. It also closes
by itself after a while, or when a conversation starts. The article is the
publisher's real page, so ads, cookie banners and paywalls come with it.

### Weather

The current temperature and conditions, the high and low, sunrise and sunset, the
next eight hours and the next five days. It needs a location in Settings. Data
comes from Open-Meteo.

### Music

See [Playing music](#playing-music) below.

### House

Shown only when something is listed, or when an assistant could be asked to list
it. See [Controlling the house](#controlling-the-house) below.

### Views and custom pages

Views from an assistant open from Home or from the rail. Pages an assistant added
as part of a design sit after Weather.

## Timers

Ask an assistant: "Set a pasta timer for ten minutes". The timer appears on Home
(up to two rows, one when space is short) and at the top of the Cards page, with a
countdown in the assistant's color. Tap its X to cancel it.

When it ends the hub **rings until somebody stops it**: a chime every few seconds, its
name out loud now and then, and a bar along the bottom of the screen with a big
**Stop** button. The bar is there on every page, in the night view and during a
conversation. You can also say "Hey Juniper, stop the timer". That stops what is
ringing and leaves the other timers alone. After 15 minutes the hub gives up and
leaves a card that says when the timer ended.

Timers survive a restart, an update and a power cut. One that ended while the tablet
was off rings as soon as it is back and says how late it is. If that is more than an
hour, you get a card instead.

Without a text-to-speech engine on the tablet, a timer rings but does not say its name.

## Views

An assistant can build a full page for the moment, such as a recipe: headings, text,
**steps**, a **checklist**, a **table**, key **figures**, a **progress** bar, a
**countdown** and **buttons**. Only one view per assistant is open at a time.

- Steps show one step at a time with **Back** and **Next** ("Step 2 of 6"). A step
  with a time has a **Start 8 min timer** button.
- Checklists and buttons work as they do on cards.
- Tap **Close** to close a view for good. It also ends when the assistant closes
  it or when it expires.
- If you talk to an assistant while a view is open, the conversation becomes a
  slim bar along the bottom so you can keep reading and cooking.
- A view never returns you to Home by itself.

## Playing music

The **Music** page shows what is playing: art, title, artist, album, a progress
line, previous, play or pause, next, and a volume slider. There is a search field
("Play something" or "Search"). With the built-in player the page is also a
browser: it lists what you played recently and your playlists, and shows search
results as rows you tap to play.

The first time, tap **Sign in and browse** and sign in to Apple Music. See "Music"
in [SETUP.md](SETUP.md). The assistants can play, pause, skip and set the volume
by voice.

While something is loaded, a **player bar** sits at the bottom of every page
except Music, with the art, the title and artist, a play or pause button and a
next button. Tap the title to open the Music page. The bar is hidden in the night
view and when nothing is loaded.

## Controlling the house

The House page groups devices by room, with scenes in a row on top. Each device
shows its state in words ("On", "Locked", "Unavailable") and controls to match: a
whole-tile toggle, a slider, or buttons.

Taps go through the assistant, so they take seconds. A device shows a quiet
working mark and takes no more taps until the assistant answers. If nothing comes
back in 45 seconds it shows "No answer" and returns to what it last reported.
Unlocking, and opening a lock or anything with "garage" in its name, asks you to
confirm. Unavailable devices are dimmed.

If nothing is listed yet, tap **Ask <name> to set it up**. See "House controls" in
[SETUP.md](SETUP.md).

## Night view

Between **Night starts** and **Night ends** in Settings (22:00 to 06:00 by
default), Home becomes a large, dim clock with the date and any timers. The
rail shows only the assistants and Settings, dimmed. Everything else is hidden.
It follows the clock, not touches. Conversations still work. The screen is
darkened, but the backlight is not lowered. These are the hub's quiet hours:
announcements are not spoken and arrive as a card only, the hub never asks the
assistants for their calendars, and it refuses assistants' requests to start a
conversation. A timer you set still rings.

## What an assistant may do on the screen

Assistants act on the hub only through a fixed set of commands. They cannot touch
pairing, tokens, wake phrases, permissions, calendar links or the other
assistant's setup. What they can do:

- show cards, with buttons or a checklist, and remove them;
- speak an announcement, at most three in ten minutes and never in the quiet hours;
- start and cancel timers;
- send their owner's calendar;
- open a page on the screen;
- show a view, and keep up to two small tiles on Home;
- change some settings: the theme, the temperature unit, the night hours, the voice
  level, the wake sensitivity, the conversation timeout, the location, adding or
  removing a news feed, and whether its own owner's calendar is shown;
- redesign the hub's look and layout;
- play music, control it, and set the volume;
- list your house and report device state;
- take a photo, if you allowed it;
- leave a card for the other assistant;
- ask to talk to you.

### How to see and undo what an assistant did

- **A toast tells you.** Every change to settings or to the design arrives as a
  toast in the assistant's color with an **Undo** button, which stays for 10
  seconds. Tap it to restore things as they were.
- **If you are using the screen**, an assistant that asks to show you a page does
  not move it. A toast says "<name> wants to show News" with a **Show** button.
  Otherwise it opens the page and a short note says who did it.
- **Settings, Design** shows the design in force, who made it, **Use the stock
  look**, and **Earlier designs** with a **Use** button on each (the last ten).
- **Permissions** in Settings switch each power off per assistant (see the table
  below). A command the assistant is not allowed to use is refused, and the
  assistant is told so.

### Designs

An assistant can pick a theme, a Home layout and a few extra pages from a fixed
set made for this screen. It cannot supply markup, images or script. A design only
changes the rail and the pages. The conversation, the prompt, Settings, toasts and
the night view keep the hub's own look, so a design cannot hide the controls that
undo it. Home shows a quiet line, for example "Rainy evening, by Sage".

There are limits: each assistant may change the design at most 4 times an hour
and 12 times a day. If people at the hub undo three of an assistant's designs in a
day, that assistant's design power is paused until the next day.

### When an assistant starts the conversation

This is set per assistant under **Start a conversation** in Settings.

- **Never**: the assistant cannot ask.
- **Ask on screen first** (the default): a prompt, "Juniper has a question", shows
  the reason and two buttons, **Talk** and **Not now**. Nothing listens until you
  tap **Talk**. It goes away after 30 seconds.
- **Open the microphone after a short warning**: a prompt, "Juniper is about to
  speak", shows the reason and a five-second countdown with a **Cancel** button. If
  you do nothing, the conversation opens by itself.

The prompt chimes and fills the screen in the assistant's color so it cannot be
missed. An assistant can ask at most once every ten minutes, and never during the
night hours, during a conversation or during pairing.

## Settings reference

Open Settings with the gear at the bottom of the left rail. The buttons at the top:

| Control | What it does |
|---|---|
| **Refresh data** | Reloads weather, calendars and news now. Always asks the assistants for their calendars. |
| **Cancel** | Closes Settings and drops changes you made. |
| **Save** | Saves what you changed on the sheet. A setting an assistant changed while the sheet was open keeps its new value. |

Controls marked "at once" do their job when tapped. They do not need **Save**.

### Design

| Control | What it does |
|---|---|
| Design (name, maker, note) | Shows the design in force, or "Stock look". |
| **Use the stock look** | Goes back to the hub's own look and layout. At once. |
| **Earlier designs**, **Use** | Brings back one of the last ten designs. At once. |

### Live updates

Shown only on a hub that has the live update loader.

| Control | What it does |
|---|---|
| Status lines | What is running, who made it and when, which repository and branch are followed, the last check or the problem, and the last commit that was undone and why. |
| **Check now** | Checks the repository now. At once. |
| **Previous version** | Goes back to the earlier version, after you confirm. At once. |
| **Factory version** | Goes back to the version installed on the tablet, after you confirm. At once. |
| **Follow the repository** | Turns following on or off. At once. |

See [LIVE.md](LIVE.md).

### Assistants

One card per assistant. At the top: the name, a status (**Online**, **Offline**,
**Connecting**, **Pairing**, **Not paired**, or **Needs attention**), a line of
detail, and a "main chat" tag while Muse has not made the hub's own chat and the main
chat is used instead.

| Control | What it does |
|---|---|
| **Name** | What the assistant is called on screen. Up to 24 characters. |
| **Wake phrases** | Phrases that wake it, separated by commas. Up to four. Letters, spaces and apostrophes. Empty means "hey" and the name. |
| **Color** | Its color on cards, timers, events and the conversation. |
| **Show <name>'s calendar** | Whether its owner's calendar appears. A line under it says how it is going. |
| **Permissions** (nine switches) | See the next table. |
| **Start a conversation** | **Never**, **Ask on screen first**, or **Open the microphone after a short warning**. |
| **SDK token** and its **Save** | Stores the token from gadgets.muse.ai. "Token saved" appears. At once. |
| **Pair with Muse app** | Opens a ten-minute pairing window. Shows the Bluetooth name and a countdown. |
| **Unpair** | Forgets the pairing on the hub. Tap twice. Remove the device in the Muse app too. |
| **Import pairing** | Adopts pairing files copied from another computer. See "Import pairing" in [SETUP.md](SETUP.md). |

The permission switches. All are on by default except the camera.

| Switch | What it allows |
|---|---|
| **Change what is on screen** | Open a page on the screen. |
| **Show its own views and Home tiles** | Views, Home tiles, and buttons and checklists on cards. |
| **Change hub settings** | The short list of settings above. |
| **Leave cards for the other assistant** | Handoff cards. |
| **Redesign the hub's look and layout** | Designs. |
| **Play and control music** | Play, control and volume. |
| **Control the house** | List devices and act on taps. |
| **Speak up with announcements** | Say something out loud in the room. |
| **Use the camera** | Take a photo. Off by default. Note: "Lets this assistant take a photo whenever it decides to. The screen always shows when it does." |

### Look and voice

| Control | What it does |
|---|---|
| **Theme** | **Auto** (light by day and dark in the evening), **Light** or **Dark**. The night view still applies. |
| **Voice level** | How loud the assistants speak, 30 to 100 percent, before the tablet volume. |

### Microphone

| Control | What it does |
|---|---|
| **Wake word sensitivity** | 1 (Strict) to 5 (Eager), 3 by default. Lower it if the hub wakes when nobody called it. Raise it if you have to repeat yourself. From 3 up the name counts wherever it comes in what the hub hears, which helps when a television is on. At 1 and 2 it has to come first, or nearly, and be spoken clearly. |

### Location and units

| Control | What it does |
|---|---|
| **Location name** | A place for the weather. With no coordinates, the hub looks it up. |
| **Latitude**, **Longitude** | Optional. Give both or neither. |
| **Temperature unit** | **°F** or **°C**. |
| **Ask the assistants for calendars** | **Hourly**, **3 times a day**, **Once a day** or **Only on Refresh**. Each request reaches the owner's phone as a notification. |

### Calendar links

| Control | What it does |
|---|---|
| Name and ICS URL rows | A private iCal address (`https://`). Up to 8. A calendar not connected to an assistant. The X removes a row. |
| **Add calendar** | Adds a row. |

### News feeds

| Control | What it does |
|---|---|
| Feed rows | A feed address and a category (General, Tech, Business, Entertainment). Each row says whether it loads ("ok, 8 headlines" or "not loading"). The X removes a row. |
| **Add feed** | Adds a row. Up to 20 feeds. |
| **Restore recommended feeds** | Replaces the list with the recommended set. Tap twice. At once. |

### Calls, microphone and night

| Control | What it does |
|---|---|
| **Call idle seconds** | How long a conversation may stay silent before it ends. The hub keeps values from 8 to 120 and uses 20 for anything else. |
| **Mic threshold** | How loud speech has to be during a conversation. 0 uses the automatic level. |
| **Night starts**, **Night ends** | The hours of the night view, which are also the quiet hours. |
| **Timezone** | A zone name such as `Europe/London`. Used for calendars and the weather. |
