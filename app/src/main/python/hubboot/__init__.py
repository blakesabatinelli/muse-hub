"""The kernel's loader for live updates. The app starts this, not ``hubcore``.

Never imports ``hubcore`` at import time and works whatever ``hubcore`` does.
Standard library only. See "Live updates" in docs/PROTOCOL.md.
"""

from __future__ import annotations

import logging
import threading

from .boot import KERNEL, Runtime

__all__ = ["KERNEL", "start", "stop", "ui_root", "ui_ready", "status", "request", "runtime"]

log = logging.getLogger("hubboot")

_rt: Runtime | None = None
_lock = threading.Lock()


def start(files_dir, import_dir, timezone, native, *, clock=None, sleep=None, wall=None, net=None,
          busy=None, threads=True) -> str:
    """Pick the code to run, import ``hubcore.api`` from it and call its ``start``.
    Returns "" or the problem text of the code that finally ran. The keyword arguments are for tests."""
    global _rt
    with _lock:
        if _rt is not None:
            _rt.stop()
        runtime = _rt = Runtime(str(files_dir), str(import_dir), str(timezone or "UTC"), native, clock=clock,
                                sleep=sleep, wall=wall, net=net, busy=busy, threads=threads)
    return runtime.start()


def stop() -> None:
    global _rt
    with _lock:
        runtime, _rt = _rt, None
    if runtime is not None:
        runtime.stop()


def ui_root() -> str:
    runtime = _rt
    return runtime.ui_root() if runtime is not None else ""


def ui_ready() -> None:
    runtime = _rt
    if runtime is not None:
        runtime.ui_ready()


def status() -> dict | None:
    runtime = _rt
    return runtime.status() if runtime is not None else None


def request(action) -> None:
    runtime = _rt
    if runtime is not None:
        runtime.request(action)


def runtime() -> Runtime | None:
    """The running instance (for tests)."""
    return _rt
