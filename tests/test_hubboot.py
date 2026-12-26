"""Live updates: hubboot (the kernel loader) with real files and a fake network, and the hub's side of it."""

import io
import json
import logging
import stat
import sys
import threading
import types
import urllib.error
import urllib.request
import zipfile
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

import pytest

import hubboot
from hubboot import boot, fetch, store, tree, update
from hubcore import api as api_module, core as core_module
from musegadget import config
from test_control import boot as boot_hub, call, events, ui
from test_agent_calendar import connect
from test_core import run, settle

APP_PYTHON = (Path(__file__).resolve().parent.parent / "app/src/main/python").resolve()
A, B, C, D = "a" * 40, "b" * 40, "c" * 40, "d" * 40
TOKEN = "ghp_" + "S3cr3tT0k3n" * 3
SECRET_LINE = "SECRET_SOURCE_LINE = 'do not leak this'"
NOW = 1_700_000_000.0


# -- Scaffolding: a fake factory hubcore, bundles on disk, a clock and a network ---------------------

def api_source(tag, problem="", body=""):
    """A tiny hubcore/api.py: records that it ran (and the boots count on disk at that moment)."""
    return (
        "import sys\n"
        "LOG = sys.modules['hb_log']\n"
        f"{body}"
        "def start(files_dir, import_dir, timezone, native):\n"
        "    import json, pathlib\n"
        "    boots = json.loads((pathlib.Path(files_dir) / 'live' / 'state.json').read_text())['boots']\n"
        f"    LOG.calls.append(('start', {tag!r}, boots))\n"
        f"    return {problem!r}\n"
        "def stop():\n"
        f"    LOG.calls.append(('stop', {tag!r}))\n"
        "def busy():\n"
        "    return LOG.busy\n"
        "def health():\n"
        "    return LOG.health\n")


def well(**changes):
    """What a hub that is fine says of itself: its loop turned just now and the screen drew just now."""
    return {"beat": 0.4, "drawn": 0.5, "failing": [], **changes}


def bundle_files(tag, ui_text="<html>1</html>", api=None, init="NEEDS_KERNEL = 1\n"):
    return {"hubcore/__init__.py": init, "hubcore/api.py": api if api is not None else api_source(tag),
            "ui/index.html": ui_text}


def hashes_of(files):
    return fetch.hashes({k: (v.encode() if isinstance(v, str) else v) for k, v in files.items()})


def repo_files(files):
    """The same files as they sit in the repository, with things the hub must ignore beside them."""
    out = {("app/src/main/python/" if k.startswith("hubcore/") else "app/src/main/assets/") + k: v
           for k, v in files.items()}
    out["app/src/main/java/home/musehub/Kernel.kt"] = "kotlin is kernel"
    out["app/src/main/python/musegadget/x.py"] = "def (:"        # not live, never compiled
    out["README.md"] = "ignored"
    return out


def make_zip(files, top="o-r-abc1234", extra=()):
    buffer = io.BytesIO()
    with zipfile.ZipFile(buffer, "w", zipfile.ZIP_DEFLATED) as archive:
        for path, data in files.items():
            archive.writestr(f"{top}/{path}", data)
        for name, data, mode in extra:
            info = zipfile.ZipInfo(name)
            info.external_attr = mode << 16
            archive.writestr(info, data)
    return buffer.getvalue()


def put_bundle(files_dir, sha, tag, **kw):
    files = bundle_files(tag, **kw)
    root = Path(files_dir) / "live" / "bundles" / sha
    for key, data in files.items():
        (root / key).parent.mkdir(parents=True, exist_ok=True)
        (root / key).write_text(data, encoding="utf-8")
    (root / "meta.json").write_text(json.dumps(hashes_of(files)))
    return files


def write_state(files_dir, **fields):
    live = Path(files_dir) / "live"
    live.mkdir(parents=True, exist_ok=True)
    (live / "state.json").write_text(json.dumps({**store.blank(), **fields}))


def read_state(files_dir):
    return json.loads((Path(files_dir) / "live" / "state.json").read_text())


def configure(files_dir, token=TOKEN, repo="o/r", branch="main"):
    live = Path(files_dir) / "live"
    live.mkdir(parents=True, exist_ok=True)
    if repo:
        (live / "config.json").write_text(json.dumps({"repo": repo, "branch": branch}))
    if token:
        (live / "repo_token").write_text(token)


class Clock:
    def __init__(self):
        self.now = 1000.0
        self.sleeps = []

    def __call__(self):
        return self.now

    def sleep(self, seconds):
        self.sleeps.append(seconds)
        self.now += seconds


class Net:
    """GitHub, as far as the updater can tell."""

    def __init__(self):
        self.calls = []
        self.head = {"sha": A, "message": "Bigger clock on Home\n\nlonger text", "author": "Bob",
                     "date": "2026-11-29T10:11:12Z"}
        self.etag = 'W/"1"'
        self.zip = b""
        self.commit_status = 200
        self.zip_status = 200
        self.error = None

    def commits(self):
        return [c for c in self.calls if "/commits/" in c[0]]

    def zipballs(self):
        return [c for c in self.calls if "/zipball/" in c[0]]

    def __call__(self, url, token, etag="", dest=None):
        self.calls.append((url, token, etag))
        if self.error is not None:
            raise self.error
        if "/commits/" in url:
            if self.commit_status != 200:
                return self.commit_status, {}, b""
            if etag and etag == self.etag:
                return 304, {}, b""
            body = {"sha": self.head["sha"], "commit": {
                "message": self.head["message"], "author": {"name": self.head["author"], "date": self.head["date"]}}}
            return 200, {"etag": self.etag}, json.dumps(body).encode()
        if self.zip_status != 200:
            return self.zip_status, {}, b""
        Path(dest).write_bytes(self.zip)
        return 200, {}, b""


@pytest.fixture
def box(tmp_path, monkeypatch):
    """A sandbox for tests that import a (fake) hubcore: the real one is set aside and put back."""
    logs = types.ModuleType("hb_log")
    logs.calls, logs.busy, logs.health = [], False, well()
    monkeypatch.setitem(sys.modules, "hb_log", logs)
    factory = tmp_path / "factory"
    (factory / "hubcore").mkdir(parents=True)
    (factory / "hubcore" / "__init__.py").write_text("")
    (factory / "hubcore" / "api.py").write_text(api_source("factory"))
    saved = {k: v for k, v in sys.modules.items() if k == "hubcore" or k.startswith("hubcore.")}
    for name in saved:
        del sys.modules[name]
    others = [p for p in sys.path if Path(p or ".").resolve() != APP_PYTHON]
    monkeypatch.setattr(sys, "path", [str(factory), *others])
    monkeypatch.setattr(boot, "built_stamp", lambda: {})
    yield logs
    hubboot.stop()
    for name in [k for k in sys.modules if k == "hubcore" or k.startswith("hubcore.")]:
        del sys.modules[name]
    sys.modules.update(saved)


hb = pytest.mark.usefixtures("box")


def up(tmp_path, native, clock=None, net=None, busy=None, threads=False):
    clock = clock or Clock()
    problem = hubboot.start(tmp_path / "files", tmp_path / "import", "UTC", native, clock=clock, sleep=clock.sleep,
                            wall=lambda: NOW, net=net or Net(), busy=busy, threads=threads)
    return hubboot.runtime(), problem


def stamp(monkeypatch, **fields):
    monkeypatch.setattr(boot, "built_stamp", lambda: fields)


def settle_restart(rt):
    if rt.restart_thread is not None:
        rt.restart_thread.join(5)
        assert not rt.restart_thread.is_alive()


def started(logs):
    return [c for c in logs.calls if c[0] == "start"]


# -- Choosing code at start ---------------------------------------------------------------------------------

@hb
def test_a_fresh_hub_with_no_live_directory_runs_the_factory_code(tmp_path, native, box):
    rt, problem = up(tmp_path, native)
    assert problem == "" and started(box) == [("start", "factory", 0)]
    assert hubboot.ui_root() == ""
    assert hubboot.status() == {
        "enabled": True, "repo": "", "branch": "", "state": "factory", "sha": "", "message": "", "author": "",
        "at_ms": 0, "previous": False, "checked_ms": 0, "problem": "no_token", "last_bad": None}
    assert read_state(tmp_path / "files")["current"] is None
    assert not [p for p in sys.path if "bundles" in str(p)]
    assert native.calls == []


@hb
def test_a_current_bundle_is_imported_from_the_bundle_and_serves_its_screens(tmp_path, native, box):
    files = tmp_path / "files"
    put_bundle(files, A, "bundle-a")
    write_state(files, current=A, info={A: {"message": "Bigger clock", "author": "Bob", "at_ms": 5}})
    rt, problem = up(tmp_path, native)
    assert problem == "" and started(box) == [("start", "bundle-a", 0)]
    root = files / "live" / "bundles" / A
    assert sys.path[0] == str(root)
    assert Path(sys.modules["hubcore.api"].__file__).is_relative_to(root)
    assert hubboot.ui_root() == str(root / "ui")
    status = hubboot.status()
    assert (status["state"], status["sha"], status["message"], status["author"], status["at_ms"]) == (
        "live", A, "Bigger clock", "Bob", 5)
    assert hubboot.status() == {
        "enabled": True, "repo": "", "branch": "", "state": "live", "sha": A, "message": "Bigger clock", "author": "Bob",
        "at_ms": 5, "previous": False, "checked_ms": 0, "problem": "no_token", "last_bad": None}
    hubboot.request("nonsense")                                       # unknown actions are ignored
    hubboot.request(None)
    assert read_state(files)["current"] == A and native.calls == []
    # A second start puts the same directory first, not twice.
    hubboot.stop()
    up(tmp_path, native)
    assert [p for p in sys.path if "bundles" in str(p)] == [str(root)]


@hb
def test_a_bundle_whose_import_raises_falls_back_to_the_factory_in_the_same_start(tmp_path, native, box, caplog):
    caplog.set_level(logging.DEBUG)
    files = tmp_path / "files"
    broken = f"import sys\n\n{SECRET_LINE}\nraise RuntimeError('boom ' + 'x' * 400)\n"
    put_bundle(files, A, "never", api=broken)
    write_state(files, current=A, info={A: {"message": "Wider clock", "author": "Bob", "at_ms": 5}})
    rt, problem = up(tmp_path, native)
    assert problem == "" and started(box) == [("start", "factory", 0)]
    state = read_state(files)
    assert state["current"] is None and A in state["bad"]
    last = state["last_bad"]
    assert (last["sha"], last["message"], last["author"]) == (A, "Wider clock", "Bob")
    assert last["why"].startswith("RuntimeError: boom xxx") and last["why"].endswith("(hubcore/api.py:4)")
    assert len(last["why"]) < 260 and SECRET_LINE not in last["why"] and "raise" not in last["why"]
    assert SECRET_LINE not in caplog.text
    assert not [p for p in sys.path if "bundles" in str(p)]
    assert not Path(sys.modules["hubcore.api"].__file__).is_relative_to(files)
    assert hubboot.status()["state"] == "factory" and hubboot.status()["last_bad"] == last
    assert hubboot.ui_root() == ""


@hb
def test_a_bundle_that_raises_in_start_is_stopped_and_a_problem_text_also_falls_back(tmp_path, native, box):
    files = tmp_path / "files"
    put_bundle(files, A, "bad-start", api=api_source("bad-start", problem="Could not set up TLS certificates: x\nmore"))
    put_bundle(files, B, "raises", api=api_source("raises", body="").replace(
        "    return ''", "    raise ValueError('half started')"))
    write_state(files, current=B, previous=A)
    rt, problem = up(tmp_path, native)
    # B raised after recording its start, so it is stopped; A reported a problem; then the factory ran.
    assert [c for c in box.calls if c[0] in ("start", "stop")] == [
        ("start", "raises", 0), ("stop", "raises"), ("start", "bad-start", 0), ("stop", "bad-start"),
        ("start", "factory", 0)]
    state = read_state(files)
    assert set(state["bad"]) == {A, B} and state["current"] is None
    assert state["last_bad"]["sha"] == A
    assert state["last_bad"]["why"] == "the hub reported: Could not set up TLS certificates: x more"
    assert problem == ""


@hb
def test_the_factory_problem_is_returned_and_a_factory_that_raises_still_starts_the_updater_state(tmp_path, native, box):
    (tmp_path / "factory" / "hubcore" / "api.py").write_text(api_source("factory", problem="no sound card"))
    rt, problem = up(tmp_path, native)
    assert problem == "no sound card"
    hubboot.stop()
    (tmp_path / "factory" / "hubcore" / "api.py").write_text("raise KeyError('nope')\n")
    for name in [k for k in sys.modules if k.startswith("hubcore")]:
        del sys.modules[name]
    rt, problem = up(tmp_path, native)
    assert problem == "The hub could not start: KeyError" and hubboot.status()["state"] == "factory"


@hb
def test_the_third_launch_of_a_bundle_that_never_became_healthy_marks_it_bad(tmp_path, native, box):
    files = tmp_path / "files"
    put_bundle(files, A, "old-good")
    put_bundle(files, B, "trying")
    write_state(files, current=A, trying=B, boots=0)
    seen = []
    for launch in (1, 2):
        hubboot.stop()
        rt, _ = up(tmp_path, native)
        seen.append(started(box)[-1])
        assert read_state(files)["trying"] == B and read_state(files)["boots"] == launch
        assert hubboot.status()["state"] == "trying"
    # The count was on disk before the bundle's code ran.
    assert seen == [("start", "trying", 1), ("start", "trying", 2)]
    hubboot.stop()
    rt, _ = up(tmp_path, native)
    assert started(box)[-1] == ("start", "old-good", 0)
    state = read_state(files)
    assert state["trying"] is None and state["boots"] == 0 and B in state["bad"] and state["current"] == A
    assert state["last_bad"]["sha"] == B and state["last_bad"]["why"] == "kept crashing the hub"
    assert hubboot.status()["state"] == "live" and hubboot.status()["sha"] == A


@hb
def test_the_third_launch_with_nothing_to_go_back_to_runs_the_factory(tmp_path, native, box):
    files = tmp_path / "files"
    put_bundle(files, B, "trying")
    write_state(files, trying=B, boots=2)
    rt, _ = up(tmp_path, native)
    assert started(box) == [("start", "factory", 0)]
    assert B in read_state(files)["bad"] and hubboot.status()["state"] == "factory"


@hb
def test_a_new_install_wins_over_what_was_live_before_it(tmp_path, native, box, monkeypatch):
    files = tmp_path / "files"
    put_bundle(files, A, "bundle-a")
    write_state(files, current=A, previous=B, bad=[C], apk="old-stamp", etag='W/"x"')
    stamp(monkeypatch, apk="new-stamp")
    rt, _ = up(tmp_path, native)
    state = read_state(files)
    assert started(box) == [("start", "factory", 0)]
    assert (state["current"], state["previous"], state["trying"], state["bad"], state["apk"], state["etag"]) == (
        None, None, None, [], "new-stamp", "")
    assert not (files / "live" / "bundles" / A).exists()          # and what it left behind is cleared away
    # The same stamp keeps what is live.
    hubboot.stop()
    put_bundle(files, A, "bundle-a")
    write_state(files, current=A, apk="new-stamp")
    up(tmp_path, native)
    assert started(box)[-1] == ("start", "bundle-a", 0)


@hb
def test_a_corrupt_state_file_is_treated_as_empty_and_rewritten(tmp_path, native, box):
    files = tmp_path / "files"
    (files / "live").mkdir(parents=True)
    (files / "live" / "state.json").write_text("{not json")
    rt, _ = up(tmp_path, native)
    assert started(box) == [("start", "factory", 0)]
    assert read_state(files) == {**store.blank()}
    hubboot.stop()
    # Wrong types and a hostile sha are cleaned, not trusted.
    write_state(files, current="../../etc", previous=7, boots="x", bad="no", enabled="yes", info=[1])
    up(tmp_path, native)
    state = read_state(files)
    assert state["current"] is None and state["previous"] is None and state["boots"] == 0
    assert state["bad"] == [] and state["enabled"] is True and state["info"] == {}


def test_state_writes_are_atomic(tmp_path, monkeypatch):
    live = tmp_path / "live"
    state = store.Store(live)
    state.data["current"] = A
    state.save()
    assert json.loads((live / "state.json").read_text())["current"] == A
    assert [p.name for p in live.iterdir()] == ["state.json"]           # no temp file left behind
    # A write that fails half way leaves the old file whole.
    original = Path.write_text

    def broken(self, text, *args, **kwargs):
        original(self, text[:10], *args, **kwargs)
        raise OSError("disk full")
    monkeypatch.setattr(Path, "write_text", broken)
    state.data["current"] = B
    state.save()
    monkeypatch.undo()
    assert json.loads((live / "state.json").read_text())["current"] == A


# -- Health -------------------------------------------------------------------------------------------------

@hb
def test_a_trying_bundle_becomes_current_after_ui_ready_and_thirty_seconds(tmp_path, native, box):
    files, clock = tmp_path / "files", Clock()
    put_bundle(files, A, "old")
    put_bundle(files, B, "new")
    put_bundle(files, C, "ancient")
    write_state(files, current=A, previous=C, trying=B)
    rt, _ = up(tmp_path, native, clock)
    clock.now += 29
    hubboot.ui_ready()
    rt.health_tick()
    assert read_state(files)["trying"] == B and hubboot.status()["state"] == "trying"
    clock.now += 1
    rt.health_tick()
    state = read_state(files)
    assert (state["current"], state["previous"], state["trying"], state["boots"]) == (B, A, None, 0)
    assert hubboot.status()["state"] == "live" and hubboot.status()["previous"] is True
    assert not (files / "live" / "bundles" / C).exists()              # only current and previous are kept
    assert (files / "live" / "bundles" / A).exists() and native.calls == []


@hb
def test_thirty_seconds_without_ui_ready_is_not_healthy_yet(tmp_path, native, box):
    files, clock = tmp_path / "files", Clock()
    put_bundle(files, B, "new")
    write_state(files, trying=B)
    rt, _ = up(tmp_path, native, clock)
    clock.now += 45
    rt.health_tick()
    assert read_state(files)["trying"] == B
    hubboot.ui_ready()                                                # late, but inside the minute
    rt.health_tick()
    assert read_state(files)["current"] == B


@hb
def test_no_ui_ready_within_a_minute_of_a_restart_undoes_the_bundle_with_a_restart(tmp_path, native, box):
    files, clock = tmp_path / "files", Clock()
    put_bundle(files, A, "old")
    put_bundle(files, B, "new")
    write_state(files, current=A, trying=B, info={B: {"message": "Wider clock", "author": "Bob", "at_ms": 1}})
    rt, _ = up(tmp_path, native, clock)
    clock.now += 59
    rt.health_tick()
    assert native.calls == []
    clock.now += 1
    rt.health_tick()
    settle_restart(rt)
    assert native.calls == [("liveRestart",)]
    state = read_state(files)
    assert state["trying"] is None and state["current"] == A and B in state["bad"]
    assert state["last_bad"]["sha"] == B and "60 seconds" in state["last_bad"]["why"]
    rt.health_tick()                                                  # nothing more to do
    assert native.calls == [("liveRestart",)]
    hubboot.stop()
    up(tmp_path, native)                                              # the restart: the earlier code runs
    assert started(box)[-1] == ("start", "old", 0)


# Until 0.16 the check was "the page loaded". Both of these passed it: a typo that killed the loop that
# runs timers, and one that left the screen blank.

@pytest.mark.parametrize("changes, why", [
    ({"beat": 12.0}, "the hub's logic stopped running"),
    ({"beat": float("inf"), "drawn": None}, "the hub's logic stopped running"),
    ({"drawn": None}, "the screen stayed blank"),
    ({"drawn": 5000.0}, "the screen stayed blank"),                  # the screen before this one drew itself
    ({"failing": ["timers", "house"]}, "it keeps failing at: timers, house"),
    ("raises", "the hub's logic did not answer (KeyError)"),
    (None, "the hub's logic did not answer"),
])
@hb
def test_a_page_that_loads_is_not_enough_to_trust_new_code(tmp_path, native, box, changes, why):
    files, clock = tmp_path / "files", Clock()
    put_bundle(files, A, "old")
    put_bundle(files, B, "new")
    write_state(files, current=A, trying=B, info={B: {"message": "Typo", "author": "Bob", "at_ms": 1}})
    rt, _ = up(tmp_path, native, clock)
    if changes == "raises":
        sys.modules["hubcore.api"].health = lambda: {}["beat"]
    else:
        box.health = well(**changes) if changes is not None else None
    hubboot.ui_ready()                                                # the page did load
    clock.now += 59
    rt.health_tick()
    assert read_state(files)["trying"] == B and native.calls == []
    clock.now += 1
    rt.health_tick()
    settle_restart(rt)
    state = read_state(files)
    assert state["trying"] is None and state["current"] == A and B in state["bad"]
    assert state["last_bad"]["why"] == f"{why} (60 seconds after the restart)"
    assert native.calls == [("liveRestart",)]


@hb
def test_code_that_recovers_in_time_is_kept_and_code_from_before_the_check_still_runs(tmp_path, native, box):
    files, clock = tmp_path / "files", Clock()
    put_bundle(files, B, "new")
    write_state(files, trying=B)
    rt, _ = up(tmp_path, native, clock)
    hubboot.ui_ready()
    box.health = well(failing=["house"])
    clock.now += 40
    rt.health_tick()
    assert read_state(files)["trying"] == B                           # not trusted yet, not given up on either
    box.health = well()
    rt.health_tick()
    assert read_state(files)["current"] == B

    # A commit made for the kernel before this one has no health() to ask: the old rule applies.
    put_bundle(files, C, "older", api=api_source("older").replace("def health", "def _nothing"))
    write_state(files, trying=C)
    hubboot.stop()
    clock = Clock()
    rt, _ = up(tmp_path, native, clock)
    hubboot.ui_ready()
    clock.now += 30
    rt.health_tick()
    assert read_state(files)["current"] == C


@hb
def test_a_hub_whose_loop_hangs_is_started_again(tmp_path, native, box):
    clock = Clock()
    rt, _ = up(tmp_path, native, clock)                               # the code inside the app
    for beat, wait, restarts in [(0.5, 500, 0), (100, 10, 0), (121, 10, 1), (131, 10, 1), (440, 300, 2)]:
        box.health = well(beat=beat)
        clock.now += wait
        rt.health_tick()
        assert native.calls == [("liveRestart",)] * restarts, (beat, native.calls)


@hb
def test_a_hub_that_is_only_just_starting_is_not_called_hung(tmp_path, native, box):
    clock = Clock()
    rt, _ = up(tmp_path, native, clock)
    box.health = well(beat=float("inf"), drawn=None)
    clock.now += 60
    rt.health_tick()
    assert native.calls == []


@hb
def test_no_ui_ready_within_thirty_seconds_of_a_screen_reload_goes_back_to_the_earlier_screens(
        tmp_path, native, box, monkeypatch):
    files, clock, net = tmp_path / "files", Clock(), Net()
    configure(files)
    new = bundle_files("same-logic", ui_text="<html>2</html>")
    stamp(monkeypatch, hubcore_hash=hashes_of(new)["hubcore_hash"], ui_hash="old-ui-hash")
    net.zip = make_zip(repo_files(new))
    rt, _ = up(tmp_path, native, clock, net)
    update.check(rt)
    root = str(files / "live" / "bundles" / A / "ui")
    assert native.calls == [("liveReloadUi", root)]
    clock.now += 29
    rt.health_tick()
    assert native.calls == [("liveReloadUi", root)]
    clock.now += 1
    rt.health_tick()
    assert native.calls == [("liveReloadUi", root), ("liveReloadUi", "")]       # back to the screens in the app
    state = read_state(files)
    assert state["trying"] is None and A in state["bad"] and "30 seconds" in state["last_bad"]["why"]
    assert hubboot.status()["state"] == "factory" and hubboot.ui_root() == ""


# -- The updater ------------------------------------------------------------------------------------------

def good_net(tag="new", ui_text="<html>2</html>", **kw):
    net = Net()
    net.zip = make_zip(repo_files(bundle_files(tag, ui_text=ui_text, **kw)))
    return net


@hb
def test_without_a_token_or_config_nothing_goes_to_the_network(tmp_path, native, box):
    net = good_net()
    rt, _ = up(tmp_path, native, net=net)
    update.check(rt)
    assert net.calls == [] and hubboot.status()["problem"] == "no_token"
    configure(tmp_path / "files", token="")                          # config but no token
    update.check(rt)
    assert net.calls == [] and hubboot.status()["problem"] == "no_token"
    configure(tmp_path / "files", token=TOKEN, repo="")              # token but no config
    (tmp_path / "files/live/config.json").unlink()
    update.check(rt)
    assert net.calls == [] and hubboot.status()["problem"] == "no_token"
    configure(tmp_path / "files")                                    # both: the problem clears on its own
    update.check(rt)
    assert len(net.commits()) == 1 and hubboot.status()["problem"] == ""


@hb
def test_an_unchanged_head_costs_one_conditional_request(tmp_path, native, box, monkeypatch):
    files, net = tmp_path / "files", Net()
    configure(files)
    same = bundle_files("anything")
    stamp(monkeypatch, **hashes_of(same))
    net.zip = make_zip(repo_files(same))
    rt, _ = up(tmp_path, native, net=net)
    update.check(rt)
    assert net.commits()[0] == ("https://api.github.com/repos/o/r/commits/main", TOKEN, "")
    assert net.zipballs()[0][0] == f"https://api.github.com/repos/o/r/zipball/{A}"
    assert read_state(files)["etag"] == 'W/"1"'
    hubboot.stop()                                                    # the app restarted: the etag is remembered
    rt, _ = up(tmp_path, native, net=net)
    update.check(rt)
    assert net.commits()[-1][2] == 'W/"1"' and len(net.zipballs()) == 1
    assert hubboot.status()["checked_ms"] == int(NOW * 1000) and hubboot.status()["problem"] == ""


@hb
def test_a_new_commit_with_the_same_hashes_is_recorded_and_nothing_is_applied(tmp_path, native, box, monkeypatch):
    files, net = tmp_path / "files", Net()
    configure(files)
    same = bundle_files("anything", ui_text="<html>same</html>")
    stamp(monkeypatch, **hashes_of(same))
    net.zip = make_zip(repo_files(same))
    rt, _ = up(tmp_path, native, net=net)
    update.check(rt)
    state = read_state(files)
    assert state["info"][A] == {"message": "Bigger clock on Home", "author": "Bob", "at_ms": 1_795_947_072_000}
    assert state["trying"] is None and state["current"] is None and state["etag"] == 'W/"1"'
    assert native.calls == [] and not (files / "live" / "bundles" / A).exists()
    assert hubboot.status()["state"] == "factory"


@hb
def test_a_ui_only_change_reloads_the_screens_from_the_new_bundle(tmp_path, native, box, monkeypatch):
    files, net = tmp_path / "files", Net()
    configure(files)
    new = bundle_files("same-logic", ui_text="<html>2</html>")
    stamp(monkeypatch, hubcore_hash=hashes_of(new)["hubcore_hash"], ui_hash="old-ui-hash")
    net.zip = make_zip(repo_files(new))
    rt, _ = up(tmp_path, native, net=net)
    update.check(rt)
    root = files / "live" / "bundles" / A
    assert native.calls == [("liveReloadUi", str(root / "ui"))]
    assert json.loads((root / "meta.json").read_text()) == hashes_of(new)
    assert (root / "ui" / "index.html").read_text() == "<html>2</html>"
    assert not (root / "README.md").exists() and not list(root.rglob("*.kt")) and not (root / "musegadget").exists()
    state = read_state(files)
    assert (state["trying"], state["boots"], state["current"]) == (A, 0, None)
    status = hubboot.status()
    assert (status["state"], status["sha"], status["message"], status["author"]) == (
        "trying", A, "Bigger clock on Home", "Bob")
    assert status["at_ms"] == 1_795_947_072_000
    assert hubboot.ui_root() == str(root / "ui")
    # Healthy after ui_ready and 30 seconds: it is the current code.
    clock = rt.clock
    hubboot.ui_ready()
    clock.now += 30
    rt.health_tick()
    assert read_state(files)["current"] == A and hubboot.status()["state"] == "live"
    assert [c[0] for c in native.calls] == ["liveReloadUi"]


@hb
def test_a_logic_change_restarts_the_app_but_only_when_the_room_is_quiet(tmp_path, native, box):
    files, net, clock = tmp_path / "files", good_net(tag="new-logic"), Clock()
    configure(files)
    polls, restarts_seen = [], []

    def busy():
        polls.append(1)
        restarts_seen.append(len(native.named("liveRestart")))
        return len(polls) <= 3

    rt, _ = up(tmp_path, native, clock, net, busy=busy)
    update.check(rt)
    settle_restart(rt)
    assert native.calls == [("liveRestart",)] and restarts_seen == [0, 0, 0, 0]
    assert clock.sleeps == [boot.BUSY_POLL_S] * 3
    assert read_state(files)["trying"] == A
    assert hubboot.status()["sha"] == "" and hubboot.status()["state"] == "factory"    # until the restart, the old code runs
    hubboot.stop()
    up(tmp_path, native)                          # the restart
    assert started(box)[-1] == ("start", "new-logic", 1)
    assert hubboot.status()["sha"] == A and hubboot.status()["state"] == "trying"


@hb
def test_a_restart_waits_only_so_long(tmp_path, native, box):
    files, net, clock = tmp_path / "files", good_net(), Clock()
    configure(files)
    rt, _ = up(tmp_path, native, clock, net, busy=lambda: True)
    update.check(rt)
    settle_restart(rt)
    assert native.calls == [("liveRestart",)]
    assert boot.BUSY_WAIT_S <= sum(clock.sleeps) < boot.BUSY_WAIT_S + boot.BUSY_POLL_S


@hb
def test_hubcore_api_busy_is_what_the_restart_asks_by_default(tmp_path, native, box):
    files, net = tmp_path / "files", good_net()
    configure(files)
    rt, _ = up(tmp_path, native, Clock(), net)
    rt.busy = rt._busy
    box.busy = True
    assert rt.busy() is True
    box.busy = False
    assert rt.busy() is False
    sys.modules["hubcore.api"].busy = lambda: 1 / 0
    assert rt.busy() is False                      # an api that raises is not "busy"
    del sys.modules["hubcore.api"].busy
    assert rt.busy() is False                      # an api without busy() is not either


@hb
def test_a_sha_already_marked_bad_is_not_fetched_again(tmp_path, native, box):
    files, net = tmp_path / "files", good_net()
    configure(files)
    write_state(files, bad=[A])
    rt, _ = up(tmp_path, native, net=net)
    update.check(rt)
    assert len(net.commits()) == 1 and net.zipballs() == [] and native.calls == []
    assert read_state(files)["etag"] == 'W/"1"'


@hb
def test_a_commit_is_not_applied_while_the_previous_one_is_still_being_proven(tmp_path, native, box):
    files, net = tmp_path / "files", good_net()
    configure(files)
    rt, _ = up(tmp_path, native, net=net)
    update.check(rt)
    net.head = {**net.head, "sha": B}
    net.etag = 'W/"2"'
    update.check(rt)
    assert len(net.commits()) == 1 and read_state(files)["trying"] == A
    rt.restarting = False


def refusal_cases():
    prefix = "app/src/main/python/hubcore/"
    ui_prefix = "app/src/main/assets/ui/"

    def base():
        return repo_files(bundle_files("x"))

    def with_(extra_files=None, drop=None, replace=None):
        files = base()
        for key in drop or ():
            del files[key]
        files.update(replace or {})
        return make_zip({**files, **(extra_files or {})})

    cases = {}
    cases["path traversal"] = (make_zip(base(), extra=[("o-r-abc1234/" + prefix + "../../evil.py", "x", 0o100644)]), "..")
    cases["absolute path"] = (make_zip(base(), extra=[("/" + prefix + "evil.py", "x", 0o100644)]), "absolute")
    cases["link"] = (make_zip(base(), extra=[("o-r-abc1234/" + ui_prefix + "link.html", "index.html",
                                                 stat.S_IFLNK | 0o777)]), "link")
    cases["extension in hubcore"] = (with_({prefix + "data.json": "{}"}), "file type")
    cases["extension in ui"] = (with_({ui_prefix + "run.exe": "MZ"}), "file type")
    cases["no extension"] = (with_({ui_prefix + "LICENSE": "x"}), "file type")
    cases["too many files"] = (with_({f"{ui_prefix}f{i}.txt": "x" for i in range(401)}), "400 files")
    cases["too big in all"] = (with_({f"{ui_prefix}big{i}.txt": "x" * (2 * 1024 * 1024) for i in range(5)}), "8 MiB")
    cases["file too big"] = (with_({ui_prefix + "big.txt": "x" * (3 * 1024 * 1024 + 1)}), "3 MiB")
    cases["missing index"] = (with_(drop=[ui_prefix + "index.html"]), "ui/index.html is missing")
    cases["missing init"] = (with_(drop=[prefix + "__init__.py"]), "hubcore/__init__.py is missing")
    cases["missing api"] = (with_(drop=[prefix + "api.py"]), "hubcore/api.py is missing")
    cases["syntax error"] = (with_({prefix + "oops.py": "x = 1\n" + SECRET_LINE + "\ndef (:\n"}), "hubcore/oops.py:3")
    cases["needs a newer kernel"] = (with_(replace={prefix + "__init__.py": f"NEEDS_KERNEL = {boot.KERNEL + 1}  # new\n"}), "new install")
    cases["not a zip"] = (b"<html>rate limited</html>", "not a zip")
    cases["two top folders"] = (make_zip(base(), extra=[("other/readme", "x", 0o100644)]), "top-level")
    return cases


@pytest.mark.parametrize("case", list(refusal_cases()))
@hb
def test_every_refusal_rule_marks_the_commit_bad_and_applies_nothing(tmp_path, native, box, caplog, case):
    caplog.set_level(logging.DEBUG)
    payload, why = refusal_cases()[case]
    files, net = tmp_path / "files", Net()
    configure(files)
    net.zip = payload
    rt, _ = up(tmp_path, native, net=net)
    update.check(rt)
    state = read_state(files)
    assert A in state["bad"] and state["trying"] is None and state["current"] is None
    last = state["last_bad"]
    assert last["sha"] == A and last["message"] == "Bigger clock on Home" and last["author"] == "Bob"
    assert why in last["why"], last["why"]
    assert SECRET_LINE not in last["why"] and SECRET_LINE not in caplog.text and TOKEN not in caplog.text
    status = hubboot.status()
    assert status["problem"] == "bad_bundle" and status["last_bad"] == last and status["state"] == "factory"
    assert native.calls == []
    bundles = files / "live" / "bundles"
    assert (not bundles.exists() or list(bundles.iterdir()) == []) and not (files / "live" / "download.tmp").exists()
    update.check(rt)                                                  # the head is settled: no more downloads
    assert len(net.zipballs()) == 1 and net.commits()[-1][2] == 'W/"1"'
    assert hubboot.status()["problem"] == "bad_bundle"


def test_a_zip_that_lies_about_its_sizes_is_cut_off_at_what_it_said(tmp_path, monkeypatch):
    path = tmp_path / "x.zip"
    path.write_bytes(make_zip(repo_files(bundle_files("x"))))
    monkeypatch.setattr(fetch, "MAX_FILE", 10)
    with pytest.raises(fetch.Refused, match="MiB"):
        fetch.read_bundle(path)                                       # the directory's sizes are checked first
    monkeypatch.undo()
    seen = []
    original_open = zipfile.ZipFile.open

    def reading(self, name, *args, **kwargs):
        seen.append(name.filename)
        return original_open(self, name, *args, **kwargs)
    monkeypatch.setattr(zipfile.ZipFile, "open", reading)
    assert set(fetch.read_bundle(path)) == {"hubcore/__init__.py", "hubcore/api.py", "ui/index.html"}
    assert not any("musegadget" in name or name.endswith(".kt") or name.endswith(".md") for name in seen)


@hb
@pytest.mark.parametrize("status", [401, 403, 404])
def test_a_refused_request_sets_the_refused_problem(tmp_path, native, box, status):
    files, net = tmp_path / "files", Net()
    configure(files)
    net.commit_status = status
    rt, _ = up(tmp_path, native, net=net)
    update.check(rt)
    assert hubboot.status()["problem"] == "refused" and native.calls == [] and net.zipballs() == []
    net.commit_status = 200                                           # a fixed token clears it on the next check
    net.zip = make_zip(repo_files(bundle_files("x")))
    update.check(rt)
    assert hubboot.status()["problem"] == ""


@hb
def test_a_refused_download_is_refused_too_and_is_tried_again_later(tmp_path, native, box):
    files, net = tmp_path / "files", good_net()
    configure(files)
    net.zip_status = 404
    rt, _ = up(tmp_path, native, net=net)
    update.check(rt)
    assert hubboot.status()["problem"] == "refused" and read_state(files)["etag"] == ""
    net.zip_status = 200
    update.check(rt)
    assert len(net.zipballs()) == 2 and read_state(files)["trying"] == A and hubboot.status()["problem"] == ""


@hb
@pytest.mark.parametrize("error", [urllib.error.URLError("no route"), OSError("timed out"), ConnectionResetError()])
def test_network_errors_mean_offline_and_are_retried(tmp_path, native, box, error):
    files, net = tmp_path / "files", good_net()
    configure(files)
    net.error = error
    rt, _ = up(tmp_path, native, net=net)
    update.check(rt)
    assert hubboot.status()["problem"] == "offline" and native.calls == []
    net.error = None
    update.check(rt)
    assert hubboot.status()["problem"] == "" and read_state(files)["trying"] == A


@hb
def test_an_answer_that_is_not_a_commit_is_offline_not_a_crash(tmp_path, native, box):
    files = tmp_path / "files"
    configure(files)
    rt, _ = up(tmp_path, native, net=lambda url, token, etag="", dest=None: (200, {}, b"<html>captive portal</html>"))
    update.check(rt)
    assert hubboot.status()["problem"] == "offline"


@hb
def test_enable_and_disable_persist_and_a_disabled_hub_stays_quiet(tmp_path, native, box):
    files, net = tmp_path / "files", good_net()
    configure(files)
    rt, _ = up(tmp_path, native, net=net)
    hubboot.request("disable")
    assert read_state(files)["enabled"] is False and hubboot.status()["enabled"] is False
    update.check(rt)
    assert net.calls == []
    hubboot.stop()
    up(tmp_path, native, net=net)
    assert hubboot.status()["enabled"] is False                       # it survived the restart
    hubboot.request("enable")
    assert read_state(files)["enabled"] is True
    update.check(hubboot.runtime())
    assert len(net.commits()) == 1


@hb
def test_the_updater_thread_checks_at_once_when_asked(tmp_path, native, box, monkeypatch):
    monkeypatch.setattr(boot, "FIRST_CHECK_S", 3600)
    monkeypatch.setattr(boot, "CHECK_EVERY_S", 3600)
    files, net = tmp_path / "files", good_net()
    configure(files)
    asked = threading.Event()
    inner = net.__call__

    def watching(url, token, etag="", dest=None):
        asked.set()
        return inner(url, token, etag, dest)
    up(tmp_path, native, net=watching, threads=True)
    assert not asked.wait(0.3)                                        # nothing for an hour
    hubboot.request("check")
    assert asked.wait(5)
    assert {t.name for t in hubboot.runtime().threads} == {"hubboot-health", "hubboot-update"}
    assert all(t.daemon for t in hubboot.runtime().threads)


@hb
def test_the_first_check_comes_after_the_first_delay_and_then_every_interval(tmp_path, native, box, monkeypatch):
    monkeypatch.setattr(boot, "FIRST_CHECK_S", 0.05)
    monkeypatch.setattr(boot, "CHECK_EVERY_S", 0.05)
    files, net = tmp_path / "files", good_net()
    configure(files)
    ticks = threading.Semaphore(0)
    inner = net.__call__

    def counting(url, token, etag="", dest=None):
        if "/commits/" in url:
            ticks.release()
        return inner(url, token, etag, dest)
    write_state(files, bad=[A])                                       # settled at once: only the polling shows
    up(tmp_path, native, net=counting, threads=True)
    assert ticks.acquire(timeout=5) and ticks.acquire(timeout=5)


def two_bundles(tmp_path, native, monkeypatch, same_logic=False):
    files = tmp_path / "files"
    put_bundle(files, A, "older", ui_text="<html>old</html>")
    put_bundle(files, B, "newer", ui_text="<html>new</html>", **({"api": api_source("older")} if same_logic else {}))
    write_state(files, current=B, previous=A,
                info={A: {"message": "First", "author": "Ann", "at_ms": 1}, B: {"message": "Second", "author": "Bob", "at_ms": 2}})
    return files


@hb
def test_previous_goes_back_marks_the_running_sha_bad_and_restarts(tmp_path, native, box, monkeypatch):
    files = two_bundles(tmp_path, native, monkeypatch)
    rt, _ = up(tmp_path, native)
    assert hubboot.status()["previous"] is True
    hubboot.request("previous")
    settle_restart(rt)
    state = read_state(files)
    assert (state["current"], state["previous"], state["trying"]) == (A, None, None)
    assert B in state["bad"] and state["last_bad"] is None            # a person chose this: not a failure
    assert native.calls == [("liveRestart",)]
    hubboot.stop()
    up(tmp_path, native)
    assert started(box)[-1] == ("start", "older", 0) and hubboot.status()["sha"] == A
    assert hubboot.status()["previous"] is False
    hubboot.request("previous")                                       # nothing earlier: nothing happens
    assert native.calls == [("liveRestart",)]


@hb
def test_previous_with_the_same_logic_only_reloads_the_screens_and_keeps_the_running_code_on_disk(
        tmp_path, native, box, monkeypatch):
    files = two_bundles(tmp_path, native, monkeypatch, same_logic=True)
    rt, _ = up(tmp_path, native)
    assert Path(sys.modules["hubcore.api"].__file__).is_relative_to(files / "live" / "bundles" / B)
    hubboot.request("previous")
    assert native.calls == [("liveReloadUi", str(files / "live" / "bundles" / A / "ui"))]
    assert hubboot.status()["sha"] == A and hubboot.ui_root().endswith(f"{A}/ui")
    rt.prune()
    # B is no longer current or previous, but its code is what is imported, so it stays.
    assert (files / "live" / "bundles" / B / "hubcore" / "api.py").exists()


@hb
def test_factory_runs_the_built_in_code_and_a_newer_commit_is_followed_after(tmp_path, native, box, monkeypatch):
    files = two_bundles(tmp_path, native, monkeypatch)
    configure(files)
    net = good_net(tag="newest")
    net.head = {**net.head, "sha": C}
    rt, _ = up(tmp_path, native, net=net)
    hubboot.request("factory")
    settle_restart(rt)
    state = read_state(files)
    assert (state["current"], state["previous"], state["trying"]) == (None, A, None) and B in state["bad"]
    assert native.calls == [("liveRestart",)]
    hubboot.stop()
    rt, _ = up(tmp_path, native, net=net)
    assert started(box)[-1] == ("start", "factory", 0) and hubboot.status()["state"] == "factory"
    update.check(rt)                                                  # a newer commit is followed as usual
    assert read_state(files)["trying"] == C


@hb
def test_factory_with_the_same_logic_reloads_the_built_in_screens(tmp_path, native, box, monkeypatch):
    files = tmp_path / "files"
    live = bundle_files("same", ui_text="<html>live</html>")
    put_bundle(files, A, "same", ui_text="<html>live</html>")
    write_state(files, current=A)
    stamp(monkeypatch, hubcore_hash=hashes_of(live)["hubcore_hash"], ui_hash="built-in-ui")
    rt, _ = up(tmp_path, native)
    hubboot.request("factory")
    assert native.calls == [("liveReloadUi", "")]
    assert hubboot.status()["state"] == "factory" and hubboot.ui_root() == ""
    hubboot.request("factory")                                        # already there
    assert native.calls == [("liveReloadUi", "")]


@hb
def test_previous_from_a_trying_bundle_goes_back_to_current(tmp_path, native, box):
    files = tmp_path / "files"
    put_bundle(files, A, "good")
    put_bundle(files, B, "trying")
    write_state(files, current=A, trying=B)
    rt, _ = up(tmp_path, native)
    assert hubboot.status()["previous"] is True
    hubboot.request("previous")
    settle_restart(rt)
    state = read_state(files)
    assert (state["current"], state["trying"]) == (A, None) and B in state["bad"]


@hb
def test_only_current_previous_trying_and_the_imported_bundle_survive_pruning(tmp_path, native, box):
    files = tmp_path / "files"
    for sha, tag in ((A, "a"), (B, "b"), (C, "c"), (D, "d")):
        put_bundle(files, sha, tag)
    stale = files / "live" / "bundles" / ".tmp-leftover"
    stale.mkdir()
    (stale / "x.py").write_text("x")
    (files / "live" / "bundles" / "stray.txt").write_text("x")
    write_state(files, current=A, previous=B, trying=C)
    rt, _ = up(tmp_path, native)
    names = sorted(p.name for p in (files / "live" / "bundles").iterdir())
    assert names == sorted([A, B, C])
    # A temp directory that appears while an update is being written is not touched by a prune.
    mid = files / "live" / "bundles" / ".tmp-in-progress"
    mid.mkdir()
    rt.prune()
    assert mid.exists()


@hb
def test_every_fetched_bundle_counts_as_different_when_the_build_left_no_hashes(tmp_path, native, box):
    files = tmp_path / "files"
    configure(files)
    same_as_nothing = bundle_files("x", ui_text="<html>1</html>")
    net = Net()
    net.zip = make_zip(repo_files(same_as_nothing))
    rt, _ = up(tmp_path, native, net=net)                             # built_stamp() is {} here
    update.check(rt)
    settle_restart(rt)
    assert native.calls == [("liveRestart",)] and read_state(files)["trying"] == A


# -- The loader never leaks ---------------------------------------------------------------------------------

@hb
def test_neither_the_token_nor_file_contents_reach_status_state_or_logs(tmp_path, native, box, caplog):
    caplog.set_level(logging.DEBUG)
    files, net = tmp_path / "files", Net()
    configure(files)
    seen = []
    # A syntax error whose source line is a secret, then an offline spell, then a refusal, then a good bundle.
    net.zip = make_zip(repo_files(bundle_files("x", api="def (:\n" + SECRET_LINE + "\n")))
    rt, _ = up(tmp_path, native, net=net)
    update.check(rt)
    seen.append(json.dumps(hubboot.status()))
    net.head, net.etag = {**net.head, "sha": B}, 'W/"2"'
    net.error = urllib.error.URLError(f"cannot reach host with {TOKEN}")
    update.check(rt)
    seen.append(json.dumps(hubboot.status()))
    net.error = None
    net.commit_status = 403
    update.check(rt)
    seen.append(json.dumps(hubboot.status()))
    net.commit_status = 200
    net.zip = make_zip(repo_files(bundle_files("y", api=api_source("y", body=SECRET_LINE + "\n"))))
    update.check(rt)
    seen.append(json.dumps(hubboot.status()))
    seen.append((files / "live" / "state.json").read_text())
    seen.append(caplog.text)
    joined = "\n".join(seen)
    assert TOKEN not in joined and SECRET_LINE not in joined and "do not leak" not in joined
    assert all(call[1] == TOKEN for call in net.calls)                # only the network function ever sees it


@hb
def test_a_crashing_bundle_reports_the_exception_and_place_but_never_the_source(tmp_path, native, box, caplog):
    caplog.set_level(logging.DEBUG)
    files = tmp_path / "files"
    deep = "def helper():\n    " + SECRET_LINE + "\n    return {}['missing']\n\nhelper()\n"
    put_bundle(files, A, "x", api=deep)
    write_state(files, current=A)
    up(tmp_path, native)
    why = read_state(files)["last_bad"]["why"]
    assert why == "KeyError: 'missing' (hubcore/api.py:3)"
    assert SECRET_LINE not in caplog.text


# -- The pieces ---------------------------------------------------------------------------------------------

def test_the_tree_hash_ignores_pycache_other_extensions_and_order(tmp_path):
    root = tmp_path / "t"
    (root / "pkg" / "__pycache__").mkdir(parents=True)
    (root / "a.py").write_text("one")
    (root / "pkg" / "b.py").write_text("two")
    first = tree.tree_hash(root, tree.HUBCORE_EXTS)
    (root / "pkg" / "__pycache__" / "b.cpython-311.pyc").write_bytes(b"junk")
    (root / "notes.md").write_text("ignored")
    assert tree.tree_hash(root, tree.HUBCORE_EXTS) == first
    assert first == tree.hash_files([("pkg/b.py", b"two"), ("a.py", b"one")])
    (root / "a.py").write_text("changed")
    assert tree.tree_hash(root, tree.HUBCORE_EXTS) != first
    assert tree.tree_hash(tmp_path / "missing", tree.UI_EXTS) == tree.hash_files([])


def test_the_build_tool_uses_the_hubs_own_tree_function(tmp_path):
    import importlib.util
    path = APP_PYTHON.parent.parent.parent.parent / "tools" / "built-hashes.py"
    spec = importlib.util.spec_from_file_location("built_hashes_tool", path)
    tool = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(tool)
    mine = tool.load_tree()
    assert mine.tree_hash(APP_PYTHON / "hubcore", mine.HUBCORE_EXTS) == tree.tree_hash(APP_PYTHON / "hubcore", tree.HUBCORE_EXTS)
    assert tool.version_code().isdigit()


def test_the_commit_answer_is_read_into_the_fields_the_screen_needs():
    body = json.dumps({"sha": A, "commit": {"message": "x" * 200 + "\nbody", "author": {
        "name": "B" * 90, "date": "2026-11-29T10:11:12Z"}}}).encode()
    head = fetch.parse_commit(body)
    assert head["sha"] == A and head["message"] == "x" * 120 and head["author"] == "B" * 60
    assert head["at_ms"] == 1_795_947_072_000
    for junk in (b"[]", b"{}", b"nope", json.dumps({"sha": "xyz", "commit": {}}).encode()):
        with pytest.raises(fetch.Unreadable):
            fetch.parse_commit(junk)


def test_a_redirect_to_another_host_does_not_carry_the_token():
    handler = fetch._KeepToken()
    request = urllib.request.Request("https://api.github.com/repos/o/r/zipball/x", headers={"Authorization": "Bearer t"})
    other = handler.redirect_request(request, None, 302, "Found", {}, "https://codeload.github.com/o/r/zip/x")
    same = handler.redirect_request(request, None, 302, "Found", {}, "https://api.github.com/else")
    assert "Authorization" not in other.headers and same.get_header("Authorization") == "Bearer t"


def test_http_get_sends_the_github_headers_and_reports_statuses_not_exceptions(tmp_path):
    seen = []

    class Handler(BaseHTTPRequestHandler):
        def do_GET(self):
            seen.append(dict(self.headers))
            if self.path == "/missing":
                self.send_response(404)
                self.end_headers()
            elif self.headers.get("If-None-Match") == "tag":
                self.send_response(304)
                self.end_headers()
            else:
                body = b"x" * 100
                self.send_response(200)
                self.send_header("ETag", "tag")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)

        def log_message(self, *args):
            pass

    server = HTTPServer(("127.0.0.1", 0), Handler)
    threading.Thread(target=server.serve_forever, daemon=True).start()
    base = f"http://127.0.0.1:{server.server_port}"
    try:
        status, headers, body = fetch.http_get(base + "/x", TOKEN)
        assert (status, headers["etag"], body) == (200, "tag", b"x" * 100)
        sent = {k.lower(): v for k, v in seen[0].items()}
        assert sent["authorization"] == f"Bearer {TOKEN}" and sent["accept"] == "application/vnd.github+json"
        assert sent["x-github-api-version"] == "2022-11-28" and sent["user-agent"] == "muse-hub"
        assert "if-none-match" not in sent
        assert fetch.http_get(base + "/x", TOKEN, "tag")[0] == 304
        assert fetch.http_get(base + "/missing", TOKEN)[0] == 404
        target = tmp_path / "zip"
        status, _, body = fetch.http_get(base + "/x", TOKEN, dest=target, limit=1000)
        assert (status, body, target.read_bytes()) == (200, b"", b"x" * 100)
        with pytest.raises(OSError):
            fetch.http_get(base + "/x", TOKEN, dest=target, limit=50)
    finally:
        server.shutdown()
        server.server_close()
    with pytest.raises(OSError):
        fetch.http_get(base + "/x", TOKEN)                            # nothing listening any more


def test_trust_builds_a_bundle_from_the_android_directories_and_falls_back_elsewhere(tmp_path):
    import ssl
    from hubboot import trust
    default = ssl.create_default_context()
    assert isinstance(trust.ssl_context(tmp_path, ca_dirs=(str(tmp_path / "nope"),)), ssl.SSLContext)
    empty = tmp_path / "empty"
    empty.mkdir()
    # An empty system store still gets the runtime's own bundle, when there is one.
    assert isinstance(trust.ssl_context(tmp_path, ca_dirs=(str(empty),)), ssl.SSLContext)
    assert (tmp_path / "trust.pem").exists() == bool(trust._bundles(tmp_path / "trust.pem")) and default is not None
    pem = ssl.get_default_verify_paths().cafile
    if pem and Path(pem).is_file():
        cas = tmp_path / "cas"
        cas.mkdir()
        (cas / "one.0").write_text("text before\n" + Path(pem).read_text()[:20000] + "\n")
        out = tmp_path / "live"
        context = trust.ssl_context(out, ca_dirs=(str(cas),))
        assert isinstance(context, ssl.SSLContext) and (out / "trust.pem").is_file()


# -- The hub's side ---------------------------------------------------------------------------------------------

LIVE = {"enabled": True, "repo": "o/r", "branch": "main", "state": "live", "sha": A, "message": "Bigger clock on Home",
        "author": "Bob", "at_ms": 1_700_000_000_000, "previous": True, "checked_ms": 1_700_000_050_000, "problem": "",
        "last_bad": None}
UNDONE = {"sha": B, "message": "Wider clock", "author": "Bob", "why": "ImportError: no module named x (hubcore/api.py:3)"}


class Stub(types.ModuleType):
    """Stands in for hubboot: what the hub reads from it and what it asks of it."""

    def __init__(self, value):
        super().__init__("hubboot")
        self.value, self.requests = value, []

    def status(self):
        if isinstance(self.value, Exception):
            raise self.value
        return self.value

    def request(self, action):
        self.requests.append(action)


@pytest.fixture
def stub(monkeypatch):
    module = Stub(dict(LIVE))
    monkeypatch.setitem(sys.modules, "hubboot", module)
    return module


def test_the_state_carries_live_and_follows_what_hubboot_says(tmp_path, native, stub):
    async def scenario():
        hub, _, _ = await boot_hub(tmp_path, native)
        hub._changed()
        await settle()
        assert native.state()["live"] == LIVE
        stub.value = {**LIVE, "state": "trying", "problem": "offline"}
        hub.tick()
        await settle()
        assert native.state()["live"]["state"] == "trying" and native.state()["live"]["problem"] == "offline"
        count = len(events(native, "state"))
        hub.tick()
        await settle()
        assert len(events(native, "state")) == count                 # nothing changed: nothing sent
        await hub.shutdown()
    run(scenario())


@pytest.mark.parametrize("value", [None, RuntimeError("boom"), "garbage"])
def test_the_state_says_null_when_hubboot_is_absent_or_misbehaves(tmp_path, native, monkeypatch, value):
    monkeypatch.setitem(sys.modules, "hubboot", None if value is None else Stub(value))      # None: import fails

    async def scenario():
        hub, _, _ = await boot_hub(tmp_path, native)
        hub.tick()
        hub._changed()
        await settle()
        assert native.state()["live"] is None
        status = (await call(hub, "a1", "hub.status"))["payload"]
        assert status["code"] == {"running": "factory", "state": "factory", "last_bad": None}
        refused = await call(hub, "a1", "hub.update.now")
        assert not refused["ok"] and "not available" in refused["error"]
        ui(hub, cmd="live", action="check")
        await settle()
        assert native.toasts() == []
        await hub.shutdown()
    run(scenario())


def test_the_live_command_passes_only_the_five_actions_to_hubboot(tmp_path, native, stub):
    async def scenario():
        hub, _, _ = await boot_hub(tmp_path, native)
        for action in ("check", "previous", "factory", "enable", "disable"):
            ui(hub, cmd="live", action=action)
        for action in ("format", "", None, 7, ["check"], "CHECK", "check "):
            ui(hub, cmd="live", action=action)
        ui(hub, cmd="live")
        await settle()
        assert stub.requests == ["check", "previous", "factory", "enable", "disable"]
        before = len(events(native, "state"))
        stub.value = {**LIVE, "state": "factory", "sha": "", "message": "", "author": "", "at_ms": 0}
        ui(hub, cmd="live", action="factory")
        await settle()
        assert len(events(native, "state")) > before and native.state()["live"]["state"] == "factory"
        await hub.shutdown()
    run(scenario())


def test_hub_update_now_checks_at_once_and_says_what_runs(tmp_path, native, stub):
    async def scenario():
        hub, _, _ = await boot_hub(tmp_path, native)
        assert (await call(hub, "a1", "hub.update.now")) == {"ok": True, "payload": {"checking": True, "running": "aaaaaaa"}}
        assert stub.requests == ["check"]
        stub.value = {**LIVE, "state": "factory", "sha": ""}
        assert (await call(hub, "a2", "hub.update.now"))["payload"] == {"checking": True, "running": "factory"}
        stub.value = {**LIVE, "problem": "no_token"}
        refused = await call(hub, "a1", "hub.update.now")
        assert not refused["ok"] and "no repository token" in refused["error"]
        stub.value = {**LIVE, "enabled": False}
        refused = await call(hub, "a1", "hub.update.now")
        assert not refused["ok"] and "switched off" in refused["error"]
        assert stub.requests == ["check", "check"]
        await hub.shutdown()
    run(scenario())


def test_hub_status_carries_what_code_is_running(tmp_path, native, stub):
    async def scenario():
        hub, _, _ = await boot_hub(tmp_path, native)
        stub.value = {**LIVE, "last_bad": UNDONE}
        hub.tick()
        await settle()
        code = (await call(hub, "a1", "hub.status"))["payload"]["code"]
        assert code == {"running": "aaaaaaa", "state": "live", "last_bad": {
            "sha": "bbbbbbb", "message": "Wider clock", "author": "Bob", "why": UNDONE["why"]}}
        await hub.shutdown()
    run(scenario())


def test_a_new_healthy_bundle_is_announced_once_with_a_toast_and_a_feed_line(tmp_path, native, stub):
    async def scenario():
        stub.value = {**LIVE, "state": "trying"}
        hub, _, _ = await boot_hub(tmp_path, native)
        for _ in range(3):
            hub.tick()
        await settle()
        assert native.toasts() == [] and [i for i in hub.feed if i["kind"] == "update"] == []       # not healthy yet
        stub.value = dict(LIVE)
        for _ in range(3):
            hub.tick()
        await settle()
        assert native.toasts() == ["Hub updated: Bigger clock on Home (by Bob)"]
        lines = [i for i in native.state()["feed"] if i["kind"] == "update"]
        assert len(lines) == 1 and lines[0]["text"] == "Bigger clock on Home (by Bob)"
        assert 23 * 3600_000 < lines[0]["expires"] - lines[0]["ts"] <= 24 * 3600_000
        assert json.loads((tmp_path / "live_notes.json").read_text())["announced"] == A
        await hub.shutdown()

        # A restart does not say it again; a different bundle does.
        native2 = type(native)()
        hub2, _, _ = await boot_hub(tmp_path, native2)
        hub2.tick()
        await settle()
        assert native2.toasts() == []
        stub.value = {**LIVE, "sha": C, "message": "Rain on Home", "author": "Ann"}
        hub2.tick()
        await settle()
        assert native2.toasts() == ["Hub updated: Rain on Home (by Ann)"]
        await hub2.shutdown()
    run(scenario())


def test_the_factory_code_and_an_unchanged_sha_are_never_announced(tmp_path, native, stub):
    async def scenario():
        stub.value = {**LIVE, "state": "factory", "sha": ""}
        hub, _, _ = await boot_hub(tmp_path, native)
        hub.tick()
        await settle()
        assert native.toasts() == [] and not (tmp_path / "live_notes.json").exists()
        await hub.shutdown()
    run(scenario())


def test_an_undone_commit_is_toasted_and_both_agents_are_told_in_the_hub_chat(tmp_path, native, stub):
    async def scenario():
        hub, _, sessions = await boot_hub(tmp_path, native)
        stub.value = {**LIVE, "state": "factory", "sha": "", "last_bad": UNDONE}
        hub.tick()
        await settle(lambda: sessions["a1"].sent and sessions["a2"].sent)
        assert [e for e in events(native, "toast")] == [
            {"type": "toast", "text": "An update by Bob did not work and was undone", "level": "error"}]
        line = ('Kitchen hub: the commit bbbbbbb "Wider clock" by Bob was undone on this hub. '
                'ImportError: no module named x (hubcore/api.py:3). Fix it before pushing again.')
        assert [m for m, _ in sessions["a1"].sent] == [line] and [m for m, _ in sessions["a2"].sent] == [line]
        for _ in range(3):                                            # not again, and not after a restart either
            hub.tick()
        await settle()
        assert len(sessions["a1"].sent) == 1 and len(native.toasts()) == 1
        await hub.shutdown()
        native2 = type(native)()
        hub2, _, sessions2 = await boot_hub(tmp_path, native2)
        hub2.tick()
        await settle()
        assert native2.toasts() == [] and sessions2["a1"].sent == []
        await hub2.shutdown()
    run(scenario())


def test_a_commit_that_needs_a_new_install_is_not_reported_to_the_agents_as_broken(tmp_path, native, stub):
    async def scenario():
        hub, clock, sessions = await boot_hub(tmp_path, native)
        stub.value = {**LIVE, "last_bad": {"sha": D, "message": "Muse Hub 0.17", "author": "Bob", "why": (
            "needs kernel 3 but this hub has 2: the hub needs a new install of the app")}}
        hub.tick()
        await settle()
        for session in sessions.values():
            assert session.sent == []                                 # nothing for them to fix
        assert "needs a new install on this tablet" in native.toasts()[-1]
        await hub.shutdown()
    run(scenario())


def test_the_undone_message_waits_for_a_conversation_to_end_and_for_an_agent_to_connect(tmp_path, native, stub):
    async def scenario():
        hub, _, sessions = await boot_hub(tmp_path, native)
        hub.call = {"agent": "a1", "view": types.SimpleNamespace(phase="listening", caption=""), "since": 0}
        stub.value = {**LIVE, "state": "factory", "sha": "", "last_bad": UNDONE}
        hub.tick()
        await settle()
        assert len(native.toasts()) == 1                              # the screen says it at once
        assert sessions["a1"].sent == [] and sessions["a2"].sent == []
        hub.call = None
        hub.agents["a2"].link = None                              # one agent is not connected yet
        from test_core import pair
        pair(tmp_path, "a2")                                      # but it is paired, so it will be
        hub.tick()
        await settle(lambda: sessions["a1"].sent)
        assert len(sessions["a1"].sent) == 1 and sessions["a2"].sent == []
        connect(hub, "a2", sessions["a2"])
        hub.tick()
        await settle(lambda: sessions["a2"].sent)
        assert len(sessions["a2"].sent) == 1 and hub._live_tell is None
        hub.tick()
        await settle()
        assert len(sessions["a1"].sent) == 1 and len(sessions["a2"].sent) == 1
        await hub.shutdown()
    run(scenario())


def test_an_unpaired_agent_is_not_waited_for(tmp_path, native, stub):
    async def scenario():
        hub, _, sessions = await boot_hub(tmp_path, native)
        hub.agents["a2"].link = None
        config.delete_json(config.PAIRING_FILE, hub.agents["a2"].directory)      # never paired
        stub.value = {**LIVE, "state": "factory", "sha": "", "last_bad": UNDONE}
        hub.tick()
        await settle(lambda: sessions["a1"].sent)
        assert hub._live_tell is None and sessions["a2"].sent == []
        await hub.shutdown()
    run(scenario())


def test_the_api_reports_busy_during_a_conversation_or_a_pairing(tmp_path, native, monkeypatch):
    async def scenario():
        hub, _, _ = await boot_hub(tmp_path, native)
        monkeypatch.setattr(api_module, "_hub", hub)
        assert api_module.busy() is False and hub.busy() is False
        hub.call = {"agent": "a1"}
        assert api_module.busy() is True
        hub.call = None
        hub.pairing = {"agent": "a1"}
        assert api_module.busy() is True
        hub.pairing = None
        monkeypatch.setattr(api_module, "_hub", None)
        assert api_module.busy() is False
        await hub.shutdown()
    run(scenario())
    assert core_module.Hub.busy


def test_the_guide_tells_an_agent_where_the_code_lives_and_the_command_exists():
    from hubcore.commands import GUIDE, SPECS
    assert "`app/src/main/assets/ui`" in GUIDE and "`app/src/main/python/hubcore`" in GUIDE
    assert "undone and\n  reported in the hub chat" in GUIDE and "`hub.update.now`" in GUIDE
    assert SPECS["hub.update.now"]["required"] == {} and SPECS["hub.update.now"]["optional"] == {}


# -- An install and the repository -------------------------------------------------------------------------

class CompareNet(Net):
    """GitHub that can also say how the head stands to the commit the app was built from."""

    def __init__(self, how="ahead", status=200):
        super().__init__()
        self.how, self.compare_status = how, status

    def compares(self):
        return [c for c in self.calls if "/compare/" in c[0]]

    def __call__(self, url, token, etag="", dest=None):
        if "/compare/" in url:
            self.calls.append((url, token, etag))
            if self.error is not None:
                raise self.error
            return self.compare_status, {}, json.dumps({"status": self.how}).encode()
        return super().__call__(url, token, etag, dest)


BUILT = "b" * 40


@hb
@pytest.mark.parametrize("how, status, applied", [
    ("ahead", 200, True),            # the repository moved past the install: follow it
    ("identical", 200, False),
    ("behind", 200, False),          # the install is newer than the repository
    ("diverged", 200, False),
    ("ahead", 404, False),           # built from a commit that was never pushed
])
def test_an_install_wins_until_the_repository_moves_past_it(tmp_path, native, box, monkeypatch, how, status, applied):
    files, net = tmp_path / "files", CompareNet(how, status)
    configure(files)
    net.zip = make_zip(repo_files(bundle_files("newer")))
    stamp(monkeypatch, hubcore_hash="built-logic", ui_hash="built-ui", apk="apk1", git_head=BUILT, dirty=False)
    rt, _ = up(tmp_path, native, net=net)
    update.check(rt)
    settle_restart(rt)
    assert len(net.compares()) == 1 and net.compares()[0][0].endswith(f"/compare/{BUILT}...{A}")
    assert (len(net.zipballs()) == 1) is applied
    assert (native.named("liveRestart") == [()]) is applied
    assert read_state(files)["trying"] == (A if applied else None)
    assert hubboot.status()["problem"] == ""
    if not applied:
        update.check(rt)                                   # settled: the same head is not asked about again
        assert len(net.compares()) == 1


@hb
def test_a_build_with_uncommitted_work_or_from_the_head_itself_asks_nothing_and_fetches_nothing(
        tmp_path, native, box, monkeypatch):
    files, net = tmp_path / "files", CompareNet("ahead")
    configure(files)
    net.zip = make_zip(repo_files(bundle_files("newer")))
    stamp(monkeypatch, hubcore_hash="x", ui_hash="y", apk="apk1", git_head=BUILT, dirty=True)
    rt, _ = up(tmp_path, native, net=net)
    update.check(rt)
    assert not net.compares() and not net.zipballs() and native.calls == []
    hubboot.stop()
    net2 = CompareNet("ahead")
    net2.zip = net.zip
    stamp(monkeypatch, hubcore_hash="x", ui_hash="y", apk="apk1", git_head=A, dirty=False)
    rt, _ = up(tmp_path, native, net=net2)
    update.check(rt)
    assert not net2.compares() and not net2.zipballs() and native.calls == []


@hb
def test_a_compare_that_cannot_be_asked_is_tried_again_and_a_live_bundle_needs_no_compare(
        tmp_path, native, box, monkeypatch):
    files, net = tmp_path / "files", CompareNet("ahead", 500)
    configure(files)
    net.zip = make_zip(repo_files(bundle_files("newer")))
    stamp(monkeypatch, hubcore_hash="x", ui_hash="y", apk="apk1", git_head=BUILT, dirty=False)
    rt, _ = up(tmp_path, native, net=net)
    update.check(rt)
    assert hubboot.status()["problem"] == "offline" and not net.zipballs()
    net.compare_status = 200
    update.check(rt)                                       # asked again, and this time followed
    settle_restart(rt)
    assert len(net.compares()) == 2 and len(net.zipballs()) == 1 and read_state(files)["trying"] == A


def test_trust_includes_the_runtime_bundle_ahead_of_the_system_store(tmp_path, monkeypatch):
    """An older tablet's system store lacks roots GitHub uses now; the runtime's own bundle has them."""
    import ssl
    from hubboot import trust
    pem = ssl.get_default_verify_paths().cafile or ssl.get_default_verify_paths().openssl_cafile
    if not pem or not Path(pem).is_file():
        pytest.skip("no default CA bundle on this machine")
    blocks = trust._PEM_BLOCK.findall(Path(pem).read_text(encoding="ascii", errors="ignore"))
    assert len(blocks) > 2
    runtime = tmp_path / "runtime.pem"
    runtime.write_text(blocks[0] + "\n", encoding="ascii")
    system = tmp_path / "system"
    system.mkdir()
    (system / "a.0").write_text(blocks[1] + "\n", encoding="ascii")
    monkeypatch.setenv("SSL_CERT_FILE", str(runtime))
    out = tmp_path / "live"
    trust.ssl_context(out, ca_dirs=(str(system),))
    written = trust._PEM_BLOCK.findall((out / "trust.pem").read_text(encoding="ascii"))
    ders = {ssl.PEM_cert_to_DER_cert(b) for b in written}
    assert ssl.PEM_cert_to_DER_cert(blocks[0]) in ders and ssl.PEM_cert_to_DER_cert(blocks[1]) in ders
    # The bundle it writes is never read back as a source of itself.
    monkeypatch.setenv("SSL_CERT_FILE", str(out / "trust.pem"))
    assert str(out / "trust.pem") not in trust._bundles(out / "trust.pem")


def test_a_network_failure_names_its_reason_in_the_log_and_never_the_token(tmp_path, native, box, caplog):
    import logging
    files = tmp_path / "files"
    configure(files)
    net = Net()
    net.error = OSError("SSLCertVerificationError: certificate verify failed")
    rt, _ = up(tmp_path, native, net=net)
    with caplog.at_level(logging.WARNING, logger="hubboot"):
        update.check(rt)
    text = "\n".join(r.getMessage() for r in caplog.records)
    assert "SSLCertVerificationError" in text and TOKEN not in text
    assert hubboot.status()["problem"] == "offline"
