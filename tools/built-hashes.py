#!/usr/bin/env python3
"""Write app/src/main/python/hubboot/_built.py: the hashes of the live-updatable
code this build ships (hubcore and the screens) and an APK stamp.

build.sh runs this before Gradle. The hub compares what is live against these
hashes, and a changed APK stamp makes it drop back to the code inside the app.
The tree hash is the same function the hub uses (hubboot/tree.py, loaded by
path here so there is one implementation). Do not commit the generated file.
"""

import hashlib
import importlib.util
import re
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
PYTHON = ROOT / "app/src/main/python"
OUT = PYTHON / "hubboot/_built.py"


def load_tree():
    spec = importlib.util.spec_from_file_location("hubboot_tree", PYTHON / "hubboot/tree.py")
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def version_code() -> str:
    found = re.search(r"versionCode\s*=\s*(\d+)", (ROOT / "app/build.gradle.kts").read_text(encoding="utf-8"))
    if not found:
        sys.exit("built-hashes: no versionCode in app/build.gradle.kts")
    return found.group(1)


def git(*args) -> str:
    try:
        done = subprocess.run(["git", *args], cwd=ROOT, capture_output=True, text=True, timeout=20)
    except (OSError, subprocess.SubprocessError):
        return ""
    return done.stdout.strip() if done.returncode == 0 else ""


def main() -> None:
    tree = load_tree()
    hubcore = tree.tree_hash(PYTHON / "hubcore", tree.HUBCORE_EXTS)
    ui = tree.tree_hash(ROOT / "app/src/main/assets/ui", tree.UI_EXTS)
    # The commit this build comes from, so the hub can tell whether the repository is ahead of it.
    head = git("rev-parse", "HEAD")
    head = head if re.fullmatch(r"[0-9a-f]{40}", head) else ""
    dirty = bool(head) and bool(git("status", "--porcelain", "--", "app/src/main/python/hubcore", "app/src/main/assets/ui"))
    apk = hashlib.sha256("|".join([hubcore, ui, version_code(), head]).encode("ascii")).hexdigest()[:16]
    OUT.write_text(
        '"""Written by tools/built-hashes.py at build time. Not committed."""\n\n'
        f'HUBCORE_HASH = "{hubcore}"\nUI_HASH = "{ui}"\nAPK = "{apk}"\n'
        f'GIT_HEAD = "{head}"\nDIRTY = {dirty}\n', encoding="utf-8")
    print(f"wrote {OUT.relative_to(ROOT)}")


if __name__ == "__main__":
    main()
