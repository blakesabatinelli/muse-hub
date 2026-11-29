"""A realtime voice conversation with one agent, over the SDK's ``VoiceCall``."""

from __future__ import annotations

import asyncio
import logging
import time
from collections import deque
from numbers import Integral

from musegadget import __version__ as SDK_VERSION
from musegadget import config, muse_api
from musegadget.link_client import DeviceDescription, LinkSession
from musegadget.service import DEFAULT_NOISE_HOST
from musegadget.voice_call import (
    FRAME_BYTES, SAMPLE_RATE, SETTLE_SECONDS, AudioChunk, PlaybackFlushed, ResponseDone, ResponseStarted,
    TranscriptDelta, TranscriptDone, VoiceCall, Working, pcm_rms,
)

log = logging.getLogger(__name__)

VOICE_APP_ID = "hatch-web"      # the SDK CLI's default identity for voice calls
MIC_QUEUE_FRAMES = 8            # 320 ms, as the SDK's own live audio keeps
OVERALL_TIMEOUT_S = 600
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
        self.suppressed = 0             # times Muse heard speech and set it aside
        self.on_suppressed = None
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
            self.suppressed += 1
            if self.on_suppressed is not None:
                self.on_suppressed(self.suppressed)
        else:
            extra = "".join(f" {key}={self._token(received[key])}" for key in ("held", "reason", "status")
                            if key in received)
        log.info("call: Muse sent %s%s", self._token(kind), extra)

    def _server_error(self, event: dict) -> None:
        error = event.get("error") if isinstance(event.get("error"), dict) else {}
        log.warning("call: Muse reported an error (type %s, code %s)",
                    self._token(error.get("type")), self._token(error.get("code")))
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
    """

    def __init__(self, native) -> None:
        self._native = native
        self._mic: deque = deque(maxlen=MIC_QUEUE_FRAMES)
        self.gate = 0               # the microphone gate in force
        self.listening = True       # False while the agent's own voice is in the room
        self.frames_in = self.frames_loud = self.peak = 0
        self._recent: deque = deque(maxlen=FLOOR_WINDOW_FRAMES)
        self._all: list = []        # levels of every frame heard while listening, for the log
        # Where the time goes (times only, nothing that was said): from the wake phrase to the
        # microphone being open, and from the caller going quiet to the agent's first sound.
        self._born = time.monotonic()
        self._open_ms: int | None = None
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

    def floor(self) -> int | None:
        """The room's steady background over the last few seconds, or None if too early to say."""
        recent = sorted(self._recent)
        return percentile(recent, FLOOR_PERCENTILE) if len(recent) >= FLOOR_MIN_FRAMES else None

    def summary(self) -> str:
        levels = sorted(self._all)
        return (f"{self.frames_in * 0.04:.0f} s listened, levels low/middle/high "
                f"{percentile(levels, 0.2)}/{percentile(levels, 0.5)}/{percentile(levels, 0.9)}, "
                f"loudest {self.peak}, {self.frames_loud * 0.04:.1f} s above the gate (last gate {self.gate})"
                + (f"; microphone open after {self._open_ms} ms" if self._open_ms is not None else "")
                + (f"; replies began {'/'.join(str(w) for w in self.waits_ms[:12])} ms after speech ended"
                   if self.waits_ms else ""))

    async def frames(self):
        self._mic.clear()       # admission takes a moment: never replay pre-call capture
        if self._open_ms is None:
            self._open_ms = int((time.monotonic() - self._born) * 1000)
            log.info("timing: microphone open %d ms after the wake phrase", self._open_ms)
        while True:
            try:
                yield self._mic.popleft()
            except IndexError:
                await asyncio.sleep(0.01)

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
        self._working = False
        self._speaking_until = 0.0
        self._response = None

    def ready(self) -> None:
        self._set("listening")

    def handle(self, event) -> None:
        if isinstance(event, ResponseStarted):
            self._response = event.response_id
            self.caption = ""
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
    vms, status = await asyncio.to_thread(
        muse_api.fetch_vms_with_status, pairing["access_token"],
        muse_api.api_root(pairing.get("api_url_v2", "")),
    )
    if status != 200:
        raise ConnectionError("VM lookup failed")
    vm = next((v for v in vms if v["is_default"]), vms[0] if vms else None)
    if vm is None:
        raise ConnectionError("this Muse account has no VM")
    return vm


async def run_call(*, state_dir, identity, audio: HubAudio, view: CallView,
                   idle_timeout: float, mic_threshold: int, on_reply, holder: dict,
                   thread_id: str | None = None, adapt_gate: bool = False, on_suppressed=None,
                   session_factory=LinkSession, vm_lookup=default_vm) -> str:
    """Open a voice-only session for the agent paired in ``state_dir`` and talk
    until Muse hangs up, the room goes quiet, or the task is cancelled.

    ``thread_id`` puts the conversation in that Muse chat instead of the
    account's main chat; Muse must confirm the same thread or the call fails.
    ``holder["call"]`` is set to the live ``VoiceCall`` so the hub can barge in.
    Returns the SDK's reason string.
    """
    pairing = config.load_json(config.PAIRING_FILE, state_dir)
    if not pairing or not pairing.get("access_token"):
        raise LookupError("not paired")
    vm = await vm_lookup(pairing)
    session = session_factory(
        noise_host=pairing.get("noise_host") or DEFAULT_NOISE_HOST,
        vm_id=vm["vm_id"] or vm["vm_name"], vm_auth_token=vm["vm_auth_token"],
        app_id=VOICE_APP_ID, register_device=False,
        device=DeviceDescription(identity.node_id, "Kitchen hub voice", SDK_VERSION, {}),
        run_command=lambda *unused: {"ok": False, "error": "unsupported command"},
    )
    stop = asyncio.Event()
    connection = asyncio.create_task(session.run(stop))
    ticker = None
    try:
        await session.wait_transport_ready(35)

        def on_event(event) -> None:
            view.handle(event)
            # What happened and when, never what was said.
            if isinstance(event, ResponseStarted):
                log.info("call: the agent started a reply")
            elif isinstance(event, Working):
                log.info("call: the agent is %s", "working" if event.working else "idle")
            elif isinstance(event, TranscriptDone):
                log.info("call: reply finished (%d characters)", len(event.text))
            if isinstance(event, TranscriptDone) and (text := view.take_final()).strip():
                on_reply(text.strip())

        call = HubVoiceCall(session, device_id=identity.node_id, thread_id=thread_id, half_duplex=True,
                         mic_threshold=mic_threshold, idle_timeout=idle_timeout,
                         overall_timeout=OVERALL_TIMEOUT_S, on_event=on_event)
        call.on_suppressed = on_suppressed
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

        ticker = asyncio.create_task(tick())
        return await call.run(audio.frames(), audio, realtime_input=True)
    finally:
        holder.pop("call", None)
        if ticker is not None:
            ticker.cancel()
        stop.set()
        try:
            await asyncio.wait_for(connection, 3)
        except (Exception, asyncio.CancelledError):
            connection.cancel()
            await asyncio.gather(connection, return_exceptions=True)
        if ticker is not None:
            await asyncio.gather(ticker, return_exceptions=True)
