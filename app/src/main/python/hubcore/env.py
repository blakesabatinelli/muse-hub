"""Process setup the Muse SDK needs before it will run inside an Android app.

Two things differ from the Linux box the SDK was written for:

1. Trust store. ``musegadget.tls`` refuses to connect unless it can read the
   CA store OpenSSL uses and that store holds none of the roots Meta
   distrusts. Android has no OpenSSL-style store, so we assemble a PEM bundle
   ourselves, drop the distrusted roots, and point OpenSSL at it.
2. State directory. The SDK keeps one pairing per process in
   ``config.state_dir()``. The hub holds two pairings (one per Muse account),
   so ``state_dir()`` is routed through a context variable: each agent's
   asyncio task (and the threads it starts with ``asyncio.to_thread``) sees
   its own directory.
"""

from __future__ import annotations

import contextvars
import os
import re
import ssl
from pathlib import Path

from musegadget import config, tls

ANDROID_CA_DIRS = ("/apex/com.android.conscrypt/cacerts", "/system/etc/security/cacerts")
_PEM_BLOCK = re.compile(
    r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----", re.S)

_agent_dir: contextvars.ContextVar = contextvars.ContextVar("hub_agent_dir", default=None)
_routing_installed = False
_original_state_dir = config.state_dir


def install_state_dir_routing() -> None:
    """Make ``musegadget.config.state_dir()`` follow :func:`use_state_dir`."""
    global _routing_installed
    if _routing_installed:
        return

    def routed() -> Path:
        chosen = _agent_dir.get()
        return Path(chosen) if chosen is not None else _original_state_dir()

    config.state_dir = routed
    _routing_installed = True


def use_state_dir(path) -> contextvars.Token:
    """Bind the SDK's state directory for the current task or thread context."""
    return _agent_dir.set(Path(path))


def _pem_blocks(text: str) -> list[str]:
    return _PEM_BLOCK.findall(text)


def collect_roots(sources) -> list[bytes]:
    """DER certificates from PEM files and directories of PEM files, deduplicated."""
    seen: set[bytes] = set()
    roots: list[bytes] = []
    for source in sources:
        path = Path(source)
        if path.is_dir():
            try:
                files = sorted(p for p in path.iterdir() if p.is_file())
            except OSError:
                continue
        elif path.is_file():
            files = [path]
        else:
            continue
        for file in files:
            try:
                text = file.read_text(encoding="ascii", errors="ignore")
            except OSError:
                continue
            for block in _pem_blocks(text):
                try:
                    der = ssl.PEM_cert_to_DER_cert(block)
                except (ValueError, ssl.SSLError):
                    continue
                if der not in seen:
                    seen.add(der)
                    roots.append(der)
    return roots


def prepare_trust_store(work_dir, sources=None) -> dict:
    """Write a CA bundle without Meta's distrusted roots and make OpenSSL use it.

    ``sources`` defaults to the bundle the Python runtime already points at
    (``SSL_CERT_FILE``, which the Android Python runtime ships), then the
    Android system store. Returns counts for the log. Raises ``RuntimeError``
    when no usable root is found, since nothing could connect.
    """
    work = Path(work_dir)
    work.mkdir(parents=True, exist_ok=True)
    bundle = work / "cacert.pem"
    if sources is None:
        sources = []
        preset = os.environ.get("SSL_CERT_FILE")
        if preset and Path(preset).resolve() != bundle.resolve():
            sources.append(preset)
        default = ssl.get_default_verify_paths().cafile
        if default and Path(default).resolve() != bundle.resolve():
            sources.append(default)
        sources.extend(ANDROID_CA_DIRS)
    roots = collect_roots(sources)
    kept = [der for der in roots if tls.distrusted_name(der) is None]
    if not kept:
        raise RuntimeError("no CA certificates found; the hub cannot make TLS connections")
    tmp = bundle.with_suffix(".tmp")
    tmp.write_text("".join(ssl.DER_cert_to_PEM_cert(der) for der in kept), encoding="ascii")
    os.replace(tmp, bundle)
    # An empty directory, so OpenSSL's compiled-in default directory is not consulted.
    empty = work / "empty-capath"
    empty.mkdir(exist_ok=True)
    os.environ["SSL_CERT_FILE"] = str(bundle)
    os.environ["SSL_CERT_DIR"] = str(empty)
    os.environ.pop("SSL_CERT_URI", None)
    tls._context = None   # rebuild the SDK's shared context from the new bundle
    return {"found": len(roots), "kept": len(kept), "dropped": len(roots) - len(kept)}
