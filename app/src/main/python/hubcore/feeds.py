"""Weather, headlines and calendars: fetchers plus pure parsers.

No API keys anywhere: Open-Meteo for weather, RSS/Atom for news, and private
iCalendar (.ics) links for calendars that no agent supplies.
"""

from __future__ import annotations

import json
import re
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
from datetime import date, datetime, timedelta, timezone
from email.utils import parsedate_to_datetime

try:
    from zoneinfo import ZoneInfo
except ImportError:      # pragma: no cover - Python 3.8
    ZoneInfo = None

from musegadget import tls

MAX_BYTES = 2 * 1024 * 1024
USER_AGENT = "MuseHub/" + __import__("hubcore").__version__ + " (home display; RSS and calendar reader)"
DAY_MS = 86_400_000

WMO = {
    0: "Clear", 1: "Mostly clear", 2: "Partly cloudy", 3: "Overcast", 45: "Fog", 48: "Icy fog",
    51: "Light drizzle", 53: "Drizzle", 55: "Heavy drizzle", 56: "Freezing drizzle",
    57: "Freezing drizzle", 61: "Light rain", 63: "Rain", 65: "Heavy rain", 66: "Freezing rain",
    67: "Freezing rain", 71: "Light snow", 73: "Snow", 75: "Heavy snow", 77: "Snow grains",
    80: "Light showers", 81: "Showers", 82: "Heavy showers", 85: "Snow showers",
    86: "Heavy snow showers", 95: "Thunderstorm", 96: "Thunderstorm with hail",
    99: "Thunderstorm with hail",
}


def http_get(url: str, timeout: float = 15.0) -> bytes:
    """GET an https URL with the hub's trust store; at most ``MAX_BYTES``."""
    if not url.lower().startswith("https://"):
        raise ValueError("only https URLs are fetched")
    request = urllib.request.Request(url, headers={
        "User-Agent": USER_AGENT, "Accept": "*/*", "Cache-Control": "no-cache", "Pragma": "no-cache"})
    with urllib.request.urlopen(request, timeout=timeout, context=tls.client_context()) as response:
        data = response.read(MAX_BYTES + 1)
    if len(data) > MAX_BYTES:
        raise ValueError("response is larger than 2 MiB")
    return data


def zone(name: str):
    if ZoneInfo is not None:
        try:
            return ZoneInfo(name)
        except Exception:
            pass
    return timezone.utc


def _ms(moment: datetime) -> int:
    return int(moment.timestamp() * 1000)


# -- Weather ------------------------------------------------------------------

def weather_url(lat: float, lon: float, unit: str) -> str:
    query = urllib.parse.urlencode({
        "latitude": f"{lat:.4f}", "longitude": f"{lon:.4f}",
        "current": "temperature_2m,weather_code,is_day",
        "hourly": "temperature_2m,weather_code",
        "daily": "weather_code,temperature_2m_max,temperature_2m_min,sunrise,sunset",
        "temperature_unit": "fahrenheit" if unit == "F" else "celsius",
        "timeformat": "unixtime", "timezone": "auto", "forecast_days": 6,
    })
    return "https://api.open-meteo.com/v1/forecast?" + query


def parse_weather(data: dict, location: str, unit: str, now_ms: int) -> dict:
    current, hourly, daily = data["current"], data["hourly"], data["daily"]
    code = int(current["weather_code"])
    hours = [
        {"ts": int(ts) * 1000, "temp": round(temp), "code": int(hour_code)}
        for ts, temp, hour_code in zip(hourly["time"], hourly["temperature_2m"], hourly["weather_code"])
        if temp is not None and hour_code is not None and int(ts) * 1000 > now_ms
    ][:8]
    days = [
        {"ts": int(ts) * 1000, "high": round(high), "low": round(low), "code": int(day_code)}
        for ts, high, low, day_code in zip(daily["time"], daily["temperature_2m_max"],
                                           daily["temperature_2m_min"], daily["weather_code"])
        if None not in (high, low, day_code)
    ]
    today = days[0] if days else {"high": round(current["temperature_2m"]),
                                  "low": round(current["temperature_2m"])}
    return {
        "location": location, "unit": unit, "temp": round(current["temperature_2m"]),
        "code": code, "is_day": bool(current.get("is_day", 1)),
        "summary": WMO.get(code, "Weather"), "high": today["high"], "low": today["low"],
        "hourly": hours, "daily": days[1:6],
        "sunrise": _first_ms(daily.get("sunrise")), "sunset": _first_ms(daily.get("sunset")),
        "updated": now_ms,
    }


def _first_ms(values) -> int | None:
    try:
        return int(values[0]) * 1000
    except (TypeError, ValueError, IndexError):
        return None


def fetch_weather(location: dict, unit: str, now_ms: int) -> dict:
    data = json.loads(http_get(weather_url(location["lat"], location["lon"], unit)))
    return parse_weather(data, location["name"], unit, now_ms)


def geocode(name: str) -> dict | None:
    """Look a place name up with Open-Meteo's geocoder: ``{name, lat, lon}`` or None."""
    query = urllib.parse.urlencode({"name": name.split(",")[0].strip(), "count": 5, "format": "json"})
    data = json.loads(http_get("https://geocoding-api.open-meteo.com/v1/search?" + query))
    results = data.get("results") or []
    if not results:
        return None
    wanted = [part.strip().lower() for part in name.split(",")[1:]]
    for hit in results:
        region = " ".join(str(hit.get(k, "")) for k in ("admin1", "country", "country_code")).lower()
        if all(part in region or part == _state_code(hit) for part in wanted):
            return {"name": name.strip(), "lat": float(hit["latitude"]), "lon": float(hit["longitude"])}
    hit = results[0]
    return {"name": name.strip(), "lat": float(hit["latitude"]), "lon": float(hit["longitude"])}


def _state_code(hit: dict) -> str:
    return str(hit.get("admin1_code") or "").lower()


# -- News ---------------------------------------------------------------------

_TAG = re.compile(r"<[^>]+>")
_ATOM = "{http://www.w3.org/2005/Atom}"


def _plain(text) -> str:
    return " ".join(_TAG.sub("", text or "").split())


def _title(parent, tag: str) -> str:
    """An element's text including text inside inline markup such as <b>."""
    element = parent.find(tag)
    return _plain("".join(element.itertext())) if element is not None else ""


def _when(text) -> int:
    if not text:
        return 0
    text = text.strip()
    try:
        moment = parsedate_to_datetime(text)
    except (TypeError, ValueError, IndexError):
        try:
            moment = datetime.fromisoformat(text.replace("Z", "+00:00"))
        except ValueError:
            return 0
    if moment.tzinfo is None:
        moment = moment.replace(tzinfo=timezone.utc)
    return _ms(moment)


def parse_feed(raw: bytes, fallback_source: str = "") -> list[dict]:
    """Headlines from an RSS 2.0 or Atom document."""
    head = raw[:4096].lower()
    if b"<!doctype" in head or b"<!entity" in raw.lower():
        raise ValueError("feeds with a DOCTYPE or entities are not parsed")
    root = ET.fromstring(raw)
    items: list[dict] = []
    channel = root.find("channel")
    if channel is not None:
        source = _title(channel, "title") or fallback_source
        for item in channel.iter("item"):
            title = _title(item, "title")
            if title:
                items.append({"title": title[:200], "source": source[:40],
                              "link": (item.findtext("link") or "").strip()[:500],
                              "ts": _when(item.findtext("pubDate"))})
    else:
        source = _title(root, _ATOM + "title") or fallback_source
        for entry in root.iter(_ATOM + "entry"):
            title = _title(entry, _ATOM + "title")
            link = next((l.get("href", "") for l in entry.findall(_ATOM + "link")
                         if l.get("rel", "alternate") == "alternate"), "")
            if title:
                items.append({"title": title[:200], "source": source[:40], "link": link[:500],
                              "ts": _when(entry.findtext(_ATOM + "updated")
                                          or entry.findtext(_ATOM + "published"))})
    return items


MAX_HEADLINE_AGE_MS = 36 * 3600 * 1000
PER_FEED = 8


def merge_headlines(feeds: list[list[dict]], now_ms: int, limit: int = 60) -> list[dict]:
    """The newest headlines across all feeds, newest first.

    Each feed contributes its ``PER_FEED`` newest so one busy source cannot
    crowd out the rest. Dated items older than 36 hours are dropped, as are
    dates in the future (a feed with a broken clock). Undated items keep
    their feed order and sort after the dated ones.
    """
    merged: list[dict] = []
    seen: set[str] = set()
    for feed in feeds:
        fresh = [item for item in feed
                 if not item["ts"] or now_ms - MAX_HEADLINE_AGE_MS <= item["ts"] <= now_ms + 600_000]
        fresh.sort(key=lambda item: -item["ts"] if item["ts"] else 1)   # stable: undated keep order, last
        for item in fresh[:PER_FEED]:
            key = item["title"].lower()
            if key not in seen:
                seen.add(key)
                merged.append(item)
    merged.sort(key=lambda item: -item["ts"] if item["ts"] else 1)
    return merged[:limit]


def fetch_news(configured: list[dict], now_ms: int) -> tuple[list[dict], list[dict], str | None]:
    """Blocking. Headlines newest first, one health record per feed, and an error line."""
    feeds, sources, failed = [], [], 0
    for entry in configured:
        url, category = entry["url"], entry.get("category", "General")
        host = (urllib.parse.urlsplit(url).hostname or "").replace("www.", "")
        try:
            items = parse_feed(http_get(url), host)
        except Exception:
            failed += 1
            sources.append({"url": url, "name": host, "category": category, "ok": False, "count": 0})
            continue
        for item in items:
            item["category"] = category
        feeds.append(items)
        for item in items:
            if not item["link"].lower().startswith("https://"):
                item["link"] = ""           # only https articles can be opened in the reader
        sources.append({"url": url, "name": items[0]["source"] if items else host,
                        "category": category, "ok": bool(items), "count": 0})
    merged = merge_headlines(feeds, now_ms)
    for source in sources:
        if source["ok"]:
            source["count"] = sum(1 for item in merged if item["category"] == source["category"]
                                  and item["source"] == source["name"])
    error = f"{failed} of {len(configured)} news feeds could not be read" if failed else None
    return merged, sources, error


# -- Calendar (iCalendar) -------------------------------------------------------

_WEEKDAYS = {"MO": 0, "TU": 1, "WE": 2, "TH": 3, "FR": 4, "SA": 5, "SU": 6}
_DURATION = re.compile(
    r"([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?")
_BYDAY = re.compile(r"([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)")
MAX_OCCURRENCES = 20_000


def _unfold(text: str) -> list[str]:
    lines: list[str] = []
    for line in text.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        if line[:1] in (" ", "\t") and lines:
            lines[-1] += line[1:]
        elif line:
            lines.append(line)
    return lines


def _content_line(line: str) -> tuple[str, dict, str]:
    """Split ``NAME;PARAM=value:VALUE``, honouring quoted parameter values."""
    quoted = False
    for index, char in enumerate(line):
        if char == '"':
            quoted = not quoted
        elif char == ":" and not quoted:
            head, value = line[:index], line[index + 1:]
            break
    else:
        return line.upper(), {}, ""
    parts, current, quoted = [], "", False
    for char in head:
        if char == '"':
            quoted = not quoted
        elif char == ";" and not quoted:
            parts.append(current)
            current = ""
        else:
            current += char
    parts.append(current)
    params = {}
    for part in parts[1:]:
        key, _, param_value = part.partition("=")
        params[key.upper()] = param_value
    return parts[0].upper(), params, value


def _unescape(text: str) -> str:
    return re.sub(r"\\([nN,;\\])", lambda m: "\n" if m.group(1) in "nN" else m.group(1), text)


def _moment(value: str, params: dict, default_zone):
    """A DTSTART-style value as ``(local naive-or-aware datetime, all_day, zone)``."""
    value = value.strip()
    if params.get("VALUE", "").upper() == "DATE" or re.fullmatch(r"\d{8}", value):
        day = datetime.strptime(value[:8], "%Y%m%d")
        return day, True, default_zone
    stamp = datetime.strptime(value[:15], "%Y%m%dT%H%M%S")
    if value.endswith("Z"):
        return stamp, False, timezone.utc
    tzid = params.get("TZID", "")
    chosen = default_zone
    if tzid and ZoneInfo is not None:
        try:
            chosen = ZoneInfo(tzid)
        except Exception:
            chosen = default_zone
    return stamp, False, chosen


def _duration(text: str) -> timedelta | None:
    match = _DURATION.fullmatch(text.strip())
    if not match:
        return None
    sign, weeks, days, hours, minutes, seconds = match.groups()
    span = timedelta(weeks=int(weeks or 0), days=int(days or 0), hours=int(hours or 0),
                     minutes=int(minutes or 0), seconds=int(seconds or 0))
    return -span if sign == "-" else span


def _rule(text: str) -> dict:
    return {key.upper(): value for key, _, value in
            (part.partition("=") for part in text.split(";")) if key}


def _add_months(day: datetime, months: int) -> datetime | None:
    index = day.year * 12 + day.month - 1 + months
    try:
        return day.replace(year=index // 12, month=index % 12 + 1)
    except ValueError:      # the 31st in a 30-day month: no occurrence
        return None


def _nth_weekday(year: int, month: int, weekday: int, nth: int) -> date | None:
    days = [date(year, month, d) for d in range(1, 32)
            if _valid(year, month, d) and date(year, month, d).weekday() == weekday]
    try:
        return days[nth - 1] if nth > 0 else days[nth]
    except IndexError:
        return None


def _valid(year: int, month: int, day: int) -> bool:
    try:
        date(year, month, day)
        return True
    except ValueError:
        return False


def _occurrences(start: datetime, rule: dict, until_local: datetime | None, horizon: datetime):
    """Local wall-clock start times of a recurring event, in order, up to ``horizon``."""
    freq = rule.get("FREQ", "").upper()
    interval = max(1, int(rule.get("INTERVAL", "1") or 1))
    count = int(rule["COUNT"]) if rule.get("COUNT", "").isdigit() else None
    byday = [(int(n) if n else 0, _WEEKDAYS[d]) for n, d in _BYDAY.findall(rule.get("BYDAY", "").upper())]
    bymonthday = [int(d) for d in rule.get("BYMONTHDAY", "").split(",") if d.lstrip("-").isdigit()]
    produced = 0
    stop = min(horizon, until_local) if until_local else horizon

    def emit(candidate: datetime):
        nonlocal produced
        if candidate < start:
            return None
        if candidate > stop or (count is not None and produced >= count):
            return False
        produced += 1
        return candidate

    period = 0
    while period < MAX_OCCURRENCES:
        candidates: list[datetime] = []
        if freq == "DAILY":
            candidates = [start + timedelta(days=period * interval)]
        elif freq == "WEEKLY":
            week = start - timedelta(days=start.weekday()) + timedelta(weeks=period * interval)
            weekdays = sorted({d for _, d in byday}) or [start.weekday()]
            candidates = [week + timedelta(days=d) for d in weekdays]
        elif freq == "MONTHLY":
            base = _add_months(start.replace(day=1), period * interval)
            if byday:
                for nth, weekday in byday:
                    found = _nth_weekday(base.year, base.month, weekday, nth) if nth else None
                    if found:
                        candidates.append(base.replace(day=found.day))
            elif bymonthday:
                candidates = [base.replace(day=d) for d in bymonthday if d > 0 and _valid(base.year, base.month, d)]
            elif _valid(base.year, base.month, start.day):
                candidates = [base.replace(day=start.day)]
            candidates.sort()
        elif freq == "YEARLY":
            year = start.year + period * interval
            if _valid(year, start.month, start.day):
                candidates = [start.replace(year=year)]
        else:
            return
        for candidate in candidates:
            result = emit(candidate)
            if result is False:
                return
            if result is not None:
                yield result
        if candidates and candidates[0] > stop:
            return
        period += 1


def parse_ics(text: str, calendar: str, window_start_ms: int, window_end_ms: int,
              zone_name: str) -> list[dict]:
    """Events overlapping the window, recurring ones expanded, sorted by start."""
    local_zone = zone(zone_name)
    window_start = datetime.fromtimestamp(window_start_ms / 1000, timezone.utc)
    window_end = datetime.fromtimestamp(window_end_ms / 1000, timezone.utc)
    raw_events: list[dict] = []
    current = None
    depth = 0
    for line in _unfold(text):
        name, params, value = _content_line(line)
        if name == "BEGIN" and value.upper() == "VEVENT":
            current = {"exdates": []}
        elif name == "BEGIN" and current is not None:
            depth += 1                       # VALARM and other nested components
        elif name == "END" and current is not None and depth:
            depth -= 1
        elif name == "END" and value.upper() == "VEVENT" and current is not None:
            raw_events.append(current)
            current = None
        elif current is not None and not depth:
            if name in ("DTSTART", "DTEND", "RECURRENCE-ID"):
                current[name] = (value, params)
            elif name == "EXDATE":
                current["exdates"].extend((part, params) for part in value.split(","))
            elif name in ("SUMMARY", "LOCATION", "RRULE", "DURATION", "STATUS", "UID"):
                current[name] = value

    def aware(local: datetime, all_day: bool, tz) -> datetime:
        return local.replace(tzinfo=local_zone if all_day else tz)

    overridden: set[tuple[str, int]] = set()
    for event in raw_events:
        if "RECURRENCE-ID" in event and "UID" in event:
            try:
                local, all_day, tz = _moment(*event["RECURRENCE-ID"], local_zone)
                overridden.add((event["UID"], _ms(aware(local, all_day, tz))))
            except ValueError:
                pass

    events: list[dict] = []
    for event in raw_events:
        if "DTSTART" not in event or event.get("STATUS", "").upper() == "CANCELLED":
            continue
        try:
            start, all_day, tz = _moment(*event["DTSTART"], local_zone)
        except ValueError:
            continue
        span = None
        if "DTEND" in event:
            try:
                end, _, end_tz = _moment(*event["DTEND"], local_zone)
                span = aware(end, all_day, end_tz) - aware(start, all_day, tz)
            except ValueError:
                span = None
        if span is None and "DURATION" in event:
            span = _duration(event["DURATION"])
        if span is None or span < timedelta(0):
            span = timedelta(days=1) if all_day else timedelta(0)

        skipped = set()
        for value, params in event["exdates"]:
            try:
                local, ex_all_day, ex_tz = _moment(value, params, local_zone)
                skipped.add(_ms(aware(local, ex_all_day, ex_tz)))
            except ValueError:
                pass

        if "RRULE" in event and "RECURRENCE-ID" not in event:
            rule = _rule(event["RRULE"])
            until_local = None
            if rule.get("UNTIL"):
                try:
                    until, until_all_day, until_tz = _moment(rule["UNTIL"], {}, local_zone)
                    if until_all_day:
                        until_local = until + timedelta(days=1) - timedelta(seconds=1)
                    else:
                        until_local = (until.replace(tzinfo=until_tz).astimezone(local_zone if all_day else tz)
                                       .replace(tzinfo=None))
                except ValueError:
                    until_local = None
            horizon = (window_end.astimezone(local_zone if all_day else tz)).replace(tzinfo=None)
            starts = _occurrences(start, rule, until_local, horizon)
        else:
            starts = [start]

        title = _unescape(event.get("SUMMARY", "")).strip() or "Busy"
        location = _unescape(event.get("LOCATION", "")).strip()
        for local_start in starts:
            begin = aware(local_start, all_day, tz)
            begin_ms = _ms(begin)
            if begin_ms in skipped:
                continue
            if "RECURRENCE-ID" not in event and (event.get("UID"), begin_ms) in overridden:
                continue
            if all_day:      # days, not 24-hour spans, so DST changes keep midnight ends
                finish = aware(local_start + span, True, tz)
            else:
                finish = begin + span
            if finish <= window_start and not (finish == begin and begin >= window_start):
                continue
            if begin >= window_end:
                continue
            events.append({"title": title[:120], "start": begin_ms, "end": _ms(finish),
                           "all_day": all_day, "calendar": calendar, "location": location[:120]})
    events.sort(key=lambda item: (item["start"], not item["all_day"], item["title"]))
    return events


ICS_COLORS = ("#7986CB", "#33B679", "#F4511E", "#8E24AA", "#039BE5", "#E67C73", "#F6BF26", "#0B8043")


def week_window(now_ms: int, zone_name: str, days: int = 7) -> tuple[int, int]:
    """From the start of today, local time, through ``days`` days."""
    today = datetime.fromtimestamp(now_ms / 1000, zone(zone_name)).replace(
        hour=0, minute=0, second=0, microsecond=0)
    return _ms(today), _ms(today + timedelta(days=days))


def fetch_ics(calendars: list[dict], start_ms: int, end_ms: int,
              zone_name: str) -> tuple[list[dict], list[dict], str | None]:
    """Blocking. Events, a legend entry per calendar, and an error line."""
    events, legend, failed = [], [], 0
    for index, calendar in enumerate(calendars):
        color = ICS_COLORS[index % len(ICS_COLORS)]
        legend.append({"id": "ics:" + calendar["name"], "name": calendar["name"], "color": color,
                       "source": "ics", "account": ""})
        try:
            text = http_get(calendar["url"]).decode("utf-8", errors="replace")
            for event in parse_ics(text, calendar["name"], start_ms, end_ms, zone_name):
                event["color"] = color
                events.append(event)
        except Exception:
            failed += 1
    error = f"{failed} of {len(calendars)} calendars could not be read" if failed else None
    return events, legend, error


def sort_events(events: list[dict], limit: int = 200) -> list[dict]:
    events.sort(key=lambda item: (item["start"], not item["all_day"], item["title"]))
    return events[:limit]
