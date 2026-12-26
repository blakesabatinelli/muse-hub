"""A realtime voice conversation with one agent, over the SDK's ``VoiceCall``.

Two things make it feel immediate. Each agent has a ``VoiceLine``, a connection to its Muse opened
before anyone speaks. And nothing said after the wake phrase is thrown away: the microphone's
sound waits in ``HubAudio`` until Muse has opened the call, then goes out faster than it was
spoken until it has caught up with the speaker.
"""

from __future__ import annotations

import asyncio
import logging
import time
from collections import deque
from numbers import Integral

from musegadget import __version__ as SDK_VERSION
from musegadget import config, muse_api, server_hosts
from musegadget.link_client import DeviceDescription, LinkSession
from musegadget.service import select_vm
from musegadget.streaming import HTTPStatusError
from musegadget.voice_call import (
    FRAME_BYTES, FRAME_SECONDS, SAMPLE_RATE, SETTLE_SECONDS, TRANSPORT_READY_TIMEOUT_S, AudioChunk,
    InputSuppressed, PlaybackFlushed, ResponseDone, ResponseStarted, TranscriptDelta, TranscriptDone, VoiceCall,
    Working, pcm_rms,
)

log = logging.getLogger(__name__)

VOICE_APP_ID = "hatch-web"      # the SDK CLI's default identity for voice calls
KEEP_S = 45                     # sound kept while a call is opening; longer than any start that succeeds
OVERALL_TIMEOUT_S = 600
READY_S = (15, 30)              # how long Muse may take to accept a call: on the open line, then on a new one
PAUSE_FRAMES = 5                # 200 ms of quiet is a pause; gaps inside and between words are shorter
TALKING_LEVEL = 400             # quieter than this is nobody, however quiet the room
PLAYBACK_LEAD_S = 0.25          # how far ahead of real time audio is handed to the speaker
OUTPUT_LATENCY_S = 0.15         # speaker buffer: sound is still coming out this long after the last write


QUIET_ROOM = 200                # ambient level below which nothing is gated
GATE_OVER_AMBIENT = 1.6         # the gate sits this far above the room's loud moments
MAX_AUTO_GATE = 6000
# During the conversation the gate follows the room as the call microphone
# hears it (the wake-word microphone runs at another rate and reads quieter).
FLOOR_WINDOW_FRAMES = 200       # 8 s of 40 ms frames
FLOOR_MIN_FRAMES = 50           # 2 s before the first judgement
FLOOR_PERCENTILE = 0.2          # speech pauses; music and television mostly do not
GATE_OVER_FLOOR = 2.5
QUIET_FLOOR = 120


def gate_from_floor(floor: int) -> int:
    """The gate for a room whose steady background sits at ``floor``."""
    if floor < QUIET_FLOOR:
        return 0
    return min(MAX_AUTO_GATE, int(floor * GATE_OVER_FLOOR))


def percentile(sorted_levels: list, fraction: float) -> int:
    return sorted_levels[min(len(sorted_levels) - 1, int(len(sorted_levels) * fraction))] if sorted_levels else 0


def auto_threshold(ambient: int) -> int:
    """The microphone gate for a conversation, from how loud the room was just
    before it started.

    Everything the microphone hears goes to Muse, which decides when the
    speaker has finished by listening for silence. With a television on there
    is no silence: the turn never ends and the agent never answers, and the
    hub never sees the room go quiet either, so the conversation hangs open.
    A gate above the background turns the television into silence between the
    sentences of whoever is at the counter. In a quiet room there is no gate,
    which is how the hub always behaved.
    """
    if ambient < QUIET_ROOM:
        return 0
    return min(MAX_AUTO_GATE, int(ambient * GATE_OVER_AMBIENT))


class CallRefused(ConnectionError):
    """Muse answered, and would not open this call."""


def refused(error: BaseException) -> bool:
    """Whether Muse itself turned the call down (this chat, right now), as opposed to not being reached."""
    return isinstance(error, (CallRefused, HTTPStatusError, ValueError))


class HubVoiceCall(VoiceCall):
    """``VoiceCall`` with playback paced against a clock.

    The SDK's ``_play`` sleeps one chunk's duration after every write. Any
    time the loop spends elsewhere is added on top, so audio reaches the
    speaker slightly slower than it plays and the device runs dry over and
    over: on a slow tablet that is audible as constant stutter and crackle.
    Here each chunk has a deadline on a running clock and is handed over up
    to ``PLAYBACK_LEAD_S`` early, so a late wake-up is absorbed by the
    speaker's buffer instead of becoming a gap. Everything else, including
    the half-duplex microphone gate, behaves as in the SDK.
    """

    # What Muse tells the hub during a conversation, by event type only: the
    # log shows whether Muse heard a turn, held the microphone, or refused,
    # without ever holding what anybody said.
    QUIET_EVENTS = ("continuous_audio_video.delta", "response.output_audio_transcript.delta",
                    "response.output_audio.delta")
    TRACE_LIMIT = 300

    def __init__(self, *args, **kwargs) -> None:
        super().__init__(*args, **kwargs)
        self._traced = 0
        inner = self._reply_gate.event

        def event(received: dict) -> None:
            self._trace(received)
            inner(received)

        self._reply_gate.event = event

    @staticmethod
    def _token(value) -> str:
        if isinstance(value, bool):
            return str(value).lower()
        text = value if isinstance(value, str) else ""
        return text if 0 < len(text) <= 60 and all(ch.isalnum() or ch in "._-" for ch in text) else "?"

    def _trace(self, received: dict) -> None:
        kind = received.get("type")
        if kind in self.QUIET_EVENTS or self._traced >= self.TRACE_LIMIT:
            return
        self._traced += 1
        if kind == "hatch.voice.input_suppressed":
            # Every field, since this is the event that explains a silent agent. Values
            # pass only as single short tokens, so no sentence can get into the log.
            extra = "".join(f" {self._token(key)}={self._token(value) if isinstance(value, (str, bool)) else type(value).__name__}"
                            for key, value in received.items() if key != "type")
        else:
            extra = "".join(f" {key}={self._token(received[key])}" for key in ("held", "reason", "status")
                            if key in received)
        log.info("call: Muse sent %s%s", self._token(kind), extra)

    def _server_error(self, event: dict) -> None:
        error = event.get("error") if isinstance(event.get("error"), dict) else {}
        log.warning("call: Muse reported an error (type %s, code %s)",
                    self._token(error.get("type")), self._token(error.get("code")))
        if not self.ready.is_set():
            raise CallRefused("Muse would not open the call")
        super()._server_error(event)

    async def _play(self) -> None:
        play_end = 0.0      # when everything handed over so far will have finished playing
        while True:
            if not self._playback:
                await asyncio.sleep(0.01)
                continue
            if self._playing_until == 0:
                play_end = 0.0      # playback was flushed (barge-in or a new caller turn)
            pcm, audible, response_id = self._playback[0]
            pending = self._output.write(pcm)
            self._playback.popleft()
            self._playback_bytes -= len(pcm)
            self._audible_frames -= int(audible)
            if (self._on_event is not None and isinstance(pending, Integral)
                    and not isinstance(pending, bool)):
                self._pending_output.append((len(pcm), response_id))
                self._trim_output(pending)
            now = time.monotonic()
            play_end = max(play_end, now) + len(pcm) / (SAMPLE_RATE * 2)
            if audible:
                # Keep the microphone gated until the sound has left the speaker.
                self._playing_until = play_end + OUTPUT_LATENCY_S + SETTLE_SECONDS
                self._activity = now
            await asyncio.sleep(max(0.0, play_end - now - PLAYBACK_LEAD_S))


def to_bytes(data) -> bytes:
    """PCM from the native side as ``bytes``, whatever array type the bridge hands over."""
    if isinstance(data, (bytes, bytearray)):
        return bytes(data)
    try:
        return memoryview(data).tobytes()
    except TypeError:
        return bytes(value & 0xFF for value in data)


class HubAudio:
    """The audio object ``VoiceCall`` reads from and writes to.

    ``push`` is called from the native microphone thread; everything else
    runs on the event loop.

    What the microphone heard since the wake phrase waits here until the call is open. The SDK
    asks ``backlog_bytes`` how much is waiting and sends it up to three times as fast as it was
    said, so a question asked in the same breath as the name arrives whole and barely late.
    """

    def __init__(self, native) -> None:
        self._native = native
        self._mic: deque = deque(maxlen=int(KEEP_S / FRAME_SECONDS))
        self.gate = 0               # the microphone gate in force
        self.listening = True       # False while the agent's own voice is in the room
        self.frames_in = self.frames_loud = self.peak = 0
        self._recent: deque = deque(maxlen=FLOOR_WINDOW_FRAMES)
        self._all: list = []        # levels of every frame heard while listening, for the log
        # Where the time goes (times only, nothing that was said): from the wake phrase to the
        # microphone being open, and from the caller going quiet to the agent's first sound.
        self._born = time.monotonic()
        self._open_ms: int | None = None
        self._kept_s = 0.0
        self._last_loud = 0.0
        self._last_write = 0.0
        self.waits_ms: list[int] = []

    def push(self, pcm) -> None:
        pcm = to_bytes(pcm)
        if pcm and len(pcm) <= FRAME_BYTES and len(pcm) % 2 == 0:
            self._mic.append(pcm)
            if not self.listening:
                return              # the agent talking is neither the room nor the caller
            level = int(pcm_rms(pcm))
            self.frames_in += 1
            self.peak = max(self.peak, level)
            self._recent.append(level)
            if len(self._all) < 15000:
                self._all.append(level)
            if level >= max(300, self.gate):
                self.frames_loud += 1
                self._last_loud = time.monotonic()

    def asking(self, name_ms: int, ambient: int) -> bool | None:
        """After a wake phrase: True when they went on talking, False when they said the name and
        stopped, None when it is too soon to tell. ``ambient`` is how loud the room was before it.

        The first ``name_ms`` of what was kept may still be the name. When there is nothing else, it
        is thrown away here: Muse would answer the bare name, right over the question that follows.
        """
        if self._open_ms is not None:
            return True                         # the call has it already
        bar = max(TALKING_LEVEL, 2 * ambient)
        loud = [level >= bar for level in self._all]
        name = -(-name_ms // round(FRAME_SECONDS * 1000))
        if True not in loud:
            return False if len(loud) >= PAUSE_FRAMES else None
        first = loud.index(True)                # what was kept may begin a little before the name does
        pause = next((i for i in range(first, len(loud) - PAUSE_FRAMES + 1)
                      if not any(loud[i:i + PAUSE_FRAMES])), None)
        if pause is None:
            return True if len(loud) > name + PAUSE_FRAMES else None
        if pause > name or any(loud[pause:]):
            return True
        for _ in range(min(pause, len(self._mic))):
            self._mic.popleft()
        return False

    def floor(self) -> int | None:
        """The room's steady background over the last few seconds, or None if too early to say."""
        recent = sorted(self._recent)
        return percentile(recent, FLOOR_PERCENTILE) if len(recent) >= FLOOR_MIN_FRAMES else None

    def summary(self) -> str:
        levels = sorted(self._all)
        return (f"{self.frames_in * 0.04:.0f} s listened, levels low/middle/high "
                f"{percentile(levels, 0.2)}/{percentile(levels, 0.5)}/{percentile(levels, 0.9)}, "
                f"loudest {self.peak}, {self.frames_loud * 0.04:.1f} s above the gate (last gate {self.gate})"
                + (f"; Muse opened after {self._open_ms} ms with {self._kept_s:.1f} s waiting"
                   if self._open_ms is not None else "")
                + (f"; replies began {'/'.join(str(w) for w in self.waits_ms[:12])} ms after speech ended"
                   if self.waits_ms else ""))

    @property
    def backlog_bytes(self) -> int:
        """Sound the call has not taken yet. Every frame from the native side is a full one."""
        return len(self._mic) * FRAME_BYTES

    def __aiter__(self):
        return self.frames()        # the call reads this object itself, so it can see the backlog

    async def frames(self):
        if self._open_ms is None:
            self._open_ms = int((time.monotonic() - self._born) * 1000)
            self._kept_s = len(self._mic) * FRAME_SECONDS
            log.info("timing: Muse opened %d ms after the wake phrase, %.1f s of sound was waiting",
                     self._open_ms, self._kept_s)
        behind = bool(self._mic)
        while True:
            try:
                pcm = self._mic.popleft()
            except IndexError:
                if behind:
                    behind = False
                    log.info("timing: caught up %d ms after the wake phrase",
                             int((time.monotonic() - self._born) * 1000))
                await asyncio.sleep(0.01)
                continue
            yield pcm

    def write(self, pcm: bytes) -> int:
        now = time.monotonic()
        if now - self._last_write > 1.0:        # the first sound of a reply, not the middle of one
            if self._last_loud > self._last_write:
                wait = int((now - self._last_loud) * 1000)
                if len(self.waits_ms) < 200:
                    self.waits_ms.append(wait)
                log.info("timing: reply began %d ms after the last sound above the gate", wait)
            else:
                log.info("timing: the agent spoke first, %d ms after the wake phrase", int((now - self._born) * 1000))
        self._last_write = now
        return int(self._native.speakerWrite(pcm))

    def flush(self) -> int:
        return int(self._native.speakerFlush())


class CallView:
    """Turns the SDK's voice events into what the screen shows."""

    def __init__(self, on_change) -> None:
        self._on_change = on_change
        self.phase = "connecting"
        self.caption = ""
        self.final_text = ""
        self.replied = False            # the agent has started at least one answer
        self._working = False
        self._speaking_until = 0.0
        self._response = None

    def ready(self) -> None:
        if self.phase == "connecting":
            self._set("listening")

    def handle(self, event) -> None:
        if isinstance(event, ResponseStarted):
            self._response = event.response_id
            self.caption = ""
            self.replied = True
        elif isinstance(event, TranscriptDelta):
            self.caption = (self.caption + event.text)[-600:]
            self._on_change()
        elif isinstance(event, TranscriptDone):
            self.caption = event.text[-600:]
            self.final_text = event.text
            self._on_change()
        elif isinstance(event, AudioChunk):
            now = time.monotonic()
            self._speaking_until = max(self._speaking_until, now) + len(event.pcm) / (SAMPLE_RATE * 2)
            self._set("speaking")
        elif isinstance(event, PlaybackFlushed):
            self._speaking_until = 0.0
            self.tick()
        elif isinstance(event, Working):
            self._working = event.working
            self.tick()
        elif isinstance(event, ResponseDone):
            self.tick()

    def tick(self) -> None:
        if self.phase == "connecting":
            return
        if time.monotonic() < self._speaking_until + 0.25:
            self._set("speaking")
        elif self._working:
            self._set("thinking")
        else:
            self._set("listening")

    def take_final(self) -> str:
        text, self.final_text = self.final_text, ""
        return text

    def _set(self, phase: str) -> None:
        if phase != self.phase:
            self.phase = phase
            self._on_change()


async def default_vm(pairing: dict) -> dict:
    vms, status = await asyncio.wait_for(asyncio.to_thread(
        muse_api.fetch_vms_with_status, pairing["access_token"],
        muse_api.api_root(pairing.get("api_url_v2", "")),
    ), muse_api.FETCH_TIMEOUT_S)
    if status != 200:
        raise ConnectionError("VM lookup failed")
    vm = select_vm(vms, pairing.get("preferred_vm_id"))        # the one the agent's own link uses
    if vm is None:
        raise ConnectionError("this Muse account has no VM")
    return vm


LINE_FIRST_S = 3.0              # after the agent's own link is up, so two agents do not all connect at once
LINE_PAUSE_S = (2.0, 600.0)     # between a line ending and the next: shortest and longest
LINE_GOOD_S = 300.0             # a line that lasted this long was no trouble: the next one opens promptly
LINE_ANSWER_S = 2.0             # a line in use must answer a ping within this long


class VoiceLine:
    """One agent's line for conversations: a second connection to its Muse, open before anyone speaks.

    Opening one takes most of a second (looking up the agent's machine, TLS, the Noise handshake),
    which used to be spent after the wake phrase. The line registers no device, so Muse keeps sending
    this hub's commands over the agent's own link. Conversations share it, one after another.

    Muse may close a line that sits idle. ``hold`` opens the next one, with longer pauses when lines
    keep ending early, and a conversation that finds none open simply opens it itself.
    """

    def __init__(self, directory, identity, *, session_factory=LinkSession, vm_lookup=default_vm) -> None:
        self._directory = directory
        self._identity = identity
        self._session_factory = session_factory
        self._vm_lookup = vm_lookup
        self._lock = asyncio.Lock()             # one opening at a time
        self._session = None
        self._connection: asyncio.Task | None = None
        self._stop: asyncio.Event | None = None
        self._dropped = asyncio.Event()         # the line was given up from this side
        self._nudged = asyncio.Event()
        self.node_id = ""

    @property
    def is_open(self) -> bool:
        return self._session is not None and not self._connection.done()

    async def take(self) -> tuple[LinkSession, bool]:
        """The open line, opening it first if need be, and whether it was open already."""
        async with self._lock:
            if self.is_open:
                return self._session, True
            await self._open()
            return self._session, False

    async def _open(self) -> None:
        pairing = config.load_json(config.PAIRING_FILE, self._directory)
        if not pairing or not pairing.get("access_token"):
            raise LookupError("not paired")
        vm = await self._vm_lookup(pairing)
        node_id = self._identity.for_pairing(pairing).node_id
        session = self._session_factory(
            noise_host=server_hosts.noise_host(pairing.get("noise_host")),
            vm_id=muse_api.vm_session_id(vm), vm_auth_token=vm["vm_auth_token"],
            app_id=VOICE_APP_ID, register_device=False,
            device=DeviceDescription(node_id, "Kitchen hub voice", SDK_VERSION, {}),
            run_command=lambda *unused: {"ok": False, "error": "unsupported command"},
        )
        stop = asyncio.Event()
        connection = asyncio.create_task(session.run(stop))
        connection.add_done_callback(lambda task: task.cancelled() or task.exception())
        try:
            await session.wait_transport_ready(TRANSPORT_READY_TIMEOUT_S)
        except BaseException:
            stop.set()
            connection.cancel()
            await asyncio.gather(connection, return_exceptions=True)
            raise
        self.node_id = node_id
        self._session, self._connection, self._stop = session, connection, stop

    async def drop(self, session=None) -> None:
        """Close the line (only if it is still ``session``, when given). The next one is a new connection."""
        if self._session is None or (session is not None and session is not self._session):
            return
        connection, stop = self._connection, self._stop
        self._session = self._connection = self._stop = None
        self._dropped.set()
        stop.set()
        try:
            await asyncio.wait_for(connection, 3)
        except asyncio.CancelledError:
            connection.cancel()
            await asyncio.gather(connection, return_exceptions=True)
            raise
        except Exception:
            connection.cancel()
            await asyncio.gather(connection, return_exceptions=True)

    async def check(self, session) -> None:
        """Close ``session`` if it does not answer. A router or a Wi-Fi hop can forget a quiet connection
        without telling either end; a conversation started on one would wait for nothing. Closing it
        fails that conversation at once, and it starts again on a new line with every word kept."""
        ping = getattr(getattr(session, "_ws", None), "ping", None)
        if ping is None:
            return

        async def answered() -> None:
            await (await ping())

        try:
            await asyncio.wait_for(answered(), LINE_ANSWER_S)
        except asyncio.CancelledError:
            raise
        except Exception as exc:
            log.info("voice line: no answer (%s); opening another", type(exc).__name__)
            await self.drop(session)

    def nudge(self) -> None:
        """Muse can be reached again: open the next line now instead of sitting out the pause."""
        self._nudged.set()

    async def hold(self) -> None:
        """Keep a line open until cancelled: the body of its own task."""
        shortest, longest = LINE_PAUSE_S
        pause = shortest
        await asyncio.sleep(LINE_FIRST_S)
        while True:
            self._nudged.clear()
            opened, why = time.monotonic(), "dropped"
            try:
                await self.take()
                self._dropped.clear()
                connection = self._connection
                if connection is not None:
                    dropped = asyncio.create_task(self._dropped.wait())
                    try:
                        await asyncio.wait({connection, dropped}, return_when=asyncio.FIRST_COMPLETED)
                    finally:
                        dropped.cancel()
                    if connection.done() and not connection.cancelled():
                        error = connection.exception()
                        why = type(error).__name__ if error is not None else str(
                            getattr(connection.result(), "value", connection.result()))
            except Exception as exc:
                why = f"could not open, {type(exc).__name__}"
            lasted = time.monotonic() - opened
            pause = shortest if lasted >= LINE_GOOD_S else min(pause * 2, longest)
            log.info("voice line: ended after %d s (%s); the next one in %d s", lasted, why, pause)
            try:
                await asyncio.wait_for(self._nudged.wait(), pause)
                pause = shortest
            except asyncio.TimeoutError:
                pass


async def run_call(*, state_dir, identity, audio: HubAudio, view: CallView,
                   idle_timeout: float, mic_threshold: int, on_reply, holder: dict,
                   thread_id: str | None = None, adapt_gate: bool = False, on_suppressed=None,
                   line: VoiceLine | None = None,
                   session_factory=LinkSession, vm_lookup=default_vm) -> str:
    """Talk with the agent paired in ``state_dir`` until Muse hangs up, the room goes quiet, or the
    task is cancelled.

    ``line`` is the agent's standing voice line; without one, a line is opened for this call only.
    ``thread_id`` puts the conversation in that Muse chat instead of the account's main chat; Muse
    must confirm the same thread or the call fails. ``holder["call"]`` is set to the live
    ``VoiceCall`` so the hub can barge in. Returns the SDK's reason string.
    """
    own = line is None
    if own:
        line = VoiceLine(state_dir, identity, session_factory=session_factory, vm_lookup=vm_lookup)
    try:
        while True:
            session, standing = await line.take()
            try:
                return await _talk(line, session, standing, audio=audio, view=view, idle_timeout=idle_timeout,
                                   mic_threshold=mic_threshold, on_reply=on_reply, holder=holder,
                                   thread_id=thread_id, adapt_gate=adapt_gate, on_suppressed=on_suppressed)
            except Exception as exc:
                if not standing or view.phase != "connecting" or refused(exc):
                    raise
                # The line looked open and was not. Every word is still waiting, so ask on a new one.
                log.info("call: the open line did not carry it (%s); trying a new one", type(exc).__name__)
                await line.drop(session)
    finally:
        if own:
            await line.drop()


async def _talk(line: VoiceLine, session, standing: bool, *, audio, view, idle_timeout, mic_threshold, on_reply,
                holder, thread_id, adapt_gate, on_suppressed) -> str:
    """One call on ``session``, which stays open afterwards unless the call left it in doubt."""
    def on_event(event) -> None:
        view.handle(event)
        # What happened and when, never what was said.
        if isinstance(event, ResponseStarted):
            log.info("call: the agent started a reply")
        elif isinstance(event, Working):
            log.info("call: the agent is %s", "working" if event.working else "idle")
        elif isinstance(event, TranscriptDone):
            log.info("call: reply finished (%d characters)", len(event.text))
        elif isinstance(event, InputSuppressed) and on_suppressed is not None:
            on_suppressed()
        if isinstance(event, TranscriptDone) and (text := view.take_final()).strip():
            on_reply(text.strip())

    call = HubVoiceCall(session, device_id=line.node_id, thread_id=thread_id, half_duplex=True, screen=True,
                        mic_threshold=mic_threshold, idle_timeout=idle_timeout,
                        ready_timeout=READY_S[0] if standing else READY_S[1],
                        overall_timeout=OVERALL_TIMEOUT_S, on_event=on_event)
    holder["call"] = call

    async def tick() -> None:
        await call.ready.wait()
        view.ready()
        logged = audio.gate
        while True:
            await asyncio.sleep(0.2)
            view.tick()
            audio.listening = not call._gated()
            floor = audio.floor() if adapt_gate else None
            if floor is not None:
                gate = gate_from_floor(floor)
                call.mic_threshold = audio.gate = gate
                if abs(gate - logged) > max(150, 0.3 * logged):
                    log.info("call: room floor %d, microphone gate now %d", floor, gate)
                    logged = gate

    helpers = [asyncio.create_task(tick())]
    if standing:
        helpers.append(asyncio.create_task(line.check(session)))
    try:
        return await call.run(audio, audio, realtime_input=True)
    except Exception:
        if call.ready.is_set():
            view.ready()            # it was a conversation: whoever handles this must not start it over
            if call.reason and call.cleanup_error is not None:
                return call.reason  # it had ended by itself, and only saying goodbye went wrong
        raise
    finally:
        holder.pop("call", None)
        for task in helpers:
            task.cancel()
        await asyncio.gather(*helpers, return_exceptions=True)
        if call.cleanup_error is not None or call.media_drain_incomplete:
            # Muse did not confirm that the call ended. Closing the connection ends it for certain.
            await line.drop(session)
