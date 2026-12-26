"""Agents driving the hub: screen, views, tiles, taps, settings, asking to talk, handoff."""

import asyncio
import json

import pytest

from hubcore import control, core as core_module
from hubcore.commands import HubExecutor
from musegadget import config
from test_agent_calendar import Session, connect
from test_core import make, pair, run, settle

NEWS = {"items": [{"title": "Rates hold", "source": "NPR", "link": "https://npr.example/rates", "ts": 2, "category": "Business"},
                  {"title": "No link", "source": "BBC", "link": "", "ts": 1, "category": "General"}],
        "sources": [{"url": "https://feeds.npr.org/1001/rss.xml", "name": "NPR", "category": "General", "ok": True, "count": 8}],
        "updated": 1, "error": None}


class Clock:
    def __init__(self):
        self.now = 1000.0

    def __call__(self):
        return self.now


async def boot(tmp_path, native, **options):
    for agent_id in ("a1", "a2"):
        pair(tmp_path, agent_id)
    hub = make(tmp_path, native, **options)
    hub._start_link = lambda agent: None
    hub.settings["night"] = {"start": "00:00", "end": "00:00"}       # never night, whenever the test runs
    hub.settings["calendar_sync"] = "hourly"                        # paced by the test clock, kept out of the way below
    await hub.boot()
    hub._clock = clock = Clock()
    hub.news = dict(NEWS)
    sessions = {}
    for agent_id in ("a1", "a2"):
        sessions[agent_id] = Session()
        connect(hub, agent_id, sessions[agent_id])
        hub.agents[agent_id].cal_asked = clock.now          # keep calendar requests out of these tests
        hub.agents[agent_id].chat_created = True
    return hub, clock, sessions


def call(hub, agent_id, command, params=None):
    return asyncio.to_thread(HubExecutor(hub, agent_id).run, command, params or {})


def ui(hub, **message):
    hub.command(json.dumps(message))


def events(native, kind):
    return [event for event in native.events if event["type"] == kind]


def allow(hub, agent_id, **changes):
    hub._agent_spec(agent_id)["permissions"].update(changes)


def test_an_agent_moves_the_screen_and_opens_a_story_only_when_allowed(tmp_path, native):
    async def scenario():
        hub, clock, _ = await boot(tmp_path, native)
        assert (await call(hub, "a1", "hub.screen.show", {"page": "calendar"})) == {
            "ok": True, "payload": {"showing": "calendar"}}
        assert events(native, "navigate") == [{"type": "navigate", "page": "calendar", "agent": None, "by": "a1"}]
        ui(hub, cmd="ui_state", page="calendar")
        await settle()
        status = (await call(hub, "a1", "hub.status"))["payload"]
        assert status["screen"] == {"page": "calendar"}
        assert status["headlines"] == [{"n": 1, "title": "Rates hold", "source": "NPR", "category": "Business"},
                                       {"n": 2, "title": "No link", "source": "BBC", "category": "General"}]
        assert status["you_may"] == {"screen": True, "views": True, "announce": True, "settings": True, "handoff": True,
                                     "design": True, "music": True, "house": True, "camera": False,
                                     "speak_first": "ask"}

        # "Open that story": the headline number from status.
        opened = await call(hub, "a1", "hub.screen.show", {"headline": 1})
        assert opened["payload"] == {"showing": "article", "title": "Rates hold"}
        assert native.named("openArticle") == [("https://npr.example/rates", "NPR: Rates hold")]
        assert (await call(hub, "a2", "hub.status"))["payload"]["screen"]["article_open"] == "NPR: Rates hold"
        ui(hub, cmd="article_closed")
        await settle()
        assert "article_open" not in (await call(hub, "a1", "hub.status"))["payload"]["screen"]
        for params, error in [({"headline": 2}, "no article"), ({"headline": 9}, "no headline"),
                              ({"page": "settings"}, "page must be one of"), ({"page": "view"}, "no view open")]:
            result = await call(hub, "a1", "hub.screen.show", params)
            assert not result["ok"] and error in result["error"], result

        # Going to a page closes the reader, so the page is actually visible.
        await call(hub, "a1", "hub.screen.show", {"headline": 1})
        assert (await call(hub, "a1", "hub.screen.show", {"page": "home"}))["ok"]
        assert native.named("closeArticle") == [()]

        # Six screen changes a minute, then a refusal; the other agent has its own allowance.
        results = [await call(hub, "a1", "hub.screen.show", {"page": "news"}) for _ in range(4)]
        assert [r["ok"] for r in results] == [True, True, False, False] and "Too many" in results[-1]["error"]
        assert (await call(hub, "a2", "hub.screen.show", {"page": "weather"}))["ok"]
        clock.now += 61
        assert (await call(hub, "a1", "hub.screen.show", {"page": "news"}))["ok"]

        allow(hub, "a1", screen=False)
        refused = await call(hub, "a1", "hub.screen.show", {"page": "home"})
        assert not refused["ok"] and "Switched off" in refused["error"] and "Change what is on screen" in refused["error"]
        await hub.shutdown()
    run(scenario())


RECIPE = [{"type": "steps", "items": [{"text": "Warm tortillas"}, {"text": "Brown the beef", "timer_minutes": 8}]},
          {"type": "checklist", "items": ["Beef", "Limes"]},
          {"type": "buttons", "items": ["Next recipe"]}]


def test_a_view_takes_the_screen_and_taps_come_back_as_one_message(tmp_path, native):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native)
        shown = (await call(hub, "a1", "hub.view.show", {"title": "Tacos", "blocks": RECIPE}))["payload"]
        assert shown["on_screen"] is True
        await settle()
        assert events(native, "navigate") == [{"type": "navigate", "page": "view", "agent": "a1", "by": "a1"}]
        view = native.state()["views"][0]
        assert (view["id"], view["agent"], view["title"]) == (shown["view_id"], "a1", "Tacos")
        assert [b["type"] for b in view["blocks"]] == ["steps", "checklist", "buttons"]
        ui(hub, cmd="ui_state", page="view", agent="a1")
        await settle()
        assert (await call(hub, "a2", "hub.status"))["payload"]["screen"] == {"page": "view", "view_of": "Bob"}

        # Updating a view that is already on screen does not move the screen again, and keeps its id.
        again = (await call(hub, "a1", "hub.view.show", {"title": "Tacos", "blocks": RECIPE}))["payload"]
        assert again == {"view_id": shown["view_id"], "on_screen": True} and len(events(native, "navigate")) == 1

        # Steps and step timers are handled on the hub: no message to the agent.
        ui(hub, cmd="interact", target="view", id=view["id"], block="b1", kind="step", current=1)
        ui(hub, cmd="interact", target="view", id=view["id"], block="b1", kind="step_timer", item=1)
        ui(hub, cmd="interact", target="view", id=view["id"], block="b1", kind="step_timer", item=0)     # no timer on it
        ui(hub, cmd="interact", target="view", id=view["id"], block="b1", kind="step", current=5)       # out of range
        await settle()
        state = native.state()
        assert state["views"][0]["blocks"][0]["current"] == 1
        assert [(t["label"], t["agent"]) for t in state["timers"]] == [("Brown the beef", "a1")]
        assert 7.9 * 60_000 < state["timers"][0]["ends"] - core_module.now_ms() <= 8 * 60_000
        assert not hub.agents["a1"].notes

        # Ticks and buttons are gathered; a box ticked and unticked reports where it ended up.
        for checked in (True, False, True):
            ui(hub, cmd="interact", target="view", id=view["id"], block="b2", kind="check", item="i1", checked=checked)
        ui(hub, cmd="interact", target="view", id=view["id"], block="b2", kind="check", item="i2", checked=True)
        ui(hub, cmd="interact", target="view", id=view["id"], block="b2", kind="check", item="i2", checked=False)
        ui(hub, cmd="interact", target="view", id=view["id"], block="b3", kind="button", button="next_recipe")
        ui(hub, cmd="interact", target="view", id="someone-else", block="b3", kind="button", button="next_recipe")
        ui(hub, cmd="interact", target="view", id=view["id"], block="b3", kind="button", button="format_disk")
        await settle()
        assert [i["checked"] for i in native.state()["views"][0]["blocks"][1]["items"]] == [True, False]
        hub.tick()
        await settle()
        assert sessions["a1"].sent == []                    # still inside the quiet window
        clock.now += control.NOTE_QUIET_S
        hub.tick()
        await settle(lambda: sessions["a1"].sent)
        (message, thread), = sessions["a1"].sent
        assert thread == hub.agents["a1"].chat_id
        assert message.count("\n- ") == 3
        assert 'On your view "Tacos", "Beef" is now checked.' in message
        assert '"Limes" is now unchecked.' in message
        assert 'someone tapped "Next recipe" (button id next_recipe)' in message
        assert sessions["a2"].sent == []
        status = (await call(hub, "a1", "hub.status"))["payload"]
        assert status["your_view"] == {"title": "Tacos", "state": [
            {"block": "b1", "type": "steps", "on_step": 2, "of": 2},
            {"block": "b2", "type": "checklist", "checked": ["Beef"], "unchecked": ["Limes"]}]}

        # Notes wait for a conversation to end.
        ui(hub, cmd="close_view", id=view["id"])
        await settle()
        assert native.state()["views"] == []
        hub.call = {"agent": "a2"}
        clock.now += 60
        hub._notes_tick()
        await settle()
        assert len(sessions["a1"].sent) == 1
        hub.call = None
        hub._notes_tick()
        await settle(lambda: len(sessions["a1"].sent) == 2)
        assert 'Someone closed your view "Tacos".' in sessions["a1"].sent[1][0]

        # Views expire, can be closed by the agent, and need the permission.
        await call(hub, "a2", "hub.view.show", {"title": "Scores", "blocks": [{"type": "text", "text": "x"}],
                                                    "minutes": 1, "show": False})
        await settle()
        assert len(events(native, "navigate")) == 1 and native.state()["views"][0]["agent"] == "a2"
        hub.views["a2"]["expires"] = core_module.now_ms() - 1
        hub.tick()
        await settle()
        assert native.state()["views"] == []
        await call(hub, "a1", "hub.view.show", {"title": "A", "blocks": [{"type": "text", "text": "x"}]})
        assert (await call(hub, "a1", "hub.view.close"))["payload"] == {"closed": True}
        allow(hub, "a1", views=False)
        refused = await call(hub, "a1", "hub.view.show", {"title": "A", "blocks": [{"type": "text", "text": "x"}]})
        assert not refused["ok"] and "Switched off" in refused["error"]
        bad = await call(hub, "a2", "hub.view.show", {"title": "A", "blocks": [{"type": "iframe"}]})
        assert not bad["ok"] and "unknown block type" in bad["error"]
        await hub.shutdown()
    run(scenario())


def test_cards_can_ask_a_question_or_carry_a_short_list(tmp_path, native):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native)
        card = (await call(hub, "a2", "hub.card.show", {
            "title": "Dinner?", "text": "Tacos tonight?", "buttons": ["Yes", "No"], "checklist": ["Limes"]}))["payload"]
        await settle()
        item = native.state()["feed"][0]
        assert item["buttons"] == [{"id": "yes", "label": "Yes"}, {"id": "no", "label": "No"}]
        assert item["answered"] is None and item["checklist"] == [{"id": "i1", "text": "Limes", "checked": False}]
        plain = (await call(hub, "a2", "hub.card.show", {"title": "Plain", "text": "x"}))["payload"]
        await settle()
        assert "buttons" not in native.state()["feed"][0] and plain["card_id"]

        ui(hub, cmd="interact", target="card", id=card["card_id"], kind="button", button="yes")
        ui(hub, cmd="interact", target="card", id=card["card_id"], kind="button", button="no")       # one answer per card
        ui(hub, cmd="interact", target="card", id=card["card_id"], kind="check", item="i1", checked=True)
        ui(hub, cmd="interact", target="card", id=card["card_id"], kind="check", item="i1", checked="yes")
        await settle()
        item = native.state()["feed"][1]
        assert item["answered"] == "yes" and item["checklist"][0]["checked"] is True
        clock.now += control.NOTE_MAX_WAIT_S
        hub.tick()
        await settle(lambda: sessions["a2"].sent)
        message = sessions["a2"].sent[0][0]
        assert 'On your card "Dinner?", someone tapped "Yes" (button id yes).' in message
        assert '"Limes" is now checked.' in message and message.count("\n- ") == 2
        cards = (await call(hub, "a2", "hub.status"))["payload"]["your_cards"]
        assert {"title": "Dinner?", "text": "Tacos tonight?", "answered": "yes",
                "checklist": [{"id": "i1", "text": "Limes", "checked": True}]} in cards

        allow(hub, "a2", views=False)
        refused = await call(hub, "a2", "hub.card.show", {"title": "Q", "text": "x", "buttons": ["Ok"]})
        assert not refused["ok"] and "Switched off" in refused["error"]
        await settle()
        assert [i["title"] for i in native.state()["feed"]] == ["Plain", "Dinner?"]
        assert (await call(hub, "a2", "hub.card.show", {"title": "Still fine", "text": "x"}))["ok"]
        await hub.shutdown()
    run(scenario())


def test_home_tiles_persist_and_the_hub_asks_for_fresh_values(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native)
        stamp = [1_800_000_000_000]
        monkeypatch.setattr(core_module, "now_ms", lambda: stamp[0])
        assert (await call(hub, "a1", "hub.tile.set", {
            "title": "Commute", "value": "24 min", "detail": "I-35 is clear", "refresh_minutes": 30}))["ok"]
        assert (await call(hub, "a1", "hub.tile.set", {"title": "Trash", "value": "Tonight", "slot": 2}))["ok"]
        assert (await call(hub, "a2", "hub.tile.set", {"title": "Game", "value": "7 pm"}))["ok"]
        await settle()
        assert native.state()["tiles"] == [
            {"agent": "a1", "slot": 1, "title": "Commute", "value": "24 min", "detail": "I-35 is clear",
             "updated": stamp[0], "refresh_minutes": 30},
            {"agent": "a1", "slot": 2, "title": "Trash", "value": "Tonight", "detail": "", "updated": stamp[0],
             "refresh_minutes": 0},
            {"agent": "a2", "slot": 1, "title": "Game", "value": "7 pm", "detail": "", "updated": stamp[0],
             "refresh_minutes": 0}]

        # Not due yet; then due, but never in a conversation or at night; then asked exactly once.
        stamp[0] += 29 * 60_000; clock.now += 29 * 60
        hub._tiles_tick()
        stamp[0] += 60_000; clock.now += 60
        hub.call = {"agent": "a1"}
        hub._tiles_tick()
        hub.call = None
        monkeypatch.setattr(hub, "_is_night", lambda: True)
        hub._tiles_tick()
        await settle()
        assert sessions["a1"].sent == []
        monkeypatch.setattr(hub, "_is_night", lambda: False)
        hub._tiles_tick()
        hub._tiles_tick()
        await settle(lambda: sessions["a1"].sent)
        (message, thread), = sessions["a1"].sent
        assert thread == hub.agents["a1"].sync_chat_id                  # housekeeping chat, not the one people talk in
        assert '"Commute" (slot 1)' in message and "Trash" not in message and "hub.tile.set" in message
        assert sessions["a2"].sent == []

        # They survive a restart.
        await hub.shutdown()
        from conftest import FakeNative
        native2 = FakeNative()
        hub2, clock2, sessions2 = await boot(tmp_path, native2)
        await settle()
        assert [(t["agent"], t["slot"], t["value"]) for t in native2.state()["tiles"]] == [
            ("a1", 1, "24 min"), ("a1", 2, "Tonight"), ("a2", 1, "7 pm")]

        # Someone removes one on screen: it goes, and the agent is told not to put it back.
        ui(hub2, cmd="clear_tile", agent="a1", slot=2)
        await settle()
        assert [(t["agent"], t["slot"]) for t in native2.state()["tiles"]] == [("a1", 1), ("a2", 1)]
        assert "Trash" in next(iter(hub2.agents["a1"].notes.values()))[0]
        assert (await call(hub2, "a1", "hub.tile.clear"))["payload"] == {"removed": 1}
        assert (await call(hub2, "a2", "hub.tile.clear", {"slot": 2}))["payload"] == {"removed": 0}
        allow(hub2, "a2", views=False)
        assert not (await call(hub2, "a2", "hub.tile.set", {"title": "x", "value": "y"}))["ok"]
        hub2._enforce_permissions()
        await settle()
        assert hub2.agents["a2"].tiles == {}
        await hub2.shutdown()
    run(scenario())


def test_an_agent_changes_only_listed_settings_and_the_family_can_undo(tmp_path, native):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native)
        before = json.loads(json.dumps(hub.settings))
        result = await call(hub, "a1", "hub.settings.set", {
            "theme": "dark", "wake_sensitivity": 2, "voice_level": 55, "unit": "c", "night_start": "21:30",
            "show_my_calendar": False, "add_news_feed": "https://example.com/feed.xml", "news_category": "Tech",
            # none of these exist as far as an agent is concerned:
            "agents": [{"id": "a2", "name": "Hacked"}], "permissions": {"speak_first": "open"},
            "calendars": [{"name": "x", "url": "https://x.example/a.ics"}], "timezone": "UTC"})
        assert result["ok"], result
        await settle()
        s = native.state()["settings"]
        assert (s["theme"], s["wake_sensitivity"], s["voice_gain"], s["unit"]) == ("dark", 2, 55, "C")
        assert s["night"] == {"start": "21:30", "end": "00:00"}
        assert [a["calendar"] for a in s["agents"]] == [False, True]
        assert s["news_feeds"][-1] == {"url": "https://example.com/feed.xml", "category": "Tech"}
        assert s["agents"] == [{**a, "calendar": a["id"] != "a1"} for a in before["agents"]]      # names, wake, permissions untouched
        assert s["calendars"] == [] and s["timezone"] == before["timezone"]
        assert native.named("wakeSensitivity") == [(3,), (2,)] and native.named("speakerGain")[-1] == (55,)
        toast = events(native, "toast")[-1]
        assert toast["agent"] == "a1" and toast["text"].startswith("Bob set the theme to dark, ")
        assert toast["text"].endswith("added a news feed (example.com) and turned off its calendar on the hub.")
        assert toast["action"]["label"] == "Undo" and toast["action"]["cmd"]["cmd"] == "undo_settings"
        assert (await call(hub, "a1", "hub.status"))["payload"]["settings"]["wake_sensitivity"] == 2

        ui(hub, **toast["action"]["cmd"])
        await settle()
        assert native.state()["settings"] == before
        assert native.named("wakeSensitivity")[-1] == (3,) and "Change undone." in native.toasts()
        assert "undid your settings change" in next(iter(hub.agents["a1"].notes.values()))[0]
        ui(hub, **toast["action"]["cmd"])                    # a second tap does nothing
        await settle()
        assert native.state()["settings"] == before

        for params, error in [({}, "nothing to change"), ({"theme": "auto"}, "nothing to change"),
                              ({"theme": "pink"}, "theme must be"), ({"voice_level": 5}, "30 to 100"),
                              ({"wake_sensitivity": 9}, "1 to 5"), ({"night_end": "6am"}, "24-hour"),
                              ({"add_news_feed": "http://insecure.example/rss"}, "https"),
                              ({"remove_news_feed": "nothing like this"}, "no news feed matches")]:
            result = await call(hub, "a1", "hub.settings.set", params)
            assert not result["ok"] and error in result["error"], (params, result)
        assert native.state()["settings"] == before

        vague = await call(hub, "a2", "hub.settings.set", {"remove_news_feed": "npr.org"})
        assert not vague["ok"] and "more than one feed" in vague["error"] and "feeds.npr.org/1019" in vague["error"]
        removed = await call(hub, "a2", "hub.settings.set", {"remove_news_feed": "NPR"})       # its source name
        assert removed["ok"] and removed["payload"]["changed"] == ["removed the news feed NPR"]
        await settle()
        assert "https://feeds.npr.org/1001/rss.xml" not in [f["url"] for f in native.state()["settings"]["news_feeds"]]
        # A person saving Settings themselves ends the chance to undo past it.
        token = events(native, "toast")[-1]["action"]["cmd"]["token"]
        ui(hub, cmd="save_settings", settings=native.state()["settings"])
        ui(hub, cmd="undo_settings", token=token)
        await settle()
        assert "can no longer be undone" in native.toasts()[-1]

        allow(hub, "a2", settings=False)
        assert "Switched off" in (await call(hub, "a2", "hub.settings.set", {"theme": "light"}))["error"]
        await hub.shutdown()
    run(scenario())


def test_an_agent_asks_to_talk_and_nothing_listens_until_someone_agrees(tmp_path, native):
    pair(tmp_path, "a1"); pair(tmp_path, "a2")
    calls = []

    async def runner(**kw):
        calls.append(kw["thread_id"])
        kw["view"].ready()
        await asyncio.Event().wait()

    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, call_runner=runner)
        asked = await call(hub, "a1", "hub.conversation.request", {"reason": "Dinner is in 20 minutes. Preheat?"})
        assert asked["ok"] and asked["payload"]["mode"] == "ask"
        await settle()
        prompt = native.state()["prompt"]
        assert (prompt["agent"], prompt["mode"], prompt["reason"]) == ("a1", "ask", "Dinner is in 20 minutes. Preheat?")
        assert 29_000 < prompt["ends"] - core_module.now_ms() <= 30_000
        assert native.named("chime") == [("ask",)] and native.named("micMode") == [("wake",)]    # the mic did not open
        busy = await call(hub, "a2", "hub.conversation.request", {"reason": "Me too"})
        assert not busy["ok"] and "already on screen" in busy["error"]

        # Not now: gone, and the agent is told not to nag.
        ui(hub, cmd="prompt_answer", id="wrong", accept=True)
        ui(hub, cmd="prompt_answer", id=prompt["id"], accept=False)
        await settle()
        assert native.state()["prompt"] is None and hub.call is None
        assert "declined your request to talk" in next(iter(hub.agents["a1"].notes.values()))[0]
        again = await call(hub, "a1", "hub.conversation.request", {"reason": "Again"})
        assert not again["ok"] and "less than ten minutes ago" in again["error"]

        # Talk: the conversation opens on the hub chat and the agent is told why.
        clock.now += control.PROMPT_EVERY_S + 1
        assert (await call(hub, "a1", "hub.conversation.request", {"reason": "The oven is still on."}))["ok"]
        await settle()
        ui(hub, cmd="prompt_answer", id=native.state()["prompt"]["id"], accept=True)
        await settle(lambda: calls)
        state = native.state()
        assert state["prompt"] is None and state["call"]["agent"] == "a1"
        assert calls == [hub.agents["a1"].chat_id] and native.named("micMode")[-1] == ("call",)
        await settle(lambda: any("The oven is still on." in m for m, _ in sessions["a1"].sent))
        told = next(m for m, _ in sessions["a1"].sent if "The oven is still on." in m)
        assert "Someone at the counter accepted" in told and "Start with what you wanted to say" in told
        in_call = await call(hub, "a2", "hub.conversation.request", {"reason": "x"})
        assert not in_call["ok"] and "already open" in in_call["error"]
        hub._end_call()
        await settle(lambda: hub.call is None)

        # Unanswered: it goes away by itself.
        assert (await call(hub, "a2", "hub.conversation.request", {"reason": "Game starts at 7."}))["ok"]
        hub.prompt["ends"] = core_module.now_ms() - 1
        hub.tick()
        await settle()
        assert native.state()["prompt"] is None and hub.call is None
        assert "Nobody took up your request" in next(iter(hub.agents["a2"].notes.values()))[0]

        # "open": a short warning, a way to cancel, then the hub opens the conversation itself.
        allow(hub, "a2", speak_first="open")
        clock.now += control.PROMPT_EVERY_S + 1
        opened = await call(hub, "a2", "hub.conversation.request", {"reason": "Leave in five minutes."})
        assert opened["payload"]["mode"] == "open"
        await settle()
        assert 4_000 < native.state()["prompt"]["ends"] - core_module.now_ms() <= 5_000 and hub.call is None
        hub.prompt["ends"] = core_module.now_ms() - 1
        hub.tick()
        await settle(lambda: len(calls) == 2)
        assert native.state()["call"]["agent"] == "a2" and native.state()["prompt"] is None
        await settle(lambda: any("Nobody cancelled" in m for m, _ in sessions["a2"].sent))
        hub._end_call()
        await settle(lambda: hub.call is None)

        # Saying the other name while a prompt is up drops the prompt and tells its agent.
        clock.now += control.PROMPT_EVERY_S + 1
        assert (await call(hub, "a2", "hub.conversation.request", {"reason": "One more thing."}))["ok"]
        hub.agents["a2"].notes = {}
        hub.on_wake("hey bob")
        await settle(lambda: len(calls) == 3)
        assert native.state()["prompt"] is None and native.state()["call"]["agent"] == "a1"
        assert "someone started talking to Bob instead" in next(iter(hub.agents["a2"].notes.values()))[0]
        hub._end_call()
        await settle(lambda: hub.call is None)

        # Quiet hours and the switch.
        clock.now += control.PROMPT_EVERY_S + 1
        hub._is_night = lambda: True
        night = await call(hub, "a1", "hub.conversation.request", {"reason": "x"})
        assert not night["ok"] and "quiet hours" in night["error"]
        hub._is_night = lambda: False
        allow(hub, "a1", speak_first="off")
        off = await call(hub, "a1", "hub.conversation.request", {"reason": "x"})
        assert not off["ok"] and "Switched off" in off["error"] and native.state()["prompt"] is None
        await hub.shutdown()
    run(scenario())


def test_a_handoff_is_refused_politely_while_no_other_assistant_is_paired(tmp_path, native):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native)
        config.delete_json(config.PAIRING_FILE, hub.agents["a2"].directory)       # the second slot was never paired
        status = (await call(hub, "a1", "hub.status"))["payload"]
        assert status["other_assistant"] is None and status["cards_left_for_you"] == []
        for _ in range(control.HANDOFFS_PER_HOUR + 1):            # a refusal costs nothing against the hourly limit
            refused = await call(hub, "a1", "hub.handoff", {"title": "Pickup plan", "text": "Pick up Riley at 4."})
            assert refused["ok"] is False and "no other assistant paired" in refused["error"]
        assert "hub.card.show" in refused["error"] and "Bob" not in refused["error"]
        await settle()
        assert not [item for item in native.state()["feed"] if item["kind"] == "handoff"]
        assert hub.agents["a2"].notes == {} and sessions["a2"].sent == []
        pair(tmp_path, "a2")                                       # once it is paired, the same call works
        assert (await call(hub, "a1", "hub.status"))["payload"]["other_assistant"] == "Pepper"
        assert (await call(hub, "a1", "hub.handoff", {"title": "Pickup plan", "text": "x"}))["ok"]
        await hub.shutdown()
    run(scenario())


def test_what_agents_are_told_assumes_neither_two_assistants_nor_a_family():
    from hubcore.commands import GUIDE, SPECS
    words = GUIDE + " ".join(str(spec) for spec in SPECS.values())
    assert "famil" not in words.replace("family (the day at a glance)", "").replace("family: main", "")
    assert not any(name in words.lower() for name in ("bob", "pepper"))
    assert "if one is paired" in GUIDE and "may be paired" in GUIDE


def test_one_agent_leaves_a_card_for_the_other(tmp_path, native):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native)
        hub.agents["a2"].link = None                     # Pepper is offline right now
        left = await call(hub, "a1", "hub.handoff", {"title": "Pickup plan", "text": "Pick up Riley at 4."})
        assert left["ok"] and left["payload"]["to"] == "Pepper" and "reconnects" in left["payload"]["delivery"]
        await settle()
        item = native.state()["feed"][0]
        assert (item["agent"], item["kind"], item["from"], item["title"]) == ("a2", "handoff", "a1", "Pickup plan")
        assert item["expires"] - item["ts"] == 24 * 3_600_000
        clock.now += 60
        hub.tick()
        await settle()
        assert sessions["a2"].sent == []                 # waits for Pepper to come back
        connect(hub, "a2", sessions["a2"])
        hub.agents["a2"].cal_asked = clock.now
        hub.tick()
        await settle(lambda: sessions["a2"].sent)
        message = sessions["a2"].sent[0][0]
        assert "Handoff from Bob" in message and "Pick up Riley at 4." in message
        assert "not from your owner" in message
        assert (await call(hub, "a2", "hub.status"))["payload"]["cards_left_for_you"] == [
            {"from": "Bob", "title": "Pickup plan", "text": "Pick up Riley at 4."}]
        assert (await call(hub, "a1", "hub.status"))["payload"]["cards_left_for_you"] == []
        # Bob clearing his own cards does not remove what he left for Pepper; Pepper's side can dismiss it.
        assert (await call(hub, "a1", "hub.card.clear"))["payload"] == {"removed": 0}

        for _ in range(control.HANDOFFS_PER_HOUR - 1):
            assert (await call(hub, "a1", "hub.handoff", {"title": "t", "text": "x"}))["ok"]
        assert "Too many handoffs" in (await call(hub, "a1", "hub.handoff", {"title": "t", "text": "x"}))["error"]
        allow(hub, "a2", handoff=False)
        assert "Switched off" in (await call(hub, "a2", "hub.handoff", {"title": "t", "text": "x"}))["error"]
        await hub.shutdown()
    run(scenario())


def test_unpairing_takes_everything_that_agent_put_up_with_it(tmp_path, native):
    pair(tmp_path, "a1")

    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native)
        await call(hub, "a1", "hub.view.show", {"title": "A", "blocks": [{"type": "text", "text": "x"}]})
        await call(hub, "a1", "hub.tile.set", {"title": "Commute", "value": "24"})
        await call(hub, "a1", "hub.conversation.request", {"reason": "Hello"})
        await settle()
        state = native.state()
        assert state["views"] and state["tiles"] and state["prompt"]
        ui(hub, cmd="unpair", agent="a1")
        await settle()
        state = native.state()
        assert state["views"] == [] and state["tiles"] == [] and state["prompt"] is None
        assert not (tmp_path / "agents" / "a1" / control.TILES_FILE).exists()
        await hub.shutdown()
    run(scenario())


def test_the_snapshot_always_carries_the_control_fields(tmp_path, native):
    async def scenario():
        hub, _, _ = await boot(tmp_path, native)
        await settle()
        state = native.state()
        assert state["views"] == [] and state["tiles"] == [] and state["prompt"] is None
        assert state["settings"]["wake_sensitivity"] == 3
        assert state["agents"][0]["permissions"]["speak_first"] == "ask"
        assert native.named("wakeSensitivity") == [(3,)]
        for junk in ({"cmd": "interact"}, {"cmd": "interact", "target": "card", "id": 5, "kind": "button"},
                     {"cmd": "close_view"}, {"cmd": "clear_tile", "agent": "nobody", "slot": "1"},
                     {"cmd": "prompt_answer"}, {"cmd": "ui_state", "page": "../etc"}, {"cmd": "article_closed"}):
            ui(hub, **junk)
        await settle()
        assert not [t for t in native.toasts() if "did not work" in t]
        assert hub.screen == {"page": "home", "agent": None}
        await hub.shutdown()
    run(scenario())


RAINY = {"name": "Rainy evening", "note": "It is pouring, so everything went blue.", "theme": "rainy",
         "layout": "family", "slots": {"corner": "message"}, "message": {"title": "Rain until nine", "text": "Soup weather."},
         "pages": [{"title": "Game day", "template": "scoreboard", "countdown": {"label": "Kickoff", "minutes": 90},
                    "figures": [{"label": "Ridgeview", "value": "8-1"}, {"label": "Fairfield", "value": "7-2"}]}]}


def test_every_theme_layout_and_template_is_sound():
    from hubcore import design as rules, frameworks
    for name in frameworks.THEMES:
        look, notes = rules.look(frameworks.look_for(name, None))
        assert notes == [], (name, notes)                       # designed by hand: nothing needs correcting
        assert rules.contrast(look["vars"]["--ink"], look["vars"]["--page"]) >= 7
        assert rules.contrast(look["vars"]["--accent"], look["vars"]["--surface"]) >= 3
    message = {"message": {"title": "t", "text": "x"}}
    for name, spec in frameworks.HOME_LAYOUTS.items():
        if spec["grid"] is None:
            assert frameworks.home_for(name, {}, {}) is None
            continue
        for slot, (default, allowed) in spec["slots"].items():
            assert default in allowed and default != "message"          # defaults need nothing from the agent
            for choice in allowed:
                built = rules.layout(frameworks.home_for(name, {slot: choice}, message), 0, need_clock=True)
                assert sum(w["w"] * w["h"] for w in built) == 96, (name, slot, choice)     # the grid is exactly full
    full = {"message": "hi", "figures": [{"label": "a", "value": "1"}], "countdown": {"label": "k", "minutes": 5},
            "table": {"columns": ["a"], "rows": [["1"]]}}
    for name in frameworks.PAGE_TEMPLATES:
        for content in ({}, full):                               # with the agent's content, and with none
            built = rules.pages(frameworks.pages_for([{"title": "P", "template": name, **content}]), 0)
            assert sum(w["w"] * w["h"] for w in built[0]["layout"]) == 96, name
    assert set(frameworks.catalogue()) == {"themes", "layouts", "page_templates"}


def test_the_agents_design_the_hub_within_frameworks_and_the_family_keeps_the_last_word(tmp_path, native):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native)
        await settle()
        assert native.state()["design"] is None and native.state()["design_history"] == []

        made = await call(hub, "a2", "hub.design.set", RAINY)
        assert made["ok"], made
        assert made["payload"]["applied"] == ["home", "look", "pages"] and made["payload"]["adjusted_for_legibility"] == []
        await settle()
        design = native.state()["design"]
        assert (design["by"], design["name"], design["theme"], design["layout"]) == ("a2", "Rainy evening", "rainy", "family")
        assert design["look"]["base"] == "dark" and design["look"]["vars"]["--page"] == "#16202B"
        assert design["look"]["vars"]["--font"].startswith("Georgia") and design["look"]["corners"] == "round"
        assert [w["widget"] for w in design["home"]] == ["clock", "weather", "today", "cards", "note", "tiles", "headline"]
        assert design["home"][4]["options"] == {"title": "Rain until nine", "text": "Soup weather."}
        page = design["pages"][0]
        assert page["title"] == "Game day" and [w["widget"] for w in page["layout"]] == ["block", "block", "tiles", "news", "today"]
        assert page["layout"][0]["options"]["block"]["type"] == "figures" and page["layout"][1]["options"]["block"]["type"] == "countdown"
        toast = events(native, "toast")[-1]
        assert toast["agent"] == "a2" and toast["text"] == "Pepper redesigned the hub: Rainy evening. It is pouring, so everything went blue."
        assert toast["action"]["cmd"]["cmd"] == "design_undo"

        # Both agents are told the house design and what they may choose from; neither can see the screen.
        seen = (await call(hub, "a1", "hub.status"))["payload"]["design"]
        assert (seen["current"], seen["by"], seen["theme"], seen["layout"], seen["pages"]) == (
            "Rainy evening", "Pepper", "rainy", "family", ["Game day"])
        assert "ember" in seen["you_can_choose"]["themes"] and seen["you_can_choose"]["layouts"]["family"]["slots"] == {
            "main": ["cards", "news", "message"], "corner": ["date", "timers", "message"]}
        assert (await call(hub, "a2", "hub.status"))["payload"]["design"]["by"] == "you"

        # An agent can send people to its own page by title.
        assert (await call(hub, "a1", "hub.screen.show", {"page": "game day"}))["payload"] == {"showing": "Game day"}
        assert events(native, "navigate")[-1] == {"type": "navigate", "page": "custom", "id": "p1", "agent": None, "by": "a1"}
        ui(hub, cmd="ui_state", page="custom", id="p1")
        await settle()
        assert (await call(hub, "a1", "hub.status"))["payload"]["screen"] == {"page": "Game day"}

        # Bob changes only the theme, with a team color that is too dark to read: it is corrected and he is told.
        tweak = await call(hub, "a1", "hub.design.set", {"name": "Friday lights", "theme": "Scoreboard", "accent": "#1A1A40"})
        assert tweak["ok"] and tweak["payload"]["applied"] == ["look"]
        assert len(tweak["payload"]["adjusted_for_legibility"]) == 1 and "accent changed" in tweak["payload"]["adjusted_for_legibility"][0]
        await settle()
        state = native.state()
        from hubcore import design as rules
        vars_now = state["design"]["look"]["vars"]
        assert rules.contrast(vars_now["--accent"], vars_now["--page"]) >= 3
        assert (state["design"]["by"], state["design"]["theme"], state["design"]["layout"]) == ("a1", "scoreboard", "family")
        assert len(state["design"]["home"]) == 7 and state["design"]["pages"][0]["title"] == "Game day"
        assert [(h["name"], h["by"]) for h in state["design_history"]] == [("Rainy evening", "a2")]

        # Undo from the toast: back to Pepper's, and Bob hears about it.
        ui(hub, **events(native, "toast")[-1]["action"]["cmd"])
        await settle()
        assert native.state()["design"]["name"] == "Rainy evening"
        assert "took down your design \"Friday lights\"" in next(iter(hub.agents["a1"].notes.values()))[0]
        ui(hub, **events(native, "toast")[-2]["action"]["cmd"])          # a stale Undo does nothing
        await settle()
        assert native.state()["design"]["name"] == "Rainy evening" and "no longer the one on screen" in native.toasts()[-1]

        # Stock look from Settings, then one from the history again. The custom page goes with its design.
        ui(hub, cmd="design_stock")
        await settle()
        state = native.state()
        assert state["design"] is None and hub.screen == {"page": "home", "agent": None}
        assert sorted(h["name"] for h in state["design_history"]) == ["Friday lights", "Rainy evening"]
        ui(hub, cmd="design_restore", id=next(h["id"] for h in state["design_history"] if h["name"] == "Rainy evening"))
        ui(hub, cmd="design_restore", id="nope")
        await settle()
        assert native.state()["design"]["name"] == "Rainy evening"

        # It survives a restart; a free-form design left by an older version does not.
        await hub.shutdown()
        from conftest import FakeNative
        native2 = FakeNative()
        hub2, clock2, _ = await boot(tmp_path, native2)
        await settle()
        assert native2.state()["design"]["name"] == "Rainy evening" and len(native2.state()["design_history"]) == 1
        await hub2.shutdown()
        from musegadget import config
        saved = config.load_json(control.DESIGNS_FILE, tmp_path)
        del saved["current"]["framework"]
        config.save_json(control.DESIGNS_FILE, saved, tmp_path)
        native3 = FakeNative()
        hub3, _, _ = await boot(tmp_path, native3)
        await settle()
        assert native3.state()["design"] is None and len(native3.state()["design_history"]) == 1

        # classic layout is the hub's own Home; keep=false starts from stock; reset; the switch.
        fresh = await call(hub3, "a1", "hub.design.set", {"name": "Plain", "theme": "linen", "layout": "classic", "keep": False})
        assert fresh["ok"]
        await settle()
        design = native3.state()["design"]
        assert design["home"] is None and design["pages"] == [] and design["layout"] == "classic"
        assert (await call(hub3, "a1", "hub.design.reset"))["payload"] == {"reset": True}
        assert (await call(hub3, "a1", "hub.design.reset"))["payload"]["reset"] is False
        allow(hub3, "a1", design=False)
        refused = await call(hub3, "a1", "hub.design.set", {"name": "x", "theme": "ember"})
        assert not refused["ok"] and "Redesign the hub" in refused["error"]
        await hub3.shutdown()
    run(scenario())


def test_designs_outside_the_frameworks_are_refused_and_overeager_designers_are_slowed(tmp_path, native):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native)
        for params, error in [
            ({"name": "x"}, "at least one of theme, layout or pages"),
            ({"theme": "ember"}, "name must be"),
            ({"name": "x", "theme": "vaporwave"}, "theme must be one of: linen"),
            ({"name": "x", "theme": "ember", "accent": "red"}, "accent must look like"),
            ({"name": "x", "accent": "#FF0000"}, "accent goes with a theme"),
            ({"name": "x", "layout": "mosaic"}, "layout must be one of: classic"),
            ({"name": "x", "layout": "focus", "slots": {"side": "week"}}, "slot side of layout focus takes one of"),
            ({"name": "x", "layout": "focus", "slots": {"left": "cards"}}, "has no slot 'left'"),
            ({"name": "x", "layout": "focus", "slots": {"side": "message"}}, "needs message"),
            ({"name": "x", "slots": {"side": "cards"}}, "slots go with a layout"),
            ({"name": "x", "pages": [{"title": "A", "template": "collage"}]}, "template must be one of"),
            ({"name": "x", "pages": [{"template": "briefing"}]}, "page 1 needs a title"),
            ({"name": "x", "pages": [{"title": str(n), "template": "briefing"} for n in range(4)]}, "at most 3 pages"),
            # The free-form interface of the first version is gone.
            ({"name": "x", "look": {"colors": {"page": "#FF00FF", "ink": "#00FF00", "accent": "#FFFF00"}}}, "look is no longer accepted"),
            ({"name": "x", "home": [{"widget": "clock", "col": 1, "row": 1, "w": 12, "h": 8}]}, "home is no longer accepted"),
        ]:
            result = await call(hub, "a1", "hub.design.set", params)
            assert not result["ok"] and error in result["error"], (params, result)
        await settle()
        assert native.state()["design"] is None

        # JSON text and loose spelling are accepted, as some models send them.
        ok = await call(hub, "a1", "hub.design.set", {"name": "As text", "theme": " Forest Night ", "layout": "Focus",
                                                      "slots": '{"side": "message"}', "message": "Back at six."})
        assert ok["ok"], ok
        await settle()
        design = native.state()["design"]
        assert design["theme"] == "forest_night" and design["home"][4]["options"] == {"title": "", "text": "Back at six."}

        # Four an hour.
        results = [await call(hub, "a1", "hub.design.set", {"name": f"n{n}", "theme": "ember"}) for n in range(4)]
        assert [r["ok"] for r in results] == [True, True, True, False] and "enough for now" in results[-1]["error"]
        assert (await call(hub, "a2", "hub.design.set", {"name": "Hers", "theme": "coast"}))["ok"]

        # Three designs undone by the family in a day: that agent's design rights pause until tomorrow.
        for n in range(3):
            clock.now += 3601
            assert (await call(hub, "a1", "hub.design.set", {"name": f"Try {n}", "theme": "blackboard"}))["ok"]
            await settle()
            ui(hub, **events(native, "toast")[-1]["action"]["cmd"])
            await settle()
        assert "paused until tomorrow" in list(hub.agents["a1"].notes.values())[-1][0]
        clock.now += 3601
        paused = await call(hub, "a1", "hub.design.set", {"name": "Again", "theme": "ember"})
        assert not paused["ok"] and "paused until tomorrow" in paused["error"]
        assert (await call(hub, "a1", "hub.status"))["payload"]["design"]["paused_for_you"] is True
        assert (await call(hub, "a2", "hub.design.set", {"name": "Still hers", "theme": "linen"}))["ok"]
        clock.now += 86400
        assert (await call(hub, "a1", "hub.design.set", {"name": "Next day", "theme": "ember"}))["ok"]

        # Unpairing an agent takes its designs with it.
        await settle()
        assert native.state()["design"]["by"] == "a1"
        ui(hub, cmd="unpair", agent="a1")
        await settle()
        state = native.state()
        assert state["design"] is None and all(h["by"] != "a1" for h in state["design_history"])
        await hub.shutdown()
    run(scenario())


PLAYING = {"access": True, "installed": True, "app": "Apple Music", "package": "com.apple.android.music",
           "title": "Dreams", "artist": "Fleetwood Mac", "album": "Rumours", "playing": True,
           "position_ms": 61000, "duration_ms": 257000, "at": 1_800_000_000_000, "volume": 40, "art_id": "a1b2",
           "status": "", "browse": False}


def test_the_hub_is_a_remote_for_the_music_app_and_music_gives_way_to_conversation(tmp_path, native):
    pair(tmp_path, "a1")

    async def runner(**kw):
        kw["view"].ready()
        await asyncio.Event().wait()

    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, call_runner=runner)
        await settle()
        assert native.state()["music"] == control.NO_MUSIC

        # Nobody has allowed it yet: the agent is told what a person has to do.
        refused = await call(hub, "a1", "hub.music.play", {"query": "Fleetwood Mac"})
        assert not refused["ok"] and "Allow music control" in refused["error"]
        assert (await call(hub, "a1", "hub.status"))["payload"]["music"]["available"] is False

        # The native side reports; junk and oversized values are cleaned, not trusted.
        hub.music_state(json.dumps({**PLAYING, "title": "  Dreams \n", "volume": "loud", "position_ms": -5, "extra": "<b>x</b>"}))
        hub.music_state("not json")
        hub.music_state("[1, 2]")
        await settle(lambda: native.state()["music"]["access"])
        music = native.state()["music"]
        assert music == {**PLAYING, "volume": 0, "position_ms": 0} and set(music) == set(control.NO_MUSIC)
        hub.music_state(json.dumps(PLAYING))
        await settle(lambda: native.state()["music"]["volume"] == 40)
        status = (await call(hub, "a2", "hub.status"))["payload"]["music"]
        assert status == {"available": True, "playing": True, "volume": 40, "title": "Dreams",
                          "artist": "Fleetwood Mac", "album": "Rumours", "app": "Apple Music"}

        # Taps on the screen's player.
        for message in [{"action": "toggle"}, {"action": "next"}, {"action": "search", "query": "  dinner   jazz "},
                        {"action": "search", "query": ""}, {"action": "volume", "percent": 55},
                        {"action": "volume", "percent": 500}, {"action": "format"}, {"action": "access"}, {}]:
            ui(hub, cmd="music", **message)
        await settle()
        assert native.named("music") == [("toggle", ""), ("next", ""), ("search", "dinner jazz"), ("access", "")]
        assert native.named("musicVolume") == [(55,)]
        ui(hub, cmd="get_state")
        await settle()
        assert native.named("musicRefresh")                       # a reloaded screen gets the album art again

        # The agents.
        native.calls.clear()
        assert (await call(hub, "a1", "hub.music.play", {"query": "the album Rumours"}))["payload"]["started"] is True
        assert (await call(hub, "a1", "hub.music.play"))["ok"]
        for action in ("pause", "resume", "next", "previous", "Skip", "stop"):
            assert (await call(hub, "a1", "hub.music.control", {"action": action}))["ok"], action
        assert (await call(hub, "a1", "hub.music.volume", {"percent": 30}))["ok"]
        assert native.named("music") == [("search", "the album Rumours"), ("play", ""), ("pause", ""), ("play", ""),
                                         ("next", ""), ("previous", ""), ("next", ""), ("pause", "")]
        assert native.named("musicVolume") == [(30,)]
        for command, params in [("hub.music.control", {"action": "eject"}), ("hub.music.control", {}),
                                ("hub.music.volume", {"percent": 140}), ("hub.music.volume", {})]:
            assert not (await call(hub, "a1", command, params))["ok"]

        # A conversation starts while music plays: it pauses, and picks up when the conversation ends.
        native.calls.clear()
        hub.on_wake("hey bob")
        await settle(lambda: hub.call is not None)
        assert native.named("music") == [("pause", "")]
        hub.music_state(json.dumps({**PLAYING, "playing": False}))
        hub._end_call()
        await settle(lambda: hub.call is None)
        assert native.named("music") == [("pause", ""), ("play", "")]

        # Asked for music during a conversation: it waits for the conversation to end.
        native.calls.clear()
        hub.on_wake("hey bob")
        await settle(lambda: hub.call is not None)
        queued = await call(hub, "a1", "hub.music.play", {"query": "Stevie Wonder"})
        assert queued["payload"]["queued"] is True and native.named("music") == []
        hub._end_call()
        await settle(lambda: hub.call is None)
        assert native.named("music") == [("search", "Stevie Wonder")]

        # "Pause the music" said in a conversation means it stays off afterwards.
        hub.music_state(json.dumps(PLAYING))
        await settle()
        native.calls.clear()
        hub.on_wake("hey bob")
        await settle(lambda: hub.call is not None)
        assert (await call(hub, "a1", "hub.music.control", {"action": "pause"}))["ok"]
        hub._end_call()
        await settle(lambda: hub.call is None)
        assert native.named("music") == [("pause", ""), ("pause", "")]

        # The web player lists things for the screen: the core passes the asks on and nothing else.
        native.calls.clear()
        for message in [{"action": "find", "query": " noah  kahan "}, {"action": "find", "query": ""},
                        {"action": "library"}, {"action": "play_item", "item": "albums:1440650428"},
                        {"action": "play_item", "item": "library-playlists:p.AbC-12_x"},
                        {"action": "play_item", "item": "artists:562555"},
                        {"action": "play_item", "item": "albums:1'); alert(1)//"},
                        {"action": "play_item", "item": "movies:12"}, {"action": "play_item", "item": 7},
                        {"action": "play_item"}]:
            ui(hub, cmd="music", **message)
        await settle()
        assert native.named("music") == [("find", "noah kahan"), ("library", ""), ("play_item", "albums:1440650428"),
                                         ("play_item", "library-playlists:p.AbC-12_x"), ("play_item", "artists:562555")]

        # Signed out of Apple Music: an agent is told, rather than asked-for music silently not playing.
        native.calls.clear()
        web = {**PLAYING, "package": "web", "title": "", "playing": False, "browse": True}
        hub.music_state(json.dumps({**web, "status": "signed_out"}))
        await settle(lambda: native.state()["music"]["status"] == "signed_out")
        refused = await call(hub, "a1", "hub.music.play", {"query": "Dreams"})
        assert not refused["ok"] and "sign in" in refused["error"] and native.named("music") == []
        assert "needs_sign_in" in (await call(hub, "a1", "hub.status"))["payload"]["music"]
        hub.music_state(json.dumps({**web, "status": "starting"}))
        await settle(lambda: native.state()["music"]["status"] == "starting")
        assert (await call(hub, "a1", "hub.music.play", {"query": "Dreams"}))["ok"]
        assert "starting" in (await call(hub, "a1", "hub.status"))["payload"]["music"]
        hub.music_state(json.dumps({**web, "status": "whatever", "browse": "yes"}))
        await settle(lambda: native.state()["music"]["status"] == "")
        assert native.state()["music"]["browse"] is False

        allow(hub, "a1", music=False)
        off = await call(hub, "a1", "hub.music.play", {"query": "x"})
        assert not off["ok"] and "Play and control music" in off["error"]
        await hub.shutdown()
    run(scenario())
