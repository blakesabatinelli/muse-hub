"""The hub: owns every piece of state and pushes snapshots to the screen.

Everything here runs on one asyncio loop. Calls from other threads (the UI,
the microphone, Bluetooth, commands from Muse) cross over with ``_post``.
"""

from __future__ import annotations

import asyncio
import concurrent.futures
import copy
import json
import logging
import os
import threading
import time
import uuid
from datetime import datetime
from pathlib import Path

from musegadget import config, identity, tls
from musegadget.link_client import HttpStreamError, RequestRejected, acknowledgement
from musegadget.voice_call import FRAME_SECONDS

from hubcore import __version__, agent_calendar, env, feeds, keep, migrate, settings as settings_store, views
from hubcore.calls import CallView, HubAudio, VoiceLine, auto_threshold, refused, run_call
from hubcore.commands import GUIDE, MODEL_ID, MODEL_NAME, HubExecutor
from hubcore.control import HOUSE_FILE, TILE_SLOTS, TILES_FILE, AgentControl
from hubcore.link import AgentLink, run_link
from hubcore.pairing_flow import PairingFlow, import_pairing
from hubcore.timers import TimerControl

log = logging.getLogger(__name__)

MAX_FEED = 30
WEATHER_EVERY_S = 15 * 60
CALENDAR_EVERY_S = 10 * 60
NEWS_EVERY_S = 10 * 60
REPLY_MINUTES = 30
CHAT_FILE = "hub_chat.json"
CALENDAR_FILE = "calendar.json"
CHAT_INTRO = ("This is the kitchen hub's own chat. Conversations people have with you at the "
              "kitchen counter are kept here, apart from your main chat. No reply is needed.")
STARTUP_CALENDAR_S = 180        # first calendar request after a restart, when an older one is held
TAIL_DRAIN_S = 0.6      # let the last words leave the speaker before the end chime
WAKE_CHIME_S = 0.12     # after a wake phrase, long enough to hear whether they went straight on talking
WAKE_CHIME_TRIES = 15   # and when that was too soon to tell, this many more frames
RELINK_S = (5, 300)     # an assistant's connection that stopped with an error starts again: first and longest pause
RELINK_GOOD_S = 60      # one that was up this long starts the pauses over
STEP_LOG_S = 600        # one failing step of the once-a-second loop is logged this often
STEP_FAILING_S = 10     # and counts as failing this long after its last error


def now_ms() -> int:
    return int(time.time() * 1000)


class Agent:
    def __init__(self, agent_id: str, directory: Path) -> None:
        self.id = agent_id
        self.directory = directory
        self.identity = identity.load_or_create(directory)
        self.status = "unpaired"
        self.detail = "Not set up"
        self.link: AgentLink | None = None
        self.task: asyncio.Task | None = None
        self.line: VoiceLine | None = None      # open for conversations before anyone speaks
        self.line_task: asyncio.Task | None = None
        self.failures = 0                       # connections in a row that stopped with an error
        self.retry_at: float | None = None      # monotonic time of the next try, None = none planned
        self.online_at: float | None = None
        saved = config.load_json(CHAT_FILE, directory) or {}
        self.chat_id: str = saved.get("session_id") if isinstance(saved.get("session_id"), str) else ""
        self.chat_created = bool(self.chat_id and saved.get("created"))
        # Muse would not use the chat when the link last came up. Never saved: a refusal is about
        # now, and the next connection asks again. (Before 0.16 one bad moment was remembered for good.)
        self.chat_refused = False
        # A second side chat for the hub's own housekeeping requests (calendar
        # sync), so they never clutter the chat people talk in.
        self.sync_chat_id: str = saved.get("sync_id") if isinstance(saved.get("sync_id"), str) else ""
        if not self.chat_id or not self.sync_chat_id:
            self.chat_id = self.chat_id or str(uuid.uuid4())
            self.sync_chat_id = self.sync_chat_id or str(uuid.uuid4())
            self.save_chat()

        # The owner's calendar, as this agent last supplied it.
        self.cal_events: list[dict] = []
        self.cal_updated = 0                 # epoch ms of the last answer; 0 = never
        self.cal_no_access = False
        self.cal_asked = float("-inf")       # monotonic time of the last request
        self.cal_waiting = False
        self.cal_unanswered = False
        self.cal_ask_at = 0.0                # monotonic time of a one-off earlier request, 0 = none
        self.cal_asked_ms = 0                # wall-clock time of the last request, for the fixed-times schedules
        kept = config.load_json(CALENDAR_FILE, directory) or {}
        if (isinstance(kept.get("events"), list) and isinstance(kept.get("updated"), int)
                and kept["updated"] > now_ms() - agent_calendar.KEEP_S * 1000):
            self.cal_events = [event for event in kept["events"] if isinstance(event, dict)
                               and isinstance(event.get("start"), int) and isinstance(event.get("end"), int)
                               and isinstance(event.get("title"), str)]
            self.cal_updated = kept["updated"]
            self.cal_no_access = bool(kept.get("no_access"))

        # Things that happened at the counter that this agent has not been told yet.
        self.notes: dict = {}                # key -> (line, monotonic time)
        self.notes_first = self.notes_last = 0.0
        # Standing Home tiles, by slot.
        self.tiles: dict[int, dict] = {}
        for tile in (config.load_json(TILES_FILE, directory) or {}).get("tiles") or []:
            if (isinstance(tile, dict) and tile.get("slot") in TILE_SLOTS
                    and all(isinstance(tile.get(key), str) for key in ("title", "value", "detail"))
                    and all(isinstance(tile.get(key), int) for key in ("updated", "refresh_minutes"))):
                self.tiles[tile["slot"]] = {**tile, "asked": float("-inf")}
        # What this agent listed for the House page: id -> entry (with updated_ms). Taps waiting for a
        # hub.house.update are never kept across a restart.
        self.house_devices: dict[str, dict] = {}
        self.house_scenes: dict[str, dict] = {}
        self.house_pending: dict[tuple, dict] = {}      # ("device"|"scene", id) -> {action, level, since_ms, at}
        self.house_failed: dict[tuple, float] = {}      # the same keys -> monotonic time the "No answer" ends
        saved_house = config.load_json(HOUSE_FILE, directory) or {}
        for kind, make, into in (("devices", views.house_device, self.house_devices),
                                 ("scenes", views.house_scene, self.house_scenes)):
            for entry in saved_house.get(kind) or [] if isinstance(saved_house, dict) else []:
                try:
                    clean = make(entry)
                except ValueError:
                    continue
                stamp = entry.get("updated_ms")
                into[clean["id"]] = {**clean, "updated_ms": stamp if isinstance(stamp, int) and stamp >= 0 else 0}

    def save_chat(self) -> None:
        config.save_json(CHAT_FILE, {"session_id": self.chat_id, "created": self.chat_created,
                                     "sync_id": self.sync_chat_id}, self.directory)

    def save_calendar(self) -> None:
        config.save_json(CALENDAR_FILE, {"events": self.cal_events, "updated": self.cal_updated,
                                         "no_access": self.cal_no_access}, self.directory)

    def calendar_status(self, enabled: bool) -> str:
        if not enabled:
            return "off"
        if self.cal_waiting:
            return "waiting"
        if self.cal_unanswered:
            return "unanswered"
        if self.cal_updated:
            return "no_access" if self.cal_no_access else "ok"
        return "offline"

    @property
    def chat(self) -> str:
        if self.chat_refused:
            return "main"
        return "dedicated" if self.chat_created else "pending"

    @property
    def paired(self) -> bool:
        return bool(config.load_json(config.PAIRING_FILE, self.directory))

    def sdk_token(self) -> str | None:
        try:
            return config.sdk_token(self.directory)
        except ValueError:
            return None


class Hub(AgentControl, TimerControl):
    def __init__(self, files_dir, import_dir, timezone: str, native, *,
                 fetch_feeds: bool = True, call_runner=run_call) -> None:
        self.files = Path(files_dir)
        self.import_dir = Path(import_dir)
        migrate.run(self.files)         # an older install's agent ids, before anything reads state
        self.native = native
        self._fetch_feeds = fetch_feeds
        self._call_runner = call_runner
        self.settings = settings_store.load(self.files, timezone)
        self.agents: dict[str, Agent] = {}
        self.call: dict | None = None
        self.pairing: dict | None = None
        self.feed: list[dict] = []
        self.weather: dict | None = None
        self.calendar = {"events": [], "calendars": [], "updated": 0, "error": None}
        self.news = {"items": [], "sources": [], "updated": 0, "error": None}
        self._cal_fetched: tuple = ([], [], None)   # events, legend, error from the private iCal links
        self._clock = time.monotonic                # paces calendar requests; tests substitute it
        self.mic = {"ok": False, "wake_ready": False, "detail": "Starting the microphone"}
        self._due = {"weather": 0.0, "calendar": 0.0, "news": 0.0}
        self._loop: asyncio.AbstractEventLoop | None = None
        self._thread: threading.Thread | None = None
        self._tasks: list[asyncio.Task] = []
        self._dirty = False
        self._stopping = False
        self._audio: HubAudio | None = None
        self._refresh = None
        self._keep = keep.Keeper(self.files)
        self._cards_touched = False
        self._beat = float("-inf")                  # monotonic time the once-a-second loop last came round
        self._drawn = float("-inf")                 # and when the screen last said it had drawn itself
        self._step_errors: dict[str, dict] = {}     # step of that loop -> when it last failed and was last logged
        self._init_control()
        self._init_timers()

    @staticmethod
    def _now_ms() -> int:
        return now_ms()

    def busy(self) -> bool:
        """No moment to restart the app: a conversation, a pairing, or a timer ringing or nearly done.
        Any thread; plain reads."""
        return bool(self.call or self.pairing or self._timer_soon())

    def health(self) -> dict:
        """What hubboot asks before it trusts new code. Any thread; plain reads.

        ``beat``: seconds since the loop that runs timers and everything else last came round.
        ``drawn``: seconds since the screen said it had drawn itself, None when it never has.
        ``failing``: steps of that loop that are throwing errors now.
        """
        now = time.monotonic()
        return {"beat": now - self._beat,
                "drawn": now - self._drawn if self._drawn > float("-inf") else None,
                "failing": sorted(name for name, last in list(self._step_errors.items())
                                  if now - last["at"] < STEP_FAILING_S)}

    # -- Lifecycle --------------------------------------------------------------

    def start_thread(self) -> None:
        """Run the hub on its own thread and event loop (the app's entry point)."""
        ready = threading.Event()

        def main() -> None:
            loop = asyncio.new_event_loop()
            asyncio.set_event_loop(loop)
            loop.run_until_complete(self.boot())
            ready.set()
            try:
                loop.run_forever()
            finally:
                loop.close()

        self._thread = threading.Thread(target=main, name="hub-core", daemon=True)
        self._thread.start()
        ready.wait(30)

    async def boot(self) -> None:
        self._loop = asyncio.get_running_loop()
        self._refresh = asyncio.Event()
        env.install_state_dir_routing()
        for spec in self.settings["agents"]:
            agent = Agent(spec["id"], self.files / "agents" / spec["id"])
            self.agents[agent.id] = agent
            if agent.cal_updated:
                # A calendar from before the restart is already on screen. Do not put the
                # agent to work the moment the hub starts: an agent busy with the hub's
                # request has been seen to ignore whoever is talking to it.
                agent.cal_asked = self._clock()
                if self.settings["calendar_sync"] == "hourly":
                    agent.cal_ask_at = self._clock() + STARTUP_CALENDAR_S
            if agent.paired:
                self._start_link(agent)
        self._restore()
        self._tasks = [asyncio.create_task(self._tick_loop())]
        if self._fetch_feeds:
            self._tasks.append(asyncio.create_task(self._feeds_loop()))
        self._push_wake_phrases()
        self.native.speakerGain(self.settings["voice_gain"])
        self.native.wakeSensitivity(self.settings["wake_sensitivity"])
        self.native.micMode("wake")
        self._compose_calendar()        # calendars the agents supplied before the last restart

    async def shutdown(self) -> None:
        self._stopping = True
        if self.pairing:
            self.pairing["flow"].close()
        tasks = list(self._tasks)
        if self.call:
            tasks.append(self.call["task"])
        lines = []
        for agent in self.agents.values():
            if agent.link is not None:
                agent.link.stop()
            tasks += [task for task in (agent.task, agent.line_task) if task is not None]
            lines += [agent.line] if agent.line is not None else []
        for task in tasks:
            task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
        await asyncio.gather(*(line.drop() for line in lines), return_exceptions=True)
        self.native.micMode("off")
        self._cards_tick()
        await self._keep.close()

    def stop_thread(self) -> None:
        loop = self._loop
        if loop is None or not loop.is_running():
            return
        future = asyncio.run_coroutine_threadsafe(self.shutdown(), loop)
        try:
            future.result(10)
        except Exception:
            log.warning("hub shutdown did not finish cleanly")
        loop.call_soon_threadsafe(loop.stop)

    # -- Thread crossing --------------------------------------------------------

    def _post(self, fn, *args) -> None:
        loop = self._loop
        if loop is not None and not loop.is_closed():
            loop.call_soon_threadsafe(fn, *args)

    def _ask(self, fn, *args, timeout: float = 3.0):
        """Run ``fn`` on the loop from another thread and return its result."""
        result: concurrent.futures.Future = concurrent.futures.Future()

        def run() -> None:
            try:
                result.set_result(fn(*args))
            except BaseException as exc:
                result.set_exception(exc)

        self._post(run)
        return result.result(timeout)

    # -- Screen -------------------------------------------------------------------

    def _changed(self) -> None:
        self._cards_touched = True
        if not self._dirty and self._loop is not None:
            self._dirty = True
            self._loop.call_soon(self._flush)

    def _flush(self) -> None:
        self._dirty = False
        self._emit(self.snapshot())

    def _emit(self, message: dict) -> None:
        try:
            self.native.emit(json.dumps(message, separators=(",", ":")))
        except Exception:
            log.exception("could not reach the screen")

    def _toast(self, text: str, level: str = "info") -> None:
        self._emit({"type": "toast", "text": text, "level": level})

    def _agent_spec(self, agent_id: str) -> dict:
        return next(spec for spec in self.settings["agents"] if spec["id"] == agent_id)

    def snapshot(self) -> dict:
        call = None
        if self.call:
            view: CallView = self.call["view"]
            call = {"agent": self.call["agent"], "phase": view.phase,
                    "caption": view.caption, "since": self.call["since"]}
        pairing = None
        if self.pairing:
            flow: PairingFlow = self.pairing["flow"]
            pairing = {"agent": self.pairing["agent"], "ble_name": flow.ble_name,
                       "ends": int(flow.ends_at * 1000), "step": self.pairing["step"],
                       "detail": self.pairing["detail"]}
        agents = []
        for spec in self.settings["agents"]:
            agent = self.agents[spec["id"]]
            agents.append({**spec, "status": agent.status, "detail": agent.detail,
                           "ble_name": agent.identity.ble_name,
                           "has_token": agent.sdk_token() is not None, "chat": agent.chat,
                           "calendar": {"enabled": spec["calendar"],
                                        "status": agent.calendar_status(spec["calendar"]),
                                        "count": len(agent.cal_events) if spec["calendar"] else 0,
                                        "updated": agent.cal_updated}})
        return {
            "type": "state", "call": call, "agents": agents, "pairing": pairing,
            "feed": list(self.feed), "timers": list(self.timers), "weather": self.weather,
            "calendar": self.calendar, "news": self.news, "mic": dict(self.mic),
            "settings": self.settings, "version": __version__,
            **self._control_snapshot(),
        }

    # -- Agents -------------------------------------------------------------------

    def agent_status(self, agent_id: str, status: str, detail: str) -> None:
        """Called by ``AgentLink`` on the loop."""
        agent = self.agents[agent_id]
        if status == "online":
            agent.online_at = self._clock()
            if agent.line is not None and agent.line_task is None:
                agent.line_task = asyncio.create_task(agent.line.hold())
            elif agent.line is not None:
                agent.line.nudge()              # Muse is reachable again: no need to sit out a long pause
        if (agent.status, agent.detail) != (status, detail):
            agent.status, agent.detail = status, detail
            self._changed()

    async def ensure_chat(self, agent_id: str, session) -> None:
        """Make sure this agent's dedicated hub chat exists in its Muse.

        Called by ``AgentLink`` each time a session registers. The chat is a
        Muse side chat with an id the hub chose once and keeps; the first
        message to a new id creates it. Hub conversations then name it as
        their thread, so nothing said at the counter lands in the main chat.
        """
        agent = self.agents[agent_id]
        agent.chat_refused = False
        try:
            side = await asyncio.wait_for(session.open_side_chat(agent.chat_id), 20)
            if not side.exists:
                result = await asyncio.wait_for(session.send_chat(CHAT_INTRO, agent.chat_id), 30)
                acknowledgement(result)
            if not agent.chat_created:
                agent.chat_created = True
                agent.save_chat()
        except asyncio.CancelledError:
            raise
        except (HttpStreamError, RequestRejected) as exc:
            log.warning("%s: Muse refused the hub chat (%s)", agent_id, getattr(exc, "status", "?"))
            # Only a chat that was never made: one people already talk in is tried again by the next call.
            agent.chat_refused = not agent.chat_created
        except Exception as exc:
            log.warning("%s: hub chat check failed: %s", agent_id, type(exc).__name__)
        self._changed()

    def _start_link(self, agent: Agent) -> None:
        self._stop_link(agent)
        spec = self._agent_spec(agent.id)
        try:
            link = AgentLink(
                identity=agent.identity, executor=HubExecutor(self, agent.id),
                sdk_token=agent.sdk_token(), display_name=f"Kitchen Hub ({spec['name']})",
                model_id=MODEL_ID, model_name=MODEL_NAME, guide=GUIDE,
                hub=self, agent_id=agent.id,
            )
        except ValueError as exc:
            agent.status, agent.detail = "error", str(exc)
            self._changed()
            return
        agent.link = link
        agent.line = VoiceLine(agent.directory, agent.identity)     # opened once the link is up
        agent.status, agent.detail = "connecting", "Connecting to Muse"
        agent.task = asyncio.create_task(run_link(link, agent.directory))
        agent.task.add_done_callback(lambda task, a=agent: self._link_done(a, task))
        self._changed()

    def _link_done(self, agent: Agent, task: asyncio.Task) -> None:
        if agent.task is not task or self._stopping:
            return
        agent.task = agent.link = None
        self._close_line(agent)
        if task.cancelled():
            return
        error = task.exception()
        if error is None:
            agent.status, agent.detail = "offline", "Stopped"
            self._changed()
            return
        if agent.online_at is not None and self._clock() - agent.online_at >= RELINK_GOOD_S:
            agent.failures = 0
        first, longest = RELINK_S
        pause = min(longest, first * 2 ** min(agent.failures, 10))
        agent.failures += 1
        agent.online_at, agent.retry_at = None, self._clock() + pause
        log.error("link for %s stopped: %s; trying again in %d s", agent.id, type(error).__name__, pause)
        if isinstance(error, tls.TrustStoreError):
            agent.status, agent.detail = "error", "The tablet's certificate store is not usable"
        else:
            agent.status, agent.detail = "offline", "Connection stopped. Trying again"
        self._changed()

    def _stop_link(self, agent: Agent) -> None:
        if agent.link is not None:
            agent.link.stop()
        if agent.task is not None:
            agent.task.cancel()
        agent.link = agent.task = None
        agent.retry_at = None
        self._close_line(agent)

    def _close_line(self, agent: Agent) -> None:
        line, task = agent.line, agent.line_task
        agent.line = agent.line_task = None
        if task is not None:
            task.cancel()
        if line is not None:
            self._spawn(line.drop())

    def _links_tick(self) -> None:
        for agent in self.agents.values():
            if agent.task is not None and config.pairing_state(agent.directory)[0] in (config.GONE, config.REJECTED):
                # Muse removed this device, and the SDK has deleted the pairing or is about to.
                self._stop_link(agent)
                self._forget_control(agent)
                self._forget_agent_calendar(agent)
                agent.status, agent.detail = "unpaired", "Removed in the Muse app"
                self._changed()
            elif agent.retry_at is not None and self._clock() >= agent.retry_at:
                agent.retry_at = None
                if agent.task is None and agent.paired:
                    self._start_link(agent)

    # -- Voice calls ----------------------------------------------------------------

    def on_wake(self, phrase: str) -> None:
        phrase = " ".join(str(phrase).lower().split())
        for spec in self.settings["agents"]:
            if phrase in spec["wake"]:
                self._start_call(spec["id"], spoken=True)
                return

    def _start_call(self, agent_id: str, spoken: bool = False) -> None:
        """``spoken``: started by the wake phrase, so what was said after it belongs to the conversation."""
        if self.call or agent_id not in self.agents:
            return
        spec, agent = self._agent_spec(agent_id), self.agents[agent_id]
        if self.pairing:
            self._toast("Finish pairing first.")
            return
        if not agent.paired:
            self.native.chime("error")
            self._toast(f"{spec['name']} is not set up yet. Open Settings to pair.", "error")
            return
        if self.prompt:
            self._prompt_overtaken(agent_id)
        self._music_for_call()
        self.article = None
        self.native.closeArticle()          # the conversation takes the screen
        audio = HubAudio(self.native)
        try:
            ambient = int(self.native.ambientLevel())
        except Exception:
            ambient = 0
        # Settings' "Mic threshold" wins when set; 0 means work it out from the room.
        audio.gate = self.settings["mic_threshold"] or auto_threshold(ambient)
        log.info("call with %s: room level %d, microphone gate %d", agent_id, ambient, audio.gate)
        view = CallView(self._changed)
        holder: dict = {}
        self._audio = audio
        if spoken:
            self.native.micMode("question")     # from the end of the wake phrase on, not from now on
            self._spawn(self._chime_unless_asking(audio, ambient))
        else:
            self.native.chime("wake")
            self.native.micMode("call")
        task = asyncio.create_task(self._call_task(agent, spec, audio, view, holder))
        self.call = {"agent": agent_id, "view": view, "task": task, "holder": holder,
                     "since": now_ms()}
        self._changed()

    async def _chime_unless_asking(self, audio: HubAudio, ambient: int) -> None:
        """The chime says "go ahead". Whoever is already asking does not need it, and it would land
        on top of their words."""
        try:
            name_ms = int(self.native.nameMs())
        except Exception:
            name_ms = 0
        await asyncio.sleep(WAKE_CHIME_S)
        for _ in range(WAKE_CHIME_TRIES):
            asking = audio.asking(name_ms, ambient)
            if asking is not None or self._audio is not audio:
                break
            await asyncio.sleep(FRAME_SECONDS)
        if self._audio is audio and not asking:
            self.native.chime("wake")

    async def _call_task(self, agent: Agent, spec: dict, audio: HubAudio, view: CallView,
                         holder: dict) -> None:
        failed = hung_up = False
        name, told = spec["name"], []

        def set_aside() -> None:
            # Side talk being ignored is how Muse is meant to work. It is worth a word only when
            # nothing in this conversation has been answered yet.
            if not told and not view.replied:
                told.append(True)
                self._toast(f"Muse did not take that as meant for {name}. Say it again.")

        def talk(thread_id):
            return self._call_runner(
                state_dir=agent.directory, identity=agent.identity, audio=audio, view=view,
                idle_timeout=self.settings["call_idle_s"],
                mic_threshold=audio.gate,
                on_reply=lambda text: self._add_feed(agent.id, "reply", name, text, REPLY_MINUTES),
                holder=holder, thread_id=thread_id, adapt_gate=not self.settings["mic_threshold"],
                on_suppressed=set_aside, line=agent.line,
            )

        try:
            thread_id = agent.chat_id if agent.chat == "dedicated" else None
            if agent.chat == "pending":
                self._toast(f"{name}'s hub chat is not set up yet, so this goes to the main chat.")
            try:
                reason = await talk(thread_id)
            except Exception as exc:
                if thread_id is None or view.phase != "connecting" or not refused(exc):
                    raise
                # Muse answered and would not open the hub's chat. This one conversation goes to the
                # main chat; the next one asks for the hub's chat again.
                log.warning("call with %s: Muse would not open the hub chat (%s, HTTP %s); using the main chat "
                            "this once", agent.id, type(exc).__name__, getattr(exc, "status", "-"))
                self._toast(f"Muse would not open {name}'s hub chat just now. This conversation goes to the main chat.")
                reason = await talk(None)
            log.info("call with %s ended: %s", agent.id, reason)
            # The conversation may have added or moved an event: ask again shortly.
            if self.settings["calendar_sync"] == "hourly":
                agent.cal_ask_at = self._clock() + agent_calendar.AFTER_CALL_S
            await asyncio.sleep(TAIL_DRAIN_S)
        except asyncio.CancelledError:
            hung_up = True
            log.info("call with %s hung up", agent.id)
        except LookupError:
            failed = True
            self._toast(f"{spec['name']} is not paired.", "error")
        except Exception as exc:
            failed = True
            log.warning("call with %s failed: %s", agent.id, type(exc).__name__)
            self._toast(f"Could not reach {spec['name']}. Check the Wi-Fi and try again.", "error")
        finally:
            log.info("call with %s: %s", agent.id, audio.summary())
            self.call = None
            self._audio = None
            try:
                if failed or hung_up:
                    self.native.speakerFlush()      # otherwise let the last words finish
                self.native.micMode("off" if self._stopping else "wake")
                self.native.chime("error" if failed else "end")
                self._music_after()
            except Exception:
                log.exception("audio hand-back failed")
            self._changed()

    def _end_call(self) -> None:
        if self.call:
            self.call["task"].cancel()

    def _barge_in(self) -> None:
        call = self.call["holder"].get("call") if self.call else None
        if call is not None:
            task = asyncio.create_task(call.barge_in())
            task.add_done_callback(lambda done: done.cancelled() or done.exception())

    def push_mic(self, pcm) -> None:
        """Any thread: one captured frame while the mic is in call mode."""
        audio = self._audio
        if audio is not None:
            audio.push(pcm)

    # -- Pairing --------------------------------------------------------------------

    def _pair_start(self, agent_id: str) -> None:
        if agent_id not in self.agents:
            return
        if self.call:
            self._toast("End the conversation first.")
            return
        if self.pairing:
            self.pairing["flow"].close()
            self.pairing = None
        agent, spec = self.agents[agent_id], self._agent_spec(agent_id)
        box: dict = {}
        flow = PairingFlow(
            native=self.native, directory=agent.directory,
            on_step=lambda step, detail: self._post(self._pair_step, box.get("flow"), step, detail),
        )
        box["flow"] = flow
        self.pairing = {"agent": agent_id, "flow": flow, "step": "open", "detail": ""}
        try:
            flow.open()
        except ValueError:
            self.pairing = None
            self._toast(f"{spec['name']}'s SDK token is not valid. Copy it again from gadgets.muse.ai.", "error")
        except tls.TrustStoreError:
            self.pairing = None
            self._toast("The tablet's certificate store is not usable.", "error")
        except Exception as exc:
            self.pairing = None
            flow.close()
            log.exception("pairing could not open")
            self._toast(f"Bluetooth pairing could not start ({type(exc).__name__}).", "error")
        self._changed()

    def _pair_step(self, flow: PairingFlow, step: str, detail: str) -> None:
        if not self.pairing or self.pairing["flow"] is not flow:
            return
        agent_id = self.pairing["agent"]
        spec = self._agent_spec(agent_id)
        if step == "paired":
            self._toast(f"{spec['name']} is paired.")
            paired = self.agents[agent_id]
            paired.chat_created = paired.chat_refused = False    # a new pairing may be a new account
            paired.chat_id, paired.sync_chat_id = str(uuid.uuid4()), str(uuid.uuid4())
            paired.save_chat()
            paired.identity = identity.load_or_create(paired.directory)     # with this pairing's device id
            self._forget_control(paired)
            self._forget_agent_calendar(paired)
            self._start_link(self.agents[agent_id])
            self.pairing["step"], self.pairing["detail"] = "verifying", "Paired. Connecting"
        elif step == "closed":
            self.pairing = None
        elif step == "expired":
            self._toast("Pairing timed out.")
        elif step == "failed":
            self._toast(detail or "Pairing failed.", "error")
            self.pairing["step"], self.pairing["detail"] = step, detail
        else:
            self.pairing["step"], self.pairing["detail"] = step, detail
        self._changed()

    def _pair_cancel(self) -> None:
        if self.pairing:
            self.pairing["flow"].close()

    def ble_write(self, packet) -> None:
        """Any thread."""
        pairing = self.pairing
        if pairing:
            pairing["flow"].ble_write(packet)

    def ble_event(self, name: str, detail: str = "") -> None:
        """Any thread."""
        pairing = self.pairing
        if pairing:
            pairing["flow"].ble_event(str(name), str(detail or ""))

    def _unpair(self, agent_id: str) -> None:
        agent = self.agents.get(agent_id)
        if agent is None:
            return
        self._stop_link(agent)
        try:
            config.forget_owner(agent.directory)        # the pairing and everything the SDK kept beside it
        except OSError:
            config.delete_json(config.PAIRING_FILE, agent.directory)
        self._forget_control(agent)
        self._forget_agent_calendar(agent)
        agent.status, agent.detail = "unpaired", "Not set up"
        self._toast(f"{self._agent_spec(agent_id)['name']} was unpaired here. "
                    "Remove the device in the Muse app too.")
        self._changed()

    def _import_pairing(self, agent_id: str) -> None:
        agent = self.agents.get(agent_id)
        if agent is None:
            return
        problem = import_pairing(migrate.import_source(self.import_dir, agent_id), agent.directory)
        if problem:
            self._toast(problem, "error")
            return
        self._stop_link(agent)
        agent.identity = identity.load_or_create(agent.directory)
        self._start_link(agent)
        self._toast(f"Imported the pairing for {self._agent_spec(agent_id)['name']}.")

    def _set_token(self, agent_id: str, token) -> None:
        agent = self.agents.get(agent_id)
        if agent is None or not isinstance(token, str):
            return
        path = agent.directory / config.SDK_TOKEN_FILE
        token = token.strip()
        if not token:
            path.unlink(missing_ok=True)
            self._changed()
            return
        agent.directory.mkdir(mode=0o700, parents=True, exist_ok=True)
        previous = path.read_text(encoding="utf-8") if path.exists() else None
        fd = os.open(path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
        with os.fdopen(fd, "w", encoding="utf-8") as handle:
            handle.write(token + "\n")
        try:
            config.sdk_token(agent.directory)
        except ValueError:
            if previous is None:
                path.unlink(missing_ok=True)
            else:
                path.write_text(previous, encoding="utf-8")
            self._toast("That SDK token is not valid. Copy it again from gadgets.muse.ai.", "error")
            return
        self._toast("SDK token saved. Pair (or pair again) to use it.")
        self._changed()

    # -- Cards (also called by agents' commands, from worker threads) -------

    def _add_feed(self, agent_id: str, kind: str, title: str, text: str, minutes: float | None,
                  item_id: str | None = None, extra: dict | None = None) -> str:
        item_id = item_id or uuid.uuid4().hex[:10]
        stamp = now_ms()
        self.feed.insert(0, {"id": item_id, "agent": agent_id, "kind": kind, "title": title,
                             "text": text, "ts": stamp,
                             "expires": stamp + int(minutes * 60_000) if minutes else None,
                             **(extra or {})})
        del self.feed[MAX_FEED:]
        self._changed()
        return item_id

    def add_card(self, agent_id: str, kind: str, title: str, text: str, minutes: float,
                 buttons: list | None = None, checklist: list | None = None) -> str:
        item_id = uuid.uuid4().hex[:10]
        extra = {}
        if buttons:
            extra.update(buttons=buttons, answered=None)
        if checklist:
            extra["checklist"] = checklist
        if extra:
            self._ask(self._permit, agent_id, "views")      # refused cards never reach the screen
        self._post(self._add_feed, agent_id, kind, title, text, minutes, item_id, extra)
        return item_id

    def clear_cards(self, agent_id: str) -> int:
        def clear() -> int:
            before = len(self.feed)
            self.feed = [item for item in self.feed
                         if not (item["agent"] == agent_id and item["kind"] in ("card", "announce"))]
            self._changed()
            return before - len(self.feed)
        return self._ask(clear)

    def status_for_agent(self, agent_id: str) -> dict:
        def read() -> dict:
            return {
                "local_time": datetime.now(feeds.zone(self.settings["timezone"])).strftime("%A %Y-%m-%d %H:%M"),
                "timezone": self.settings["timezone"],
                "your_cards": [{key: item[key] for key in ("title", "text", "answered", "checklist")
                                if item.get(key) is not None} for item in self.feed
                               if item["agent"] == agent_id and item["kind"] in ("card", "announce")],
                "timers": [{"label": timer["label"],
                            "seconds_left": max(0, (timer["ends"] - now_ms()) // 1000),
                            **({"ringing": True} if timer["rang"] else {})}
                           for timer in self.timers],
                "in_conversation": bool(self.call),
                **self._control_status(agent_id),
            }
        return self._ask(read)

    # -- Background -------------------------------------------------------------------

    async def _tick_loop(self) -> None:
        while True:
            try:
                self.tick()
            except Exception:                   # each step has its own net; this one is for the loop itself
                log.exception("the once-a-second loop failed")
            await asyncio.sleep(1)

    def tick(self) -> None:
        """Once a second. Each step stands alone: one that fails is logged and tried again next
        second, and the others, the timers above all, carry on."""
        for name, step in (("timers", self._timers_tick), ("links", self._links_tick), *self._control_steps(),
                           ("calendar", self._calendar_sync_tick), ("cards", self._cards_tick)):
            try:
                step()
            except Exception:
                self._step_failed(name)
        self._beat = time.monotonic()

    def _step_failed(self, name: str) -> None:
        now = time.monotonic()
        last = self._step_errors.setdefault(name, {"at": now, "logged": float("-inf")})
        last["at"] = now
        if now - last["logged"] >= STEP_LOG_S:
            last["logged"] = now
            log.exception("the once-a-second step \"%s\" failed; the rest carries on", name)

    def _cards_tick(self) -> None:
        """Take down what has expired, and keep a copy of what is up for after a restart."""
        stamp = now_ms()
        if any(item["expires"] and item["expires"] <= stamp for item in self.feed):
            self.feed = [item for item in self.feed if not item["expires"] or item["expires"] > stamp]
            self._changed()
        if self._cards_touched:
            self._cards_touched = False
            self._keep.save(keep.CARDS_FILE, {"feed": [item for item in self.feed if item["kind"] in keep.CARD_KINDS],
                                              "views": list(self.views.values())})

    def _restore(self) -> None:
        """Timers, cards and views from before the restart. Never a reason not to start."""
        try:
            self._restore_timers()
            saved = config.load_json(keep.CARDS_FILE, self.files)
            self.feed = (self.feed + keep.read_cards(saved, self.agents, now_ms()))[:MAX_FEED]
            self.views = keep.read_views(saved, self.agents, now_ms())
        except Exception:
            log.exception("could not bring back timers and cards")

    async def _feeds_loop(self) -> None:
        while True:
            try:
                await self._feeds_round()
            except Exception:
                log.exception("loading weather, news and calendars failed; trying again in a minute")
                await asyncio.sleep(60)

    async def _feeds_round(self) -> None:
        now = time.monotonic()
        jobs = []
        if now >= self._due["weather"]:
            self._due["weather"] = now + WEATHER_EVERY_S
            jobs.append(self._load_weather())
        if now >= self._due["calendar"]:
            self._due["calendar"] = now + CALENDAR_EVERY_S
            jobs.append(self._load_calendar())
        if now >= self._due["news"]:
            self._due["news"] = now + NEWS_EVERY_S
            jobs.append(self._load_news())
        if jobs:
            await asyncio.gather(*jobs, return_exceptions=True)
        self._refresh.clear()
        try:
            await asyncio.wait_for(self._refresh.wait(), 60)
        except asyncio.TimeoutError:
            pass

    def _refresh_now(self, ask_agents: bool = True) -> None:
        self._due = {key: 0.0 for key in self._due}
        for agent in self.agents.values() if ask_agents else ():
            agent.cal_ask_at = self._clock()           # ask the agents again too
        if self._refresh is not None:
            self._refresh.set()

    async def _load_weather(self) -> None:
        location, unit = self.settings["location"], self.settings["unit"]
        if location["lat"] is None or location["lon"] is None:
            # A place that was typed but never found (offline at the time) is looked up again here.
            found = None
            if location["name"]:
                try:
                    found = await asyncio.to_thread(feeds.geocode, location["name"])
                except Exception:
                    found = None
                if found is not None and self.settings["location"]["name"] == location["name"]:
                    self.settings = {**self.settings, "location": found}
                    settings_store.save(self.files, self.settings)
                    location = found
            if found is None:
                self.weather = None         # no place set, or not found yet: the weather page says so
                if location["name"]:
                    self._due["weather"] = time.monotonic() + 120
                self._changed()
                return
        try:
            self.weather = await asyncio.to_thread(feeds.fetch_weather, location, unit, now_ms())
        except Exception as exc:
            log.warning("weather: %s", type(exc).__name__)
            self._due["weather"] = time.monotonic() + 120
        self._changed()

    async def _load_calendar(self) -> None:
        zone_name = self.settings["timezone"]
        start_ms, end_ms = feeds.week_window(now_ms(), zone_name)
        fetched, legend, error = await asyncio.to_thread(
            feeds.fetch_ics, self.settings["calendars"], start_ms, end_ms, zone_name)
        if error and not fetched and self._cal_fetched[0]:
            self._cal_fetched = (self._cal_fetched[0], self._cal_fetched[1], error)   # keep the last good week
        else:
            self._cal_fetched = (fetched, legend, error)
        self._compose_calendar()

    def _compose_calendar(self) -> None:
        """Rebuild what the calendar page shows from every source the hub holds."""
        start_ms, end_ms = feeds.week_window(now_ms(), self.settings["timezone"])
        fetched, legend, error = self._cal_fetched
        events = list(fetched)
        legend = list(legend)
        seen = {(event["title"].lower(), event["start"], event["end"]) for event in events}
        for spec in self.settings["agents"]:
            agent = self.agents.get(spec["id"])
            if agent is None or not spec["calendar"] or not agent.cal_updated or agent.cal_no_access:
                continue
            label = f"{spec['name']}'s calendar"
            legend.append({"id": f"agent:{spec['id']}", "name": label, "color": spec["color"],
                           "source": "agent", "account": ""})
            for event in agent.cal_events:
                key = (event["title"].lower(), event["start"], event["end"])
                if event["end"] <= start_ms or event["start"] >= end_ms or key in seen:
                    continue            # outside this week, or the same event from another source
                seen.add(key)
                events.append({**event, "calendar": event.get("calendar") or label, "color": spec["color"]})
        self.calendar = {"events": feeds.sort_events(events), "calendars": legend,
                         "updated": now_ms(), "error": error}
        self._changed()

    # -- Calendars from the agents ------------------------------------------------------

    def set_agent_calendar(self, agent_id: str, raw_events: list, no_access: bool) -> dict:
        """Any thread: an agent called ``hub.calendar.update``."""
        events, skipped = agent_calendar.parse_events(raw_events, self.settings["timezone"])

        def apply() -> None:
            agent = self.agents[agent_id]
            agent.cal_events = [] if no_access else events
            agent.cal_no_access = bool(no_access)
            agent.cal_updated = now_ms()
            agent.cal_waiting = agent.cal_unanswered = False
            agent.save_calendar()
            self._compose_calendar()

        self._post(apply)
        return {"accepted": 0 if no_access else len(events), "skipped": skipped}

    def _forget_agent_calendar(self, agent: Agent) -> None:
        agent.cal_events, agent.cal_updated, agent.cal_no_access = [], 0, False
        agent.cal_waiting = agent.cal_unanswered = False
        agent.cal_asked, agent.cal_ask_at, agent.cal_asked_ms = float("-inf"), 0.0, 0
        config.delete_json(CALENDAR_FILE, agent.directory)
        self._compose_calendar()

    def _calendar_sync_tick(self) -> None:
        """Ask agents for their owner's calendar when it is due. Called every second."""
        now = self._clock()
        for spec in self.settings["agents"]:
            agent = self.agents.get(spec["id"])
            if agent is None or not spec["calendar"]:
                continue
            if agent.cal_waiting and now - agent.cal_asked > agent_calendar.ANSWER_WITHIN_S:
                agent.cal_waiting, agent.cal_unanswered = False, True
                self._changed()
            session = agent.link.session if agent.link is not None else None
            if session is None or agent.cal_waiting or self.call:
                continue
            # Asked for outright (Refresh, or a hub with nothing to show yet) beats the schedule
            # and the night; the schedule itself never wakes anyone's phone at night.
            early = agent.cal_ask_at and now >= agent.cal_ask_at
            mode = self.settings["calendar_sync"]
            if mode == "hourly":
                due = now - agent.cal_asked > agent_calendar.ASK_EVERY_S
            else:
                due = agent_calendar.scheduled_due(mode, now_ms(), max(agent.cal_asked_ms, agent.cal_updated),
                                                   self.settings["timezone"])
            if due and not early and agent.cal_updated and self._is_night():
                due = False
            if early or due:
                agent.cal_ask_at = 0.0
                agent.cal_asked = now
                agent.cal_asked_ms = now_ms()
                agent.cal_waiting, agent.cal_unanswered = True, False
                task = asyncio.create_task(self._ask_for_calendar(agent, session))
                self._tasks.append(task)
                self._changed()
        self._tasks = [task for task in self._tasks if not task.done()]

    async def _ask_for_calendar(self, agent: Agent, session) -> None:
        start_ms, end_ms = feeds.week_window(now_ms(), self.settings["timezone"])
        text = agent_calendar.request_text(start_ms, end_ms, self.settings["timezone"])
        try:
            result = await asyncio.wait_for(session.send_chat(text, agent.sync_chat_id), 60)
            acknowledgement(result)
            self._chat_fine(agent, True)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.warning("%s: calendar request was not accepted (%s, HTTP %s)", agent.id, type(exc).__name__,
                        getattr(exc, "status", "-"))
            if getattr(exc, "status", None) == 409:
                self._chat_conflict(agent, session, True)
            if agent.cal_waiting:
                agent.cal_waiting, agent.cal_unanswered = False, True
                self._changed()

    async def _load_news(self) -> None:
        urls = self.settings["news_feeds"]
        items, sources, error = (await asyncio.to_thread(feeds.fetch_news, urls, now_ms())
                                 if urls else ([], [], None))
        if items or not self.news["items"]:
            self.news = {"items": items, "sources": sources, "updated": now_ms(), "error": error}
        else:
            self.news = {**self.news, "sources": sources, "error": error}
        self._changed()

    # -- Reading an article -------------------------------------------------------------

    def _open_article(self, link) -> None:
        """Open a headline in the reader. Only links the hub itself put on screen."""
        if self.call or not isinstance(link, str) or not link.lower().startswith("https://"):
            return
        item = next((entry for entry in self.news["items"] if entry.get("link") == link), None)
        if item is None:
            return
        self.native.openArticle(link, f"{item['source']}: {item['title']}"[:160])
        self.article = {"title": item["title"], "source": item["source"], "link": link}

    # -- Settings -------------------------------------------------------------------

    def _push_wake_phrases(self) -> None:
        phrases = [phrase for spec in self.settings["agents"] for phrase in spec["wake"]]
        self.native.wakePhrases(json.dumps(phrases))

    def _save_settings(self, raw, base=None) -> None:
        """``base``: what the sheet showed when it opened. Only what the person changed since is
        written, so an assistant's change made meanwhile stays."""
        self._undo = None               # a person's own save is not something to undo past
        if isinstance(raw, dict) and isinstance(base, dict):
            raw = settings_store.changed_only(base, raw, self.settings)
        self._apply_settings(settings_store.clean(raw))
        self._toast("Settings saved.")

    def _apply_settings(self, cleaned: dict) -> None:
        previous = self.settings
        self.settings = cleaned
        settings_store.save(self.files, cleaned)
        self._push_wake_phrases()
        self.native.speakerGain(cleaned["voice_gain"])
        if cleaned["wake_sensitivity"] != previous["wake_sensitivity"]:
            self.native.wakeSensitivity(cleaned["wake_sensitivity"])
        old, new = previous["location"], cleaned["location"]
        if new["name"] and new["name"] != old["name"] and (new["lat"], new["lon"]) == (old["lat"], old["lon"]):
            task = asyncio.create_task(self._geocode(new["name"]))
            self._tasks.append(task)
        for spec in cleaned["agents"]:
            before = next(a for a in previous["agents"] if a["id"] == spec["id"])
            agent = self.agents[spec["id"]]
            if before["name"] != spec["name"] and agent.task is not None:
                self._start_link(agent)      # re-register under the new name
        # Saving settings refetches weather, news and calendar links. It does not put the
        # agents to work (each request reaches their owner's phone) unless a calendar was just switched on.
        self._refresh_now(ask_agents=False)
        for spec in cleaned["agents"]:
            before = next(a for a in previous["agents"] if a["id"] == spec["id"])
            if spec["calendar"] and not before["calendar"]:
                self.agents[spec["id"]].cal_ask_at = self._clock()
        self._enforce_permissions()
        self._compose_calendar()        # names, colors and calendar switches may have changed
        self._changed()

    async def _geocode(self, name: str) -> None:
        try:
            found = await asyncio.to_thread(feeds.geocode, name)
        except Exception:
            found = None
        if found is None:
            self._toast(f"Could not find {name}. Enter latitude and longitude by hand.", "error")
            return
        if self.settings["location"]["name"] == name:
            self.settings = {**self.settings, "location": found}
            settings_store.save(self.files, self.settings)
            self._refresh_now()
            self._changed()

    # -- Commands from the screen -------------------------------------------------------

    def command(self, raw: str) -> None:
        """Any thread: a JSON command from the UI."""
        try:
            message = json.loads(raw)
        except (TypeError, ValueError):
            return
        if isinstance(message, dict) and isinstance(message.get("cmd"), str):
            self._post(self._dispatch, message)

    def _dispatch(self, message: dict) -> None:
        cmd, agent = message["cmd"], message.get("agent")
        try:
            if cmd == "get_state":
                self._flush()
                self.native.musicRefresh()      # the screen just loaded: it needs the album art again
            elif cmd == "music":
                self._music_ui(message)
            elif cmd == "start_call":
                self._start_call(agent)
            elif cmd == "end_call":
                self._end_call()
            elif cmd == "barge_in":
                self._barge_in()
            elif cmd == "pair_start":
                self._pair_start(agent)
            elif cmd == "pair_cancel":
                self._pair_cancel()
            elif cmd == "unpair":
                self._unpair(agent)
            elif cmd == "import_pairing":
                self._import_pairing(agent)
            elif cmd == "set_token":
                self._set_token(agent, message.get("token"))
            elif cmd == "save_settings":
                self._save_settings(message.get("settings"), message.get("base"))
            elif cmd == "dismiss":
                self.feed = [item for item in self.feed if item["id"] != message.get("id")]
                self._changed()
            elif cmd == "cancel_timer":
                if isinstance(message.get("id"), str):
                    self._stop_timers(message["id"])
            elif cmd == "stop_timers":
                self._stop_timers()
            elif cmd == "drawn":
                self._drawn = time.monotonic()
            elif cmd == "refresh":
                self._refresh_now()
            elif cmd == "open_article":
                self._open_article(message.get("link"))
            elif cmd == "ui_state":
                self._ui_state(message.get("page"), agent, message.get("id"))
            elif cmd == "design_undo":
                self._undo_design(message.get("token"))
            elif cmd == "design_stock":
                self._stock_design()
            elif cmd == "design_restore":
                self._restore_design(message.get("id"))
            elif cmd == "interact":
                self._interact(message)
            elif cmd == "house":
                self._house_ui(message)
            elif cmd == "live":
                self._live_ui(message.get("action"))
            elif cmd == "house_seen":
                self._house_seen()
            elif cmd == "house_setup":
                self._house_setup(message.get("agent"))
            elif cmd == "close_view":
                self._close_view(message.get("id"))
            elif cmd == "clear_tile":
                self._clear_tile(agent, message.get("slot"))
            elif cmd == "prompt_answer":
                self._answer_prompt(message.get("id"), message.get("accept"))
            elif cmd == "undo_settings":
                self._undo_settings(message.get("token"))
            elif cmd == "article_closed":
                self.article = None
            elif cmd == "reset_news_feeds":
                self.settings = {**self.settings,
                                 "news_feeds": copy.deepcopy(settings_store.DEFAULTS["news_feeds"])}
                settings_store.save(self.files, self.settings)
                self._due["news"] = 0.0
                self._refresh.set()
                self._toast("News feeds restored.")
                self._changed()
        except Exception:
            log.exception("command %s failed", cmd)
            self._toast("That did not work. Check the log.", "error")

    def mic_status(self, ok: bool, wake_ready: bool, detail: str) -> None:
        """Any thread."""
        def apply() -> None:
            self.mic = {"ok": bool(ok), "wake_ready": bool(wake_ready), "detail": str(detail or "")}
            self._changed()
        self._post(apply)
