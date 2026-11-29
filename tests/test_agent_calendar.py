"""Calendars supplied by the agents."""

import asyncio
import json
import time
from datetime import datetime
from types import SimpleNamespace
from zoneinfo import ZoneInfo

import pytest

from hubcore import agent_calendar, core as core_module, feeds
from hubcore.commands import HubExecutor
from hubcore.core import Hub
from test_core import make, pair, run, settle, wait_for

CT = ZoneInfo("America/Chicago")
NOW = int(datetime(2026, 11, 14, 12, tzinfo=CT).timestamp() * 1000)      # Saturday noon


def ms(*args):
    return int(datetime(*args, tzinfo=CT).timestamp() * 1000)


def local(stamp):
    return datetime.fromtimestamp(stamp / 1000, CT).strftime("%Y-%m-%d %H:%M")


class Session:
    """The registered Muse session, as far as calendar requests go."""

    def __init__(self, accept=True):
        self.sent = []
        self.accept = accept

    async def send_chat(self, message, session_id=None, **options):
        self.sent.append((message, session_id))
        if not self.accept:
            return {"ok": False, "status": 503, "response": None}
        return {"ok": True, "status": 200, "response": {"accepted": True}}


def hourly(hub):
    """These tests pace requests by the hour, whatever time of day they run."""
    hub.settings["calendar_sync"] = "hourly"
    hub.settings["night"] = {"start": "00:00", "end": "00:00"}


def connect(hub, agent_id, session):
    hub.agents[agent_id].link = SimpleNamespace(session=session, stop=lambda: None)


def test_what_agents_send_is_read_generously_but_never_trusted():
    events, skipped = agent_calendar.parse_events([
        {"title": "  Board   prep ", "start": "2026-11-16T09:00:00-06:00", "end": "2026-11-16T10:00:00-06:00",
         "calendar": "Work", "location": "HQ"},
        {"title": "UTC with Z", "start": "2026-11-16T15:00:00Z", "end": "2026-11-16T16:00:00Z"},
        {"title": "No offset given", "start": "2026-11-17T18:30", "end": "2026-11-17T19:00"},
        {"title": "No end", "start": "2026-11-17T08:00:00-06:00"},
        {"title": "Trip", "start": "2026-11-19", "end": "2026-11-22", "all_day": True},
        {"title": "One day, date only", "start": "2026-11-18"},
        {"title": "All day but end equals start", "start": "2026-11-20", "end": "2026-11-20", "all_day": True},
        {"summary": "Uses summary instead of title", "start": "2026-11-18T12:00:00-06:00"},
        {"start": "2026-11-18T13:00:00-06:00", "end": "2026-11-18T12:00:00-06:00"},       # no title, ends before it starts
        {"title": "Board prep", "start": "2026-11-16T09:00:00-06:00", "end": "2026-11-16T10:00:00-06:00"},  # duplicate
        {"title": "Bad date", "start": "next Tuesday"},
        {"title": "No start"},
        "not an object", 7, None,
    ], "America/Chicago")
    got = {e["title"]: e for e in events}
    assert skipped == 5 and len(events) == 9
    assert (local(got["Board prep"]["start"]), local(got["Board prep"]["end"])) == ("2026-11-16 09:00", "2026-11-16 10:00")
    assert (got["Board prep"]["calendar"], got["Board prep"]["location"], got["Board prep"]["all_day"]) == ("Work", "HQ", False)
    assert local(got["UTC with Z"]["start"]) == "2026-11-16 09:00"
    assert local(got["No offset given"]["start"]) == "2026-11-17 18:30"            # taken as the hub's time zone
    assert got["No end"]["end"] - got["No end"]["start"] == 3_600_000
    assert (local(got["Trip"]["start"]), local(got["Trip"]["end"]), got["Trip"]["all_day"]) == (
        "2026-11-19 00:00", "2026-11-22 00:00", True)
    assert got["One day, date only"]["all_day"] and got["One day, date only"]["end"] - got["One day, date only"]["start"] == feeds.DAY_MS
    assert got["All day but end equals start"]["end"] - got["All day but end equals start"]["start"] == feeds.DAY_MS
    assert "Uses summary instead of title" in got
    assert got["Busy"]["end"] == got["Busy"]["start"]                              # an impossible end is clamped
    assert set(events[0]) == {"title", "start", "end", "all_day", "calendar", "location"}

    assert agent_calendar.parse_events("nope", "America/Chicago") == ([], 0)
    flood = [{"title": f"e{i}", "start": "2026-11-16T09:00:00-06:00"} for i in range(agent_calendar.MAX_EVENTS + 40)]
    kept, dropped = agent_calendar.parse_events(flood, "America/Chicago")
    assert len(kept) == agent_calendar.MAX_EVENTS and dropped == 40
    long = agent_calendar.parse_events([{"title": "x" * 500, "start": "2026-11-16", "location": "y" * 500}], "UTC")[0][0]
    assert len(long["title"]) == 120 and len(long["location"]) == 120

    text = agent_calendar.request_text(ms(2026, 11, 14), ms(2026, 11, 21), "America/Chicago")
    assert "from 2026-11-14 up to but not including 2026-11-21" in text and "America/Chicago" in text
    assert "hub.calendar.update" in text and "no_access" in text and "Busy" in text


def test_the_command_validates_and_accepts_a_list_or_json_text():
    calls = []
    actions = SimpleNamespace(set_agent_calendar=lambda agent, events, no_access: calls.append((agent, events, no_access)) or {"accepted": len(events), "skipped": 0})
    run_command = HubExecutor(actions, "bob").run
    event = {"title": "Dentist", "start": "2026-11-16T09:00:00-06:00"}
    assert run_command("hub.calendar.update", {"events": [event]})["payload"] == {"accepted": 1, "skipped": 0}
    assert run_command("hub.calendar.update", {"events": json.dumps([event])})["ok"]            # list passed as JSON text
    assert run_command("hub.calendar.update", {"events": [], "status": " No_Access "})["ok"]
    assert calls == [("bob", [event], False), ("bob", [event], False), ("bob", [], True)]
    for bad in ({}, {"events": "not json"}, {"events": {"title": "x"}}, {"events": 5}):
        assert run_command("hub.calendar.update", bad)["ok"] is False
    assert len(calls) == 3


@pytest.fixture
def clock(monkeypatch):
    monkeypatch.setattr(core_module, "now_ms", lambda: NOW)


def test_the_hub_asks_each_agent_and_shows_what_comes_back_in_that_agents_color(tmp_path, native, clock, monkeypatch):
    pair(tmp_path, "bob")
    pair(tmp_path, "pepper")

    async def scenario():
        hub = make(tmp_path, native)
        hourly(hub)
        hub._start_link = lambda agent: None
        await hub.boot()
        await settle()
        assert [a["calendar"] for a in native.state()["agents"]] == [
            {"enabled": True, "status": "offline", "count": 0, "updated": 0}] * 2
        bob, pepper = Session(), Session()
        connect(hub, "bob", bob)
        connect(hub, "pepper", pepper)
        hub.tick()
        await settle(lambda: bob.sent and pepper.sent)
        assert bob.sent[0][1] == hub.agents["bob"].sync_chat_id != hub.agents["bob"].chat_id
        assert "2026-11-14 up to but not including 2026-11-21" in bob.sent[0][0]
        assert [a["calendar"]["status"] for a in native.state()["agents"]] == ["waiting", "waiting"]
        hub.tick(); hub.tick()
        await settle()
        assert len(bob.sent) == 1                                   # not asked again while waiting

        # Bob answers from a worker thread, as a real command does.
        answer = await asyncio.to_thread(HubExecutor(hub, "bob").run, "hub.calendar.update", {"events": [
            {"title": "Board prep", "start": "2026-11-16T09:00:00-06:00", "end": "2026-11-16T10:00:00-06:00", "calendar": "Work"},
            {"title": "Football", "start": "2026-11-20T19:30:00-06:00", "end": "2026-11-20T22:00:00-06:00"},
            {"title": "Last month", "start": "2026-10-10T09:00:00-05:00"},
            {"title": "Far future", "start": "2026-12-25"},
            {"title": "garbage", "start": "soon"}]})
        assert answer == {"ok": True, "payload": {"accepted": 4, "skipped": 1}}
        await settle(lambda: native.state()["calendar"]["events"])
        state = native.state()
        assert [(e["title"], e["calendar"], e["color"]) for e in state["calendar"]["events"]] == [
            ("Board prep", "Work", "#2F6FED"), ("Football", "Bob's calendar", "#2F6FED")]     # only this week
        assert state["calendar"]["calendars"] == [{"id": "agent:bob", "name": "Bob's calendar", "color": "#2F6FED",
                                                   "source": "agent", "account": ""}]
        assert state["agents"][0]["calendar"] == {"enabled": True, "status": "ok", "count": 4, "updated": NOW}

        # Pepper has no calendar connected.
        await asyncio.to_thread(HubExecutor(hub, "pepper").run, "hub.calendar.update", {"events": [], "status": "no_access"})
        await settle(lambda: native.state()["agents"][1]["calendar"]["status"] == "no_access")
        assert len(native.state()["calendar"]["calendars"]) == 1

        # Pepper connects one later and shares an event Bob also has: shown once.
        await asyncio.to_thread(HubExecutor(hub, "pepper").run, "hub.calendar.update", {"events": [
            {"title": "football", "start": "2026-11-20T19:30:00-06:00", "end": "2026-11-20T22:00:00-06:00"},
            {"title": "Yoga", "start": "2026-11-15T07:00:00-06:00", "end": "2026-11-15T08:00:00-06:00"}]})
        await settle(lambda: len(native.state()["calendar"]["events"]) == 3)
        assert [(e["title"], e["color"]) for e in native.state()["calendar"]["events"]] == [
            ("Yoga", "#E5484D"), ("Board prep", "#2F6FED"), ("Football", "#2F6FED")]
        assert [c["name"] for c in native.state()["calendar"]["calendars"]] == ["Bob's calendar", "Pepper's calendar"]

        # Turning Pepper's calendar off hides it and stops the asking; renaming Bob relabels his.
        settings = json.loads(json.dumps(native.state()["settings"]))
        settings["agents"][1]["calendar"] = False
        settings["agents"][0]["name"] = "Robert"
        hub.command(json.dumps({"cmd": "save_settings", "settings": settings}))
        await settle(lambda: native.state()["agents"][1]["calendar"]["status"] == "off")
        state = native.state()
        assert [e["title"] for e in state["calendar"]["events"]] == ["Board prep", "Football"]
        assert state["calendar"]["calendars"][0]["name"] == "Robert's calendar"
        assert state["calendar"]["events"][1]["calendar"] == "Robert's calendar"
        assert state["agents"][1]["calendar"]["count"] == 0
        asked = len(pepper.sent)
        hub.command('{"cmd": "refresh"}')
        await settle()
        hub.tick()
        await settle(lambda: len(bob.sent) == 2)                    # Refresh asks Bob again...
        assert len(pepper.sent) == asked                            # ...and leaves Pepper alone
        await hub.shutdown()
    run(scenario())

    # After a restart yesterday's answer is on screen before any agent has reconnected.
    async def restart():
        hub = make(tmp_path, native)
        hourly(hub)
        hub._start_link = lambda agent: None
        await hub.boot()
        await settle()
        assert [e["title"] for e in native.state()["calendar"]["events"]] == ["Board prep", "Football"]
        assert native.state()["agents"][0]["calendar"]["status"] == "ok"
        hub.command(json.dumps({"cmd": "unpair", "agent": "bob"}))
        await settle(lambda: native.state()["calendar"]["events"] == [])
        assert not (tmp_path / "agents" / "bob" / "calendar.json").exists()
        await hub.shutdown()
    run(restart())

    # An answer older than a day and a half is not shown after a restart.
    stale = tmp_path / "agents" / "pepper" / "calendar.json"
    record = json.loads(stale.read_text())
    record["updated"] = NOW - (agent_calendar.KEEP_S + 60) * 1000
    stale.write_text(json.dumps(record))
    assert core_module.Agent("pepper", tmp_path / "agents" / "pepper").cal_events == []


def test_asking_is_paced_and_silence_is_reported(tmp_path, native, clock, monkeypatch):
    pair(tmp_path, "bob")
    fake_time = [10_000.0]

    async def never_ends(**kw):
        kw["view"].ready()
        await asyncio.Event().wait()

    async def quick_call(**kw):
        kw["view"].ready()
        return "remote_stop"

    async def scenario():
        hub = make(tmp_path, native, call_runner=quick_call)
        hourly(hub)
        hub._start_link = lambda agent: None
        monkeypatch.setattr(core_module, "TAIL_DRAIN_S", 0)
        hub._clock = lambda: fake_time[0]
        await hub.boot()
        session = Session()
        connect(hub, "bob", session)

        def status():
            return native.state()["agents"][0]["calendar"]["status"]

        hub.tick()
        await settle(lambda: len(session.sent) == 1)
        fake_time[0] += agent_calendar.ANSWER_WITHIN_S - 1
        hub.tick()
        await settle()
        assert status() == "waiting"
        fake_time[0] += 2                                            # three minutes without an answer
        hub.tick()
        await settle(lambda: status() == "unanswered")
        fake_time[0] += 600
        hub.tick()
        await settle()
        assert len(session.sent) == 1                                # not nagged every tick
        fake_time[0] += agent_calendar.ASK_EVERY_S                   # an hour on, it asks again
        hub.tick()
        await settle(lambda: len(session.sent) == 2)
        hub.set_agent_calendar("bob", [{"title": "Dentist", "start": "2026-11-16T09:00:00-06:00"}], False)
        await settle(lambda: status() == "ok")

        # A conversation may have changed the calendar: ask again shortly after it ends, not during it.
        hub.on_wake("hey bob")
        await settle(lambda: hub.call is not None)
        await settle(lambda: hub.call is None)
        hub.tick()
        await settle()
        assert len(session.sent) == 2
        fake_time[0] += agent_calendar.AFTER_CALL_S + 1
        hub.tick()
        await settle(lambda: len(session.sent) == 3)

        # Muse refuses the request: reported, and the calendar already held stays on screen.
        session.accept = False
        fake_time[0] += agent_calendar.ASK_EVERY_S + 200
        hub.tick()
        await settle(lambda: status() == "unanswered")
        assert [e["title"] for e in native.state()["calendar"]["events"]] == ["Dentist"]

        # While offline nothing is sent.
        hub.agents["bob"].link = None
        fake_time[0] += agent_calendar.ASK_EVERY_S * 3
        hub.tick()
        await settle()
        assert len(session.sent) == 4
        await hub.shutdown()
    run(scenario())


def test_fixed_times_modes_ask_a_few_times_a_day_and_never_at_night():
    zone = "America/Chicago"
    # Tuesday 17 Nov 2026: 06:59, 07:00, 11:59, 12:30, 23:30 local.
    assert agent_calendar.latest_slot_ms("three_daily", ms(2026, 11, 17, 6, 59), zone) == ms(2026, 11, 16, 17, 0)
    assert agent_calendar.latest_slot_ms("three_daily", ms(2026, 11, 17, 7, 0), zone) == ms(2026, 11, 17, 7, 0)
    assert agent_calendar.latest_slot_ms("three_daily", ms(2026, 11, 17, 12, 30), zone) == ms(2026, 11, 17, 12, 0)
    assert agent_calendar.latest_slot_ms("daily", ms(2026, 11, 17, 23, 30), zone) == ms(2026, 11, 17, 7, 0)
    assert agent_calendar.latest_slot_ms("daily", ms(2026, 11, 17, 6, 0), zone) == ms(2026, 11, 16, 7, 0)
    assert agent_calendar.latest_slot_ms("manual", ms(2026, 11, 17, 12, 0), zone) == 0

    due = agent_calendar.scheduled_due
    answered_at_7 = ms(2026, 11, 17, 7, 1)
    assert not due("three_daily", ms(2026, 11, 17, 11, 59), answered_at_7, zone)      # nothing between slots
    assert due("three_daily", ms(2026, 11, 17, 12, 0), answered_at_7, zone)
    assert not due("daily", ms(2026, 11, 17, 23, 0), answered_at_7, zone)
    assert due("daily", ms(2026, 11, 18, 7, 0), answered_at_7, zone)
    assert due("three_daily", ms(2026, 11, 17, 9, 0), 0, zone) and due("manual", ms(2026, 11, 17, 9, 0), 0, zone)   # first time
    assert not due("manual", ms(2026, 11, 20, 9, 0), answered_at_7, zone)             # then only when asked


def test_the_default_schedule_is_sparing_and_refresh_still_asks(tmp_path, native, monkeypatch):
    stamp = [ms(2026, 11, 17, 7, 5)]
    monkeypatch.setattr(core_module, "now_ms", lambda: stamp[0])

    async def scenario():
        hub = make(tmp_path, native)
        hub._start_link = lambda agent: None
        assert hub.settings["calendar_sync"] == "three_daily"
        await hub.boot()
        night = [False]
        hub._is_night = lambda: night[0]
        session = Session()
        connect(hub, "pepper", session)
        hub.tick()
        await settle(lambda: len(session.sent) == 1)                # nothing held yet: asks at once

        def answer():
            return asyncio.to_thread(HubExecutor(hub, "pepper").run, "hub.calendar.update", {"events": []})
        assert (await answer())["ok"]
        await settle()
        for hour, minute, asked in [(8, 0, 1), (11, 59, 1), (12, 0, 2), (12, 30, 2), (16, 59, 2), (17, 0, 3), (21, 0, 3)]:
            stamp[0] = ms(2026, 11, 17, hour, minute)
            hub.tick()
            await settle()
            assert len(session.sent) == asked, (hour, minute, len(session.sent))
            if hub.agents["pepper"].cal_waiting:
                assert (await answer())["ok"]
                await settle()

        # The 7 AM slot comes round inside the night hours: the hub waits for morning.
        night[0] = True
        stamp[0] = ms(2026, 11, 18, 7, 0)
        hub.tick()
        await settle()
        assert len(session.sent) == 3
        hub.command(json.dumps({"cmd": "refresh"}))                 # a person asking beats the night
        await settle(lambda: len(session.sent) == 4)
        assert (await answer())["ok"]
        await settle()
        night[0] = False
        hub.tick()
        await settle()
        assert len(session.sent) == 4                               # already fresh for this slot

        # After a conversation the hub does not ask in this mode; the agent sends it unprompted instead.
        hub.agents["pepper"].cal_ask_at = 0.0
        status = (await asyncio.to_thread(HubExecutor(hub, "pepper").run, "hub.status", {}))["payload"]
        assert status["your_calendar_last_sent_minutes_ago"] == 0 and status["settings"]["calendar_sync"] == "three_daily"
        changed = await asyncio.to_thread(HubExecutor(hub, "pepper").run, "hub.settings.set", {"calendar_sync": "manual"})
        assert changed["ok"] and "only when asked" in changed["payload"]["changed"][0]
        await settle()
        stamp[0] = ms(2026, 11, 19, 12, 0)
        hub.tick()
        await settle()
        assert len(session.sent) == 4
        await hub.shutdown()
    run(scenario())
