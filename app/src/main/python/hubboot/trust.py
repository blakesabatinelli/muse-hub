"""TLS for the updater. Android has no OpenSSL-style CA store, so the PEM
bundle is built from the system's CA directories (the same source
hubcore.env uses) into files/live/trust.pem. Where those directories do not
exist (tests, desktop Linux) Python's default context is used."""

from __future__ import annotations

import logging
import os
import re
import ssl
from pathlib import Path

log = logging.getLogger("hubboot")

ANDROID_CA_DIRS = ("/apex/com.android.conscrypt/cacerts", "/system/etc/security/cacerts")
_PEM_BLOCK = re.compile(r"-----BEGIN CERTIFICATE-----.*?-----END CERTIFICATE-----", re.S)


def _collect_pem(dirs) -> str:
    seen: set[bytes] = set()
    blocks: list[str] = []
    for source in dirs:
        try:
            files = sorted(p for p in Path(source).iterdir() if p.is_file())
        except OSError:
            continue
        for file in files:
            try:
                text = file.read_text(encoding="ascii", errors="ignore")
            except OSError:
                continue
            for block in _PEM_BLOCK.findall(text):
                try:
                    der = ssl.PEM_cert_to_DER_cert(block)
                except (ValueError, ssl.SSLError):
                    continue
                if der not in seen:
                    seen.add(der)
                    blocks.append(ssl.DER_cert_to_PEM_cert(der))
    return "".join(blocks)


def ssl_context(live_dir, ca_dirs=ANDROID_CA_DIRS) -> ssl.SSLContext:
    dirs = [d for d in ca_dirs if os.path.isdir(d)]
    if not dirs:
        return ssl.create_default_context()
    pem = _collect_pem(dirs)
    if not pem:
        return ssl.create_default_context()
    target = Path(live_dir) / "trust.pem"
    try:
        target.parent.mkdir(parents=True, exist_ok=True)
        tmp = target.with_suffix(".tmp")
        tmp.write_text(pem, encoding="ascii")
        os.replace(tmp, target)
        return ssl.create_default_context(cafile=str(target))
    except OSError:
        log.warning("could not write the CA bundle; using it from memory")
        return ssl.create_default_context(cadata=pem)
