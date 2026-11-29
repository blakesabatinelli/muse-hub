"""Calendars supplied by the agents.

Each agent can read its owner's calendar through whatever the owner connected
in the Muse app. The hub asks for the coming week in a dedicated side chat and
the agent answers by calling the ``hub.calendar.update`` command with the
events. This module holds the request text and turns what an agent sends,
which may be sloppy, into the hub's event shape.
"""

from __future__ import annotations

from datetime import date, datetime, timedelta

from hubcore import feeds

MAX_EVENTS = 300
ASK_EVERY_S = 3600          # how often the hub asks each agent in "hourly" mode
# Every request is a chat turn for the agent, and Muse notifies the owner's
# phone when the agent closes it, even with an empty reply. So how often the
# hub asks is the family's choice (settings.calendar_sync), it never asks at
# night, and the default is a few fixed times a day. Local wall-clock times.
SYNC_MODES = ("hourly", "three_daily", "daily", "manual")
SYNC_SLOTS = {"three_daily": ("07:00", "12:00", "17:00"), "daily": ("07:00",)}
ANSWER_WITHIN_S = 180       # after this an unanswered request is reported as such
AFTER_CALL_S = 120             # after a conversation; long enough that a follow-up conversation is not met by a busy agent
KEEP_S = 36 * 3600          # events older than this are not shown after a restart


def request_text(start_ms: int, end_ms: int, zone_name: str) -> str:
    zone = feeds.zone(zone_name)
    start = datetime.fromtimestamp(start_ms / 1000, zone).strftime("%Y-%m-%d")
    end = datetime.fromtimestamp(end_ms / 1000, zone).strftime("%Y-%m-%d")
    return (
        "Kitchen hub calendar sync. This is an automatic request from the hub, not a person speaking.\n"
        f"Read my calendar events from {start} up to but not including {end} (time zone {zone_name}), "
        "across every calendar I have connected.\n"
        "Then call this device's hub.calendar.update command once, with all of them in its events list. "
        "For each event give title, start and end. Timed events: ISO 8601 with the UTC offset, such as "
        "2026-11-16T09:00:00-06:00. All-day events: plain dates such as 2026-11-16, all_day true, and end "
        "set to the day after the last day. Add the calendar name and the location when you know them. "
        "For events marked private give the title Busy and no location.\n"
        "If you cannot read any calendar, call hub.calendar.update with an empty events list and status "
        "no_access.\n"
        "Do not list the events or confirm anything. End this turn with no reply if you can."
    )


def _moment(value, zone):
    """``(aware datetime, is_date_only)`` from an ISO string, or None."""
    if not isinstance(value, str):
        return None
    text = value.strip()
    if not text:
        return None
    try:
        if len(text) == 10:
            day = date.fromisoformat(text)
            return datetime(day.year, day.month, day.day, tzinfo=zone), True
        moment = datetime.fromisoformat(text.replace("Z", "+00:00").replace("z", "+00:00"))
    except ValueError:
        return None
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=zone)       # the agent left the offset off: assume the hub's zone
    return moment, False


def parse_events(raw, zone_name: str) -> tuple[list[dict], int]:
    """Events an agent sent, in the hub's shape (without color), and how many were unusable."""
    zone = feeds.zone(zone_name)
    if not isinstance(raw, list):
        return [], 0
    events, skipped, seen = [], 0, set()
    for item in raw[:MAX_EVENTS]:
        if not isinstance(item, dict):
            skipped += 1
            continue
        start = _moment(item.get("start"), zone)
        if start is None:
            skipped += 1
            continue
        begin, date_only = start
        all_day = bool(item.get("all_day")) or date_only
        if all_day:
            begin = begin.astimezone(zone).replace(hour=0, minute=0, second=0, microsecond=0)
        end = _moment(item.get("end"), zone)
        if end is None:
            finish = begin + (timedelta(days=1) if all_day else timedelta(hours=1))
        else:
            finish = end[0]
            if all_day:
                finish = finish.astimezone(zone).replace(hour=0, minute=0, second=0, microsecond=0)
                if finish <= begin:
                    finish = begin + timedelta(days=1)
            elif finish < begin:
                finish = begin
        title = item.get("title") if isinstance(item.get("title"), str) else item.get("summary")
        title = " ".join(title.split())[:120] if isinstance(title, str) and title.strip() else "Busy"
        location = item.get("location")
        calendar = item.get("calendar")
        event = {
            "title": title, "start": int(begin.timestamp() * 1000), "end": int(finish.timestamp() * 1000),
            "all_day": all_day,
            "calendar": " ".join(calendar.split())[:60] if isinstance(calendar, str) and calendar.strip() else "",
            "location": " ".join(location.split())[:120] if isinstance(location, str) else "",
        }
        key = (event["title"].lower(), event["start"], event["end"])
        if key in seen:
            continue
        seen.add(key)
        events.append(event)
    skipped += max(0, len(raw) - MAX_EVENTS)
    return events, skipped


def latest_slot_ms(mode: str, now_ms: int, zone_name: str) -> int:
    """The most recent scheduled sync time at or before now, in epoch ms (0 if the mode has none)."""
    slots = SYNC_SLOTS.get(mode)
    if not slots:
        return 0
    now = datetime.fromtimestamp(now_ms / 1000, feeds.zone(zone_name))
    best = 0
    for back in (0, 1):
        day = now - timedelta(days=back)
        for slot in slots:
            hour, minute = (int(part) for part in slot.split(":"))
            stamp = int(day.replace(hour=hour, minute=minute, second=0, microsecond=0).timestamp() * 1000)
            if stamp <= now_ms:
                best = max(best, stamp)
    return best


def scheduled_due(mode: str, now_ms: int, last_ms: int, zone_name: str) -> bool:
    """Whether a fixed-times mode owes the agent a request. ``last_ms``: when the
    hub last asked or the agent last answered, whichever is later; 0 = never."""
    if mode == "manual":
        return last_ms == 0             # once, so the calendar appears at all
    return last_ms < latest_slot_ms(mode, now_ms, zone_name)
