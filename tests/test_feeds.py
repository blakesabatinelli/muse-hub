from datetime import datetime, timezone
from zoneinfo import ZoneInfo

import pytest

from hubcore import feeds

CT = ZoneInfo("America/Chicago")


def ms(*args, tz=CT):
    return int(datetime(*args, tzinfo=tz).timestamp() * 1000)


def local(stamp):
    return datetime.fromtimestamp(stamp / 1000, CT).strftime("%Y-%m-%d %H:%M")


# -- weather --------------------------------------------------------------------

def test_weather_keeps_only_future_hours_and_the_next_five_days():
    now = 1_800_000_000
    data = {
        "current": {"temperature_2m": 71.6, "weather_code": 3, "is_day": 0},
        "hourly": {"time": [now - 3600, now + 600, now + 4200] + [now + 4200 + 3600 * i for i in range(1, 30)],
                   "temperature_2m": [60.0, 70.4, None] + [65.5] * 29,
                   "weather_code": [0, 2, 3] + [61] * 29},
        "daily": {"time": [now + 86400 * i for i in range(6)],
                  "temperature_2m_max": [80.2, 79, 78, 77, 76, 75],
                  "temperature_2m_min": [60.7, 59, 58, 57, 56, 55],
                  "weather_code": [3, 0, 1, 2, 61, 95]},
    }
    weather = feeds.parse_weather(data, "Springfield, IL", "F", now * 1000)
    assert (weather["temp"], weather["summary"], weather["is_day"]) == (72, "Overcast", False)
    assert (weather["high"], weather["low"]) == (80, 61)
    assert len(weather["hourly"]) == 8 and weather["hourly"][0] == {"ts": (now + 600) * 1000, "temp": 70, "code": 2}
    assert [d["high"] for d in weather["daily"]] == [79, 78, 77, 76, 75]
    assert "temperature_unit=celsius" in feeds.weather_url(39.78, -89.65, "C")
    assert weather["sunrise"] is None and weather["sunset"] is None      # absent in this payload
    data["daily"]["sunrise"], data["daily"]["sunset"] = [now - 20000, now + 66400], [now + 20000, now + 106400]
    dated = feeds.parse_weather(data, "Springfield, IL", "F", now * 1000)
    assert (dated["sunrise"], dated["sunset"]) == ((now - 20000) * 1000, (now + 20000) * 1000)
    assert "sunrise" in feeds.weather_url(39.78, -89.65, "F")


def test_only_https_is_fetched():
    with pytest.raises(ValueError):
        feeds.http_get("http://example.com/feed")
    with pytest.raises(ValueError):
        feeds.http_get("file:///etc/passwd")


# -- news -----------------------------------------------------------------------

RSS = b"""<?xml version="1.0"?><rss version="2.0"><channel><title>NPR News</title>
<item><title>First &amp; <b>foremost</b></title><link> https://n.example/1 </link>
<pubDate>Sat, 14 Nov 2026 15:00:00 GMT</pubDate></item>
<item><title>  </title></item>
<item><title>Second</title></item></channel></rss>"""
ATOM = b"""<feed xmlns="http://www.w3.org/2005/Atom"><title>The Verge</title>
<entry><title>Atom one</title><link rel="alternate" href="https://v.example/1"/>
<updated>2026-11-14T15:00:00Z</updated></entry></feed>"""


def test_rss_and_atom_headlines():
    rss = feeds.parse_feed(RSS)
    assert [i["title"] for i in rss] == ["First & foremost", "Second"]
    assert rss[0]["source"] == "NPR News" and rss[0]["link"] == "https://n.example/1"
    assert rss[0]["ts"] == ms(2026, 11, 14, 15, tz=timezone.utc) and rss[1]["ts"] == 0
    atom = feeds.parse_feed(ATOM)
    assert atom == [{"title": "Atom one", "source": "The Verge", "link": "https://v.example/1",
                     "ts": ms(2026, 11, 14, 15, tz=timezone.utc)}]


def test_feeds_with_entities_are_refused_and_sources_interleave():
    with pytest.raises(ValueError):
        feeds.parse_feed(b'<?xml version="1.0"?><!DOCTYPE x [<!ENTITY a "aaaa">]><rss><channel/></rss>')


def test_headlines_are_newest_first_across_feeds_and_stale_ones_are_dropped():
    now = 1_800_000_000_000
    hour = 3_600_000

    def item(title, hours_ago=None):
        return {"title": title, "ts": now - int(hours_ago * hour) if hours_ago is not None else 0}

    busy = [item(f"busy {i}", i * 0.1) for i in range(20)]            # 20 items in the last 2 hours
    quiet = [item("quiet old", 30), item("quiet fresh", 0.05), item("ancient", 72), item("BUSY 3", 1)]
    undated = [item("undated first"), item("undated second")]
    future = [item("clock is wrong", -5)]
    merged = feeds.merge_headlines([busy, quiet, undated, future], now)
    titles = [i["title"] for i in merged]
    assert titles[:3] == ["busy 0", "quiet fresh", "busy 1"]              # strictly by time, across sources
    assert "ancient" not in titles and "clock is wrong" not in titles
    assert sum(t.startswith("busy") for t in titles) == feeds.PER_FEED    # a busy feed cannot crowd others out
    assert "BUSY 3" not in titles                                         # duplicate headline, different case
    assert titles[-3:] == ["quiet old", "undated first", "undated second"]
    dated = [i["ts"] for i in merged if i["ts"]]
    assert dated == sorted(dated, reverse=True)
    assert len(feeds.merge_headlines([busy, quiet], now, limit=5)) == 5


# -- calendar -----------------------------------------------------------------------

def ics(*events):
    return "BEGIN:VCALENDAR\r\nVERSION:2.0\r\n" + "".join(
        "BEGIN:VEVENT\r\n" + "\r\n".join(lines) + "\r\nEND:VEVENT\r\n" for lines in events
    ) + "END:VCALENDAR\r\n"


WEEK = (ms(2026, 11, 14), ms(2026, 11, 21))


def parse(text, window=WEEK):
    return feeds.parse_ics(text, "Family", window[0], window[1], "America/Chicago")


def test_timed_all_day_utc_and_folded_events():
    events = parse(ics(
        ["UID:1", "SUMMARY:Football\\, home game", "DTSTART;TZID=America/Chicago:20261120T193000",
         "DTEND;TZID=America/Chicago:20261120T220000", "LOCATION:Ridgeview HS"],
        ["UID:2", "SUMMARY:Trash day", "DTSTART;VALUE=DATE:20261116", "DTEND;VALUE=DATE:20261117"],
        ["UID:3", "SUMMARY:Call with a very long", "  title", "DTSTART:20261115T150000Z", "DURATION:PT45M",
         "BEGIN:VALARM", "TRIGGER:-PT10M", "SUMMARY:alarm text must not leak", "END:VALARM"],
        ["UID:4", "SUMMARY:Next month", "DTSTART:20261220T150000Z"],
        ["UID:5", "SUMMARY:Cancelled", "DTSTART:20261115T150000Z", "STATUS:CANCELLED"],
        ["UID:6", "SUMMARY:New York lunch", "DTSTART;TZID=America/New_York:20261117T120000",
         "DTEND;TZID=America/New_York:20261117T130000"],
    ))
    assert [(e["title"], local(e["start"]), local(e["end"]), e["all_day"]) for e in events] == [
        ("Call with a very long title", "2026-11-15 09:00", "2026-11-15 09:45", False),
        ("Trash day", "2026-11-16 00:00", "2026-11-17 00:00", True),
        ("New York lunch", "2026-11-17 11:00", "2026-11-17 12:00", False),
        ("Football, home game", "2026-11-20 19:30", "2026-11-20 22:00", False),
    ]
    assert events[3]["location"] == "Ridgeview HS" and events[0]["calendar"] == "Family"


def test_weekly_rule_with_byday_exdate_and_an_edited_instance():
    events = parse(ics(
        ["UID:practice", "SUMMARY:Practice", "DTSTART;TZID=America/Chicago:20260901T160000",
         "DTEND;TZID=America/Chicago:20260901T173000", "RRULE:FREQ=WEEKLY;BYDAY=TU,TH,MO",
         "EXDATE;TZID=America/Chicago:20261117T160000"],
        ["UID:practice", "SUMMARY:Practice (moved)", "RECURRENCE-ID;TZID=America/Chicago:20261119T160000",
         "DTSTART;TZID=America/Chicago:20261119T180000", "DTEND;TZID=America/Chicago:20261119T190000"],
    ))
    assert [(e["title"], local(e["start"])) for e in events] == [
        ("Practice", "2026-11-16 16:00"),
        ("Practice (moved)", "2026-11-19 18:00"),
    ]


def test_recurrence_keeps_wall_clock_time_across_daylight_saving():
    # US clocks fall back on 2026-11-01; a 9:00 daily standup stays at 9:00.
    events = parse(ics(["UID:d", "SUMMARY:Standup", "DTSTART;TZID=America/Chicago:20261030T090000",
                        "DTEND;TZID=America/Chicago:20261030T091500", "RRULE:FREQ=DAILY"]),
                   window=(ms(2026, 10, 31), ms(2026, 11, 3)))
    assert [local(e["start"]) for e in events] == ["2026-10-31 09:00", "2026-11-01 09:00", "2026-11-02 09:00"]
    assert all(e["end"] - e["start"] == 15 * 60_000 for e in events)


def test_count_until_interval_monthly_and_yearly_rules():
    def starts(rule, start="20261102T100000", window=(ms(2026, 11, 1), ms(2027, 1, 1))):
        return [local(e["start"])[5:10] for e in parse(
            ics(["UID:r", "SUMMARY:R", f"DTSTART;TZID=America/Chicago:{start}", rule]), window)]

    assert starts("RRULE:FREQ=DAILY;COUNT=3") == ["11-02", "11-03", "11-04"]
    assert starts("RRULE:FREQ=WEEKLY;INTERVAL=2;UNTIL=20261201T000000Z") == ["11-02", "11-16", "11-30"]
    assert starts("RRULE:FREQ=MONTHLY;BYDAY=2TU", start="20260908T100000") == ["11-10", "12-08"]
    assert starts("RRULE:FREQ=MONTHLY;BYDAY=-1FR", start="20260925T100000") == ["11-27", "12-25"]
    assert starts("RRULE:FREQ=MONTHLY", start="20260831T100000") == ["12-31"]
    assert starts("RRULE:FREQ=YEARLY", start="20201225T100000") == ["12-25"]
    # COUNT is counted from the first occurrence, not from the window.
    assert starts("RRULE:FREQ=DAILY;COUNT=5", start="20261030T100000") == ["11-01", "11-02", "11-03"]
    assert starts("RRULE:FREQ=SECONDLY") == []


def test_all_day_birthday_recurs_and_bad_events_are_skipped():
    events = parse(ics(
        ["UID:b", "SUMMARY:Birthday", "DTSTART;VALUE=DATE:20100118", "RRULE:FREQ=YEARLY"],
        ["UID:x", "SUMMARY:Broken", "DTSTART:not-a-date"],
        ["UID:y", "DTSTART:20270118T180000Z"],
    ), window=(ms(2027, 1, 15), ms(2027, 1, 22)))
    assert [(e["title"], local(e["start"]), e["all_day"]) for e in events] == [
        ("Birthday", "2027-01-18 00:00", True), ("Busy", "2027-01-18 12:00", False)]
    assert events[0]["end"] - events[0]["start"] == feeds.DAY_MS


def test_the_week_keeps_todays_finished_events_colors_each_calendar_and_reports_failures(monkeypatch):
    now = ms(2026, 11, 14, 12)
    text = ics(
        ["UID:1", "SUMMARY:Breakfast", "DTSTART;TZID=America/Chicago:20261114T080000",
         "DTEND;TZID=America/Chicago:20261114T090000"],
        ["UID:2", "SUMMARY:Lunch running", "DTSTART;TZID=America/Chicago:20261114T113000",
         "DTEND;TZID=America/Chicago:20261114T130000"],
        ["UID:3", "SUMMARY:Today all day", "DTSTART;VALUE=DATE:20261114"],
        ["UID:4", "SUMMARY:Yesterday", "DTSTART;TZID=America/Chicago:20261113T180000",
         "DTEND;TZID=America/Chicago:20261113T190000"],
        ["UID:5", "SUMMARY:Next week", "DTSTART;TZID=America/Chicago:20261121T090000"],
    )

    def fake_get(url, timeout=15.0):
        if "broken" in url:
            raise OSError("down")
        return text.encode()

    monkeypatch.setattr(feeds, "http_get", fake_get)
    start, end = feeds.week_window(now, "America/Chicago")
    assert (local(start), local(end)) == ("2026-11-14 00:00", "2026-11-21 00:00")
    events, legend, error = feeds.fetch_ics(
        [{"name": "Family", "url": "https://c.example/a.ics"}, {"name": "X", "url": "https://broken.example"},
         {"name": "Team", "url": "https://c.example/b.ics"}], start, end, "America/Chicago")
    family = [e for e in feeds.sort_events(events) if e["calendar"] == "Family"]
    # Breakfast is over at noon but still belongs on today's column of the week grid.
    assert [e["title"] for e in family] == ["Today all day", "Breakfast", "Lunch running"]
    assert {e["color"] for e in family} == {feeds.ICS_COLORS[0]}
    assert [(c["id"], c["color"], c["source"]) for c in legend] == [
        ("ics:Family", feeds.ICS_COLORS[0], "ics"), ("ics:X", feeds.ICS_COLORS[1], "ics"),
        ("ics:Team", feeds.ICS_COLORS[2], "ics")]
    assert {e["color"] for e in events if e["calendar"] == "Team"} == {feeds.ICS_COLORS[2]}
    assert error == "1 of 3 calendars could not be read"


def test_news_carries_categories_and_reports_each_feeds_health(monkeypatch):
    now = ms(2026, 11, 14, 16, tz=timezone.utc)

    def fake_get(url, timeout=15.0):
        if "dead" in url:
            raise OSError("403")
        if "empty" in url:
            return b'<?xml version="1.0"?><rss version="2.0"><channel><title>Quiet</title></channel></rss>'
        return ATOM if "verge" in url else RSS

    monkeypatch.setattr(feeds, "http_get", fake_get)
    items, sources, error = feeds.fetch_news([
        {"url": "https://feeds.npr.example/rss", "category": "General"},
        {"url": "https://www.verge.example/rss", "category": "Tech"},
        {"url": "https://dead.example/feed", "category": "Entertainment"},
        {"url": "https://empty.example/feed", "category": "Business"},
    ], now)
    assert {(i["title"], i["category"]) for i in items} == {
        ("First & foremost", "General"), ("Second", "General"), ("Atom one", "Tech")}
    assert [(s["name"], s["category"], s["ok"], s["count"]) for s in sources] == [
        ("NPR News", "General", True, 2), ("The Verge", "Tech", True, 1),
        ("dead.example", "Entertainment", False, 0), ("empty.example", "Business", False, 0)]
    assert error == "1 of 4 news feeds could not be read"
