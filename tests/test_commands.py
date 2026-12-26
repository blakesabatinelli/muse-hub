import pytest

from hubcore.commands import GUIDE, MODEL_ID, MODEL_NAME, SPECS, HubExecutor
from musegadget import commands as sdk_commands
from musegadget import device_guide
from musegadget.link_client import DeviceDescription


class Actions:
    def __init__(self):
        self.log = []

    def add_card(self, *args, **extra):
        self.log.append(("card", args, extra) if extra else ("card", args)); return "c1"

    def __getattr__(self, name):                 # every other hub action: record it, echo what arrived
        if name.startswith("_"):
            raise AttributeError(name)

        def action(*args):
            self.log.append((name, args))
            return {"did": name}
        return action

    def clear_cards(self, agent):
        return 2

    def announce(self, agent, text):
        self.log.append(("announce", agent, text)); return {"announced": True, "on_screen": True}

    def set_timer(self, agent, label, minutes):
        self.log.append(("timer", agent, label, minutes)); return "t1"

    def cancel_timers(self, label):
        self.log.append(("cancel", label)); return {"cancelled": 1, "still_running": []}

    def status_for_agent(self, agent):
        return {"timers": []}


def test_the_hub_registers_only_its_own_commands_under_muse_rules():
    executor = HubExecutor(Actions(), "a1")
    specs = executor.specs(node_id="gadget-000001", display_name="Kitchen Hub (Bob)", version="0.1.0",
                           model_id=MODEL_ID, model_name=MODEL_NAME, guide=GUIDE)
    assert set(specs) == set(SPECS)
    assert not any(name.startswith(("system.", "file.", "device.", "link.")) for name in specs)
    for name, spec in specs.items():
        assert sdk_commands._NAME_RE.fullmatch(name) and len(name) <= sdk_commands.MAX_NAME_LEN
        for group in ("required", "optional"):
            for param in spec[group].values():
                assert param["type"] in sdk_commands.PARAM_TYPES and param["description"]
    device_guide.check(GUIDE)
    device = DeviceDescription("gadget-000001", "Kitchen Hub (Bob)", "0.1.0", specs, MODEL_ID, MODEL_NAME, GUIDE)
    assert "device.guide" in device.register_params()["commands_v2"]
    assert "system.run" not in device.register_params()["commands_v2"]


def test_commands_validate_and_reach_the_hub():
    actions = Actions()
    run = HubExecutor(actions, "a2").run
    assert run("hub.card.show", {"title": " Dinner  plan ", "text": "Tacos\nat 6:30"}) == {
        "ok": True, "payload": {"card_id": "c1"}}
    assert actions.log[-1] == ("card", ("a2", "card", "Dinner plan", "Tacos\nat 6:30", 240))
    assert run("hub.timer.set", {"minutes": 8, "label": "Pasta"})["payload"] == {"timer_id": "t1", "label": "Pasta"}
    assert run("hub.timer.set", {"minutes": 0.5})["payload"]["label"] == "Timer"
    assert run("hub.announce", {"text": "Dinner is ready"})["payload"] == {"announced": True, "on_screen": True}
    assert run("hub.card.clear", {})["payload"] == {"removed": 2}
    assert run("hub.timer.cancel", {})["payload"] == {"cancelled": 1, "still_running": []}
    assert run("hub.timer.cancel", {"label": " Pasta "})["ok"] and actions.log[-1] == ("cancel", "Pasta")
    assert run("hub.status", None)["payload"] == {"timers": []}


@pytest.mark.parametrize("command, params", [
    ("hub.card.show", {"title": "", "text": "x"}),
    ("hub.card.show", {"title": "x", "text": "y", "minutes": 0}),
    ("hub.card.show", {"title": "x", "text": "y", "minutes": True}),
    ("hub.timer.set", {"minutes": "8"}),
    ("hub.timer.set", {"minutes": 5000}),
    ("hub.announce", {}),
    ("system.run", {"command": "id"}),
    ("file.read", {"path": "/etc/passwd"}),
])
def test_bad_or_foreign_commands_are_refused(command, params):
    actions = Actions()
    result = HubExecutor(actions, "a1").run(command, params)
    assert result["ok"] is False and result["error"] and not actions.log


def test_the_guide_and_registration_fit_muse_limits_with_every_command():
    assert len(GUIDE.encode()) <= 4096
    assert "\u2014" not in GUIDE and "\u2013" not in GUIDE
    for name in SPECS:
        assert name == "hub.calendar.update" or f"`{name}`" in GUIDE, f"{name} is not in the guide"
    assert not any(word in " ".join(SPECS) for word in ("pair", "token", "wake_phrase", "permission"))


def test_the_new_commands_validate_before_they_reach_the_hub():
    actions = Actions()
    run = HubExecutor(actions, "a1").run
    assert run("hub.card.show", {"title": "Dinner?", "text": "Tacos tonight?", "buttons": ["Yes", "No", "Yes"],
                                 "checklist": '["Eggs", {"text": "Milk", "checked": true}]'})["ok"]
    assert actions.log[-1] == ("card", ("a1", "card", "Dinner?", "Tacos tonight?", 240), {
        "buttons": [{"id": "yes", "label": "Yes"}, {"id": "no", "label": "No"}, {"id": "yes_2", "label": "Yes"}],
        "checklist": [{"id": "i1", "text": "Eggs", "checked": False}, {"id": "i2", "text": "Milk", "checked": True}]})
    assert run("hub.screen.show", {"page": " News "})["ok"] and actions.log[-1] == ("screen_show", ("a1", "news", None))
    assert run("hub.screen.show", {"headline": 3})["ok"] and actions.log[-1] == ("screen_show", ("a1", None, 3))
    assert run("hub.view.show", {"title": "Tacos", "blocks": [{"type": "text", "text": "x"}]})["ok"]
    assert actions.log[-1] == ("view_show", ("a1", "Tacos", [{"type": "text", "text": "x"}], 240, True))
    assert run("hub.tile.set", {"title": "Commute", "value": 24, "refresh_minutes": 30})["ok"]
    assert actions.log[-1] == ("tile_set", ("a1", 1, "Commute", "24", "", 30))
    assert run("hub.tile.clear", {})["ok"] and actions.log[-1] == ("tile_clear", ("a1", None))
    assert run("hub.settings.set", {"theme": "dark", "voice_level": None, "pairing": "x", "agents": []})["ok"]
    assert actions.log[-1] == ("settings_set", ("a1", {"theme": "dark"}))       # only the allow-list gets through
    assert run("hub.conversation.request", {"reason": " Dinner  in 20 "})["ok"]
    assert actions.log[-1] == ("conversation_request", ("a1", "Dinner in 20"))
    assert run("hub.handoff", {"title": "Pickup plan", "text": "Pick up Riley at 4"})["ok"]
    assert actions.log[-1] == ("handoff", ("a1", "Pickup plan", "Pick up Riley at 4"))

    before = len(actions.log)
    for command, params in [
        ("hub.screen.show", {}), ("hub.screen.show", {"headline": 0}), ("hub.screen.show", {"headline": "2"}),
        ("hub.view.show", {"blocks": []}), ("hub.view.show", {"title": "x", "blocks": [], "show": "yes"}),
        ("hub.view.show", {"title": "x", "blocks": [{"type": "text", "text": "x"}], "minutes": 5000}),
        ("hub.tile.set", {"title": "x"}), ("hub.tile.set", {"title": "x", "value": "1", "slot": 3}),
        ("hub.tile.set", {"title": "x", "value": "1", "refresh_minutes": 5}),
        ("hub.conversation.request", {}), ("hub.handoff", {"title": "x"}),
        ("hub.card.show", {"title": "x", "text": "y", "buttons": "not a list"}),
    ]:
        result = run(command, params)
        assert result["ok"] is False and result["error"], (command, params)
    assert len(actions.log) == before
