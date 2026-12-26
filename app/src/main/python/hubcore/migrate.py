"""Move an install made before the agent slots were renamed to the new ids.

The two assistant slots used to be called "bob" and "pepper" inside the hub
(directories, saved settings, designs). They are now the opaque ids "a1" and
"a2", which people never see. This module is the only place that still knows
the old ids. ``run`` is called once as the core starts, before anything reads
state. It is safe to repeat and safe to interrupt:

* saved settings are rewritten first (atomic replace), then designs, then the
  agent directories are renamed (a rename deletes nothing, and a directory is
  only renamed when the new name is free);
* a household that never named its assistants keeps "Bob" and "Pepper", the
  wake phrases "hey bob" and "hey pepper" and the old colors: they are written
  into the saved settings explicitly, because the new defaults differ;
* nothing is ever deleted, pairing data included, and log lines say what was
  moved, never what it contained;
* a pairing made before Meta's SDK kept the device id with the tokens gets that
  id written into it, so an assistant paired with an older hub stays paired.
"""

from __future__ import annotations

import logging
import os
from pathlib import Path

from musegadget import config

from hubcore import settings as settings_store
from hubcore.control import DESIGNS_FILE
from hubcore.pairing_flow import with_node_id

log = logging.getLogger(__name__)

LEGACY_SLOTS = {"bob": "a1", "pepper": "a2"}
# What a slot showed when nobody had changed it: name, wake phrase, color.
_OLD_DEFAULTS = {"bob": ("Bob", "hey bob", "#2F6FED"), "pepper": ("Pepper", "hey pepper", "#E5484D")}


def run(files_dir) -> list[str]:
    """Migrate ``files_dir`` in place. Returns what was done, one line per thing (empty when nothing)."""
    files = Path(files_dir)
    done: list[str] = []
    legacy_dirs = {old for old in LEGACY_SLOTS if (files / "agents" / old).is_dir()}
    # The order matters: the settings go first because they are how a hub that never saved any is
    # recognised as an old one (its old directories are still there); the directories go last.
    try:
        done += _settings(files, legacy_dirs)
        done += _designs(files)
        done += _directories(files)
        done += _pairings(files)
    except (OSError, ValueError) as exc:
        log.warning("migration to the new agent ids stopped (%s); it is tried again at the next start",
                    type(exc).__name__)
    for line in done:
        log.info("migrated: %s", line)
    return done


def import_source(import_dir, agent_id: str) -> Path:
    """Where "Import pairing" looks for this agent's files: ``import/<id>``, or the folder an older
    README named (``import/bob``) when that is the one that exists."""
    base = Path(import_dir)
    current = base / agent_id
    if current.exists():
        return current
    for old, slot in LEGACY_SLOTS.items():
        if slot == agent_id and (base / old).exists():
            return base / old
    return current


# -- Settings --------------------------------------------------------------------------------------

def _settings(files: Path, legacy_dirs: set[str]) -> list[str]:
    raw = config.load_json(settings_store.SETTINGS_FILE, files)
    given = raw.get("agents") if isinstance(raw, dict) and isinstance(raw.get("agents"), list) else []
    entries = {a.get("id"): a for a in given if isinstance(a, dict)}
    moved, done = [], []
    for old, new in LEGACY_SLOTS.items():
        # A slot is old when its id or its directory is still the old one and the new id is not saved yet.
        if old not in entries and not (old in legacy_dirs and new not in entries):
            continue
        legacy = entries.pop(old, None)
        source = entries.get(new) or legacy or {}
        entry = {key: value for key, value in source.items() if key != "id"}
        entry["id"] = new
        name, wake, color = _OLD_DEFAULTS[old]
        explicit = []
        if not (isinstance(source.get("name"), str) and source["name"].strip()):
            entry["name"] = name
            explicit.append("name")
        if not settings_store.clean_wake(source.get("wake"), []):
            entry["wake"] = [wake]
            explicit.append("wake phrase")
        if not (isinstance(source.get("color"), str) and settings_store._COLOR.fullmatch(source["color"])):
            entry["color"] = color
            explicit.append("color")
        entries[new] = entry
        moved.append(f"{old} -> {new}")
        if explicit:
            done.append(f"settings.json: wrote the old default {', '.join(explicit)} for {new} explicitly")
    if not moved:
        return []
    settings_store.save(files, {**(raw or {}), "agents": list(entries.values())})
    return ["settings.json: agent ids " + ", ".join(moved), *done]


# -- Designs ---------------------------------------------------------------------------------------

def _map_widgets(widgets) -> int:
    count = 0
    for widget in widgets if isinstance(widgets, list) else []:
        options = widget.get("options") if isinstance(widget, dict) else None
        if isinstance(options, dict) and options.get("agent") in LEGACY_SLOTS:
            options["agent"] = LEGACY_SLOTS[options["agent"]]
            count += 1
    return count


def _map_design(entry) -> int:
    """Rewrite the agent ids one saved design holds: its author and the agent a cards widget follows."""
    if not isinstance(entry, dict):
        return 0
    count = 0
    if entry.get("by") in LEGACY_SLOTS:
        entry["by"] = LEGACY_SLOTS[entry["by"]]
        count += 1
    count += _map_widgets(entry.get("home"))
    for page in entry.get("pages") if isinstance(entry.get("pages"), list) else []:
        count += _map_widgets(page.get("layout") if isinstance(page, dict) else None)
    return count


def _designs(files: Path) -> list[str]:
    kept = config.load_json(DESIGNS_FILE, files)
    if not kept:
        return []
    count = _map_design(kept.get("current"))
    for entry in kept.get("history") if isinstance(kept.get("history"), list) else []:
        count += _map_design(entry)
    if not count:
        return []
    config.save_json(DESIGNS_FILE, kept, files)
    return [f"{DESIGNS_FILE}: {count} agent id(s) mapped"]


# -- Agent directories -----------------------------------------------------------------------------

def _directories(files: Path) -> list[str]:
    agents, done = files / "agents", []
    for old, new in LEGACY_SLOTS.items():
        source, target = agents / old, agents / new
        if not source.is_dir():
            continue
        if target.exists():
            if target.is_dir() and not any(target.iterdir()):
                target.rmdir()                    # an empty folder is in the way, nothing in it to lose
            else:
                log.warning("agents/%s and agents/%s both exist; left both alone", old, new)
                continue
        os.rename(source, target)
        done.append(f"agents/{old} -> agents/{new}")
    return done


# -- Pairings --------------------------------------------------------------------------------------

def _pairings(files: Path) -> list[str]:
    done = []
    for slot in settings_store.AGENT_IDS:
        directory = files / "agents" / slot
        saved = config.load_json(config.PAIRING_FILE, directory)
        named = with_node_id(saved, config.load_json(config.IDENTITY_FILE, directory))
        if named is not saved:
            config.save_json(config.PAIRING_FILE, named, directory)
            done.append(f"agents/{slot}: the pairing now names its device id")
    return done
