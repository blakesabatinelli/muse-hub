# Changing the hub while it runs

Live updates let a hub pick up new screens and new logic without anyone building
or installing anything. This page is for developers, and for assistants that
have been given push access, on any hub that follows a repository. It describes
what a hub accepts, what it refuses and how it recovers. For the wire-level
detail see "Live updates" in [PROTOCOL.md](PROTOCOL.md).

Live updates are optional and off until a repository and a read-only token are
set on the tablet. Each household chooses its own repository. Nothing is built
into the app. See "Pointing your hubs at your own repository" below.

When a hub follows a branch, it fetches a new commit about a minute after a
push and runs it. Nobody has to build or install anything.

**Who can push is the only gate.** Code in `hubcore/` runs inside the hub's own
process and can do anything the hub can. Give push access only to people, and
assistants, you would trust with the tablet and its tokens.

## What is live

| Path | What it is | How a change lands |
|---|---|---|
| `app/src/main/assets/ui/` | The screens: `index.html`, `style.css`, `app.js` | The page reloads. Nothing else is interrupted. |
| `app/src/main/python/hubcore/` | The hub's logic: commands, state, calls, timers, music, house | The app restarts, once no conversation is running and no timer is ringing or about to. Timers, cards and open views come back. |

Everything else is the kernel and changes only when a person runs
`./build.sh --install` on a computer: the Kotlin under `app/src/main/java`,
the vendored `musegadget`, and `hubboot` (the loader that does all this).
Commits that touch only docs, tests or the kernel do nothing on the tablets.

## Rules a commit must meet

A commit is refused, and never run, when:

- a file in `hubcore/` is not `.py`, or a file in `ui/` is not one of
  `.html .css .js .json .svg .png .jpg .jpeg .webp .woff2 .txt`;
- the two folders together hold more than 400 files or 8 MiB, or one file is over 3 MiB;
- `ui/index.html`, `hubcore/__init__.py` or `hubcore/api.py` is missing;
- any `.py` has a syntax error.

If your change needs something the installed app does not have (a new native
method, a new permission), raise `NEEDS_KERNEL` in `hubcore/__init__.py` above
the hub's `hubboot.KERNEL`. The hubs then wait for an install instead of
running code that would fail: they keep what they have, and say on screen that a
newer version needs a new install. 0.16 did this (kernel 2).

## When a commit breaks the hub

The hub undoes it by itself and goes back to the last good code:

- it raised an error while starting,
- it crashed the app (three launches without getting well),
- or it started, and a minute later it is still not well: the screen has not
  drawn itself, the once-a-second loop that runs timers and everything else has
  stopped, or a step of that loop keeps throwing errors.

The last one catches the quiet mistakes, such as a typo that loads a blank page or
kills the loop on its first round.

You are told in the hub chat: the commit, and one or two lines of why (the
error type, its message and `hubcore/file.py:line`, or what was not well). That commit is never
fetched again. Push a new commit that fixes it; do not force-push the same
one back.

A person can also go back from Settings > Live updates (Previous version,
Factory version). Take that as a "no".

## Working well

- The screen is being rebuilt in steps. Before you change how the hub looks, read
  [redesign/README.md](redesign/README.md), take the next step from its table, and copy its
  drawings. Do not invent a look of your own.
- Read `docs/PROTOCOL.md` first. The screens only draw the `state` the logic
  sends; a new screen feature usually needs both halves, in one commit.
- Run the tests before pushing: `python -m pytest tests -q` for the logic
  (needs `cryptography websockets tzdata pytest`, and a checkout of the Muse
  Gadget SDK for the integration fakes), `node tests/ui/ui.test.js` for the
  screens (needs Playwright). See [DEVELOPING.md](DEVELOPING.md) for the full
  list. They are the only review there is unless you add one.
- What must outlive a restart goes through `hubcore/keep.py`, as timers and cards
  do. Work in the once-a-second loop goes in a step of its own (`Hub.tick`), so
  that an error in it does not take the timers with it.
- Keep commits small and say what changed for the people at the hub in the first
  line of the message: it is shown on the tablet ("Hub updated: ...").
- `hub.update.now` makes the hubs check at once instead of within a minute.
  `hub.status` shows which commit is running under `code`.
- A hub is a shared tablet. Never commit tokens, pairing files or
  anything from `local/`. Never print or send what is in the hub's files
  folder anywhere. The other agent's settings and pairing are not yours to change.
- The reference tablet is a Fire HD 8 from 2020: an old WebView (no `:has`, test
  what you use), a slow CPU, 1280x800, touch only.

## Pointing your hubs at your own repository

A hub follows whatever repository its own `files/live/config.json` names. To
follow your own:

1. Fork this project on GitHub (or push a copy to a repository of your own).
   Keep it private if you like.
2. On GitHub, create a fine-grained personal access token for that one
   repository with **Contents: Read-only** and nothing else. The hub only reads.
3. In `local/sdk-tokens.env` on the computer you build from, add:

   ```
   HUB_REPO_TOKEN=github_pat_...
   HUB_REPO=your-name/your-fork
   HUB_BRANCH=main
   ```

   `HUB_REPO` and `HUB_BRANCH` are optional. Without `HUB_REPO` the script uses
   this checkout's `origin` remote, and the branch defaults to `main`.
4. Run `tools/load-tokens.sh` with the tablet plugged in (`./build.sh --install`
   does it too when the file exists). It writes `files/live/repo_token` and
   `files/live/config.json` on the tablet. The hub starts following within a
   minute.
5. Check Settings, "Live updates". It should say "Following your-name/your-fork
   (main)" and show when it last checked. If it shows a problem, see
   [TROUBLESHOOTING.md](TROUBLESHOOTING.md).

Build with `./build.sh --install --sync`. It commits what is on the computer,
takes in what was pushed, and pushes to `origin`, so that what you install is a
commit the repository has. Clone your own fork before you build, or set
`origin` to it; never use `--sync` with someone else's repository. Without
`--sync` the build does not touch git, and a tablet that follows the
repository keeps that install until the repository moves past it.

A new install always wins over what was live before it: the hub drops back to
the code in the app and forgets the commits it had marked bad.

To stop following, turn off "Follow the repository" in Settings, or delete
`files/live/repo_token` (an uninstall removes everything).
