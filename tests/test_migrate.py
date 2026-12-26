"""An install made before the agent slots were renamed (bob, pepper -> a1, a2), and a fresh one."""

import json
import logging
import time


from hubcore import core as core_module, migrate, settings
from hubcore.core import Hub
from musegadget import config
from test_core import make, run, settle

OLD = {"bob": "a1", "pepper": "a2"}
STAMP = int(time.time() * 1000)
LOOK = {"vars": {}, "corners": "round"}


def widgets(agent):
    return [{"id": "w1", "widget": "cards", "col": 1, "row": 1, "w": 6, "h": 8, "options": {"agent": agent}},
            {"id": "w2", "widget": "clock", "col": 7, "row": 1, "w": 6, "h": 3, "options": {"seconds": False}}]


def design(ident, by, name):
    return {"id": ident, "by": by, "name": name, "note": "", "ts": 1, "framework": True, "theme": "rainy",
            "layout": "classic", "look": LOOK, "home": widgets(by),
            "pages": [{"id": "p1", "title": "Game day", "layout": widgets("bob" if by == "pepper" else "pepper")}]}


def old_install(root, saved=None, only=("bob", "pepper")):
    """Everything an older hub kept on disk, under the old ids."""
    for old in only:
        folder = root / "agents" / old
        config.save_json(config.IDENTITY_FILE, {"mac": "02:00:00:00:00:0" + ("1" if old == "bob" else "2")}, folder)
        config.save_json(config.PAIRING_FILE, {"access_token": f"dev-{old}", "refresh_token": "ref",
                                               "noise_host": "noise.example",
                                               "access_token_saved_at": int(time.time())}, folder)
        (folder / config.SDK_TOKEN_FILE).write_text("mgst_" + "A" * 43 + "\n")
        config.save_json("hub_chat.json", {"session_id": f"chat-{old}", "created": True, "sync_id": f"sync-{old}"},
                         folder)
        config.save_json("calendar.json", {"events": [{"title": f"Event {old}", "start": STAMP, "end": STAMP + 60_000,
                                                      "all_day": False, "calendar": "", "location": ""}],
                                           "updated": STAMP, "no_access": False}, folder)
        config.save_json("tiles.json", {"tiles": [{"slot": 1, "title": f"Tile {old}", "value": "1", "detail": "",
                                                   "updated": STAMP, "refresh_minutes": 0}]}, folder)
        from hubcore import views
        lamp = views.house_device({"id": f"lamp-{old}", "name": f"Lamp {old}", "kind": "light", "state": "on"})
        config.save_json("house.json", {"devices": [{**lamp, "updated_ms": STAMP}], "scenes": []}, folder)
    if saved is not None:
        (root / "settings.json").write_text(json.dumps(saved))
    config.save_json("designs.json", {"current": design("d2", "bob", "Rainy evening"),
                                      "history": [design("d1", "pepper", "Sunny")]}, root)
    config.save_json("live_notes.json", {"announced": "abc1234", "undone": ""}, root)


def tree(root):
    """Every file under root, as relative path -> bytes."""
    return {str(p.relative_to(root)): p.read_bytes() for p in sorted(root.rglob("*")) if p.is_file()}


def boot(tmp_path, native):
    async def scenario():
        hub = Hub(tmp_path, tmp_path / "import", "America/Chicago", native, fetch_feeds=False)
        hub._start_link = lambda agent: None
        await hub.boot()
        await settle()
        state = native.state()
        await hub.shutdown()
        return hub, state
    return run(scenario())


# -- A fresh install ---------------------------------------------------------------------------------

def test_a_fresh_install_has_nothing_to_migrate_and_starts_with_the_new_defaults(tmp_path, native):
    assert migrate.run(tmp_path) == []
    assert list(tmp_path.iterdir()) == []                      # it did not even create settings
    hub, state = boot(tmp_path, native)
    assert [(a["id"], a["name"], a["wake"], a["color"], a["status"]) for a in state["agents"]] == [
        ("a1", "Assistant", ["hey assistant"], "#0E5A6B", "unpaired"),
        ("a2", "Second assistant", ["hey second assistant"], "#B4532A", "unpaired")]
    assert native.named("wakePhrases") == [(json.dumps(["hey assistant", "hey second assistant"]),)]
    assert state["settings"]["location"] == {"name": "", "lat": None, "lon": None} and state["weather"] is None
    assert sorted(p.name for p in (tmp_path / "agents").iterdir()) == ["a1", "a2"]


# -- An old install ----------------------------------------------------------------------------------

def test_an_old_install_that_never_named_its_assistants_keeps_bob_and_pepper(tmp_path, native):
    old_install(tmp_path)                                       # no settings.json at all
    hub, state = boot(tmp_path, native)
    assert [(a["id"], a["name"], a["wake"], a["color"]) for a in state["agents"]] == [
        ("a1", "Bob", ["hey bob"], "#2F6FED"), ("a2", "Pepper", ["hey pepper"], "#E5484D")]
    assert native.named("wakePhrases") == [(json.dumps(["hey bob", "hey pepper"]),)]
    saved = json.loads((tmp_path / "settings.json").read_text())
    assert [(a["id"], a["name"], a["wake"], a["color"]) for a in saved["agents"]] == [
        ("a1", "Bob", ["hey bob"], "#2F6FED"), ("a2", "Pepper", ["hey pepper"], "#E5484D")]
    assert "timezone" not in saved                              # the tablet's own zone still applies
    assert hub.settings["timezone"] == "America/Chicago"


def test_settings_saved_without_names_get_the_old_defaults_written_explicitly(tmp_path, native):
    old_install(tmp_path, saved={"agents": [{"id": "bob", "calendar": False, "permissions": {"camera": True}},
                                            {"id": "pepper", "color": "#112233"}], "unit": "C"})
    hub, state = boot(tmp_path, native)
    bob, pepper = state["agents"][:2]
    assert (bob["id"], bob["name"], bob["wake"], bob["color"], bob["calendar"]["enabled"]) == (
        "a1", "Bob", ["hey bob"], "#2F6FED", False)
    assert bob["permissions"]["camera"] is True
    assert (pepper["id"], pepper["name"], pepper["wake"], pepper["color"]) == ("a2", "Pepper", ["hey pepper"], "#112233")
    assert state["settings"]["unit"] == "C"


def test_an_old_install_with_customised_names_keeps_them(tmp_path, native):
    old_install(tmp_path, saved={"agents": [
        {"id": "bob", "name": "Robert", "wake": ["hey robert", "robert"], "color": "#010203", "calendar": True},
        {"id": "pepper", "name": "Pep", "wake": ["hey pep"], "color": "#040506", "calendar": True}]})
    hub, state = boot(tmp_path, native)
    assert [(a["id"], a["name"], a["wake"], a["color"]) for a in state["agents"]] == [
        ("a1", "Robert", ["hey robert", "robert"], "#010203"), ("a2", "Pep", ["hey pep"], "#040506")]


def test_every_persisted_file_follows_its_agent_to_the_new_id(tmp_path, native, caplog):
    old_install(tmp_path, saved={"agents": [{"id": "bob", "name": "Robert"}, {"id": "pepper", "name": "Pep"}]})
    before = tree(tmp_path)
    caplog.set_level(logging.INFO, logger="hubcore.migrate")
    done = migrate.run(tmp_path)
    after = tree(tmp_path)
    # Everything under the agent folders is byte for byte what it was, now under the new ids ...
    for old, new in OLD.items():
        moved = {name.replace(f"agents/{old}/", ""): data for name, data in before.items()
                 if name.startswith(f"agents/{old}/")}
        assert sorted(moved) == [".musegadget-state", "calendar.json", "house.json", "hub_chat.json", "identity.json",
                                 "pairing.json", "sdk_token", "tiles.json"]
        now = {name.replace(f"agents/{new}/", ""): data for name, data in after.items()
               if name.startswith(f"agents/{new}/")}
        # All but the pairing, which gained the device id its tokens were issued for and lost nothing.
        was, is_ = json.loads(moved.pop("pairing.json")), json.loads(now.pop("pairing.json"))
        assert is_ == {**was, "node_id": "homelink-00000" + ("1" if old == "bob" else "2")}
        assert now == moved
    assert not any(name.startswith(("agents/bob", "agents/pepper")) for name in after)
    assert after["live_notes.json"] == before["live_notes.json"]              # keeps no agent ids
    saved = json.loads(after["settings.json"])
    assert [(a["id"], a["name"]) for a in saved["agents"]] == [("a1", "Robert"), ("a2", "Pep")]
    kept = json.loads(after["designs.json"])
    assert kept["current"]["by"] == "a1" and kept["history"][0]["by"] == "a2"
    assert [w["options"].get("agent") for w in kept["current"]["home"]] == ["a1", None]
    assert [w["options"].get("agent") for w in kept["current"]["pages"][0]["layout"]] == ["a2", None]
    assert [w["options"].get("agent") for w in kept["history"][0]["pages"][0]["layout"]] == ["a1", None]
    assert "bob" not in after["designs.json"].decode() and "pepper" not in after["designs.json"].decode()
    # One line per thing, none with contents.
    lines = [r.getMessage() for r in caplog.records]
    assert lines == ["migrated: " + line for line in done] and len(done) == len(set(done))
    assert any("agents/bob -> agents/a1" in line for line in lines) and any("designs.json" in line for line in lines)
    assert not any(word in " ".join(lines) for word in ("Robert", "Pep", "mgst_", "dev-bob", "Rainy"))


def test_the_hub_after_migration_still_has_each_agents_pairing_chat_calendar_tiles_house_and_designs(tmp_path, native):
    old_install(tmp_path, saved={"agents": [{"id": "bob", "name": "Robert"}, {"id": "pepper", "name": "Pep"}]})
    hub, state = boot(tmp_path, native)
    assert [(a["id"], a["has_token"], a["chat"], a["calendar"]["count"]) for a in state["agents"]] == [
        ("a1", True, "dedicated", 1), ("a2", True, "dedicated", 1)]
    assert hub.agents["a1"].paired and hub.agents["a2"].paired
    assert hub.agents["a1"].chat_id == "chat-bob" and hub.agents["a2"].sync_chat_id == "sync-pepper"
    assert [(t["agent"], t["title"]) for t in state["tiles"]] == [("a1", "Tile bob"), ("a2", "Tile pepper")]
    assert sorted((d["agent"], d["id"]) for d in state["house"]["devices"]) == [("a1", "lamp-bob"), ("a2", "lamp-pepper")]
    assert state["design"]["by"] == "a1" and [e["by"] for e in state["design_history"]] == ["a2"]
    assert hub.agents["a1"].identity.mac.endswith(":01") and hub.agents["a2"].identity.mac.endswith(":02")


def test_a_second_run_changes_nothing_and_says_nothing(tmp_path, native, caplog):
    old_install(tmp_path)
    assert migrate.run(tmp_path)
    once = tree(tmp_path)
    caplog.set_level(logging.INFO, logger="hubcore.migrate")
    assert migrate.run(tmp_path) == [] and migrate.run(tmp_path) == []
    assert tree(tmp_path) == once and caplog.records == []
    boot(tmp_path, native)                                      # booting runs it a third time
    assert {k: v for k, v in tree(tmp_path).items() if k.startswith("agents/")} == {
        k: v for k, v in once.items() if k.startswith("agents/")}


# -- Interrupted ---------------------------------------------------------------------------------------

def test_a_migration_interrupted_between_the_two_renames_finishes_the_next_time(tmp_path, native):
    old_install(tmp_path, saved={"agents": [{"id": "bob", "name": "Robert"}, {"id": "pepper", "name": "Pep"}]})
    before = tree(tmp_path / "agents" / "pepper")
    (tmp_path / "agents" / "bob").rename(tmp_path / "agents" / "a1")           # all that got done
    migrate.run(tmp_path)
    after = tree(tmp_path / "agents" / "a2")
    assert json.loads(after.pop("pairing.json"))["access_token"] == json.loads(before.pop("pairing.json"))["access_token"]
    assert after == before and not (tmp_path / "agents" / "pepper").exists()
    assert migrate.run(tmp_path) == []


def test_a_migration_interrupted_after_the_settings_still_moves_the_folders(tmp_path):
    old_install(tmp_path)
    settings.save(tmp_path, {"agents": [{"id": "a1", "name": "Bob", "wake": ["hey bob"], "color": "#2F6FED"},
                                        {"id": "a2", "name": "Pepper", "wake": ["hey pepper"], "color": "#E5484D"}]})
    done = migrate.run(tmp_path)
    assert not any(line.startswith("settings.json") for line in done)         # nothing left to do there
    assert [line for line in done if "->" in line] == ["agents/bob -> agents/a1", "agents/pepper -> agents/a2"]
    assert (tmp_path / "agents" / "a1" / "pairing.json").exists() and (tmp_path / "agents" / "a2").is_dir()
    assert [a["name"] for a in settings.load(tmp_path)["agents"]] == ["Bob", "Pepper"]


def test_the_settings_are_written_before_any_folder_moves(tmp_path, monkeypatch):
    """If the folder renames fail, an old hub still has its names: the next start tries again."""
    old_install(tmp_path)
    monkeypatch.setattr(migrate.os, "rename", lambda *a: (_ for _ in ()).throw(OSError("disk")))
    migrate.run(tmp_path)
    assert (tmp_path / "agents" / "bob" / "pairing.json").exists() and not (tmp_path / "agents" / "a1").exists()
    assert [a["name"] for a in settings.load(tmp_path)["agents"]] == ["Bob", "Pepper"]
    monkeypatch.undo()
    migrate.run(tmp_path)
    assert (tmp_path / "agents" / "a1" / "pairing.json").exists()


def test_when_both_the_old_and_the_new_folder_hold_files_both_are_left_alone(tmp_path, caplog):
    old_install(tmp_path, only=("bob",))
    config.save_json(config.PAIRING_FILE, {"access_token": "newer"}, tmp_path / "agents" / "a1")
    caplog.set_level(logging.WARNING, logger="hubcore.migrate")
    migrate.run(tmp_path)
    assert config.load_json(config.PAIRING_FILE, tmp_path / "agents" / "a1") == {"access_token": "newer"}
    assert config.load_json(config.PAIRING_FILE, tmp_path / "agents" / "bob")["access_token"] == "dev-bob"
    assert any("both exist" in r.getMessage() for r in caplog.records)


def test_an_empty_new_folder_does_not_stop_the_move(tmp_path):
    old_install(tmp_path, only=("bob",))
    (tmp_path / "agents" / "a1").mkdir()
    migrate.run(tmp_path)
    assert (tmp_path / "agents" / "a1" / "pairing.json").exists() and not (tmp_path / "agents" / "bob").exists()


def test_a_hub_with_one_old_slot_and_nothing_else_migrates_just_that_one(tmp_path):
    old_install(tmp_path, only=("pepper",))
    migrate.run(tmp_path)
    assert (tmp_path / "agents" / "a2" / "pairing.json").exists() and not (tmp_path / "agents" / "a1").exists()
    names = [a["name"] for a in settings.load(tmp_path)["agents"]]
    assert names == ["Assistant", "Pepper"]            # no bob folder: the first slot never was an old one


# -- Pairings from before the SDK kept the device id ---------------------------------------------------

def test_an_assistant_paired_with_an_older_hub_stays_paired(tmp_path, native):
    """Meta's current SDK will not use a pairing that does not name its device id. Nobody should have to
    pair again for that: every older pairing was made under the same rule, from the hub's own address."""
    folder = tmp_path / "agents" / "a1"
    config.save_json(config.IDENTITY_FILE, {"mac": "02:00:00:ab:cd:ef"}, folder)
    old = {"access_token": "dev", "refresh_token": "ref", "username": "sam", "access_token_saved_at": 5}
    config.save_json(config.PAIRING_FILE, old, folder)
    assert config.pairing_state(folder)[0] == config.INVALID                # what the SDK makes of it
    assert migrate.run(tmp_path) == ["agents/a1: the pairing now names its device id"]
    state, pairing = config.pairing_state(folder)
    assert state == config.VALID and pairing == {**old, "node_id": "homelink-abcdef"}
    assert migrate.run(tmp_path) == []
    hub, _ = boot(tmp_path, native)
    assert hub.agents["a1"].identity.node_id == "homelink-abcdef"           # the id Muse knows it by


def test_a_pairing_the_hub_cannot_name_or_that_is_already_named_is_left_alone(tmp_path):
    named = {"access_token": "a", "refresh_token": "r", "node_id": "gadget-123456"}
    config.save_json(config.IDENTITY_FILE, {"mac": "02:00:00:00:00:01"}, tmp_path / "agents" / "a1")
    config.save_json(config.PAIRING_FILE, named, tmp_path / "agents" / "a1")
    config.save_json(config.PAIRING_FILE, {"access_token": "a", "refresh_token": "r"}, tmp_path / "agents" / "a2")
    before = tree(tmp_path)
    assert migrate.run(tmp_path) == [] and tree(tmp_path) == before          # no address to go by for the second


# -- "Import pairing" ---------------------------------------------------------------------------------

def put_import(folder, mac="02:00:00:00:00:09"):
    config.save_json(config.IDENTITY_FILE, {"mac": mac}, folder)
    config.save_json(config.PAIRING_FILE, {"access_token": "a", "refresh_token": "r"}, folder)


def test_import_pairing_accepts_a_folder_under_the_old_names(tmp_path, native):
    put_import(tmp_path / "import" / "bob")

    async def scenario():
        hub = make(tmp_path, native)
        hub._start_link = lambda agent: None
        await hub.boot()
        hub._import_pairing("a1")
        await settle()
        hub._import_pairing("a2")                                # nothing for the second slot
        await settle()
        assert hub.agents["a1"].paired and hub.agents["a1"].identity.mac == "02:00:00:00:00:09"
        assert not hub.agents["a2"].paired
        assert not (tmp_path / "import" / "bob").exists()        # imported files are removed, as before
        assert "Imported the pairing for Bob." in native.toasts()
        assert "a2" in native.toasts()[-1]                       # tells where to put the files
        await hub.shutdown()
    run(scenario())


def test_the_new_import_folder_wins_over_an_old_one(tmp_path):
    put_import(tmp_path / "import" / "bob")
    put_import(tmp_path / "import" / "a1", mac="02:00:00:00:00:0a")
    assert migrate.import_source(tmp_path / "import", "a1") == tmp_path / "import" / "a1"
    assert migrate.import_source(tmp_path / "import", "a2") == tmp_path / "import" / "a2"
    (tmp_path / "import" / "a1").rename(tmp_path / "import" / "gone")
    assert migrate.import_source(tmp_path / "import", "a1") == tmp_path / "import" / "bob"


# -- Nothing but this module knows the old ids -----------------------------------------------------------

def test_no_other_core_module_names_the_old_ids():
    from pathlib import Path
    root = Path(core_module.__file__).parent
    allowed = {"migrate.py"}
    offenders = [p.name for p in root.glob("*.py") if p.name not in allowed
                 and any(word in p.read_text().lower() for word in ("bob", "pepper"))]
    assert offenders == [] and settings.AGENT_IDS == ("a1", "a2")
