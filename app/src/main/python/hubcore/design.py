"""The hub's look and layout, as an agent may design them.

An agent describes a design: a palette, a typeface family, how dense and how
rounded things are, and which of the hub's widgets go where on Home and on
pages of its own. It never supplies markup, styles, images or script. This
module turns that description into something the screen can apply blindly,
or refuses it with a message the agent can act on.

The agents cannot see the screen, so legibility is not left to them: colors
that would be hard to read are corrected here and the corrections reported
back, along with what was built.
"""

from __future__ import annotations

import re

from hubcore import settings as settings_store
from hubcore import views

COLOR = re.compile(r"#[0-9a-fA-F]{6}")
FONTS = {"sans": '"Amazon Ember", system-ui, Roboto, "Helvetica Neue", Arial, sans-serif',
         "serif": 'Georgia, "Noto Serif", "Droid Serif", serif',
         "mono": '"Roboto Mono", "Droid Sans Mono", monospace',
         "condensed": '"Roboto Condensed", sans-serif-condensed, "Arial Narrow", sans-serif'}
CLOCK_WEIGHTS = {"thin": 200, "light": 300, "regular": 400, "bold": 700}
DENSITIES = ("airy", "regular", "compact")
CORNERS = ("sharp", "soft", "round")
MOTIONS = ("none", "calm", "lively")
BACKDROPS = ("none", "gradient", "glow")
SCALE = (0.9, 1.15)

COLUMNS, ROWS = 12, 8
MAX_WIDGETS = 12
MAX_PAGES = 3
# widget -> (minimum width, minimum height) in grid cells
WIDGETS = {
    "clock": (4, 2), "date": (3, 1), "weather": (3, 2), "today": (3, 2), "week": (6, 4),
    "cards": (3, 2), "timers": (3, 1), "tiles": (3, 1), "headline": (4, 1), "news": (4, 2),
    "note": (2, 1), "block": (3, 2),
}
WEATHER_DETAIL = ("now", "hours", "days")
INK_ON_PAGE = 7.0           # body text against the page: WCAG AAA
ACCENT_ON_PAGE = 3.0        # controls and marks
SOFT_INK_ON_PAGE = 4.5      # secondary text


# -- Color ------------------------------------------------------------------------

def _rgb(color: str) -> tuple[int, int, int]:
    return int(color[1:3], 16), int(color[3:5], 16), int(color[5:7], 16)


def _hex(rgb) -> str:
    return "#" + "".join(f"{max(0, min(255, round(channel))):02X}" for channel in rgb)


def mix(a: str, b: str, amount: float) -> str:
    """``amount`` of the way from ``a`` to ``b``."""
    return _hex(x + (y - x) * amount for x, y in zip(_rgb(a), _rgb(b)))


def luminance(color: str) -> float:
    def channel(value: int) -> float:
        value = value / 255
        return value / 12.92 if value <= 0.03928 else ((value + 0.055) / 1.055) ** 2.4
    r, g, b = (channel(value) for value in _rgb(color))
    return 0.2126 * r + 0.7152 * g + 0.0722 * b


def contrast(a: str, b: str) -> float:
    high, low = sorted((luminance(a), luminance(b)), reverse=True)
    return (high + 0.05) / (low + 0.05)


def readable(color: str, against: list[str], ratio: float) -> str:
    """``color``, moved toward black or white only as far as it takes to reach
    ``ratio`` against every color in ``against``."""
    def worst(candidate: str) -> float:
        return min(contrast(candidate, other) for other in against)

    if worst(color) >= ratio:
        return color
    best = color
    for pole in ("#000000", "#FFFFFF"):
        for step in range(1, 21):
            candidate = mix(color, pole, step / 20)
            if worst(candidate) >= ratio:
                if best == color or contrast(candidate, color) < contrast(best, color):
                    best = candidate
                break
    if best == color:       # nothing reaches it (a mid-grey page): take the stronger pole
        best = max(("#000000", "#FFFFFF"), key=worst)
    return best


def _color(raw: dict, key: str, required: bool = False) -> str | None:
    value = raw.get(key)
    if value is None and not required:
        return None
    if not isinstance(value, str) or not COLOR.fullmatch(value.strip()):
        raise ValueError(f"colors.{key} must look like #1A2B3C")
    return value.strip().upper()


def _choice(raw: dict, key: str, allowed, default):
    value = raw.get(key)
    if value is None:
        return default
    if not isinstance(value, str) or value.strip().lower() not in allowed:
        raise ValueError(f"{key} must be one of: {', '.join(allowed)}")
    return value.strip().lower()


def look(raw) -> tuple[dict, list[str]]:
    """``({vars, base, font, clock_weight, scale, density, corners, motion, backdrop}, notes)``.

    ``vars`` maps CSS custom properties to values, complete for whatever the
    design changes; ``base`` is ``"light"``, ``"dark"`` or ``None`` (follow the
    hub's own theme) and says which stock palette fills in the rest.
    """
    if not isinstance(raw, dict):
        raise ValueError("look must be an object")
    notes: list[str] = []
    css: dict[str, str] = {}
    base = None
    backdrop = {"kind": _choice(raw.get("backdrop") if isinstance(raw.get("backdrop"), dict) else {},
                                "kind", BACKDROPS, "none"), "colors": []}
    colors = raw.get("colors")
    if colors is not None:
        if not isinstance(colors, dict):
            raise ValueError("colors must be an object with page, ink and accent")
        page, ink, accent = (_color(colors, key, True) for key in ("page", "ink", "accent"))
        base = "light" if luminance(page) > 0.35 else "dark"
        pole = "#FFFFFF" if base == "light" else "#000000"
        behind = [page]
        if backdrop["kind"] != "none":
            given = raw["backdrop"].get("colors")
            given = [c.strip().upper() for c in given if isinstance(c, str) and COLOR.fullmatch(c.strip())][:2] \
                if isinstance(given, list) else []
            # A backdrop sits behind everything, so text has to hold up against all of it.
            # Keep it on the page's side of the light/dark line.
            kept = [c for c in given if (luminance(c) > 0.35) == (base == "light")]
            if len(kept) < len(given):
                notes.append("dropped backdrop colors on the wrong side of light/dark for this page")
            backdrop["colors"] = kept or [mix(page, accent, 0.18)]
            behind += backdrop["colors"]
        surface = _color(colors, "surface") or mix(page, pole, 0.55 if base == "light" else 0.0)
        if base == "dark" and not colors.get("surface"):
            surface = mix(page, "#FFFFFF", 0.06)
        behind.append(surface)
        for name, wanted, ratio in (("ink", ink, INK_ON_PAGE), ("accent", accent, ACCENT_ON_PAGE)):
            fixed = readable(wanted, behind, ratio)
            if fixed != wanted:
                notes.append(f"{name} changed from {wanted} to {fixed} so it can be read on the page")
            if name == "ink":
                ink = fixed
            else:
                accent = fixed
        ink_2 = readable(mix(ink, page, 0.25), behind, SOFT_INK_ON_PAGE)
        ink_3 = readable(mix(ink, page, 0.42), behind, SOFT_INK_ON_PAGE)
        on_accent = max(("#FFFFFF", "#000000"), key=lambda c: contrast(c, accent))
        r, g, b = _rgb(accent)
        ir, ig, ib = _rgb(ink)
        css.update({
            "--page": page, "--surface": surface,
            "--surface-raised": mix(surface, "#FFFFFF", 0.5 if base == "light" else 0.05),
            "--well": mix(page, ink, 0.08), "--field": mix(surface, "#FFFFFF", 0.5 if base == "light" else 0.04),
            "--ink": ink, "--ink-2": ink_2, "--ink-3": ink_3,
            "--hairline": mix(page, ink, 0.14), "--hairline-2": mix(page, ink, 0.3),
            "--accent": accent, "--accent-rgb": f"{r}, {g}, {b}", "--on-accent": on_accent,
            "--press": f"rgba({ir}, {ig}, {ib}, .07)",
            "--toast-bg": ink, "--toast-ink": page, "--idle": ink_3,
        })
    elif backdrop["kind"] != "none":
        raise ValueError("a backdrop needs colors (page, ink and accent) to sit behind")

    font = _choice(raw, "font", FONTS, "sans")
    weight = _choice(raw, "clock_weight", CLOCK_WEIGHTS, "light")
    scale = raw.get("scale", 1)
    if isinstance(scale, bool) or not isinstance(scale, (int, float)):
        raise ValueError(f"scale must be a number from {SCALE[0]} to {SCALE[1]}")
    if not SCALE[0] <= scale <= SCALE[1]:
        notes.append(f"scale kept within {SCALE[0]} to {SCALE[1]}")
        scale = min(max(scale, SCALE[0]), SCALE[1])
    css["--font"] = FONTS[font]
    css["--w-clock"] = str(CLOCK_WEIGHTS[weight])
    return ({"vars": css, "base": base, "font": font, "clock_weight": weight, "scale": round(float(scale), 2),
             "density": _choice(raw, "density", DENSITIES, "regular"),
             "corners": _choice(raw, "corners", CORNERS, "soft"),
             "motion": _choice(raw, "motion", MOTIONS, "calm"),
             "backdrop": backdrop}, notes)


# -- Layout -----------------------------------------------------------------------

def _cell(raw: dict, key: str, low: int, high: int, index: int) -> int:
    value = raw.get(key)
    if isinstance(value, bool) or not isinstance(value, int) or not low <= value <= high:
        raise ValueError(f"widget {index}: {key} must be a whole number from {low} to {high}")
    return value


def layout(raw, now_ms: int, need_clock: bool = False) -> list[dict]:
    """Validated widgets on the 12 by 8 grid: ``[{id, widget, col, row, w, h, options}]``."""
    given = views.as_list(raw, "layout")
    if not given:
        raise ValueError("a layout needs at least one widget")
    if len(given) > MAX_WIDGETS:
        raise ValueError(f"a page holds at most {MAX_WIDGETS} widgets")
    taken: dict[tuple, int] = {}
    result = []
    for index, entry in enumerate(given, 1):
        if not isinstance(entry, dict):
            raise ValueError(f"widget {index} must be an object")
        kind = entry.get("widget")
        if kind not in WIDGETS:
            raise ValueError(f"widget {index}: unknown widget {kind!r}; use one of: {', '.join(WIDGETS)}")
        min_w, min_h = WIDGETS[kind]
        col, row = _cell(entry, "col", 1, COLUMNS, index), _cell(entry, "row", 1, ROWS, index)
        w, h = _cell(entry, "w", 1, COLUMNS, index), _cell(entry, "h", 1, ROWS, index)
        if w < min_w or h < min_h:
            raise ValueError(f"widget {index}: {kind} needs at least {min_w} columns by {min_h} rows")
        if col + w - 1 > COLUMNS or row + h - 1 > ROWS:
            raise ValueError(f"widget {index}: {kind} runs off the {COLUMNS} by {ROWS} grid")
        for x in range(col, col + w):
            for y in range(row, row + h):
                if (x, y) in taken:
                    raise ValueError(f"widget {index}: {kind} overlaps widget {taken[(x, y)]}")
                taken[(x, y)] = index
        options: dict = {}
        if kind == "weather":
            options["detail"] = _choice(entry, "detail", WEATHER_DETAIL, "now")
        elif kind == "news":
            category = entry.get("category")
            options["category"] = category if category in ("General", "Tech", "Business", "Entertainment") else ""
        elif kind == "cards":
            options["agent"] = entry["agent"] if entry.get("agent") in settings_store.AGENT_IDS else ""
        elif kind == "clock":
            options["seconds"] = entry.get("seconds") is True
        elif kind == "note":
            title, text = views.line(entry.get("title"), 60), views.paragraph(entry.get("text"), 300)
            if not title and not text:
                raise ValueError(f"widget {index}: a note needs a title or text")
            options.update(title=title, text=text)
        elif kind == "block":
            if not isinstance(entry.get("block"), dict):
                raise ValueError(f"widget {index}: block needs a block object, as in hub.view.show")
            try:
                built = views.blocks([entry["block"]], now_ms)[0]
            except ValueError as exc:
                raise ValueError(f"widget {index}: {str(exc).replace('block 1: ', '')}") from None
            if built["type"] in ("buttons", "checklist", "steps"):
                raise ValueError(f"widget {index}: {built['type']} blocks belong in a view or a card, "
                                 "where taps are reported to you")
            built.pop("id")
            options["block"] = built
        result.append({"id": f"w{index}", "widget": kind, "col": col, "row": row, "w": w, "h": h,
                       "options": options})
    if need_clock and not any(item["widget"] == "clock" for item in result):
        raise ValueError("Home needs a clock widget: the kitchen has to be able to read the time")
    return result


def pages(raw, now_ms: int) -> list[dict]:
    given = views.as_list(raw, "pages")
    if len(given) > MAX_PAGES:
        raise ValueError(f"a design holds at most {MAX_PAGES} pages of its own")
    result, seen = [], set()
    for index, entry in enumerate(given, 1):
        if not isinstance(entry, dict):
            raise ValueError(f"page {index} must be an object")
        title = views.line(entry.get("title"), 20)
        if not title:
            raise ValueError(f"page {index} needs a title")
        if title.lower() in seen:
            raise ValueError(f"two pages are called {title}")
        seen.add(title.lower())
        try:
            built = layout(entry.get("layout"), now_ms)
        except ValueError as exc:
            raise ValueError(f"page {index} ({title}): {exc}") from None
        result.append({"id": f"p{index}", "title": title, "layout": built})
    return result


def describe() -> dict:
    """The vocabulary, for an agent that asks."""
    return {
        "look": {"colors": "page, ink, accent required; surface optional; each #RRGGBB",
                 "font": list(FONTS), "clock_weight": list(CLOCK_WEIGHTS), "scale": list(SCALE),
                 "density": list(DENSITIES), "corners": list(CORNERS), "motion": list(MOTIONS),
                 "backdrop": {"kind": list(BACKDROPS), "colors": "up to 2, #RRGGBB"}},
        "grid": {"columns": COLUMNS, "rows": ROWS, "max_widgets": MAX_WIDGETS},
        "widgets": {name: {"min_w": size[0], "min_h": size[1]} for name, size in WIDGETS.items()},
    }
