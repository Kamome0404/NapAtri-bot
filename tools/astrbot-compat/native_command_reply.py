# SPDX-License-Identifier: AGPL-3.0-or-later
"""AstrBot command replies via the original, scoped NapAtri QQ connection."""
from __future__ import annotations

import asyncio
import base64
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

from command_attachment import AttachmentError, MAX_BYTES, basename
from native_group_management import ManagementDenied, action_params, action_receipt
from native_public_resources import PublicResourceError

PROTOCOL = "napatri-command-reply-v1"
SINGLE_FORWARD_PROTOCOL = "napatri-onebot-single-forward-v1"
SINGLE_FORWARD_ACTIONS = {"forward_group_single_msg":"group_id", "forward_friend_single_msg":"user_id"}
FILE_UPLOAD_PROTOCOL = "napatri-command-file-upload-v1"
GROUP_FILES_PROTOCOL = "napatri-onebot-group-files-v1"
GROUP_FOLDER_CREATE_PROTOCOL = "napatri-onebot-group-mkdir-v1"
GROUP_FOLDER_CREATE_ACTION = "create_group_file_folder"
GROUP_FILE_READ_ACTIONS = frozenset(("get_group_file_system_info", "get_group_root_files", "get_group_files_by_folder"))
FOLDER_ID = re.compile(r"[A-Za-z0-9_./+=@-]{1,512}\Z")
FILE_UPLOAD_ACTIONS = {"upload_group_file": "group_id", "upload_private_file": "user_id"}
RECEIPT_FILE_ID = re.compile(r"[A-Za-z0-9_./+=:@-]{1,512}\Z")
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


def group_folder_fields(params):
    selected = {}
    for field in ("folder", "folder_id"):
        raw = params.get(field)
        if raw is None:
            continue
        if (not isinstance(raw,str) or (raw and FOLDER_ID.fullmatch(raw) is None) or raw.startswith("//")
                or any(piece in (".","..") for piece in raw.split("/"))):
            return None
        selected[field] = "" if raw == "/" else raw
    if len(set(selected.values())) > 1:
        return None
    return dict(list(selected.items())[:1]) if any(selected.values()) else {}


def folder_creation_params(params, group):
    if not isinstance(params,dict) or set(params) - {"group_id","name","parent_id"} or str(params.get("group_id")) != group:
        return None
    name = params.get("name")
    parent = group_folder_fields({"folder_id":params.get("parent_id")})
    if (parent is None or not isinstance(name,str) or not name.strip() or name in (".","..")
            or re.search(r"[/\\\x00-\x1f\x7f]",name)):
        return None
    try:
        return {"group_id":group,"name":name,"parent_id":parent.get("folder_id","/")} if len(name.encode("utf-8")) <= 120 else None
    except UnicodeError:
        return None


def folder_creation_proof(data, parent):
    if not isinstance(data,dict) or set(data) != {"folder_id"}:
        return None
    entry = group_folder_fields(data)
    return entry if entry and entry["folder_id"] != parent else None


def file_upload_proof(data):
    value = data.get("file_id") if isinstance(data, dict) else None
    return {"file_id": value} if isinstance(value, str) and value not in (".", "..") and RECEIPT_FILE_ID.fullmatch(value) else None


class ReplyMaterial:
    def __init__(self, scope, event, *, public_fetch=None):
        self.scope = scope
        self.public_fetch = public_fetch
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

    async def public_file(self, reference, name):
        try:
            filename = basename(name)
            if filename.rpartition(".")[-1].lower() not in {"txt", "csv", "md", "json"} or self.balance <= 0:
                raise AttachmentError("Public attachment must be a named text file")
            data = await self.public_fetch(reference, self.balance)
            if not isinstance(data, bytes) or not 0 < len(data) <= self.balance:
                raise AttachmentError("Public attachment exceeds its byte budget")
        except (AttachmentError, PublicResourceError) as exc:
            raise UnsupportedCommandReply(str(exc)) from exc
        self.balance -= len(data)
        return {"type": "file", "data": {"file": "base64://" + base64.b64encode(data).decode("ascii"), "name": filename}}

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
                if (kind == "file" and depth == 0 and self.public_fetch is not None and isinstance(reference, str)
                        and reference.lower().startswith(("http://", "https://"))):
                    return [await self.public_file(reference, part.name)]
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

    def direct_params(self, action, params, *, group_folders=False):
        if action in FILE_UPLOAD_ACTIONS:
            dest = FILE_UPLOAD_ACTIONS[action]
            folders = {"folder", "folder_id"} if dest == "group_id" else set()
            selection = group_folder_fields(params) if folders else {}
            if (set(params) - ({dest, "file", "name", "upload_file"} | folders)
                    or any(k not in params for k in (dest, "file", "name"))
                    or params.get("upload_file", True) is not True
                    or selection is None or selection and not group_folders
                    or not isinstance(params["name"], str) or not params["name"]):
                raise UnsupportedCommandReply("OneBot upload needs a named file and an available folder of the original session")
            data = self.media("file", params["file"], params["name"])["data"]
            return {dest: params[dest], **data, "upload_file": True, **selection}
        field = "messages" if action in FORWARD_ACTIONS else "message"
        return {**params, field: self.raw_segments(params.get(field), literal=params.get("auto_escape") is True)}


class CommandReplySink:
    def __init__(self, event, send, attachment_scope, *, public_fetch=None, public_sources=(), management_authority=None,
                 folder_upload=None, folder_create=None, single_forward=None):
        self.event = event
        self._public_fetch = public_fetch
        self.public_sources = tuple(public_sources)
        self.origin = str(event.unified_msg_origin)
        raw = event.message_obj.raw_message or {}
        self._origin_kind = raw.get("message_type")
        peer = raw.get("group_id" if self._origin_kind == "group" else "user_id")
        self._origin_peer = str(peer) if peer is not None else ""
        self._send = send
        self._scope = attachment_scope
        self._lock = asyncio.Lock()
        self._wire_sequence = 0
        self._management_authority = management_authority
        self._folder_upload = folder_upload
        self._folder_create = folder_create
        self._single_forward = single_forward
        self.folder_ids = set()
        self.attempted = self.confirmed = 0
        self.proofs = []
        self.file_ids = set()
        self.active = True
        self.failed = False

    async def _deliver(self, action, payload):
        if COMMAND_MODEL_READONLY.get() or not self.active or self.failed or self._wire_sequence >= MAX_SENDS:
            raise ApiNotAvailable("The original command reply lane is no longer available")
        try:
            if len(json.dumps(payload, ensure_ascii=False).encode("utf-8")) > MAX_WIRE_BYTES:
                raise UnsupportedCommandReply("The reply is too large for the local OneBot transport")
        except (TypeError, UnicodeError) as exc:
            raise UnsupportedCommandReply("Invalid OneBot reply fields") from exc
        self._wire_sequence += 1
        self.attempted += 1
        try:
            receipt = await self._send(self._wire_sequence, action, payload)
        except ActionFailed:
            # An explicit refusal is not a confirmed reply. The bridge does
            # not retry it; the plugin can handle the ordinary API error.
            raise
        except BaseException:
            self.failed = True
            raise
        if action in FILE_UPLOAD_ACTIONS:
            proof = file_upload_proof(receipt)
            if not proof or proof["file_id"] in self.file_ids:
                self.failed = True
                raise ApiNotAvailable("OneBot file upload has no new confirmed file ID")
            self.file_ids.add(proof["file_id"])
            self.confirmed += 1
            self.event._has_send_oper = True
            return proof  # Not a message ID or an Agent terminal receipt.
        mid = receipt.get("message_id") if isinstance(receipt, dict) else None
        if (type(mid) not in (int, str) or not RECEIPT_ID.fullmatch(str(mid))
                or str(mid) == str(self.event.message_obj.message_id) or any(row["id"] == str(mid) for row in self.proofs)):
            self.failed = True
            raise ApiNotAvailable("The original OneBot receipt is unconfirmed or repeated")
        self.proofs.append({"id": str(mid), "at": int(time.time() * 1000)})
        self.confirmed += 1
        self.event._has_send_oper = True
        return receipt

    async def manage_group(self, action, params):
        async with self._lock:
            payload = action_params(action, params)
            if (payload is None or not self.active or self.failed or self._wire_sequence >= MAX_SENDS
                    or self._origin_kind not in ("group", "private")
                    or self._origin_kind == "group" and payload.get("group_id") != self._origin_peer
                    or self._management_authority is None or self._management_authority() is not True):
                raise ManagementDenied("Group administration needs its active original command and authorized group")
            self._wire_sequence += 1
            try:
                result = await self._send(self._wire_sequence, action, payload)
            except (ActionFailed, ManagementDenied):
                raise  # Known refusal: the same SDK command can still reply.
            except BaseException:
                self.failed = True
                raise
            if not action_receipt(action, result):
                self.failed = True
                raise ApiNotAvailable("OneBot did not confirm this group action; it will not be replayed")
            # Native v11 actions report no data or an empty dictionary. They
            # must not set _has_send_oper or join the command's message proofs.
            return result["result"]

    async def create_folder(self, params):
        async with self._lock:
            payload = folder_creation_params(params,self._origin_peer)
            if (payload is None or self._origin_kind != "group" or not self.active or self.failed
                    or self._wire_sequence >= MAX_SENDS or COMMAND_MODEL_READONLY.get()
                    or self._folder_create is None or self._folder_create() is not True):
                raise UnsupportedCommandReply("Folder creation needs the original live group command")
            self._wire_sequence += 1
            try:
                receipt = await self._send(self._wire_sequence,GROUP_FOLDER_CREATE_ACTION,payload)
            except (ActionFailed, UnsupportedCommandReply):
                raise  # A known refusal did not create a directory.
            except BaseException:
                self.failed = True
                raise
            proof = folder_creation_proof(receipt,payload["parent_id"])
            if not proof or proof["folder_id"] in self.folder_ids:
                self.failed = True
                raise ApiNotAvailable("The current OneBot action did not confirm a new directory ID")
            self.folder_ids.add(proof["folder_id"])
            return proof  # A directory is not a message, upload or Agent result.

    async def forward_single(self, action, params):
        async with self._lock:
            dst = SINGLE_FORWARD_ACTIONS.get(action)
            source = params.get("message_id") if isinstance(params,dict) else None
            if (dst is None or type(source) not in (str,int) or not RECEIPT_ID.fullmatch(str(source))
                    or set(params) != {dst,"message_id"} or str(params[dst]) != self._origin_peer
                    or self._origin_kind != ("group" if dst=="group_id" else "private")
                    or not self.active or self.failed or self._wire_sequence >= MAX_SENDS or COMMAND_MODEL_READONLY.get()
                    or self._single_forward is None or self._single_forward() is not True):
                raise UnsupportedCommandReply("A single forward needs a current source and the original command destination")
            self._wire_sequence += 1
            self.attempted += 1
            try:
                receipt = await self._send(self._wire_sequence,action,{dst:self._origin_peer,"message_id":str(source)})
            except (ActionFailed, UnsupportedCommandReply):
                raise
            except BaseException:
                self.failed = True
                raise
            if isinstance(receipt,dict) and set(receipt)=={"acknowledged"} and receipt["acknowledged"] is True:
                return None  # Original empty data; not a new chat/terminal receipt.
            mid = receipt.get("message_id") if isinstance(receipt,dict) else None
            if (type(mid) not in (int,str) or not RECEIPT_ID.fullmatch(str(mid))
                    or str(mid) in (str(source),str(self.event.message_obj.message_id))
                    or any(row["id"] == str(mid) for row in self.proofs)):
                self.failed = True
                raise ApiNotAvailable("The original single forward is unconfirmed")
            self.proofs.append({"id":str(mid),"at":int(time.time()*1000)})
            self.confirmed += 1
            self.event._has_send_oper = True
            return {"message_id":mid}

    async def send_action(self, action, params):
        async with self._lock:
            dest = FILE_UPLOAD_ACTIONS.get(action)
            if dest is not None and (
                COMMAND_MODEL_READONLY.get() or not self.active or self.failed
                or self._origin_kind != ("group" if dest == "group_id" else "private")
                or not self._origin_peer or str(params.get(dest, "")) != self._origin_peer
            ):
                raise UnsupportedCommandReply("File upload can only target the command's original QQ session")
            material = ReplyMaterial(self._scope, self.event)
            folders = dest == "group_id" and self._folder_upload is not None and self._folder_upload() is True
            payload = await asyncio.to_thread(material.direct_params, action, params, group_folders=folders)
            return await self._deliver(action, payload)

    async def send(self, chain):
        return await self.send_original(chain)

    async def send_original(self, chain, *, on_confirmed=None):
        return await self.send_to(chain, self._origin_kind, self._origin_peer, on_confirmed=on_confirmed)

    async def send_prepared_original(self, batches, current):
        """Consume SDK material prepared by the active callback, on this writer only."""
        if self._origin_kind not in ("group", "private") or not self._origin_peer:
            raise UnsupportedCommandReply("Original OneBot conversation is unavailable")
        dest = "group_id" if self._origin_kind == "group" else "user_id"
        async with self._lock:
            if (not isinstance(batches, list) or not 0 < len(batches) <= MAX_SENDS - self._wire_sequence
                    or any(not isinstance(batch, list) or not batch for batch in batches)):
                raise UnsupportedCommandReply("Invalid prepared command result")
            for batch in batches:
                if current() is not True:
                    raise ApiNotAvailable("The registered command result is no longer current")
                await self._deliver("send_msg", {"message_type": self._origin_kind, dest: self._origin_peer, "message": batch})

    async def send_to(self, chain, message_type, peer, *, on_confirmed=None):
        if message_type not in ("group", "private") or not peer:
            raise UnsupportedCommandReply("Original OneBot conversation is unavailable")
        dest = {"group_id" if message_type == "group" else "user_id": peer}
        async with self._lock:
            # Explicit typed File(URL) can resolve at this send boundary, but
            # never to a different session, from an expired writer or in a preview.
            fetch = self._public_fetch if (self.active and not self.failed and self._wire_sequence < MAX_SENDS
                and not COMMAND_MODEL_READONLY.get() and (message_type, peer) == (self._origin_kind, self._origin_peer)) else None
            material = ReplyMaterial(self._scope, self.event, public_fetch=fetch)
            batches = await material.batches(chain)
            if len(batches) + self._wire_sequence > MAX_SENDS:
                raise UnsupportedCommandReply("Native reply exceeds the per-command send count")
            result = None
            for message in batches:
                result = await self._deliver("send_msg", {"message_type": message_type, **dest, "message": message})
                if on_confirmed:
                    on_confirmed()
            return result

    def close(self):
        self.active = False
