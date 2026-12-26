# Setting up Muse Hub

This is the first-time setup for one household. Allow about an hour, most of it
the first build. You do it once. After that the hub runs by itself.

You will end with a tablet that shows the time, weather, calendar and news, and
answers when you say an assistant's wake phrase.

Contents:

1. [What you need](#1-what-you-need)
2. [Prepare the tablet](#2-prepare-the-tablet)
3. [Build and install](#3-build-and-install)
4. [Get an SDK token for each assistant](#4-get-an-sdk-token-for-each-assistant)
5. [Put the tokens on the tablet](#5-put-the-tokens-on-the-tablet)
6. [Name each assistant and choose a wake phrase](#6-name-each-assistant-and-choose-a-wake-phrase)
7. [Pair each assistant](#7-pair-each-assistant)
8. [Location and units](#8-location-and-units)
9. [Calendars](#9-calendars)
10. [Music](#10-music)
11. [House controls](#11-house-controls)
12. [Camera](#12-camera)
13. [Live updates](#13-live-updates-optional)
14. [If your tablet cannot pair: Import pairing](#14-if-your-tablet-cannot-pair-import-pairing)

If something goes wrong, see [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

## 1. What you need

- A tablet with a microphone. The hub was built and tested on a Fire HD 8 (2020).
  The app declares Android 8.0 as its minimum, and a screen of about 1280 by 800
  pixels is what it is made for. It works in landscape and in portrait.
- A Mac or a Linux computer, a USB cable and an internet connection. The first
  build downloads a lot (see step 3).
- One Muse account for each assistant you want to use. You can use one assistant
  or two. Two assistants can belong to two different people.
- One SDK token for each assistant, made by the person whose account it is
  (step 4). Each person also needs the Muse app on their phone, once, to pair.
- Wi-Fi for the tablet, and Bluetooth on the phone you pair from.
- Optional: an Apple Music subscription (music), a Muse Home Link on your network
  (the House page), a GitHub account (live updates).

## 2. Prepare the tablet

Turn on developer options and USB debugging, so the computer can install the app.
The menu names differ between Fire OS and other Android versions. On a Fire
tablet it is usually:

1. Settings, Device Options, About Fire Tablet. Tap the serial number seven times.
2. Go back. Open Developer Options and turn on **USB debugging**.
3. Plug the tablet into the computer. Accept the "Allow USB debugging" prompt on
   the tablet.

You can check that the computer sees it with `adb devices`. The tablet should be
listed as `device`, not `unauthorized`.

Keep the tablet plugged in to power for the rest of the setup. The hub is meant
to live on a charger.

## 3. Build and install

You build the app yourself. There is no ready-made download.

Get the project onto the computer (for example `git clone` your own copy of it),
open a terminal in its folder and run:

```
./build.sh --install
```

Read what it does first, because it changes things on your computer:

- **It installs missing tools on a Mac.** If Homebrew is there, it installs JDK 17,
  Python 3.11 and the Android command-line tools when they are missing. On Linux
  it does not install anything for you. Install a JDK 17 or newer, Python 3.11
  (set `HUB_BUILD_PYTHON` to its path if it is not on your path as `python3.11`),
  the Android SDK command-line tools, `curl` and `unzip` yourself, then run the
  script. It will then fetch Android platform 35, build-tools 35.0.0 and
  platform-tools with `sdkmanager`, and accept their licenses for you.
- **It downloads.** It needs network access to Google's Android repository, Maven
  Central, chaquo.com and alphacephei.com. From alphacephei.com it downloads the
  wake word model (`vosk-model-small-en-us-0.15`, about 40 MB, Apache 2.0) into
  `app/src/main/assets/wake-model`. The first Gradle run downloads Gradle and the
  app's dependencies. Allow several minutes.
- **It runs the Kotlin unit tests,** then builds `dist/muse-hub-debug.apk`. This is
  a debug build. The helper scripts in `tools/` rely on that.
- **It leaves git alone unless you ask.** If your hubs follow your own repository
  with live updates (step 13), add `--sync`: before building it commits what
  changed on this computer, pulls with rebase from `origin`, and pushes, so what
  gets installed is a commit the repository has. If it cannot pull cleanly it
  stops and builds nothing. If it cannot push it warns and carries on. Never use
  `--sync` in a checkout whose `origin` is not yours.
- **It installs and starts the app.** With `--install` it installs the APK with
  `adb`, grants the microphone and camera permissions, allows music control (see
  step 10), loads your tokens if you made `local/sdk-tokens.env` (step 5), starts
  the app, and keeps the app's own log for 20 minutes in `../hub-watch.txt`
  (next to the project folder). Tokens in that log are blanked.

Without `--install` it only builds. You can then install by hand with
`adb install -r dist/muse-hub-debug.apk`.

Now set the tablet up as a counter-top display:

```
tools/fire-setup.sh
```

It is written for a Fire HD 8. Every line is an ordinary `adb` command, so read it
before you run it. It:

- grants the microphone and camera permissions;
- keeps the screen on while the tablet is plugged in;
- exempts the hub from battery optimization;
- allows the hub to control music apps (the hub reads no notifications; see step 10);
- makes Muse Hub the tablet's home screen. If the Fire launcher still shows when
  you press Home, the script prints how to disable it and how to undo that.

Keep the system WebView on the tablet (the hub's screen is a WebView). If you
removed the tablet's built-in apps, also keep a text-to-speech engine. Without
one, spoken announcements and timer alerts show up as cards with a chime only.

### If the tablet has no keyboard

A tablet stripped of its stock apps may have no on-screen keyboard, and then
nothing can be typed. Run:

```
tools/keyboard.sh
```

It first tries to bring back a keyboard the tablet already has. Only if there is
none does it download Simple Keyboard (open source) from F-Droid and install it.

## 4. Get an SDK token for each assistant

An SDK token lets one hub talk to one Muse account. Make one for every assistant
you will pair.

1. The owner of the Muse account signs in at
   [gadgets.muse.ai/settings/sdk-tokens](https://gadgets.muse.ai/settings/sdk-tokens)
   and creates a token. It looks like `mgst_` followed by 43 characters.
2. Read the [Gadget SDK Terms](https://gadgets.muse.ai/sdk-terms) before you use it.

Rules that matter:

- **Each person makes their own token, from their own account.** A token is
  personal. Do not share one, and do not use a token somebody else made.
- **Each household uses its own tokens.** Do not reuse tokens from another
  person's install, or from anyone's example file.
- Two assistants can come from two different accounts. Each token goes with the
  assistant of the same account.
- Treat a token like a password. Do not put it in a message, a screenshot or a
  repository.

## 5. Put the tokens on the tablet

There are two ways. Use whichever you prefer.

**On the tablet.** Open Settings (the gear in the left rail). Under **Assistants**,
find the assistant's card. Paste the token into **SDK token** and tap the small
**Save** button next to it. A check mark and "Token saved" appear. This button acts
at once. You do not need the big Save at the top.

**From the computer.** Make a file called `local/sdk-tokens.env` in the project
folder, with one line per assistant:

```
AGENT1_SDK_TOKEN=mgst_...
AGENT2_SDK_TOKEN=mgst_...
```

Line 1 is the first assistant in Settings and line 2 is the second, whatever you
name them. Leave out a line if you use only one assistant. Then run
`tools/load-tokens.sh` with the tablet plugged in. `./build.sh --install` does this
by itself when the file exists. The `local/` folder is git-ignored. Keep it that
way. The script never prints a token. (The older names `BOB_SDK_TOKEN` and
`PEPPER_SDK_TOKEN` still work for lines 1 and 2, with a reminder to rename them.)

There is also `tools/hub-config.sh set-token 1 mgst_...` for a single token.

If you change the token of an assistant that is already paired, unpair it and pair
it again.

## 6. Name each assistant and choose a wake phrase

A new install has two assistants called "Assistant" and "Second assistant", with
the wake phrases "hey assistant" and "hey second assistant". Change them to
whatever your assistants are called.

Open Settings. On each assistant's card:

- **Name**: up to 24 characters. This is what the screen shows and what the
  assistant is called in its messages.
- **Wake phrases**: separate several with commas. You can have up to four per
  assistant. Letters, spaces and apostrophes only. If you leave it empty, the hub
  uses "hey" and the name. Two assistants cannot share a phrase.
- **Color**: pick a swatch. It marks that assistant's cards, timers and calendar.

Press **Save** at the top of Settings.

How to choose a wake phrase. The hub spots the phrase on the tablet with a small
English speech model that knows a fixed list of words.

- Ordinary English words work well. A name like "Juniper" is a good example of
  something that should.
- Invented names, unusual spellings and words from other languages may not work at
  all, because the model has no word to match them to.
- Two-word phrases that start with "hey" work best, for example "hey juniper".
  A one-word phrase is more likely to wake the hub by mistake.
- Try the phrase from across the room, then try ordinary talk. If the hub wakes
  when nobody called it, lower **Wake word sensitivity** under **Microphone** in
  Settings. If you have to repeat yourself, raise it.

You can change names and phrases at any time. Wake phrase spotting runs on the
tablet only. Nothing is sent anywhere until a conversation starts.

## 7. Pair each assistant

Pairing connects the hub to that person's Muse account. The person whose account it
is does this from their own phone. Do it once for each assistant.

Before you start: the token for this assistant is saved (step 5), the phone's
Bluetooth is on, and the phone is near the tablet.

1. On the hub, open Settings and find the assistant's card.
2. Tap **Pair with Muse app**. A panel shows a Bluetooth name that looks like
   `MuseGadgetA1B2C3`, and a ten-minute countdown. Only one assistant can pair at a
   time.
3. On the phone, in the Muse app: **Settings > Devices >** turn on **Developer
   mode > Add Device**, then choose the name the hub shows. If the app offers a
   Wi-Fi network, choose the one the tablet is on.
4. Watch the panel on the hub. It goes from "Waiting for the Muse app to connect" to
   "Connected, finishing setup" to "Verifying the pairing". When it works you get a
   toast, "<name> is paired.", and the assistant's dot turns green and says
   **Online**.

If it fails, the panel says why. See [TROUBLESHOOTING.md](TROUBLESHOOTING.md).
You can **Cancel** the panel at any time. To undo a pairing, tap **Unpair**
(a second tap confirms), and remove the device in the Muse app too.

Then say the wake phrase. The hub chimes, and the assistant answers.

### Using only one assistant

Pair the first assistant and leave the second one unpaired. The second one shows
as "Not paired" in Settings and in the left rail, and nothing else is needed. The
hub still listens for the unpaired assistant's wake phrase, so give it one that
you will not say by accident. You cannot remove a slot, and you can pair it later.

## 8. Location and units

No location is set at first, so the Weather page asks you to set one.

In Settings, under **Location and units**, either:

- type a place in **Location name** (for example "Lisbon" or "Portland, OR") and
  leave latitude and longitude empty. The hub looks the place up with Open-Meteo's
  geocoder. If it is offline at that moment, it tries again every couple of
  minutes; or
- type the name and both **Latitude** and **Longitude**. Give both or neither.

Choose **Temperature unit**, °F or °C. Set **Timezone** at the bottom of Settings
if it is wrong. It normally starts as the tablet's own zone. Use a name like
`Europe/London` or `America/Chicago`.

Press **Save**. The clock and the date follow the tablet. The date and the 12-hour
clock are fixed in English and US style.

## 9. Calendars

There are two ways a calendar gets on the screen. You can use both.

### From the assistants (main way)

Each assistant reads its owner's calendar through whatever calendar the owner
connected in the Muse app, and sends the week's events to the hub. Nothing is
entered on the hub. The owner only needs a calendar connected to their Muse. Check
the Muse app if an assistant says it has none.

The switch **Show <name>'s calendar** on each assistant's card turns this on or
off. Under it, a line says how it is going: for example "12 events, updated 5
minutes ago", "Asking <name> for the calendar", or "<name> has no calendar
connected. Connect one in the Muse app, then tap Refresh data."

**A note about phones.** Every time the hub asks an assistant for its owner's
calendar, the assistant replies in a chat turn. Muse shows that reply on the owner's
phone as a notification, even when it is empty. There is no silent way to ask. So
the hub asks sparingly. The setting **Ask the assistants for calendars**, under
**Location and units**, controls how often:

| Choice | When the hub asks |
|---|---|
| Hourly | every hour, and again soon after a conversation |
| 3 times a day (default) | at 7:00, 12:00 and 17:00 |
| Once a day | at 7:00 |
| Only on Refresh | only when you tap **Refresh data**, and when you switch an assistant's calendar on |

The hub never asks during the night hours, whatever you choose. Saving Settings does
not ask. **Refresh data** (top of Settings) always asks. An assistant that is
already in a conversation at the hub may also send its calendar without being
asked, which costs no notification.

Tell the account owners about this before you turn it on.

### From private iCal links

For a calendar that is not connected to an assistant, add its private iCal address
under **Calendar links** in Settings: tap **Add calendar**, give it a name, paste
the link and **Save**. The link must start with `https://` (a `webcal://` link is
changed to `https://`). The hub keeps up to 8 and reloads them every 10 minutes.

In Google Calendar, the address is under the calendar's settings, **Integrate
calendar**, **Secret address in iCal format**. Anyone with that link can read the
calendar, so treat it like a password.

You can also add one from the computer:

```
tools/hub-config.sh add-calendar "Home" "https://.../basic.ics"
tools/hub-config.sh list
tools/hub-config.sh remove-calendar "Home"
```

The hub understands single events and DAILY, WEEKLY, MONTHLY and YEARLY repeats
with INTERVAL, COUNT, UNTIL, BYDAY, BYMONTHDAY, EXDATE and edited instances.
Repeat rules such as BYSETPOS and hourly repeats are skipped.

## 10. Music

The hub plays Apple Music. It does this in one of two ways.

**The built-in web player (default).** The hub keeps Apple's web player
(music.apple.com) inside the app, out of sight. Open the **Music** page and tap
**Sign in and browse**. Sign in with the Apple ID that has the subscription. You
only do this once. Then you can search on the Music page, play from your library,
or ask an assistant to play something by voice. The page may say "Apple Music is
starting" for up to about a minute after the hub restarts.

Playing full songs needs protected playback (Widevine) in the tablet's web view.
If the tablet has none, you get 30-second previews. `tools/diagnose.sh` reports
whether it is present.

**Apple's Android app.** If your tablet runs a version of Android that Apple's app
supports (at the time of writing, Android 11 or later, so not a Fire HD 8 from
2020), you can install that app and sign in there. The hub then acts as a remote
for it. This needs "notification access" for the hub, which is how Android lets one
app control another app's playback. The hub reads no notifications. `./build.sh
--install` and `tools/fire-setup.sh` grant it. If that fails, open the Music page
and tap **Allow music control**. The hub uses the web player unless another music
app is playing.

Music pauses by itself when a conversation starts and resumes when it ends. The
player bar at the bottom of every page shows what is playing.

Apple does not offer the web player as an interface, so this depends on how Apple's
page is built. If Apple changes it, the hub's controls can stop working until the
app is updated.

## 11. House controls

The House page lets you see and tap lights, locks and other devices. The hub does
not talk to your devices. A Muse assistant does, through its Muse Home Link. The
hub tells the assistant what you tapped, the assistant acts, and it reports back.

What you need: a Muse Home Link on your network, connected to that assistant in the
Muse app.

The House page appears in the left rail once something is listed, or once an
assistant that is allowed to control the house has listed nothing yet. In the
second case the page shows a button **Ask <name> to set it up**. Tap it. The
assistant looks at what its Home Link reaches and lists it. The page fills in when
the assistant answers.

Good to know:

- A tap takes seconds, not a moment. The device shows a small working mark while it
  waits. If the assistant does not answer within 45 seconds the device shows "No
  answer" and goes back to what it last reported.
- Unlocking, and opening a lock or anything with "garage" in its name, asks you to
  confirm on screen first.
- Taps are not sent during a conversation, or when that assistant is not
  connected.
- Each tap costs the assistant a turn, like any other message from the hub.
- Voice needs nothing from the hub. "Hey <name>, turn off the porch light" already
  works if that assistant has a Home Link.

You can switch this off for an assistant with its **Control the house** permission
in Settings.

## 12. Camera

The camera is **off by default**, for each assistant separately.

If you turn it on, that assistant may take one still photo with the tablet's
camera whenever it decides to, without anyone asking. There is no video. The photo
is sent to that assistant in its Muse chat, which means it leaves the tablet and
goes to Muse. Read [PRIVACY.md](PRIVACY.md) first. Everyone who lives in or visits
the room should know the hub has a camera that an assistant can use.

To turn it on: Settings, the assistant's card, **Permissions**, **Use the
camera**, then **Save**. The switch's note says: "Lets this assistant take a photo
whenever it decides to. The screen always shows when it does."

What you will see and what limits apply:

- The tablet has no camera light, so the screen is the light. While a photo is
  being taken, and for a few seconds after, a notice appears above everything,
  including the night view and a conversation: "<name> is looking through the
  camera", with the assistant's reason under it. It cannot be dismissed.
- Each photo also leaves a line on the Cards page for 24 hours.
- It takes the front camera unless the assistant asks for the back one. The photo
  is a JPEG of at most 1280 pixels on the long side. It is not stored on the tablet.
- An assistant can take at most one photo every 8 seconds and 30 an hour.
- If the app is not allowed to use the camera, the hub refuses. `build.sh
  --install` and `tools/fire-setup.sh` grant that permission.

## 13. Live updates (optional)

Live updates let the hub follow a git repository and run new screens and new logic
that someone pushes to it, without a computer or a new install. They are **off**
until you set them up. Nothing is built into the app.

Only turn this on for a repository where you trust everyone who can push. Code
pushed there runs inside the hub and can do anything the hub can. Read
[LIVE.md](LIVE.md) first. It explains what a hub accepts and refuses, and how it
undoes a bad commit.

In short:

1. Put your own copy of the project in a GitHub repository you control (a fork,
   for example). Build from a clone of it.
2. Create a fine-grained GitHub token for that one repository with **Contents:
   Read-only**. The hub only ever reads.
3. In `local/sdk-tokens.env` add `HUB_REPO_TOKEN=github_pat_...` and, if the
   computer's `origin` is not the repository to follow, `HUB_REPO=owner/name` and
   optionally `HUB_BRANCH=main`.
4. Run `tools/load-tokens.sh`.

Within a minute, Settings shows a **Live updates** section: what is running, the
last check, and buttons for **Check now**, **Previous version** and **Factory
version**, and the switch **Follow the repository**.

## 14. If your tablet cannot pair: Import pairing

On a few tablets Bluetooth cannot advertise, so the Muse app cannot find the hub.
The pairing panel then says "This tablet's Bluetooth cannot advertise. Use Import
pairing instead." You can pair a different computer instead and move the result
across.

1. On a Linux computer, set up Meta's Muse Gadget SDK (see its own README) and pair
   it with `musegadget pair`, using that assistant's own SDK token and account.
2. Copy the two files it creates, `identity.json` and `pairing.json`, to the tablet
   in a folder named for the slot: `import/a1` for the first assistant, `import/a2`
   for the second.

   ```
   adb push identity.json pairing.json /sdcard/Android/data/home.musehub/files/import/a1/
   ```
3. In Settings, on that assistant's card, tap **Import pairing**.

The hub checks the files, adopts them, deletes the copies in the import folder and
connects. Installs made before the slots were renamed used other folder names. Those are
still read when they are the ones that exist, but use `a1` and `a2` for new work.

## After setup

- [USER-GUIDE.md](USER-GUIDE.md) shows how to use it day to day and explains every
  setting.
- [PRIVACY.md](PRIVACY.md) says what is stored and what leaves the tablet.
- To update the hub later, run `./build.sh --install` again. Your settings, tokens
  and pairings stay on the tablet, and nobody has to pair again. Do it for each
  tablet, one after the other. With live updates on, most changes arrive by
  themselves. When a tablet says "There is a newer version of the hub. It needs a new
  install on this tablet", it is time for this.
