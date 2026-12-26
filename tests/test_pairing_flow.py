"""Pairing end to end: the SDK's own phone-side test double talks to our flow
through the same packet framing the Kotlin GATT server carries."""

import json
import threading
import time

import pytest

pytest.importorskip("test_pairing", reason="needs the Muse SDK's test fakes")
from test_pairing import APP, Mobile, client_finished_record, hello, unb64  # noqa: E402

from hubcore.pairing_flow import PairingFlow, import_pairing  # noqa: E402
from musegadget import config, identity  # noqa: E402
from musegadget.ble_framing import ChunkAssembler, encode_chunks  # noqa: E402

TOKEN = "mgst_" + "A" * 43


class Phone:
    """Reassembles what the hub notifies and writes commands back, like the Muse app."""

    def __init__(self, native, flow):
        self.native, self.flow = native, flow
        self.assembler = ChunkAssembler()
        self.seen = 0
        self.messages = []

    def write(self, obj):
        for packet in encode_chunks(json.dumps(obj).encode(), 185):
            self.flow.ble_write(packet)

    def read(self, want, timeout=3.0):
        deadline = time.monotonic() + timeout
        while True:
            while self.seen < len(self.native.ble_packets):
                packet = self.native.ble_packets[self.seen]
                self.seen += 1
                message = self.assembler.feed(packet)
                if message is not None:
                    self.messages.append(json.loads(message))
                    if want(self.messages[-1]):
                        return self.messages[-1]
            assert time.monotonic() < deadline, f"timed out; saw {self.messages}"
            time.sleep(0.01)


def test_the_muse_app_can_pair_an_agent_over_the_native_transport(tmp_path, native, monkeypatch):
    """Plays the SDK's published v5 pairing vector through our flow: identity file,
    native packet transport, token check and the saved pairing are all ours."""
    from cryptography.hazmat.primitives.asymmetric import ec
    from hubcore import pairing_flow
    from musegadget.pairing import PairingSession

    directory = tmp_path / "agents" / "a1"
    config.save_json(config.IDENTITY_FILE, {"mac": APP["mac"]}, directory)
    scalar = int(APP["device_private_scalar_hex"], 16)
    monkeypatch.setattr(pairing_flow, "SDK_VERSION", APP["firmware_version"])
    monkeypatch.setattr(pairing_flow, "PairingSession", lambda **kw: PairingSession(
        **kw, generate_key=lambda: ec.derive_private_key(scalar, ec.SECP256R1()),
        random_bytes=lambda n: unb64(APP["device_nonce"])))
    monkeypatch.setattr("musegadget.network.is_online", lambda timeout=5.0: True)
    # The recorded handshake is bound to the device id it was made with.
    assert identity.Identity(APP["mac"]).setup_node_id == "gadget-000001"      # what a new setup offers
    monkeypatch.setattr(identity.Identity, "setup_node_id", property(lambda self: APP["node_id"]))
    steps, fetched = [], []

    def fetch(token, root):
        fetched.append((token, root))
        return [{"vm_id": "vm-1"}], 200

    flow = PairingFlow(native=native, directory=directory, fetch=fetch, shutdown_delay_s=0.05,
                       on_step=lambda step, detail: steps.append(step))
    flow.open()
    assert native.named("bleOpen") == [("MuseGadget000001",)] and flow.ble_name == "MuseGadget000001"
    assert flow.ends_at > time.time() + 500

    phone, mobile = Phone(native, flow), Mobile(APP)
    flow.ble_event("connected")
    phone.write({"action": "get_device_info"})
    info = phone.read(lambda m: m.get("type") == "device_info")
    assert info["node_id"] == APP["node_id"] and info["network_ready"] is True

    phone.write(hello())
    assert phone.read(lambda m: m.get("type") == "pairing_ready")["device_pub"] == APP["device_pub"]
    phone.write(client_finished_record())
    mobile.tx_counter = 1

    def status(name):
        return phone.read(lambda m: m.get("type") == "pairing_encrypted"
                          and mobile.open(m).get("status") == name)

    status("pairing_confirmed")
    phone.write(mobile.seal({
        "action": "provision_v2", "ssid": "HomeNet", "password": "", "access_token": "device-access",
        "refresh_token": "device-refresh", "token_type": "device", "username": "sam",
        "api_url": "", "api_url_v2": "https://api.muse.ai", "noise_host": "hatch.metaaivm.com",
        "preferred_vm_id": "vm-1"}))
    status("auth_ok")
    deadline = time.monotonic() + 3
    while steps[-1] != "closed":
        assert time.monotonic() < deadline, steps
        time.sleep(0.01)
    saved = config.load_json(config.PAIRING_FILE, directory)
    assert (saved["access_token"], saved["refresh_token"]) == ("device-access", "device-refresh")
    assert saved["api_url_v2"] == "https://api.muse.ai" and saved["sdk_token_hint"] == "none"
    assert saved["node_id"] == APP["node_id"] and saved["preferred_vm_id"] == "vm-1"
    assert config.pairing_state(directory)[0] == config.VALID               # the SDK's service will use it
    assert fetched == [("device-access", "https://api.muse.ai")]
    assert flow.paired and "verifying" in steps and "paired" in steps
    assert native.named("bleClose") == [()]


def test_a_rejected_token_is_reported_and_nothing_is_saved(tmp_path, native):
    from musegadget.ble_setup import Credentials, ProvisionFailed
    from hubcore.pairing_flow import save_pairing
    creds = Credentials("a", "r", "u", "", "https://api.example", "n.example")
    with pytest.raises(ProvisionFailed) as failure:
        save_pairing(creds, lambda save: save(), tmp_path, None, "gadget-000001",
                     fetch=lambda token, root: ([], 401))
    assert failure.value.status == "auth_failed" and not (tmp_path / "pairing.json").exists()


def test_a_malformed_sdk_token_stops_pairing_before_bluetooth_opens(tmp_path, native):
    (tmp_path / "sdk_token").write_text("mgst_nope")
    flow = PairingFlow(native=native, directory=tmp_path, on_step=lambda *a: None)
    with pytest.raises(ValueError):
        flow.open()
    assert not native.named("bleOpen")


def test_the_window_expires_and_closes_bluetooth(tmp_path, native):
    steps = []
    flow = PairingFlow(native=native, directory=tmp_path, window_s=0.05,
                       on_step=lambda step, detail: steps.append(step))
    flow.open()
    time.sleep(0.3)
    assert steps == ["open", "expired", "closed"] and native.named("bleClose") == [()]
    flow.ble_write(b"late")          # ignored after close
    flow.close()                     # idempotent
    assert native.named("bleClose") == [()]


def test_import_adopts_files_from_another_machine(tmp_path):
    source, target = tmp_path / "import" / "a1", tmp_path / "agents" / "a1"
    assert "identity.json" in import_pairing(source, target)
    config.save_json(config.IDENTITY_FILE, {"mac": "02:00:00:00:00:07"}, source)
    config.save_json(config.PAIRING_FILE, {"access_token": "a"}, source)
    assert import_pairing(source, target) == "Saved pairing lacks device tokens."
    config.save_json(config.PAIRING_FILE, {"access_token": "a", "refresh_token": "r"}, source)
    assert import_pairing(source, target) is None
    # Made by an SDK from before pairings named their device: the hub fills in the id it was made under.
    assert identity.load_or_create(target).node_id == "homelink-000007"
    assert config.load_json(config.PAIRING_FILE, target)["refresh_token"] == "r"
    assert not source.exists()


def test_describing_the_hub_never_waits_for_the_network(tmp_path, native, monkeypatch):
    """The Muse app drops a device that takes more than about three seconds to describe itself, and a
    check of the network can take longer than that."""
    checking = threading.Event()

    def slow(timeout=5.0):
        checking.set()
        time.sleep(1.5)
        return True

    monkeypatch.setattr("musegadget.network.is_online", slow)
    flow = PairingFlow(native=native, directory=tmp_path, on_step=lambda *a: None)
    started = time.monotonic()
    flow.open()
    assert time.monotonic() - started < 0.5 and checking.wait(1)
    phone = Phone(native, flow)
    phone.write({"action": "get_device_info"})
    info = phone.read(lambda m: m.get("type") == "device_info", timeout=1.0)
    assert info["network_ready"] is True and time.monotonic() - started < 1.2
    flow.close()
