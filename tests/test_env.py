import asyncio
import ssl
from pathlib import Path

import pytest

from conftest import SDK_TESTS
from hubcore import env
from musegadget import config, tls


def test_each_task_and_its_worker_threads_see_their_own_state_dir(tmp_path):
    env.install_state_dir_routing()

    async def agent(name):
        env.use_state_dir(tmp_path / name)
        config.save_json(config.PAIRING_FILE, {"who": name})
        await asyncio.sleep(0.01)                       # let the other task run in between
        in_thread = await asyncio.to_thread(config.load_json, config.PAIRING_FILE)
        return config.load_json(config.PAIRING_FILE)["who"], in_thread["who"], config.state_dir()

    async def scenario():
        return await asyncio.gather(asyncio.create_task(agent("a1")),
                                    asyncio.create_task(agent("a2")))

    bob, pepper = asyncio.run(scenario())
    assert bob == ("a1", "a1", tmp_path / "a1")
    assert pepper == ("a2", "a2", tmp_path / "a2")
    assert (tmp_path / "a1" / "pairing.json").exists() and (tmp_path / "a2" / "pairing.json").exists()


def test_the_sdks_own_threads_see_the_account_they_work_for(tmp_path, monkeypatch):
    """The SDK renews a login on a plain thread. Without the account's folder it finds no pairing there,
    takes it for replaced, and the login runs out a few hours later."""
    from musegadget import muse_api, service
    env.install_state_dir_routing()
    asked = []

    def refresh(token, node_id, api, sdk_token):
        asked.append((token, node_id))
        return {"access_token": f"new-{node_id}", "refresh_token": f"next-{token}"}, 200
    monkeypatch.setattr(muse_api, "refresh_device_token", refresh)

    async def agent(name):
        env.use_state_dir(tmp_path / name)
        pairing = {"access_token": "old", "refresh_token": f"r-{name}", "node_id": f"gadget-0000{name}"}
        config.save_json(config.PAIRING_FILE, pairing)
        renewal = service._rotation_thread(pairing, pairing["node_id"], "https://api.muse.ai", None)
        return await asyncio.wrap_future(renewal)

    async def scenario():
        return await asyncio.gather(asyncio.create_task(agent("a1")), asyncio.create_task(agent("a2")))

    results = asyncio.run(scenario())
    assert [outcome for outcome, _ in results] == [service.Rotation.SAVED, service.Rotation.SAVED]
    for name in ("a1", "a2"):
        saved = config.load_json(config.PAIRING_FILE, tmp_path / name)
        assert (saved["access_token"], saved["refresh_token"]) == (f"new-gadget-0000{name}", f"next-r-{name}")
    assert sorted(asked) == [("r-a1", "gadget-0000a1"), ("r-a2", "gadget-0000a2")]


def test_a_session_knows_it_is_still_paired_wherever_it_is_used_from(tmp_path):
    """The hub sends taps, photos and calendar requests from its own tasks, and Muse's commands run on
    worker threads: neither is the task the session was opened in."""
    import threading
    from musegadget import service
    from musegadget.link_client import DeviceDescription
    env.install_state_dir_routing()
    pairing = {"access_token": "a", "refresh_token": "r", "node_id": "gadget-0000a1"}
    config.save_json(config.PAIRING_FILE, pairing, tmp_path / "a1")
    owner = config.pairing_owner(pairing)

    async def opened_by_the_link():
        env.use_state_dir(tmp_path / "a1")
        return service.LinkSession(
            noise_host="hatch.metaaivm.com", vm_id="vm", vm_auth_token="t", run_command=lambda *a: {},
            device=DeviceDescription("gadget-0000a1", "x", "1", {}),
            owner_guard=lambda: config.pairing_is(owner))

    async def scenario():
        session = await asyncio.create_task(opened_by_the_link())
        assert session.owned() is True                                  # from another task
        seen = []
        thread = threading.Thread(target=lambda: seen.append(session.owned()))
        thread.start()
        thread.join()
        assert seen == [True]                                           # and from a plain thread
        config.delete_json(config.PAIRING_FILE, tmp_path / "a1")
        assert session.owned() is False
        assert config.state_dir() == config.DEFAULT_STATE_DIR           # and nothing leaks out of the check
    asyncio.run(scenario())


def test_outside_an_agent_the_sdk_default_still_applies(monkeypatch, tmp_path):
    env.install_state_dir_routing()
    monkeypatch.setenv(config.STATE_DIR_ENV, str(tmp_path / "default"))
    assert config.state_dir() == tmp_path / "default"


@pytest.mark.skipif(SDK_TESTS is None, reason="needs the SDK's distrusted-root vectors")
def test_trust_bundle_drops_distrusted_roots_and_the_sdk_then_accepts_it(tmp_path, monkeypatch):
    system = ssl.get_default_verify_paths().cafile
    if not system or not Path(system).is_file():
        pytest.skip("no system CA file on this machine")
    distrusted = SDK_TESTS / "vectors/distrusted_roots.pem"
    for key in ("SSL_CERT_FILE", "SSL_CERT_DIR"):
        monkeypatch.setenv(key, "placeholder")   # restored after the test
    monkeypatch.setattr(tls, "_context", None)

    bad = env.collect_roots([distrusted])
    assert bad and all(tls.distrusted_name(der) for der in bad)

    counts = env.prepare_trust_store(tmp_path / "trust", sources=[system, distrusted])
    assert counts["dropped"] >= len(bad) and counts["kept"] > 50
    kept = env.collect_roots([tmp_path / "trust" / "cacert.pem"])
    assert not any(tls.distrusted_name(der) for der in kept)
    assert tls.trust_store_problem() is None
    assert isinstance(tls.client_context(), ssl.SSLContext)


def test_a_second_start_in_the_same_process_finds_the_same_roots(tmp_path, monkeypatch):
    """A live update that fails while starting is followed at once by the code inside the app. By then
    SSL_CERT_FILE names the bundle the first start wrote, and the tablet's own old store is not enough."""
    system = ssl.get_default_verify_paths().cafile
    if not system or not Path(system).is_file():
        pytest.skip("no system CA file on this machine")
    monkeypatch.setenv("SSL_CERT_FILE", system)
    monkeypatch.setenv("SSL_CERT_DIR", "placeholder")
    monkeypatch.setattr(tls, "_context", None)
    monkeypatch.setattr(env, "ANDROID_CA_DIRS", ())
    first = env.prepare_trust_store(tmp_path / "trust")
    second = env.prepare_trust_store(tmp_path / "trust")
    assert first["kept"] > 50 and second["kept"] == first["kept"]


def test_no_roots_at_all_is_an_error(tmp_path):
    with pytest.raises(RuntimeError):
        env.prepare_trust_store(tmp_path / "trust", sources=[tmp_path / "missing"])
