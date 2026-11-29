"""A whole conversation against the SDK's fake Muse VM: real Noise handshake,
real VoiceCall, our audio adapter, our screen model."""

import asyncio
import base64
import json

import pytest

pytest.importorskip("test_voice_events", reason="needs the Muse SDK's test fakes")
from test_link_client import FakeVm, Pipe  # noqa: E402
from test_streaming import chunk  # noqa: E402
from test_voice_call import FIXTURE, TONE, admit, hangup, line  # noqa: E402
from test_voice_events import audio, created, done, said, settled, transcript, turn  # noqa: E402

from hubcore import calls as calls_module  # noqa: E402
from hubcore.calls import CallView, HubAudio, HubVoiceCall, run_call, to_bytes  # noqa: E402
from musegadget.voice_call import VoiceCall  # noqa: E402
from musegadget import config  # noqa: E402
from musegadget.identity import Identity  # noqa: E402

IDENT = Identity("02:00:00:00:00:01")


async def until(check, timeout=3.0):
    deadline = asyncio.get_running_loop().time() + timeout
    while not check():
        assert asyncio.get_running_loop().time() < deadline, "condition never became true"
        await asyncio.sleep(0.01)


def test_a_conversation_end_to_end(tmp_path, native, monkeypatch):
    config.save_json(config.PAIRING_FILE, {"access_token": "dev", "refresh_token": "r",
                                           "noise_host": "noise.example"}, tmp_path)
    replies, phases, urls = [], [], []

    async def scenario():
        incoming, outgoing = asyncio.Queue(), asyncio.Queue()

        async def connect(url, **kwargs):
            urls.append((url, kwargs["additional_headers"]))
            return Pipe(incoming, outgoing)

        monkeypatch.setattr("websockets.asyncio.client.connect", connect)
        vm = FakeVm(Pipe(outgoing, incoming))

        async def lookup(pairing):
            assert pairing["access_token"] == "dev"
            return {"vm_id": "vm-9", "vm_name": "muse", "vm_auth_token": "vm-token", "is_default": True}

        audio_io = HubAudio(native)
        view = CallView(lambda: phases.append(view.phase))
        holder = {}
        task = asyncio.create_task(run_call(
            state_dir=tmp_path, identity=IDENT, audio=audio_io, view=view, idle_timeout=20,
            mic_threshold=0, on_reply=replies.append, holder=holder, vm_lookup=lookup,
            thread_id=FIXTURE["thread_id"]))
        try:
            await vm.handshake()
            assert view.phase == "connecting"
            media, start = await admit(vm, device_id="homelink-000001")
            assert start["thread_id"] == FIXTURE["thread_id"]      # the hub's own chat, not the main one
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
    assert url == "wss://noise.example/v1/noise?vm_id=vm-9&app_id=hatch-web"
    assert headers == {"Authorization": "Bearer vm-token"}
    assert phases[0] == "listening" and "thinking" in phases


def test_an_unpaired_agent_cannot_be_called(tmp_path, native):
    async def scenario():
        await run_call(state_dir=tmp_path, identity=IDENT, audio=HubAudio(native),
                       view=CallView(lambda: None), idle_timeout=20, mic_threshold=0,
                       on_reply=print, holder={})
    with pytest.raises(LookupError):
        asyncio.run(scenario())


def test_microphone_queue_is_bounded_and_rejects_bad_frames(native):
    audio_io = HubAudio(native)
    for index in range(20):
        audio_io.push(bytes([index, 0]) * 960)
    audio_io.push(b"\x01")                 # odd length
    audio_io.push(b"\x00" * 4000)          # longer than one frame
    assert len(audio_io._mic) == 8 and audio_io._mic[-1][:1] == bytes([19])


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
    call._traced, call.suppressed, call.on_suppressed = 0, 0, None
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


def test_suppressed_input_is_counted_reported_and_logged_field_by_field(caplog):
    import logging
    from hubcore.calls import HubVoiceCall
    call = HubVoiceCall.__new__(HubVoiceCall)
    call._traced, call.suppressed, seen = 0, 0, []
    call.on_suppressed = seen.append
    with caplog.at_level(logging.INFO, logger="hubcore.calls"):
        call._trace({"type": "hatch.voice.input_suppressed", "item_id": "item_abc", "cause": "agent_busy",
                     "transcript": "what is the alarm code", "score": 0.4, "final": True})
        call._trace({"type": "hatch.voice.input_suppressed", "item_id": "item_def"})
    assert seen == [1, 2]
    assert caplog.records[0].getMessage() == ("call: Muse sent hatch.voice.input_suppressed item_id=item_abc "
                                              "cause=agent_busy transcript=? score=float final=true")
    assert "alarm" not in caplog.text
