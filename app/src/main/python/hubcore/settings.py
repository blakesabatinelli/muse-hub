"""Hub settings: defaults, validation and storage."""

from __future__ import annotations

import copy
import json
import os
import re
from pathlib import Path

SETTINGS_FILE = "settings.json"
AGENT_IDS = ("bob", "pepper")   # fixed slots; names and wake phrases are editable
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
PERMISSIONS = {"screen": True, "views": True, "settings": True, "handoff": True, "design": True, "music": True,
               "house": True, "camera": False, "speak_first": "ask"}
SPEAK_FIRST = ("off", "ask", "open")

DEFAULTS = {
    "agents": [
        {"id": "bob", "name": "Bob", "wake": ["hey bob"], "color": "#2F6FED", "calendar": True,
         "permissions": dict(PERMISSIONS)},
        {"id": "pepper", "name": "Pepper", "wake": ["hey pepper"], "color": "#E5484D", "calendar": True,
         "permissions": dict(PERMISSIONS)},
    ],
    "location": {"name": "Austin, TX", "lat": 30.2672, "lon": -97.7431},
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
    "timezone": "America/Chicago",
}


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
        wake = [p for p in clean_wake(source.get("wake"), agent["wake"]) if p not in taken]
        agent["wake"] = wake or [p for p in agent["wake"] if p not in taken] or [f"hey {agent['id']}"]
        taken.update(agent["wake"])

    location = raw.get("location")
    if isinstance(location, dict):
        lat = _number(location.get("lat"), -90, 90, None)
        lon = _number(location.get("lon"), -180, 180, None)
        if lat is not None and lon is not None:
            out["location"] = {"name": _text(location.get("name"), 60, "Home"), "lat": lat, "lon": lon}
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
