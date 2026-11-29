"""What an agent may put on the screen beyond plain text: the blocks of a
view, and the buttons and checklists of a card.

Pure validation. An agent describes content; it never supplies markup, styles,
images or links. Everything here is capped, so a confused or hostile agent
cannot hand the screen something it cannot draw.
"""

from __future__ import annotations

import json
import re

MAX_BLOCKS = 12
MAX_TEXT = 600
MAX_STEPS = 30
MAX_CHECKS = 40
MAX_COLUMNS = 6
MAX_ROWS = 20
MAX_FIGURES = 6
MAX_BUTTONS = 4
CARD_BUTTONS = 3
CARD_CHECKS = 12
BLOCK_TYPES = ("heading", "text", "steps", "checklist", "table", "figures", "progress", "buttons", "countdown")


def line(value, limit: int) -> str:
    """One line of plain text, or '' when there is none. Numbers are accepted."""
    if isinstance(value, bool):
        return ""
    if isinstance(value, (int, float)):
        value = f"{value:g}"
    return " ".join(value.split())[:limit] if isinstance(value, str) else ""


def paragraph(value, limit: int = MAX_TEXT) -> str:
    """Plain text that keeps its line breaks."""
    if not isinstance(value, str):
        return ""
    return "\n".join(" ".join(part.split()) for part in value.strip().splitlines())[:limit].strip()


def as_list(value, what: str) -> list:
    """Some models pass a list as JSON text."""
    if isinstance(value, str):
        try:
            value = json.loads(value)
        except ValueError:
            value = None
    if not isinstance(value, list):
        raise ValueError(f"{what} must be a list")
    return value


def _number(value, low: float, high: float):
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not low <= value <= high:
        return None
    return value


def _slug(value, fallback: str, taken: set) -> str:
    text = line(value, 24).lower()
    slug = "".join(ch if ch.isalnum() else "_" for ch in text).strip("_") or fallback
    base, n = slug, 2
    while slug in taken:
        slug, n = f"{base}_{n}", n + 1
    taken.add(slug)
    return slug


def buttons(raw, limit: int = MAX_BUTTONS) -> list[dict]:
    """``[{id, label}]`` from a list of labels or of ``{id, label}`` objects."""
    items, taken = [], set()
    for entry in as_list(raw, "buttons")[:limit]:
        if isinstance(entry, dict):
            label = line(entry.get("label") or entry.get("text"), 24)
            ident = entry.get("id")
        else:
            label, ident = line(entry, 24), None
        if label:
            items.append({"id": _slug(ident or label, f"b{len(items) + 1}", taken), "label": label})
    if not items:
        raise ValueError("buttons needs at least one label")
    return items


def checklist(raw, limit: int = MAX_CHECKS) -> list[dict]:
    """``[{id, text, checked}]`` from a list of strings or of ``{text, checked}`` objects."""
    items, taken = [], set()
    for entry in as_list(raw, "checklist items")[:limit]:
        if isinstance(entry, dict):
            text = line(entry.get("text") or entry.get("label"), 80)
            checked = entry.get("checked") is True
            ident = entry.get("id")
        else:
            text, checked, ident = line(entry, 80), False, None
        if text:
            fallback = f"i{len(items) + 1}"
            items.append({"id": _slug(ident, fallback, taken) if ident else _slug(fallback, fallback, taken),
                          "text": text, "checked": checked})
    if not items:
        raise ValueError("a checklist needs at least one item")
    return items


def _block(raw: dict, now_ms: int) -> dict:
    kind = raw.get("type")
    if kind == "heading":
        text = line(raw.get("text"), 80)
        if not text:
            raise ValueError("a heading block needs text")
        return {"type": kind, "text": text}
    if kind == "text":
        text = paragraph(raw.get("text"))
        if not text:
            raise ValueError("a text block needs text")
        return {"type": kind, "text": text}
    if kind == "steps":
        items = []
        for entry in as_list(raw.get("items"), "steps items")[:MAX_STEPS]:
            if isinstance(entry, dict):
                text, minutes = paragraph(entry.get("text"), 300), _number(entry.get("timer_minutes"), 0.1, 1440)
            else:
                text, minutes = paragraph(entry, 300), None
            if text:
                items.append({"text": text, "timer_minutes": minutes})
        if not items:
            raise ValueError("a steps block needs at least one step")
        current = raw.get("current")
        current = current if isinstance(current, int) and not isinstance(current, bool) else 0
        return {"type": kind, "items": items, "current": min(max(current, 0), len(items) - 1)}
    if kind == "checklist":
        return {"type": kind, "items": checklist(raw.get("items"))}
    if kind == "table":
        columns = [line(cell, 30) for cell in as_list(raw.get("columns"), "table columns")[:MAX_COLUMNS]]
        if not columns:
            raise ValueError("a table block needs columns")
        rows = []
        for row in as_list(raw.get("rows"), "table rows")[:MAX_ROWS]:
            if isinstance(row, list):
                cells = [line(cell, 60) for cell in row[:len(columns)]]
                rows.append(cells + [""] * (len(columns) - len(cells)))
        return {"type": kind, "columns": columns, "rows": rows}
    if kind == "figures":
        items = []
        for entry in as_list(raw.get("items"), "figures items")[:MAX_FIGURES]:
            if isinstance(entry, dict) and line(entry.get("value"), 16):
                items.append({"label": line(entry.get("label"), 30), "value": line(entry.get("value"), 16),
                              "detail": line(entry.get("detail"), 40)})
        if not items:
            raise ValueError("a figures block needs items with a value")
        return {"type": kind, "items": items}
    if kind == "progress":
        value = _number(raw.get("value"), 0, 1)
        if value is None:
            raise ValueError("progress value must be a number from 0 to 1")
        return {"type": kind, "label": line(raw.get("label"), 40), "value": value,
                "detail": line(raw.get("detail"), 40)}
    if kind == "buttons":
        return {"type": kind, "items": buttons(raw.get("items"))}
    if kind == "countdown":
        minutes = _number(raw.get("minutes"), 0.1, 1440)
        if minutes is None:
            raise ValueError("countdown minutes must be a number from 0.1 to 1440")
        return {"type": kind, "label": line(raw.get("label"), 40), "ends": now_ms + int(minutes * 60_000)}
    raise ValueError(f"unknown block type {kind!r}; use one of: {', '.join(BLOCK_TYPES)}")


def blocks(raw, now_ms: int) -> list[dict]:
    """The validated blocks of a view, each with an id. Raises ValueError with a
    message the agent can act on."""
    given = as_list(raw, "blocks")
    if not given:
        raise ValueError("a view needs at least one block")
    if len(given) > MAX_BLOCKS:
        raise ValueError(f"a view holds at most {MAX_BLOCKS} blocks")
    result = []
    for index, entry in enumerate(given, 1):
        if not isinstance(entry, dict):
            raise ValueError(f"block {index} must be an object with a type")
        try:
            block = _block(entry, now_ms)
        except ValueError as exc:
            raise ValueError(f"block {index}: {exc}") from None
        result.append({"id": f"b{index}", **block})
    return result


def summary(view_blocks: list[dict]) -> list[dict]:
    """What an agent needs to know about its view's live state, compactly."""
    out = []
    for block in view_blocks:
        if block["type"] == "steps":
            out.append({"block": block["id"], "type": "steps", "on_step": block["current"] + 1,
                        "of": len(block["items"])})
        elif block["type"] == "checklist":
            out.append({"block": block["id"], "type": "checklist",
                        "checked": [item["text"] for item in block["items"] if item["checked"]],
                        "unchecked": [item["text"] for item in block["items"] if not item["checked"]]})
    return out


# -- The house: devices and scenes an agent lists from its Home Link ---------------------

HOUSE_DEVICES = 40
HOUSE_SCENES = 8
HOUSE_KINDS = ("light", "switch", "plug", "fan", "lock", "thermostat", "blind", "speaker", "tv", "vacuum",
               "sensor", "camera", "other")
HOUSE_STATES = ("on", "off", "locked", "unlocked", "open", "closed", "idle", "running", "unknown", "unavailable")
HOUSE_ACTIONS = ("toggle", "on", "off", "level", "up", "down", "open", "close", "lock", "unlock", "start", "stop")
HOUSE_CAN = {"light": ["toggle"], "switch": ["toggle"], "plug": ["toggle"], "fan": ["toggle"],
             "speaker": ["toggle"], "tv": ["toggle"], "lock": ["lock", "unlock"], "blind": ["open", "close"],
             "thermostat": ["up", "down"], "vacuum": ["start", "stop"], "sensor": [], "camera": [], "other": []}
_HOUSE_ID = re.compile(r"[A-Za-z0-9._:-]{1,64}")


def _house_text(value, key: str, limit: int, where: str, required: bool = False) -> str:
    if value is None or value == "":
        if required:
            raise ValueError(f"{where}: {key} is required")
        return ""
    if isinstance(value, bool) or not isinstance(value, (str, int, float)):
        raise ValueError(f"{where}: {key} must be text")
    text = line(value, 10 ** 6)
    if len(text) > limit:
        raise ValueError(f"{where}: {key} is {len(text)} characters; at most {limit}")
    if required and not text:
        raise ValueError(f"{where}: {key} is required")
    return text


def _house_id(value, where: str) -> str:
    if not isinstance(value, str) or not _HOUSE_ID.fullmatch(value):
        raise ValueError(f"{where}: id must be 1 to 64 characters of letters, digits and . _ : -")
    return value


def _house_choice(value, key: str, choices: tuple, where: str) -> str:
    text = value.strip().lower() if isinstance(value, str) else ""
    if text not in choices:
        raise ValueError(f"{where}: {key} must be one of: " + " ".join(choices))
    return text


def _house_level(value, where: str) -> int:
    if isinstance(value, float) and value.is_integer():
        value = int(value)
    if isinstance(value, bool) or not isinstance(value, int) or not 0 <= value <= 100:
        raise ValueError(f"{where}: level must be a whole number from 0 to 100")
    return value


def house_device(raw, index: int = 0) -> dict:
    """One device as the hub keeps it (without ``updated_ms``). Raises ValueError
    with a message the agent can act on."""
    where = f"device {index}" if index else "device"
    if not isinstance(raw, dict):
        raise ValueError(f"{where} must be an object")
    ident = _house_id(raw.get("id"), where)
    where = f"device {index} ({ident})" if index else f"device {ident}"
    kind = _house_choice(raw.get("kind"), "kind", HOUSE_KINDS, where)
    can = raw.get("can")
    if can is None:
        can = list(HOUSE_CAN[kind])
    else:
        can = as_list(can, f"{where}: can")
        picked = []
        for action in can:
            action = _house_choice(action, "can", HOUSE_ACTIONS, where)
            if action not in picked:
                picked.append(action)
        can = picked
    level = raw.get("level")
    return {"id": ident, "name": _house_text(raw.get("name"), "name", 40, where, True),
            "room": _house_text(raw.get("room"), "room", 30, where), "kind": kind,
            "state": _house_choice(raw.get("state"), "state", HOUSE_STATES, where),
            "value": _house_text(raw.get("value"), "value", 20, where),
            "level": None if level is None else _house_level(level, where), "can": can}


def house_scene(raw, index: int = 0) -> dict:
    where = f"scene {index}" if index else "scene"
    if not isinstance(raw, dict):
        raise ValueError(f"{where} must be an object")
    ident = _house_id(raw.get("id"), where)
    where = f"scene {index} ({ident})" if index else f"scene {ident}"
    return {"id": ident, "name": _house_text(raw.get("name"), "name", 40, where, True)}


def house_listing(devices, scenes) -> tuple[list[dict], list[dict]]:
    """The validated ``hub.house.set`` listing. Nothing is returned unless all of it is good."""
    if devices is None and scenes is None:
        raise ValueError("give devices, scenes or both")
    given = as_list([] if devices is None else devices, "devices")
    if len(given) > HOUSE_DEVICES:
        raise ValueError(f"at most {HOUSE_DEVICES} devices; list the ones people would tap")
    shown = as_list([] if scenes is None else scenes, "scenes")
    if len(shown) > HOUSE_SCENES:
        raise ValueError(f"at most {HOUSE_SCENES} scenes")
    result = []
    for kind, items, make in (("device", given, house_device), ("scene", shown, house_scene)):
        seen, clean = set(), []
        for index, entry in enumerate(items, 1):
            item = make(entry, index)
            if item["id"] in seen:
                raise ValueError(f"{kind} {index}: the id {item['id']} is used twice; ids are unique")
            seen.add(item["id"])
            clean.append(item)
        result.append(clean)
    return result[0], result[1]


def house_change(params: dict) -> dict:
    """The validated fields of ``hub.house.update``: ``id`` and any of state, value, level."""
    ident = _house_id(params.get("id"), "update")
    change = {"id": ident}
    if params.get("state") is not None:
        change["state"] = _house_choice(params["state"], "state", HOUSE_STATES, "update")
    if params.get("value") is not None:
        change["value"] = _house_text(params["value"], "value", 20, "update")
    if params.get("level") is not None:
        change["level"] = _house_level(params["level"], "update")
    return change
