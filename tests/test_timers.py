"""Timers ring until somebody stops them, and timers, cards and views survive a restart."""

import asyncio

import pytest

from hubcore import core as core_module, keep, timers
from musegadget import config
from test_control import Clock, allow, call, ui
from test_core import make, run, settle

T0 = 1_800_000_000_000          # an afternoon; the exact moment does not matter


@pytest.fixture
def wall(monkeypatch):
    """The wall clock, in epoch ms, moved by hand."""
    at = [T0]
    monkeypatch.setattr(core_module, "now_ms", lambda: at[0])
    return at


async def boot(tmp_path, native, **options):
    hub = make(tmp_path, native, **options)
    hub._start_link = lambda agent: None
    hub._clock = Clock()
    hub.settings["night"] = {"start": "00:00", "end": "00:00"}
    await hub.boot()
    await settle()
    return hub


def later(hub, wall, seconds):
    """Let time pass, a second at a time, as the hub sees it."""
    for _ in range(int(seconds)):
        wall[0] += 1000
        hub._clock.now += 1
        hub.tick()


def chimes(native):
    return native.named("chime").count(("timer",))


# -- Ringing -------------------------------------------------------------------------------------------

def test_a_timer_rings_until_somebody_taps_stop(tmp_path, native, wall):
    async def scenario():
        hub = await boot(tmp_path, native)
        assert (await call(hub, "a2", "hub.timer.set", {"minutes": 1, "label": "Pasta"}))["ok"]
        later(hub, wall, 59)
        assert chimes(native) == 0 and hub.timers[0]["rang"] == 0
        later(hub, wall, 1)
        await settle()
        assert chimes(native) == 1 and native.named("say") == [("Pasta timer is done.",)]
        shown = native.state()["timers"]
        assert [(t["label"], t["rang"]) for t in shown] == [("Pasta", wall[0])]     # still there, ringing
        assert native.state()["feed"] == []
        later(hub, wall, 30)
        assert chimes(native) == 11                                                  # every three seconds
        assert native.named("say") == [("Pasta timer is done.",)] * 2               # its name every thirty
        ui(hub, cmd="stop_timers")
        await settle(lambda: native.state()["timers"] == [])
        later(hub, wall, 20)
        assert chimes(native) == 11 and native.state()["feed"] == []                 # they know: no card about it
        await hub.shutdown()
    run(scenario())


def test_nobody_comes_and_it_goes_quiet_and_leaves_a_card(tmp_path, native, wall):
    async def scenario():
        hub = await boot(tmp_path, native)
        await call(hub, "a1", "hub.timer.set", {"minutes": 1, "label": "Laundry"})
        later(hub, wall, 60 + timers.RING_MINUTES * 60)
        await settle()
        assert native.state()["timers"] == []
        (card,) = native.state()["feed"]
        assert (card["kind"], card["title"], card["agent"]) == ("timer", "Timer done", "a1")
        assert card["text"].startswith("Laundry ended at ")
        before = chimes(native)
        later(hub, wall, 30)
        assert chimes(native) == before
        await hub.shutdown()
    run(scenario())


def test_asking_an_agent_to_stop_the_timer_stops_the_one_that_is_ringing(tmp_path, native, wall):
    async def scenario():
        hub = await boot(tmp_path, native)
        await call(hub, "a1", "hub.timer.set", {"minutes": 180, "label": "Brisket"})
        await call(hub, "a1", "hub.timer.set", {"minutes": 1, "label": "Eggs"})
        later(hub, wall, 60)
        status = (await call(hub, "a2", "hub.status"))["payload"]["timers"]
        assert status == [{"label": "Eggs", "seconds_left": 0, "ringing": True},
                          {"label": "Brisket", "seconds_left": 179 * 60}]
        assert (await call(hub, "a2", "hub.timer.cancel"))["payload"] == {"cancelled": 1, "still_running": ["Brisket"]}
        assert (await call(hub, "a2", "hub.timer.cancel"))["payload"] == {"cancelled": 1, "still_running": []}
        await hub.shutdown()
    run(scenario())


def test_a_conversation_is_not_rung_over(tmp_path, native, wall):
    from test_core import pair
    pair(tmp_path, "a1")

    async def runner(**kw):
        kw["view"].ready()
        await asyncio.Event().wait()

    async def scenario():
        hub = await boot(tmp_path, native, call_runner=runner)
        hub._add_timer("a1", "Rice", 1)
        hub.on_wake("hey bob")
        await settle(lambda: hub.call is not None)
        later(hub, wall, 75)
        assert chimes(native) == 1 and native.named("say") == []     # heard once, as it ends, and no talking over them
        hub._end_call()
        await settle(lambda: hub.call is None)
        later(hub, wall, 1)
        assert chimes(native) == 2 and native.named("say") == [("Rice timer is done.",)]
        await hub.shutdown()
    run(scenario())


# -- A restart, a live update, a power cut ----------------------------------------------------------------

def test_a_running_timer_survives_pulling_the_plug(tmp_path, native, wall):
    async def before():
        hub = await boot(tmp_path, native)
        await call(hub, "a2", "hub.timer.set", {"minutes": 20, "label": "Roast"})
        await settle(lambda: (tmp_path / keep.TIMERS_FILE).exists())
        # No goodbye: the plug is pulled. Whatever is not on the tablet's storage by now is gone.
        for task in hub._tasks:
            task.cancel()
    run(before())
    wall[0] += 5 * 60_000

    async def after():
        hub = await boot(tmp_path, native)
        await settle(lambda: native.state()["timers"])
        (timer,) = native.state()["timers"]
        assert (timer["label"], timer["agent"], timer["ends"]) == ("Roast", "a2", T0 + 20 * 60_000)
        later(hub, wall, 15 * 60)
        assert chimes(native) == 1
        await hub.shutdown()
    run(after())


@pytest.mark.parametrize("off_minutes, rings, says", [
    (24, True, "Roast timer ended 4 minutes ago."),         # ended while the hub was off
    (300, False, None),                                     # hours ago: a card, not a noise
])
def test_a_timer_that_ended_while_the_hub_was_off(tmp_path, native, wall, off_minutes, rings, says):
    config.save_json(keep.TIMERS_FILE, {"timers": [
        {"id": "t1", "label": "Roast", "agent": "a1", "ends": T0 + 20 * 60_000, "rang": 0}]}, tmp_path)
    wall[0] += off_minutes * 60_000

    async def scenario():
        hub = await boot(tmp_path, native)
        later(hub, wall, 1)
        await settle()
        assert (chimes(native) > 0) is rings
        assert native.named("say") == ([(says,)] if says else [])
        feed = native.state()["feed"]
        assert [item["text"][:14] for item in feed] == ([] if rings else ["Roast ended at"])
        await hub.shutdown()
    run(scenario())


def test_one_that_was_ringing_goes_on_ringing_but_not_forever(tmp_path, native, wall):
    config.save_json(keep.TIMERS_FILE, {"timers": [
        {"id": "t1", "label": "Tea", "agent": "a1", "ends": T0 - 10 * 60_000, "rang": T0 - 10 * 60_000}]}, tmp_path)

    async def scenario():
        hub = await boot(tmp_path, native)
        later(hub, wall, 10)
        assert chimes(native) > 1
        later(hub, wall, 5 * 60)
        await settle()
        assert native.state()["timers"] == [] and len(native.state()["feed"]) == 1
        await hub.shutdown()
    run(scenario())


def test_cards_ticks_replies_and_an_open_recipe_survive_a_restart(tmp_path, native, wall):
    async def before():
        hub = await boot(tmp_path, native)
        await call(hub, "a1", "hub.card.show", {"title": "Shopping", "text": "For tonight", "minutes": 60,
                                                "checklist": ["Limes", "Salt"], "buttons": ["Done"]})
        await call(hub, "a2", "hub.card.show", {"title": "Gone by then", "text": "x", "minutes": 2})
        await call(hub, "a1", "hub.view.show", {"title": "Tacos", "blocks": [
            {"type": "steps", "items": ["Warm the pan", "Fry"], "current": 0}]})
        card = next(item for item in hub.feed if item["title"] == "Shopping")
        ui(hub, cmd="interact", target="card", id=card["id"], kind="check", item="i1", checked=True)
        view = hub.views["a1"]
        ui(hub, cmd="interact", target="view", id=view["id"], block=view["blocks"][0]["id"], kind="step", current=1)
        await settle()
        later(hub, wall, 1)
        await settle(lambda: '"current": 1' in (tmp_path / keep.CARDS_FILE).read_text()
                     if (tmp_path / keep.CARDS_FILE).exists() else False)
        for task in hub._tasks:
            task.cancel()
        return hub.feed, hub.views
    feed, views = run(before())
    wall[0] += 5 * 60_000

    async def after():
        hub = await boot(tmp_path, native)
        await settle(lambda: native.state()["feed"])
        state = native.state()
        assert state["feed"] == [item for item in feed if item["title"] == "Shopping"]
        assert state["feed"][0]["checklist"][0] == {"id": "i1", "text": "Limes", "checked": True}
        assert state["views"] == [views["a1"]] and state["views"][0]["blocks"][0]["current"] == 1
        await hub.shutdown()
    run(after())


def test_what_an_assistant_said_in_a_conversation_is_never_written_to_storage(tmp_path, native, wall):
    async def scenario():
        hub = await boot(tmp_path, native)
        hub._add_feed("a1", "reply", "Bob", "Your results came back fine.", 30)
        await call(hub, "a1", "hub.card.show", {"title": "Dinner", "text": "Tacos"})
        await settle(lambda: len(native.state()["feed"]) == 2)          # on screen, both
        await hub.shutdown()
        saved = (tmp_path / keep.CARDS_FILE).read_text()
        assert "Tacos" in saved and "results" not in saved
    run(scenario())


def test_what_is_saved_goes_with_the_pairing(tmp_path, native, wall):
    async def scenario():
        hub = await boot(tmp_path, native)
        await call(hub, "a1", "hub.card.show", {"title": "Bob's", "text": "private"})
        await call(hub, "a2", "hub.card.show", {"title": "Pepper's", "text": "x"})
        ui(hub, cmd="unpair", agent="a1")
        await settle(lambda: [item["title"] for item in native.state()["feed"]] == ["Pepper's"])
        await hub.shutdown()                                            # a goodbye writes what is still waiting
        assert "private" not in (tmp_path / keep.CARDS_FILE).read_text()
        assert "Pepper's" in (tmp_path / keep.CARDS_FILE).read_text()
    run(scenario())


@pytest.mark.parametrize("text", [
    "", "{", "[]", '{"timers": 5, "feed": "x", "views": null}',
    '{"timers": [{"id": "t", "label": "x", "agent": "nobody", "ends": 5}, {"id": 1}, null, {"id": "t", "label": "x", '
    '"agent": "a1", "ends": "soon"}], "feed": [{"id": "c"}, 7, {"id": "c", "agent": "a1", "kind": "exe", "title": "", '
    '"text": "", "ts": 1, "expires": null}, {"id": "c", "agent": "a1", "kind": "card", "title": "t", "text": "x", '
    '"ts": 1, "expires": null, "buttons": [5]}], "views": [{"agent": "a1", "id": "v", "title": "t", "ts": 1, '
    '"expires": 9999999999999, "blocks": "none"}]}'])
def test_a_damaged_file_never_stops_the_hub_from_starting(tmp_path, native, text):
    for name in (keep.TIMERS_FILE, keep.CARDS_FILE):
        (tmp_path / name).write_text(text)

    async def scenario():
        hub = await boot(tmp_path, native)
        assert (hub.timers, hub.feed, hub.views) == ([], [], {})
        assert (await call(hub, "a1", "hub.timer.set", {"minutes": 1}))["ok"]
        await hub.shutdown()
    run(scenario())


def test_files_are_written_only_when_something_changed(tmp_path, native, wall, monkeypatch):
    written = []
    real = config.save_json
    monkeypatch.setattr(keep.config, "save_json", lambda name, *a: (written.append(name), real(name, *a)))

    async def scenario():
        hub = await boot(tmp_path, native)
        later(hub, wall, 5)
        await settle()
        written.clear()
        hub._changed()                      # the weather changed, somebody said something ...
        later(hub, wall, 5)
        await settle()
        assert written == []
        hub._add_feed("a1", "card", "New", "x", 5)
        later(hub, wall, 3)
        await settle(lambda: written)
        assert written == [keep.CARDS_FILE]
        await hub.shutdown()
    run(scenario())


# -- When not to restart the app ---------------------------------------------------------------------------

def test_a_live_update_waits_for_a_timer_that_is_ringing_or_nearly_done(tmp_path, native, wall):
    async def scenario():
        hub = await boot(tmp_path, native)
        assert hub.busy() is False
        hub._add_timer("a1", "Brisket", 180)
        assert hub.busy() is False                          # it is saved: three hours are no reason to wait
        hub._add_timer("a1", "Eggs", 6)
        assert hub.busy() is False
        later(hub, wall, 90)
        assert hub.busy() is True                           # under five minutes to go
        later(hub, wall, 5 * 60)
        assert hub.busy() is True and hub.timers[0]["rang"]
        hub._stop_timers()
        assert hub.busy() is False
        await hub.shutdown()
    run(scenario())


# -- Announcements -------------------------------------------------------------------------------------------

def test_an_announcement_in_quiet_hours_is_a_card_and_no_more(tmp_path, native, wall):
    async def scenario():
        hub = await boot(tmp_path, native)
        hub._is_night = lambda: True
        reply = await call(hub, "a1", "hub.announce", {"text": "The dog wants out."})
        assert reply["ok"] and reply["payload"]["announced"] is False and "quiet hours" in reply["payload"]["note"]
        assert native.named("say") == [] and native.named("chime") == []
        await settle()
        assert [item["text"] for item in native.state()["feed"]] == ["The dog wants out."]
        await hub.shutdown()
    run(scenario())


def test_announcements_have_a_switch_and_a_limit(tmp_path, native, wall):
    async def scenario():
        hub = await boot(tmp_path, native)
        spoken = [await call(hub, "a1", "hub.announce", {"text": f"Number {n}"}) for n in range(12)]
        assert [reply["ok"] for reply in spoken] == [True] * 3 + [False] * 9
        assert "hub.card.show" in spoken[-1]["error"] and len(native.named("say")) == 3
        assert (await call(hub, "a2", "hub.announce", {"text": "Mine"}))["ok"]       # the other has its own
        hub._clock.now += 601
        assert (await call(hub, "a1", "hub.announce", {"text": "Later"}))["ok"]
        allow(hub, "a1", announce=False)
        refused = await call(hub, "a1", "hub.announce", {"text": "No"})
        assert not refused["ok"] and "Speak up with announcements" in refused["error"]
        assert (await call(hub, "a1", "hub.status"))["payload"]["you_may"]["announce"] is False
        await hub.shutdown()
    run(scenario())


def test_the_agent_is_told_when_nobody_heard_it(tmp_path, native, wall):
    async def scenario():
        hub = await boot(tmp_path, native)
        native.voice = False                                # no speech engine on this tablet
        reply = await call(hub, "a1", "hub.announce", {"text": "Dinner"})
        assert reply["payload"]["announced"] is False and "no voice" in reply["payload"]["note"]
        assert native.named("chime") == [("timer",)]
        await hub.shutdown()
    run(scenario())


# -- The House page -----------------------------------------------------------------------------------------

def test_agents_know_the_house_page(tmp_path, native, wall):
    async def scenario():
        hub = await boot(tmp_path, native)
        empty = await call(hub, "a1", "hub.screen.show", {"page": "house"})
        assert not empty["ok"] and "hub.house.set" in empty["error"]
        lamp = {"id": "l1", "name": "Lamp", "kind": "light", "state": "on"}
        assert (await call(hub, "a1", "hub.house.set", {"devices": [lamp]}))["ok"]
        assert (await call(hub, "a2", "hub.screen.show", {"page": "house"}))["payload"] == {"showing": "house"}
        assert [e["page"] for e in native.events if e["type"] == "navigate"] == ["house"]
        ui(hub, cmd="ui_state", page="house")
        await settle()
        assert (await call(hub, "a1", "hub.status"))["payload"]["screen"] == {"page": "house"}
        await hub.shutdown()
    run(scenario())
