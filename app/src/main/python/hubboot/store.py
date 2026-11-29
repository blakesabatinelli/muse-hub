"""files/live/state.json, config.json and the token. Every write is atomic
and goes through one lock. Nothing here ever logs or returns the token."""

from __future__ import annotations

import json
import logging
import os
import re
import threading
from pathlib import Path

log = logging.getLogger("hubboot")

SHA = re.compile(r"[0-9a-f]{7,64}")
REPO = re.compile(r"[A-Za-z0-9_.-]{1,100}/[A-Za-z0-9_.-]{1,100}")
BRANCH = re.compile(r"[A-Za-z0-9_./-]{1,100}")
MAX_BAD = 50
MAX_INFO = 30


def is_sha(value) -> bool:
    return isinstance(value, str) and SHA.fullmatch(value) is not None


def _text(value, limit: int) -> str:
    return " ".join(str(value).split())[:limit] if isinstance(value, str) else ""


def blank() -> dict:
    return {"current": None, "previous": None, "trying": None, "boots": 0, "bad": [], "enabled": True,
            "etag": "", "checked_ms": 0, "apk": "", "info": {}, "last_bad": None}


def clean(raw) -> dict:
    """Whatever was on disk, forced into the right shape."""
    data = blank()
    if not isinstance(raw, dict):
        return data
    for key in ("current", "previous", "trying"):
        data[key] = raw.get(key) if is_sha(raw.get(key)) else None
    boots = raw.get("boots")
    data["boots"] = boots if isinstance(boots, int) and not isinstance(boots, bool) and boots >= 0 else 0
    if isinstance(raw.get("bad"), list):
        data["bad"] = [sha for sha in raw["bad"] if is_sha(sha)][-MAX_BAD:]
    if isinstance(raw.get("enabled"), bool):
        data["enabled"] = raw["enabled"]
    data["etag"] = _text(raw.get("etag"), 200)
    checked = raw.get("checked_ms")
    data["checked_ms"] = checked if isinstance(checked, int) and not isinstance(checked, bool) else 0
    data["apk"] = _text(raw.get("apk"), 64)
    if isinstance(raw.get("info"), dict):
        for sha, entry in list(raw["info"].items())[-MAX_INFO:]:
            if is_sha(sha) and isinstance(entry, dict):
                at = entry.get("at_ms")
                data["info"][sha] = {"message": _text(entry.get("message"), 120), "author": _text(entry.get("author"), 60),
                                     "at_ms": at if isinstance(at, int) and not isinstance(at, bool) else 0}
    last = raw.get("last_bad")
    if isinstance(last, dict) and is_sha(last.get("sha")):
        data["last_bad"] = {"sha": last["sha"], "message": _text(last.get("message"), 120),
                            "author": _text(last.get("author"), 60), "why": _text(last.get("why"), 300)}
    return data


class Store:
    def __init__(self, live_dir) -> None:
        self.dir = Path(live_dir)
        self.path = self.dir / "state.json"
        self.lock = threading.RLock()
        self.data = blank()

    def load(self) -> None:
        """Missing or corrupt files are treated as empty; the caller saves a fresh one."""
        with self.lock:
            try:
                raw = json.loads(self.path.read_text(encoding="utf-8"))
            except (OSError, ValueError):
                raw = None
            self.data = clean(raw)

    def save(self) -> None:
        with self.lock:
            try:
                self.dir.mkdir(parents=True, exist_ok=True)
                tmp = self.path.with_suffix(".tmp")
                tmp.write_text(json.dumps(self.data, separators=(",", ":")), encoding="utf-8")
                os.chmod(tmp, 0o600)
                os.replace(tmp, self.path)
            except OSError as exc:
                log.warning("could not save the live state (%s)", type(exc).__name__)

    def remember(self, sha: str, message: str, author: str, at_ms: int) -> None:
        with self.lock:
            info = self.data["info"]
            info.pop(sha, None)
            info[sha] = {"message": _text(message, 120), "author": _text(author, 60), "at_ms": int(at_ms)}
            while len(info) > MAX_INFO:
                info.pop(next(iter(info)))

    def about(self, sha) -> dict:
        with self.lock:
            return dict(self.data["info"].get(sha) or {"message": "", "author": "", "at_ms": 0})

    def mark_bad(self, sha: str) -> None:
        with self.lock:
            bad = self.data["bad"]
            if sha not in bad:
                bad.append(sha)
            del bad[:-MAX_BAD]
            for key in ("current", "previous", "trying"):
                if self.data[key] == sha:
                    self.data[key] = None
            if self.data["trying"] is None:
                self.data["boots"] = 0

    def undo(self, sha: str, why: str) -> None:
        """A commit that was tried and refused: bad, and the last one the agents are told about."""
        with self.lock:
            self.mark_bad(sha)
            about = self.about(sha)
            self.data["last_bad"] = {"sha": sha, "message": about["message"], "author": about["author"],
                                     "why": _text(why, 300)}


def read_config(live_dir) -> tuple[str, str]:
    """(repo, branch), or ("", "") when live updates are not set up."""
    try:
        raw = json.loads((Path(live_dir) / "config.json").read_text(encoding="utf-8"))
    except (OSError, ValueError):
        return "", ""
    if not isinstance(raw, dict):
        return "", ""
    repo = raw.get("repo")
    branch = raw.get("branch", "main")
    if not isinstance(repo, str) or REPO.fullmatch(repo) is None:
        return "", ""
    if not isinstance(branch, str) or BRANCH.fullmatch(branch) is None or ".." in branch:
        branch = "main"
    return repo, branch


def read_token(live_dir) -> str:
    try:
        return (Path(live_dir) / "repo_token").read_text(encoding="utf-8", errors="ignore").strip()
    except OSError:
        return ""
