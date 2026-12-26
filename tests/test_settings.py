from hubcore import settings


def test_defaults_have_the_documented_shape():
    cleaned = settings.clean({})
    assert [a["id"] for a in cleaned["agents"]] == ["a1", "a2"]
    assert cleaned["agents"][0]["wake"] == ["hey assistant"]
    assert [a["calendar"] for a in cleaned["agents"]] == [True, True]
    off = settings.clean({"agents": [{"id": "a2", "calendar": False}, {"id": "a1", "calendar": "no"}]})
    assert [a["calendar"] for a in off["agents"]] == [True, False]         # only a real boolean changes it
    assert set(cleaned) == {"agents", "location", "unit", "calendars", "news_feeds", "calendar_sync", "call_idle_s",
                            "mic_threshold", "wake_sensitivity", "voice_gain", "theme", "night", "timezone"}
    assert "relay_url" not in settings.clean({"relay_url": "https://old.example"})      # a retired setting is dropped
    assert cleaned["voice_gain"] == 70 and cleaned["theme"] == "auto"
    assert settings.clean({"voice_gain": 45, "theme": "dark"})["voice_gain"] == 45
    assert settings.clean({"voice_gain": 500, "theme": "neon"}) == cleaned


def test_garbage_falls_back_field_by_field():
    cleaned = settings.clean({
        "agents": [{"id": "a1", "name": "  Robert ", "wake": "Hey Robert, ROBERT!!, hey robert", "color": "red"},
                   {"id": "intruder", "name": "x"}],
        "location": {"name": "Nowhere", "lat": 999, "lon": 0},
        "unit": "K", "call_idle_s": 5000, "mic_threshold": "250",
        "calendars": [{"name": "", "url": "webcal://cal.example/a.ics"}, {"url": "http://plain.example"}, 7],
        "news_feeds": ["https://ok.example/rss", "ftp://no", None],
        "night": {"start": "25:00", "end": "07:30"}, "timezone": "Europe/Paris; rm -rf",
    })
    bob = cleaned["agents"][0]
    assert bob["name"] == "Robert" and bob["wake"] == ["hey robert"] and bob["color"] == "#0E5A6B"
    assert cleaned["agents"][1]["name"] == "Second assistant"
    assert cleaned["location"] == {"name": "", "lat": None, "lon": None}
    assert cleaned["unit"] == "F" and cleaned["call_idle_s"] == 20 and cleaned["mic_threshold"] == 250
    assert cleaned["calendars"] == [{"name": "Calendar", "url": "https://cal.example/a.ics"}]
    assert cleaned["news_feeds"] == [{"url": "https://ok.example/rss", "category": "General"}]
    assert cleaned["night"] == {"start": "22:00", "end": "07:30"}
    assert cleaned["timezone"] == "UTC"


def test_two_agents_never_share_a_wake_phrase():
    cleaned = settings.clean({"agents": [{"id": "a1", "wake": ["hey chef"]},
                                         {"id": "a2", "wake": ["hey chef"]}]})
    assert cleaned["agents"][0]["wake"] == ["hey chef"]
    assert cleaned["agents"][1]["wake"] == ["hey second assistant"]


def test_round_trip_and_device_timezone_only_until_saved(tmp_path):
    first = settings.load(tmp_path, "America/Denver")
    assert first["timezone"] == "America/Denver"
    first["timezone"] = "America/New_York"
    settings.save(tmp_path, first)
    assert settings.load(tmp_path, "America/Denver")["timezone"] == "America/New_York"
    assert oct((tmp_path / "settings.json").stat().st_mode & 0o777) == "0o600"


def test_news_feeds_have_categories_and_any_list_an_old_version_shipped_moves_to_the_new_defaults():
    defaults = settings.clean({})["news_feeds"]
    assert len(defaults) == 17 and len({f["url"] for f in defaults}) == 17
    assert all(f["url"].startswith("https://") for f in defaults)
    by_category = {c: sum(f["category"] == c for f in defaults) for c in settings.NEWS_CATEGORIES}
    assert by_category == {"General": 5, "Tech": 5, "Business": 4, "Entertainment": 3}

    v1 = ["https://feeds.bbci.co.uk/news/rss.xml", "https://feeds.npr.org/1001/rss.xml"]
    # Untouched since v0.1, as plain strings...
    assert settings.clean({"news_feeds": v1})["news_feeds"] == defaults
    # ...or after the v0.3 Settings screen re-saved the same two as objects (the case that
    # left a real hub stuck on two feeds)...
    assert settings.clean({"news_feeds": [{"url": u, "category": "General"} for u in v1]})["news_feeds"] == defaults
    # ...or still on the twelve that v0.3 shipped.
    v3 = [{"url": u, "category": "Tech"} for u in settings.SHIPPED_NEWS_FEEDS[1]]
    assert settings.clean({"news_feeds": v3})["news_feeds"] == defaults

    # Any list the owner actually edited is kept as it is.
    assert settings.clean({"news_feeds": v1[:1]})["news_feeds"] == [{"url": v1[0], "category": "General"}]
    assert settings.clean({"news_feeds": v1 + ["https://mine.example/rss"]})["news_feeds"][-1]["url"] == "https://mine.example/rss"
    mixed = settings.clean({"news_feeds": [
        {"url": "https://a.example/rss", "category": "Tech"}, "https://b.example/rss",
        {"url": "https://a.example/rss", "category": "Business"}, {"url": "https://c.example/rss", "category": "Sports"},
        {"url": "ftp://nope"}, 5]})["news_feeds"]
    assert mixed == [{"url": "https://a.example/rss", "category": "Tech"},
                     {"url": "https://b.example/rss", "category": "General"},
                     {"url": "https://c.example/rss", "category": "General"}]
    many = [{"url": f"https://f{i}.example/rss", "category": "Tech"} for i in range(30)]
    assert len(settings.clean({"news_feeds": many})["news_feeds"]) == settings.MAX_NEWS_FEEDS == 20
    assert settings.clean({"news_feeds": []})["news_feeds"] == []
    assert settings.clean(settings.clean({}))["news_feeds"] == defaults        # cleaning is stable


def test_permissions_and_wake_sensitivity_are_validated():
    cleaned = settings.clean({})
    assert cleaned["wake_sensitivity"] == 3
    assert cleaned["agents"][0]["permissions"] == {
        "screen": True, "views": True, "announce": True, "settings": True, "handoff": True, "design": True, "music": True,
        "house": True, "camera": False, "speak_first": "ask"}
    assert cleaned["agents"][0]["permissions"] is not cleaned["agents"][1]["permissions"]
    odd = settings.clean({"wake_sensitivity": 9, "agents": [
        {"id": "a1", "permissions": {"screen": False, "views": "no", "speak_first": "always", "root": True}},
        {"id": "a2", "permissions": {"speak_first": "open", "handoff": False}}]})
    assert odd["wake_sensitivity"] == 3                                   # out of range: the default
    assert odd["agents"][0]["permissions"] == {
        "screen": False, "views": True, "announce": True, "settings": True, "handoff": True, "design": True, "music": True,
        "house": True, "camera": False, "speak_first": "ask"}
    assert odd["agents"][1]["permissions"]["speak_first"] == "open" and not odd["agents"][1]["permissions"]["handoff"]
    assert settings.clean({"wake_sensitivity": 1})["wake_sensitivity"] == 1
    assert settings.clean(odd) == odd                                     # cleaning is stable


def test_a_fresh_install_has_two_neutral_assistants_and_no_location():
    fresh = settings.clean({})
    assert [(a["id"], a["name"], a["wake"], a["color"]) for a in fresh["agents"]] == [
        ("a1", "Assistant", ["hey assistant"], "#0E5A6B"), ("a2", "Second assistant", ["hey second assistant"], "#B4532A")]
    assert settings.AGENT_IDS == ("a1", "a2")
    assert fresh["location"] == {"name": "", "lat": None, "lon": None} and fresh["timezone"] == "UTC"
    assert settings.clean(fresh) == fresh                                 # cleaning is stable
    for agent in fresh["agents"]:                                        # every default phrase can be recognised
        assert all(settings._WAKE.fullmatch(phrase) for phrase in agent["wake"])
        assert agent["wake"] == settings.default_wake(agent["name"])


def test_a_wake_phrase_nobody_chose_follows_the_name():
    cleaned = settings.clean({"agents": [{"id": "a1", "name": "  Sam "}, {"id": "a2", "name": "R2-D2"}]})
    assert cleaned["agents"][0]["wake"] == ["hey sam"]
    assert cleaned["agents"][1]["wake"] == ["hey second assistant"]       # a name with digits cannot be a phrase
    assert settings.default_wake("Mary Ann") == ["hey mary ann"] and settings.default_wake("A1") == []
    chosen = settings.clean({"agents": [{"id": "a1", "name": "Sam", "wake": ["ok chef"]}]})
    assert chosen["agents"][0]["wake"] == ["ok chef"]                     # a phrase somebody chose is kept
    clash = settings.clean({"agents": [{"id": "a1", "name": "Sam", "wake": ["hey second assistant"]}]})
    assert clash["agents"][0]["wake"] == ["hey second assistant"]
    assert clash["agents"][1]["wake"] == ["okay second assistant"]        # never two slots on one phrase


def test_a_location_is_a_place_with_coordinates_a_place_still_to_be_found_or_nothing():
    unset = {"name": "", "lat": None, "lon": None}
    assert settings.clean({"location": {"name": "Ridgeview", "lat": 40.5, "lon": -90.25}})["location"] == {
        "name": "Ridgeview", "lat": 40.5, "lon": -90.25}
    assert settings.clean({"location": {"lat": 40.5, "lon": -90.25}})["location"]["name"] == "Home"
    assert settings.clean({"location": {"name": "Ridgeview"}})["location"] == {"name": "Ridgeview", "lat": None, "lon": None}
    assert settings.clean({"location": {"name": "Ridgeview", "lat": None, "lon": ""}})["location"]["lat"] is None
    for bad in ({"name": "", "lat": None, "lon": None}, {"lat": 40.5}, {"name": "X", "lat": 999, "lon": 0},
                {"name": "X", "lat": "north", "lon": 0}, "Ridgeview", 5, None):
        assert settings.clean({"location": bad})["location"] == unset, bad


def test_saving_the_sheet_writes_only_what_the_person_changed():
    import copy
    base = settings.clean({"theme": "light", "voice_gain": 70})          # what the sheet showed when it opened
    now = copy.deepcopy(base)
    now["theme"], now["voice_gain"] = "dark", 45                         # an assistant changed these meanwhile
    now["agents"][1]["calendar"] = False
    now["news_feeds"].append({"url": "https://new.example/rss", "category": "Tech"})
    edited = copy.deepcopy(base)
    edited["voice_gain"] = 90                                            # the person moved this one too
    edited["night"]["start"] = "21:00"
    edited["agents"][0]["permissions"]["camera"] = True
    edited["agents"][1]["name"] = "Sous chef"
    merged = settings.changed_only(base, edited, now)
    assert merged["theme"] == "dark"                                     # not touched on the sheet: stays
    assert merged["voice_gain"] == 90                                    # touched: the person wins
    assert merged["night"] == {"start": "21:00", "end": "06:00"}
    assert merged["agents"][0]["permissions"]["camera"] is True
    assert (merged["agents"][1]["name"], merged["agents"][1]["calendar"]) == ("Sous chef", False)
    assert merged["news_feeds"] == now["news_feeds"]
    assert settings.clean(merged) == merged
    # A list somebody edited is theirs as a whole, and a key the sheet does not know is left alone.
    edited["news_feeds"] = [{"url": "https://only.example/rss", "category": "General"}]
    del edited["timezone"]
    now["timezone"] = "Europe/London"
    merged = settings.changed_only(base, edited, now)
    assert [feed["url"] for feed in merged["news_feeds"]] == ["https://only.example/rss"]
    assert merged["timezone"] == "Europe/London"
    assert settings.changed_only(base, copy.deepcopy(base), now) == now  # nothing changed: nothing written
