"""The house (smart home through an agent's Home Link) and the camera."""

import asyncio
import copy
import json
import logging
import re
import threading

import pytest

from hubcore import control, core as core_module, settings
from test_agent_calendar import Session, connect
from test_control import allow, boot as boot_hub, call, events, ui
from test_core import run, settle

STAMP = 1_800_000_000_000
LAMP = {"id": "kitchen-1", "name": "Kitchen lights", "room": "Kitchen", "kind": "light", "state": "on"}
OWN_NOTE = ('House: someone tapped "Kitchen lights" (id kitchen-1) on the hub: turn it off. '
            "Do it now, then call hub.house.update with the new state.")


class PhotoSession(Session):
    """A Muse session that also takes pictures."""

    def __init__(self, accept=True):
        super().__init__(accept)
        self.images = []

    async def send_image(self, image_bytes, mime_type, session_id=None, *, message="", filename=None,
                         output_modality="text"):
        self.images.append({"bytes": image_bytes, "mime": mime_type, "thread": session_id,
                            "message": message, "filename": filename})
        if not self.accept:
            return {"ok": False, "status": 503, "response": None}
        return {"ok": True, "status": 200, "response": {"accepted": True}}


async def boot(tmp_path, native, monkeypatch=None):
    hub, clock, sessions = await boot_hub(tmp_path, native)
    for agent_id in sessions:
        sessions[agent_id] = PhotoSession()
        connect(hub, agent_id, sessions[agent_id])
    if monkeypatch is not None:
        monkeypatch.setattr(core_module, "now_ms", lambda: STAMP)
    return hub, clock, sessions


async def listing(hub, agent, devices, scenes=None):
    reply = await call(hub, agent, "hub.house.set", {"devices": devices, "scenes": scenes or []})
    assert reply["ok"], reply
    await settle()
    return reply["payload"]


def house(native):
    return native.state()["house"]


def device_of(native, ident, agent="bob"):
    return next(d for d in house(native)["devices"] if d["id"] == ident and d["agent"] == agent)


# -- Permissions ----------------------------------------------------------------------------------

def test_house_is_on_and_camera_is_off_even_for_settings_saved_before_they_existed():
    assert settings.PERMISSIONS["house"] is True and settings.PERMISSIONS["camera"] is False
    old = settings.clean({"agents": [{"id": "bob", "permissions": {"screen": False, "music": True}}]})
    permissions = old["agents"][0]["permissions"]
    assert permissions["house"] is True and permissions["camera"] is False and permissions["screen"] is False
    assert settings.clean({"agents": [{"id": "bob", "permissions": {"camera": True, "house": False}}]}
                          )["agents"][0]["permissions"]["camera"] is True
    assert control.SWITCHES["house"] == "Control the house" and control.SWITCHES["camera"] == "Use the camera"


# -- hub.house.set / update / clear ---------------------------------------------------------------

def test_house_set_stores_per_agent_with_defaults_and_replaces_the_whole_listing(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, _ = await boot(tmp_path, native, monkeypatch)
        reply = await call(hub, "bob", "hub.house.set", {
            "devices": [LAMP,
                        {"id": "front.door", "name": "Front door", "kind": "lock", "state": "locked"},
                        {"id": "t1", "name": "Hall", "room": "Hall", "kind": "thermostat", "state": "idle",
                         "value": 68, "level": 68.0},
                        {"id": "b1", "name": "Blind", "kind": "blind", "state": "open", "can": ["open", "close", "level"]},
                        {"id": "s1", "name": "Hall sensor", "kind": "SENSOR", "state": "on", "can": None},
                        {"id": "v1", "name": "Vac", "kind": "vacuum", "state": "idle", "can": []}],
            "scenes": [{"id": "dinner", "name": "Dinner"}]})
        assert reply == {"ok": True, "payload": {"devices": 6, "scenes": 1}}
        await settle()
        by_id = {d["id"]: d for d in house(native)["devices"]}
        assert by_id["kitchen-1"] == {
            "agent": "bob", "id": "kitchen-1", "name": "Kitchen lights", "room": "Kitchen", "kind": "light",
            "state": "on", "value": "", "level": None, "can": ["toggle"], "updated_ms": STAMP, "pending": None,
            "failed": False}
        assert by_id["front.door"]["can"] == ["lock", "unlock"] and by_id["front.door"]["room"] == ""
        assert by_id["t1"]["can"] == ["up", "down"] and by_id["t1"]["value"] == "68" and by_id["t1"]["level"] == 68
        assert by_id["b1"]["can"] == ["open", "close", "level"]
        assert by_id["s1"]["can"] == [] and by_id["s1"]["kind"] == "sensor"
        assert by_id["v1"]["can"] == []
        assert house(native)["scenes"] == [{"agent": "bob", "id": "dinner", "name": "Dinner", "pending": None,
                                            "failed": False}]
        assert house(native)["agents"] == ["bob"]

        # Each call replaces everything that agent listed, and only that agent's.
        await listing(hub, "pepper", [{"id": "p1", "name": "Porch", "kind": "light", "state": "off"}])
        await listing(hub, "bob", [{"id": "k2", "name": "Fan", "kind": "fan", "state": "off"}])
        assert [(d["agent"], d["id"]) for d in house(native)["devices"]] == [("bob", "k2"), ("pepper", "p1")]
        assert house(native)["scenes"] == []

    run(scenario())


@pytest.mark.parametrize("params, words", [
    ({}, "devices, scenes or both"),
    ({"devices": "nope"}, "devices must be a list"),
    ({"devices": {"id": "x"}}, "devices must be a list"),
    ({"devices": [LAMP], "scenes": "nope"}, "scenes must be a list"),
    ({"devices": ["x"]}, "device 1 must be an object"),
    ({"devices": [{**LAMP, "id": ""}]}, "id must be"),
    ({"devices": [{**LAMP, "id": "has space"}]}, "id must be"),
    ({"devices": [{**LAMP, "id": "x" * 65}]}, "id must be"),
    ({"devices": [{**LAMP, "id": 5}]}, "id must be"),
    ({"devices": [{k: v for k, v in LAMP.items() if k != "id"}]}, "id must be"),
    ({"devices": [{**LAMP, "name": ""}]}, "name is required"),
    ({"devices": [{**LAMP, "name": "x" * 41}]}, "name is 41 characters; at most 40"),
    ({"devices": [{**LAMP, "room": "x" * 31}]}, "room is 31 characters; at most 30"),
    ({"devices": [{**LAMP, "value": "x" * 21}]}, "value is 21 characters; at most 20"),
    ({"devices": [{**LAMP, "kind": "toaster"}]}, "kind must be one of"),
    ({"devices": [{**LAMP, "state": "broken"}]}, "state must be one of"),
    ({"devices": [{**LAMP, "level": 101}]}, "level must be a whole number from 0 to 100"),
    ({"devices": [{**LAMP, "level": -1}]}, "level must be a whole number from 0 to 100"),
    ({"devices": [{**LAMP, "level": 1.5}]}, "level must be a whole number from 0 to 100"),
    ({"devices": [{**LAMP, "level": True}]}, "level must be a whole number from 0 to 100"),
    ({"devices": [{**LAMP, "level": "40"}]}, "level must be a whole number from 0 to 100"),
    ({"devices": [{**LAMP, "can": ["explode"]}]}, "can must be one of"),
    ({"devices": [{**LAMP, "can": "toggle"}]}, "can must be a list"),
    ({"devices": [LAMP, LAMP]}, "used twice"),
    ({"devices": [LAMP] * 0 + [{**LAMP, "id": f"d{n}"} for n in range(41)]}, "at most 40 devices"),
    ({"devices": [], "scenes": [{"id": f"s{n}", "name": "x"} for n in range(9)]}, "at most 8 scenes"),
    ({"devices": [], "scenes": [{"id": "a", "name": "x"}, {"id": "a", "name": "y"}]}, "used twice"),
    ({"devices": [], "scenes": [{"id": "a"}]}, "name is required"),
    ({"devices": [], "scenes": [{"id": "a b", "name": "x"}]}, "id must be"),
    ({"devices": [], "scenes": [{"id": "a", "name": "x" * 41}]}, "name is 41 characters"),
])
def test_house_set_refuses_anything_malformed_and_applies_nothing(tmp_path, native, monkeypatch, params, words):
    async def scenario():
        hub, clock, _ = await boot(tmp_path, native, monkeypatch)
        await listing(hub, "bob", [LAMP], [{"id": "dinner", "name": "Dinner"}])
        before = house(native)
        reply = await call(hub, "bob", "hub.house.set", params)
        assert reply["ok"] is False and words in reply["error"], reply
        await settle()
        assert house(native) == before                       # the earlier listing is untouched
    run(scenario())


def test_house_set_accepts_json_text_lists_and_the_limits_exactly(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, _ = await boot(tmp_path, native, monkeypatch)
        full = [{"id": f"d{n}", "name": "n" * 40, "room": "r" * 30, "kind": "other", "state": "unknown",
                 "value": "v" * 20, "level": 100 if n % 2 else 0} for n in range(40)]
        assert (await listing(hub, "bob", full, [{"id": f"s{n}", "name": "x"} for n in range(8)])) == {
            "devices": 40, "scenes": 8}
        reply = await call(hub, "pepper", "hub.house.set", {
            "devices": json.dumps([{"id": "p", "name": "Porch", "kind": "light", "state": "on"}]),
            "scenes": json.dumps([{"id": "night", "name": "Night"}])})
        assert reply["ok"], reply
        for ident in ("a.b:c_d-e", "A" * 64):
            assert (await call(hub, "pepper", "hub.house.set", {"devices": [{**LAMP, "id": ident}]}))["ok"]
    run(scenario())


def test_house_update_changes_one_device_and_validates(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, _ = await boot(tmp_path, native, monkeypatch)
        await listing(hub, "bob", [LAMP, {"id": "fan", "name": "Fan", "kind": "fan", "state": "off"}],
                      [{"id": "dinner", "name": "Dinner"}])
        monkeypatch.setattr(core_module, "now_ms", lambda: STAMP + 5000)
        reply = await call(hub, "bob", "hub.house.update", {"id": "kitchen-1", "state": "off", "value": "Off",
                                                            "level": 0})
        assert reply == {"ok": True, "payload": {"updated": "kitchen-1"}}
        await settle()
        lamp = device_of(native, "kitchen-1")
        assert (lamp["state"], lamp["value"], lamp["level"], lamp["updated_ms"]) == ("off", "Off", 0, STAMP + 5000)
        assert device_of(native, "fan")["updated_ms"] == STAMP                  # the other one is not touched
        assert (await call(hub, "bob", "hub.house.update", {"id": "kitchen-1", "value": ""}))["ok"]
        await settle()
        assert device_of(native, "kitchen-1")["value"] == "" and device_of(native, "kitchen-1")["state"] == "off"
        # null for what is not changing, as some models send it
        assert (await call(hub, "bob", "hub.house.update", {"id": "fan", "state": "on", "level": None,
                                                           "value": None}))["ok"]
        # a scene's id is accepted: it answers the scene
        assert (await call(hub, "bob", "hub.house.update", {"id": "dinner"}))["ok"]

        before = copy.deepcopy(house(native))
        for params, words in [({}, "id must be"), ({"id": "nope", "state": "on"}, "no device or scene with that id"),
                              ({"id": "fan"}, "at least one of state, value or level"),
                              ({"id": "fan", "state": "on fire"}, "state must be one of"),
                              ({"id": "fan", "level": 101}, "level must be"),
                              ({"id": "fan", "level": True}, "level must be"),
                              ({"id": "fan", "state": "on", "value": "x" * 21}, "at most 20"),
                              ({"id": "fan", "state": 5}, "state must be one of")]:
            reply = await call(hub, "bob", "hub.house.update", params)
            assert reply["ok"] is False and words in reply["error"], (params, reply)
        await settle()
        assert house(native)["devices"] == before["devices"]

    run(scenario())


def test_house_clear_removes_everything_that_agent_listed_only(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, _ = await boot(tmp_path, native, monkeypatch)
        await listing(hub, "bob", [LAMP], [{"id": "dinner", "name": "Dinner"}])
        await listing(hub, "pepper", [{"id": "p", "name": "Porch", "kind": "light", "state": "on"}])
        assert (await call(hub, "bob", "hub.house.clear"))["payload"] == {"removed": 2}
        await settle()
        assert [d["agent"] for d in house(native)["devices"]] == ["pepper"]
        assert house(native)["scenes"] == [] and house(native)["agents"] == ["pepper"]
        assert not (tmp_path / "agents" / "bob" / control.HOUSE_FILE).exists()
        assert (tmp_path / "agents" / "pepper" / control.HOUSE_FILE).exists()
        assert (await call(hub, "pepper", "hub.house.clear"))["payload"] == {"removed": 1}
        await settle()
        assert house(native) == {"devices": [], "scenes": [], "agents": [], "setup": ["bob", "pepper"]}
    run(scenario())


# -- The merged snapshot ---------------------------------------------------------------------------

def test_the_snapshot_orders_by_room_then_name_and_shows_a_shared_device_once(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, _ = await boot(tmp_path, native, monkeypatch)
        now = [STAMP]
        monkeypatch.setattr(core_module, "now_ms", lambda: now[0])
        await listing(hub, "bob", [
            {"id": "b-lamp", "name": "Lamp", "room": "Living room", "kind": "light", "state": "on"},
            {"id": "b-tv", "name": "tv", "room": "Living Room", "kind": "tv", "state": "off"},
            {"id": "b-bed", "name": "Bed light", "room": "bedroom", "kind": "light", "state": "off"},
            {"id": "b-hall", "name": "Hall", "kind": "light", "state": "off"}],
            [{"id": "dinner", "name": "Dinner"}])
        now[0] += 1000
        await listing(hub, "pepper", [
            {"id": "p-tv", "name": "TV", "room": "living room", "kind": "tv", "state": "on"},   # same as Bob's tv
            {"id": "p-bed", "name": "Alarm", "room": "Bedroom", "kind": "other", "state": "idle"}],
            [{"id": "movie", "name": "Movie"}])
        state = house(native)
        # Pepper updated the television last, so it is shown once, from Pepper. No room comes last.
        assert [(d["agent"], d["id"]) for d in state["devices"]] == [
            ("pepper", "p-bed"), ("bob", "b-bed"), ("bob", "b-lamp"), ("pepper", "p-tv"), ("bob", "b-hall")]
        assert state["agents"] == ["bob", "pepper"]
        assert [(s["agent"], s["id"]) for s in state["scenes"]] == [("bob", "dinner"), ("pepper", "movie")]

        # Bob reports on it later: now Bob's copy wins.
        now[0] += 1000
        assert (await call(hub, "bob", "hub.house.update", {"id": "b-tv", "state": "on"}))["ok"]
        await settle()
        assert [(d["agent"], d["id"]) for d in house(native)["devices"] if d["kind"] == "tv"] == [("bob", "b-tv")]

        # A tie goes to the agent first in the settings order.
        await listing(hub, "pepper", [{"id": "p-tv", "name": "TV", "room": "Living room", "kind": "tv",
                                       "state": "off"}])
        await listing(hub, "bob", [{"id": "b-tv", "name": "TV", "room": "Living room", "kind": "tv",
                                    "state": "on"}])
        assert [(d["agent"]) for d in house(native)["devices"]] == ["bob"]
        # Two devices of one agent with the same name and room are both shown.
        await listing(hub, "bob", [{"id": "a", "name": "Lamp", "room": "Den", "kind": "light", "state": "on"},
                                   {"id": "b", "name": "Lamp", "room": "Den", "kind": "light", "state": "off"}])
        assert sorted(d["id"] for d in house(native)["devices"] if d["agent"] == "bob") == ["a", "b"]

    run(scenario())


# -- Taps ------------------------------------------------------------------------------------------

def test_a_tap_goes_to_the_agent_at_once_and_marks_the_device_pending(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        await listing(hub, "bob", [LAMP])
        ui(hub, cmd="house", agent="bob", id="kitchen-1", action="toggle")
        await settle(lambda: sessions["bob"].sent)
        # Immediately: no clock passed, the 4-second note batching was not involved.
        (text, thread), = sessions["bob"].sent
        assert text == OWN_NOTE
        assert thread == hub.agents["bob"].chat_id                     # the chat people talk in
        assert hub.agents["bob"].notes == {} and sessions["pepper"].sent == []
        lamp = device_of(native, "kitchen-1")
        assert lamp["pending"] == {"action": "toggle", "level": None, "since_ms": STAMP} and lamp["failed"] is False
        assert lamp["state"] == "on"                                    # state is as it was until the agent says

        # A second tap on a pending device is ignored.
        ui(hub, cmd="house", agent="bob", id="kitchen-1", action="toggle")
        await settle()
        assert len(sessions["bob"].sent) == 1

        # The agent answers: pending is gone and the new state shows.
        assert (await call(hub, "bob", "hub.house.update", {"id": "kitchen-1", "state": "off"}))["ok"]
        await settle()
        lamp = device_of(native, "kitchen-1")
        assert lamp["pending"] is None and lamp["state"] == "off"
        ui(hub, cmd="house", agent="bob", id="kitchen-1", action="toggle")
        await settle(lambda: len(sessions["bob"].sent) == 2)
        assert sessions["bob"].sent[1][0].endswith("turn it on. Do it now, then call hub.house.update with the new state.")

    run(scenario())


def test_every_action_has_its_own_words_and_a_level_carries_its_number(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        every = ["toggle", "on", "off", "level", "up", "down", "open", "close", "lock", "unlock", "start", "stop"]
        await listing(hub, "bob", [{"id": "x", "name": "Thing", "kind": "other", "state": "idle", "can": every}])
        seen = []
        for action in every:
            ui(hub, cmd="house", agent="bob", id="x", action=action, level=40)
            await settle(lambda: len(sessions["bob"].sent) == len(seen) + 1)
            seen.append(sessions["bob"].sent[-1][0])
            assert device_of(native, "x")["pending"]["level"] == (40 if action == "level" else None)
            await call(hub, "bob", "hub.house.update", {"id": "x", "state": "idle"})
            await settle()
        phrases = [re.search(r"on the hub: (.*)\. Do it now", text).group(1) for text in seen]
        assert phrases == ["toggle it", "turn it on", "turn it off", "set it to 40%", "turn it up", "turn it down",
                           "open it", "close it", "lock it", "unlock it", "start it", "stop it"]
        assert all(text.startswith('House: someone tapped "Thing" (id x) on the hub: ') for text in seen)
        # level 0 and 100 are in range
        for number in (0, 100):
            ui(hub, cmd="house", agent="bob", id="x", action="level", level=number)
            await settle(lambda: len(sessions["bob"].sent) == 13 + (number == 100))
            assert "set it to %d%%." % number in sessions["bob"].sent[-1][0]
            await call(hub, "bob", "hub.house.update", {"id": "x", "level": number})
            await settle()
    run(scenario())


def test_taps_that_do_not_make_sense_are_ignored(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        await listing(hub, "bob", [
            LAMP, {"id": "dim", "name": "Dimmer", "kind": "light", "state": "on", "can": ["toggle", "level"]},
            {"id": "gone", "name": "Gone", "kind": "light", "state": "unavailable"},
            {"id": "sensor", "name": "Sensor", "kind": "sensor", "state": "on"}],
            [{"id": "dinner", "name": "Dinner"}])
        for message in [
            {"agent": "bob", "id": "kitchen-1", "action": "on"},            # not in can
            {"agent": "bob", "id": "kitchen-1", "action": "explode"},
            {"agent": "bob", "id": "kitchen-1"},
            {"agent": "bob", "id": "kitchen-1", "action": "level", "level": 50},     # level not in can
            {"agent": "bob", "id": "dim", "action": "level"},                # no level
            {"agent": "bob", "id": "dim", "action": "level", "level": 101},
            {"agent": "bob", "id": "dim", "action": "level", "level": -1},
            {"agent": "bob", "id": "dim", "action": "level", "level": "50"},
            {"agent": "bob", "id": "dim", "action": "level", "level": True},
            {"agent": "bob", "id": "dim", "action": "level", "level": 12.5},
            {"agent": "bob", "id": "gone", "action": "toggle"},              # unavailable takes no taps
            {"agent": "bob", "id": "sensor", "action": "toggle"},
            {"agent": "bob", "id": "missing", "action": "toggle"},
            {"agent": "bob", "id": ["kitchen-1"], "action": "toggle"},
            {"agent": "pepper", "id": "kitchen-1", "action": "toggle"},      # that is Bob's
            {"agent": "nobody", "id": "kitchen-1", "action": "toggle"},
            {"agent": ["bob"], "id": "kitchen-1", "action": "toggle"},
            {"id": "kitchen-1", "action": "toggle"},
            {"agent": "bob", "scene": "nope"},
            {"agent": "bob", "scene": ["dinner"]},
            {"agent": "pepper", "scene": "dinner"},
        ]:
            ui(hub, cmd="house", **message)
        await settle()
        assert sessions["bob"].sent == [] and sessions["pepper"].sent == [] and native.toasts() == []
        assert all(d["pending"] is None for d in house(native)["devices"])
        assert all(s["pending"] is None for s in house(native)["scenes"])
        ui(hub, cmd="house", agent="bob", id="dim", action="level", level=100.0)     # a whole float is fine
        await settle(lambda: sessions["bob"].sent)
        assert "set it to 100%" in sessions["bob"].sent[0][0]

    run(scenario())


def test_a_tap_is_refused_when_the_agent_is_not_connected_or_a_conversation_is_running(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        await listing(hub, "bob", [LAMP], [{"id": "dinner", "name": "Dinner"}])
        hub.agents["bob"].link = None
        ui(hub, cmd="house", agent="bob", id="kitchen-1", action="toggle")
        ui(hub, cmd="house", agent="bob", scene="dinner")
        await settle()
        assert native.toasts() == ["Bob is not connected"] * 2
        connect(hub, "bob", sessions["bob"])
        hub.call = {"agent": "bob"}
        ui(hub, cmd="house", agent="bob", id="kitchen-1", action="toggle")
        ui(hub, cmd="house", agent="bob", scene="dinner")
        await settle()
        hub.call = None
        assert native.toasts()[2:] == ["Wait until the conversation is over"] * 2
        assert sessions["bob"].sent == []
        assert device_of(native, "kitchen-1")["pending"] is None and house(native)["scenes"][0]["pending"] is None
        # and once it is possible, it works
        ui(hub, cmd="house", agent="bob", id="kitchen-1", action="toggle")
        await settle(lambda: sessions["bob"].sent)
    run(scenario())


def test_a_tap_unanswered_by_muse_unmarks_the_device(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        sessions["bob"].accept = False
        await listing(hub, "bob", [LAMP])
        ui(hub, cmd="house", agent="bob", id="kitchen-1", action="toggle")
        await settle(lambda: native.toasts())
        assert native.toasts() == ['Bob did not get that. Try "Kitchen lights" again in a moment.']
        assert device_of(native, "kitchen-1")["pending"] is None
    run(scenario())


def test_a_tap_without_an_answer_fails_after_45_seconds_and_clears_20_seconds_later(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        await listing(hub, "bob", [LAMP], [{"id": "dinner", "name": "Dinner"}])
        ui(hub, cmd="house", agent="bob", id="kitchen-1", action="toggle")
        ui(hub, cmd="house", agent="bob", scene="dinner")
        await settle(lambda: len(sessions["bob"].sent) == 2)
        clock.now += 44.9
        hub.tick()
        await settle()
        assert device_of(native, "kitchen-1")["pending"] is not None
        clock.now += 0.1
        hub.tick()
        await settle()
        lamp, scene = device_of(native, "kitchen-1"), house(native)["scenes"][0]
        assert lamp["pending"] is None and lamp["failed"] is True and lamp["state"] == "on"
        assert scene["pending"] is None and scene["failed"] is True
        clock.now += 19.9
        hub.tick()
        await settle()
        assert device_of(native, "kitchen-1")["failed"] is True
        clock.now += 0.1
        hub.tick()
        await settle()
        assert device_of(native, "kitchen-1")["failed"] is False and house(native)["scenes"][0]["failed"] is False
        # A failed device can be tapped again.
        ui(hub, cmd="house", agent="bob", id="kitchen-1", action="toggle")
        await settle(lambda: len(sessions["bob"].sent) == 3)
        assert device_of(native, "kitchen-1")["pending"] is not None
        # A late update after the failure is still taken, and clears the mark.
        assert (await call(hub, "bob", "hub.house.update", {"id": "kitchen-1", "state": "off"}))["ok"]
        await settle()
        assert device_of(native, "kitchen-1")["state"] == "off" and device_of(native, "kitchen-1")["pending"] is None

    run(scenario())


def test_a_late_update_during_the_failed_window_removes_the_no_answer_mark(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        await listing(hub, "bob", [LAMP])
        ui(hub, cmd="house", agent="bob", id="kitchen-1", action="toggle")
        await settle(lambda: sessions["bob"].sent)
        clock.now += 46
        hub.tick()
        await settle()
        assert device_of(native, "kitchen-1")["failed"] is True
        await call(hub, "bob", "hub.house.update", {"id": "kitchen-1", "state": "off"})
        await settle()
        assert device_of(native, "kitchen-1")["failed"] is False
    run(scenario())


def test_a_scene_runs_like_a_tap_and_any_update_or_listing_answers_it(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        await listing(hub, "bob", [LAMP], [{"id": "dinner", "name": "Dinner"}, {"id": "movie", "name": "Movie"}])
        ui(hub, cmd="house", agent="bob", scene="dinner")
        await settle(lambda: sessions["bob"].sent)
        (text, thread), = sessions["bob"].sent
        assert text == ('House: someone tapped a scene on the hub: run the scene "Dinner" (id dinner). Do it now, '
                        "then call hub.house.update for a device it changed, or with the scene's id if none.")
        assert thread == hub.agents["bob"].chat_id
        scene = house(native)["scenes"][0]
        assert scene["pending"] == {"since_ms": STAMP} and scene["failed"] is False
        assert house(native)["scenes"][1]["pending"] is None
        ui(hub, cmd="house", agent="bob", scene="dinner")                 # ignored while pending
        await settle()
        assert len(sessions["bob"].sent) == 1

        # Any update from that agent answers it, even for a device that is not pending.
        assert (await call(hub, "bob", "hub.house.update", {"id": "kitchen-1", "state": "off"}))["ok"]
        await settle()
        assert house(native)["scenes"][0]["pending"] is None

        # A new listing answers it too.
        ui(hub, cmd="house", agent="bob", scene="movie")
        await settle(lambda: len(sessions["bob"].sent) == 2)
        assert house(native)["scenes"][1]["pending"] is not None
        await listing(hub, "bob", [LAMP], [{"id": "dinner", "name": "Dinner"}, {"id": "movie", "name": "Movie"}])
        assert all(s["pending"] is None and s["failed"] is False for s in house(native)["scenes"])
        # Another agent's update does not.
        ui(hub, cmd="house", agent="bob", scene="movie")
        await settle(lambda: len(sessions["bob"].sent) == 3)
        await listing(hub, "pepper", [{"id": "p", "name": "Porch", "kind": "light", "state": "on"}])
        await call(hub, "pepper", "hub.house.update", {"id": "p", "state": "off"})
        await settle()
        assert house(native)["scenes"][1]["pending"] is not None
        # The scene's id works as an answer.
        assert (await call(hub, "bob", "hub.house.update", {"id": "movie"}))["ok"]
        await settle()
        assert house(native)["scenes"][1]["pending"] is None

    run(scenario())


def test_a_device_keeps_its_pending_mark_through_a_new_listing_until_it_is_updated(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        await listing(hub, "bob", [LAMP, {"id": "fan", "name": "Fan", "kind": "fan", "state": "off"}])
        ui(hub, cmd="house", agent="bob", id="kitchen-1", action="toggle")
        ui(hub, cmd="house", agent="bob", id="fan", action="toggle")
        await settle(lambda: len(sessions["bob"].sent) == 2)
        await listing(hub, "bob", [LAMP])                                 # the fan is no longer listed
        assert device_of(native, "kitchen-1")["pending"] is not None
        assert "fan" not in hub.agents["bob"].house_pending and ("device", "fan") not in hub.agents["bob"].house_pending
    run(scenario())


# -- House page opened -------------------------------------------------------------------------------

def test_opening_the_house_page_asks_for_a_fresh_listing_at_most_every_ten_minutes_and_never_at_night(
        tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        now = [STAMP]
        monkeypatch.setattr(core_module, "now_ms", lambda: now[0])
        await listing(hub, "bob", [LAMP])
        await listing(hub, "pepper", [{"id": "p", "name": "Porch", "kind": "light", "state": "on"}])

        ui(hub, cmd="house_seen")                                          # nothing is old yet
        await settle()
        assert sessions["bob"].sent == [] and sessions["pepper"].sent == []

        now[0] += 10 * 60_000                                              # exactly ten minutes is not older
        ui(hub, cmd="house_seen")
        await settle()
        assert sessions["bob"].sent == []
        now[0] += 1000
        await call(hub, "pepper", "hub.house.update", {"id": "p", "state": "off"})    # Pepper is fresh
        monkeypatch.setattr(hub, "_is_night", lambda: True)
        ui(hub, cmd="house_seen")
        await settle()
        assert sessions["bob"].sent == []                                  # not at night, and nothing was spent
        monkeypatch.setattr(hub, "_is_night", lambda: False)
        hub.call = {"agent": "bob"}
        ui(hub, cmd="house_seen")
        await settle()
        hub.call = None
        assert sessions["bob"].sent == []                                  # not during a conversation
        ui(hub, cmd="house_seen")
        ui(hub, cmd="house_seen")
        await settle(lambda: sessions["bob"].sent)
        await settle()
        (text, thread), = sessions["bob"].sent
        assert thread == hub.agents["bob"].sync_chat_id                    # housekeeping chat
        assert "hub.house.set" in text and "over ten minutes old" in text
        assert sessions["pepper"].sent == []

        clock.now += 599
        ui(hub, cmd="house_seen")
        await settle()
        assert len(sessions["bob"].sent) == 1
        clock.now += 2
        ui(hub, cmd="house_seen")
        await settle(lambda: len(sessions["bob"].sent) == 2)

        # An agent that is not connected is not asked (and the allowance is kept for later).
        hub.agents["bob"].link = None
        clock.now += 700
        ui(hub, cmd="house_seen")
        await settle()
        assert len(sessions["bob"].sent) == 2
        connect(hub, "bob", sessions["bob"])
        ui(hub, cmd="house_seen")
        await settle(lambda: len(sessions["bob"].sent) == 3)

    run(scenario())


# -- Persistence and permissions -----------------------------------------------------------------------

def test_the_house_survives_a_restart_without_pending_or_failed_marks(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        await listing(hub, "bob", [LAMP, {"id": "fan", "name": "Fan", "kind": "fan", "state": "off", "level": 30,
                                          "value": "Low", "can": ["toggle", "level"]}],
                      [{"id": "dinner", "name": "Dinner"}])
        await listing(hub, "pepper", [{"id": "p", "name": "Porch", "room": "Outside", "kind": "light", "state": "on"}])
        ui(hub, cmd="house", agent="bob", id="kitchen-1", action="toggle")
        ui(hub, cmd="house", agent="bob", id="fan", action="toggle")
        await settle(lambda: len(sessions["bob"].sent) == 2)
        clock.now += 50
        hub.tick()                                                         # both are failed now
        ui(hub, cmd="house", agent="bob", scene="dinner")
        await settle(lambda: len(sessions["bob"].sent) == 3)
        saved = json.loads((tmp_path / "agents" / "bob" / control.HOUSE_FILE).read_text())
        assert all("pending" not in d and "failed" not in d for d in saved["devices"])
        before = house(native)
        await hub.shutdown()

        from conftest import FakeNative
        native2 = FakeNative()
        hub2, _, _ = await boot(tmp_path, native2, monkeypatch)
        await settle()
        after = house(native2)
        assert after["agents"] == ["bob", "pepper"]
        assert after["scenes"] == [{"agent": "bob", "id": "dinner", "name": "Dinner", "pending": None,
                                    "failed": False}]
        for old, new in zip(before["devices"], after["devices"]):
            assert new == {**old, "pending": None, "failed": False}
        assert len(after["devices"]) == 3
        assert next(d for d in after["devices"] if d["id"] == "fan")["level"] == 30

        # A damaged file loses only the bad entries.
        (tmp_path / "agents" / "pepper" / control.HOUSE_FILE).write_text(json.dumps({
            "devices": [{"id": "ok", "name": "Ok", "kind": "light", "state": "on", "can": ["toggle"],
                         "updated_ms": 5}, {"id": "bad id", "name": "Bad", "kind": "light", "state": "on"}, 7],
            "scenes": "nope"}))
        await hub2.shutdown()
        native3 = FakeNative()
        hub3, _, _ = await boot(tmp_path, native3, monkeypatch)
        await settle()
        assert [d["id"] for d in house(native3)["devices"] if d["agent"] == "pepper"] == ["ok"]
    run(scenario())


def test_turning_the_house_permission_off_hides_and_clears_the_agents_entries(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        await listing(hub, "bob", [LAMP], [{"id": "dinner", "name": "Dinner"}])
        await listing(hub, "pepper", [{"id": "p", "name": "Porch", "kind": "light", "state": "on"}])
        ui(hub, cmd="house", agent="bob", id="kitchen-1", action="toggle")
        await settle(lambda: sessions["bob"].sent)
        raw = copy.deepcopy(hub.settings)
        raw["agents"][0]["permissions"]["house"] = False
        hub._save_settings(raw)
        await settle()
        assert [d["agent"] for d in house(native)["devices"]] == ["pepper"]
        assert house(native)["scenes"] == [] and house(native)["agents"] == ["pepper"]
        assert not (tmp_path / "agents" / "bob" / control.HOUSE_FILE).exists()
        assert hub.agents["bob"].house_pending == {}
        for command, params in [("hub.house.set", {"devices": [LAMP]}),
                                ("hub.house.update", {"id": "kitchen-1", "state": "on"})]:
            reply = await call(hub, "bob", command, params)
            assert reply["ok"] is False and "Control the house" in reply["error"], reply
        ui(hub, cmd="house", agent="bob", id="kitchen-1", action="toggle")
        await settle()
        assert len(sessions["bob"].sent) == 1
        assert (await call(hub, "bob", "hub.house.clear"))["ok"]                   # clearing is always allowed
        # Back on, and it starts from nothing.
        raw["agents"][0]["permissions"]["house"] = True
        hub._save_settings(raw)
        assert (await call(hub, "bob", "hub.house.set", {"devices": [LAMP]}))["ok"]
        # hub.status tells the agent what it may do
        status = (await call(hub, "bob", "hub.status"))["payload"]
        assert status["you_may"]["house"] is True and status["you_may"]["camera"] is False
    run(scenario())


def test_a_hidden_house_stays_hidden_even_if_the_file_outlives_the_permission(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        await listing(hub, "bob", [LAMP])
        allow(hub, "bob", house=False)                    # changed without going through a settings save
        await settle()
        hub._changed()
        await settle()
        assert house(native) == {"devices": [], "scenes": [], "agents": [], "setup": ["pepper"]}
    run(scenario())


def test_unpairing_an_agent_removes_its_house(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        await listing(hub, "bob", [LAMP], [{"id": "dinner", "name": "Dinner"}])
        await listing(hub, "pepper", [{"id": "p", "name": "Porch", "kind": "light", "state": "on"}])
        hub._unpair("bob")
        await settle()
        assert [d["agent"] for d in house(native)["devices"]] == ["pepper"]
        assert house(native)["scenes"] == [] and house(native)["agents"] == ["pepper"]
        assert not (tmp_path / "agents" / "bob" / control.HOUSE_FILE).exists()
    run(scenario())


# -- The camera ---------------------------------------------------------------------------------------

JPEG = b"\xff\xd8" + b"0" * 100 + b"\xff\xd9"


def test_the_camera_is_off_until_a_person_turns_it_on(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        reply = await call(hub, "bob", "hub.camera.look", {})
        assert reply["ok"] is False and "Use the camera" in reply["error"] and "Only someone at the hub" in reply["error"]
        assert native.named("cameraShot") == [] and sessions["bob"].images == []
        await settle()
        assert native.state()["camera"] is None and events(native, "navigate") == []
        assert [i for i in native.state()["feed"] if i["kind"] == "camera"] == []
        allow(hub, "bob", camera=True)
        assert (await call(hub, "bob", "hub.camera.look", {}))["ok"]
        # Per agent: Pepper is still off.
        reply = await call(hub, "pepper", "hub.camera.look", {})
        assert reply["ok"] is False and "Use the camera" in reply["error"]
    run(scenario())


def test_a_look_posts_one_photo_to_the_agents_chat_and_shows_itself_on_screen(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        allow(hub, "bob", camera=True)
        threads, native.camera_delay = [], 0.3
        shot = native.cameraShot

        def watched(facing):
            threads.append(threading.get_ident())
            return shot(facing)
        native.cameraShot = watched

        task = asyncio.create_task(call(hub, "bob", "hub.camera.look", {"why": "  Checking   the oven "}))
        await settle(lambda: hub.camera is not None)
        await settle()
        assert native.state()["camera"] == {"agent": "bob", "why": "Checking the oven", "since_ms": STAMP}
        reply = await task
        assert reply == {"ok": True, "payload": {"sent": True}}
        assert threads and threads[0] != threading.get_ident()                # off the event loop's thread
        assert native.named("cameraShot") == [("front",)]

        (image,) = sessions["bob"].images
        assert image["bytes"] == JPEG and image["mime"] == "image/jpeg" and image["filename"] == "hub-camera.jpg"
        assert image["thread"] == hub.agents["bob"].chat_id
        assert re.fullmatch(r"Photo from the kitchen hub's front camera, taken just now at \d\d:\d\d because you "
                            r"asked\.", image["message"]), image["message"]
        assert sessions["pepper"].images == [] and sessions["bob"].sent == []

        # The feed line, kept 24 hours.
        (line,) = [i for i in native.state()["feed"] if i["kind"] == "camera"]
        assert line["agent"] == "bob" and line["title"] == "Bob looked through the camera"
        assert line["text"] == "Checking the oven" and line["expires"] - line["ts"] == 24 * 3600 * 1000

        # The pill stays for 4 seconds after the shot returned, then goes.
        hub._control_tick()
        assert hub.camera is not None
        clock.now += 3.9
        hub._control_tick()
        await settle()
        assert native.state()["camera"] is not None
        clock.now += 0.2
        hub._control_tick()
        await settle()
        assert native.state()["camera"] is None

    run(scenario())


def test_the_back_camera_the_default_why_and_the_hub_chat_before_it_exists(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        allow(hub, "pepper", camera=True)
        hub.agents["pepper"].chat_created = False                 # the dedicated chat is not there yet
        assert (await call(hub, "pepper", "hub.camera.look", {"camera": " Back "}))["ok"]
        assert native.named("cameraShot") == [("back",)]
        (image,) = sessions["pepper"].images
        assert "back camera" in image["message"] and image["thread"] == hub.agents["pepper"].sync_chat_id
        assert native.state()["camera"] == {"agent": "pepper", "why": "", "since_ms": STAMP}
        (line,) = [i for i in native.state()["feed"] if i["kind"] == "camera"]
        assert line["title"] == "Pepper looked through the camera" and line["text"] == ""
    run(scenario())


@pytest.mark.parametrize("params, words", [
    ({"camera": "side"}, "camera must be front or back"),
    ({"camera": 1}, "camera must be front or back"),
    ({"camera": ""}, "camera must be front or back"),
    ({"why": 5}, "why must be a short sentence"),
    ({"why": ["x"]}, "why must be a short sentence"),
    ({"why": "x" * 81}, "why is 81 characters; at most 80"),
])
def test_bad_camera_parameters_are_refused_before_anything_happens(tmp_path, native, monkeypatch, params, words):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        allow(hub, "bob", camera=True)
        reply = await call(hub, "bob", "hub.camera.look", params)
        assert reply["ok"] is False and words in reply["error"]
        await settle()
        assert native.named("cameraShot") == [] and hub.camera is None and sessions["bob"].images == []
        assert (await call(hub, "bob", "hub.camera.look", {"why": "x" * 80, "camera": None}))["ok"]
    run(scenario())


@pytest.mark.parametrize("problem, words", [
    ("no_camera", "no camera"),
    ("no_permission", "Someone has to allow the camera for the hub app on the tablet"),
    ("busy", "busy"),
    ("failed", "did not give a picture"),
    ("none", "did not give a picture"),
    ("something new", "did not give a picture"),
])
def test_a_shot_that_fails_is_explained_to_the_agent_and_the_pill_still_goes(
        tmp_path, native, monkeypatch, problem, words):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        allow(hub, "bob", camera=True)
        native.camera_image, native.camera_problem = b"", problem
        reply = await call(hub, "bob", "hub.camera.look", {"why": "Looking"})
        assert reply["ok"] is False and words in reply["error"], reply
        await settle()
        assert sessions["bob"].images == [] and native.state()["camera"]["why"] == "Looking"
        assert [i for i in native.state()["feed"] if i["kind"] == "camera"] == []     # nothing was seen
        clock.now += 4
        hub._control_tick()
        await settle()
        assert native.state()["camera"] is None
    run(scenario())


def test_a_camera_that_raises_or_a_photo_muse_will_not_take_is_a_refusal_not_a_crash(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        allow(hub, "bob", camera=True)

        def broken(facing):
            raise RuntimeError("camera service died")
        native.cameraShot = broken
        native.camera_problem = "failed"
        reply = await call(hub, "bob", "hub.camera.look", {})
        assert reply["ok"] is False and "did not give a picture" in reply["error"]
        del native.cameraShot
        clock.now += 9

        sessions["bob"].accept = False
        reply = await call(hub, "bob", "hub.camera.look", {})
        assert reply["ok"] is False and "Muse did not accept the photo" in reply["error"]
        assert len(sessions["bob"].images) == 1                      # it was tried
        await settle()
        assert native.state()["camera"] is not None                  # the family still saw it happen
        clock.now += 4
        hub._control_tick()
        await settle()
        assert native.state()["camera"] is None

        # No session: nothing is taken at all.
        hub.agents["bob"].link = None
        clock.now += 9
        before = len(native.named("cameraShot"))
        reply = await call(hub, "bob", "hub.camera.look", {})
        assert reply["ok"] is False and "no connection to Muse" in reply["error"]
        assert len(native.named("cameraShot")) == before
    run(scenario())


def test_a_refused_photo_logs_the_http_status_and_the_photo_size(tmp_path, native, monkeypatch, caplog):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        allow(hub, "bob", camera=True)
        sessions["bob"].accept = False                      # Muse answers 503 to the photo
        with caplog.at_level(logging.WARNING, logger="hubcore.control"):
            reply = await call(hub, "bob", "hub.camera.look", {})
        assert reply["ok"] is False and "Muse did not accept the photo" in reply["error"]
        assert len(sessions["bob"].images) == 1
        lines = [record.getMessage() for record in caplog.records]
        assert any("status 503" in line and f"{len(JPEG)} bytes" in line for line in lines), lines
    run(scenario())


def test_looks_are_limited_to_one_every_eight_seconds_and_thirty_an_hour_per_agent(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        allow(hub, "bob", camera=True)
        allow(hub, "pepper", camera=True)
        assert (await call(hub, "bob", "hub.camera.look", {}))["ok"]
        clock.now += 7.9
        reply = await call(hub, "bob", "hub.camera.look", {})
        assert reply["ok"] is False and "8 seconds" in reply["error"]
        assert (await call(hub, "pepper", "hub.camera.look", {}))["ok"]          # the limit is per agent
        clock.now += 0.1
        assert (await call(hub, "bob", "hub.camera.look", {}))["ok"]
        assert len(native.named("cameraShot")) == 3                              # the refusal took no photo

        for _ in range(28):                                                      # 30 within the hour
            clock.now += 8
            assert (await call(hub, "bob", "hub.camera.look", {}))["ok"]
        clock.now += 8
        reply = await call(hub, "bob", "hub.camera.look", {})
        assert reply["ok"] is False and "30 photos in the last hour" in reply["error"]
        assert len(sessions["bob"].images) == 30 and len(native.named("cameraShot")) == 31      # 30 by Bob, 1 by Pepper
        clock.now = 1000 + 3600 + 1                                              # the first look has aged out of the hour
        assert (await call(hub, "bob", "hub.camera.look", {}))["ok"]
    run(scenario())


def test_two_looks_at_once_do_not_share_the_camera_or_the_pill(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        allow(hub, "bob", camera=True)
        allow(hub, "pepper", camera=True)
        native.camera_delay = 0.3
        first = asyncio.create_task(call(hub, "bob", "hub.camera.look", {"why": "One"}))
        await settle(lambda: hub.camera is not None)
        second = await call(hub, "pepper", "hub.camera.look", {"why": "Two"})
        assert second["ok"] is False and "in use" in second["error"]
        assert (await first)["ok"] and hub.camera["agent"] == "bob"
        assert len(native.named("cameraShot")) == 1
        clock.now += 8
        assert (await call(hub, "pepper", "hub.camera.look", {"why": "Two"}))["ok"]
        assert hub.camera["agent"] == "pepper"
    run(scenario())


def test_a_command_that_waits_too_long_gives_up_but_the_photo_still_goes_and_the_pill_goes(
        tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        allow(hub, "bob", camera=True)
        monkeypatch.setattr(control, "CAMERA_WAIT_S", 0.1)
        native.camera_delay = 0.4
        reply = await call(hub, "bob", "hub.camera.look", {})
        assert reply["ok"] is False and "taking too long" in reply["error"]
        await settle(lambda: sessions["bob"].images, timeout=3)
        assert len(sessions["bob"].images) == 1
        await settle()
        clock.now += 4
        hub._control_tick()
        await settle()
        assert native.state()["camera"] is None
    run(scenario())


def test_the_camera_command_is_registered_with_the_long_timeout():
    from hubcore.commands import SPECS
    assert SPECS["hub.camera.look"]["timeout_ms"] == 25000
    assert set(SPECS["hub.camera.look"]["optional"]) == {"camera", "why"} and not SPECS["hub.camera.look"]["required"]
    assert set(SPECS["hub.house.set"]["required"]) == {"devices"} and set(SPECS["hub.house.set"]["optional"]) == {"scenes"}
    assert set(SPECS["hub.house.update"]["required"]) == {"id"}



def test_an_empty_house_page_can_ask_an_agent_to_set_it_up(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)
        hub._changed()
        await settle()
        assert house(native)["setup"] == ["bob", "pepper"]
        ui(hub, cmd="house_setup", agent="bob")
        ui(hub, cmd="house_setup", agent="bob")            # asked twice in a minute: once is enough
        ui(hub, cmd="house_setup", agent="nobody")
        ui(hub, cmd="house_setup")
        await settle()
        asked = [text for text, _ in sessions["bob"].sent if "set up the house" in text]
        assert len(asked) == 1 and "hub.house.set" in asked[0] and "Home Link" in asked[0]
        assert any("Asked Bob" in toast for toast in native.toasts())
        assert any("just asked" in toast for toast in native.toasts())
        await listing(hub, "bob", [LAMP])
        assert house(native)["setup"] == ["pepper"]        # Bob has listed something: only Pepper is left to ask
        allow(hub, "pepper", house=False)
        hub._changed()
        await settle()
        assert house(native)["setup"] == []
        ui(hub, cmd="house_setup", agent="pepper")         # not allowed to run the house: nothing is sent
        await settle()
        assert not [text for text, _ in sessions["pepper"].sent if "set up the house" in text]
        await hub.shutdown()
    run(scenario())


def test_a_tap_muse_refuses_in_the_hub_chat_goes_to_the_main_chat_and_a_lost_ask_says_so(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)

        class Picky(PhotoSession):
            """Refuses side chats; takes the main chat unless told not to."""
            main = True

            async def send_chat(self, message, session_id=None, **kwargs):
                self.sent.append((message, session_id))
                if session_id is None and self.main:
                    return {"ok": True, "status": 200, "response": {"acknowledged": True}}
                return {"ok": False, "status": 409, "response": None}

        sessions["bob"] = Picky()
        connect(hub, "bob", sessions["bob"])
        ui(hub, cmd="house_setup", agent="bob")
        await settle(lambda: any("Asked Bob" in toast for toast in native.toasts()))
        asked = [thread for text, thread in sessions["bob"].sent if "set up the house" in text]
        assert len(asked) == 2 and asked[0] is not None and asked[1] is None       # hub chat first, then the main chat

        sessions["bob"].main = False
        clock.now += 120
        ui(hub, cmd="house_setup", agent="bob")
        await settle(lambda: any("did not take the message" in toast for toast in native.toasts()))
        ui(hub, cmd="house_setup", agent="bob")                                    # it never arrived, so no "just asked"
        await settle()
        assert not any("just asked" in toast for toast in native.toasts())
        await hub.shutdown()
    run(scenario())


def test_a_side_chat_that_keeps_answering_409_is_replaced_once(tmp_path, native, monkeypatch):
    async def scenario():
        hub, clock, sessions = await boot(tmp_path, native, monkeypatch)

        class Stuck(PhotoSession):
            """Every chat id it is first shown is refused with 409; later ids are fine."""
            def __init__(self):
                super().__init__()
                self.dead = set()
                self.learn = True

            async def send_chat(self, message, session_id=None, **kwargs):
                self.sent.append((message, session_id))
                if self.learn and session_id is not None:
                    self.dead.add(session_id)
                if session_id in self.dead:
                    return {"ok": False, "status": 409, "response": None}
                return {"ok": True, "status": 200, "response": {"acknowledged": True}}

            async def open_side_chat(self, session_id):
                from musegadget.link_client import SideChat
                return SideChat(session_id, False)

        bob = hub.agents["bob"]
        session = sessions["bob"] = Stuck()
        connect(hub, "bob", session)
        old = (bob.chat_id, bob.sync_chat_id)
        assert not await hub._send_chat(bob, session, "one")              # refused: too soon to give up on it
        assert not await hub._send_chat(bob, session, "sync", sync=True)
        assert (bob.chat_id, bob.sync_chat_id) == old
        session.learn = False
        clock.now += 61
        assert not await hub._send_chat(bob, session, "two")              # still refused a minute later: replaced
        assert not await hub._send_chat(bob, session, "sync", sync=True)
        await settle()
        assert bob.chat_id != old[0] and bob.sync_chat_id != old[1]
        assert await hub._send_chat(bob, session, "three")                # the new chats take messages
        assert await hub._send_chat(bob, session, "sync", sync=True)
        renewed = (bob.chat_id, bob.sync_chat_id)
        session.dead.update(renewed)                                      # stuck again the same day: left alone
        assert not await hub._send_chat(bob, session, "four")
        clock.now += 61
        assert not await hub._send_chat(bob, session, "five")
        assert (bob.chat_id, bob.sync_chat_id) == renewed
        await hub.shutdown()
    run(scenario())
