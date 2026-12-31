"""The hub as a whole, with fake hardware."""

import asyncio
import json
import time

import pytest

from hubcore import core as core_module, settings as settings_store, timers
from hubcore.commands import HubExecutor
from hubcore.core import Hub
from musegadget import config, muse_api

TOKEN = "mgst_" + "A" * 43
PAIRING = {"access_token": "dev-{}", "refresh_token": "ref"}
NODES = {"a1": "homelink-0000a1", "a2": "gadget-0000a2"}        # one from an older hub, one new


def pair(tmp_path, agent):
    record = {**PAIRING, "access_token": f"dev-{agent}", "access_token_saved_at": int(time.time()),
              "node_id": NODES[agent]}
    config.save_json(config.PAIRING_FILE, record, tmp_path / "agents" / agent)


# The sample household most tests use: two assistants with names, wake phrases and colors chosen
# explicitly (the hub's own defaults are "Assistant" and "Second assistant"; see test_settings).
SAMPLE_AGENTS = [
    {"id": "a1", "name": "Bob", "wake": ["hey bob"], "color": "#2F6FED"},
    {"id": "a2", "name": "Pepper", "wake": ["hey pepper"], "color": "#E5484D"},
]
SAMPLE_LOCATION = {"name": "Springfield, IL", "lat": 39.7817, "lon": -89.6501}


def sample_settings(tmp_path, **extra):
    """Save the sample household's settings unless the test already saved some."""
    path = tmp_path / settings_store.SETTINGS_FILE
    if not path.exists():
        settings_store.save(tmp_path, {"agents": SAMPLE_AGENTS, "location": SAMPLE_LOCATION, **extra})


def make(tmp_path, native, **options):
    sample_settings(tmp_path)
    return Hub(tmp_path, tmp_path / "import", "America/Chicago", native, fetch_feeds=False, **options)


async def settle(check=None, timeout=3.0):
    deadline = asyncio.get_running_loop().time() + timeout
    await asyncio.sleep(0)
    while check is not None and not check():
        assert asyncio.get_running_loop().time() < deadline, "condition never became true"
        await asyncio.sleep(0.01)
    await asyncio.sleep(0.01)


def wait_for(check, timeout=3.0):
    """For tests that watch the hub from another thread."""
    deadline = time.monotonic() + timeout
    while not check():
        assert time.monotonic() < deadline, "condition never became true"
        time.sleep(0.005)


def run(coro):
    return asyncio.run(asyncio.wait_for(coro, 20))


def test_a_fresh_hub_shows_two_unpaired_agents_and_listens_for_both_names(tmp_path, native):
    async def scenario():
        hub = make(tmp_path, native)
        await hub.boot()
        await settle()
        state = native.state()
        assert [(a["id"], a["name"], a["status"], a["has_token"]) for a in state["agents"]] == [
            ("a1", "Bob", "unpaired", False), ("a2", "Pepper", "unpaired", False)]
        assert state["agents"][0]["ble_name"] != state["agents"][1]["ble_name"]
        assert state["agents"][0]["ble_name"].startswith("MuseGadget")
        assert state["call"] is None and state["pairing"] is None and state["version"]
        assert native.named("wakePhrases") == [(json.dumps(["hey bob", "hey pepper"]),)]
        assert native.named("micMode") == [("wake",)]

        hub.on_wake("Hey  Bob")
        await settle()
        assert native.named("chime") == [("error",)] and "not set up" in native.toasts()[-1]
        assert hub.call is None
        hub.on_wake("hey alexa")                 # not ours: nothing happens
        assert native.named("chime") == [("error",)]
        await hub.shutdown()
    run(scenario())


def test_a_wake_phrase_opens_a_conversation_with_that_agent_only(tmp_path, native):
    pair(tmp_path, "a2")
    seen = {}

    async def fake_runner(**kw):
        seen.update(kw)
        kw["view"].ready()
        await seen.setdefault("release", asyncio.Event()).wait()
        kw["on_reply"]("Eight minutes for al dente.")
        return "remote_stop"

    async def scenario():
        hub = make(tmp_path, native, call_runner=fake_runner)
        hub._start_link = lambda agent: None       # no network in this test
        await hub.boot()
        hub.on_wake("hey pepper")
        await settle(lambda: native.state()["call"] and native.state()["call"]["phase"] == "listening")
        assert native.state()["call"]["agent"] == "a2"
        # The microphone hands over from the end of the wake phrase on. The chime says "go ahead" a moment
        # later, because nobody is talking yet in this test.
        assert native.named("micMode")[-1] == ("question",) and native.named("chime") == []
        await settle(lambda: native.named("chime") == [("wake",)])
        assert seen["state_dir"] == tmp_path / "agents" / "a2"
        assert seen["idle_timeout"] == 20 and seen["identity"] is hub.agents["a2"].identity
        # The hub chat has not been set up in this test, so the call says it uses the main chat.
        assert seen["thread_id"] is None and "main chat" in native.toasts()[-1]

        hub.on_wake("hey bob")                      # ignored mid-conversation
        hub.push_mic(b"\x01\x00" * 960)
        assert len(seen["audio"]._mic) == 1

        seen["release"].set()
        await settle(lambda: native.state()["call"] is None)
        assert native.named("micMode")[-1] == ("wake",) and native.named("chime")[-1] == ("end",)
        assert not native.named("speakerFlush")          # a normal ending lets the last words play out
        reply = native.state()["feed"][0]
        assert (reply["agent"], reply["kind"], reply["title"], reply["text"]) == (
            "a2", "reply", "Pepper", "Eight minutes for al dente.")
        assert reply["expires"] - reply["ts"] == 30 * 60_000
        hub.push_mic(b"\x01\x00" * 960)             # dropped once the call is over
        await hub.shutdown()
        assert native.named("micMode")[-1] == ("off",)
    run(scenario())


def test_end_and_failure_both_hand_the_microphone_back(tmp_path, native):
    pair(tmp_path, "a1")
    mode = {"fail": False}

    async def fake_runner(**kw):
        if mode["fail"]:
            raise ConnectionError("no route")
        await asyncio.Event().wait()

    async def scenario():
        hub = make(tmp_path, native, call_runner=fake_runner)
        hub._start_link = lambda agent: None
        await hub.boot()
        hub.command(json.dumps({"cmd": "start_call", "agent": "a1"}))
        await settle(lambda: hub.call is not None)
        hub.command('{"cmd": "end_call"}')
        await settle(lambda: hub.call is None)
        assert native.named("micMode")[-1] == ("wake",) and native.named("chime")[-1] == ("end",)
        assert native.named("speakerFlush") == [()]      # hanging up cuts the agent off at once

        mode["fail"] = True
        hub.command(json.dumps({"cmd": "start_call", "agent": "a1"}))
        await settle(lambda: "Could not reach Bob" in " ".join(native.toasts()))
        assert hub.call is None and native.named("chime")[-1] == ("error",)
        assert native.named("micMode")[-1] == ("wake",)
        for junk in ("not json", "[]", '{"cmd": 5}', '{"cmd": "start_call", "agent": "nobody"}',
                     '{"cmd": "unpair", "agent": "nobody"}', '{"cmd": "launch_missiles"}'):
            hub.command(junk)
        await settle()
        assert hub.call is None
        await hub.shutdown()
    run(scenario())


def test_agents_put_cards_timers_and_announcements_on_the_screen_from_worker_threads(tmp_path, native):
    """Commands from Muse arrive on SDK worker threads; drive them that way."""
    from hubcore.commands import HubExecutor
    hub = make(tmp_path, native)
    hub._is_night = lambda: False           # in the quiet hours an announcement is not spoken, whatever the time of this run
    hub.start_thread()
    try:
        bob, pepper = HubExecutor(hub, "a1").run, HubExecutor(hub, "a2").run
        card = bob("hub.card.show", {"title": "Dinner plan", "text": "Tacos at 6:30", "minutes": 60})
        assert card["ok"]
        assert pepper("hub.card.show", {"title": "Shopping", "text": "Limes"})["ok"]
        timer = pepper("hub.timer.set", {"minutes": 8, "label": "Pasta"})["payload"]
        assert bob("hub.timer.set", {"minutes": 1})["ok"]
        assert bob("hub.announce", {"text": "Dinner is ready."})["ok"]
        status = bob("hub.status", {})["payload"]
        assert status["your_cards"] == [{"title": "Bob", "text": "Dinner is ready."},
                                        {"title": "Dinner plan", "text": "Tacos at 6:30"}]
        assert [t["label"] for t in status["timers"]] == ["Timer", "Pasta"]
        assert 470 <= status["timers"][1]["seconds_left"] <= 480 and status["timezone"] == "America/Chicago"

        # Snapshots are pushed just after the change that caused them; wait for it.
        wait_for(lambda: len(native.state()["feed"]) == 3)
        state = native.state()
        assert [i["title"] for i in state["feed"]] == ["Bob", "Shopping", "Dinner plan"]
        assert state["feed"][2]["id"] == card["payload"]["card_id"]
        assert state["timers"][1]["id"] == timer["timer_id"] and state["timers"][1]["agent"] == "a2"
        assert native.named("say") == [("Dinner is ready.",)]

        assert bob("hub.card.clear", {})["payload"] == {"removed": 2}
        assert pepper("hub.timer.cancel", {"label": "pasta"})["payload"] == {"cancelled": 1, "still_running": ["Timer"]}
        assert bob("hub.timer.cancel", {})["payload"] == {"cancelled": 1, "still_running": []}
        hub.command(json.dumps({"cmd": "dismiss", "id": native.state()["feed"][0]["id"]}))
        wait_for(lambda: native.state()["feed"] == [] and native.state()["timers"] == [])
        for index in range(timers.MAX_TIMERS):
            assert bob("hub.timer.set", {"minutes": 5, "label": f"t{index}"})["ok"]
        assert bob("hub.timer.set", {"minutes": 5})["ok"] is False
    finally:
        hub.stop_thread()


def test_cards_expire(tmp_path, native, monkeypatch):
    async def scenario():
        hub = make(tmp_path, native)
        await hub.boot()
        clock = [1_000_000]
        monkeypatch.setattr(core_module, "now_ms", lambda: clock[0])
        hub._add_feed("a1", "card", "Short lived", "x", 1)
        hub.tick()
        assert len(hub.feed) == 1
        clock[0] = 1_060_000
        hub.tick()
        await settle()
        assert native.state()["feed"] == []
        await hub.shutdown()
    run(scenario())


def test_tokens_settings_pairing_window_and_unpair(tmp_path, native):
    pair(tmp_path, "a1")

    async def scenario():
        hub = make(tmp_path, native)
        started = []
        hub._start_link = lambda agent: started.append(agent.id)
        await hub.boot()
        assert started == ["a1"]

        def send(**message):
            hub.command(json.dumps(message))

        send(cmd="set_token", agent="a2", token="mgst_wrong")
        await settle(lambda: native.toasts())
        assert "not valid" in native.toasts()[-1] and not native.state()["agents"][1]["has_token"]
        send(cmd="set_token", agent="a2", token=f"  {TOKEN}\n")
        await settle(lambda: native.state()["agents"][1]["has_token"])
        token_file = tmp_path / "agents" / "a2" / "sdk_token"
        assert token_file.read_text().strip() == TOKEN and oct(token_file.stat().st_mode & 0o777) == "0o600"
        assert not native.state()["agents"][0]["has_token"]            # tokens are per agent

        send(cmd="pair_start", agent="a2")
        await settle(lambda: native.state()["pairing"])
        pairing = native.state()["pairing"]
        assert pairing["agent"] == "a2" and pairing["step"] == "open"
        assert pairing["ble_name"] == native.state()["agents"][1]["ble_name"] == native.named("bleOpen")[0][0]
        assert pairing["ends"] > time.time() * 1000 + 500_000
        send(cmd="start_call", agent="a1")
        await settle()
        assert hub.call is None and "Finish pairing" in native.toasts()[-1]
        hub.ble_event("connected")
        await settle(lambda: native.state()["pairing"]["step"] == "connected")
        send(cmd="pair_cancel")
        await settle(lambda: native.state()["pairing"] is None)
        assert native.named("bleClose") == [()]

        settings = json.loads(json.dumps(native.state()["settings"]))
        settings["agents"][0].update(name="Robert", wake=["hey robert", "robert"])
        settings["call_idle_s"] = 30
        send(cmd="save_settings", settings=settings)
        await settle(lambda: native.state()["agents"][0]["name"] == "Robert")
        assert json.loads(native.named("wakePhrases")[-1][0]) == ["hey robert", "robert", "hey pepper"]
        assert json.loads((tmp_path / "settings.json").read_text())["call_idle_s"] == 30
        hub.on_wake("robert")
        await settle()
        assert hub.call is not None or "Could not reach" in " ".join(native.toasts())
        if hub.call:
            hub._end_call()
            await settle(lambda: hub.call is None)

        send(cmd="unpair", agent="a1")
        await settle(lambda: native.state()["agents"][0]["status"] == "unpaired")
        assert not (tmp_path / "agents" / "a1" / "pairing.json").exists()
        assert (tmp_path / "agents" / "a1" / "identity.json").exists()   # identity survives unpairing
        await hub.shutdown()
    run(scenario())

    # Settings survive a restart.
    async def again():
        hub = make(tmp_path, native)
        await hub.boot()
        assert hub.settings["agents"][0]["name"] == "Robert"
        await hub.shutdown()
    run(again())


def test_both_agents_hold_their_own_muse_sessions_side_by_side(tmp_path, native, monkeypatch):
    """Two paired agents, one process: each registers with its own device token,
    node id and VM, offers only hub commands, and a card sent by Muse over one
    session lands on the screen under that agent."""
    pytest.importorskip("test_link_client", reason="needs the Muse SDK's test fakes")
    from test_link_client import FakeVm, Pipe

    pair(tmp_path, "a1")
    pair(tmp_path, "a2")
    lookups = []

    def fetch(token, api):
        lookups.append(token)
        agent = token.split("-")[1]
        return [{"is_default": True, "vm_id": f"vm-{agent}", "vm_name": agent,
                 "vm_auth_token": f"vmtok-{agent}"}], 200

    monkeypatch.setattr(muse_api, "fetch_vms_with_status", fetch)

    async def scenario():
        vms, urls = {}, []

        async def connect(url, **kwargs):
            token = kwargs["additional_headers"]["Authorization"]
            urls.append((url, token))
            to_device, to_vm = asyncio.Queue(), asyncio.Queue()
            vms[token.split("-")[1]] = FakeVm(Pipe(to_vm, to_device))
            return Pipe(to_device, to_vm)

        monkeypatch.setattr("musegadget.link_client._connect_within_origin", lambda: connect)
        hub = make(tmp_path, native)
        await hub.boot()
        await settle(lambda: len(vms) == 2)
        registers = {}
        for name, vm in vms.items():
            await vm.handshake()
            await vm.accept_control_stream()
            registers[name] = await vm.next_message()
            await vm.send_message({"type": "res", "id": registers[name]["id"], "ok": True})
        await settle(lambda: all(a["status"] == "online" for a in native.state()["agents"]))

        # Once registered, each agent sets up its own hub chat: Muse says the
        # chat is new (404), the hub creates it with a first message.
        from musegadget.noise import ApplicationResponse, ServiceFrame
        for name, vm in vms.items():
            lookup = await vm.next_frame()
            chat_id = json.loads(lookup.value.body)["session_id"]
            assert (lookup.value.path, chat_id) == ("/chat/subscribe", hub.agents[name].chat_id)
            await vm.send_frame(ServiceFrame.response(
                lookup.stream_id, ApplicationResponse(status=404, end_body=True)))
            create = await vm.next_frame()
            while create.kind != "request":          # the lookup stream closing
                create = await vm.next_frame()
            body = json.loads(create.value.body)
            assert create.value.path == "/chat/stream" and body["session_id"] == chat_id
            assert body["device_id"] == registers[name]["params"]["node_id"] and "kitchen hub" in body["message"]
            await vm.send_frame(ServiceFrame.response(create.stream_id, ApplicationResponse(
                status=200, body=json.dumps({"session_id": chat_id, "is_thread": True}).encode(), end_body=True)))
        await settle(lambda: all(a["chat"] == "dedicated" for a in native.state()["agents"]))
        assert hub.agents["a1"].chat_id != hub.agents["a2"].chat_id

        # Within a second each agent is asked, in a separate housekeeping chat, for its owner's week.
        for name, vm in vms.items():
            ask = await vm.next_frame()
            while ask.kind != "request":
                ask = await vm.next_frame()
            body = json.loads(ask.value.body)
            agent = hub.agents[name]
            assert ask.value.path == "/chat/stream" and body["session_id"] == agent.sync_chat_id
            assert agent.sync_chat_id not in (agent.chat_id, hub.agents["a1" if name == "a2" else "a2"].sync_chat_id)
            assert "hub.calendar.update" in body["message"] and "America/Chicago" in body["message"]
            await vm.send_frame(ServiceFrame.response(ask.stream_id, ApplicationResponse(
                status=200, body=b'{"accepted":true}', end_body=True)))
        await settle(lambda: all(a["calendar"]["status"] == "waiting" for a in native.state()["agents"]))

        # Pepper answers the way an agent does: by calling the command.
        from datetime import datetime, timedelta
        tomorrow = (datetime.now().astimezone() + timedelta(days=1)).strftime("%Y-%m-%d")
        await vms["a2"].send_message({
            "method": "link.invoke", "id": "cal-1", "command": "hub.calendar.update", "timeout_ms": 5000,
            "params": {"events": [{"title": "Farmers market", "start": tomorrow, "all_day": True, "calendar": "Home"}]}})
        answer = await vms["a2"].next_message()
        assert answer["ok"] is True and answer["payload"] == {"accepted": 1, "skipped": 0}
        await settle(lambda: native.state()["calendar"]["events"])
        shown = native.state()["calendar"]["events"][0]
        assert (shown["title"], shown["calendar"], shown["color"], shown["all_day"]) == (
            "Farmers market", "Home", hub.settings["agents"][1]["color"], True)
        assert native.state()["calendar"]["calendars"] == [
            {"id": "agent:a2", "name": "Pepper's calendar", "color": hub.settings["agents"][1]["color"],
             "source": "agent", "account": ""}]
        assert native.state()["agents"][1]["calendar"]["status"] == "ok"
        assert native.state()["agents"][0]["calendar"]["status"] == "waiting"         # Bob has not answered yet
        assert json.loads((tmp_path / "agents" / "a1" / "hub_chat.json").read_text())["created"] is True

        bob, pepper = registers["a1"]["params"], registers["a2"]["params"]
        assert (bob["node_id"], pepper["node_id"]) == (NODES["a1"], NODES["a2"])      # the ids their tokens are for
        assert bob["display_name"] == "Kitchen Hub (Bob)" and pepper["display_name"] == "Kitchen Hub (Pepper)"
        assert bob["model_id"] == "fire-hd8-kitchen-hub"
        assert sorted(bob["commands_v2"]) == [
            "device.guide", "hub.announce", "hub.calendar.update", "hub.camera.look", "hub.card.clear", "hub.card.show",
            "hub.conversation.request", "hub.design.reset", "hub.design.set", "hub.handoff",
            "hub.house.clear", "hub.house.set", "hub.house.update", "hub.music.control", "hub.music.play",
            "hub.music.volume", "hub.screen.show", "hub.settings.set", "hub.status",
            "hub.tile.clear", "hub.tile.set", "hub.timer.cancel", "hub.timer.set", "hub.update.now",
            "hub.view.close", "hub.view.show"]

        # A view arrives over the real link the same way, and takes the screen.
        await vms["a2"].send_message({
            "method": "link.invoke", "id": "view-1", "command": "hub.view.show", "timeout_ms": 5000,
            "params": {"title": "Shopping", "blocks": [{"type": "checklist", "items": ["Eggs", "Limes"]}]}})
        answer = await vms["a2"].next_message()
        assert answer["ok"] is True and answer["payload"]["on_screen"] is True
        await settle(lambda: native.state()["views"])
        assert native.state()["views"][0]["blocks"][0]["items"][1] == {"id": "i2", "text": "Limes", "checked": False}
        assert [e for e in native.events if e["type"] == "navigate"] == [
            {"type": "navigate", "page": "view", "agent": "a2", "by": "a2"}]
        assert sorted(lookups) == ["dev-a1", "dev-a2"]
        assert sorted(urls) == [("wss://hatch.metaaivm.com/v1/noise?vm_id=vm-a1", "Bearer vmtok-a1"),
                                ("wss://hatch.metaaivm.com/v1/noise?vm_id=vm-a2", "Bearer vmtok-a2")]

        await vms["a2"].send_message({
            "method": "link.invoke", "id": "inv-1", "command": "hub.card.show",
            "params": {"title": "Practice moved", "text": "Sam: 5 pm today"}, "timeout_ms": 5000})
        result = await vms["a2"].next_message()
        assert result["ok"] is True and result["id"] == "inv-1"
        await settle(lambda: native.state()["feed"])
        assert (native.state()["feed"][0]["agent"], native.state()["feed"][0]["title"]) == ("a2", "Practice moved")

        await vms["a1"].send_message({"method": "link.invoke", "id": "inv-2", "command": "system.run",
                                       "params": {"command": "id"}, "timeout_ms": 5000})
        refused = await vms["a1"].next_message()
        assert refused["ok"] is False

        # Muse removes Bob's device: only Bob goes back to unpaired.
        await vms["a1"].send_message({"type": "evt", "event": "link.unpaired"})
        await settle(lambda: native.state()["agents"][0]["status"] == "unpaired")
        assert native.state()["agents"][1]["status"] == "online"
        assert not (tmp_path / "agents" / "a1" / "pairing.json").exists()
        assert (tmp_path / "agents" / "a2" / "pairing.json").exists()
        await hub.shutdown()
    run(scenario())


class FakeChatSession:
    """Just the two calls ``ensure_chat`` makes on a registered session."""

    def __init__(self, exists=False, lookup_error=None, send_result=None):
        self.exists, self.lookup_error = exists, lookup_error
        self.send_result = send_result or {"ok": True, "status": 200, "response": {"is_thread": True}}
        self.sent = []

    async def open_side_chat(self, session_id):
        from musegadget.link_client import SideChat
        if self.lookup_error:
            raise self.lookup_error
        return SideChat(session_id, self.exists)

    async def send_chat(self, message, session_id=None, **options):
        self.sent.append((message, session_id))
        return self.send_result


def test_hub_conversations_go_to_a_dedicated_chat_that_survives_restarts(tmp_path, native):
    pair(tmp_path, "a1")
    threads = []

    async def fake_runner(**kw):
        threads.append(kw["thread_id"])
        kw["view"].ready()
        return "remote_stop"

    async def talk(hub):
        hub.on_wake("hey bob")
        await settle(lambda: hub.call is not None)
        await settle(lambda: hub.call is None)

    async def first_run():
        hub = make(tmp_path, native, call_runner=fake_runner)
        hub._start_link = lambda agent: None
        await hub.boot()
        bob = hub.agents["a1"]
        await settle()
        assert native.state()["agents"][0]["chat"] == "pending"
        session = FakeChatSession(exists=False)
        await hub.ensure_chat("a1", session)
        assert session.sent == [(core_module.CHAT_INTRO, bob.chat_id)]      # created by its first message
        await settle(lambda: native.state()["agents"][0]["chat"] == "dedicated")
        again = FakeChatSession(exists=True)
        await hub.ensure_chat("a1", again)
        assert again.sent == []                                               # never re-created
        await talk(hub)
        assert threads == [bob.chat_id]
        await hub.shutdown()
        return bob.chat_id

    chat_id = run(first_run())

    async def second_run():
        hub = make(tmp_path, native, call_runner=fake_runner)
        hub._start_link = lambda agent: None
        await hub.boot()
        assert hub.agents["a1"].chat_id == chat_id and hub.agents["a1"].chat == "dedicated"
        assert hub.agents["a2"].chat_id != chat_id                         # one chat per agent
        await talk(hub)                       # before this run's session has even connected
        assert threads == [chat_id, chat_id]
        await hub.shutdown()
    run(second_run())


def test_a_chat_muse_will_not_open_costs_one_conversation_and_not_every_one_after_it(tmp_path, native):
    """Until 0.16 one "try later" from Muse moved the family's talk into the owner's main chat for good."""
    from musegadget.link_client import HttpStreamError
    from musegadget.streaming import HTTPStatusError
    pair(tmp_path, "a1")
    attempts, answers = [], []

    async def picky_runner(**kw):
        attempts.append(kw["thread_id"])
        if kw["thread_id"] is not None and answers:
            raise answers.pop(0)                                # before the call was ever ready
        kw["view"].ready()
        return "remote_stop"

    async def talk(hub):
        hub.on_wake("hey bob")
        await settle(lambda: hub.call is not None)
        await settle(lambda: hub.call is None)

    async def scenario():
        hub = make(tmp_path, native, call_runner=picky_runner)
        hub._start_link = lambda agent: None
        await hub.boot()
        bob = hub.agents["a1"]
        await hub.ensure_chat("a1", FakeChatSession(exists=True))
        for refusal in (HTTPStatusError(503, b""), ValueError("voice thread identity mismatch")):
            attempts.clear()
            answers.append(refusal)
            await talk(hub)
            assert attempts == [bob.chat_id, None]              # this conversation goes to the main chat
            assert "This conversation goes to the main chat" in native.toasts()[-1]
            assert native.state()["agents"][0]["chat"] == "dedicated" and native.named("chime")[-1] == ("end",)
            await talk(hub)
            assert attempts == [bob.chat_id, None, bob.chat_id]     # and the next one is back in the hub's own
        await hub.shutdown()
    run(scenario())

    async def after_a_restart():
        # What an older hub remembered for good is forgotten.
        saved = json.loads((tmp_path / "agents" / "a1" / "hub_chat.json").read_text())
        assert "refused" not in saved
        config.save_json("hub_chat.json", {**saved, "refused": True}, tmp_path / "agents" / "a1")
        other = make(tmp_path, native, call_runner=picky_runner)
        other._start_link = lambda agent: None
        await other.boot()
        assert other.agents["a1"].chat == "dedicated"
        # Muse refusing to look up a chat that was never made: the main chat, until it connects again.
        await other.ensure_chat("a2", FakeChatSession(lookup_error=HttpStreamError(403, "/chat/subscribe")))
        assert other.agents["a2"].chat == "main"
        await other.ensure_chat("a2", FakeChatSession(lookup_error=TimeoutError()))
        assert other.agents["a2"].chat == "pending"
        # And refusing one people already talk in changes nothing.
        await other.ensure_chat("a1", FakeChatSession(lookup_error=HttpStreamError(503, "/chat/subscribe")))
        assert other.agents["a1"].chat == "dedicated"
        await other.shutdown()
    run(after_a_restart())


def test_a_network_problem_is_not_blamed_on_the_chat(tmp_path, native):
    pair(tmp_path, "a1")
    attempts = []

    async def no_wifi(**kw):
        attempts.append(kw["thread_id"])
        raise ConnectionError("no route to host")

    async def scenario():
        hub = make(tmp_path, native, call_runner=no_wifi)
        hub._start_link = lambda agent: None
        await hub.boot()
        await hub.ensure_chat("a1", FakeChatSession(exists=True))
        hub.on_wake("hey bob")
        await settle(lambda: "Could not reach Bob" in " ".join(native.toasts()))
        assert attempts == [hub.agents["a1"].chat_id]                   # nothing said was offered to the main chat
        assert "main chat" not in " ".join(native.toasts()) and hub.agents["a1"].chat == "dedicated"
        await hub.shutdown()
    run(scenario())


def test_whoever_is_already_talking_hears_no_chime(tmp_path, native):
    import struct
    pair(tmp_path, "a1")
    loud = struct.pack("<960h", *([5000] * 960))

    async def runner(**kw):
        kw["view"].ready()
        await asyncio.Event().wait()

    async def scenario():
        hub = make(tmp_path, native, call_runner=runner)
        hub._start_link = lambda agent: None
        await hub.boot()
        hub.on_wake("hey bob")                      # "hey bob what's on the calendar", in one breath
        await settle(lambda: hub.call is not None)
        for _ in range(14):
            hub.push_mic(loud)
        await asyncio.sleep(core_module.WAKE_CHIME_S + 0.1)
        assert native.named("chime") == [] and native.named("micMode")[-1] == ("question",)
        assert hub._audio.backlog_bytes == 14 * 1920
        hub._end_call()
        await settle(lambda: hub.call is None)
        hub.command(json.dumps({"cmd": "start_call", "agent": "a1"}))       # tapped: from now on, chime at once
        await settle(lambda: hub.call is not None)
        assert native.named("chime")[-1] == ("wake",) and native.named("micMode")[-1] == ("call",)
        await hub.shutdown()
    run(scenario())


def test_whoever_stops_after_the_name_gets_the_chime_and_muse_never_hears_the_bare_name(tmp_path, native):
    import struct
    pair(tmp_path, "a1")

    async def runner(**kw):
        kw["view"].ready()
        await asyncio.Event().wait()

    async def scenario():
        hub = make(tmp_path, native, call_runner=runner)
        hub._start_link = lambda agent: None
        await hub.boot()
        hub.on_wake("hey bob")
        await settle(lambda: hub.call is not None)
        for level in (5000, 5000, 5000, 100):                   # "...ob", and then?
            hub.push_mic(struct.pack("<960h", *([level] * 960)))
        await asyncio.sleep(core_module.WAKE_CHIME_S + 0.05)
        assert native.named("chime") == []                      # too soon to tell
        for _ in range(4):
            hub.push_mic(struct.pack("<960h", *([100] * 960)))
        await settle(lambda: native.named("chime") == [("wake",)])
        assert hub._audio.backlog_bytes == 5 * 1920             # the quiet, not the name
        await hub.shutdown()
    run(scenario())


# -- One bad moment does not take the rest down --------------------------------------------------------

def test_a_step_that_fails_does_not_stop_the_loop_or_the_other_steps(tmp_path, native, monkeypatch, caplog):
    """Until 0.16 any error in the once-a-second loop ended it, and every timer with it."""
    async def scenario():
        hub = make(tmp_path, native)
        broken = {"on": True}

        def bad() -> None:
            if broken["on"]:
                raise KeyError("oops")
        monkeypatch.setattr(hub, "_house_tick", bad)
        await hub.boot()
        real_sleep = asyncio.sleep
        monkeypatch.setattr(core_module.asyncio, "sleep", lambda s: real_sleep(0.01 if s == 1 else s))
        hub._add_timer("a1", "Pasta", 0.1 / 60)
        await settle(lambda: native.named("chime"))
        assert native.named("chime")[0] == ("timer",)                   # the timer still rang
        health = hub.health()
        assert health["failing"] == ["house"] and health["beat"] < 1    # and the hub knows something is wrong
        logged = [r for r in caplog.records if "\"house\" failed" in r.getMessage()]
        assert len(logged) == 1                                         # said once, not once a second
        broken["on"] = False
        monkeypatch.setattr(core_module, "STEP_FAILING_S", 0.02)
        await settle(lambda: hub.health()["failing"] == [])
        await hub.shutdown()
    run(scenario())


def test_a_connection_that_stops_with_an_error_starts_again(tmp_path, native, monkeypatch):
    """Until 0.16 it was tried once and then never again until the app restarted."""
    pair(tmp_path, "a1")
    starts = []

    class Broken:
        session = None

        def __init__(self, **kw):
            starts.append(kw["agent_id"])

        def stop(self):
            pass

    async def fails(link, directory):
        raise RuntimeError("something new")

    monkeypatch.setattr(core_module, "AgentLink", Broken)
    monkeypatch.setattr(core_module, "run_link", fails)

    async def scenario():
        hub = make(tmp_path, native)
        clock = [1000.0]
        hub._clock = lambda: clock[0]
        await hub.boot()
        await settle(lambda: native.state()["agents"][0]["status"] == "offline")
        assert starts == ["a1"] and "Trying again" in native.state()["agents"][0]["detail"]
        for wait in (5, 10, 20, 40):                                    # each pause twice the last
            clock[0] += wait - 1
            hub.tick()
            await settle()
            before = len(starts)
            clock[0] += 1.5
            hub.tick()
            await settle(lambda: hub.agents["a1"].retry_at is not None)
            assert len(starts) == before + 1
        hub.agents["a1"].failures = 50
        hub._start_link(hub.agents["a1"])
        await settle(lambda: hub.agents["a1"].retry_at is not None)
        assert hub.agents["a1"].retry_at - clock[0] == core_module.RELINK_S[1]
        hub._unpair("a1")                                               # and an unpaired one is left alone
        clock[0] += 10_000
        before = len(starts)
        hub.tick()
        await settle()
        assert len(starts) == before
        await hub.shutdown()
    run(scenario())


def test_saving_settings_keeps_what_an_assistant_changed_while_the_sheet_was_open(tmp_path, native):
    async def scenario():
        hub = make(tmp_path, native)
        await hub.boot()
        await settle()
        shown = json.loads(json.dumps(native.state()["settings"]))      # the sheet opens
        bob = HubExecutor(hub, "a1").run
        assert (await asyncio.to_thread(bob, "hub.settings.set", {"theme": "dark", "voice_level": 45}))["ok"]
        edited = json.loads(json.dumps(shown))
        edited["call_idle_s"] = 35                                      # the one thing the person changes
        hub.command(json.dumps({"cmd": "save_settings", "settings": edited, "base": shown}))
        await settle(lambda: hub.settings["call_idle_s"] == 35)
        assert (hub.settings["theme"], hub.settings["voice_gain"]) == ("dark", 45)
        await hub.shutdown()
    run(scenario())


def test_the_hub_says_how_it_is_doing(tmp_path, native):
    from hubcore import api

    async def scenario():
        hub = make(tmp_path, native)
        assert hub.health()["beat"] > 1e6 and hub.health()["drawn"] is None      # nothing has run yet
        await hub.boot()
        await settle(lambda: hub.health()["beat"] < 1)
        assert hub.health()["drawn"] is None and hub.health()["failing"] == []
        hub.command('{"cmd": "drawn"}')                                 # the screen, once it has drawn a state
        await settle(lambda: hub.health()["drawn"] is not None)
        assert hub.health()["drawn"] < 1
        await hub.shutdown()
    run(scenario())
    assert api.health() is None                                         # no hub, no health


def test_when_muse_removes_the_device_nothing_of_the_account_stays_on_screen(tmp_path, native):
    pair(tmp_path, "a1")
    pair(tmp_path, "a2")

    async def scenario():
        hub = make(tmp_path, native)
        hub._start_link = lambda agent: None
        await hub.boot()
        for agent_id in ("a1", "a2"):
            hub.agents[agent_id].task = asyncio.create_task(asyncio.Event().wait())
            hub._add_feed(agent_id, "card", f"From {agent_id}", "x", 60)
        config.delete_json(config.PAIRING_FILE, tmp_path / "agents" / "a1")     # as the SDK does
        hub.tick()
        await settle(lambda: native.state()["agents"][0]["status"] == "unpaired")
        assert [item["title"] for item in native.state()["feed"]] == ["From a2"]
        await hub.shutdown()
    run(scenario())


def test_a_headline_opens_in_the_reader_only_if_the_hub_put_it_on_screen(tmp_path, native):
    pair(tmp_path, "a1")

    async def never_ends(**kw):
        kw["view"].ready()
        await asyncio.Event().wait()

    async def scenario():
        hub = make(tmp_path, native, call_runner=never_ends)
        hub._start_link = lambda agent: None
        await hub.boot()
        hub.news = {"items": [
            {"title": "Starship returns", "source": "PBS", "link": "https://pbs.example/a?x=1", "ts": 1, "category": "General"},
            {"title": "No link", "source": "NPR", "link": "", "ts": 0, "category": "General"}],
            "sources": [], "updated": 1, "error": None}

        def tap(link):
            hub.command(json.dumps({"cmd": "open_article", "link": link}))

        tap("https://pbs.example/a?x=1")
        await settle(lambda: native.named("openArticle"))
        assert native.named("openArticle") == [("https://pbs.example/a?x=1", "PBS: Starship returns")]
        for bad in ("https://evil.example/phish", "", None, 5, "file:///data/data/home.musehub/files/settings.json",
                    "javascript:alert(1)", "https://pbs.example/a"):
            tap(bad)
        await settle()
        assert len(native.named("openArticle")) == 1              # nothing the hub did not offer

        # A conversation takes the screen back, and nothing opens during one.
        hub.on_wake("hey bob")
        await settle(lambda: hub.call is not None)
        assert native.named("closeArticle") == [()]
        tap("https://pbs.example/a?x=1")
        await settle()
        assert len(native.named("openArticle")) == 1
        await hub.shutdown()
    run(scenario())


def test_restoring_recommended_feeds_replaces_an_edited_list(tmp_path, native):
    from hubcore import settings as settings_store

    async def scenario():
        hub = make(tmp_path, native)
        await hub.boot()
        hub.settings["news_feeds"] = [{"url": "https://only.example/rss", "category": "Tech"}]
        hub.command('{"cmd": "reset_news_feeds"}')
        await settle(lambda: len(native.state()["settings"]["news_feeds"]) == 17)
        assert native.state()["settings"]["news_feeds"] == settings_store.DEFAULTS["news_feeds"]
        assert json.loads((tmp_path / "settings.json").read_text())["news_feeds"][0]["url"].startswith("https://feeds.npr.org")
        hub.settings["news_feeds"].clear()                         # the stored defaults are a copy, not the original
        assert len(settings_store.DEFAULTS["news_feeds"]) == 17
        await hub.shutdown()
    run(scenario())


def test_a_noisy_room_gates_the_conversation_microphone(tmp_path, native):
    pair(tmp_path, "a1")
    seen = []

    async def runner(**kw):
        seen.append(kw["mic_threshold"])
        kw["view"].ready()
        await asyncio.Event().wait()

    async def scenario():
        hub = make(tmp_path, native, call_runner=runner)
        hub._start_link = lambda agent: None
        await hub.boot()
        for ambient, manual, expected in [(0, 0, 0), (120, 0, 0), (900, 0, 1440), (900, 2500, 2500)]:
            native.ambient = ambient
            hub.settings["mic_threshold"] = manual
            hub.on_wake("hey bob")
            await settle(lambda: len(seen) == len(seen) and hub.call is not None)
            await settle(lambda: seen and seen[-1] == expected)
            hub._end_call()
            await settle(lambda: hub.call is None)
        assert seen == [0, 0, 1440, 2500]
        await hub.shutdown()
    run(scenario())


def test_with_no_location_set_there_is_no_weather_and_a_typed_place_is_looked_up(tmp_path, native, monkeypatch):
    fetched, looked_up = [], []
    monkeypatch.setattr(core_module.feeds, "fetch_weather", lambda place, unit, now: fetched.append(place) or {
        "location": place["name"], "unit": unit, "temp": 61})
    monkeypatch.setattr(core_module.feeds, "geocode", lambda name: looked_up.append(name) or (
        {"name": name, "lat": 40.5, "lon": -90.25} if name == "Ridgeview" else None))

    async def scenario():
        hub = Hub(tmp_path, tmp_path / "import", "America/Chicago", native, fetch_feeds=False)
        await hub.boot()
        await hub._load_weather()
        await settle()
        assert hub.weather is None and fetched == [] and native.state()["weather"] is None
        assert native.state()["settings"]["location"] == {"name": "", "lat": None, "lon": None}
        assert (await asyncio.to_thread(HubExecutor(hub, "a1").run, "hub.status", {}))["payload"][
            "settings"]["location"] == "not set"

        # A place nobody can find: the person is told, and the weather page stays as it is.
        hub._save_settings({**hub.settings, "location": {"name": "Nowhereville", "lat": None, "lon": None}})
        await settle(lambda: "Could not find Nowhereville" in " ".join(native.toasts()))
        await hub._load_weather()
        assert hub.weather is None and fetched == [] and looked_up.count("Nowhereville") >= 2   # tried again later

        # A place that is found is saved with its coordinates, and the weather follows.
        said = await asyncio.to_thread(HubExecutor(hub, "a1").run, "hub.settings.set", {"location": "Ridgeview"})
        assert said["ok"], said
        await settle(lambda: hub.settings["location"]["lat"] == 40.5)
        assert settings_store.load(tmp_path)["location"] == {"name": "Ridgeview", "lat": 40.5, "lon": -90.25}
        await hub._load_weather()
        assert fetched[-1]["lat"] == 40.5 and hub.weather["location"] == "Ridgeview"
        await hub.shutdown()
    run(scenario())
