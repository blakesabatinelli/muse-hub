"""GitHub access and the checks a fetched bundle must pass before it is used.

Standard library only. The network is one small function (``http_get``) so
tests can replace it. Nothing here logs the token or any file's contents.
"""

from __future__ import annotations

import json
import posixpath
import re
import stat
import urllib.error
import urllib.request
import zipfile
from datetime import datetime, timezone
from urllib.parse import quote, urlsplit

from . import tree

MAX_FILES = 400
MAX_TOTAL = 8 * 1024 * 1024
MAX_FILE = 3 * 1024 * 1024
MAX_DOWNLOAD = 48 * 1024 * 1024
MAX_JSON = 256 * 1024
TIMEOUT_S = 20
HUBCORE_DIR = "app/src/main/python/hubcore"
UI_DIR = "app/src/main/assets/ui"
REQUIRED = ("ui/index.html", "hubcore/__init__.py", "hubcore/api.py")
_NEEDS_KERNEL = re.compile(r"^NEEDS_KERNEL\s*=\s*(\d+)\s*(?:#.*)?$", re.M)
_DRIVE = re.compile(r"^[A-Za-z]:")


class Refused(Exception):
    """The bundle may not be used. The message is a short reason with no file contents."""


class Unreadable(Exception):
    """GitHub answered, but not with anything usable."""


# -- The network ---------------------------------------------------------------------------

class _KeepToken(urllib.request.HTTPRedirectHandler):
    """Follow a redirect (zipball goes to codeload) without sending the token to another host."""

    def redirect_request(self, req, fp, code, msg, headers, newurl):
        new = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new is not None and urlsplit(newurl).netloc != urlsplit(req.full_url).netloc:
            new.headers.pop("Authorization", None)
            new.unredirected_hdrs.pop("Authorization", None)
        return new


def http_get(url: str, token: str, etag: str = "", dest=None, context=None, limit: int = MAX_JSON):
    """GET ``url``. Returns (status, response headers as a dict, body bytes).

    HTTP error statuses are returned, not raised. Network failures raise OSError.
    With ``dest`` (a path) the body goes to that file, at most ``limit`` bytes, and the
    returned body is empty."""
    headers = {"Authorization": f"Bearer {token}", "Accept": "application/vnd.github+json",
               "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "muse-hub"}
    if etag:
        headers["If-None-Match"] = etag
    opener = urllib.request.build_opener(_KeepToken, urllib.request.HTTPSHandler(context=context))
    request = urllib.request.Request(url, headers=headers, method="GET")
    try:
        response = opener.open(request, timeout=TIMEOUT_S)
    except urllib.error.HTTPError as exc:
        status, got = exc.code, {k.lower(): v for k, v in exc.headers.items()}
        exc.close()
        return status, got, b""
    except urllib.error.URLError as exc:
        raise OSError((type(exc.reason).__name__ + ": " + str(exc.reason)[:60]) if exc.reason is not None else "URLError") from None
    with response:
        got = {k.lower(): v for k, v in response.headers.items()}
        if dest is None:
            body = response.read(limit + 1)
            if len(body) > limit:
                raise OSError("answer too large")
            return response.status, got, body
        total = 0
        with open(dest, "wb") as out:
            while True:
                chunk = response.read(64 * 1024)
                if not chunk:
                    break
                total += len(chunk)
                if total > limit:
                    raise OSError("download too large")
                out.write(chunk)
        return response.status, got, b""


def commits_url(repo: str, branch: str) -> str:
    return f"https://api.github.com/repos/{repo}/commits/{quote(branch, safe='/')}"


def compare_url(repo: str, base: str, head: str) -> str:
    """How ``head`` stands to ``base``: GitHub answers ahead, behind, identical or diverged."""
    return f"https://api.github.com/repos/{repo}/compare/{base}...{head}"


def parse_compare(body: bytes) -> str:
    try:
        status = json.loads(body.decode("utf-8")).get("status")
    except (ValueError, AttributeError, UnicodeDecodeError):
        return ""
    return status if status in ("ahead", "behind", "identical", "diverged") else ""


def zipball_url(repo: str, sha: str) -> str:
    return f"https://api.github.com/repos/{repo}/zipball/{sha}"


# -- The commit answer -----------------------------------------------------------------------

def parse_commit(body: bytes) -> dict:
    """{sha, message, author, at_ms} from the commits endpoint, or Unreadable."""
    try:
        data = json.loads(body.decode("utf-8"))
        sha = data["sha"]
        commit = data.get("commit") or {}
        message = str(commit.get("message") or "").strip().split("\n", 1)[0].strip()[:120]
        who = commit.get("author") or {}
        author = " ".join(str(who.get("name") or "").split())[:60]
        stamp = str(who.get("date") or "")
    except (ValueError, KeyError, TypeError, AttributeError, UnicodeDecodeError):
        raise Unreadable("not a commit") from None
    if not isinstance(sha, str) or re.fullmatch(r"[0-9a-f]{40}", sha) is None:
        raise Unreadable("not a commit id")
    try:
        when = datetime.fromisoformat(stamp.replace("Z", "+00:00"))
        if when.tzinfo is None:
            when = when.replace(tzinfo=timezone.utc)
        at_ms = int(when.timestamp() * 1000)
    except ValueError:
        at_ms = 0
    return {"sha": sha, "message": message, "author": author, "at_ms": at_ms}


# -- The bundle --------------------------------------------------------------------------------

def _ext(name: str) -> str:
    return posixpath.splitext(name)[1]


def read_bundle(path) -> dict[str, bytes]:
    """Validate the zipball at ``path`` and return {"hubcore/x.py": bytes, "ui/y.css": bytes}.

    Raises Refused with a short reason. Sizes come from the zip's directory before anything is
    read, and the bytes actually read are capped again."""
    try:
        archive = zipfile.ZipFile(path)
    except (zipfile.BadZipFile, OSError):
        raise Refused("the download was not a zip file") from None
    with archive:
        infos = archive.infolist()
        if not infos:
            raise Refused("the zip was empty")
        top = None
        wanted: list[tuple[zipfile.ZipInfo, str]] = []
        seen: set[str] = set()
        for info in infos:
            name = info.filename
            if "\\" in name or "\0" in name or name.startswith("/") or _DRIVE.match(name):
                raise Refused("a path in the zip is absolute or odd")
            parts = name.split("/")
            if ".." in parts:
                raise Refused("a path in the zip contains ..")
            if parts[0] == "":
                raise Refused("a path in the zip is absolute")
            if top is None:
                top = parts[0]
            elif parts[0] != top:
                raise Refused("the zip has more than one top-level folder")
            rest = "/".join(parts[1:])
            for prefix, short in ((HUBCORE_DIR, "hubcore"), (UI_DIR, "ui")):
                if rest.startswith(prefix + "/"):
                    inner = rest[len(prefix) + 1:]
                    break
            else:
                continue
            if info.is_dir() or inner == "":
                continue
            if stat.S_IFMT(info.external_attr >> 16) not in (0, stat.S_IFREG):
                raise Refused(f"{short}/{inner} is a link or special file")
            if any(part in ("", ".") for part in inner.split("/")):
                raise Refused(f"{short}/{inner} has an odd path")
            allowed = tree.HUBCORE_EXTS if short == "hubcore" else tree.UI_EXTS
            if _ext(inner) not in allowed:
                raise Refused(f"{short}/{inner} has a file type that is not allowed there")
            key = f"{short}/{inner}"
            if key in seen:
                raise Refused(f"{key} appears twice")
            seen.add(key)
            wanted.append((info, key))
        if len(wanted) > MAX_FILES:
            raise Refused(f"more than {MAX_FILES} files")
        if sum(info.file_size for info, _ in wanted) > MAX_TOTAL:
            raise Refused(f"more than {MAX_TOTAL // (1024 * 1024)} MiB in all")
        for info, key in wanted:
            if info.file_size > MAX_FILE:
                raise Refused(f"{key} is over {MAX_FILE // (1024 * 1024)} MiB")
        for need in REQUIRED:
            if need not in seen:
                raise Refused(f"{need} is missing")
        files: dict[str, bytes] = {}
        total = 0
        for info, key in wanted:
            try:
                with archive.open(info) as handle:
                    data = handle.read(min(info.file_size, MAX_FILE) + 1)
            except (zipfile.BadZipFile, RuntimeError, OSError, NotImplementedError):
                raise Refused(f"{key} could not be read from the zip") from None
            total += len(data)
            if len(data) > info.file_size or len(data) > MAX_FILE or total > MAX_TOTAL:
                raise Refused(f"{key} is larger than the zip said")
            files[key] = data
    return files


def check_code(files: dict[str, bytes], kernel: int) -> None:
    """Every .py compiles (not run), and NEEDS_KERNEL is not above this install's kernel."""
    for key in sorted(files):
        if key.endswith(".py"):
            try:
                compile(files[key], key, "exec", dont_inherit=True)
            except SyntaxError as exc:
                line = exc.lineno if isinstance(exc.lineno, int) else 0
                raise Refused(f"{key}:{line} has a syntax error") from None
            except (ValueError, RecursionError, MemoryError):
                raise Refused(f"{key} does not compile") from None
    init = files["hubcore/__init__.py"].decode("utf-8", errors="replace")
    found = _NEEDS_KERNEL.search(init)
    if found and int(found.group(1)) > kernel:
        raise Refused(f"needs kernel {found.group(1)} but this hub has {kernel}: the hub needs a new install "
                      f"of the app")


def hashes(files: dict[str, bytes]) -> dict[str, str]:
    core = [(k[len("hubcore/"):], v) for k, v in files.items() if k.startswith("hubcore/")]
    ui = [(k[len("ui/"):], v) for k, v in files.items() if k.startswith("ui/")]
    return {"hubcore_hash": tree.hash_files(core), "ui_hash": tree.hash_files(ui)}
