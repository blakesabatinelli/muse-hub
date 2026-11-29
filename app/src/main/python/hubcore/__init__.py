"""The kitchen hub's core: Muse sessions, voice calls, feeds and state.

Runs inside the Android app (embedded Python) and on any desktop Python for
tests. It never imports anything Android-specific: hardware is reached only
through the ``native`` object described in docs/PROTOCOL.md.
"""

__version__ = "0.14.0"

# The kernel (Kotlin, musegadget, hubboot) this code needs; see "Live updates" in docs/PROTOCOL.md.
NEEDS_KERNEL = 1


def _stub_missing_platform_modules() -> None:
    """The SDK's ``executor`` module imports ``pwd`` at module level to run
    shell commands, which the hub never does. If this Python build lacks it,
    an empty stand-in lets the import succeed."""
    import importlib
    import sys
    import types

    for name in ("pwd",):
        try:
            importlib.import_module(name)
        except ImportError:
            sys.modules[name] = types.ModuleType(name)


_stub_missing_platform_modules()
