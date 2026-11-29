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
        return await asyncio.gather(asyncio.create_task(agent("bob")),
                                    asyncio.create_task(agent("pepper")))

    bob, pepper = asyncio.run(scenario())
    assert bob == ("bob", "bob", tmp_path / "bob")
    assert pepper == ("pepper", "pepper", tmp_path / "pepper")
    assert (tmp_path / "bob" / "pairing.json").exists() and (tmp_path / "pepper" / "pairing.json").exists()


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


def test_no_roots_at_all_is_an_error(tmp_path):
    with pytest.raises(RuntimeError):
        env.prepare_trust_store(tmp_path / "trust", sources=[tmp_path / "missing"])
