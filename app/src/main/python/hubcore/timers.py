"""Kitchen timers: they ring until somebody stops them, and they survive a restart.

``TimerControl`` is mixed into ``Hub``. ``set_timer`` and ``cancel_timers`` are called by agents'
commands from worker threads; the rest runs on the loop.

A timer is ``{id, label, agent, ends, rang}``: ``ends`` in epoch milliseconds, ``rang`` when it
started to ring (0 while it is still running). A ringing timer stays in the list until it is
stopped, so the screen can offer a Stop button and an agent can be asked to stop it.
"""

from __future__ import annotations

import logging
import uuid
from datetime import datetime

from musegadget import config

from hubcore import feeds, keep

log = logging.getLogger(__name__)

MAX_TIMERS = 12
RING_EVERY_S = 3            # one chime this often while a timer rings
RING_SAY_S = 30             # and its name out loud this often
RING_MINUTES = 15           # after this long nobody is there: it goes quiet and leaves a card
LATE_RING_MINUTES = 60      # one that ended while the hub was off still rings if it is no later than this
DONE_MINUTES = 4 * 60       # how long that card stays
RESTART_MARGIN_S = 300      # a live update waits while a timer is this close to ending


class TimerControl:
    def _init_timers(self) -> None:
        self.timers: list[dict] = []
        self._max_timers = MAX_TIMERS
        self._chimed_at = self._said_at = float("-inf")

    # -- Agents' commands (worker threads) --------------------------------------------

    def set_timer(self, agent_id: str, label: str, minutes: float) -> str:
        return self._ask(self._add_timer, agent_id, label, minutes)

    def cancel_timers(self, label: str | None) -> dict:
        def cancel() -> dict:
            if label is not None:
                gone = [timer for timer in self.timers if timer["label"].lower() == label.lower()]
            else:
                # "Stop the timer" while one is ringing means that one, not the roast in the oven.
                gone = [timer for timer in self.timers if timer["rang"]] or list(self.timers)
            self._drop_timers(gone)
            return {"cancelled": len(gone), "still_running": [timer["label"] for timer in self.timers]}
        return self._ask(cancel)

    # -- On the loop --------------------------------------------------------------------

    def _add_timer(self, agent_id: str, label: str, minutes: float) -> str:
        if len(self.timers) >= self._max_timers:
            raise ValueError(f"the hub already has {self._max_timers} timers")
        timer_id = uuid.uuid4().hex[:10]
        self.timers.append({"id": timer_id, "label": label, "agent": agent_id,
                            "ends": self._now_ms() + int(minutes * 60_000), "rang": 0})
        self.timers.sort(key=lambda timer: timer["ends"])
        self._timers_changed()
        return timer_id

    def _drop_timers(self, gone: list[dict]) -> None:
        if gone:
            self.timers = [timer for timer in self.timers if timer not in gone]
            self._timers_changed()

    def _stop_timers(self, timer_id=None) -> None:
        """Someone tapped a timer away, or tapped Stop (no id: everything that is ringing)."""
        self._drop_timers([timer for timer in self.timers
                           if (timer["id"] == timer_id if timer_id is not None else timer["rang"])])

    def _timers_changed(self) -> None:
        self._keep.save(keep.TIMERS_FILE, {"timers": self.timers})
        self._changed()

    def _timer_soon(self) -> bool:
        """One is ringing or about to: no moment to restart the app."""
        soon = self._now_ms() + RESTART_MARGIN_S * 1000
        return any(timer["ends"] <= soon for timer in list(self.timers))

    def _timers_tick(self) -> None:
        stamp, now = self._now_ms(), self._clock()
        started = [timer for timer in self.timers if timer["ends"] <= stamp and not timer["rang"]]
        for timer in started:
            timer["rang"] = stamp
        over = [timer for timer in self.timers if timer["rang"] and stamp - timer["rang"] >= RING_MINUTES * 60_000]
        for timer in over:
            self._timer_card(timer)
        if started or over:
            self._drop_timers(over)
            self._timers_changed()
        ringing = [timer for timer in self.timers if timer["rang"]]
        if not ringing:
            return
        # In a conversation it is heard once, as it starts; the ring goes on when the conversation is over.
        if started or (not self.call and now - self._chimed_at >= RING_EVERY_S):
            self._chimed_at = now
            self.native.chime("timer")
        if not self.call and (started or now - self._said_at >= RING_SAY_S):
            self._said_at = now
            self.native.say(" ".join(self._timer_words(timer, stamp) for timer in ringing))

    @staticmethod
    def _timer_words(timer: dict, stamp: int) -> str:
        late = (stamp - timer["ends"]) // 60_000
        name = timer["label"] if timer["label"].lower().endswith("timer") else f"{timer['label']} timer"
        return f"{name} is done." if late < 1 else \
            f"{name} ended {late} minute{'' if late == 1 else 's'} ago."

    def _timer_card(self, timer: dict) -> None:
        ended = datetime.fromtimestamp(timer["ends"] / 1000, feeds.zone(self.settings["timezone"]))
        self._add_feed(timer["agent"], "timer", "Timer done",
                       f"{timer['label']} ended at {ended.strftime('%I:%M %p').lstrip('0')}.", DONE_MINUTES)

    def _restore_timers(self) -> None:
        stamp = self._now_ms()
        kept = keep.read_timers(config.load_json(keep.TIMERS_FILE, self.files), self.agents)
        for timer in kept[:self._max_timers]:
            if not timer["rang"] and stamp - timer["ends"] > LATE_RING_MINUTES * 60_000:
                self._timer_card(timer)             # hours late: a card, not a noise
            else:
                self.timers.append(timer)           # one that is due rings on the first tick
        self.timers.sort(key=lambda timer: timer["ends"])
        if self.timers:
            log.info("timers: %d carried over from before the restart", len(self.timers))
