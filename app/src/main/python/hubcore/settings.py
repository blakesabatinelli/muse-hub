"""Hub settings: defaults, validation and storage."""

from __future__ import annotations

import copy
import json
import os
import re
from pathlib import Path

SETTINGS_FILE = "settings.json"
AGENT_IDS = ("a1", "a2")   # fixed, opaque slots (never shown to people); names and wake phrases are editable
_COLOR = re.compile(r"#[0-9a-fA-F]{6}")
_HHMM = re.compile(r"([01]\d|2[0-3]):[0-5]\d")
_WAKE = re.compile(r"[a-z][a-z' ]{1,39}")
NEWS_CATEGORIES = ("General", "Tech", "Business", "Entertainment")
MAX_NEWS_FEEDS = 20
# Every feed list an earlier version shipped as its default. A hub whose list
# is exactly one of these (in any order, old or new shape) never customised
# its feeds, so it moves to the current defaults.
SHIPPED_NEWS_FEEDS = (
    frozenset({"https://feeds.npr.org/1001/rss.xml", "https://feeds.bbci.co.uk/news/rss.xml"}),    # v0.1, v0.2
    frozenset({                                                                                     # v0.3, v0.4
        "https://feeds.npr.org/1001/rss.xml", "https://feeds.bbci.co.uk/news/rss.xml",
        "https://rss.nytimes.com/services/xml/rss/nyt/HomePage.xml", "https://www.theguardian.com/us-news/rss",
        "https://www.theverge.com/rss/index.xml", "https://feeds.arstechnica.com/arstechnica/index",
        "https://techcrunch.com/feed/", "https://feeds.content.dowjones.io/public/rss/mw_topstories",
        "https://www.cnbc.com/id/100003114/device/rss/rss.html", "https://feeds.bbci.co.uk/news/business/rss.xml",
        "https://variety.com/feed/", "https://deadline.com/feed/"}),
)

# What each agent may do on the hub beyond cards, timers and announcements.
# speak_first: "off" never; "ask" shows a prompt somebody has to accept; "open"
# opens the microphone itself after a short on-screen warning.
PERMISSIONS = {"screen": True, "views": True, "announce": True, "settings": True, "handoff": True, "design": True,
               "music": True, "house": True, "camera": False, "speak_first": "ask"}
SPEAK_FIRST = ("off", "ask", "open")

DEFAULTS = {
    # Wake phrases are "hey" plus the name in lower case. The recogniser on the tablet only knows
    # words from its speech model's vocabulary; ordinary English words such as these are safe.
    "agents": [
        {"id": "a1", "name": "Assistant", "wake": ["hey assistant"], "color": "#0E5A6B", "calendar": True,
         "permissions": dict(PERMISSIONS)},
        {"id": "a2", "name": "Second assistant", "wake": ["hey second assistant"], "color": "#B4532A",
         "calendar": True, "permissions": dict(PERMISSIONS)},
    ],
    # No location until someone sets one: the weather page then says so. A name without coordinates
    # (lat and lon null) is a place still to be looked up.
    "location": {"name": "", "lat": None, "lon": None},
    "unit": "F",
    "calendars": [],
    # Feeds marked "checked" answered an ordinary automated reader in Nov 2026.
    # The rest are well-known addresses that would not answer the build
    # sandbox; Settings shows on the tablet whether each one loads.
    "news_feeds": [
        {"url": "https://feeds.npr.org/1001/rss.xml", "category": "General"},
        {"url": "https://feeds.bbci.co.uk/news/rss.xml", "category": "General"},
        {"url": "https://www.pbs.org/newshour/feeds/rss/headlines", "category": "General"},        # checked
        {"url": "https://www.cbsnews.com/latest/rss/main", "category": "General"},                 # checked
        {"url": "https://rss.nytimes.com/services/xml/rss/nyt/HomePage.xml", "category": "General"},
        {"url": "https://techcrunch.com/feed/", "category": "Tech"},                               # checked
        {"url": "https://www.engadget.com/rss.xml", "category": "Tech"},                           # checked
        {"url": "https://feeds.npr.org/1019/rss.xml", "category": "Tech"},                         # checked
        {"url": "https://www.theverge.com/rss/index.xml", "category": "Tech"},
        {"url": "https://feeds.arstechnica.com/arstechnica/index", "category": "Tech"},
        {"url": "https://feeds.content.dowjones.io/public/rss/mw_topstories", "category": "Business"},   # checked
        {"url": "https://fortune.com/feed/", "category": "Business"},                              # checked
        {"url": "https://feeds.npr.org/1006/rss.xml", "category": "Business"},                     # checked
        {"url": "https://www.cnbc.com/id/100003114/device/rss/rss.html", "category": "Business"},
        {"url": "https://feeds.npr.org/1048/rss.xml", "category": "Entertainment"},                # checked
        {"url": "https://variety.com/feed/", "category": "Entertainment"},
        {"url": "https://deadline.com/feed/", "category": "Entertainment"},
    ],
    # How often the hub asks the agents for their owners' calendars. Each request
    # shows up as a message in the owner's Muse app, so the default is sparing.
    "calendar_sync": "three_daily",     # "hourly" | "three_daily" (7, 12, 5) | "daily" (7) | "manual"
    "call_idle_s": 20,
    "mic_threshold": 0,
    "wake_sensitivity": 3,
    "voice_gain": 70,
    "theme": "auto",
    "night": {"start": "22:00", "end": "06:00"},
    "timezone": "UTC",      # the app passes the tablet's own zone; this is only the last resort
}


DEFAULTS_BY_ID = {agent["id"]: agent for agent in DEFAULTS["agents"]}


def _text(value, limit: int, default: str = "") -> str:
    return value.strip()[:limit] if isinstance(value, str) and value.strip() else default


def _number(value, low: float, high: float, default: float) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        try:
            value = float(value)
        except (TypeError, ValueError):
            return default
    return value if low <= value <= high else default


def _https(value) -> str:
    url = _text(value, 2048)
    if url.lower().startswith("webcal://"):
        url = "https://" + url[len("webcal://"):]
    return url if url.lower().startswith("https://") else ""


def default_wake(name: str) -> list[str]:
    """The wake phrase a name gets when nobody chose one: "hey" and the name in lower case."""
    phrase = " ".join(f"hey {name}".lower().split())
    return [phrase] if _WAKE.fullmatch(phrase) else []


def clean_wake(phrases, default: list[str]) -> list[str]:
    """Lowercase wake phrases the recogniser can match: letters, spaces, apostrophes."""
    if isinstance(phrases, str):
        phrases = phrases.split(",")
    result: list[str] = []
    for phrase in phrases if isinstance(phrases, list) else []:
        if not isinstance(phrase, str):
            continue
        phrase = " ".join(phrase.lower().split())
        if _WAKE.fullmatch(phrase) and phrase not in result:
            result.append(phrase)
    return result[:4] or list(default)


def clean(raw, timezone: str | None = None) -> dict:
    """Settings in the documented shape; anything invalid falls back to the default."""
    raw = raw if isinstance(raw, dict) else {}
    out = copy.deepcopy(DEFAULTS)
    if timezone:
        out["timezone"] = timezone

    given = {a.get("id"): a for a in raw.get("agents", []) if isinstance(a, dict)} \
        if isinstance(raw.get("agents"), list) else {}
    taken: set[str] = set()
    for agent in out["agents"]:
        source = given.get(agent["id"], {})
        agent["name"] = _text(source.get("name"), 24, agent["name"])
        color = source.get("color")
        if isinstance(color, str) and _COLOR.fullmatch(color):
            agent["color"] = color
        if isinstance(source.get("calendar"), bool):
            agent["calendar"] = source["calendar"]
        allowed = source.get("permissions") if isinstance(source.get("permissions"), dict) else {}
        for key, default in PERMISSIONS.items():
            value = allowed.get(key)
            if key == "speak_first":
                agent["permissions"][key] = value if value in SPEAK_FIRST else default
            else:
                agent["permissions"][key] = value if isinstance(value, bool) else default
        # Wake phrases nobody chose follow the name; a name that cannot be spoken as a phrase
        # (digits, symbols) keeps the slot's own.
        slot_wake = agent["wake"]
        fallback = default_wake(agent["name"]) or slot_wake
        wake = [p for p in clean_wake(source.get("wake"), fallback) if p not in taken]
        agent["wake"] = (wake or [p for p in dict.fromkeys(fallback + slot_wake) if p not in taken]
                         or ["okay " + DEFAULTS_BY_ID[agent["id"]]["name"].lower()])
        taken.update(agent["wake"])

    location = raw.get("location")
    if isinstance(location, dict):
        lat = _number(location.get("lat"), -90, 90, None)
        lon = _number(location.get("lon"), -180, 180, None)
        name = _text(location.get("name"), 60)
        if lat is not None and lon is not None:
            out["location"] = {"name": name or "Home", "lat": lat, "lon": lon}
        elif name and location.get("lat") in (None, "") and location.get("lon") in (None, ""):
            out["location"] = {"name": name, "lat": None, "lon": None}      # the hub looks the place up
    if raw.get("unit") in ("F", "C"):
        out["unit"] = raw["unit"]

    if isinstance(raw.get("calendars"), list):
        calendars = []
        for entry in raw["calendars"][:8]:
            if isinstance(entry, dict) and (url := _https(entry.get("url"))):
                calendars.append({"name": _text(entry.get("name"), 30, "Calendar"), "url": url})
        out["calendars"] = calendars
    if isinstance(raw.get("news_feeds"), list):
        given_feeds = raw["news_feeds"]
        given_urls = frozenset(
            entry if isinstance(entry, str) else entry.get("url") if isinstance(entry, dict) else None
            for entry in given_feeds)
        if given_urls not in SHIPPED_NEWS_FEEDS:
            feeds, seen = [], set()
            for entry in given_feeds:
                if isinstance(entry, str):
                    entry = {"url": entry}
                if not isinstance(entry, dict):
                    continue
                url = _https(entry.get("url"))
                if url and url not in seen:
                    seen.add(url)
                    category = entry.get("category")
                    feeds.append({"url": url,
                                  "category": category if category in NEWS_CATEGORIES else "General"})
            out["news_feeds"] = feeds[:MAX_NEWS_FEEDS]

    if raw.get("calendar_sync") in ("hourly", "three_daily", "daily", "manual"):
        out["calendar_sync"] = raw["calendar_sync"]
    out["call_idle_s"] = int(_number(raw.get("call_idle_s"), 8, 120, out["call_idle_s"]))
    out["mic_threshold"] = int(_number(raw.get("mic_threshold"), 0, 32767, out["mic_threshold"]))
    out["wake_sensitivity"] = int(_number(raw.get("wake_sensitivity"), 1, 5, out["wake_sensitivity"]))
    out["voice_gain"] = int(_number(raw.get("voice_gain"), 30, 100, out["voice_gain"]))
    if raw.get("theme") in ("auto", "light", "dark"):
        out["theme"] = raw["theme"]
    night = raw.get("night")
    if isinstance(night, dict):
        for key in ("start", "end"):
            if isinstance(night.get(key), str) and _HHMM.fullmatch(night[key]):
                out["night"][key] = night[key]
    zone = raw.get("timezone")
    if isinstance(zone, str) and re.fullmatch(r"[A-Za-z0-9_+\-/]{1,64}", zone):
        out["timezone"] = zone
    return out


def changed_only(base, edited, current):
    """``current`` with the changes somebody made between ``base`` and ``edited``.

    The settings sheet shows a copy. An assistant may change a setting while it is open, and saving
    the sheet must not put the old value back. Anything the sheet did not touch stays as it is now.
    Agents are matched by id; every other list (calendars, news feeds, wake phrases) counts as one value.
    """
    if isinstance(base, dict) and isinstance(edited, dict) and isinstance(current, dict):
        merged = dict(current)
        for key, value in edited.items():
            merged[key] = changed_only(base[key], value, current[key]) if key in base and key in current else value
        return merged
    by_id = [_by_id(rows) for rows in (base, edited, current)]
    if all(by_id):
        first, new, now = by_id
        return [changed_only(first.get(key), new[key], row) if key in new else row for key, row in now.items()]
    return current if edited == base else edited


def _by_id(rows) -> dict | None:
    """Rows such as the agents, by id; None for anything else."""
    if isinstance(rows, list) and rows and all(isinstance(row, dict) and isinstance(row.get("id"), str) for row in rows):
        return {row["id"]: row for row in rows}
    return None


def load(directory, timezone: str | None = None) -> dict:
    try:
        raw = json.loads((Path(directory) / SETTINGS_FILE).read_text(encoding="utf-8"))
    except (OSError, ValueError):
        raw = {}
    return clean(raw, timezone if "timezone" not in (raw if isinstance(raw, dict) else {}) else None)


def save(directory, settings: dict) -> None:
    directory = Path(directory)
    directory.mkdir(parents=True, exist_ok=True)
    path = directory / SETTINGS_FILE
    tmp = path.with_suffix(".tmp")
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as handle:
        json.dump(settings, handle, indent=2)
    os.replace(tmp, path)
