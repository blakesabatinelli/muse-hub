"""Bluetooth pairing with the Muse app, using Android's radio instead of BlueZ.

The SDK's ``pair.pair()`` is welded to BlueZ over D-Bus, but everything under
it is not: ``SetupController`` speaks the setup protocol to any transport.
This module supplies that transport (the Kotlin GATT server, through
``native``) and saves the result into one agent's state directory.
"""

from __future__ import annotations

import logging
import shutil
import threading
import time
from pathlib import Path

from musegadget import __version__ as SDK_VERSION
from musegadget import config, identity, muse_api, network, tls
from musegadget.ble_framing import CHUNK_STAGGER_S, MAX_PACKET_BYTES
from musegadget.ble_setup import Credentials, ProvisionFailed, SetupController
from musegadget.pairing import PairingSession

from hubcore.calls import to_bytes

log = logging.getLogger(__name__)

WINDOW_S = 600
BLE_SHUTDOWN_DELAY_S = 1.5


class _NativeTransport:
    def __init__(self, native) -> None:
        self._native = native

    def send_packets(self, packets: list) -> None:
        for index, packet in enumerate(packets):
            if index:
                time.sleep(CHUNK_STAGGER_S)
            self._native.bleSend(bytes(packet))

    def mtu(self) -> int:
        try:
            return int(self._native.bleMtu())
        except Exception:
            return MAX_PACKET_BYTES + 3

    def disconnect(self, delay: float) -> None:
        self._native.bleDisconnect(int(delay * 1000))


class _Network:
    @staticmethod
    def is_online() -> bool:
        return network.is_online()

    @staticmethod
    def current_connection_entry() -> dict:
        try:
            return network.current_connection_entry()
        except Exception:
            return {"ssid": network.CURRENT_CONNECTION_LABEL, "rssi": -40, "secure": False}


def save_pairing(credentials: Credentials, commit, directory: Path, sdk_token: str | None,
                 fetch=muse_api.fetch_vms_with_status) -> None:
    """Check the device token against the Muse API, then store the pairing.

    The same record ``musegadget.pair`` writes, in this agent's directory.
    """
    api_url = credentials.api_url if credentials.api_url.startswith("https://") else ""
    api_url_v2 = credentials.api_url_v2 if credentials.api_url_v2.startswith("https://") else ""
    vms, status = fetch(credentials.access_token, muse_api.api_root(api_url_v2))
    if not vms:
        log.warning("device token check failed (HTTP %s)", status)
        raise ProvisionFailed("auth_failed")
    record = {
        "access_token": credentials.access_token,
        "refresh_token": credentials.refresh_token,
        "token_type": "device",
        "username": credentials.username,
        "api_url": api_url,
        "api_url_v2": api_url_v2,
        "noise_host": credentials.noise_host,
        "access_token_saved_at": int(time.time()),
        "sdk_token_hint": config.sdk_token_hint(sdk_token),
    }

    def save() -> bool:
        config.save_json(config.PAIRING_FILE, record, directory)
        return True

    if not commit(save):
        raise ProvisionFailed("error_storage")


class PairingFlow:
    """One open pairing window for one agent. Callbacks arrive on any thread."""

    def __init__(self, *, native, directory, on_step, fetch=muse_api.fetch_vms_with_status,
                 window_s: float = WINDOW_S, shutdown_delay_s: float = BLE_SHUTDOWN_DELAY_S) -> None:
        self._native = native
        self._directory = Path(directory)
        self._on_step = on_step           # on_step(step, detail)
        self._fetch = fetch
        self._window_s = window_s
        self._shutdown_delay_s = shutdown_delay_s
        self._controller: SetupController | None = None
        self._window: threading.Timer | None = None
        self._lock = threading.Lock()
        self._closed = False
        self.paired = False
        self.ble_name = ""
        self.ends_at = 0.0

    def open(self) -> None:
        tls.client_context()             # pairing checks the token with the Muse API
        sdk_token = config.sdk_token(self._directory)   # ValueError for a malformed token
        ident = identity.load_or_create(self._directory)
        self.ble_name = ident.ble_name
        pairing = PairingSession(
            node_id=ident.node_id, device_id=ident.device_id, mac=ident.mac,
            firmware_version=SDK_VERSION, sdk_token=sdk_token,
        )
        self._controller = SetupController(
            pairing=pairing, identity=ident, version=SDK_VERSION,
            transport=_NativeTransport(self._native), network=_Network(),
            provision=lambda credentials, commit: self._provision(credentials, commit, sdk_token),
            on_complete=self._complete,
        )
        self._controller.start()
        self._window = threading.Timer(self._window_s, self._expire)
        self._window.daemon = True
        self._window.start()
        self.ends_at = time.time() + self._window_s
        self._native.bleOpen(ident.ble_name)
        self._on_step("open", "")

    def _provision(self, credentials, commit, sdk_token) -> None:
        self._on_step("verifying", "Checking with Muse")
        try:
            save_pairing(credentials, commit, self._directory, sdk_token, self._fetch)
        except ProvisionFailed as exc:
            self._on_step("failed", {
                "auth_failed": "Muse did not accept this device. Check the SDK token and try again.",
                "error_storage": "Could not save the pairing.",
            }.get(exc.status, exc.status))
            raise

    def _complete(self) -> None:
        self.paired = True
        self._on_step("paired", "")
        timer = threading.Timer(self._shutdown_delay_s, self.close)
        timer.daemon = True
        timer.start()

    def _expire(self) -> None:
        if not self.paired:
            self._on_step("expired", "Pairing window closed")
            self.close()

    def ble_write(self, packet) -> None:
        if self._controller is not None and not self._closed:
            self._controller.on_write(to_bytes(packet))

    def ble_event(self, name: str, detail: str = "") -> None:
        if self._closed or self._controller is None:
            return
        if name == "connected":
            self._on_step("connected", "Muse app connected")
        elif name == "disconnected":
            self._controller.on_disconnect()
            if not self.paired:
                self._on_step("open", "")
        elif name == "failed":
            self._on_step("failed", detail or "Bluetooth could not start")
            self.close()

    def close(self) -> None:
        with self._lock:
            if self._closed:
                return
            self._closed = True
        if self._window is not None:
            self._window.cancel()
        if self._controller is not None:
            self._controller.stop()
        try:
            self._native.bleClose()
        except Exception:
            log.warning("could not close Bluetooth setup")
        self._on_step("closed", "")


def import_pairing(import_dir, directory) -> str | None:
    """Adopt ``identity.json`` and ``pairing.json`` produced on another machine.

    The escape hatch for a tablet whose Bluetooth cannot advertise: pair a
    Linux box with the SDK, then push both files (see docs/SETUP.md). Returns a
    problem description, or None on success. The imported files are removed.
    """
    source = Path(import_dir)
    saved_identity = config.load_json(config.IDENTITY_FILE, source)
    saved_pairing = config.load_json(config.PAIRING_FILE, source)
    if not saved_identity or not saved_pairing:
        return f"Put identity.json and pairing.json in {source} first."
    if not isinstance(saved_identity.get("mac"), str):
        return "identity.json has no device identity."
    problem = config.pairing_problem(saved_pairing)
    if problem:
        return problem
    config.save_json(config.IDENTITY_FILE, {"mac": saved_identity["mac"]}, Path(directory))
    config.save_json(config.PAIRING_FILE, saved_pairing, Path(directory))
    shutil.rmtree(source, ignore_errors=True)
    return None
