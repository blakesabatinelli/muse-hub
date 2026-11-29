"""The frameworks the agents design within.

The first version of agent design handed the agents a blank grid and a color
picker. They cannot see the screen, and it showed. Here a design is a set of
choices from things that were designed by hand: a theme (a complete look), a
Home layout (fixed geometry with a slot or two the agent fills), and page
templates. The agent still decides what the hub feels like and what it shows;
it no longer decides where the pixels go.

Everything compiles to the same look and widget grid ``hubcore.design``
validates, so the screen needs to know nothing about frameworks.
"""

from __future__ import annotations

from hubcore import design as design_rules, views

# -- Themes: complete looks -----------------------------------------------------------
# page, ink, accent, then how it is set. Every one passes the legibility checks
# untouched (tests hold that line).

def _theme(page, ink, accent, mood, *, font="sans", weight="light", density="regular", corners="soft",
           backdrop=None, surface=None):
    look = {"colors": {"page": page, "ink": ink, "accent": accent}, "font": font, "clock_weight": weight,
            "density": density, "corners": corners, "motion": "calm"}
    if surface:
        look["colors"]["surface"] = surface
    if backdrop:
        look["backdrop"] = {"kind": backdrop[0], "colors": [backdrop[1]]}
    return {"mood": mood, "look": look}


THEMES = {
    # light
    "linen": _theme("#ECEAE5", "#1A1917", "#0E6A75", "the hub's own calm daytime look, warm paper"),
    "sunday_paper": _theme("#F3EDE2", "#2B2118", "#A8481F", "a slow morning with the newspaper",
                           font="serif", weight="regular", corners="sharp"),
    "greenhouse": _theme("#EEF2EA", "#1E2A1F", "#2A7347", "fresh, green, spring",
                         backdrop=("gradient", "#DDE6D6")),
    "sunrise": _theme("#FBF1E6", "#2A1D14", "#C2551F", "warm early light", corners="round", density="airy",
                      backdrop=("gradient", "#F6DCC6")),
    "coast": _theme("#EAF1F4", "#14232B", "#1B6F8C", "clear, cool, bright day", density="airy"),
    # dark
    "midnight": _theme("#0F1419", "#E8ECF0", "#5CC8FF", "quiet late night", weight="thin"),
    "rainy": _theme("#16202B", "#E9EEF3", "#6CCBFF", "rain on the window", font="serif", corners="round",
                    backdrop=("gradient", "#0C1219")),
    "ember": _theme("#1C1512", "#F3E9E1", "#FF8A4C", "fireside, cozy evening", backdrop=("glow", "#3A1F12")),
    "forest_night": _theme("#111A15", "#E6EFE8", "#6FD08C", "deep green, still", font="serif"),
    "scoreboard": _theme("#14161A", "#F1F2F4", "#FFC53D", "game day, bold and tight", font="condensed",
                         weight="bold", density="compact", corners="sharp"),
    "blackboard": _theme("#000000", "#F2F2F2", "#FFD166", "plain black, nothing extra", font="mono",
                         weight="regular", corners="sharp"),
}

# -- Home layouts: fixed geometry, a slot or two to fill -------------------------------
# (widget, col, row, w, h, extra) on the 12 by 8 grid. A widget name starting with
# "@" is a slot.

def _w(widget, col, row, w, h, **extra):
    return {"widget": widget, "col": col, "row": row, "w": w, "h": h, **extra}


HOME_LAYOUTS = {
    "classic": {"about": "the hub's own Home: big clock, weather, today, lead story", "grid": None, "slots": {}},
    "focus": {
        "about": "a huge clock and little else; calm",
        "grid": [_w("clock", 1, 1, 8, 5), _w("date", 1, 6, 8, 1), _w("timers", 1, 7, 8, 1),
                 _w("weather", 9, 1, 4, 3), _w("@side", 9, 4, 4, 4), _w("headline", 1, 8, 12, 1)],
        "slots": {"side": ("today", ("today", "cards", "tiles", "message"))},
    },
    "family": {
        "about": "the day at a glance: clock, weather by the hour, today's events, cards",
        "grid": [_w("clock", 1, 1, 7, 3), _w("weather", 8, 1, 5, 3, detail="hours"),
                 _w("today", 1, 4, 5, 4), _w("@main", 6, 4, 4, 4), _w("@corner", 10, 4, 3, 2),
                 _w("tiles", 10, 6, 3, 2), _w("headline", 1, 8, 12, 1)],
        "slots": {"main": ("cards", ("cards", "news", "message")),
                  "corner": ("date", ("date", "timers", "message"))},
    },
    "planner": {
        "about": "the week calendar takes the screen; clock and weather down the side",
        "grid": [_w("clock", 1, 1, 4, 2), _w("date", 1, 3, 4, 1), _w("weather", 1, 4, 4, 2),
                 _w("@side", 1, 6, 4, 3), _w("week", 5, 1, 8, 8)],
        "slots": {"side": ("timers", ("timers", "tiles", "cards", "message"))},
    },
    "newsroom": {
        "about": "headlines lead; clock, weather and today down the side",
        "grid": [_w("clock", 1, 1, 5, 2), _w("weather", 1, 3, 5, 2), _w("today", 1, 5, 5, 4),
                 _w("news", 6, 1, 7, 5), _w("@below", 6, 6, 7, 3)],
        "slots": {"below": ("cards", ("cards", "tiles", "timers", "message"))},
    },
    "kitchen": {
        "about": "for cooking: clock, timers and cards up front",
        "grid": [_w("clock", 1, 1, 6, 3), _w("timers", 7, 1, 6, 3), _w("cards", 1, 4, 6, 5),
                 _w("@side", 7, 4, 6, 3), _w("tiles", 7, 7, 6, 2)],
        "slots": {"side": ("today", ("today", "message", "news"))},
    },
    "glance": {
        "about": "a wide clock over the forecast and the day",
        "grid": [_w("clock", 1, 1, 12, 4), _w("weather", 1, 5, 5, 4, detail="days"),
                 _w("today", 6, 5, 4, 4), _w("@side", 10, 5, 3, 4)],
        "slots": {"side": ("tiles", ("tiles", "timers", "cards", "message"))},
    },
}

# -- Page templates ---------------------------------------------------------------------
# "?name" widgets are filled from the page's own content and fall back when it is missing.

PAGE_TEMPLATES = {
    "scoreboard": {
        "about": "big numbers and a countdown; give figures and countdown",
        "grid": [_w("?figures", 1, 1, 7, 3), _w("?countdown", 8, 1, 5, 3), _w("?message", 1, 4, 12, 2),
                 _w("news", 1, 6, 7, 3), _w("today", 8, 6, 5, 3)],
    },
    "briefing": {
        "about": "the day ahead: events, forecast, headlines",
        "grid": [_w("today", 1, 1, 5, 8), _w("weather", 6, 1, 7, 4, detail="days"), _w("news", 6, 5, 7, 4)],
    },
    "plan": {
        "about": "the week with a note beside it; give message",
        "grid": [_w("week", 1, 1, 8, 8), _w("?message", 9, 1, 4, 4), _w("today", 9, 5, 4, 4)],
    },
    "board": {
        "about": "cards beside a table or note; give table or message",
        "grid": [_w("cards", 1, 1, 6, 8), _w("?table", 7, 1, 6, 4), _w("tiles", 7, 5, 6, 2),
                 _w("timers", 7, 7, 6, 2)],
    },
}
CONTENT_FALLBACK = {"figures": "tiles", "countdown": "date", "message": "tiles", "table": "today"}


def look_for(theme: str, accent: str | None) -> dict:
    """The raw look for ``design_rules.look``: a theme, optionally with the agent's accent."""
    if theme not in THEMES:
        raise ValueError("theme must be one of: " + ", ".join(THEMES))
    raw = {**THEMES[theme]["look"], "colors": dict(THEMES[theme]["look"]["colors"])}
    if accent is not None:
        if not isinstance(accent, str) or not design_rules.COLOR.fullmatch(accent.strip()):
            raise ValueError("accent must look like #1A2B3C")
        raw["colors"]["accent"] = accent.strip().upper()
    return raw


def _message(content: dict) -> dict | None:
    message = content.get("message")
    if isinstance(message, str):
        message = {"text": message}
    if not isinstance(message, dict):
        return None
    title, text = views.line(message.get("title"), 60), views.paragraph(message.get("text"), 300)
    return {"title": title, "text": text} if title or text else None


def _fill(kind: str, cell: dict, content: dict, where: str) -> dict:
    """One concrete widget for a chosen slot or content widget."""
    if kind == "message":
        message = _message(content)
        if message is None:
            raise ValueError(f"{where}: choosing message needs message: {{title, text}}")
        return {**cell, "widget": "note", **message}
    return {**cell, "widget": kind}


def home_for(layout: str, slots, content: dict) -> list | None:
    """The raw widget list for ``design_rules.layout``, or None for the hub's own Home."""
    if layout not in HOME_LAYOUTS:
        raise ValueError("layout must be one of: " + ", ".join(HOME_LAYOUTS))
    spec = HOME_LAYOUTS[layout]
    slots = slots if isinstance(slots, dict) else {}
    unknown = [name for name in slots if name not in spec["slots"]]
    if unknown:
        names = ", ".join(spec["slots"]) or "none"
        raise ValueError(f"layout {layout} has no slot {unknown[0]!r}; its slots: {names}")
    if spec["grid"] is None:
        return None
    result = []
    for cell in spec["grid"]:
        if not cell["widget"].startswith("@"):
            result.append(dict(cell))
            continue
        name = cell["widget"][1:]
        default, allowed = spec["slots"][name]
        chosen = slots.get(name, default)
        if chosen not in allowed:
            raise ValueError(f"slot {name} of layout {layout} takes one of: {', '.join(allowed)}")
        result.append(_fill(chosen, cell, content, f"slot {name}"))
    return result


def pages_for(raw) -> list:
    """Raw pages for ``design_rules.pages`` from ``[{title, template, ...content}]``."""
    given = views.as_list(raw, "pages")
    result = []
    for index, entry in enumerate(given, 1):
        if not isinstance(entry, dict):
            raise ValueError(f"page {index} must be an object")
        template = entry.get("template")
        if template not in PAGE_TEMPLATES:
            raise ValueError(f"page {index}: template must be one of: {', '.join(PAGE_TEMPLATES)}")
        grid = []
        for cell in PAGE_TEMPLATES[template]["grid"]:
            if not cell["widget"].startswith("?"):
                grid.append(dict(cell))
                continue
            kind = cell["widget"][1:]
            if kind == "message":
                grid.append(_fill("message", cell, entry, f"page {index}") if _message(entry)
                            else {**cell, "widget": CONTENT_FALLBACK[kind]})
            elif isinstance(entry.get(kind), (dict, list)) and entry[kind]:
                value = entry[kind]
                block = ({"type": "figures", "items": value} if kind == "figures" and isinstance(value, list)
                         else {"type": kind, **value} if isinstance(value, dict) else None)
                if block is None:
                    raise ValueError(f"page {index}: {kind} has the wrong shape")
                grid.append({**cell, "widget": "block", "block": block})
            else:
                grid.append({**cell, "widget": CONTENT_FALLBACK[kind]})
        result.append({"title": entry.get("title"), "layout": grid})
    return result


def catalogue() -> dict:
    """What an agent can choose from, for hub.status."""
    return {
        "themes": {name: theme["mood"] for name, theme in THEMES.items()},
        "layouts": {name: {"about": spec["about"],
                           "slots": {slot: list(allowed) for slot, (_, allowed) in spec["slots"].items()}}
                    for name, spec in HOME_LAYOUTS.items()},
        "page_templates": {name: spec["about"] for name, spec in PAGE_TEMPLATES.items()},
    }
