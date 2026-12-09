# SPDX-License-Identifier: AGPL-3.0-or-later
"""Native background delivery through AstrBot's typed session and permissions.

The caller is the active SDK plugin execution scope. Its own code selects
when and where to send; it need not expose a plugin-specific configuration
object to this adapter. The host and NapAtri recheck the effective session,
platform, target grant, and verified QQ connection before dispatch.
"""
from __future__ import annotations

import asyncio
import hashlib
import json
import re
import secrets
from contextlib import contextmanager
from native_hook_registry import enabled_on_session
from native_limits import read_limits
from native_plugin_clock import clock_allows_send

PROTOCOL = "napatri-configured-session-v1"
NOTICE_PROTOCOL = "napatri-notice-session-v1"
NOTICE_TYPES = frozenset(("group_increase", "group_decrease", "group_admin", "group_ban", "friend_add", "friend_decrease"))
SELECTION = "astrbot-effective-session-v1"
QQ = re.compile(r"[1-9][0-9]{4,19}\Z")
MESSAGE_ID = re.compile(r"-?[1-9][0-9]{0,19}\Z")


def session_target(message_type, session_id):
    """The two native Aiocqhttp session forms, never a suffix heuristic."""
    kind = getattr(message_type, "value", message_type)
    if not isinstance(session_id, str):
        return None
    if kind == "FriendMessage" and QQ.fullmatch(session_id):
        return "private", session_id
    if kind == "GroupMessage":
        ids = session_id.split("_")
        # Official event_bus: the optional group isolation key is uid_gid.
        if len(ids) in (1, 2) and all(QQ.fullmatch(value) for value in ids):
            return "group", ids[-1]
    return None


def configured_plugin(plugins, caller, origin, get_session_config):
    if not isinstance(caller, str) or not caller or not isinstance(origin, str) or not callable(get_session_config):
        return None
    matches = [entry for entry in plugins if entry.plugin_id == caller]
    if len(matches) != 1:
        return None
    owner = matches[0]
    if not owner.root_dir_name or getattr(owner.star_cls, "_terminating", False):
        return None
    try:
        config = get_session_config(origin)
        return owner if callable(getattr(config, "get", None)) and enabled_on_session(owner, config) else None
    except Exception:
        return None


class NoticeReply:
    """A one-shot native reply, available only inside the actual notice callback."""
    def __init__(self, onebot, event, socket, lease, token):
        self.onebot, self.event, self.socket, self.lease, self.token = onebot, event, socket, lease, token
        self.origin = str(event.unified_msg_origin)
        self.owner = None
        self.used = False
        self.confirmed = False

    @contextmanager
    def callback(self, owner):
        self.owner = owner
        try:
            yield
        finally:
            self.owner = None

    @property
    def current(self):
        from astrbot.core.platform.astr_message_event import current_message_event
        from astrbot.core.utils.plugin_scope import current_plugin_id

        return (not self.used and self.owner is not None and current_plugin_id.get() == self.owner
                and current_message_event.get() is self.event and self.event._execution_active
                and str(self.event.unified_msg_origin) == self.origin
                and self.onebot.platform_is_ready(self.socket, self.lease))

    def target(self):
        from aiocqhttp.exceptions import ApiNotAvailable

        session = self.event.session
        target = session_target(session.message_type, session.session_id)
        if not self.current or not target:
            raise ApiNotAvailable("No reply permission for this native notice callback")
        return target

    async def send(self, chain):
        kind, peer = self.target()
        await self.onebot.runtime.session_delivery.send(self.event.session, kind, peer, chain, notice=self)

    async def send_action(self, action, params):
        from aiocqhttp.exceptions import ApiNotAvailable
        from native_command_reply import FORWARD_ACTIONS, SEND_ACTIONS

        kind, peer = self.target()
        dest = "group_id" if kind == "group" else "user_id"
        other = "user_id" if kind == "group" else "group_id"
        forced = "group" if "_group_" in action else "private" if "_private_" in action else kind
        field = "messages" if action in FORWARD_ACTIONS else "message"
        if (action not in SEND_ACTIONS or forced != kind or params.get("message_type", kind) != kind
                or str(params.get(dest, "")) != peer or other in params
                or set(params) - {"message_type", dest, field, "auto_escape"}
                or "auto_escape" in params and type(params["auto_escape"]) is not bool):
            raise ApiNotAvailable("An admitted notice can only reply to its original session")
        return await self.onebot.runtime.session_delivery.send(self.event.session, kind, peer, None,
                                                              notice=self, direct=(action, params))


class ConfiguredSessionDelivery:
    def __init__(self, onebot):
        self.onebot = onebot
        self.pending = {}
        self.sequence = 0
        self.requested = self.denied = self.confirmed = self.receipts = self.unknown = 0
        self.notices_requested = self.notices_confirmed = 0

    @property
    def negotiated(self):
        descriptor = self.onebot.runtime.descriptor
        return bool(descriptor and descriptor.get("configuredSessionProtocol") == PROTOCOL)

    def status(self):
        return {"protocol": PROTOCOL, "selection": SELECTION,
                "ready": self.negotiated and self.onebot.platform_is_ready(self.onebot.socket, self.onebot.lease),
                "requested": self.requested, "denied": self.denied, "confirmed": self.confirmed,
                "receiptParts": self.receipts, "unknownOrPartial": self.unknown,
                "noticeSessionProtocol": NOTICE_PROTOCOL, "noticeRequests": self.notices_requested, "noticeConfirmed": self.notices_confirmed}

    def detach(self):
        old, self.pending = self.pending, {}
        for waiter in old.values():
            if not waiter.done():
                waiter.set_result(None)

    def receive(self, frame):
        request = frame.get("id")
        waiter = self.pending.get(request) if isinstance(request, str) else None
        if waiter is not None and not waiter.done():
            waiter.set_result(frame.get("result"))

    async def send(self, session, kind, peer, chain, *, notice=None, direct=None, event_direct=False):
        from aiocqhttp.exceptions import ApiNotAvailable
        if not clock_allows_send():
            self.denied += 1
            raise ApiNotAvailable("This scheduled callback does not own a current background send")
        limits = read_limits()
        if notice is not None and not limits["noticeSend"]:
            self.denied += 1
            raise ApiNotAvailable("Plugin notice replies are disabled in NapAtri plugin limits")
        if notice is None and direct is None and not event_direct and not limits["backgroundSend"]:
            self.denied += 1
            raise ApiNotAvailable("Plugin background sends are disabled in NapAtri plugin limits")
        from astrbot.core.star.star import star_registry
        from astrbot.core.utils.astrbot_path import get_astrbot_root
        from astrbot.core.utils.plugin_scope import current_plugin_id
        from command_attachment import CommandAttachmentScope
        from native_command_reply import MAX_SENDS, MAX_WIRE_BYTES, ReplyMaterial

        socket, lease = self.onebot.socket, self.onebot.lease
        caller, origin = current_plugin_id.get(), str(session)
        manager = self.onebot.runtime.lifecycle.astrbot_config_mgr
        active_owner = lambda: configured_plugin(star_registry, caller, origin, manager.get_conf)
        owner = active_owner()
        valid_notice = lambda: (notice is None and direct is None or isinstance(notice, NoticeReply) and notice.current
                                 and notice.socket is socket and notice.lease == lease and notice.origin == origin)
        if (owner is None or not valid_notice() or session_target(session.message_type, session.session_id) != (kind, peer)
                or not self.negotiated or not self.onebot.platform_is_ready(socket, lease) or len(self.pending) >= 6):
            self.denied += 1
            raise ApiNotAvailable("Background send needs an active plugin and an enabled native QQ session")
        instance = owner.star_cls
        scope = CommandAttachmentScope(get_astrbot_root(), owner.name, owner.root_dir_name)
        # Only a proved notice may preserve its own event attachment scope.
        material = ReplyMaterial(scope, notice.event if notice is not None else None)
        if direct is not None:
            from native_command_reply import FORWARD_ACTIONS
            action, params = direct
            field = "messages" if action in FORWARD_ACTIONS else "message"
            batches = [(await asyncio.to_thread(material.direct_params, action, params))[field]]
        else:
            batches = await material.batches(chain)
        body = {"plugin": hashlib.sha256(caller.encode("utf-8")).hexdigest()[:32],
                "message_type": kind, "peer": peer, "batches": batches}
        if notice is not None:
            body["noticeScope"] = notice.token
        if (not 0 < len(batches) <= MAX_SENDS or len(json.dumps(body, ensure_ascii=False).encode("utf-8")) > MAX_WIRE_BYTES
                or not self.onebot.platform_is_ready(socket, lease) or len(self.pending) >= 6 or not valid_notice()
                or not clock_allows_send() or active_owner() is not owner or owner.star_cls is not instance):
            self.denied += 1
            raise ApiNotAvailable("The configured QQ session is no longer available or the message exceeds bridge limits")
        nonce = secrets.token_hex(16)
        waiter = asyncio.get_running_loop().create_future()
        self.pending[nonce] = waiter
        self.requested += 1
        if notice is not None:
            notice.used = True
            self.notices_requested += 1
        self.sequence += 1
        try:
            await socket.send_json({"kind": "onebot_configured_session_send", "lease": lease, "id": nonce,
                                    "sequence": self.sequence, "body": body})
            result = await asyncio.wait_for(waiter, timeout=5 + 10 * len(batches))
        except asyncio.CancelledError:
            self.unknown += 1
            raise
        except (OSError, TimeoutError, RuntimeError) as error:
            self.unknown += 1
            raise ApiNotAvailable("Background OneBot delivery is unconfirmed; it will not be replayed") from error
        finally:
            self.pending.pop(nonce, None)
        if not self.onebot.platform_is_ready(socket, lease) or not isinstance(result, dict):
            self.unknown += 1
            raise ApiNotAvailable("Background OneBot delivery is unconfirmed; it will not be replayed")
        proofs = result.get("receipts", ())
        if not isinstance(proofs, list) or len(proofs) > len(batches) or any(
            not isinstance(row, dict) or type(row.get("message_id")) not in (int, str)
            or not MESSAGE_ID.fullmatch(str(row["message_id"])) for row in proofs
        ):
            self.unknown += 1
            raise ApiNotAvailable("Background OneBot receipts were not verified")
        if len({str(row["message_id"]) for row in proofs}) != len(proofs):
            self.unknown += 1
            raise ApiNotAvailable("Repeated OneBot receipt does not confirm separate sends")
        self.receipts += len(proofs)
        if result.get("state") == "confirmed" and len(proofs) == len(batches):
            self.confirmed += 1
            if notice is not None:
                notice.confirmed = True
                notice.event._has_send_oper = True
                self.notices_confirmed += 1
            return proofs[-1]
        if proofs or result.get("state") in ("partial", "unconfirmed"):
            self.unknown += 1
            raise ApiNotAvailable("Background OneBot delivery is partial or unconfirmed; it will not be replayed")
        self.denied += 1
        raise ApiNotAvailable("Background OneBot delivery was denied or already attempted")
