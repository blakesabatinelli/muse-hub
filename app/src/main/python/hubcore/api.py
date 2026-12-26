"""The functions the Kotlin shell calls. See docs/PROTOCOL.md."""

from __future__ import annotations

import logging
import threading
from pathlib import Path

from hubcore import env
from hubcore.core import Hub

log = logging.getLogger("hubcore")
_hub: Hub | None = None
_lock = threading.Lock()


def start(files_dir: str, import_dir: str, timezone: str, native) -> str:
    """Boot the core. Returns "" on success or a message to show the user."""
    global _hub
    with _lock:
        if _hub is not None:
            return ""
        logging.basicConfig(level=logging.INFO, format="%(name)s: %(message)s")
        # WebSocket debug logs include the Authorization header; never enable them.
        logging.getLogger("websockets").setLevel(logging.WARNING)
        try:
            counts = env.prepare_trust_store(Path(files_dir) / "trust")
            log.info("trust store: %(kept)d roots kept, %(dropped)d distrusted dropped", counts)
        except Exception as exc:
            log.exception("trust store setup failed")
            return f"Could not set up TLS certificates: {exc}"
        hub = Hub(files_dir, import_dir, str(timezone or "UTC"), native)
        hub.start_thread()
        _hub = hub
        return ""


def stop() -> None:
    global _hub
    with _lock:
        hub, _hub = _hub, None
    if hub is not None:
        hub.stop_thread()


def busy() -> bool:
    """True while a restart would be noticed: a conversation, a pairing, a timer ringing or about to
    (hubboot waits for this before it restarts the app for a live update)."""
    hub = _hub
    return bool(hub is not None and hub.busy())


def health() -> dict | None:
    """How the running hub is doing (``Hub.health``), None when there is none. hubboot trusts new code
    only when this says the loop is turning and the screen has drawn itself."""
    hub = _hub
    return None if hub is None else hub.health()


def command(raw: str) -> None:
    if _hub is not None:
        _hub.command(str(raw))


def on_wake(phrase: str) -> None:
    hub = _hub
    if hub is not None:
        hub._post(hub.on_wake, str(phrase))


def push_mic(pcm) -> None:
    if _hub is not None:
        _hub.push_mic(pcm)


def mic_status(ok, wake_ready, detail: str = "") -> None:
    if _hub is not None:
        _hub.mic_status(bool(ok), bool(wake_ready), str(detail or ""))


def music_state(raw) -> None:
    if _hub is not None:
        _hub.music_state(str(raw))


def ble_write(packet) -> None:
    if _hub is not None:
        _hub.ble_write(packet)


def ble_event(name: str, detail: str = "") -> None:
    if _hub is not None:
        _hub.ble_event(str(name), str(detail or ""))
