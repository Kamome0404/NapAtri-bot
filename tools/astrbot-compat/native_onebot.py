# SPDX-License-Identifier: AGPL-3.0-or-later
"""AstrBot's OneBot v11 adapter on the existing verified NapAtri connection.

It does not start another OneBot server, AstrBot event loop or scheduler.
Writes require an admitted NapAtri command or an active plugin's configured session.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
import secrets
import time
from contextlib import suppress
from weakref import WeakKeyDictionary

from aiohttp import web
from aiocqhttp import Event
from aiocqhttp.api import AsyncApi
from aiocqhttp.exceptions import ActionFailed, ApiNotAvailable
from astrbot.core.platform.astr_message_event import current_message_event
from astrbot.core.platform.platform import PlatformStatus
from astrbot.core.platform.sources.aiocqhttp.aiocqhttp_message_event import AiocqhttpMessageEvent
from astrbot.core.platform.sources.aiocqhttp.aiocqhttp_platform_adapter import AiocqhttpAdapter

from command_attachment import CommandAttachmentScope
from native_inbound_components import ACTION as OBSERVED_MEDIA_ACTION, sdk_attachment_result, structured_message
from native_limits import read_limits
from native_session_send import session_target
from native_command_reply import COMMAND_MODEL_READONLY, CommandReplySink, PROTOCOL as COMMAND_REPLY_PROTOCOL, SEND_ACTIONS, UnsupportedCommandReply


PROTOCOL = "napatri-onebot-v1"
SCOPED_READ_PROTOCOL = "napatri-onebot-reads-v1"
READ_ACTIONS = frozenset(("get_login_info", "get_status", "get_version_info"))
ASSET_FILE_ACTIONS = frozenset(("get_image", "get_record", "get_file"))
ASSET_READ_ACTIONS = ASSET_FILE_ACTIONS | frozenset(("get_forward_msg", "get_group_file_url", "get_private_file_url"))
SCOPED_READ_ACTIONS = ASSET_READ_ACTIONS | frozenset(("get_group_list", "get_friend_list", "get_group_info", "get_group_member_info",
                                 "get_group_member_list", "get_msg", "get_group_msg_history", "get_friend_msg_history"))
LEASE = re.compile(r"[a-f0-9]{32}\Z")
QQ_ID = re.compile(r"[1-9][0-9]{4,19}\Z")
MESSAGE_ID = re.compile(r"-?[1-9][0-9]{0,19}\Z")


def wire_id(value, pattern=QQ_ID):
    if type(value) not in (int, str):
        return ""
    value = str(value)
    return value if pattern.fullmatch(value) else ""


class VerifiedOneBotApi(AsyncApi):
    def __init__(self, binding, lease, account):
        self.binding = binding
        self.lease = lease
        self.account = account

    async def call_action(self, action, **params):
        # `CQHttp.api.*` and `CQHttp.*` share the native API contract. No
        # arbitrary OneBot actions or destination changes come from this port.
        if "self_id" in params and wire_id(params.pop("self_id")) != self.account:
            raise ApiNotAvailable("OneBot account is no longer current")
        if action in READ_ACTIONS and not params:
            return await self.binding.read(self.lease, action)
        if action in SEND_ACTIONS:
            if COMMAND_MODEL_READONLY.get():
                raise ApiNotAvailable("A command model callback does not own an additional send")
            event = current_message_event.get()
            sink = self.binding.command_replies.get(event) if event is not None else None
            if self.lease == self.binding.lease and sink is not None and sink.active:
                return await sink.send_action(action, params)
            notice = self.binding.notice_replies.get(event) if event is not None else None
            if self.lease == self.binding.lease and notice is not None:
                return await notice.send_action(action, params)
            raise ApiNotAvailable("This send needs an admitted NapAtri command or a writable native notice")
        if action in SCOPED_READ_ACTIONS:
            event = current_message_event.get()
            evidence = self.binding.event_read_scopes.get(event) if event is not None else None
            if evidence and evidence[0] == self.lease:
                result = await self.binding.read(self.lease, action, scope=evidence[1], params=params)
                if action in ASSET_FILE_ACTIONS:
                    if self.binding.event_read_scopes.get(event) != evidence or self.binding.lease != self.lease:
                        raise ApiNotAvailable("The original media scope has expired")
                    result = sdk_attachment_result(action, result, self.binding.runtime.ingress.media_files, event)
                    if result is None:
                        raise ApiNotAvailable("The authorized QQ attachment is not available")
                return result
            raise ApiNotAvailable("This read needs a live authorized NapAtri event")
        raise ApiNotAvailable("This NapAtri platform action is not bridged")


class NapAtriOneBotAdapter(AiocqhttpAdapter):
    def __init__(self, lifecycle, binding, lease, account, role):
        stable = hashlib.sha256(json.dumps([role, account], ensure_ascii=False).encode("utf-8")).hexdigest()[:24]
        super().__init__(
            {"id": "aiocqhttp-napatri-" + stable, "type": "aiocqhttp", "enable": True,
             "ws_reverse_host": "127.0.0.1", "ws_reverse_port": 0},
            lifecycle.platform_manager.settings, lifecycle.event_queue,
        )
        # No runtime starts a second CQHttp server or registers a new login.
        # The existing command lane stays in charge of replies. Background
        # SDK delivery is advertised only with a matching NapAtri peer.
        self.metadata.support_proactive_message = binding.runtime.session_delivery.negotiated
        self._napatri_binding = binding
        self._napatri_lease = lease
        self.bot._api = VerifiedOneBotApi(binding, lease, account)
        # No CQHttp network task is launched. Set the actual host loop for the
        # native synchronous API wrapper, which only works from a worker thread.
        self.bot._loop = asyncio.get_running_loop()
        self.stopped = asyncio.Event()

    async def run(self):
        # The only actual socket is in NapAtri. Never start CQHttp.run_task.
        await self.stopped.wait()

    async def send_by_session(self, session, message_chain):
        """Route a command reply or an originally configured background send."""
        if COMMAND_MODEL_READONLY.get():
            raise ApiNotAvailable("A command model callback does not own an additional send")
        binding = self._napatri_binding
        event = current_message_event.get()
        sink = binding.command_replies.get(event) if event is not None else None
        if (not binding.platform_is_ready(binding.socket, self._napatri_lease) or binding.adapter is not self
                or session.platform_id != self.meta().id):
            raise ApiNotAvailable("No verified NapAtri platform for this session")
        destination = session_target(session.message_type, session.session_id)
        if destination is None:
            raise ApiNotAvailable("The session does not identify a verified QQ destination")
        kind, peer = destination
        limits = read_limits()
        if sink is None or not sink.active:
            notice = binding.notice_replies.get(event) if event is not None else None
            if notice is not None:
                if not limits["noticeSend"]:
                    raise ApiNotAvailable("Plugin notice replies are disabled in NapAtri plugin limits")
                if str(session) != notice.origin:
                    raise ApiNotAvailable("A native notice cannot change the QQ reply destination")
                return await notice.send(message_chain)
            # A real, active QQ observation cannot use the background port to
            # bypass the event filters. The explicit eventSend limit only
            # relaxes this for the event's own session, never another target.
            if isinstance(event, AiocqhttpMessageEvent) and (event._execution_active or event.get_extra("_napatri_non_dispatch_event") is True):
                if limits["eventSend"] and str(session) == str(event.unified_msg_origin):
                    return await binding.runtime.session_delivery.send(session, kind, peer, message_chain, event_direct=True)
                if limits["eventSend"]:
                    raise ApiNotAvailable("An observed QQ event can only send to its own session")
                raise ApiNotAvailable("An observed QQ event does not grant a background send")
            if not limits["backgroundSend"]:
                raise ApiNotAvailable("Plugin background sends are disabled in NapAtri plugin limits")
            return await binding.runtime.session_delivery.send(session, kind, peer, message_chain)

        if not limits["commandSend"]:
            raise ApiNotAvailable("Plugin command replies are disabled in NapAtri plugin limits")

        def confirmed():
            binding.session_receipts += 1

        if str(session) == sink.origin:
            receipt = await sink.send_original(message_chain, on_confirmed=confirmed)
        else:
            # Node (NapAtri owner process) checks session live and destination grants.
            receipt = await sink.send_to(message_chain, kind, peer, on_confirmed=confirmed)
        if receipt is None:
            raise ApiNotAvailable("No sendable message in the original OneBot reply")

    async def terminate(self):
        self.status = PlatformStatus.STOPPED
        self.stopped.set()


class NativeOneBotBinding:
    def __init__(self, runtime):
        self.runtime = runtime
        self.socket = None
        self.lease = None
        self.adapter = None
        self.verifier = None
        self.pending = {}
        self.command_pending = {}
        self.verified = False
        self.bindings = 0
        self.command_events = 0
        self.meta_events = 0
        self.read_ok = 0
        self.scoped_read_ok = 0
        self.asset_read_ok = 0
        self.event_read_scopes = WeakKeyDictionary()
        self.notice_replies = WeakKeyDictionary()
        self.last_group_read_scope = None
        self.command_replies = {}
        self.sent_commands = self.confirmed_sends = 0
        self.session_receipts = self.forward_receipts = self.forward_handles = 0

    def status(self):
        return {
            "protocol": PROTOCOL, "verified": self.verified,
            "state": "verified" if self.verified else "verifying" if self.lease else "offline",
            "type": self.adapter.meta().name if self.verified else None,
            "bindings": self.bindings, "commandEvents": self.command_events,
            "metaEvents": self.meta_events, "readReceipts": self.read_ok,
            "scopedReadReceipts": self.scoped_read_ok, "scopedReadActions": sorted(SCOPED_READ_ACTIONS),
            "assetReadProtocol": "napatri-observed-asset-reads-v1", "assetReadActions": sorted(ASSET_READ_ACTIONS),
            "assetReadReceipts": self.asset_read_ok,
            "commandReplyProtocol": COMMAND_REPLY_PROTOCOL, "nativeReplyCommands": self.sent_commands,
            "nativeReplyReceipts": self.confirmed_sends,
            "sessionPlatformRegistered": self.verified and self.adapter in self.runtime.lifecycle.platform_manager.platform_insts,
            "commandSessionReceipts": self.session_receipts, "commandForwardReceipts": self.forward_receipts,
            "commandForwardHandles": self.forward_handles,
            "commandReplyComponents": ["text", "at", "reply", "face", "image", "record", "video", "file", "node"],
        }

    def current(self, socket, lease):
        return bool(lease and self.lease == lease and self.socket is socket
                    and self.runtime.socket is socket and self.runtime.connected)

    def platform_is_ready(self, socket, lease):
        return (self.verified and self.current(socket, lease) and self.adapter is not None
                and self.adapter.status == PlatformStatus.RUNNING
                and self.adapter in self.runtime.lifecycle.platform_manager.platform_insts)

    async def detach(self, socket):
        if self.socket is not socket:
            return
        self.socket = self.lease = None
        self.verified = False
        self.runtime.ready_hooks.detach(socket)
        self.runtime.session_delivery.detach()
        self.runtime.ingress.discard_socket(socket)
        self.runtime.text_window.discard_socket(socket)
        self.event_read_scopes.clear()
        self.last_group_read_scope = None
        for sink in self.command_replies.values():
            sink.close()
        self.command_replies.clear()
        verifier, self.verifier = self.verifier, None
        adapter, self.adapter = self.adapter, None
        pending, self.pending = self.pending, {}
        sent, self.command_pending = self.command_pending, {}
        for waiter in (*pending.values(), *sent.values()):
            if not waiter.done():
                waiter.set_result(None)
        if verifier and not verifier.done():
            verifier.cancel()
            with suppress(asyncio.CancelledError):
                await verifier
        if adapter:
            with suppress(ValueError):
                self.runtime.lifecycle.platform_manager.platform_insts.remove(adapter)
            await adapter.terminate()

    async def receive(self, socket, frame):
        if self.runtime.socket is not socket:
            return
        kind = frame.get("kind")
        lease = frame.get("lease")
        if kind == "onebot_state":
            if lease is not None and (not isinstance(lease, str) or not LEASE.fullmatch(lease)):
                return
            if self.current(socket, lease):
                if self.verified:
                    await socket.send_json({"kind": "onebot_ready", "lease": lease, "ok": True})
                    return
                if self.verifier and not self.verifier.done():
                    return
            await self.detach(socket)
            if lease is not None:
                self.socket, self.lease = socket, lease
                self.verifier = asyncio.create_task(self.verify(socket, lease))
        elif self.current(socket, lease):
            if kind in ("onebot_result", "onebot_command_result"):
                nonce = frame.get("id")
                pending = self.pending if kind == "onebot_result" else self.command_pending
                waiter = pending.get(nonce) if isinstance(nonce, str) else None
                if waiter and not waiter.done():
                    waiter.set_result(frame.get("result"))
            elif kind == "onebot_configured_session_result" and self.verified:
                self.runtime.session_delivery.receive(frame)
            elif kind == "onebot_meta" and self.verified and frame.get("event") in ("heartbeat", "lifecycle"):
                self.meta_events += 1

    async def verify(self, socket, lease):
        ok = False
        try:
            data = self.runtime.descriptor
            adapter = NapAtriOneBotAdapter(self.runtime.lifecycle, self, lease, data["account"], data["role"])
            self.adapter = adapter
            login = await adapter.get_client().get_login_info()
            ok = self.current(socket, lease) and isinstance(login, dict) and wire_id(login.get("user_id")) == data["account"]
            if ok:
                # Publish only the existing verified SDK adapter, without
                # starting or registering another server. Hooks run after ack.
                platforms = self.runtime.lifecycle.platform_manager.platform_insts
                if any(other.meta().id == adapter.meta().id for other in platforms):
                    ok = False
                else:
                    adapter.status = PlatformStatus.RUNNING
                    platforms.append(adapter)
                    self.verified = True
                    self.bindings += 1
            if not ok:
                await adapter.terminate()
                self.adapter = None
        except (ApiNotAvailable, ActionFailed):
            ok = False
            if self.adapter:
                await self.adapter.terminate()
                self.adapter = None
        except Exception as error:
            ok = False
            if self.adapter:
                await self.adapter.terminate()
                self.adapter = None
            print("Native OneBot adapter bind:", type(error).__name__, flush=True)
        if self.current(socket, lease):
            await socket.send_json({"kind": "onebot_ready", "lease": lease, "ok": bool(ok)})
            if ok:
                self.runtime.ready_hooks.attach(socket, lease)

    def bind_event_read(self, event, envelope):
        scope, lease = envelope.get("readScope"), envelope.get("lease")
        if isinstance(scope, str) and LEASE.fullmatch(scope) and self.current(self.socket, lease):
            self.event_read_scopes[event] = (lease, scope)

    def note_group_read_witness(self, event):
        evidence = self.event_read_scopes.get(event)
        gid = wire_id(event.get_group_id())
        if evidence and gid:
            self.last_group_read_scope = (*evidence, gid, time.monotonic() + 110)

    async def read(self, lease, action, *, scope=None, params=None):
        socket = self.socket
        regular = action in READ_ACTIONS and scope is None and params is None
        scoped = (action in SCOPED_READ_ACTIONS.union({OBSERVED_MEDIA_ACTION}) and self.verified and isinstance(scope, str)
                  and LEASE.fullmatch(scope) and isinstance(params, dict))
        if not self.current(socket, lease) or not (regular or scoped) or len(self.pending) >= 32:
            raise ApiNotAvailable("NapAtri's verified QQ connection is not available")
        request_id = secrets.token_hex(16)
        waiter = asyncio.get_running_loop().create_future()
        self.pending[request_id] = waiter
        try:
            frame = {"kind": "onebot_read", "id": request_id, "lease": lease, "action": action}
            if scoped:
                frame.update(scope=scope, params=params)
            await socket.send_json(frame)
            result = await asyncio.wait_for(waiter, timeout=8.5 if action in ASSET_READ_ACTIONS else 6)
        except (TimeoutError, ConnectionError) as error:
            raise ApiNotAvailable("OneBot read not confirmed") from error
        finally:
            self.pending.pop(request_id, None)
        if not self.current(socket, lease):
            raise ApiNotAvailable("OneBot account is no longer current")
        if not isinstance(result, dict) or result.get("ok") is not True:
            raise ActionFailed({"retcode": -1, "message": "OneBot read unavailable"})
        self.read_ok += 1
        if action in SCOPED_READ_ACTIONS:
            self.scoped_read_ok += 1
        if action in ASSET_READ_ACTIONS:
            self.asset_read_ok += 1
        return result.get("data")

    def open_command_reply(self, event, envelope, *, component_root, plugin):
        lease, ticket = envelope.get("lease"), envelope.get("replyTicket")
        if not isinstance(ticket, str) or not LEASE.fullmatch(ticket) or not self.current(self.socket, lease):
            return None

        async def send(sequence, action, params):
            socket = self.socket
            if not self.current(socket, lease) or not self.verified or action not in SEND_ACTIONS or len(self.command_pending) >= 16:
                raise ApiNotAvailable("The original QQ command connection is unavailable")
            nonce = secrets.token_hex(16)
            waiter = asyncio.get_running_loop().create_future()
            self.command_pending[nonce] = waiter
            try:
                await socket.send_json({"kind": "onebot_command_send", "id": nonce, "lease": lease,
                                        "ticket": ticket, "sequence": sequence, "action": action, "params": params})
                result = await asyncio.wait_for(waiter, timeout=12)
            except (TimeoutError, ConnectionError) as error:
                raise ApiNotAvailable("OneBot command delivery is unconfirmed") from error
            finally:
                self.command_pending.pop(nonce, None)
            if not self.current(socket, lease) or not isinstance(result, dict):
                raise ApiNotAvailable("OneBot command delivery is unconfirmed")
            if result.get("state") == "denied":
                raise UnsupportedCommandReply("The command reply is outside the current lane or uses an unbridged component")
            if result.get("state") == "rejected":
                raise ActionFailed({"retcode": -1, "message": "OneBot explicitly rejected the command reply"})
            data = result.get("data")
            if result.get("state") != "confirmed" or not isinstance(data, dict) or not wire_id(data.get("message_id"), MESSAGE_ID):
                raise ApiNotAvailable("OneBot command delivery is unavailable or unconfirmed")
            self.confirmed_sends += 1
            proof = {"message_id": data["message_id"]}
            for field in ("res_id", "forward_id"):
                value = data.get(field)
                if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_./+=:@-]{1,512}", value):
                    proof[field] = value
            message = params.get("messages", params.get("message"))
            if isinstance(message, list) and message and all(isinstance(row, dict) and row.get("type") == "node" for row in message):
                self.forward_receipts += 1
                if "res_id" in proof or "forward_id" in proof:
                    self.forward_handles += 1
            return proof

        scope = CommandAttachmentScope(component_root, plugin.name, plugin.root_dir_name)
        sink = CommandReplySink(event, send, scope)
        self.command_replies[event] = sink
        return sink

    def close_command_reply(self, event):
        sink = self.command_replies.pop(event, None)
        if sink is not None:
            sink.close()
        # The socket may have detached while awaiting an actual reply.
        return sink

    async def command_event(self, envelope, kind, text):
        """Convert a command already admitted by original NapAtri replyFlow."""
        event = await self.plain_event(envelope, kind, command_text=text)
        if event is not None:
            self.command_events += 1
        return event

    async def plain_event(self, envelope, kind, *, command_text=None, observing=False):
        """Build a native text event without inferring a reply right for observations."""
        if kind not in ("private", "group") or not self.verified or not isinstance(envelope, dict):
            return None
        lease, packet = envelope.get("lease"), envelope.get("packet")
        socket, adapter = self.socket, self.adapter
        if not adapter or not self.current(socket, lease) or not isinstance(packet, dict):
            return None
        account = self.runtime.descriptor["account"]
        sender = packet.get("sender")
        peer = wire_id(packet.get("user_id"))
        conversation_ok = bool(wire_id(packet.get("group_id"))) if kind == "group" else packet.get("group_id") is None
        if (packet.get("post_type") != "message" or packet.get("message_type") != kind
                or wire_id(packet.get("self_id")) != account or not peer or peer == account
                or not wire_id(packet.get("message_id"), MESSAGE_ID) or not conversation_ok
                or not isinstance(sender, dict) or wire_id(sender.get("user_id")) != peer):
            return None
        segments = packet.get("message")
        if not isinstance(segments, list) or not 1 <= len(segments) <= (32 if observing else 8):
            return None
        contents, mentions, at_bot = [], 0, False
        rich = observing and any(isinstance(item, dict) and item.get("type") not in ("text", "at") for item in segments)
        for item in segments:
            if not isinstance(item, dict) or not isinstance(item.get("data"), dict):
                return None
            key, value = item.get("type"), item["data"]
            if key == "text" and isinstance(value.get("text"), str):
                contents.append(value["text"])
            elif key == "at" and kind == "group" and (
                (observing and (wire_id(value.get("qq")) or value.get("qq") == "all"))
                or (not observing and wire_id(value.get("qq")) == account and not mentions)
            ):
                mentions += 1
                at_bot = at_bot or wire_id(value.get("qq")) == account
            elif key == "at" or not rich:
                return None
        spoken = "".join(contents).strip()
        if (not spoken and not (observing and (mentions or rich))) or len(spoken.encode("utf-8")) > 12000 or (command_text is not None and spoken != command_text):
            return None
        raw = Event.from_payload(packet)
        if raw is None:
            return None
        # Reuse original adapter for its already established plain event.
        # The rich projection skips upstream eager get_msg/file fallback.
        message = structured_message(packet, raw, account, peer, kind) if rich else await adapter.convert_message(raw)
        if message is None or not self.current(socket, lease):
            return None
        if type(packet.get("time")) is int and packet["time"] > 0:
            message.timestamp = packet["time"]
        event = adapter.create_event(message)
        # Role is bound through the original NapAtri owner configuration, not
        # the mark in OneBot sender.role or anything a chat message can claim.
        event.role = "admin" if peer == self.runtime.descriptor.get("owner") else "member"
        event.set_extra("_role_resolved", True)
        config = self.runtime.lifecycle.astrbot_config_mgr.get_conf(event.unified_msg_origin)
        prefix_wake = False
        if observing and kind == "group":
            first = segments[0]
            foreign_at = first.get("type") == "at" and first.get("data", {}).get("qq") not in (account, int(account), "all")
            prefixes = config.get("wake_prefix", [])
            prefix_wake = not foreign_at and isinstance(prefixes, (list, tuple)) and any(
                isinstance(prefix, str) and prefix and spoken.startswith(prefix) for prefix in prefixes)
        event.is_at_or_wake_command = command_text is not None or kind == "private" or at_bot or prefix_wake
        event.is_wake = not observing or event.is_at_or_wake_command
        if rich:
            event.set_extra("napatri_inbound_components", tuple(item["type"] for item in segments))
        if command_text is not None:
            event.message_str = command_text[1:].strip()
        self.runtime.lifecycle.event_bus._apply_session_isolation(event, config)
        self.bind_event_read(event, envelope)
        return event

    async def notice_event(self, envelope):
        """OneBot's native notice, with its original actor and recalled ID."""
        if not self.verified or not isinstance(envelope, dict):
            return None
        lease, packet = envelope.get("lease"), envelope.get("packet")
        socket, adapter = self.socket, self.adapter
        if not adapter or not self.current(socket, lease) or not isinstance(packet, dict):
            return None
        account = self.runtime.descriptor["account"]
        group = wire_id(packet.get("group_id"))
        author = wire_id(packet.get("user_id"))
        target = wire_id(packet.get("target_id"))
        notice = packet.get("notice_type")
        recalled = wire_id(packet.get("message_id"), MESSAGE_ID)
        if packet.get("post_type") != "notice" or wire_id(packet.get("self_id")) != account or not author:
            return None
        if notice == "group_recall":
            if not group or not recalled or not wire_id(packet.get("operator_id")):
                return None
        elif notice == "friend_recall":
            if packet.get("group_id") is not None or not recalled or author == account and (not target or target == account):
                return None
        elif notice == "notify" and packet.get("sub_type") == "poke":
            if not target or (packet.get("group_id") is not None and not group):
                return None
        elif notice in ("group_increase", "group_decrease", "group_admin", "group_ban"):
            if not group or (packet.get("operator_id") is not None and not wire_id(packet.get("operator_id"))):
                return None
        elif notice in ("friend_add", "friend_decrease"):
            if packet.get("group_id") is not None or author == account:
                return None
        else:
            return None
        raw = Event.from_payload(packet)
        message = await adapter.convert_message(raw) if raw else None
        if message is None or not self.current(socket, lease):
            return None
        if not group and author == account and target:
            message.session_id = target
        if type(packet.get("time")) is int and packet["time"] > 0:
            message.timestamp = packet["time"]
        event = adapter.create_event(message)
        event.role = "admin" if author == self.runtime.descriptor.get("owner") else "member"
        event.set_extra("_role_resolved", True)
        self.runtime.lifecycle.event_bus._apply_session_isolation(event, self.runtime.lifecycle.astrbot_config_mgr.get_conf(event.unified_msg_origin))
        self.bind_event_read(event, envelope)
        return event

    async def check_scoped_reads(self, _req):
        # Read-only diagnostic on the latest actual group witness. No caller
        # chooses an ID and no name, ID, raw message or history is returned.
        row = self.last_group_read_scope
        if not row or not self.verified or row[3] <= time.monotonic():
            return web.json_response({"ok": False, "state": "waiting_for_group_input"}, status=409)
        lease, scope, gid, _ = row
        try:
            group, roster = await asyncio.gather(
                self.read(lease, "get_group_info", scope=scope, params={"group_id": gid}),
                self.read(lease, "get_group_list", scope=scope, params={}),
            )
            group_ok = isinstance(group, dict) and wire_id(group.get("group_id")) == gid
            roster_ok = isinstance(roster, list) and any(wire_id(item.get("group_id")) == gid for item in roster if isinstance(item, dict))
            return web.json_response({"ok": group_ok and roster_ok, "groupInfo": group_ok, "groupInScopedRoster": roster_ok, "write": False})
        except (ApiNotAvailable, ActionFailed):
            return web.json_response({"ok": False, "state": "read_unconfirmed"}, status=409)

    async def check(self, _req):
        if not self.verified or self.adapter is None:
            return web.json_response({"ok": False, "state": "unverified"}, status=409)
        client = self.adapter.get_client()
        try:
            login, status = await asyncio.gather(client.api.get_login_info(), client.get_status())
            matches = isinstance(login, dict) and wire_id(login.get("user_id")) == self.runtime.descriptor["account"]
            online = isinstance(status, dict) and status.get("online") is True
            return web.json_response({"ok": matches and online, "adapter": self.adapter.meta().name,
                                      "verifiedLogin": matches, "gatewayOnline": online, "directWrite": False})
        except (ApiNotAvailable, ActionFailed, AttributeError, TypeError):
            return web.json_response({"ok": False, "state": "read_unconfirmed"}, status=502)
