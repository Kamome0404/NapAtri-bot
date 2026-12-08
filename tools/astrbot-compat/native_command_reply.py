# SPDX-License-Identifier: AGPL-3.0-or-later
"""AstrBot command replies via the original, scoped NapAtri QQ connection."""
from __future__ import annotations

import asyncio
import json
import re
import time
from contextvars import ContextVar

from aiocqhttp import Message
from aiocqhttp.exceptions import ActionFailed, ApiNotAvailable
from astrbot.core.message.components import (
    ActionRow, At, Button, Face, File, Image, Node, Nodes, Plain, Record, Reply, Video,
)
from astrbot.core.message.message_event_result import MessageChain
from astrbot.core.platform.sources.aiocqhttp.aiocqhttp_message_event import AiocqhttpMessageEvent

from command_attachment import AttachmentError, MAX_BYTES

PROTOCOL = "napatri-command-reply-v1"
FORWARD_ACTIONS = frozenset(("send_forward_msg", "send_group_forward_msg", "send_private_forward_msg"))
SEND_ACTIONS = frozenset(("send_msg", "send_group_msg", "send_private_msg")) | FORWARD_ACTIONS
MAX_SENDS = 8
MAX_WIRE_BYTES = 12 * 1024 * 1024
MAX_NODE_DEPTH = 3
COMMAND_MODEL_READONLY = ContextVar("napatri_command_model_readonly", default=False)
RECEIPT_ID = re.compile(r"-?[1-9][0-9]{0,19}\Z")
MEDIA_TYPES = {File: "file", Image: "image", Record: "record", Video: "video"}


class UnsupportedCommandReply(ApiNotAvailable):
    pass


class ReplyMaterial:
    def __init__(self, scope, event):
        self.scope = scope
        self.temp_files = tuple(getattr(event, "_temporary_local_files", ()))
        self.balance = MAX_BYTES
        self.parts = 0

    def take(self):
        self.parts += 1
        if self.parts > 256:
            raise UnsupportedCommandReply("Native message chain exceeds the segment limit")

    def media(self, kind, reference, name=None):
        try:
            file, filename = self.scope.prepare(reference, name=name or None,
                                                exact_temp_files=self.temp_files, max_bytes=self.balance)
        except AttachmentError as exc:
            raise UnsupportedCommandReply(str(exc)) from exc
        data = file[9:]
        self.balance -= len(data) // 4 * 3 - (len(data) - len(data.rstrip("=")))
        fields = {"file": file}
        if kind == "file":
            fields["name"] = filename or "attachment"
        return {"type": kind, "data": fields}

    async def segment(self, part, depth=0):
        self.take()
        if isinstance(part, Node):
            if depth >= MAX_NODE_DEPTH or not part.content or len(part.content) > 64:
                raise UnsupportedCommandReply("Invalid aggregate forward node")
            content = []
            for child in part.content:
                content.extend(await self.segment(child, depth + 1))
            return [{"type": "node", "data": {"user_id": str(part.uin or "0"),
                    "nickname": part.name or "", "content": content, **({"time": part.time} if part.time else {})}}]
        if isinstance(part, Nodes):
            nodes = []
            for node in part.nodes:
                nodes.extend(await self.segment(node, depth))
            return nodes
        for cls, kind in MEDIA_TYPES.items():
            if isinstance(part, cls):
                # File.file/get_file and the upstream media serializer can
                # resolve or fetch a URL. Use only the original reference.
                reference = part.file_ or part.url if isinstance(part, File) else part.url or part.file
                return [await asyncio.to_thread(self.media, kind, reference, getattr(part, "name", None))]
        if isinstance(part, (Plain, At, Face, Reply, ActionRow, Button)):
            return await AiocqhttpMessageEvent._parse_onebot_json(MessageChain([part]))
        raise UnsupportedCommandReply("This OneBot message component is not yet bridged")

    def raw_segments(self, message, *, literal=False, depth=0):
        if isinstance(message, str):
            if not message or len(message) > MAX_WIRE_BYTES:
                raise UnsupportedCommandReply("Invalid OneBot message string")
            message = ([{"type": "text", "data": {"text": message}}] if literal else list(Message(message)))
        elif isinstance(message, dict):
            message = [message]
        if not isinstance(message, list) or not message or len(message) > 64:
            raise UnsupportedCommandReply("Invalid OneBot message segments")
        parts = []
        for part in message:
            self.take()
            if not isinstance(part, dict) or not isinstance(part.get("data"), dict):
                raise UnsupportedCommandReply("Invalid OneBot message segment")
            kind, data = part.get("type"), part["data"]
            if kind in MEDIA_TYPES.values():
                parts.append(self.media(kind, data.get("file") or data.get("url") or data.get("path"), data.get("name")))
            elif kind == "node":
                if depth >= MAX_NODE_DEPTH:
                    raise UnsupportedCommandReply("Aggregate forward nesting exceeds OneBot's depth")
                if "content" in data:
                    data = {**data, "content": self.raw_segments(data["content"], depth=depth + 1)}
                parts.append({"type": kind, "data": data})
            else:
                parts.append(part)
        return parts

    async def batches(self, chain):
        parts = getattr(chain, "chain", None)
        if not isinstance(parts, list) or len(parts) > 64:
            raise UnsupportedCommandReply("Invalid native message chain")
        batches, pending, tag = [], [], ""
        for part in parts:
            converted = await self.segment(part)
            if not converted:
                continue
            next_tag = "forward" if isinstance(part, (Node, Nodes)) else "separate" if isinstance(part, (Record, Video, File)) else "plain"
            if pending and (next_tag != tag or next_tag == "separate"):
                batches.append(pending)
                pending = []
            tag = next_tag
            pending.extend(converted)
        if pending:
            batches.append(pending)
        return batches

    def direct_params(self, action, params):
        field = "messages" if action in FORWARD_ACTIONS else "message"
        return {**params, field: self.raw_segments(params.get(field), literal=params.get("auto_escape") is True)}


class CommandReplySink:
    def __init__(self, event, send, attachment_scope):
        self.event = event
        self.origin = str(event.unified_msg_origin)
        raw = event.message_obj.raw_message or {}
        self._origin_kind = raw.get("message_type")
        peer = raw.get("group_id" if self._origin_kind == "group" else "user_id")
        self._origin_peer = str(peer) if peer is not None else ""
        self._send = send
        self._scope = attachment_scope
        self._lock = asyncio.Lock()
        self.attempted = self.confirmed = 0
        self.proofs = []
        self.active = True
        self.failed = False

    async def _deliver(self, action, payload):
        if COMMAND_MODEL_READONLY.get() or not self.active or self.failed or self.attempted >= MAX_SENDS:
            raise ApiNotAvailable("The original command reply lane is no longer available")
        try:
            if len(json.dumps(payload, ensure_ascii=False).encode("utf-8")) > MAX_WIRE_BYTES:
                raise UnsupportedCommandReply("The reply is too large for the local OneBot transport")
        except (TypeError, UnicodeError) as exc:
            raise UnsupportedCommandReply("Invalid OneBot reply fields") from exc
        self.attempted += 1
        try:
            receipt = await self._send(self.attempted, action, payload)
        except ActionFailed:
            # An explicit refusal is not a confirmed reply. The bridge does
            # not retry it; the plugin can handle the ordinary API error.
            raise
        except BaseException:
            self.failed = True
            raise
        mid = receipt.get("message_id") if isinstance(receipt, dict) else None
        if (type(mid) not in (int, str) or not RECEIPT_ID.fullmatch(str(mid))
                or str(mid) == str(self.event.message_obj.message_id) or any(row["id"] == str(mid) for row in self.proofs)):
            self.failed = True
            raise ApiNotAvailable("The original OneBot receipt is unconfirmed or repeated")
        self.proofs.append({"id": str(mid), "at": int(time.time() * 1000)})
        self.confirmed += 1
        self.event._has_send_oper = True
        return receipt

    async def send_action(self, action, params):
        async with self._lock:
            material = ReplyMaterial(self._scope, self.event)
            payload = await asyncio.to_thread(material.direct_params, action, params)
            return await self._deliver(action, payload)

    async def send(self, chain):
        return await self.send_original(chain)

    async def send_original(self, chain, *, on_confirmed=None):
        return await self.send_to(chain, self._origin_kind, self._origin_peer, on_confirmed=on_confirmed)

    async def send_to(self, chain, message_type, peer, *, on_confirmed=None):
        if message_type not in ("group", "private") or not peer:
            raise UnsupportedCommandReply("Original OneBot conversation is unavailable")
        dest = {"group_id" if message_type == "group" else "user_id": peer}
        async with self._lock:
            material = ReplyMaterial(self._scope, self.event)
            batches = await material.batches(chain)
            if len(batches) + self.attempted > MAX_SENDS:
                raise UnsupportedCommandReply("Native reply exceeds the per-command send count")
            result = None
            for message in batches:
                result = await self._deliver("send_msg", {"message_type": message_type, **dest, "message": message})
                if on_confirmed:
                    on_confirmed()
            return result

    def close(self):
        self.active = False
