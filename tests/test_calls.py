"""A whole conversation against the SDK's fake Muse VM: real Noise handshake,
real VoiceCall, our audio adapter, our screen model."""

import asyncio
import base64
import json
import struct
import time

import pytest

pytest.importorskip("test_voice_events", reason="needs the Muse SDK's test fakes")
from test_link_client import FakeVm, Pipe  # noqa: E402
from test_streaming import chunk  # noqa: E402
from test_voice_call import FIXTURE, TONE, admit, hangup, line, response  # noqa: E402
from test_voice_events import audio, created, done, said, settled, transcript, turn  # noqa: E402

from hubcore import calls as calls_module  # noqa: E402
from hubcore.calls import CallView, HubAudio, HubVoiceCall, VoiceLine, refused, run_call, to_bytes  # noqa: E402
from musegadget.streaming import HTTPStatusError  # noqa: E402
from musegadget.voice_call import FRAME_BYTES, VoiceCall  # noqa: E402
from musegadget import config  # noqa: E402
from musegadget.identity import Identity  # noqa: E402

IDENT = Identity("02:00:00:00:00:01")
# Paired with an older hub: the id its tokens were issued for is the one it keeps using.
PAIRING = {"access_token": "dev", "refresh_token": "r", "node_id": "homelink-000001"}
THREAD = FIXTURE["thread_id"]


async def one_vm(pairing):
    assert pairing["access_token"] == "dev"
    return {"vm_id": "vm-9", "vm_name": "muse", "vm_auth_token": "vm-token", "is_default": True}


class FakeMuse:
    """Hands out one fake VM per connection the hub opens, newest last."""

    def __init__(self, monkeypatch):
        self.vms, self.urls = [], []

        async def connect(url, **kwargs):
            self.urls.append((url, kwargs["additional_headers"]))
            to_device, to_vm = asyncio.Queue(), asyncio.Queue()
            self.vms.append(FakeVm(Pipe(to_vm, to_device)))
            self.pipes = getattr(self, "pipes", []) + [Pipe(to_device, to_vm)]
            return self.pipes[-1]

        monkeypatch.setattr("musegadget.link_client._connect_within_origin", lambda: connect)

    async def vm(self, number):
        await until(lambda: len(self.vms) > number)
        await self.vms[number].handshake()
        return self.vms[number]


def numbered(n):
    """40 ms of loud sound whose first sample is its number."""
    return struct.pack("<960h", n, *([6000, -6000] * 480)[:959])


async def heard(vm, count, timeout=5.0):
    """The numbers of the first ``count`` numbered frames Muse was sent, and when each came."""
    numbers, times = [], []

    async def listen():
        while len(numbers) < count:
            frame = await vm.next_frame()
            event = json.loads(frame.value.data) if frame.kind == "body_chunk" and frame.value.data else {}
            if event.get("type") == "input_audio_buffer.append":
                n = struct.unpack_from("<h", base64.b64decode(event["audio"]))[0]
                if 1 <= n <= 500:
                    numbers.append(n)
                    times.append(time.monotonic())
    await asyncio.wait_for(listen(), timeout)
    return numbers, times


def talk(tmp_path, native, **options):
    """Start a conversation. Returns (its task, the audio object, the screen's view)."""
    audio_io = options.pop("audio", None) or HubAudio(native)
    view = CallView(lambda: None)
    task = asyncio.create_task(run_call(
        state_dir=tmp_path, identity=IDENT, audio=audio_io, view=view, idle_timeout=20, mic_threshold=0,
        on_reply=lambda text: None, holder={}, vm_lookup=one_vm, **{"thread_id": THREAD, **options}))
    return task, audio_io, view


async def stop(*tasks, vm=None):
    """Cancel tasks. With ``vm``, Muse confirms the end of the call, as it does."""
    async def confirm():
        while True:
            frame = await vm.next_frame()
            if frame.kind == "request" and frame.value.path == "/voice/end-call":
                await response(vm, frame.stream_id, b'{"ok":true,"result":{"ok":true}}', end=True)
            elif frame.kind == "body_chunk" and frame.value.end_body:
                await chunk(vm, frame.stream_id, end=True)
    muse = asyncio.create_task(confirm()) if vm is not None else None
    for task in tasks:
        task.cancel()
    await asyncio.gather(*tasks, return_exceptions=True)
    if muse is not None:
        muse.cancel()
        await asyncio.gather(muse, return_exceptions=True)


async def until(check, timeout=3.0):
    deadline = asyncio.get_running_loop().time() + timeout
    while not check():
        assert asyncio.get_running_loop().time() < deadline, "condition never became true"
        await asyncio.sleep(0.01)


def test_a_conversation_end_to_end(tmp_path, native, monkeypatch):
    config.save_json(config.PAIRING_FILE, PAIRING, tmp_path)
    replies, phases, urls = [], [], []

    async def scenario():
        incoming, outgoing = asyncio.Queue(), asyncio.Queue()

        async def connect(url, **kwargs):
            urls.append((url, kwargs["additional_headers"]))
            return Pipe(incoming, outgoing)

        monkeypatch.setattr("musegadget.link_client._connect_within_origin", lambda: connect)
        vm = FakeVm(Pipe(outgoing, incoming))
        audio_io = HubAudio(native)
        view = CallView(lambda: phases.append(view.phase))
        holder = {}
        task = asyncio.create_task(run_call(
            state_dir=tmp_path, identity=IDENT, audio=audio_io, view=view, idle_timeout=20,
            mic_threshold=0, on_reply=replies.append, holder=holder, vm_lookup=one_vm,
            thread_id=FIXTURE["thread_id"]))
        try:
            await vm.handshake()
            assert view.phase == "connecting"
            # The helper checks the whole record, so it also says: the hub names no device class. Muse
            # drops speech it takes as meant for somebody else when a call says it is a wearable.
            media, start = await admit(vm, device_id="homelink-000001", thread_id=THREAD, screen=True)
            await until(lambda: view.phase == "listening")
            assert "call" in holder

            # The microphone thread pushes a frame; it reaches Muse as an append.
            audio_io.push(TONE)
            while True:
                event = json.loads((await vm.next_frame()).value.data)
                if event["type"] == "input_audio_buffer.append" and base64.b64decode(event["audio"]) == TONE:
                    break

            await chunk(vm, media, b"".join(map(line, [
                turn("item-1", "sub-1"), created("r1"), said("Tacos "), audio("p1", TONE),
                said("at six thirty."), transcript("Tacos at six thirty."), done("r1"), settled("sub-1")])))
            await until(lambda: bytes(native.speaker) == TONE)
            assert "speaking" in phases and view.caption == "Tacos at six thirty."
            await until(lambda: view.phase == "listening")
            assert replies == ["Tacos at six thirty."]

            task.cancel()                       # the user taps End
            await hangup(vm, media, start)
            with pytest.raises(asyncio.CancelledError):
                await task
            assert "call" not in holder
        finally:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)

    asyncio.run(asyncio.wait_for(scenario(), 15))
    url, headers = urls[0]
    assert url == "wss://hatch.metaaivm.com/v1/noise?vm_id=vm-9&app_id=hatch-web"
    assert headers == {"Authorization": "Bearer vm-token"}
    assert phases[0] == "listening" and "thinking" in phases


def test_an_unpaired_agent_cannot_be_called(tmp_path, native):
    async def scenario():
        await run_call(state_dir=tmp_path, identity=IDENT, audio=HubAudio(native),
                       view=CallView(lambda: None), idle_timeout=20, mic_threshold=0,
                       on_reply=print, holder={})
    with pytest.raises(LookupError):
        asyncio.run(scenario())


def test_the_microphone_keeps_what_was_said_is_bounded_and_rejects_bad_frames(native):
    audio_io = HubAudio(native)
    for index in range(20):
        audio_io.push(bytes([index, 0]) * 960)
    audio_io.push(b"\x01")                 # odd length
    audio_io.push(b"\x00" * 4000)          # longer than one frame
    assert audio_io.backlog_bytes == 20 * FRAME_BYTES and audio_io._mic[0][:1] == bytes([0])
    for _ in range(3000):                  # two minutes of a call that never opens
        audio_io.push(bytes(FRAME_BYTES))
    assert audio_io.backlog_bytes == int(calls_module.KEEP_S / 0.04) * FRAME_BYTES


# -- Every word from the wake phrase on --------------------------------------------------------------

def test_a_question_asked_in_one_breath_reaches_muse_whole_and_hardly_late(tmp_path, native, monkeypatch):
    """1.2 s of speech starts the moment the name is heard; Muse opens the call 0.5 s later."""
    config.save_json(config.PAIRING_FILE, PAIRING, tmp_path)

    async def scenario():
        muse = FakeMuse(monkeypatch)
        task, audio_io, _ = talk(tmp_path, native)
        started = time.monotonic()

        async def speak():
            for n in range(1, 31):
                audio_io.push(numbered(n))
                await asyncio.sleep(max(0, started + n * 0.04 - time.monotonic()))
            while True:
                audio_io.push(bytes(FRAME_BYTES))
                await asyncio.sleep(0.04)
        speaker = asyncio.create_task(speak())
        vm = await muse.vm(0)
        await asyncio.sleep(max(0, started + 0.5 - time.monotonic()))
        await admit(vm, device_id="homelink-000001", thread_id=THREAD, screen=True)
        opened = time.monotonic() - started
        numbers, times = await heard(vm, 30)
        assert numbers == list(range(1, 31))                    # every frame, in order, once
        assert opened > 0.45                                    # so a third of it was said into a closed line
        assert times[-1] - started - 30 * 0.04 < 0.3            # and the last word was hardly late
        await stop(task, speaker, vm=vm)
    asyncio.run(asyncio.wait_for(scenario(), 20))


def after_the_name(native, *levels):
    """A HubAudio that has heard one 40 ms frame at each of these levels since the wake phrase."""
    audio_io = HubAudio(native)
    for level in levels:
        audio_io.push(struct.pack("<960h", *([level] * 960)))
    return audio_io


@pytest.mark.parametrize("what, levels, name_ms, ambient, asking, kept", [
    ("nothing heard yet", [], 290, 0, None, 0),
    ("the end of the name, and too soon to tell", [3000] * 3 + [90] * 2, 290, 0, None, 5),
    ("hey bob ... and a pause: the name is forgotten", [3000] * 3 + [90] * 6, 290, 0, False, 6),
    ("the name already over when the microphone switched", [90] * 6, 290, 0, False, 6),
    ("hey bob what's for dinner, in one breath", [3000] * 14, 290, 0, True, 14),
    ("still inside what may be the name", [3000] * 12, 290, 0, None, 12),
    ("hey bob, stop", [3000] * 12 + [90] * 5, 290, 0, True, 17),
    ("hey bob ... what's for dinner, before any chime", [3000] * 3 + [90] * 5 + [2500] * 2, 290, 0, True, 10),
    ("the place is a rough guess, so more may be the name", [3000] * 14 + [90] * 5, 620, 0, False, 5),
    ("a rough guess that begins before the name does", [20] * 4 + [3000] * 9 + [90] * 5, 620, 0, False, 5),
    ("a rough guess, and a word after it", [3000] * 21 + [90] * 4, 620, 0, True, 25),
    ("the television talks on, no louder than before", [3000] * 3 + [900] * 6, 290, 700, False, 6),
    ("the television talks on, and so does the caller", [3000] * 3 + [900] * 6 + [3000], 290, 700, True, 10),
])
def test_a_bare_name_is_told_from_a_question(native, what, levels, name_ms, ambient, asking, kept):
    audio_io = after_the_name(native, *levels)
    assert audio_io.asking(name_ms, ambient) is asking, what
    assert audio_io.backlog_bytes == kept * 1920, what


def test_nothing_is_taken_back_from_a_call_that_has_it(native):
    async def scenario():
        audio_io = after_the_name(native, *[3000] * 3, *[90] * 6)
        frames = audio_io.frames()
        await anext(frames)
        assert audio_io.asking(290, 0) is True and audio_io.backlog_bytes == 8 * 1920
    asyncio.run(scenario())


# -- The line that is open before anyone speaks ----------------------------------------------------------

def test_conversations_share_one_open_line(tmp_path, native, monkeypatch):
    config.save_json(config.PAIRING_FILE, PAIRING, tmp_path)

    async def scenario():
        muse = FakeMuse(monkeypatch)
        line_ = VoiceLine(tmp_path, IDENT, vm_lookup=one_vm)
        opening = asyncio.create_task(line_.take())
        vm = await muse.vm(0)
        session, was_open = await opening
        assert line_.is_open and was_open is False
        for _ in range(2):
            task, audio_io, view = talk(tmp_path, native, line=line_)
            audio_io.push(numbered(7))
            media, start = await admit(vm, device_id="homelink-000001", thread_id=THREAD, screen=True)
            assert (await heard(vm, 1))[0] == [7]
            task.cancel()
            await hangup(vm, media, start)
            await asyncio.gather(task, return_exceptions=True)
            assert line_.is_open and (await line_.take())[0] is session
        assert len(muse.vms) == 1                               # one connection for all of it
        await line_.drop()
        assert not line_.is_open
    asyncio.run(asyncio.wait_for(scenario(), 20))


def test_a_line_that_only_looks_open_costs_a_moment_and_not_the_words(tmp_path, native, monkeypatch):
    """The Wi-Fi forgot the connection: nothing comes back on it, and no ping is answered."""
    config.save_json(config.PAIRING_FILE, PAIRING, tmp_path)
    monkeypatch.setattr(calls_module, "LINE_ANSWER_S", 0.15)

    async def scenario():
        muse = FakeMuse(monkeypatch)
        line_ = VoiceLine(tmp_path, IDENT, vm_lookup=one_vm)
        opening = asyncio.create_task(line_.take())
        await muse.vm(0)
        await opening

        async def ping():
            return asyncio.get_running_loop().create_future()       # a pong that never comes
        muse.pipes[0].ping = ping
        task, audio_io, _ = talk(tmp_path, native, line=line_)
        for n in range(1, 11):
            audio_io.push(numbered(n))
        vm = await muse.vm(1)                                       # it asks again on a new line by itself
        await admit(vm, device_id="homelink-000001", thread_id=THREAD, screen=True)
        assert (await heard(vm, 10))[0] == list(range(1, 11))
        assert line_.is_open
        await stop(task, vm=vm)
        await line_.drop()
    asyncio.run(asyncio.wait_for(scenario(), 20))


def test_muse_turning_a_call_down_is_not_mistaken_for_a_broken_line(tmp_path, native, monkeypatch):
    config.save_json(config.PAIRING_FILE, PAIRING, tmp_path)

    async def scenario():
        muse = FakeMuse(monkeypatch)
        line_ = VoiceLine(tmp_path, IDENT, vm_lookup=one_vm)
        opening = asyncio.create_task(line_.take())
        vm = await muse.vm(0)
        await opening
        task, _, view = talk(tmp_path, native, line=line_)
        request = await vm.next_frame()
        await response(vm, request.stream_id, b"{}", status=503, end=True)

        async def confirm():
            while True:
                frame = await vm.next_frame()
                if frame.kind == "request":
                    await response(vm, frame.stream_id, b'{"ok":true,"result":{"ok":true}}', end=True)
        helper = asyncio.create_task(confirm())
        with pytest.raises(HTTPStatusError) as failure:
            await task
        assert failure.value.status == 503 and refused(failure.value) and view.phase == "connecting"
        assert len(muse.vms) == 1                                   # not tried again behind anyone's back
        await stop(helper)
        await line_.drop()
    asyncio.run(asyncio.wait_for(scenario(), 20))


def test_lines_that_keep_ending_are_opened_less_and_less_often(tmp_path, monkeypatch):
    """Muse may not want a line that sits idle. The hub does not argue with it all day."""
    monkeypatch.setattr(calls_module, "LINE_FIRST_S", 0)
    pauses, opened = [], []
    nudge = {"after": 5}

    async def scenario():
        line_ = VoiceLine(tmp_path, IDENT)

        async def open_and_end():
            opened.append(1)
            line_._session = object()

            async def ends():
                return "closed"
            line_._connection = asyncio.create_task(ends())
        monkeypatch.setattr(line_, "_open", open_and_end)
        real = asyncio.wait_for

        async def wait_for(awaitable, timeout):
            if timeout is not None and timeout >= 2:
                pauses.append(timeout)
                if len(pauses) == nudge["after"]:
                    line_.nudge()
                timeout = 0.01
            return await real(awaitable, timeout)
        monkeypatch.setattr(calls_module.asyncio, "wait_for", wait_for)
        task = asyncio.create_task(line_.hold())
        await until(lambda: len(pauses) >= 14)
        await stop(task)
    asyncio.run(asyncio.wait_for(scenario(), 20))
    assert pauses[:5] == [4, 8, 16, 32, 64]
    assert pauses[5] == 4                                           # Muse came back: no need to sit it out
    assert max(pauses) <= calls_module.LINE_PAUSE_S[1] and len(opened) == len(pauses)


def test_a_goodbye_muse_does_not_confirm_still_ends_as_a_conversation(tmp_path, native, monkeypatch):
    config.save_json(config.PAIRING_FILE, PAIRING, tmp_path)

    async def scenario():
        muse = FakeMuse(monkeypatch)
        line_ = VoiceLine(tmp_path, IDENT, vm_lookup=one_vm)
        opening = asyncio.create_task(line_.take())
        vm = await muse.vm(0)
        await opening
        task, _, view = talk(tmp_path, native, line=line_)
        media, start = await admit(vm, device_id="homelink-000001", thread_id=THREAD, screen=True)
        await until(lambda: view.phase == "listening")
        await chunk(vm, media, end=True)                            # Muse hangs up
        await hangup(vm, media, start, status=500, media_ended=True)
        assert await task == "remote_end"                           # not "could not reach"
        assert not line_.is_open                                    # closing the line ends it for certain
    asyncio.run(asyncio.wait_for(scenario(), 20))


def test_bridge_arrays_become_bytes():
    assert to_bytes(bytearray(b"\x01\xff")) == b"\x01\xff"
    assert to_bytes(memoryview(b"\x80\x7f")) == b"\x80\x7f"
    assert to_bytes([-1, 0, 127, -128]) == b"\xff\x00\x7f\x80"    # a signed Java byte[] seen as ints


def _play_out(call_type, chunks=25, stall_s=0.012):
    """Hand ``chunks`` 40 ms frames to a speaker while the event loop is kept
    busy, as it is on a slow tablet. Returns (seconds until the last frame was
    handed over, the call)."""
    import time

    class Speaker:
        def __init__(self):
            self.times = []

        def write(self, pcm):
            self.times.append(time.monotonic())
            return 0

        def flush(self):
            return 0

    async def scenario():
        call = call_type(object(), device_id="homelink-000001")
        speaker = Speaker()
        call._output = speaker
        for _ in range(chunks):
            call._playback.append((TONE, True, None))
            call._playback_bytes += len(TONE)
            call._audible_frames += 1

        async def busy():
            while True:
                time.sleep(stall_s)            # blocks the loop: decoding, the mic thread holding the GIL
                await asyncio.sleep(0)

        hog = asyncio.create_task(busy())
        player = asyncio.create_task(call._play())
        started = time.monotonic()
        while len(speaker.times) < chunks:
            await asyncio.sleep(0.005)
        took = speaker.times[-1] - started
        gate = call._playing_until - time.monotonic()
        for task in (hog, player):
            task.cancel()
        await asyncio.gather(hog, player, return_exceptions=True)
        return took, gate, call
    return asyncio.run(scenario())


def test_playback_keeps_up_with_real_time_on_a_busy_loop_where_the_sdk_pacing_falls_behind():
    audio_s = 25 * 0.04
    sdk_took, _, _ = _play_out(VoiceCall)
    hub_took, gate, call = _play_out(HubVoiceCall)
    # The SDK's pacing adds every stall to every frame: the speaker starves.
    assert sdk_took > audio_s + 0.15
    # Ours has the last frame at the speaker early, never late.
    assert hub_took <= audio_s - calls_module.PLAYBACK_LEAD_S + 0.12
    # The microphone stays gated until the sound has actually finished, not just been queued.
    remaining_audio = audio_s - hub_took
    assert remaining_audio + 0.2 < gate < remaining_audio + 0.6
    assert not call._playback and call._playback_bytes == 0 and call._audible_frames == 0


def test_the_microphone_gate_follows_the_room():
    from hubcore.calls import auto_threshold
    assert auto_threshold(0) == 0 and auto_threshold(199) == 0          # quiet kitchen: as before, no gate
    assert auto_threshold(200) == 320 and auto_threshold(900) == 1440   # television on: just above it
    assert auto_threshold(30000) == 6000                                # never so high that a voice cannot pass


def test_call_audio_is_summarised_without_recording_it():
    import struct
    from hubcore.calls import HubAudio

    def frame(level):
        return struct.pack("<960h", *([level] * 960))

    audio = HubAudio(None)
    audio.gate = 1000
    for level in (0, 500, 500, 4000):
        audio.push(frame(level))
    audio.listening = False                    # the agent is talking: its voice is not counted
    audio.push(frame(9000))
    assert (audio.frames_in, audio.frames_loud, audio.peak) == (4, 1, 4000)
    assert audio.summary() == ("0 s listened, levels low/middle/high 0/500/4000, loudest 4000, "
                               "0.0 s above the gate (last gate 1000)")


def test_the_gate_follows_the_room_during_the_conversation():
    import struct
    from hubcore.calls import HubAudio, gate_from_floor

    def hear(audio, level, frames):
        for _ in range(frames):
            audio.push(struct.pack("<960h", *([level] * 960)))

    assert gate_from_floor(0) == 0 and gate_from_floor(119) == 0 and gate_from_floor(800) == 2000
    assert gate_from_floor(20000) == 6000
    audio = HubAudio(None)
    hear(audio, 700, 40)
    assert audio.floor() is None                               # under two seconds: too early
    hear(audio, 700, 30)
    hear(audio, 5000, 60)                                      # someone speaks over the music for 2.4 s
    assert audio.floor() == 700                                # the music, not the voice
    assert gate_from_floor(audio.floor()) == 1750              # music is silenced, the voice (5000) passes
    hear(audio, 40, 200)                                       # the music stops
    assert gate_from_floor(audio.floor()) == 0
    quiet = HubAudio(None)
    hear(quiet, 60, 30); hear(quiet, 4000, 100); hear(quiet, 60, 40)      # a long sentence in a quiet kitchen
    assert gate_from_floor(quiet.floor()) == 0


def test_the_event_trace_names_events_and_never_carries_content(caplog):
    import logging
    from hubcore.calls import HubVoiceCall
    call = HubVoiceCall.__new__(HubVoiceCall)
    call._traced = 0
    with caplog.at_level(logging.INFO, logger="hubcore.calls"):
        call._trace({"type": "hatch.voice.switch_input_hold", "held": True})
        call._trace({"type": "hatch.voice.turn_settled", "reason": "agent_busy", "item_id": "secret-item"})
        call._trace({"type": "continuous_audio_video.delta", "delta": "AAAA"})
        call._trace({"type": "response.output_audio_transcript.done", "transcript": "the alarm code is 1234"})
        call._trace({"type": "something with spaces and a very long tail " * 3, "reason": "it said: 1234"})
    lines = [record.getMessage() for record in caplog.records]
    assert lines == ["call: Muse sent hatch.voice.switch_input_hold held=true",
                     "call: Muse sent hatch.voice.turn_settled reason=agent_busy",
                     "call: Muse sent response.output_audio_transcript.done",
                     "call: Muse sent ? reason=?"]
    assert "1234" not in " ".join(lines) and "secret" not in " ".join(lines)


def test_suppressed_input_is_logged_field_by_field_without_what_was_said(caplog):
    import logging
    from hubcore.calls import HubVoiceCall
    call = HubVoiceCall.__new__(HubVoiceCall)
    call._traced = 0
    with caplog.at_level(logging.INFO, logger="hubcore.calls"):
        call._trace({"type": "hatch.voice.input_suppressed", "item_id": "item_abc", "cause": "agent_busy",
                     "transcript": "what is the alarm code", "score": 0.4, "final": True})
    assert caplog.records[0].getMessage() == ("call: Muse sent hatch.voice.input_suppressed item_id=item_abc "
                                              "cause=agent_busy transcript=? score=float final=true")
    assert "alarm" not in caplog.text


def test_speech_muse_sets_aside_is_reported(tmp_path, native, monkeypatch):
    config.save_json(config.PAIRING_FILE, PAIRING, tmp_path)

    async def scenario():
        muse, told = FakeMuse(monkeypatch), []
        task, _, view = talk(tmp_path, native, on_suppressed=lambda: told.append(view.replied))
        vm = await muse.vm(0)
        media, _ = await admit(vm, device_id="homelink-000001", thread_id=THREAD, screen=True)
        await chunk(vm, media, b"".join(map(line, [
            {"type": "input_audio_buffer.speech_started", "item_id": "item-1"},
            {"type": "input_audio_buffer.committed", "item_id": "item-1"},
            {"type": "hatch.voice.input_suppressed", "item_id": "item-1"}])))
        await until(lambda: told)
        assert told == [False]                                      # and nothing had been answered yet
        await stop(task, vm=vm)
    asyncio.run(asyncio.wait_for(scenario(), 20))
