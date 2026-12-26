# Troubleshooting

Find the symptom, try the fix, and if it does not help, collect a diagnosis (last
section) and look at it before you ask anyone for help.

Most fixes need only the tablet. A few need the computer you installed from and a USB
cable (`adb`).

- [The assistant does not wake](#the-assistant-does-not-wake)
- [It wakes, but does not answer or misses words](#it-wakes-but-does-not-answer-or-misses-words)
- [The hub wakes when nobody called it](#the-hub-wakes-when-nobody-called-it)
- [Pairing fails](#pairing-fails)
- [An assistant shows Offline or Needs attention](#an-assistant-shows-offline-or-needs-attention)
- ["Muse did not take the message" and refused messages](#muse-did-not-take-the-message-and-refused-messages)
- [The calendar is empty, or phones get notifications](#the-calendar-is-empty-or-phones-get-notifications)
- [Music problems](#music-problems)
- [House taps show "No answer"](#house-taps-show-no-answer)
- [The camera says it is not allowed](#the-camera-says-it-is-not-allowed)
- [Live updates problems](#live-updates-problems)
- [Smaller things](#smaller-things)
- [How to collect a diagnosis](#how-to-collect-a-diagnosis)

## The assistant does not wake

1. **Look for a banner** at the top of the screen. "Microphone is not available.
   Voice is off." means the app has no microphone. "Wake word is not ready yet. Tap
   an assistant to talk." means the speech recognizer has not started. Right after
   an install or a restart it needs a few seconds to unpack its model. Other
   messages you may see there: "Wake word model missing from this build", "Wake word
   engine could not start" and "Wake phrases could not be loaded". The first means
   the build did not include the model. Run `./build.sh --install` again with a
   working internet connection.
2. **Check the microphone permission.** `./build.sh --install` and
   `tools/fire-setup.sh` grant it. To grant it by hand:
   `adb shell pm grant home.musehub android.permission.RECORD_AUDIO`.
3. **Check that tapping works.** Tap the assistant's avatar in the left rail. If the
   conversation opens, the assistant, the microphone and the connection are fine,
   and the problem is the wake phrase. If nothing happens, see
   ["An assistant shows Offline"](#an-assistant-shows-offline-or-needs-attention).
4. **Look at the phrase.** The hub recognizes phrases on the tablet with a small
   English model that knows a fixed list of words.
   - Use ordinary English words. Invented names, unusual spellings and words from
     other languages may never be recognized.
   - Phrases of two words that start with "hey" work best. Try "hey" plus the name.
   - Letters, spaces and apostrophes only. A phrase with digits or symbols is dropped.
   - Two assistants cannot share a phrase.
   - From sensitivity 3 (the normal setting) up, the phrase counts wherever it comes
     in what the hub hears. At 2 only one word may come before it, and at 1 (Strict)
     none.
   - If the name is not a common English word, try a phrase of ordinary words
     instead. This is a limit of the model. The hub cannot work around it.
5. **Raise the Wake word sensitivity** under **Microphone** in Settings. At 4 or 5 it
   hears quiet or distant speech. At 1 or 2 it needs a clear, loud phrase.
6. **Check the room.** A noisy room, a television or the speaker playing music all
   make recognition worse. The microphone is on the tablet, so distance matters.
7. **See what the hub heard.** Run `tools/diagnose.sh --watch`, say the phrase, and
   press Ctrl-C. Look in `../hub-watch.txt` for the tag `HubWake`. A line "wake phrase:
   hey sage, over 120 to 410 ms ago" means it heard the phrase, and when it ended. "wake phrase too quiet for this sensitivity"
   means it heard it but the speech was too quiet at the current sensitivity.
   Other tags that help: `HubMic` (microphone), `HubService`, `HubNative`.
8. **Music or a conversation is running.** The hub does not listen for the phrase
   during a conversation.

## It wakes, but does not answer or misses words

You can say the name and the question in one breath. The hub keeps every word from the
end of the name on and sends them when Muse is ready, so there is no need to wait for
the chime. The chime plays only when you stop after the name.

- **"Muse did not take that as meant for <name>. Say it again."** Muse heard something
  and judged that it was not said to the assistant. That is how it ignores side talk
  and the television. Say it again, closer to the tablet or with the television
  lower.
- **"Muse would not open <name>'s hub chat just now. This conversation goes to the main
  chat."** Muse refused the hub's own chat for this conversation. The next one asks for
  it again. Nothing to fix.
- **It says Listening and then ends without an answer.** Look at the log
  (`tools/diagnose.sh --watch`). "timing: Muse opened 700 ms after the wake phrase, 1.2 s
  of sound was waiting" means your words were kept and sent. "call: Muse sent ..." lines
  show what Muse did with them. "voice line: ended ..." again and again with long
  pauses means Muse closes the connection that waits for conversations. The hub then
  opens one when you speak, which costs about a second but loses no words.
- **It answers "yes?" to the bare name.** It heard the name as part of the question.
  Say the question straight after the name.

## The hub wakes when nobody called it

Lower **Wake word sensitivity** (Settings, **Microphone**) one step at a time. Use a
phrase of two words. The hub carries a list of look-alike words that keeps
ordinary talk from waking it. That list was tuned around other names, so a new
phrase can wake by mistake more or less often than you would expect, and the slider
is the way to tune it. At 1 or 2 the hub also needs the phrase to be spoken loudly,
which keeps a television in the next room from waking it.

## Pairing fails

First, the basics.

- The SDK token for that assistant is saved (the card says "Token saved"). If you
  just changed the token, use **Unpair** and pair again.
- The token was made by the person whose Muse app you are pairing from. A token and
  an account must match. If a household member made the token on their own account,
  they must be the one to sign in to the Muse app on the phone you use.
- The phone's Bluetooth is on, and the phone is close to the tablet.
- The ten-minute window has not run out ("Pairing timed out."). Start again with
  **Pair with Muse app**.
- In the Muse app: **Settings > Devices >** turn on **Developer mode > Add Device**.
  Choose the Bluetooth name the hub shows (it looks like `MuseGadgetA1B2C3`).

What the hub says, and what to do:

| Message | What to do |
|---|---|
| "Bluetooth is off. Turn it on in the tablet's settings and try again." | Turn the tablet's Bluetooth on. |
| "Bluetooth permission is missing." | Grant the app's Bluetooth permission in Android's app settings, or reinstall. |
| "This tablet has no Bluetooth." | Use [Import pairing](SETUP.md#14-if-your-tablet-cannot-pair-import-pairing) with a different computer. |
| "This tablet's Bluetooth cannot advertise. Use Import pairing instead." | The same. Import pairing is for tablets that cannot advertise. |
| "Bluetooth could not open a GATT server." or "Bluetooth advertising failed (code N)." or "Bluetooth could not start." | Turn the tablet's Bluetooth off and on and try again. If it keeps happening, use Import pairing. |
| "Muse did not accept this device. Check the SDK token and try again." | The token was refused. Check it was copied whole (`mgst_` plus 43 characters), is not revoked, and belongs to the same account as the phone's Muse app. Save it again, **Unpair**, and pair again. |
| "That SDK token is not valid. Copy it again from gadgets.muse.ai." | The token is the wrong shape. Copy it again. |
| "Could not save the pairing." | The app could not write to its storage. Check free space. |
| "The tablet's certificate store is not usable." | The hub builds its own list of trusted certificates from the tablet's, and the Muse SDK refuses to connect if it cannot. Reinstalling or updating the tablet's system software may help. This is rare. |
| "End the conversation first." | You cannot pair during a conversation. |

If the phone finds the hub and drops it a few seconds later, check that the tablet has
0.16 or newer installed (`tools/diagnose.sh` prints the version). Older versions could
answer the phone too slowly.

If the Muse app on the phone cannot connect, or fails with a generic Bluetooth
error, switch the phone's Bluetooth off and on, close the Muse app and open it again,
and retry. A common cause is a stale Bluetooth connection on the phone. (Android
reports some of these as GATT status 133. That is a general Android quirk and not
something the hub controls.) Keep the phone next to the tablet.

If a tablet pairs and later shows "Muse rejected the device token", see the next
section.

## An assistant shows Offline or Needs attention

The assistant's card in Settings has a detail line. What the common ones mean:

| Detail | What it means and what to do |
|---|---|
| "Connection lost; reconnecting" | The tablet lost its network or Muse's service dropped. It retries by itself. Check Wi-Fi. |
| "Muse rejected the device token; retrying" | The saved pairing is no longer accepted. **Unpair** and pair again. |
| "Muse refused the connection; retrying" | Muse refused the connection. Check the account is active and the SDK token has not been revoked. Retry later. If it persists, unpair and pair again. |
| "Connection stopped. Trying again" | Something unexpected ended the connection. The hub starts it again by itself, after 5 seconds at first and at most 5 minutes. |
| "Removed in the Muse app" | The device was removed in the Muse app. The assistant shows **Not paired**. Pair again. |
| "Not set up" | No pairing. Pair. |

If you replaced a token, check which one the pairing used. `tools/diagnose.sh`
prints, for each assistant, whether the token on the tablet is well formed, the
first twelve characters (which gadgets.muse.ai lists for each token), whether it
matches `local/sdk-tokens.env`, and whether the pairing was made with the token that
is on the tablet now ("A DIFFERENT ONE" means unpair and pair again).

## "Muse did not take the message" and refused messages

When you tap **Ask <name> to set it up** on the House page and Muse does not accept
the hub's message, the hub shows a toast: "Muse did not take the message for <name>.
Try again in a minute." Other hub messages (card button taps, checklist ticks, house
taps, calendar requests) can be refused the same way without a toast.

Why it happens: each assistant has a hub chat and a separate calendar chat in Muse.
After an assistant is paired again, the old chat can still exist and Muse answers
every message to it with HTTP 409. The hub copes by itself. After two refusals at
least a minute apart it starts a fresh chat under a new id. It does this at most once
a day for each chat, so that a merely busy assistant does not collect chats.

What to do:

1. Wait a minute or two and try again.
2. Check that the assistant is **Online** in Settings.
3. If Muse will not make the hub's own chat when the hub connects, conversations go to
   the main chat until the next connection, and Settings shows "main chat" beside the
   assistant. A chat that is refused for one conversation is asked for again by the
   next. This is a limit of Muse, not something to fix on the hub.
4. Look at the log (`tools/diagnose.sh`) for lines such as "a hub message was not
   accepted in the hub chat (..., HTTP 409)" and "the hub chat kept refusing
   messages; starting a new one". The text of messages is never logged.

## The calendar is empty, or phones get notifications

Under each assistant in Settings, the line below **Show <name>'s calendar** says what
is going on:

| Line | What it means and what to do |
|---|---|
| "12 events, updated 5 minutes ago" | Working. |
| "Asking <name> for the calendar" | The hub has asked and is waiting. |
| "<name> has no calendar connected. Connect one in the Muse app, then tap Refresh data." | The owner must connect a calendar in the Muse app first. |
| "<name> did not answer. The hub will ask again." | The assistant did not send events. Tap **Refresh data**. If it never answers, check the assistant is online and "Muse did not take the message" above. |
| "<name> is not connected" | The assistant is offline. See above. |
| (nothing) | The switch is off. |

If it stays empty:

- The calendar sync setting may be **Only on Refresh**. Tap **Refresh data**.
- The hub never asks during the night hours.
- Events earlier than today 00:00 or later than the next seven days are not shown.
- A private iCal link needs `https://` (or `webcal://`). The Calendar page says
  "Calendar could not refresh: N of M calendars could not be read" when a link
  fails. Open the link in a browser to test it. Up to 8 links.
- The hub understands single events and DAILY, WEEKLY, MONTHLY and YEARLY repeats
  with INTERVAL, COUNT, UNTIL, BYDAY, BYMONTHDAY, EXDATE and edited instances. Other
  repeat rules, such as BYSETPOS and hourly repeats, are skipped.
- The timezone in Settings affects when events fall in the day.

Notifications on the owner's phone: this is expected. Every time the hub asks an
assistant for its owner's calendar, Muse shows the assistant's reply on the phone,
even when it is empty. To get fewer, set **Ask the assistants for calendars** to
**Once a day** or **Only on Refresh**, or switch the assistant's calendar off.

## Music problems

- **"Sign in to Apple Music"** or "Tap Sign in and browse". Tap the button and sign in
  to the Apple ID with the subscription. You only do it once.
- **"Apple Music is starting. This takes about a minute after the hub restarts."**
  Wait. The web player loads in the background.
- **Only 30-second previews play.** Full songs need protected playback (Widevine) in
  the tablet's web view. Run `tools/diagnose.sh` and look at "protected playback
  (Widevine)". If it says "not found", the tablet cannot play full songs through the
  web player, and the only fix is a different web view or tablet.
- **"Apple Music did not answer."** Tap **Try again**. If it keeps happening, Apple's
  page may have changed, which the hub depends on. Browsing and playing by hand in
  the page ("Browse Apple Music") may still work.
- **"Music needs your permission"** with **Allow music control**. This is the remote
  for a music app installed on the tablet. Tap the button and turn the hub on in
  the list. Or run `adb shell cmd notification allow_listener
  home.musehub/home.musehub.MediaWatch`. It is Android's name for the right to
  control other apps' playback. The hub reads no notifications.
- **"Apple Music is not on this tablet yet."** This is rare. The built-in web player
  normally covers it. It appears only when the hub has no web player and no music app
  to control.
- **The assistant cannot play anything.** Check **Play and control music** is on for it
  in Settings, and that you signed in once.
- **Music stops when someone talks.** That is intended. It resumes afterwards.
- **The controls stopped working after it used to work.** Apple may have changed its
  web page. The hub depends on how the page is built. Update the hub when a fix is
  published.

For music problems, `tools/diagnose.sh` has a "-- music --" section from the hub's
log (tag `HubMusic`), and it lists the music apps on the tablet.

## House taps show "No answer"

A tap goes to the assistant. It acts through its Muse Home Link and reports back
with the new state. If nothing arrives in 45 seconds, the device shows "No answer"
and returns to what it last reported. That does not mean the action failed. The
assistant may have been slow or failed to report back.

Check:

- The assistant is **Online**, and the conversation is over. Taps are refused during
  a conversation and while the assistant is not connected ("<name> is not
  connected").
- That assistant really has a Muse Home Link, and that Home Link reaches the device
  (try "Hey <name>, turn off the porch light" by voice first).
- **Control the house** is on for it in Settings.
- The Muse app is not holding the assistant for something else. Try again.
- If the list is out of date, open the House page. If anything is older than ten
  minutes, the hub asks the assistant to list again (at most once per ten minutes,
  never at night or during a conversation). Or tap **Ask <name> to set it up**.

Taps take seconds, because every tap is a turn for the assistant. This is a limit of
the design, not a fault.

## The camera says it is not allowed

An assistant that asks for a photo gets one of these answers.

| Answer | Fix |
|---|---|
| "Switched off for you in the hub's settings (Use the camera)." | Settings, the assistant's card, **Permissions**, turn on **Use the camera**, **Save**. It is off by default. |
| "Someone has to allow the camera for the hub app on the tablet (Android settings, Apps, the hub, Permissions, Camera)." | Allow it there, or run `adb shell pm grant home.musehub android.permission.CAMERA`. |
| "This tablet has no camera the hub can use." | There is no usable camera. |
| "The camera is in use right now. Try again in a few seconds." or "The camera is busy right now." | Wait. |
| "Too soon after your last photo" or "You have taken 30 photos in the last hour." | The limits: 8 seconds apart and 30 an hour. |
| "The camera did not give a picture." | Try again later. |
| "Muse did not accept the photo." | See "Muse did not take the message" above. |

## Live updates problems

These messages appear in Settings, **Live updates**, under the status. The section
exists only when the hub has the live update loader.

| Message | What to do |
|---|---|
| "No repository token on this tablet. Run tools/load-tokens.sh from the computer." | Live updates are not set up. Put `HUB_REPO_TOKEN` (and `HUB_REPO` if needed) in `local/sdk-tokens.env` and run `tools/load-tokens.sh`. See [LIVE.md](LIVE.md). The **Check now** button is disabled until then. |
| "Could not reach GitHub. It will try again." | A network problem. Check Wi-Fi. It retries every minute. |
| "GitHub refused the token. Check that it can read this repository." | The token is wrong, expired, revoked, or has no access to that repository. Make a new fine-grained token with Contents: Read-only for the repository and load it again. Check `HUB_REPO` names the right repository. |
| "The newest commit could not be used. See below." | The hub fetched a commit and refused it. The text under "Undone:" says which commit and why (for example a syntax error, a file type or size that is not allowed, or a missing file). Push a fixed commit. The refused commit is never fetched again. |
| "Not following the repository" | The switch **Follow the repository** is off. Turn it on. |
| "Not checked yet" | It has not checked yet. The first check is about 20 seconds after the app starts. |

"There is a newer version of the hub. It needs a new install on this tablet." The
repository has moved on to a version that needs parts only an install can bring.
The tablet keeps running what it has until you run `./build.sh --install`.

If a pushed commit crashed or broke the hub, the hub goes back to the last good code
by itself and shows "Undone: ...". Broke includes a blank screen and a hub that looks
fine and does nothing. You can also tap **Previous version** or
**Factory version** (it asks you to confirm). A new install (`./build.sh --install`)
always resets the hub to the installed code.

## Smaller things

- **The screen turns off or the Fire launcher comes back.** Run `tools/fire-setup.sh`
  again, and read what it says about the stock launcher.
- **No keyboard.** Run `tools/keyboard.sh`.
- **A timer keeps ringing.** That is intended: it rings until somebody taps **Stop** or
  asks an assistant to stop it, and gives up after 15 minutes.
- **An announcement was not spoken.** In the quiet hours (**Night starts** to **Night
  ends**) and during a conversation it is only a card. **Speak up with announcements**
  can be switched off for each assistant. The tablet also needs a text-to-speech
  engine. Without one you get a chime and a card, and a timer rings without saying its
  name.
- **The assistant's voice is too quiet or too loud.** **Voice level** in Settings,
  and the tablet's volume.
- **A conversation ends too soon.** Raise **Call idle seconds** (8 to 120).
- **Weather says to set a location.** Set one under **Location and units** and press
  Save. If you typed only a name and the hub could not find it, it tries again every
  couple of minutes.
- **News is empty for a feed.** Settings, **News feeds**, shows whether each feed loads.
  Some publishers refuse automated readers. Replace the feed.
- **Settings looks wrong after saving.** Values that are out of range are replaced
  with the default. For example **Call idle seconds** outside 8 to 120 becomes 20.

## How to collect a diagnosis

Plug the tablet into the computer you installed from (USB debugging on). From the
project folder:

```
tools/diagnose.sh
```

It writes `../hub-diagnose.txt` (next to the project folder). To choose another place,
set `HUB_DIAG_OUT`. It contains:

- the tablet's model, Fire OS and Android versions, CPU, free storage;
- the hub's version and whether music control is allowed;
- which web view is installed and whether protected playback (Widevine) is present;
- the music apps on the tablet;
- for each assistant, whether a well-formed SDK token is on the tablet, whether it
  matches `local/sdk-tokens.env`, whether the tablet is paired, which token it was
  paired with and when the device token was last renewed;
- the install attempts the tablet remembers;
- the most recent lines of the hub's own log, music lines first;
- other apps that are crashing in a loop.

Nothing secret is written. Tokens are compared, never printed, and anything shaped
like a token in the log is blanked.

To record the log while you reproduce something (pairing, a conversation), run:

```
tools/diagnose.sh --watch
```

Reproduce the problem and press Ctrl-C. It writes only the hub's own log, live, to
`../hub-watch.txt` (set `HUB_WATCH_OUT` to change it). SDK tokens are blanked.

`./build.sh --install` also keeps the hub's log for the first 20 minutes after the
install in `../hub-watch.txt`, so a problem you see right after installing can be
read without running anything else. SDK tokens and GitHub tokens are blanked.

`tools/diagnose.sh path/to/app.apk` also tries to install that APK and records the
answer. It is for checking whether an Apple Music APK installs.

If your `adb` is not on the path, set `ADB=/path/to/adb` for any of the scripts.

Read the file before you share it. It lists the tablet's apps and your feed
addresses, but no audio and no messages. See [PRIVACY.md](PRIVACY.md).
