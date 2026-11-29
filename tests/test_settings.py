from hubcore import settings


def test_defaults_have_the_documented_shape():
    cleaned = settings.clean({})
    assert [a["id"] for a in cleaned["agents"]] == ["bob", "pepper"]
    assert cleaned["agents"][0]["wake"] == ["hey bob"]
    assert [a["calendar"] for a in cleaned["agents"]] == [True, True]
    off = settings.clean({"agents": [{"id": "pepper", "calendar": False}, {"id": "bob", "calendar": "no"}]})
    assert [a["calendar"] for a in off["agents"]] == [True, False]         # only a real boolean changes it
    assert set(cleaned) == {"agents", "location", "unit", "calendars", "news_feeds", "calendar_sync", "call_idle_s",
                            "mic_threshold", "wake_sensitivity", "voice_gain", "theme", "night", "timezone"}
    assert "relay_url" not in settings.clean({"relay_url": "https://old.example"})      # a retired setting is dropped
    assert cleaned["voice_gain"] == 70 and cleaned["theme"] == "auto"
    assert settings.clean({"voice_gain": 45, "theme": "dark"})["voice_gain"] == 45
    assert settings.clean({"voice_gain": 500, "theme": "neon"}) == cleaned


def test_garbage_falls_back_field_by_field():
    cleaned = settings.clean({
        "agents": [{"id": "bob", "name": "  Robert ", "wake": "Hey Robert, ROBERT!!, hey robert", "color": "red"},
                   {"id": "intruder", "name": "x"}],
        "location": {"name": "Nowhere", "lat": 999, "lon": 0},
        "unit": "K", "call_idle_s": 5000, "mic_threshold": "250",
        "calendars": [{"name": "", "url": "webcal://cal.example/a.ics"}, {"url": "http://plain.example"}, 7],
        "news_feeds": ["https://ok.example/rss", "ftp://no", None],
        "night": {"start": "25:00", "end": "07:30"}, "timezone": "Europe/Paris; rm -rf",
    })
    bob = cleaned["agents"][0]
    assert bob["name"] == "Robert" and bob["wake"] == ["hey robert"] and bob["color"] == "#2F6FED"
    assert cleaned["agents"][1]["name"] == "Pepper"
    assert cleaned["location"]["name"] == "Austin, TX"
    assert cleaned["unit"] == "F" and cleaned["call_idle_s"] == 20 and cleaned["mic_threshold"] == 250
    assert cleaned["calendars"] == [{"name": "Calendar", "url": "https://cal.example/a.ics"}]
    assert cleaned["news_feeds"] == [{"url": "https://ok.example/rss", "category": "General"}]
    assert cleaned["night"] == {"start": "22:00", "end": "07:30"}
    assert cleaned["timezone"] == "America/Chicago"


def test_two_agents_never_share_a_wake_phrase():
    cleaned = settings.clean({"agents": [{"id": "bob", "wake": ["hey chef"]},
                                         {"id": "pepper", "wake": ["hey chef"]}]})
    assert cleaned["agents"][0]["wake"] == ["hey chef"]
    assert cleaned["agents"][1]["wake"] == ["hey pepper"]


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
        "screen": True, "views": True, "settings": True, "handoff": True, "design": True, "music": True,
        "house": True, "camera": False, "speak_first": "ask"}
    assert cleaned["agents"][0]["permissions"] is not cleaned["agents"][1]["permissions"]
    odd = settings.clean({"wake_sensitivity": 9, "agents": [
        {"id": "bob", "permissions": {"screen": False, "views": "no", "speak_first": "always", "root": True}},
        {"id": "pepper", "permissions": {"speak_first": "open", "handoff": False}}]})
    assert odd["wake_sensitivity"] == 3                                   # out of range: the default
    assert odd["agents"][0]["permissions"] == {
        "screen": False, "views": True, "settings": True, "handoff": True, "design": True, "music": True,
        "house": True, "camera": False, "speak_first": "ask"}
    assert odd["agents"][1]["permissions"]["speak_first"] == "open" and not odd["agents"][1]["permissions"]["handoff"]
    assert settings.clean({"wake_sensitivity": 1})["wake_sensitivity"] == 1
    assert settings.clean(odd) == odd                                     # cleaning is stable
