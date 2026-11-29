"""One agent's standing connection to its Muse, built on the SDK's ``Service``."""

from __future__ import annotations

import asyncio
from dataclasses import dataclass

from musegadget.link_client import LinkSession, Outcome
from musegadget.service import Service

from hubcore import env


@dataclass
class AgentLink(Service):
    """``Service`` plus status reporting. Token rotation, VM lookup, reconnect
    and backoff are all the SDK's own."""

    hub: object = None
    agent_id: str = ""
    session: object = None       # the registered session, while there is one

    async def serve(self, session: LinkSession, vm: dict, stop: asyncio.Event) -> Outcome:
        self.hub.agent_status(self.agent_id, "connecting", "Connecting to Muse")

        async def announce_online() -> None:
            await session.registered.wait()
            self.session = session
            self.hub.agent_status(self.agent_id, "online", "Connected")
            await self.hub.ensure_chat(self.agent_id, session)

        watcher = asyncio.create_task(announce_online())
        outcome = Outcome.CLOSED
        try:
            outcome = await session.run(stop)
            return outcome
        finally:
            self.session = None
            watcher.cancel()
            await asyncio.gather(watcher, return_exceptions=True)
            detail = {
                Outcome.AUTH_REJECTED: "Muse rejected the device token; retrying",
                Outcome.FORBIDDEN: "Muse refused the connection; retrying",
                Outcome.UNPAIRED: "Removed in the Muse app",
                Outcome.STOPPED: "Stopped",
            }.get(outcome, "Connection lost; reconnecting")
            status = "unpaired" if outcome is Outcome.UNPAIRED else "offline"
            self.hub.agent_status(self.agent_id, status, detail)


async def run_link(link: AgentLink, state_dir) -> None:
    """Run ``link`` with the SDK's state directory bound to this agent.

    Must be the body of its own task: the binding lives in the task's context.
    """
    env.use_state_dir(state_dir)
    await link.run()
