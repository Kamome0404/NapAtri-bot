# SPDX-License-Identifier: AGPL-3.0-or-later
"""Registered native message handlers on the already verified OneBot ingress.

An observation is never a command, Agent, new authorization or second sender.
Only retained source packets reach ordinary SDK callbacks. A same-event
stop can veto an already admitted reply; a handler cannot wake a reply.
"""
from __future__ import annotations

import asyncio
import re
import secrets
import time
from collections import Counter, OrderedDict
from contextlib import aclosing, nullcontext
from copy import deepcopy

from aiocqhttp import Event
from aiocqhttp.exceptions import ActionFailed, ApiNotAvailable
from astrbot.core.pipeline.context_utils import call_handler
from astrbot.core.platform.astr_message_event import event_context
from astrbot.core.star.filter.command import CommandFilter
from astrbot.core.star.filter.command_group import CommandGroupFilter
from astrbot.core.star.star import star_map
from astrbot.core.star.star_handler import EventType, star_handlers_registry
from astrbot.core.utils.plugin_scope import plugin_scope

from native_hook_registry import current_hook, message_entries, registered_hooks, waiting_instances
from native_inbound_components import ACTION as OBSERVED_MEDIA_ACTION, EXTENSIONS, MAX_BYTES, PROTOCOL as INBOUND_COMPONENT_PROTOCOL, VerifiedMediaFiles, materialized_part
from native_onebot import MESSAGE_ID, wire_id
from native_session_send import NOTICE_PROTOCOL, NOTICE_TYPES, NoticeReply
from plain_request_hooks import capture_entry_result, checkpoint, event_identity, restore, text_proposal

PROTOCOL = "napatri-native-ingress-v1"
OBSERVER_PROTOCOL = "napatri-observer-retention-v1"
SELECTION = "astrbot-sdk-registry-v1"
REQUEST_ID = re.compile(r"[a-f0-9]{32}\Z")
COMMAND_TYPES = (CommandFilter, CommandGroupFilter)
ENTRY = EventType.AdapterMessageEvent
WAIT = EventType.OnWaitingLLMRequestEvent
MAX_OBSERVATIONS = 512


async def no_send(*args, **kwargs):
    raise ApiNotAvailable("A native observation does not own a QQ send")


def entry_handlers(config=None, *, instances=None):
    return message_entries(star_handlers_registry, star_map, ENTRY, config,
                           command_filter_types=COMMAND_TYPES, instances=instances)


def defer_to_wait(event, kind, config):
    # Follow-up callbacks of wait owners belong to the selected private text
    # batch, not to a speculative or separately executed duplicate of it.
    return (waiting_instances(registered_hooks(star_handlers_registry, star_map, WAIT, config))
            if kind == "private" and event.is_private_chat() else {})


class NativeIngress:
    def __init__(self, runtime):
        self.runtime = runtime
        self.tasks = {}
        self.observer_tasks = {}
        self.retention_waiters = {}
        self.observer_completed = Counter()
        self.notice_completed = Counter()
        self.rich_messages = self.materialized = self.media_unavailable = 0
        self.media_files = VerifiedMediaFiles()
        self.observer_denied = self.observer_errors = self.observer_dropped = 0
        self.seen = OrderedDict()
        self.adapter_seen = OrderedDict()
        self.observed = OrderedDict()
        self.rich_event_bytes = 0
        self.meta = self.messages = self.notices = self.stops = self.errors = self.dropped = 0

    def status(self):
        return {"protocol": PROTOCOL, "selection": SELECTION, "transportEvents": self.meta,
                "messages": self.messages, "notices": self.notices, "guardStops": self.stops,
                "errors": self.errors, "dropped": self.dropped, "observerProtocol": OBSERVER_PROTOCOL,
                "observers": sorted(p.name + ":" + h.handler_name for h, p in entry_handlers()),
                "observerCallbacks": dict(self.observer_completed), "observerGrantDenied": self.observer_denied,
                "observerErrors": self.observer_errors, "observerDropped": self.observer_dropped,
                "inboundComponentProtocol": INBOUND_COMPONENT_PROTOCOL, "richMessages": self.rich_messages,
                "mediaMaterialized": self.materialized, "mediaUnavailable": self.media_unavailable,
                "noticeSessionProtocol": NOTICE_PROTOCOL, "noticeConsumers": sorted(self.notice_completed),
                "noticeCallbacks": dict(self.notice_completed)}

    def discard_socket(self, socket):
        for table in (self.tasks, self.observer_tasks):
            for task, source in tuple(table.items()):
                if source is socket and not task.cancelling():
                    task.cancel()
        for _, (source, _, waiter) in tuple(self.retention_waiters.items()):
            if source is socket and not waiter.done():
                waiter.set_result(False)
        for key, row in tuple(self.observed.items()):
            if row[1] is socket:
                self.forget_observed(key)

    def retention_result(self, socket, frame):
        nonce = frame.get("id")
        row = self.retention_waiters.get(nonce) if isinstance(nonce, str) else None
        if row and row[0] is socket and row[1] == frame.get("lease") and not row[2].done():
            row[2].set_result(frame.get("allowed") is True)

    async def retention_current(self, socket, lease, source, *, waiting=False, response_media=None, conversation_view=None,
                                reply_tools=None, waiter_delivery=None, mixed_wait_text=None):
        if (not self.runtime.onebot.current(socket, lease) or len(self.retention_waiters) >= 48
                or not isinstance(source, str) or not REQUEST_ID.fullmatch(source)):
            return False
        nonce = secrets.token_hex(16)
        waiter = asyncio.get_running_loop().create_future()
        self.retention_waiters[nonce] = (socket, lease, waiter)
        try:
            media_identity = mixed_wait_text or waiter_delivery or response_media or reply_tools
            if mixed_wait_text:
                purpose = "media-wait-text"
            elif waiter_delivery:
                purpose = "sdk-waiter"
            elif reply_tools:
                purpose = "reply-tools"
            else:
                purpose = "conversation-view" if conversation_view else "reply-media" if response_media else "waiting" if waiting else "observation"
            await socket.send_json({"kind": "onebot_retention_probe", "id": nonce, "lease": lease,
                                    "source": source, "purpose": purpose,
                                    **({"mediaIdentity": media_identity} if media_identity else {}),
                                    **({"conversationIdentity": conversation_view} if conversation_view else {})})
            return bool(await asyncio.wait_for(waiter, timeout=0.9) and self.runtime.onebot.current(socket, lease))
        except (ConnectionError, TimeoutError):
            return False
        finally:
            self.retention_waiters.pop(nonce, None)

    async def notify(self, socket, lease, token, *, accepted=True, pending=False, stopped=False, decision=False):
        if self.runtime.onebot.current(socket, lease):
            try:
                kind = "onebot_ingress_observed" if decision else "onebot_ingress_ack"
                await socket.send_json({"kind": kind, "lease": lease, "id": token,
                                        "accepted": accepted, "observing": pending, "stopped": stopped})
            except ConnectionError:
                pass

    def claim_adapter(self, lease, event, handler):
        """Execute each actual registration once per original scoped packet."""
        now = time.monotonic()
        while self.adapter_seen and next(iter(self.adapter_seen.values()))[0] <= now - 120:
            self.adapter_seen.popitem(last=False)
        key = lease, event.unified_msg_origin, event.message_obj.message_id, handler.handler_full_name
        row = self.adapter_seen.get(key)
        if row is not None and row[1] is handler or row is None and len(self.adapter_seen) >= 8192:
            return False
        self.adapter_seen[key] = (now, handler)
        self.adapter_seen.move_to_end(key)
        return True

    def claim(self, lease, event, packet):
        now = time.monotonic()
        while self.seen and next(iter(self.seen.values())) <= now - 120:
            self.seen.popitem(last=False)
        key = (lease, event.unified_msg_origin, packet.get("post_type"), packet.get("notice_type"),
               wire_id(packet.get("message_id"), MESSAGE_ID), wire_id(packet.get("user_id")),
               packet.get("time") if type(packet.get("time")) is int and not packet.get("message_id") else None)
        if key in self.seen or len(self.seen) >= 4096:
            return False
        self.seen[key] = now
        return True

    def forget_observed(self, scope):
        row = self.observed.pop(scope, None)
        if row:
            self.rich_event_bytes -= row[6]
            if row[7]:
                row[7].cancel()
        return row

    def remember(self, scope, socket, lease, identity, event, stopped, byte_cost=0, result_cost=0, *, attachment=None):
        stamp = time.monotonic()
        for key, row in tuple(self.observed.items()):
            if row[0] <= stamp:
                self.forget_observed(key)
        rich = event.get_extra("napatri_inbound_components") is not None
        cost = (max(1, byte_cost) * 2 if rich else 0) + result_cost
        if len(self.observed) < MAX_OBSERVATIONS and self.rich_event_bytes + cost <= 24 * 1024 * 1024:
            lifetime = 55 if cost else 110
            timer = asyncio.get_running_loop().call_later(lifetime, self.forget_observed, scope) if cost else None
            self.observed[scope] = stamp + lifetime, socket, lease, identity, event, stopped, cost, timer, attachment
            self.rich_event_bytes += cost

    def take_observed(self, scope, socket, lease, fresh):
        row = self.observed.get(scope) if isinstance(scope, str) else None
        if (not row or row[0] <= time.monotonic() or row[1] is not socket or row[2] != lease
                or not self.runtime.onebot.current(socket, lease) or row[3] != event_identity(fresh)
                or row[3] != event_identity(row[4])):
            return fresh, False
        self.forget_observed(scope)
        return row[4], row[5]

    def copy_wait_attachment(self, scope, socket, lease, event):
        """Reuse prepared SDK components without consuming the normal event."""
        row = self.observed.get(scope)
        if row is None:
            return True  # Metadata projection only; no fetch triggered by this hook.
        _, source_socket, source_lease, identity, observed, stopped, *_ = row
        if (row[0] <= time.monotonic() or source_socket is not socket or source_lease != lease or stopped
                or identity != event_identity(event) or identity != event_identity(observed)
                or not self.runtime.onebot.current(socket,lease)):
            return False
        prepared = row[8]
        if prepared is not None:
            parts,status,byte_count = prepared
            event.message_obj.message = deepcopy(parts)
            event.set_extra('napatri_media_status',deepcopy(status))
            event.set_extra('napatri_media_bytes',byte_count)
        return True

    async def receive(self, socket, frame):
        onebot = self.runtime.onebot
        token, lease, packet = (frame.get(k) for k in ("id", "lease", "packet"))
        if (not onebot.verified or not onebot.current(socket, lease) or not isinstance(token, str)
                or not REQUEST_ID.fullmatch(token) or not isinstance(packet, dict)
                or wire_id(packet.get("self_id")) != self.runtime.descriptor["account"]):
            return
        kind = packet.get("post_type")
        if kind == "meta_event":
            if packet.get("meta_event_type") not in ("heartbeat", "lifecycle") or Event.from_payload(packet) is None:
                return
            self.meta += 1
            onebot.meta_events += 1
            await self.notify(socket, lease, token)
            return
        if kind not in ("message", "notice") or len(self.tasks) >= 32:
            self.dropped += 1
            await self.notify(socket, lease, token, accepted=False)
            return
        task = asyncio.create_task(self.dispatch(socket, lease, token, frame, kind))
        self.tasks[task] = socket
        task.add_done_callback(self.tasks.pop)

    async def dispatch(self, socket, lease, token, frame, kind):
        onebot, packet = self.runtime.onebot, frame["packet"]
        try:
            if kind == "notice":
                event = await onebot.notice_event(frame)
                if event is None or not onebot.current(socket, lease):
                    await self.notify(socket, lease, token, accepted=False)
                    return
                accepted = self.claim(lease, event, packet)
                if accepted:
                    self.notices += 1
                allowed = accepted and frame.get("noticeObservation") is True and frame.get("observerGrant") is True
                if allowed and len(self.observer_tasks) < 24:
                    await self.notify(socket, lease, token, pending=True)
                    writable = frame.get("noticeSession") is True and packet.get("notice_type") in NOTICE_TYPES
                    observer = (self.observe(socket, lease, token, event, "notice", notice_write=True)
                                if writable else self.observe(socket, lease, token, event, "notice"))
                    task = asyncio.create_task(observer, name="napatri_sdk_notice")
                    self.observer_tasks[task] = socket
                    task.add_done_callback(self.observer_tasks.pop)
                else:
                    if allowed:
                        self.observer_dropped += 1
                    await self.notify(socket, lease, token)
                return
            message_kind = packet.get("message_type")
            event = await onebot.plain_event(frame, message_kind, observing=True)
            if event is None or not onebot.current(socket, lease):
                self.dropped += 1
                await self.notify(socket, lease, token, accepted=False)
                return
            if not self.claim(lease, event, packet):
                await self.notify(socket, lease, token)
                return
            self.messages += 1
            if event.get_extra("napatri_inbound_components"):
                self.rich_messages += 1
            if message_kind == "group":
                onebot.note_group_read_witness(event)
            allowed = (frame.get("canRetain") is True and frame.get("observerGrant") is True
                       and not event.get_message_str().lstrip().startswith(("/", "#")))
            if not allowed or len(self.observer_tasks) >= 24:
                if allowed:
                    self.observer_dropped += 1
                await self.notify(socket, lease, token)
                return
            await self.notify(socket, lease, token, pending=True)
            task = asyncio.create_task(self.observe(socket, lease, token, event, message_kind), name="napatri_sdk_ingress")
            self.observer_tasks[task] = socket
            task.add_done_callback(self.observer_tasks.pop)
        except asyncio.CancelledError:
            raise
        except Exception as error:
            self.errors += 1
            print("Native OneBot ingress:", type(error).__name__, flush=True)
            await self.notify(socket, lease, token, accepted=False)

    async def fill_media(self, socket, lease, token, event):
        kinds = event.get_extra("napatri_inbound_components")
        if not isinstance(kinds, tuple):
            return True
        indices = [(i, t) for i, t in enumerate(kinds) if t in EXTENSIONS]
        if not indices:
            return True
        if not await self.retention_current(socket, lease, token):
            return False
        # No bytes are requested without the same observation grant; never
        # pass component paths, filenames or user URLs into the reading API.
        async def read(index):
            try:
                return await self.runtime.onebot.read(lease, OBSERVED_MEDIA_ACTION, scope=token, params={"index": index})
            except (ActionFailed, ApiNotAvailable, ConnectionError, TimeoutError):
                return None

        pending = [asyncio.create_task(read(index)) for index, _ in indices[:4]]
        try:
            done, rest = await asyncio.wait(pending, timeout=3.6)
            for task in rest:
                task.cancel()
            if not self.runtime.onebot.current(socket, lease):
                return False
            budget = MAX_BYTES
            components = event.message_obj.message
            labels = {}
            for (index, kind), task in zip(indices, pending):
                value = task.result() if task in done and not task.cancelled() else None
                part, used = materialized_part(kind, value, components[index], self.media_files, budget)
                if part is not None:
                    components[index] = part
                    budget -= used
                    labels[index] = "ready"
                    self.materialized += 1
                else:
                    labels[index] = "unavailable"
            for index, _ in indices[4:]:
                labels[index] = "bounded"
            self.media_unavailable += len(indices) - sum(label == "ready" for label in labels.values())
            event.set_extra("napatri_media_status", labels)
            event.set_extra("napatri_media_bytes", MAX_BYTES - budget)
            return True
        finally:
            for task in pending:
                if not task.done():
                    task.cancel()
            await asyncio.gather(*pending, return_exceptions=True)

    async def observe(self, socket, lease, token, event, kind, *, notice_write=False):
        stopped = False
        saved = False
        media_bytes = 0
        offered_request = None
        offered_result = None
        attachment = None
        identity = event_identity(event)
        event.send = no_send
        event.set_extra("_napatri_non_dispatch_event", True)
        replies = getattr(self.runtime.onebot, "notice_replies", {})
        notice = NoticeReply(self.runtime.onebot, event, socket, lease, token) if kind == "notice" and notice_write else None
        if notice is not None:
            replies[event] = notice
        loop = asyncio.get_running_loop()
        deadline = loop.time() + (12 if notice else 7)
        try:
            if kind != "notice" and not await self.fill_media(socket, lease, token, event):
                self.observer_denied += 1
                return
            media_bytes = event.get_extra("napatri_media_bytes", 0)
            if kind == "message" and event.get_extra("napatri_inbound_components") is not None:
                # Later plugin callbacks may rewrite their event; the waiter
                # only borrows data prepared by the original ingress reader.
                attachment = (deepcopy(event.message_obj.message),deepcopy(event.get_extra("napatri_media_status",{})),media_bytes)
            with event_context(event), self.runtime.plain_request.message_scope(event) as config:
                deferred = defer_to_wait(event, kind, config)
                handlers = [(h, p, p.star_cls) for h, p in entry_handlers(config)
                            if deferred.get(p.plugin_id) is not p.star_cls]
                event.plugins_name = list(dict.fromkeys(p.name for _, p, _ in handlers))
                for handler, plugin, instance in handlers:
                    if loop.time() >= deadline:
                        self.observer_dropped += 1
                        break
                    if not current_hook(star_handlers_registry, star_map, handler, plugin, instance):
                        continue
                    if not await self.retention_current(socket, lease, token):
                        self.observer_denied += 1
                        return
                    state = checkpoint(event)
                    produced = False
                    try:
                        with plugin_scope(plugin.plugin_id):
                            if not all(condition.filter(event, config) for condition in handler.event_filters):
                                restore(event, state)
                                continue
                            if not self.claim_adapter(lease, event, handler):
                                restore(event, state)
                                continue
                            sampled = None
                            candidate_reply = None
                            with notice.callback(plugin.plugin_id) if notice else nullcontext():
                                if notice:
                                    event.send = notice.send
                                async with asyncio.timeout_at(min(deadline, loop.time() + (11 if notice else 3))), aclosing(call_handler(event, handler.handler)) as results:
                                    async for output in results:
                                        reply = event.get_result()
                                        produced |= output is not None or bool(getattr(reply, "chain", None))
                                        if kind != "notice" and offered_request is None and sampled is None and output is not None:
                                            sampled = text_proposal(output, event, self.runtime.descriptor["model"])
                                        if (kind != "notice" and offered_result is None and candidate_reply is None
                                                and getattr(reply, "chain", None) and event_identity(event) == identity):
                                            candidate_reply = await capture_entry_result(plugin, event, reply, min(deadline, loop.time() + 1))
                                        if notice and notice.current and getattr(reply, "chain", None):
                                            await notice.send(reply)
                                            event.clear_result()
                        if event_identity(event) != identity:
                            self.observer_errors += 1
                            return
                        if sampled is not None:
                            offered_request = (handler, plugin, instance, sampled)
                        if candidate_reply is not None:
                            offered_result = (handler, plugin, instance, candidate_reply)
                        metric = self.notice_completed if kind == "notice" else self.observer_completed
                        metric[plugin.name + ":" + handler.handler_name] += 1
                    except Exception as error:
                        self.observer_errors += 1
                        print("Native message callback:", type(error).__name__, flush=True)
                        restore(event, state)
                        if notice and notice.confirmed:
                            event._has_send_oper = True
                        continue
                    produced |= bool(getattr(event.get_result(), "chain", None))
                    if notice and notice.confirmed and event.is_stopped():
                        break
                    if event.is_stopped() and not produced:
                        stopped = True
                        self.stops += 1
                        break
                    if produced and not (notice and notice.confirmed):
                        # No replacement reply owns this lane. Do not inherit
                        # a stop that only accompanied an unserved result.
                        restore(event, state)
                    event.clear_result()
                    event.send = no_send
                    event.set_extra("_napatri_non_dispatch_event", True)
                saved = self.runtime.onebot.current(socket, lease) and event_identity(event) == identity
        except asyncio.CancelledError:
            raise
        except Exception as error:
            self.observer_errors += 1
            print("Native message observation:", type(error).__name__, flush=True)
        finally:
            if notice is not None:
                replies.pop(event, None)
                event.send = no_send
            event.clear_result()
            if saved and kind != "notice":
                if offered_request is not None:
                    event.set_extra("_napatri_sdk_text_offer", offered_request)
                if offered_result is not None:
                    event.set_extra("_napatri_sdk_entry_result", offered_result)
                self.remember(token, socket, lease, identity, event, stopped, media_bytes,
                              result_cost=offered_result[3][2] if offered_result is not None else 0, attachment=attachment)
            await self.notify(socket, lease, token, stopped=kind != "notice" and saved and stopped, decision=True)
