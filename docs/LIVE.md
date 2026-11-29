# Changing the hub while it runs

For Bob, Pepper and anyone else with push access to this repository.

Every hub follows the `main` branch. About a minute after a push, each tablet
fetches the new commit and runs it. Nobody has to build or install anything.

## What is live

| Path | What it is | How a change lands |
|---|---|---|
| `app/src/main/assets/ui/` | The screens: `index.html`, `style.css`, `app.js` | The page reloads. Nothing else is interrupted. |
| `app/src/main/python/hubcore/` | The hub's logic: commands, state, calls, music, house | The app restarts, once no conversation is running. |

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
running code that would fail.

## When a commit breaks the hub

The hub undoes it by itself and goes back to the last good code:

- it raised an error while starting,
- it crashed the app (three launches without getting healthy),
- or it started but the screen never loaded within a minute.

You are told in the hub chat: the commit, and one or two lines of why (the
error type, its message and `hubcore/file.py:line`). That commit is never
fetched again. Push a new commit that fixes it; do not force-push the same
one back.

A person can also go back from Settings > Live updates (Previous version,
Factory version). Take that as a "no".

## Working well

- Read `docs/PROTOCOL.md` first. The screens only draw the `state` the logic
  sends; a new screen feature usually needs both halves, in one commit.
- Run the tests before pushing: `python -m pytest tests -q` for the logic
  (needs `cryptography websockets tzdata pytest`), `node tests/ui/ui.test.js`
  for the screens (needs Playwright). They are the only review there is.
- Keep commits small and say what changed for the family in the first line of
  the message: it is shown on the tablet ("Hub updated: ...").
- `hub.update.now` makes the hubs check at once instead of within a minute.
  `hub.status` shows which commit is running under `code`.
- This is a shared family tablet. Never commit tokens, pairing files or
  anything from `local/`. Never print or send what is in the hub's files
  folder anywhere. The other agent's settings and pairing are not yours to change.
- The tablet is a Fire HD 8 from 2020: an old WebView (no `:has`, test what
  you use), a slow CPU, 1280x800, touch only.
