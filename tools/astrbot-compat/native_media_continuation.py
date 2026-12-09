# SPDX-License-Identifier: AGPL-3.0-or-later
"""Hand admitted sources to a directly awaited, owned SDK SessionWaiter.

Media has its existing single follow-up. The text cohort may hand off each
proved member once. Neither mode owns a model request or a platform write.
"""
from __future__ import annotations

import asyncio
from contextlib import contextmanager
from copy import deepcopy
from dataclasses import dataclass, field
from types import CoroutineType

from aiocqhttp.exceptions import ApiNotAvailable
from astrbot.core.platform.astr_message_event import event_context
from astrbot.core.utils.plugin_scope import plugin_id_for_callback, plugin_scope
from astrbot.core.utils.session_waiter import SessionWaiter, USER_SESSIONS
from native_command_reply import COMMAND_MODEL_READONLY

PROTOCOL = "napatri-admitted-media-followup-v1"
MAX_ACTIVE = 16
REGISTER_CODE = SessionWaiter.register_wait.__code__


def actor(event):
    return (event.unified_msg_origin, event.get_platform_name(), event.get_message_type(),
            event.get_self_id(), event.get_group_id(), event.get_sender_id())


def message_id(event):
    return str(event.message_obj.message_id)


def granted(check):
    try:
        return check() is True
    except Exception:
        return False


def awaited_waiter(task):
    """Prove the SDK waiter lives in this callback's own await chain.

    Merely finding the same session key in the SDK registry does not provide
    authority: another plugin or another event can have registered it.
    Detached tasks and opaque awaitables are intentionally not adopted.
    """
    if task is None or task.done():
        return None
    coro = task.get_coro()
    for _ in range(48):
        if not isinstance(coro, CoroutineType):
            return None
        frame = coro.cr_frame
        if frame is not None and coro.cr_code is REGISTER_CODE:
            waiter = frame.f_locals.get("self")
            return waiter if type(waiter) is SessionWaiter else None
        coro = coro.cr_await
    return None


async def no_send(*_args, **_kwargs):
    raise ApiNotAvailable("An SDK waiter continuation has no independent platform write")


@dataclass
class Anchor:
    event: object
    actor: tuple
    source: str
    task: asyncio.Task
    socket: object
    owner: str
    deadline: float
    current: object
    lane: str = "media"
    limit: int = 1
    mixed_window: str | None = None
    claimed: set[str] = field(default_factory=set)
    dispatching: bool = False


class MediaContinuations:
    def __init__(self):
        self.active = {}
        self.offered = self.completed = self.denied = 0

    def status(self):
        return {"richFollowProtocol": PROTOCOL, "richFollowOffers": self.offered,
                "richFollowCompleted": self.completed, "richFollowDenied": self.denied}

    def is_active(self, event, socket):
        row = self.active.get(actor(event))
        return bool(row and row.socket is socket and not row.task.done() and granted(row.current))

    def discard_socket(self, socket):
        for key, row in tuple(self.active.items()):
            if row.socket is socket:
                self.active.pop(key, None)

    @contextmanager
    def open(self, event, *, socket, owner, deadline, current, lane="media", mixed_window=None):
        key = actor(event)
        row = None
        if (lane in ("text", "media") and key not in self.active and len(self.active) < MAX_ACTIVE and owner
                and key[0] and key[-1] and message_id(event) and granted(current)):
            row = Anchor(event, key, message_id(event), asyncio.current_task(), socket, owner, deadline, current,
                         lane=lane, limit=7 if lane == "text" else 1, mixed_window=mixed_window)
            self.active[key] = row
        try:
            yield row is not None
        finally:
            if row is not None and self.active.get(key) is row:
                self.active.pop(key, None)

    async def offer(self, event, *, socket, deadline, current):
        return await self.deliver(event,socket=socket,deadline=deadline,current=current) == "delivered"

    async def deliver(self, event, *, socket, deadline, current, lane="media", task=None, authorize=None, mixed=None):
        """Distinguish a missing waiter from a waiter which must not be re-entered."""
        key, follow_id = actor(event), message_id(event)
        row = self.active.get(key)
        if row is None or row.socket is not socket or row.lane != lane or (task is not None and row.task is not task):
            return "absent"
        if mixed is not None and (row.mixed_window is None or mixed != (row.source,row.mixed_window)):
            return "absent"
        waiter = awaited_waiter(row.task)
        if waiter is None:
            return "absent"
        if (not follow_id or row.source == follow_id or row.dispatching or follow_id in row.claimed
                or len(row.claimed) >= row.limit):
            return "blocked"
        loop = asyncio.get_running_loop()
        until = min(deadline,row.deadline)

        def live():
            return (loop.time() < until and self.active.get(key) is row and granted(current) and granted(row.current)
                    and not row.task.done() and not row.task.cancelling() and actor(event) == key and actor(row.event) == key
                    and message_id(row.event) == row.source and message_id(event) == follow_id)

        def owned_waiter():
            return (awaited_waiter(row.task) is waiter and waiter.handler is not None
                    and plugin_id_for_callback(waiter.handler) == row.owner and waiter.session_id
                    and USER_SESSIONS.get(waiter.session_id) is waiter and not waiter.session_controller.future.done())

        native_media = lane == "media" and mixed is None
        try:
            if not granted(live) or not granted(owned_waiter):
                self.denied += int(native_media)
                return "blocked"
            # Claim before awaiting a fresh permission probe. A failed or
            # uncertain handoff never gets replayed by the legacy callback path.
            row.claimed.add(follow_id)
            row.dispatching = True
            try:
                if not native_media and (authorize is None or await authorize() is not True):
                    return "blocked"
                if not granted(live) or not granted(owned_waiter):
                    return "blocked"
                until = min(until,loop.time() + (1.5 if lane == "text" else 0.45))
                state = vars(event).copy()
                extras = state.get("_extras", {}).copy() if isinstance(state.get("_extras"), dict) else {}
                state["_extras"] = extras
                guard = COMMAND_MODEL_READONLY.set(True)
                try:
                    event.message_obj = deepcopy(event.message_obj)
                    event._extras = {key: value for key, value in extras.items() if key != "provider_request"}
                    event.set_extra("_napatri_non_dispatch_event", True)
                    event.send = no_send
                    with event_context(event), plugin_scope(row.owner):
                        if (not granted(live) or waiter.session_filter.filter(row.event) != waiter.session_id
                                or waiter.session_filter.filter(event) != waiter.session_id
                                or not granted(live) or not granted(owned_waiter)):
                            return "blocked"
                        # Filters select a session, not new inbound components.
                        event.message_obj = deepcopy(state["message_obj"])
                        self.offered += int(native_media)
                        async with asyncio.timeout_at(until):
                            await SessionWaiter.trigger(waiter.session_id, event)
                        self.completed += int(native_media)
                        return "delivered"
                finally:
                    vars(event).clear()
                    vars(event).update(state)
                    COMMAND_MODEL_READONLY.reset(guard)
            finally:
                row.dispatching = False
        except Exception as error:
            self.denied += int(native_media)
            print("Native SDK waiter continuation:", type(error).__name__, flush=True)
            return "blocked"
