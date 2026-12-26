"""Write real core snapshots for the UI contract test (tests/ui/contract.test.js)."""

import asyncio
import json
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).parent))
from conftest import FakeNative  # noqa: E402  (also puts the app's Python on the path)
from test_core import sample_settings  # noqa: E402

from hubcore.core import Hub  # noqa: E402
from musegadget import config  # noqa: E402


async def first_run(work: Path) -> dict:
    """A brand new install: default names and colors, nothing paired, no location."""
    native = FakeNative()
    hub = Hub(work, work / "import", "America/Chicago", native, fetch_feeds=False)
    hub._start_link = lambda agent: None
    await hub.boot()
    await asyncio.sleep(0.05)
    state = native.state()
    await hub.shutdown()
    return state


async def main(out: Path, work: Path) -> None:
    native = FakeNative()
    # Every other state is the sample household: two assistants named Bob and Pepper.
    sample_settings(work)
    hub = Hub(work, work / "import", "America/Chicago", native, fetch_feeds=False)
    hub._start_link = lambda agent: None
    hub.settings["night"] = {"start": "00:00", "end": "00:00"}     # equal times: never the night view
    hub.settings["theme"] = "light"                                  # same picture at any hour
    await hub.boot()
    await asyncio.sleep(0.05)
    states = {"fresh": native.state(), "first_run": await first_run(work / "first_run")}

    config.save_json(config.PAIRING_FILE, {"access_token": "a", "refresh_token": "r",
                                           "access_token_saved_at": int(time.time())},
                     work / "agents" / "a2")
    hub.agent_status("a2", "online", "Connected")
    hub._add_feed("a2", "card", "Dinner plan", "Tacos at 6:30", 60)
    hub._add_feed("a1", "announce", "Bob", "Dinner is ready.", 120)
    hub._add_timer("a2", "Pasta", 5)
    hub.mic_status(True, True, "")
    # Pepper supplies her owner's calendar the way a real agent does: through the command.
    from datetime import datetime, timedelta
    from hubcore.commands import HubExecutor
    soon = datetime.now().astimezone() + timedelta(hours=1)
    reply = await asyncio.to_thread(HubExecutor(hub, "a2").run, "hub.calendar.update", {"events": [
        {"title": "Football", "start": soon.isoformat(), "end": (soon + timedelta(hours=1)).isoformat()},
        {"title": "Farmers market", "start": (soon + timedelta(days=1)).strftime("%Y-%m-%d"), "all_day": True}]})
    assert reply["ok"], reply
    await asyncio.sleep(0.05)

    # Everything an agent can put on screen, made the way agents make it.
    def do(agent, command, params):
        return asyncio.to_thread(HubExecutor(hub, agent).run, command, params)

    for agent, command, params in [
        ("a2", "hub.card.show", {"title": "Tacos tonight?", "text": "I can start the shopping list.",
                                     "buttons": ["Yes", "Not tonight"], "checklist": ["Limes", "Cilantro"]}),
        ("a2", "hub.view.show", {"title": "Weeknight tacos", "blocks": [
            {"type": "heading", "text": "Tacos for four"},
            {"type": "text", "text": "Twenty minutes, one pan."},
            {"type": "figures", "items": [{"label": "Prep", "value": "10", "detail": "minutes"},
                                          {"label": "Cook", "value": "12", "detail": "minutes"}]},
            {"type": "steps", "items": [{"text": "Warm the tortillas."},
                                        {"text": "Brown the beef with the spices.", "timer_minutes": 8}]},
            {"type": "checklist", "items": ["Ground beef", {"text": "Tortillas", "checked": True}]},
            {"type": "table", "columns": ["Who", "Heat"], "rows": [["Sam", "Hot"], ["Riley", "Mild"]]},
            {"type": "progress", "label": "Shopping", "value": 0.5, "detail": "1 of 2"},
            {"type": "countdown", "label": "Dinner", "minutes": 25},
            {"type": "buttons", "items": ["Another recipe", "Done"]}]}),
        ("a2", "hub.tile.set", {"title": "Game", "value": "7:00 pm", "detail": "Ridgeview at home",
                                    "refresh_minutes": 60}),
        ("a1", "hub.tile.set", {"title": "Trash", "value": "Tonight", "slot": 2}),
        ("a1", "hub.handoff", {"title": "Pickup plan", "text": "Pick up Riley at 4."}),
    ]:
        reply = await do(agent, command, params)
        assert reply["ok"], (command, reply)
    await asyncio.sleep(0.05)
    states["agents_content"] = native.state()
    reply = await do("a1", "hub.conversation.request", {"reason": "Dinner is in 20 minutes. Want me to preheat?"})
    assert reply["ok"], reply
    await asyncio.sleep(0.05)
    states["prompt"] = native.state()
    hub.prompt = None
    states["messages"] = [event for event in native.events if event["type"] in ("navigate", "toast")]

    # Music, as the tablet's music app reports it.
    hub.music_state(json.dumps({
        "access": True, "installed": True, "app": "Apple Music", "package": "com.apple.android.music",
        "title": "Dreams", "artist": "Fleetwood Mac", "album": "Rumours", "playing": True,
        "position_ms": 61000, "duration_ms": 257000, "at": int(time.time() * 1000), "volume": 40, "art_id": "a1b2"}))
    await asyncio.sleep(0.05)
    states["music_playing"] = native.state()
    hub.music_state(json.dumps({"access": False, "installed": True}))
    await asyncio.sleep(0.05)
    states["music_needs_access"] = native.state()
    hub.music_state(json.dumps({"access": True, "installed": False}))
    await asyncio.sleep(0.05)
    states["music_not_installed"] = native.state()
    # The web player, which can also list things (state.music.browse).
    web = {"access": True, "installed": True, "app": "Apple Music", "package": "web", "browse": True, "volume": 40}
    for name, extra in [("music_web_starting", {"status": "starting"}), ("music_web_signed_out", {"status": "signed_out"}),
                        ("music_web_ready", {"status": "ready"}),
                        ("music_web_playing", {"status": "ready", "title": "Stick Season", "artist": "Noah Kahan",
                                               "album": "Stick Season", "playing": True, "position_ms": 42000,
                                               "duration_ms": 182000, "at": int(time.time() * 1000), "art_id": "c3d4"})]:
        hub.music_state(json.dumps({**web, **extra}))
        await asyncio.sleep(0.05)
        states[name] = native.state()

    # The house: two agents' devices in three rooms, every kind and state once, one pending, one failed.
    from types import SimpleNamespace

    class Muse:
        async def send_chat(self, message, session_id=None, **options):
            return {"ok": True, "status": 200, "response": {"accepted": True}}

        async def send_image(self, image_bytes, mime_type, session_id=None, **options):
            return {"ok": True, "status": 200, "response": {"accepted": True}}

    for agent_id in ("a1", "a2"):
        hub.agents[agent_id].link = SimpleNamespace(session=Muse(), stop=lambda: None)
    ago = int(time.time() * 1000) - 60_000
    bob_devices = [
        {"id": "kitchen-1", "name": "Kitchen lights", "room": "Kitchen", "kind": "light", "state": "on",
         "level": 70, "can": ["toggle", "level"]},
        {"id": "kitchen-plug", "name": "Coffee maker", "room": "Kitchen", "kind": "plug", "state": "off"},
        {"id": "kitchen-fan", "name": "Range fan", "room": "Kitchen", "kind": "fan", "state": "idle",
         "can": ["toggle", "level"], "level": 30, "value": "Low"},
        {"id": "front", "name": "Front door", "room": "Hall", "kind": "lock", "state": "locked"},
        {"id": "garage", "name": "Garage door", "room": "Hall", "kind": "other", "state": "closed",
         "can": ["open", "close"]},
        {"id": "hall-switch", "name": "Hall switch", "room": "Hall", "kind": "switch", "state": "unlocked"},
        {"id": "thermo", "name": "Thermostat", "room": "Hall", "kind": "thermostat", "state": "running", "value": "68\u00b0"},
        {"id": "hall-cam", "name": "Doorbell", "room": "Hall", "kind": "camera", "state": "unknown"},
        {"id": "dim-lamp", "name": "Reading lamp", "room": "Den", "kind": "light", "state": "unavailable"},
    ]
    pepper_devices = [
        {"id": "blind", "name": "Window blind", "room": "Den", "kind": "blind", "state": "open", "level": 100,
         "can": ["open", "close", "level"]},
        {"id": "speaker", "name": "Speaker", "room": "Den", "kind": "speaker", "state": "on", "value": "Playing",
         "level": 40, "can": ["toggle", "level"]},
        {"id": "tv", "name": "TV", "room": "Den", "kind": "tv", "state": "off"},
        {"id": "vac", "name": "Vacuum", "kind": "vacuum", "state": "idle"},
        {"id": "motion", "name": "Motion sensor", "room": "Hall", "kind": "sensor", "state": "closed", "value": "Clear"},
        {"id": "kitchen-lamp", "name": "Kitchen lights", "room": "Kitchen", "kind": "light", "state": "on"},   # Bob's too
    ]
    for agent, devices, scenes in [
        ("a1", bob_devices, [{"id": "dinner", "name": "Dinner"}]),
        ("a2", pepper_devices, [{"id": "movie", "name": "Movie night"}])]:
        reply = await do(agent, "hub.house.set", {"devices": devices, "scenes": scenes})
        assert reply["ok"], reply
    await asyncio.sleep(0.05)
    hub.agents["a2"].house_devices["kitchen-lamp"]["updated_ms"] = ago     # Bob listed it later: shown once
    hub.agents["a1"].house_devices["kitchen-1"]["updated_ms"] = ago + 30_000
    hub.command(json.dumps({"cmd": "house", "agent": "a2", "id": "tv", "action": "toggle"}))
    await asyncio.sleep(0.05)
    real_clock = hub._clock
    hub._clock = lambda: real_clock() + 50              # the TV tap went unanswered for over 45 seconds
    hub.tick()
    hub.command(json.dumps({"cmd": "house", "agent": "a1", "id": "kitchen-1", "action": "level", "level": 40}))
    await asyncio.sleep(0.05)
    states["house"] = native.state()
    assert [d["id"] for d in states["house"]["house"]["devices"] if d["pending"] or d["failed"]] == ["tv", "kitchen-1"]
    hub._clock = real_clock
    for agent in ("a1", "a2"):
        await do(agent, "hub.house.clear", {})

    # The camera, while an agent is looking.
    hub._agent_spec("a1")["permissions"]["camera"] = True
    native.camera_delay = 0.4
    looking = asyncio.create_task(do("a1", "hub.camera.look", {"why": "Checking whether the oven is still on"}))
    await asyncio.sleep(0.05)
    states["camera_looking"] = native.state()
    reply = await looking
    assert reply["ok"], reply
    hub.camera = None
    hub.feed = [item for item in hub.feed if item["kind"] != "camera"]
    hub._agent_spec("a1")["permissions"]["camera"] = False
    native.camera_delay = 0
    for agent_id in ("a1", "a2"):
        hub.agents[agent_id].link = None
    await asyncio.sleep(0.05)

    # The house design, made the way an agent makes it.
    reply = await do("a2", "hub.design.set", {
        "name": "Rainy evening", "note": "It is pouring, so everything went blue.", "theme": "rainy",
        "layout": "family", "slots": {"corner": "message"},
        "message": {"title": "Rain until nine", "text": "Soup weather."},
        "pages": [{"title": "Game day", "template": "scoreboard",
                   "countdown": {"label": "Kickoff", "minutes": 90},
                   "figures": [{"label": "Ridgeview", "value": "8-1"}, {"label": "Fairfield", "value": "7-2"}],
                   "message": {"title": "Friday night", "text": "Leave by 6:15."}}]})
    assert reply["ok"], reply
    await asyncio.sleep(0.05)
    states["designed"] = native.state()
    reply = await do("a1", "hub.design.set", {
        "name": "Sunday paper", "note": "Slow morning.", "keep": False, "theme": "sunday_paper", "layout": "classic"})
    assert reply["ok"], reply
    await asyncio.sleep(0.05)
    states["designed_look_only"] = native.state()
    # Every theme and every Home layout, for screenshots and the contract test.
    from hubcore import design as rules, frameworks
    gallery = {}
    for theme, layout in [("linen", "focus"), ("sunday_paper", "newsroom"), ("greenhouse", "planner"),
                          ("sunrise", "glance"), ("coast", "family"), ("midnight", "focus"), ("rainy", "family"),
                          ("ember", "kitchen"), ("forest_night", "glance"), ("scoreboard", "newsroom"),
                          ("blackboard", "planner")]:
        look, _ = rules.look(frameworks.look_for(theme, None))
        home = rules.layout(frameworks.home_for(layout, {}, {}), 0, need_clock=True)
        gallery[f"{theme}-{layout}"] = {**hub.design, "id": f"g-{theme}", "name": f"{theme} / {layout}", "note": "",
                                        "theme": theme, "layout": layout, "look": look, "home": home, "pages": []}
    states["gallery"] = gallery
    hub._stock_design()
    await asyncio.sleep(0.05)
    states["messages"] = [event for event in native.events if event["type"] in ("navigate", "toast")]

    async def runner(**kw):
        kw["view"].ready()
        await asyncio.Event().wait()

    hub._call_runner = runner
    hub.command(json.dumps({"cmd": "pair_start", "agent": "a1"}))
    await asyncio.sleep(0.05)
    states["pairing"] = native.state()
    hub.command(json.dumps({"cmd": "pair_cancel"}))
    await asyncio.sleep(0.05)
    hub.on_wake("hey pepper")
    await asyncio.sleep(0.05)
    states["call"] = native.state()
    hub._end_call()
    await asyncio.sleep(0.05)
    states["busy"] = native.state()
    hub._add_timer("a1", "Rice", 0)             # it has ended: it rings
    hub.tick()
    await asyncio.sleep(0.05)
    states["ringing"] = native.state()
    hub.command(json.dumps({"cmd": "stop_timers"}))
    await asyncio.sleep(0.05)
    assert [timer["label"] for timer in native.state()["timers"]] == ["Pasta"]

    # Live updates: what hubboot would report, stubbed for this dump only.
    import types
    real_hubboot = sys.modules.get("hubboot")
    stub = types.ModuleType("hubboot")
    stub.request = lambda action: None
    sys.modules["hubboot"] = stub
    stamp = int(time.time() * 1000)
    base = {"enabled": True, "repo": "owner/muse-hub", "branch": "main", "checked_ms": stamp - 20_000, "problem": ""}
    for name, report in [
        ("live_running", {**base, "state": "live", "sha": "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678",
                          "message": "Bigger clock on Home", "author": "Bob", "at_ms": stamp - 3_600_000,
                          "previous": True, "last_bad": None}),
        ("live_undone", {**base, "state": "factory", "sha": "", "message": "", "author": "", "at_ms": 0,
                         "previous": False,
                         "last_bad": {"sha": "9f8e7d6c5b4a39281706f5e4d3c2b1a098765432", "message": "Wider clock",
                                      "author": "Ann",
                                      "why": "ImportError: cannot import name 'clock_face' (hubcore/core.py:212)"}})]:
        stub.status = lambda report=report: report
        hub.tick()
        await asyncio.sleep(0.05)
        states[name] = native.state()
        assert states[name]["live"] == report
    if real_hubboot is None:
        del sys.modules["hubboot"]
    else:
        sys.modules["hubboot"] = real_hubboot
    await hub.shutdown()
    out.write_text(json.dumps(states))


if __name__ == "__main__":
    import tempfile
    with tempfile.TemporaryDirectory() as tmp:
        asyncio.run(main(Path(sys.argv[1]), Path(tmp)))
