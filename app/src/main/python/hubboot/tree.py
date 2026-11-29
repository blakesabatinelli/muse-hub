"""The one tree hash. Used by the hub at runtime and by tools/built-hashes.py
at build time, so both always agree. No imports from the rest of hubboot."""

from __future__ import annotations

import hashlib
import os

HUBCORE_EXTS = frozenset({".py"})
UI_EXTS = frozenset({".html", ".css", ".js", ".json", ".svg", ".png", ".jpg", ".jpeg", ".webp", ".woff2", ".txt"})
SKIP_DIRS = frozenset({"__pycache__"})


def hash_files(items) -> str:
    """sha256 over sorted relative paths and bytes. ``items`` yields (posix relative path, bytes)."""
    digest = hashlib.sha256()
    for path, data in sorted(items, key=lambda item: item[0]):
        digest.update(path.encode("utf-8"))
        digest.update(b"\0")
        digest.update(str(len(data)).encode("ascii"))
        digest.update(b"\0")
        digest.update(data)
    return digest.hexdigest()


def read_tree(root, exts) -> dict[str, bytes]:
    """Every file under ``root`` with an extension in ``exts``, keyed by posix relative path.
    ``__pycache__`` is ignored. A missing directory is an empty tree."""
    found: dict[str, bytes] = {}
    root = os.fspath(root)
    for folder, dirs, files in os.walk(root):
        dirs[:] = sorted(d for d in dirs if d not in SKIP_DIRS)
        for name in files:
            if os.path.splitext(name)[1] not in exts:
                continue
            full = os.path.join(folder, name)
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            try:
                with open(full, "rb") as handle:
                    found[rel] = handle.read()
            except OSError:
                continue
    return found


def tree_hash(root, exts) -> str:
    return hash_files(read_tree(root, exts).items())
