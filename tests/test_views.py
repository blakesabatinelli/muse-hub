"""The blocks an agent may put on screen."""

import pytest

from hubcore import views

NOW = 1_800_000_000_000


def test_a_recipe_view_comes_out_in_the_documented_shape():
    built = views.blocks([
        {"type": "heading", "text": "  Weeknight   tacos "},
        {"type": "text", "text": "Serves four.\n\n  Twenty minutes.  "},
        {"type": "steps", "current": 7, "items": [
            "Warm the tortillas", {"text": "Brown the beef", "timer_minutes": 8},
            {"text": "Rest", "timer_minutes": "five"}, {"text": ""}, 7]},
        {"type": "checklist", "items": ["Beef", {"text": "Tortillas", "checked": True}, {"label": "Limes", "id": "Limes!"}]},
        {"type": "table", "columns": ["Who", "Heat"], "rows": [["Clayton", "Hot", "extra"], ["Emelia"], "bad"]},
        {"type": "figures", "items": [{"label": "Prep", "value": 10, "detail": "min"}, {"label": "no value"}]},
        {"type": "progress", "label": "Done", "value": 0.5},
        {"type": "buttons", "items": ["Start over", {"id": "done", "label": "All done"}]},
        {"type": "countdown", "label": "Dinner", "minutes": 20},
    ], NOW)
    assert [b["id"] for b in built] == ["b1", "b2", "b3", "b4", "b5", "b6", "b7", "b8", "b9"]
    assert built[0] == {"id": "b1", "type": "heading", "text": "Weeknight tacos"}
    assert built[1]["text"] == "Serves four.\n\nTwenty minutes."
    assert built[2]["items"] == [{"text": "Warm the tortillas", "timer_minutes": None},
                                 {"text": "Brown the beef", "timer_minutes": 8},
                                 {"text": "Rest", "timer_minutes": None}]
    assert built[2]["current"] == 2                                  # clamped to the last step
    assert built[3]["items"] == [{"id": "i1", "text": "Beef", "checked": False},
                                 {"id": "i2", "text": "Tortillas", "checked": True},
                                 {"id": "limes", "text": "Limes", "checked": False}]
    assert built[4] == {"id": "b5", "type": "table", "columns": ["Who", "Heat"],
                        "rows": [["Clayton", "Hot"], ["Emelia", ""]]}
    assert built[5]["items"] == [{"label": "Prep", "value": "10", "detail": "min"}]
    assert built[6] == {"id": "b7", "type": "progress", "label": "Done", "value": 0.5, "detail": ""}
    assert built[7]["items"] == [{"id": "start_over", "label": "Start over"}, {"id": "done", "label": "All done"}]
    assert built[8] == {"id": "b9", "type": "countdown", "label": "Dinner", "ends": NOW + 20 * 60_000}
    assert views.summary(built) == [
        {"block": "b3", "type": "steps", "on_step": 3, "of": 3},
        {"block": "b4", "type": "checklist", "checked": ["Tortillas"], "unchecked": ["Beef", "Limes"]}]


def test_lists_passed_as_json_text_are_accepted():
    built = views.blocks('[{"type": "checklist", "items": "[\\"Eggs\\"]"}]', NOW)
    assert built[0]["items"] == [{"id": "i1", "text": "Eggs", "checked": False}]


def test_everything_is_capped():
    big = views.blocks([
        {"type": "text", "text": "x" * 5000},
        {"type": "steps", "items": ["s"] * 100},
        {"type": "checklist", "items": ["c"] * 100},
        {"type": "table", "columns": ["c"] * 20, "rows": [["v"] * 20] * 50},
        {"type": "figures", "items": [{"value": "1"}] * 20},
        {"type": "buttons", "items": ["A very long label that goes on and on", "b", "c", "d", "e", "f"]},
    ], NOW)
    assert len(big[0]["text"]) == 600 and len(big[1]["items"]) == 30 and len(big[2]["items"]) == 40
    assert len(big[3]["columns"]) == 6 and len(big[3]["rows"]) == 20 and len(big[3]["rows"][0]) == 6
    assert len(big[4]["items"]) == 6 and len(big[5]["items"]) == 4 and len(big[5]["items"][0]["label"]) == 24
    assert len({item["id"] for item in big[2]["items"]}) == 40           # ids stay unique
    assert len(views.buttons(["a", "b", "c", "d"], views.CARD_BUTTONS)) == 3


@pytest.mark.parametrize("raw, message", [
    (None, "blocks must be a list"), ("nonsense", "blocks must be a list"), ([], "at least one block"),
    ([{"type": "text", "text": "x"}] * 13, "at most 12"),
    (["text"], "block 1 must be an object"),
    ([{"type": "html", "text": "<b>x</b>"}], "block 1: unknown block type 'html'"),
    ([{"type": "text", "text": "ok"}, {"type": "heading"}], "block 2: a heading block needs text"),
    ([{"type": "steps", "items": []}], "at least one step"),
    ([{"type": "checklist", "items": [""]}], "at least one item"),
    ([{"type": "table", "rows": []}], "table columns must be a list"),
    ([{"type": "progress", "value": 3}], "0 to 1"), ([{"type": "progress", "value": True}], "0 to 1"),
    ([{"type": "countdown", "minutes": 0}], "0.1 to 1440"),
    ([{"type": "buttons", "items": [{"label": ""}]}], "at least one label"),
    ([{"type": "figures", "items": [{"label": "x"}]}], "items with a value"),
])
def test_bad_blocks_are_refused_with_a_message_the_agent_can_act_on(raw, message):
    with pytest.raises(ValueError, match=message):
        views.blocks(raw, NOW)
