# Privacy

This page says what Muse Hub keeps on the tablet, what it sends away and to whom,
and how to erase it. It describes what the code does. It is not a legal document.

The short version: the hub is a screen and a microphone in a shared room. Nothing is
sent to Muse until a conversation starts. The hub has no server of its own, no
account system and no usage tracking of its own.

## What stays on the tablet

- **Waiting for a wake phrase.** While the hub is idle, microphone audio goes only to
  a small speech recognizer that runs on the tablet. It listens for the wake
  phrases and nothing else, and it sends nothing anywhere. The recognizer's model is
  part of the app. So that a question can follow the name without a pause, the last
  8 seconds of sound stay in the tablet's working memory, where new sound overwrites
  them all the time. They are never written to storage. When a wake phrase is heard,
  only what was said from the end of the phrase on is used (the end of the name can be
  in it). Otherwise they are gone 8 seconds later.
- **Everything the hub stores** (see below) lives in the app's own private storage
  on the tablet. The app switches off Android's cloud backup for itself, so its
  files are not copied to a backup.
- **The screens** (clock, calendar, cards) are drawn on the tablet from data the hub
  already holds.

## What goes to Muse, and when

Muse is the service behind your assistants. The hub is a Muse "gadget": a device
that is paired to an assistant. Each assistant is a separate pairing to that
person's Muse account.

- **While paired and idle.** The hub keeps two connections to Muse for each paired
  assistant: one for its commands and messages, and one for conversations, so that
  one can start without a wait. No audio is sent over either.
- **During a conversation.** Once a conversation starts (wake phrase, tapping an
  assistant, or accepting an assistant's request), the microphone audio is streamed
  to that assistant's Muse VM until the conversation ends. After a wake phrase that
  begins with what you said right after the phrase. The assistant's voice
  and the words it speaks come back. The audio stops when the conversation ends,
  after a few seconds of silence, or when you tap **End**.
- **Notes from the hub to the assistant.** The hub also sends short text messages to
  the assistant in its own side chat in Muse: a card button you tapped, a
  checklist item you ticked, a house device you tapped, a request for the owner's
  calendar, a request to refresh a Home tile or to list the house, and so on. Each
  of these costs the assistant a turn. Conversations at the hub go to this separate
  hub chat, not to the account's main chat. If Muse will not open the hub chat, that one
  conversation goes to the main chat, and the screen says so. Settings shows "main
  chat" on an assistant while it has no hub chat at all.
- **A photo, if the camera is on.** See [The camera](#the-camera).
- **What the assistant does with it.** What Muse and the assistant do with your
  audio and messages is governed by Muse's own terms and privacy policy, not by this
  project. Read them. The hub only decides when audio starts and stops.

The hub names itself to Muse as a device model called "Fire HD 8 Kitchen Hub".
That name appears in the Muse app.

## Other services the hub talks to

The hub contacts these when it needs them. Each one can see the tablet's network
address and the request itself.

| Service | When | What it receives |
|---|---|---|
| **Open-Meteo** (open-meteo.com) | Every 15 minutes, for the weather. Once, when you type a place name without coordinates (their geocoder). | The latitude and longitude of your location, or the place name you typed. |
| **News feeds** | Every 10 minutes. A new install comes with a list of public news and tech feeds (NPR, BBC, PBS, CBS, The New York Times, TechCrunch, Engadget, The Verge, Ars Technica, MarketWatch, Fortune, CNBC, Variety, Deadline). | A request for each feed address in Settings. The hub identifies itself as "MuseHub". Edit the list in Settings. |
| **Calendar links** | Every 10 minutes, for each private iCal link you added. | A request for that link. Whoever runs the calendar service sees it. |
| **Article pages** | Only when you tap a headline. | The publisher's own page loads in a web view, with whatever that page loads (ads, trackers, cookies). |
| **Apple** (music.apple.com) | When you use the Music page. The web player stays loaded in the background. | Whatever Apple's page normally receives, including your Apple sign-in, and what you play. |
| **GitHub** (api.github.com) | Every minute, only if you turned on live updates. | A read-only token and the name of the repository you follow. |

The hub itself needs no API keys. Nothing is sent to the people who made the app.

## The camera

The camera is **off** for every assistant until someone turns it on in Settings
(**Permissions**, **Use the camera**).

When it is on, that assistant may take **one still photo** whenever it decides to,
without being asked in that moment. It takes the front camera unless it asks for the
back. There is no video. The photo is a JPEG of at most 1280 pixels on the long
side. It is sent to that assistant in its Muse chat. That means it **leaves the
tablet** and goes to Muse. The hub does not keep the photo.

Limits: one photo every 8 seconds at most, 30 an hour at most.

The tablet has no camera light, so the screen shows it. From the moment a photo is
asked for until about four seconds after it was taken, a notice above everything,
including the night view and a conversation, says "<name> is looking through the
camera", with the assistant's stated reason under it. It cannot be dismissed. Each
photo also leaves a line on the Cards page for 24 hours.

Before you turn it on:

- Tell everyone who lives in or visits the room that a camera is there and that an
  assistant may use it.
- A person in the picture may not be the owner of the assistant, and may not have
  agreed to anything.
- The notice tells you after the fact. It does not ask first.
- You can turn it off again at any time. It is a switch for each assistant.

## What is stored on the tablet

All of it is in the app's private storage.

| What | Where it comes from | Notes |
|---|---|---|
| **SDK tokens**, one per assistant | You | Stored as a file only the app can read. Never shown again in Settings (it only says "Token saved"). |
| **Pairings**, one per assistant (a device identity and the device token Muse gave the hub) | Pairing | **Unpair** deletes the pairing. It does not delete the SDK token. |
| **Settings**: assistant names, wake phrases and colors, permissions, location, units, calendar links, news feeds, night hours | You | Calendar links are private addresses. Treat the settings file like a password. |
| **Agent calendar cache** | The assistants | The events an assistant sent, so the screen is not empty after a restart. Deleted when you unpair or pair again. |
| **Designs** (the one in force and the last ten) | The assistants | |
| **Home tiles and the house list** | The assistants | Device names and states an assistant reported. |
| **Timers, cards and open views** | The assistants | So they are still there after a restart or a power cut. Each is erased when it expires, is dismissed or stopped, or when you unpair its assistant. What an assistant said in a conversation is not among them. |
| **Hub chat identifiers** | The hub | So the same Muse chat is reused. |
| **Live update files** | You | A read-only GitHub token and the repository name, only if you set them. |
| **The Apple sign-in** | You | The web player's cookies live in the app's web view storage. |

What an assistant says in a conversation is on screen while it speaks, and as a card for
half an hour. Neither is written to storage. Sound never is.

### Erasing it

- **One assistant:** in Settings, **Unpair** (tap twice), and remove the device in the
  Muse app. To delete its token, uninstall the app, or delete the file on a debug
  build over USB. Revoke the token at gadgets.muse.ai too.
- **Calendar links and feeds:** delete the rows in Settings and press **Save**.
- **Camera:** turn the switch off.
- **Apple:** sign out of Apple Music in the web player, or use your Apple account to
  remove the session.
- **Everything:** uninstall the app. Android removes its private storage with it,
  including tokens, pairings, settings and the Apple sign-in. You can also clear the
  app's data in Android's app settings.

Also revoke the SDK tokens at gadgets.muse.ai when you stop using the hub. Removing
the app does not do that for you.

## Logs

The hub writes a log that is readable over USB debugging. It records events,
timings, lengths and error types, such as "reply finished (120 characters)" and
"Muse refused the hub chat (HTTP 409)". It is written not to contain what was said,
what the assistants replied, the text of messages to the assistants, or tokens.

When you collect a log with the project's scripts, they blank anything shaped like a
token before writing it:

- `./build.sh --install` keeps the log for the first 20 minutes in `../hub-watch.txt`
  and replaces SDK tokens (`mgst_...`) and GitHub tokens with `<hidden>`.
- `tools/diagnose.sh` writes `../hub-diagnose.txt`. SDK tokens are compared and never
  printed (it shows only the first twelve characters, which gadgets.muse.ai itself
  lists for each token), and anything token-shaped in the log is blanked.
- `tools/diagnose.sh --watch` records the hub's own log live to `../hub-watch.txt`
  and blanks SDK tokens.

Look at a file before you send it to anyone. It does contain the tablet model, the
installed music apps, timings and the names of your feeds.

## The shared household

The hub sits in a room. Several people use it, and whoever is speaking may not be
the owner of the assistant they are speaking to.

- An assistant that hears a request cannot tell who made it. Assistants are told to
  avoid private material (messages, finances, health, work) unless the person asking
  is clearly the owner. That is an instruction to the assistant, not a guarantee.
- What an assistant shows on the screen is visible to everyone in the room. Cards,
  views and calendar events are read across the room.
- The calendar of each assistant's owner is shown to everyone who sees the screen,
  if that assistant's calendar is switched on. Each owner can ask for it to be
  switched off (**Show <name>'s calendar**).
- Calendar requests reach the owner's phone as notifications.
- Two assistants from two accounts share one screen. A card one leaves can be read
  by the person who uses the other, and an assistant can leave a card for the other.
- Anyone who can touch the tablet can open Settings, change what the assistants may
  do and turn the camera on. There is no lock on Settings. (Settings never shows a
  token that was saved.)

Decide together, as a household, which assistants are allowed to do what, and
whose calendars appear. Settings, **Permissions** is where you switch powers off
for each assistant.
