"""Choosing the code to run, falling back when it does not work, and the health
check. See "Live updates" in docs/PROTOCOL.md.

``hubcore`` is imported only by name at call time, never at module import time.
Durations are module constants so tests can shrink them; the clock and sleep are
injected so tests never wait.
"""

from __future__ import annotations

import importlib
import json
import logging
import os
import shutil
import sys
import threading
import time
import traceback
from pathlib import Path

from . import fetch, store, tree, trust

log = logging.getLogger("hubboot")

KERNEL = 2                  # 2: the current Muse SDK, one microphone that never closes, api.health() (0.16)
HEALTHY_S = 30              # started, well (see _ailment), and this long since start
READY_START_S = 60          # not well this long after a restart: undo
READY_RELOAD_S = 30         # ... or this long after a screen reload
BEAT_S = 10                 # the hub's own loop turns every second; quiet for this long, it has stopped
HUNG_S = 120                # and after this long the app is started again, whatever code it runs
HUNG_AGAIN_S = 300          # when that restart did not happen, it is tried again after this long
BOOT_LIMIT = 3              # the third launch of a bundle that never became healthy marks it bad
FIRST_CHECK_S = 20
CHECK_EVERY_S = 60
BUSY_WAIT_S = 1800          # a restart waits this long for a conversation or a ringing timer
BUSY_POLL_S = 2
HEALTH_TICK_S = 1.0
FACTORY_API = "hubcore.api"


def built_stamp() -> dict:
    """What build.sh wrote into hubboot/_built.py. Empty when the file is absent (unknown)."""
    try:
        from . import _built
    except ImportError:
        return {}
    return {"hubcore_hash": getattr(_built, "HUBCORE_HASH", None), "ui_hash": getattr(_built, "UI_HASH", None),
            "apk": getattr(_built, "APK", "") or "",
            # The commit the installed app was built from, and whether the build had changes no commit holds.
            "git_head": getattr(_built, "GIT_HEAD", "") or "", "dirty": bool(getattr(_built, "DIRTY", False))}


def _one_line(text, limit: int) -> str:
    return " ".join(str(text).split())[:limit]


def _inside(filename: str, root: Path) -> str:
    """The path of ``filename`` relative to the bundle, or "" when it is not inside it."""
    try:
        full = os.path.abspath(filename)
        base = os.path.abspath(root)
    except (TypeError, ValueError):
        return ""
    if not full.startswith(base + os.sep):
        return ""
    return full[len(base) + 1:].replace(os.sep, "/")


def why_failed(exc: BaseException, root: Path) -> str:
    """Exception type, message and the innermost frame inside the bundle. Never source lines."""
    try:
        message = _one_line(exc, 200)
    except Exception:
        message = ""
    text = f"{type(exc).__name__}: {message}" if message else type(exc).__name__
    place = ""
    for frame in reversed(traceback.extract_tb(exc.__traceback__)):
        rel = _inside(frame.filename, root)
        if rel:
            place = f"{rel}:{frame.lineno}"
            break
    if not place and isinstance(exc, SyntaxError) and exc.filename:
        rel = _inside(exc.filename, root)
        if rel:
            place = f"{rel}:{exc.lineno or 0}"
    return f"{text} ({place})" if place else text


class Runtime:
    def __init__(self, files_dir, import_dir, timezone, native, *, clock=None, sleep=None, wall=None,
                 net=None, busy=None, threads=True) -> None:
        self.files_dir, self.import_dir, self.timezone, self.native = files_dir, import_dir, timezone, native
        self.live = Path(files_dir) / "live"
        self.bundles = self.live / "bundles"
        self.store = store.Store(self.live)
        self.lock = self.store.lock
        self.stopped = threading.Event()
        self.wake = threading.Event()
        self.clock = clock or time.monotonic
        self.sleep = sleep or self.stopped.wait
        self.wall = wall or time.time
        self.net = net or self._real_net
        self.busy = busy or self._busy
        self.use_threads = threads
        self.threads: list[threading.Thread] = []
        self.restart_thread: threading.Thread | None = None
        self.restarting = False
        self.checking = threading.Lock()
        self._ctx = None
        self.repo, self.branch = "", ""
        self.problem = ""
        # The code running now. ``run_sha`` is what status() reports; ``import_sha`` is the bundle
        # whose directory is on sys.path (it must never be deleted while it is); ``ui_sha`` is the
        # bundle the screens come from. None means the factory code and the built-in screens.
        self.run_sha: str | None = None
        self.import_sha: str | None = None
        self.ui_sha: str | None = None
        self.run_hubcore: str | None = None
        self.run_ui: str | None = None
        self.started_at: float | None = None
        self.ready_at: float | None = None
        self.hung_at: float | None = None       # when the app was last restarted because it hung
        self.kind = "start"
        self._hash_cache: dict[str, dict] = {}

    # -- Small things ---------------------------------------------------------------

    def _real_net(self, url, token, etag="", dest=None):
        if self._ctx is None:
            self._ctx = trust.ssl_context(self.live)
        limit = fetch.MAX_DOWNLOAD if dest is not None else fetch.MAX_JSON
        return fetch.http_get(url, token, etag, dest, self._ctx, limit)

    @staticmethod
    def _busy() -> bool:
        api = sys.modules.get(FACTORY_API)
        fn = getattr(api, "busy", None)
        if fn is None:
            return False
        try:
            return bool(fn())
        except Exception:
            return False

    def bundle_dir(self, sha: str) -> Path:
        return self.bundles / sha

    def bundle_ok(self, sha) -> bool:
        if not store.is_sha(sha):
            return False
        root = self.bundles / sha
        return (root / "hubcore" / "api.py").is_file() and (root / "ui" / "index.html").is_file()

    def hashes_of(self, sha: str | None) -> dict:
        """{"hubcore_hash", "ui_hash"} of a bundle (from its meta.json), or of the factory code."""
        if sha is None:
            built = built_stamp()
            return {"hubcore_hash": built.get("hubcore_hash"), "ui_hash": built.get("ui_hash")}
        if sha not in self._hash_cache:
            root = self.bundles / sha
            try:
                meta = json.loads((root / "meta.json").read_text(encoding="utf-8"))
                found = {key: meta[key] for key in ("hubcore_hash", "ui_hash") if isinstance(meta.get(key), str)}
            except (OSError, ValueError, AttributeError):
                found = {}
            if len(found) != 2:
                found = {"hubcore_hash": tree.tree_hash(root / "hubcore", tree.HUBCORE_EXTS),
                         "ui_hash": tree.tree_hash(root / "ui", tree.UI_EXTS)}
            self._hash_cache[sha] = found
        return self._hash_cache[sha]

    def ui_root_of(self, sha: str | None) -> str:
        return str(self.bundles / sha / "ui") if sha else ""

    def set_running(self, sha: str | None) -> None:
        with self.lock:
            h = self.hashes_of(sha)
            self.run_sha = self.import_sha = self.ui_sha = sha
            self.run_hubcore, self.run_ui = h["hubcore_hash"], h["ui_hash"]

    def refresh_config(self) -> bool:
        """Read config and token. Returns True when live updates are set up."""
        repo, branch = store.read_config(self.live)
        configured = bool(repo and store.read_token(self.live))
        with self.lock:
            self.repo, self.branch = repo, branch
            if not configured:
                self.problem = "no_token"
            elif self.problem == "no_token":
                self.problem = ""
        return configured

    def set_problem(self, problem: str, checked: bool = True) -> None:
        with self.lock:
            self.problem = problem
            if checked:
                self.store.data["checked_ms"] = int(self.wall() * 1000)
            self.store.save()

    # -- Choosing and starting code -------------------------------------------------------

    def start(self) -> str:
        st = self.store
        with self.lock:
            st.load()
            d = st.data
            apk = built_stamp().get("apk") or ""
            if apk != d["apk"]:
                # A new install always wins over what was live before it.
                d.update(current=None, previous=None, trying=None, boots=0, bad=[], etag="", apk=apk)
            if d["trying"]:
                d["boots"] += 1
                st.save()                       # before anything is imported: a crash still counts
                if d["boots"] >= BOOT_LIMIT:
                    st.undo(d["trying"], "kept crashing the hub")
                    log.warning("a live bundle kept crashing the hub and was undone")
            st.save()
        self.refresh_config()
        problem, tried = "", set()
        for attempt in range(3):
            sha = None if attempt == 2 else self._candidate(tried)
            if sha is None:
                problem = self._start_factory()
                break
            ok, why = self._start_bundle(sha)
            if ok:
                problem = ""
                break
            tried.add(sha)
            with self.lock:
                st.undo(sha, why)
                st.save()
            log.warning("live bundle %s did not start and was undone", sha[:7])
        with self.lock:
            self._normalize()
            self.started_at = self.clock()
            st.save()
        self.prune(stale_tmp=True)
        if self.use_threads:
            self._spawn("hubboot-health", self._health_loop)
            self._spawn("hubboot-update", self._update_loop)
        return problem

    def _candidate(self, tried: set) -> str | None:
        """The bundle to try next, or None for the factory code. At first only what the state says to
        run (``trying``, else ``current``); after a failure in this start, the earlier ones too."""
        with self.lock:
            d = self.store.data
            for key in (("trying", "current", "previous") if tried else ("trying", "current")):
                sha = d[key]
                if sha is None or sha in tried:
                    continue
                if sha in d["bad"] or not self.bundle_ok(sha):
                    d[key] = None               # its files are gone or it is bad: forget it
                    continue
                return sha
        return None

    def _normalize(self) -> None:
        """The state names what is running: a healthy bundle is ``current``, the factory is no bundle.
        Whatever was ``trying`` is either running (and stays so) or has been undone by now."""
        d = self.store.data
        sha = self.run_sha
        if sha is None:
            d["current"], d["trying"], d["boots"] = None, None, 0
        elif sha != d["trying"]:
            d["current"] = sha
            if d["previous"] == sha:
                d["previous"] = None

    def _set_path(self, sha: str | None) -> None:
        keep = self.bundles
        sys.path[:] = [p for p in sys.path if not (isinstance(p, str) and Path(p).parent == keep)]
        if sha is not None:
            sys.path.insert(0, str(self.bundles / sha))
        importlib.invalidate_caches()

    @staticmethod
    def _purge() -> None:
        for name in [n for n in sys.modules if n == "hubcore" or n.startswith("hubcore.")]:
            del sys.modules[name]
        importlib.invalidate_caches()

    def _start_bundle(self, sha: str) -> tuple[bool, str]:
        self._set_path(sha)
        self._purge()
        self.set_running(sha)
        try:
            api = importlib.import_module(FACTORY_API)
            result = api.start(self.files_dir, self.import_dir, self.timezone, self.native)
            problem = result if isinstance(result, str) else ""
        except (Exception, SystemExit) as exc:
            self._abandon()
            return False, why_failed(exc, self.bundles / sha)
        if problem:
            self._abandon()
            return False, "the hub reported: " + _one_line(problem, 200)
        return True, ""

    def _abandon(self) -> None:
        api = sys.modules.get(FACTORY_API)
        stop = getattr(api, "stop", None)
        if stop is not None:
            try:
                stop()
            except Exception:
                log.warning("stopping the failed code raised an error")
        self._set_path(None)
        self._purge()
        self.set_running(None)

    def _start_factory(self) -> str:
        self._set_path(None)
        self._purge()                           # whatever was imported before is not necessarily the built-in code
        self.set_running(None)
        try:
            api = importlib.import_module(FACTORY_API)
            result = api.start(self.files_dir, self.import_dir, self.timezone, self.native)
            return result if isinstance(result, str) else ""
        except (Exception, SystemExit) as exc:
            log.exception("the built-in hub code did not start")
            return f"The hub could not start: {type(exc).__name__}"

    # -- Health -------------------------------------------------------------------------------

    def ui_ready(self) -> None:
        with self.lock:
            if self.ready_at is None:
                self.ready_at = self.clock()

    def _report(self):
        """What the running code says about itself: a dict, None when nothing runs, the exception type's
        name when asking failed, and "old" for code from before it could be asked (kernel 1)."""
        ask = getattr(sys.modules.get(FACTORY_API), "health", None)
        if ask is None:
            return "old"
        try:
            report = ask()
        except Exception as exc:
            return type(exc).__name__
        return report if isinstance(report, dict) else None

    @staticmethod
    def _seconds(report: dict, key: str) -> float:
        value = report.get(key)
        return float(value) if isinstance(value, (int, float)) and not isinstance(value, bool) else float("inf")

    def _ailment(self, age: float) -> str:
        """What is wrong with the code that started ``age`` seconds ago, "" when nothing is.

        Loading a page proves little: a typo can leave the page blank, or kill the loop that runs
        timers, and the page still loads. So the hub is asked whether its loop is turning without
        errors, and whether the screen has said that it drew itself since this code (or this page) came up.
        """
        report = self._report()
        if report == "old":
            return ""
        if not isinstance(report, dict):
            return "the hub's logic did not answer" + (f" ({report})" if report else "")
        if self._seconds(report, "beat") > BEAT_S:
            return "the hub's logic stopped running"
        failing = report.get("failing")
        if isinstance(failing, (list, tuple)) and failing:
            return "it keeps failing at: " + _one_line(", ".join(str(name) for name in failing), 120)
        if self._seconds(report, "drawn") > age:
            return "the screen stayed blank"
        return ""

    def _revive(self) -> None:
        """The hub's loop has not turned for two minutes: nothing works, timers included. Start the app again."""
        report = self._report()
        with self.lock:
            now = self.clock()
            if (not isinstance(report, dict) or self.started_at is None or self.restarting
                    or now - self.started_at < HUNG_S or self._seconds(report, "beat") < HUNG_S
                    or (self.hung_at is not None and now - self.hung_at < HUNG_AGAIN_S)):
                return
            self.hung_at = now
        log.error("the hub's logic stopped running; starting the app again")
        try:
            self.native.liveRestart()
        except Exception as exc:
            log.warning("the restart failed (%s)", type(exc).__name__)

    def health_tick(self) -> None:
        with self.lock:
            trying, started = self.store.data["trying"], self.started_at
            on_trial = bool(trying) and self.run_sha == trying and started is not None and not self.restarting
            age = self.clock() - started if started is not None else 0.0
        if not on_trial:
            self._revive()
            return
        ailment = self._ailment(age)            # asked without the lock: this is the new code answering
        action = None
        with self.lock:
            if self.store.data["trying"] != trying or self.started_at != started or self.restarting:
                return
            what = "a screen reload" if self.kind == "reload" else "the restart"
            window = READY_RELOAD_S if self.kind == "reload" else READY_START_S
            if self.ready_at is not None and not ailment:
                if age >= HEALTHY_S:
                    self._promote(trying)
            elif age >= window:
                why = (f"the screen did not load within {window} seconds of {what}" if self.ready_at is None
                       else f"{ailment} ({window} seconds after {what})")
                log.warning("live bundle %s is not well: %s", trying[:7], why)
                action = self._undo_trying(trying, why)
        self.run_action(action)

    def _promote(self, sha: str) -> None:
        d = self.store.data
        if d["current"] and d["current"] != sha:
            d["previous"] = d["current"]
        d["current"], d["trying"], d["boots"] = sha, None, 0
        self.store.save()
        self.prune()
        log.info("live bundle %s is healthy", sha[:7])

    def _undo_trying(self, sha: str, why: str):
        """Lock held. Mark the trying bundle bad and plan the way back to the code before it."""
        d = self.store.data
        self.store.undo(sha, why)
        target = d["current"] if d["current"] and self.bundle_ok(d["current"]) else None
        d["current"] = target
        self.store.save()
        return self.plan(target)

    # -- Moving between code ------------------------------------------------------------------

    def plan(self, target: str | None, trying: bool = False):
        """Lock held. Decide how to get to ``target`` (a bundle sha, or None for the factory code):
        ("reload", root) when only the screens differ, ("restart",) when the logic differs,
        None when nothing differs. The running record moves with a reload."""
        h = self.hashes_of(target)
        if self.run_hubcore is not None and h["hubcore_hash"] == self.run_hubcore:
            same_ui = self.run_ui is not None and h["ui_hash"] == self.run_ui
            self.run_sha, self.ui_sha, self.run_ui = target, target, h["ui_hash"]
            if trying:
                self.started_at, self.ready_at, self.kind = self.clock(), None, "reload"
            return None if same_ui and not trying else ("reload", self.ui_root_of(target))
        return ("restart",)

    def run_action(self, action) -> None:
        """Outside the lock: the native call, or a restart that waits for the room to be quiet."""
        if not action:
            return
        if action[0] == "reload":
            try:
                self.native.liveReloadUi(action[1])
            except Exception as exc:
                log.warning("the screen reload failed (%s)", type(exc).__name__)
        elif action[0] == "restart":
            self.restart()

    def restart(self) -> None:
        with self.lock:
            if self.restart_thread is not None and self.restart_thread.is_alive():
                return
            self.restarting = True
            self.restart_thread = threading.Thread(target=self._restart_when_quiet, name="hubboot-restart", daemon=True)
            self.restart_thread.start()

    def _restart_when_quiet(self) -> None:
        began = self.clock()
        while self.busy() and self.clock() - began < BUSY_WAIT_S and not self.stopped.is_set():
            self.sleep(BUSY_POLL_S)
        if self.stopped.is_set():
            return
        try:
            self.native.liveRestart()
        except Exception as exc:
            log.warning("the restart failed (%s)", type(exc).__name__)
        finally:
            with self.lock:
                self.restarting = False

    def earlier(self):
        """(found, sha): where "previous" goes. Lock held. sha None means the factory code."""
        d = self.store.data
        if self.run_sha is not None and self.run_sha == d["trying"]:
            cur = d["current"]
            return True, (cur if cur and self.bundle_ok(cur) else None)
        prev = d["previous"]
        if prev and self.bundle_ok(prev):
            return True, prev
        return False, None

    def request(self, action) -> None:
        if action == "check":
            self.wake.set()
        elif action in ("enable", "disable"):
            with self.lock:
                self.store.data["enabled"] = action == "enable"
                self.store.save()
            if action == "enable":
                self.wake.set()
        elif action in ("previous", "factory"):
            self._revert(action)

    def _revert(self, action: str) -> None:
        with self.lock:
            d, running = self.store.data, self.run_sha
            if action == "factory":
                target = None
                if running is None and d["current"] is None and d["trying"] is None:
                    return
            else:
                found, target = self.earlier()
                if not found:
                    return
            if running is not None:
                self.store.mark_bad(running)    # not fetched again; not reported as undone
            if target is None:
                d["current"] = None
            else:
                d["current"] = target
                if d["previous"] == target:
                    d["previous"] = None
            d["trying"], d["boots"] = None, 0
            self.store.save()
            action_plan = self.plan(target)
        log.info("went back to %s on request", "the built-in code" if target is None else target[:7])
        self.run_action(action_plan)

    # -- Housekeeping -------------------------------------------------------------------------

    def prune(self, stale_tmp: bool = False) -> None:
        with self.lock:
            d = self.store.data
            keep = {d["current"], d["previous"], d["trying"], self.import_sha, self.ui_sha} - {None}
        try:
            children = list(self.bundles.iterdir())
        except OSError:
            return
        for child in children:
            if child.name in keep or (child.name.startswith(".tmp-") and not stale_tmp):
                continue
            shutil.rmtree(child, ignore_errors=True) if child.is_dir() else child.unlink(missing_ok=True)

    def status(self) -> dict:
        with self.lock:
            d = self.store.data
            sha = self.run_sha
            about = self.store.about(sha) if sha else {"message": "", "author": "", "at_ms": 0}
            found, target = self.earlier()
            last = d["last_bad"]
            return {
                "enabled": d["enabled"], "repo": self.repo, "branch": self.branch,
                "state": "factory" if sha is None else ("trying" if sha == d["trying"] else "live"),
                "sha": sha or "", "message": about["message"], "author": about["author"], "at_ms": about["at_ms"],
                "previous": bool(found and target),
                "checked_ms": d["checked_ms"], "problem": self.problem,
                "last_bad": ({key: last[key] for key in ("sha", "message", "author", "why")} if last else None),
            }

    def ui_root(self) -> str:
        with self.lock:
            return self.ui_root_of(self.ui_sha)

    # -- Threads ------------------------------------------------------------------------------

    def _spawn(self, name, target) -> None:
        thread = threading.Thread(target=target, name=name, daemon=True)
        thread.start()
        self.threads.append(thread)

    def _health_loop(self) -> None:
        while not self.stopped.is_set():
            self.sleep(HEALTH_TICK_S)
            try:
                self.health_tick()
            except Exception as exc:
                log.warning("health check failed (%s)", type(exc).__name__)

    def _update_loop(self) -> None:
        from . import update
        wait = FIRST_CHECK_S
        while not self.stopped.is_set():
            self.wake.wait(wait)
            if self.stopped.is_set():
                break
            self.wake.clear()
            try:
                update.check(self)
            except Exception as exc:
                log.warning("update check failed (%s)", type(exc).__name__)
            wait = CHECK_EVERY_S

    def stop(self) -> None:
        self.stopped.set()
        self.wake.set()
        for thread in self.threads:
            if thread is not threading.current_thread():
                thread.join(2)
        api = sys.modules.get(FACTORY_API)
        stop = getattr(api, "stop", None)
        if stop is not None:
            try:
                stop()
            except Exception:
                log.warning("stopping the hub raised an error")
