# SPDX-License-Identifier: AGPL-3.0-or-later
"""Expose an authorized, turn-local NapAtri view through SDK conversation reads."""
from __future__ import annotations

import hashlib
import inspect
import json
import re
import uuid
from contextlib import contextmanager
from contextvars import ContextVar
from dataclasses import dataclass
from functools import wraps

from astrbot.core.db.po import Conversation
from astrbot.core.platform.astr_message_event import current_message_event
from astrbot.core.utils.plugin_scope import current_plugin_id

PROTOCOL = "napatri-sdk-conversation-view-v1"
MAX_PAIRS = 6
MAX_BYTES = 12000
VIEW_ID = re.compile(r"4e415054-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\Z")


def view_id(value):
    return isinstance(value, str) and VIEW_ID.fullmatch(value) is not None


def validate_history(value):
    if not isinstance(value, list) or not 2 <= len(value) <= 2 * MAX_PAIRS or len(value) % 2:
        return None
    rows = []
    for i, row in enumerate(value):
        role = "assistant" if i % 2 else "user"
        if (type(row) is not dict or set(row) != {"role", "content"} or row["role"] != role
                or not isinstance(row["content"], str) or not row["content"].strip() or "\x00" in row["content"]):
            return None
        rows.append({"role": role, "content": row["content"]})
    try:
        history = json.dumps(rows, ensure_ascii=False, separators=(",", ":"))
        raw = history.encode("utf-8")
        return (history, hashlib.sha256(raw).hexdigest()) if len(raw) <= MAX_BYTES else None
    except UnicodeError:
        return None


@dataclass(slots=True)
class ScopedConversation:
    event: object
    origin: str
    platform: str
    cid: str
    history: str
    authorize: object
    active: bool = True

    def local(self, origin=None):
        return (self.active and (origin is None or origin == self.origin)
                and str(self.event.unified_msg_origin) == self.origin
                and current_message_event.get() is self.event and bool(current_plugin_id.get()))

    async def readable(self, origin):
        return self.local(origin) and await self.authorize() is True and self.local(origin)


class PluginConversationView:
    """Adapter on one original manager instance; never creates or selects a row."""
    def __init__(self, manager):
        self.scope = ContextVar("napatri_sdk_conversation_view", default=None)
        self.offered = self.reads = 0
        self.manager = manager
        self._bind()

    @contextmanager
    def open(self, event, history, authorize):
        if history is None:
            yield
            return
        # Separate UUID namespace from the SDK's persistent v4 IDs.
        bits = bytearray(uuid.uuid4().bytes)
        bits[:4] = b"NAPT"
        bits[6] = (bits[6] & 0x0F) | 0x80
        row = ScopedConversation(event, str(event.unified_msg_origin), event.get_platform_id(),
                                 str(uuid.UUID(bytes=bytes(bits))), history, authorize)
        token = self.scope.set(row)
        self.offered += 1
        try:
            yield
        finally:
            row.active = False
            row.history = "[]"
            self.scope.reset(token)

    def status(self):
        return {"protocol": PROTOCOL, "offered": self.offered, "reads": self.reads,
                "projection": "original-same-participant-confirmed-pairs", "groupSameParticipant": True, "persistent": False}

    def _bind(self):
        mgr = self.manager
        get_id, read, readable = mgr.get_curr_conversation_id, mgr.get_conversation, mgr.get_human_readable_context

        @wraps(get_id)
        async def selected(unified_msg_origin):
            native_id = await get_id(unified_msg_origin)
            row = self.scope.get()
            if native_id or row is None or not await row.readable(unified_msg_origin):
                return native_id
            return row.cid

        @wraps(read)
        async def get(unified_msg_origin, conversation_id, create_if_not_exists=False):
            if not view_id(conversation_id):
                return await read(unified_msg_origin, conversation_id, create_if_not_exists)
            row = self.scope.get()
            if (row is None or row.cid != conversation_id or not row.local(unified_msg_origin)
                    or await get_id(unified_msg_origin) or not await row.readable(unified_msg_origin)):
                return None
            self.reads += 1
            return Conversation(platform_id=row.platform, user_id=row.origin, cid=row.cid, history=row.history)

        @wraps(readable)
        async def human(unified_msg_origin, conversation_id, page=1, page_size=10):
            if not view_id(conversation_id):
                return await readable(unified_msg_origin, conversation_id, page, page_size)
            if type(page) is not int or type(page_size) is not int or page < 1 or page_size < 1:
                return [], 0
            projection = await get(unified_msg_origin, conversation_id)
            if projection is None:
                return [], 0
            rows = json.loads(projection.history)
            lines = [f"{item['role'].capitalize()}: {item['content']}"
                     for i in range(len(rows) - 2, -1, -2) for item in rows[i:i+2]]
            return lines[(page - 1) * page_size:page * page_size], (len(lines) + page_size - 1) // page_size

        mgr.get_curr_conversation_id, mgr.get_conversation, mgr.get_human_readable_context = selected, get, human

        def protect(original):
            sig = inspect.signature(original)

            @wraps(original)
            async def call(*args, **kwargs):
                bound = sig.bind(*args, **kwargs).arguments
                if any(view_id(bound.get(key)) for key in ("cid", "conversation_id", "source_cid", "source_conversation_id")):
                    raise ValueError("This original NapAtri conversation view is read-only")
                if original.__name__ == "update_conversation" and not bound.get("conversation_id"):
                    # An omitted ID must still refer to the SDK's actual saved
                    # selection for writes, never the borrowed read-only view.
                    token = self.scope.set(None)
                    try:
                        return await original(*args, **kwargs)
                    finally:
                        self.scope.reset(token)
                return await original(*args, **kwargs)

            return call

        # Real SDK writes keep their existing contract; the reserved snapshot
        # identifier cannot be persisted, selected or mistaken for a missing row.
        for name in ("update_conversation", "switch_conversation", "delete_conversation", "add_message_pair",
                     "append_message", "append_plugin_event", "create_event_writer", "fork_conversation"):
            setattr(mgr, name, protect(getattr(mgr, name)))
