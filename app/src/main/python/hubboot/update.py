"""One check of the repository: ask for the head commit, fetch it when it is new,
validate it, and apply it. Called by the updater thread (and by tests)."""

from __future__ import annotations

import json
import logging
import os
import shutil
import uuid
from pathlib import Path

from . import boot, fetch, store

log = logging.getLogger("hubboot")


def check(rt) -> None:
    """Never raises for network trouble; sets ``rt.problem`` instead."""
    if not rt.checking.acquire(blocking=False):
        return
    try:
        _check(rt)
    finally:
        rt.checking.release()


def _check(rt) -> None:
    configured = rt.refresh_config()
    with rt.lock:
        d = rt.store.data
        if not configured or not d["enabled"]:
            return
        if d["trying"] or rt.restarting:
            return                          # a commit is still being proven (or the app is about to restart)
        etag, repo, branch = d["etag"], rt.repo, rt.branch
    token = store.read_token(rt.live)
    try:
        status, headers, body = rt.net(fetch.commits_url(repo, branch), token, etag)
    except Exception as exc:
        # The reason (for example SSLCertVerificationError or gaierror) and never the address or the token.
        why = str(exc).replace(token, "<token>") if token else str(exc)
        log.warning("could not reach the repository (%s: %s)", type(exc).__name__, why[:80])
        rt.set_problem("offline")
        return
    if status in (401, 403, 404):
        rt.set_problem("refused")
        return
    if status == 304:
        _reached(rt)
        return
    if status != 200:
        rt.set_problem("offline")
        return
    try:
        head = fetch.parse_commit(body)
    except fetch.Unreadable:
        rt.set_problem("offline")
        return
    _reached(rt)
    new_etag = str(headers.get("etag") or "")[:200]
    _handle(rt, token, repo, head, new_etag)


def _reached(rt) -> None:
    with rt.lock:
        if rt.problem in ("offline", "refused", "no_token"):
            rt.problem = ""
        rt.store.data["checked_ms"] = int(rt.wall() * 1000)
        rt.store.save()


def _settle(rt, etag: str) -> None:
    """This head has been dealt with: do not ask about it again until it changes."""
    with rt.lock:
        rt.store.data["etag"] = etag
        rt.store.save()


def _handle(rt, token: str, repo: str, head: dict, etag: str) -> None:
    sha = head["sha"]
    with rt.lock:
        d = rt.store.data
        if sha in d["bad"] or sha in (d["current"], d["trying"]):
            seen = True
        else:
            seen = False
            rt.store.remember(sha, head["message"], head["author"], head["at_ms"])
    if seen:
        _settle(rt, etag)
        return
    verdict = _install_is_newer(rt, token, repo, sha)
    if verdict is None:
        return                              # could not ask; try again next time
    if verdict:
        _settle(rt, etag)
        return
    work = rt.bundles / f".tmp-{uuid.uuid4().hex[:12]}"
    archive = rt.live / "download.tmp"
    try:
        rt.live.mkdir(parents=True, exist_ok=True)
        try:
            status, _, _ = rt.net(fetch.zipball_url(repo, sha), token, "", archive)
        except Exception as exc:
            log.info("could not download %s (%s)", sha[:7], type(exc).__name__)
            rt.set_problem("offline")
            return
        if status in (401, 403, 404):
            rt.set_problem("refused")
            return
        if status != 200:
            rt.set_problem("offline")
            return
        try:
            files = fetch.read_bundle(archive)
            fetch.check_code(files, boot.KERNEL)
        except fetch.Refused as exc:
            log.warning("commit %s was refused: %s", sha[:7], exc)
            with rt.lock:
                rt.store.undo(sha, str(exc))
                rt.store.data["etag"] = etag
                rt.problem = "bad_bundle"
                rt.store.save()
            return
        h = fetch.hashes(files)
        with rt.lock:
            same = (rt.run_hubcore is not None and h["hubcore_hash"] == rt.run_hubcore
                    and rt.run_ui is not None and h["ui_hash"] == rt.run_ui)
        if same:
            log.info("commit %s changes nothing the hub runs", sha[:7])
            _settle(rt, etag)
            return
        _write(files, h, work)
        final = rt.bundles / sha
        if final.exists():
            shutil.rmtree(work, ignore_errors=True)
        else:
            os.rename(work, final)
        with rt.lock:
            rt._hash_cache.pop(sha, None)
            d = rt.store.data
            d["trying"], d["boots"], d["etag"] = sha, 0, etag
            rt.problem = ""
            action = rt.plan(sha, trying=True)
            rt.store.save()
        rt.prune()
        log.info("commit %s fetched; trying it (%s)", sha[:7], "screens only" if action and action[0] == "reload" else "restart")
        rt.run_action(action)
    except OSError as exc:
        log.warning("could not store commit %s (%s)", sha[:7], type(exc).__name__)
        rt.set_problem("offline")
    finally:
        shutil.rmtree(work, ignore_errors=True)
        try:
            archive.unlink(missing_ok=True)
        except OSError:
            pass


def _install_is_newer(rt, token: str, repo: str, sha: str):
    """An install wins over the repository until the repository moves past it.

    Only asked while the code inside the app is running. True: leave this head alone (it is the
    commit the app was built from, or older, or the build holds work the repository does not
    have). False: the head is ahead of the install, fetch it. None: GitHub could not be asked.
    """
    with rt.lock:
        on_factory = rt.run_sha is None and rt.store.data["current"] is None
    built = boot.built_stamp()
    base = built.get("git_head") or ""
    if not on_factory or not base:
        return False
    if built.get("dirty"):
        log.info("the installed build has changes no commit holds; commit %s is left alone", sha[:7])
        return True
    if sha == base:
        return True
    try:
        status, _, body = rt.net(fetch.compare_url(repo, base, sha), token, "")
    except Exception as exc:
        log.info("could not compare with the repository (%s)", type(exc).__name__)
        rt.set_problem("offline")
        return None
    if status == 404:
        log.info("the installed build is from a commit the repository does not have; commit %s is left alone", sha[:7])
        return True
    if status in (401, 403):
        rt.set_problem("refused")
        return None
    if status != 200:
        rt.set_problem("offline")
        return None
    how = fetch.parse_compare(body)
    if how == "ahead":
        return False
    log.info("commit %s is %s the installed build; left alone", sha[:7], how or "not comparable with")
    return True


def _write(files: dict, hashes: dict, work: Path) -> None:
    for key, data in files.items():
        target = work / key
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_bytes(data)
    (work / "meta.json").write_text(json.dumps(hashes), encoding="utf-8")
