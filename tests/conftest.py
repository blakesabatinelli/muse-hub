"""Test setup: put the app's Python on the path, plus the Muse SDK's own test
fakes when a checkout is available (set MUSE_SDK_TESTS, or clone the SDK next
to this project as ../vendor/muse-gadget-sdk). Tests that need the fakes skip
without them."""

from __future__ import annotations

import os
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT / "app/src/main/python"))
_sdk_tests = Path(os.environ.get("MUSE_SDK_TESTS")
                  or ROOT.parent / "vendor/muse-gadget-sdk/linux/tests")
if _sdk_tests.is_dir():
    sys.path.insert(0, str(_sdk_tests))
SDK_TESTS = _sdk_tests if _sdk_tests.is_dir() else None


@pytest.fixture(autouse=True)
def _trust_store_is_clean(request, monkeypatch):
    if request.module.__name__.endswith("test_env"):
        return
    from musegadget import tls
    monkeypatch.setattr(tls, "trust_store_problem", lambda: None)


class FakeNative:
    """Records everything the core asks the hardware to do."""

    def __init__(self) -> None:
        self.events: list[dict] = []
        self.calls: list[tuple] = []
        self.speaker = bytearray()
        self.ble_packets: list[bytes] = []

    def emit(self, raw: str) -> None:
        import json
        self.events.append(json.loads(raw))

    def state(self) -> dict:
        return next(e for e in reversed(self.events) if e["type"] == "state")

    def toasts(self) -> list[str]:
        return [e["text"] for e in self.events if e["type"] == "toast"]

    def named(self, name: str) -> list[tuple]:
        return [c[1:] for c in self.calls if c[0] == name]

    def micMode(self, mode): self.calls.append(("micMode", mode))
    def wakePhrases(self, raw): self.calls.append(("wakePhrases", raw))
    def chime(self, name): self.calls.append(("chime", name))
    def say(self, text): self.calls.append(("say", text))
    voice = True                                                # the tablet has a speech engine for announcements
    def canSay(self): return self.voice
    def bleOpen(self, name): self.calls.append(("bleOpen", name))
    def bleClose(self): self.calls.append(("bleClose",))
    def bleMtu(self): return 185
    def bleDisconnect(self, delay_ms): self.calls.append(("bleDisconnect", delay_ms))
    def bleSend(self, packet): self.ble_packets.append(bytes(packet))

    def speakerWrite(self, pcm) -> int:
        self.speaker.extend(pcm)
        return 0

    def openArticle(self, url, title): self.calls.append(("openArticle", url, title))
    def closeArticle(self): self.calls.append(("closeArticle",))
    def speakerGain(self, percent): self.calls.append(("speakerGain", percent))
    def music(self, action, arg): self.calls.append(("music", action, arg))
    def musicVolume(self, percent): self.calls.append(("musicVolume", percent))
    def musicRefresh(self): self.calls.append(("musicRefresh",))
    camera_image = b"\xff\xd8" + b"0" * 100 + b"\xff\xd9"     # what cameraShot returns; b"" means it failed
    camera_problem = "none"                                     # what cameraProblem then says
    camera_delay = 0.0                                          # seconds the shot takes
    def cameraShot(self, facing):
        import time
        self.calls.append(("cameraShot", facing))
        time.sleep(self.camera_delay)
        return self.camera_image
    def cameraProblem(self): return self.camera_problem
    ambient = 0
    def ambientLevel(self): return self.ambient
    name_ms = 290                                               # how much of a question's start may be the name
    def nameMs(self): return self.name_ms
    def wakeSensitivity(self, level): self.calls.append(("wakeSensitivity", level))
    def liveReloadUi(self, root): self.calls.append(("liveReloadUi", root))
    def liveRestart(self): self.calls.append(("liveRestart",))

    def speakerFlush(self) -> int:
        self.calls.append(("speakerFlush",))
        return 0


@pytest.fixture
def native():
    return FakeNative()
