"""What must survive a restart, a live update or a power cut: timers, cards and agents' views.

``Keeper`` writes small JSON files off the event loop, newest version only, each one atomically and
synced to the tablet's storage (the SDK's own ``save_json``). The ``read_*`` functions take what was
written back in, one entry at a time: an entry that does not look right is left out, never repaired
and never allowed to stop the hub from starting.
"""

from __future__ import annotations

import asyncio
import json
import logging

from musegadget import config

log = logging.getLogger(__name__)

TIMERS_FILE = "timers.json"
CARDS_FILE = "cards.json"
# Not "reply": what an assistant said in a conversation is shown for a while and never written to storage.
CARD_KINDS = ("card", "announce", "timer", "handoff", "camera", "update")


class Keeper:
    """Saves files in ``directory``. ``save`` is called on the event loop and returns at once."""

    def __init__(self, directory) -> None:
        self._directory = directory
        self._waiting: dict[str, str] = {}
        self._written: dict[str, str] = {}
        self._task: asyncio.Task | None = None

    def save(self, name: str, data: dict) -> None:
        text = json.dumps(data, separators=(",", ":"))
        if text == self._waiting.get(name, self._written.get(name)):
            return
        self._waiting[name] = text
        if self._task is None or self._task.done():
            self._task = asyncio.create_task(self._write())

    async def _write(self) -> None:
        while self._waiting:
            name = next(iter(self._waiting))
            text = self._waiting.pop(name)
            try:
                await asyncio.to_thread(config.save_json, name, json.loads(text), self._directory)
            except OSError as exc:
                log.warning("could not save %s (%s)", name, type(exc).__name__)
                self._written.pop(name, None)
            else:
                self._written[name] = text

    async def close(self) -> None:
        """Wait until everything handed over is written."""
        if self._task is not None:
            await asyncio.wait({self._task}, timeout=5)


def _entries(raw, key: str) -> list:
    rows = raw.get(key) if isinstance(raw, dict) else None
    return [row for row in rows if isinstance(row, dict)] if isinstance(rows, list) else []


def _whole(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool) and value >= 0


def _rows(value, texts: tuple[str, ...]) -> bool:
    """A list of small objects, each with these non-empty strings."""
    return isinstance(value, list) and all(
        isinstance(row, dict) and all(isinstance(row.get(key), str) and row[key] for key in texts) for row in value)


def read_timers(raw, agents) -> list[dict]:
    timers = []
    for row in _entries(raw, "timers"):
        if (isinstance(row.get("id"), str) and row["id"] and isinstance(row.get("label"), str) and row["label"]
                and row.get("agent") in agents and _whole(row.get("ends")) and row["ends"] > 0):
            timers.append({"id": row["id"], "label": row["label"][:40], "agent": row["agent"], "ends": row["ends"],
                           "rang": row["rang"] if _whole(row.get("rang")) else 0})
    return timers


def read_cards(raw, agents, now_ms: int) -> list[dict]:
    cards = []
    for row in _entries(raw, "feed"):
        if not (all(isinstance(row.get(key), str) for key in ("id", "agent", "kind", "title", "text"))
                and row["id"] and row["kind"] in CARD_KINDS and (row["agent"] in agents or row["agent"] == "hub")
                and _whole(row.get("ts")) and (row.get("expires") is None or _whole(row["expires"]))):
            continue
        if row["expires"] is not None and row["expires"] <= now_ms:
            continue
        if "buttons" in row and not _rows(row["buttons"], ("id", "label")):
            continue
        if "checklist" in row and not _rows(row["checklist"], ("id", "text")):
            continue
        cards.append(row)
    return cards


def read_views(raw, agents, now_ms: int) -> dict[str, dict]:
    views = {}
    for row in _entries(raw, "views"):
        if (row.get("agent") in agents and all(isinstance(row.get(key), str) and row[key] for key in ("id", "title"))
                and _whole(row.get("ts")) and _whole(row.get("expires")) and row["expires"] > now_ms
                and _rows(row.get("blocks"), ("id", "type"))):
            views[row["agent"]] = row
    return views
